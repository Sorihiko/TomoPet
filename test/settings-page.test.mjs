/**
 * 设置窗口改版（2026-11-20 用户选的「首页总览 + 分页」「深色、像游戏设置」）：只看页面结构，不开窗口。
 * 钉住：改版前的每个设置项 / 按钮都还在（存和读的逻辑没变，只换了结构）；左边每个页签都有一页；
 * 「下一步」里每个 section 都能跳到一页；离屏自检用到的元素都在；皮肤缩略图取得对。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = fs.readFileSync(path.join(ROOT, 'app', 'settings', 'index.html'), 'utf8');
const js = fs.readFileSync(path.join(ROOT, 'app', 'settings', 'settings.js'), 'utf8');
const css = fs.readFileSync(path.join(ROOT, 'app', 'settings', 'settings.css'), 'utf8');
const all = (re) => [...html.matchAll(re)].map((m) => m[1]);

// ── 设置项和按钮一个不少 ────────────────────────────────────────────────────
{
  const cfg = new Set(all(/data-cfg="([^"]+)"/g));
  const expected = ['watch.enabled', 'watch.output', 'watch.voice', 'watch.midPlay', 'watch.minGapSec', 'watch.perSongMax', 'watch.dailyLimit', 'watch.remember',
    'persona.name', 'persona.ownerName', 'persona.ownerPronoun', 'llm.provider', 'llm.model', 'llm.baseUrl', 'tts.appId', 'tts.speaker', 'tts.resourceId', 'tts.speed',
    'pet.enabled', 'pet.scale', 'counter.enabled', 'rulers.bpmVeryFast', 'rulers.bpmFast', 'rulers.bpmSlowMax', 'rulers.arSlowBelow', 'rulers.arFastAbove', 'rulers.bpmVeryFastNote'];
  for (const key of expected) assert.ok(cfg.has(key), `设置项 ${key} 不见了`);
  assert.deepEqual(new Set(all(/data-secret="([^"]+)"/g)), new Set(['llm.apiKey', 'tts.accessKey', 'tts.breezeKey', 'osuApi.clientSecret']));
  assert.ok(cfg.has('osuApi.clientId'), 'osu! 官网 OAuth 应用的 Client ID');
  const calls = new Set(all(/data-call="([^"]+)"/g));
  for (const name of ['watch.test', 'persona.open', 'llm.test', 'tts.test', 'skin.import', 'skins.open', 'pet.recenter', 'tosu.pickDir', 'counter.sync', 'plays.clear', 'data.open', 'osuapi.test']) assert.ok(calls.has(name), `按钮 ${name} 不见了`);
  assert.equal(all(/value="(subtitle|bubble|none)" data-cfg="watch.output"/g).length, 3, '「怎么说」三个选项');
  assert.ok(!html.includes('skin-select'), '皮肤下拉框换成了卡片墙');
}

// ── 分页 ─────────────────────────────────────────────────────────────────────
{
  const pages = all(/<section class="page" data-page="([^"]+)"/g);
  const navPages = all(/<a href="#[^"]+" data-page="([^"]+)"/g);
  assert.deepEqual(pages, ['overview', 'pet', 'watch', 'persona', 'llm', 'tts', 'obs', 'advanced'], '顺序：总览、角色、说话、人设、模型、语音、OBS、高级（2026-11-22 用户）');
  assert.deepEqual(navPages, pages, '左边每个页签都有一页');
  assert.ok(js.includes(`const PAGES = ${JSON.stringify(pages).replace(/"/g, "'").replace(/,/g, ', ')};`), 'settings.js 认得每一页');
  // 一开始只有总览不藏
  const hidden = [...html.matchAll(/<section class="page" data-page="([^"]+)"[^>]*>/g)].map((m) => [m[1], /\bhidden\b/.test(m[0])]);
  assert.deepEqual(hidden.filter(([, h]) => !h).map(([p]) => p), ['overview']);
  // 「下一步」的每个 section（core/next-step.js）都能跳到一页
  const sections = new Set([...fs.readFileSync(path.join(ROOT, 'core', 'next-step.js'), 'utf8').matchAll(/add\('(?:error|warn|info)', '([a-z]+)'/g)].map((m) => m[1]));
  const map = JSON.parse(/const PAGE_OF_SECTION = (\{[^}]+\});/.exec(js)[1].replace(/(\w+):/g, '"$1":').replace(/'/g, '"'));
  for (const section of sections) assert.ok(pages.includes(map[section]), `「下一步」的 ${section} 跳不到页`);
  // 二级页「她最近说的」（2026-11-27）：不在左边页签里、一开始藏着；从总览的气泡和「最近没说的」进来，能回总览
  assert.ok(/<section class="page sub-page" data-page="said" id="said" hidden>/.test(html), '二级页 said');
  assert.ok(!navPages.includes('said'), '不占左边的页签');
  assert.ok(js.includes("const SUB_PAGES = { said: 'overview' };"), 'settings.js 认得二级页，左边亮「总览」');
  for (const id of ['said-list', 'said-skipped', 'said-count', 'said-more']) assert.ok(html.includes(`id="${id}"`), `缺 #${id}`);
  assert.ok((html.match(/href="#said"/g) || []).length >= 2, '总览上有两个入口');
  assert.ok(html.includes('href="#overview" class="back"'), '能回总览');
  assert.ok(html.includes('data-call="said.clear"') && js.includes("call('said.replay'"), '清空、再听一遍');
  // 「提到你时用」能自己写（2026-11-27：「可以叫我大狗」）：存的是输入框，下拉框帮着填
  assert.ok(/<select id="pronoun-pick"[^>]*>.*<option value="custom">自定义…<\/option><\/select>/.test(html), '下拉框有「自定义…」');
  assert.ok(/<input type="text" maxlength="10" id="pronoun-custom" data-cfg="persona.ownerPronoun"/.test(html), '自定义的输入框存 persona.ownerPronoun');
  // OBS 页：先开 tosu 再开 OBS，出不来时怎么刷新（2026-11-27：OBS 先开时页面加载失败、不会重试，朋友那边角色不见了）
  const order = /<p class="note obs-order" id="obs-order">([\s\S]*?)<\/p>/.exec(html);
  assert.ok(order && order[1].includes('先开 tosu，再开 OBS') && order[1].includes('刷新当前页面的缓存'), 'OBS 页有「先开 tosu 再开 OBS」和怎么刷新');
}

// ── 离屏自检和外面用到的元素都在；样式是深色 ──────────────────────────────────
{
  for (const id of ['steps', 'st-tosu', 'st-playing', 'st-last', 'st-today', 'st-today-count', 'st-today-bar', 'st-skipped', 'logo', 'obs-url', 'obs-suburl', 'obs-status', 'obs-tosudir',
    'skin-grid', 'skin-notes', 'scale-value', 'plays-table', 'plays-mini', 'about-data', 'persona-info', 'llm-info', 'secret-note', 'hero-img', 'hero-name', 'nav-badge', 'master-state', 'toasts', 'btn-clear-tosudir']) {
    assert.ok(html.includes(`id="${id}"`), `缺 #${id}`);
  }
  assert.ok(css.includes('color-scheme: dark') && /--accent:\s*#ff66aa/.test(css), '深色、osu! 粉做强调');
  assert.ok(/\[hidden\]\s*\{\s*display:\s*none\s*!important/.test(css), '带 hidden 的一律不显示（2026-11-21：展示台大字母被 display: grid 盖过 hidden，选中文字时冒出来）');
  assert.ok(!/style="/.test(html), '页面里没有内联 style（CSP 不许）');
  assert.ok(html.includes("img-src 'self' data:"), '缩略图走本地文件协议，CSP 允许');
}

// ── 皮肤缩略图 ───────────────────────────────────────────────────────────────
{
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'tomopet-thumb-'));
  process.env.OSU_PET_HOME = path.join(sandbox, 'home');
  process.env.OSU_PET_BUNDLED_DIR = path.join(sandbox, 'bundled');
  const { thumbOf } = await import('../core/skins.js');
  const dir = path.join(sandbox, 'skin');
  fs.mkdirSync(path.join(dir, 'art'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'art', 'idle.webp'), 'W');
  assert.equal(thumbOf(dir, { sprite: { poses: { idle: ['art/idle.webp', 'art/idle-2.webp'] } } }), 'art/idle.webp', '姿势皮肤用待机第一张');
  assert.equal(thumbOf(dir, { sprite: { poses: { idle: 'art/idle.webp' } } }), 'art/idle.webp');
  assert.equal(thumbOf(dir, { sprite: { poses: { idle: ['art/missing.webp'] } } }), null, '文件不在就不给');
  assert.equal(thumbOf(dir, { sprite: { poses: { idle: ['../../etc/passwd'] } } }), null, '不许指到皮肤文件夹外面');
  fs.writeFileSync(path.join(dir, 'preview.png'), 'P');
  assert.equal(thumbOf(dir, { rig: 'layered' }), 'preview.png', '别的皮肤用 preview.png');
  assert.equal(thumbOf(dir, null), 'preview.png');
  // 角色页展示台（2026-11-21 像游戏选角）：几个姿势轮着换；缺的、重复的（导入时换成同一张图的）、指到外面的都不要
  const { posePreviews } = await import('../core/skins.js');
  for (const f of ['happy-2.webp', 'oops.webp', 'sleeping.webp']) fs.writeFileSync(path.join(dir, 'art', f), 'W');
  const poses = posePreviews(dir, { sprite: { poses: { idle: ['art/idle.webp'], happy: ['art/happy-2.webp'], proud: ['art/happy-2.webp'], oops: 'art/oops.webp', drink: ['art/missing.webp'], redhot: ['../../x.webp'], sleeping: ['art/sleeping.webp'] } } });
  assert.deepEqual(poses.map((p) => [p.key, p.label, p.file]), [['idle', '待机', 'art/idle.webp'], ['happy', '开心', 'art/happy-2.webp'], ['oops', '呜哇', 'art/oops.webp'], ['sleeping', '睡觉', 'art/sleeping.webp']]);
  assert.deepEqual(posePreviews(dir, { rig: 'layered' }), [], '不是姿势皮肤就没有');
  fs.rmSync(sandbox, { recursive: true, force: true });
}

// ── 页面脚本里的几个函数单独拿出来跑（2026-11-30）：一个够用的假 DOM，不开窗口 ─────────────
class FakeNode {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.parentNode = null;
    this.listeners = {};
    this.className = '';
    this.textContent = '';
    this.attrs = {};
    this.dataset = {};
    this.disabled = false;
    this.hidden = false;
  }
  get classList() {
    const names = () => this.className.split(/\s+/).filter(Boolean);
    return { contains: (name) => names().includes(name) };
  }
  get firstChild() { return this.children[0] || null; }
  append(...nodes) {
    for (const node of nodes) {
      if (!(node instanceof FakeNode)) continue;
      node.remove();
      node.parentNode = this;
      this.children.push(node);
    }
  }
  remove() {
    if (!this.parentNode) return;
    this.parentNode.children.splice(this.parentNode.children.indexOf(this), 1);
    this.parentNode = null;
  }
  replaceChildren(...nodes) { for (const child of [...this.children]) child.remove(); this.append(...nodes); }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  setAttribute(key, value) { this.attrs[key] = value; }
}
const fakeDocument = { createElement: (tag) => new FakeNode(tag) };
/** 从 settings.js 里按名字取出一个函数的源码（跳过参数里的花括号，按花括号配对找到函数体的结尾）。 */
function pick(name) {
  const start = js.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `settings.js 里没有 function ${name}`);
  let i = js.indexOf('(', start);
  for (let depth = 0; ; i += 1) { if (js[i] === '(') depth += 1; else if (js[i] === ')' && --depth === 0) break; }
  i = js.indexOf('{', i);
  for (let depth = 0; ; i += 1) { if (js[i] === '{') depth += 1; else if (js[i] === '}' && --depth === 0) break; }
  return js.slice(start, i + 1);
}
const el = new Function('document', `${pick('el')}\nreturn el;`)(fakeDocument);

// 评级显示成 SS / 银SS / 银S，不显示 X / XH / SH；上色的 class 还用原代号（2026-11-30 用户）
{
  const rankName = new Function(`${pick('rankName')}\nreturn rankName;`)();
  assert.deepEqual(['X', 'XH', 'SSH', 'SH', 'S', 'a', '', undefined].map(rankName), ['SS', '银SS', '银SS', '银S', 'S', 'A', '?', '?']);
  const playResult = new Function('rankName', 'RESULT', `${pick('playResult')}\nreturn playResult;`)(rankName, {});
  assert.equal(playResult({ result: 'finish', rank: 'SH', pp: 211 }), '银S 211pp');
  assert.ok(js.includes("(play.fullCombo ? 'FC' : rankName(play.rank))") && js.includes('RANK_CLASS(play.rank)'), '总览的方块写叫法，class 用原代号');
}

// 「下一步」每 1.5 秒刷新：内容没变就不重画，正在点的那一条还是原来那个元素（不然按下和松开之间换了元素，点击就丢了）
{
  assert.ok(js.includes("let stepsKey = '';"), '「下一步」记着上次画的内容');
  const ul = new FakeNode('ul');
  let drawn = 0;
  const setChildren = (node, ...children) => { drawn += 1; node.replaceChildren(...children.filter(Boolean)); };
  const jumps = [];
  const renderSteps = new Function('$', 'el', 'goto', 'setChildren', `let stepsKey = '';\n${pick('renderSteps')}\nreturn renderSteps;`)(() => ul, el, (s) => jumps.push(s), setChildren);
  const steps = [{ level: 'warn', text: '人设还是空的', hint: '去写几句', section: 'persona' }, { level: 'info', text: '连上 tosu 了', section: 'watch' }];
  renderSteps(steps);
  const first = ul.children[0];
  renderSteps(JSON.parse(JSON.stringify(steps)));
  assert.equal(drawn, 1, '内容一样：不重画');
  assert.equal(ul.children[0], first, '还是原来那个元素');
  first.listeners.click[0]();
  assert.deepEqual(jumps, ['persona'], '点了跳到那一页');
  renderSteps([steps[0], { ...steps[1], section: 'tts' }]);
  assert.equal(drawn, 2, '内容变了（连跳到哪一页也算）：重画');
  renderSteps([]);
  assert.equal(ul.children.length, 0, '没有了就清空');
}

// Breeze 音色下拉框：「— 选一个音色 —」选不了（选它会把音色存成空的）；存着的不在列表里时显示它，不是一片空白
{
  class FakeSelect extends FakeNode {
    constructor() { super('select'); this.selectedIndex = -1; this.type = 'select-one'; }
    get options() { return this.children; }
    set textContent(text) { if (this.children) this.replaceChildren(); }
    get textContent() { return ''; }
    get value() { return this.selectedIndex >= 0 ? this.children[this.selectedIndex].value : ''; }
    set value(v) { this.selectedIndex = this.children.findIndex((option) => option.value === v); }
    append(...nodes) { super.append(...nodes); if (this.selectedIndex < 0 && this.children.some((o) => !o.disabled)) this.selectedIndex = this.children.findIndex((o) => !o.disabled); }
  }
  const voices = [{ id: 'voc_a', name: '小A', gender: 'female', tone: ['甜'] }, { id: 'voc_b', name: '小B', gender: 'male', tone: [] }];
  const fill = (saved) => {
    const select = new FakeSelect();
    select.dataset.cfg = 'tts.breezeVoice';
    const latest = { config: { tts: { breezeVoice: saved } } };
    new Function('$', 'latest', 'document', `${pick('fillBreezeVoices')}\nreturn fillBreezeVoices;`)(() => select, latest, fakeDocument)(voices);
    return { select, latest };
  };
  const { select, latest } = fill('voc_abc123');
  assert.equal(select.options[0].value, '');
  assert.equal(select.options[0].disabled, true, '标题选不了，不会存成空的');
  assert.equal(select.selectedIndex, 0, '手填的音色不在列表里：显示标题');
  assert.equal(fill('voc_b').select.value, 'voc_b', '在列表里：选着它');
  // 之后刷新：设置里的音色换成了列表里没有的，下拉框回到标题，不再亮着上一个
  select.value = 'voc_a';
  latest.config.tts.breezeVoice = 'voc_zzz';
  latest.config.persona = { ownerPronoun: '他' };
  const fillInputs = new Function('$$', 'latest', 'document', 'getPath', 'syncPronoun', `${pick('fillInputs')}\nreturn fillInputs;`)(
    (selector) => (selector === '[data-cfg]' ? [select] : []), latest, { activeElement: null },
    (object, dotted) => dotted.split('.').reduce((value, key) => (value == null ? undefined : value[key]), object), () => {});
  fillInputs();
  assert.equal(select.selectedIndex, 0, '刷新后回到标题');
  latest.config.tts.breezeVoice = 'voc_b';
  fillInputs();
  assert.equal(select.value, 'voc_b');
}

// 点「更新到 x.y.z」：返回时已经在下载，按钮放开后还是点不了（不然再点一下弹「正在更新」的红色提示）
{
  assert.ok(/const result = await call\(data\.call\);[\s\S]*?\} finally \{\s*releaseButton\(button\);\s*\}/.test(js), 'data-call 按钮按完走 releaseButton');
  const nodes = { '#update-info': new FakeNode('div'), '#update-install': new FakeNode('button'), '#update-notes': new FakeNode('a'), '#update-check': new FakeNode('button') };
  nodes['#update-install'].id = 'update-install';
  nodes['#update-check'].id = 'update-check';
  const state = { latest: null };
  const releaseButton = new Function('$', 'state', `${pick('renderUpdate')}\n${pick('releaseButton').replace(/\blatest\b/g, 'state.latest')}\nreturn releaseButton;`)((s) => nodes[s], state);
  const update = { current: '1.0.0', phase: 'downloading', progress: { received: 0, total: 1048576 }, available: true, canInstall: true, latest: { version: '1.2.3', hasAsset: true, pageUrl: 'https://example.invalid/r' } };
  state.latest = { app: { update } };
  for (const id of ['#update-install', '#update-check']) {
    nodes[id].disabled = true;
    releaseButton(nodes[id]);
    assert.equal(nodes[id].disabled, true, `${id}：正在下载，放开后还是点不了`);
  }
  state.latest = { app: { update: { ...update, phase: null, progress: null } } };
  releaseButton(nodes['#update-install']);
  assert.equal(nodes['#update-install'].disabled, false, '没在更新：能点');
  const other = new FakeNode('button');
  other.disabled = true;
  state.latest = { app: { update } };
  releaseButton(other);
  assert.equal(other.disabled, false, '别的按钮照常放开');
}

// 提示最多 4 条：先挤掉成功的，红色的（要手动关）留着
{
  const host = new FakeNode('div');
  const toast = new Function('$', 'el', 'setTimeout', `${pick('toast')}\nreturn toast;`)(() => host, el, () => {});
  const titles = () => host.children.map((node) => node.children[0].textContent);
  toast('模型没通', { detail: '看看 Key', code: 'llm.auth', error: true });
  for (let i = 1; i <= 5; i += 1) toast(`已保存 ${i}`);
  assert.deepEqual(titles(), ['模型没通', '已保存 3', '已保存 4', '已保存 5'], '连着几个「已保存」挤不掉没看的错误');
  for (let i = 1; i <= 5; i += 1) toast(`错 ${i}`, { error: true });
  assert.deepEqual(titles(), ['错 2', '错 3', '错 4', '错 5'], '全是红色时挤掉最早的');
}

console.log('settings-page: ok');

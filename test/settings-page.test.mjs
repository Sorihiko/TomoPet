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
  assert.deepEqual(new Set(all(/data-secret="([^"]+)"/g)), new Set(['llm.apiKey', 'tts.accessKey', 'tts.breezeKey', 'osuApi.clientSecret', 'live.code', 'live.accessKeySecret']));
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
  assert.deepEqual(pages, ['overview', 'pet', 'watch', 'persona', 'llm', 'tts', 'obs', 'live', 'advanced'], '顺序：总览、角色、说话、人设、模型、语音、OBS、直播、高级（2026-11-22 用户；2026-12-02 加「直播」）');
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

// ── 直播页（2026-12-02）：设置项、密钥、按钮、开放平台的链接 ─────────────────────────
{
  const page = /<section class="page" data-page="live" id="live" hidden>([\s\S]*?)\n  <\/section>\n/.exec(html);
  assert.ok(page, '有「直播」这一页');
  const body = page[1];
  const inPage = (re) => [...body.matchAll(re)].map((m) => m[1]);
  const cfg = new Set(inPage(/data-cfg="([^"]+)"/g));
  const { DEFAULTS } = await import('../core/config.js');
  // live 段里除了两个密钥和 signerUrl（开发者自己调试签名服务用，不放界面上），每一项都能在页面上改
  const expected = Object.keys(DEFAULTS.live).filter((key) => !['code', 'accessKeySecret', 'signerUrl'].includes(key)).map((key) => `live.${key}`);
  for (const key of expected) assert.ok(cfg.has(key), `直播页缺设置项 ${key}`);
  for (const key of cfg) assert.ok(key.startsWith('live.') && key.slice(5) in DEFAULTS.live, `直播页的 ${key} 不是 live 段的设置项`);
  assert.deepEqual(new Set(inPage(/data-secret="([^"]+)"/g)), new Set(['live.code', 'live.accessKeySecret']), '身份码和 access_key_secret 是密钥输入框');
  assert.ok(/<input type="password" autocomplete="off" data-secret="live.code" placeholder="还没填">/.test(body), '身份码和别的 Key 一样：密码框、不自动填、placeholder 一样');
  assert.ok(body.includes('直播中心 → 我的直播间 → 身份码') && body.includes('只能连你自己的直播间'), '告诉他身份码在哪找');
  // 签名方式两个选项；选「自己的 key」才露出三项
  assert.deepEqual(inPage(/value="(service|local)" data-cfg="live.signer"/g), ['service', 'local']);
  assert.ok(body.includes('用 TomoPet 的签名服务（只填身份码）') && body.includes('用自己的开放平台 key'));
  const local = /<div id="live-local" hidden>([\s\S]*?)\n      <\/div>\n/.exec(body);
  assert.ok(local && ['live.appId', 'live.accessKeyId', 'live.accessKeySecret'].every((key) => local[1].includes(`"${key}"`)), '自己的 key 那三项在 #live-local 里，一开始藏着');
  assert.ok(local[1].includes('data-open-url="https://open-live.bilibili.com/"'), '有开放平台的链接');
  assert.ok(/<p class="note live-warn" id="live-no-service" hidden><b>TomoPet 的签名服务还没开通<\/b>[\s\S]*?用自己的开放平台 key/.test(body), '签名服务没开通时说清楚、叫他用自己的 key');
  const noService = /<p class="note live-warn" id="live-no-service" hidden>([\s\S]*?)<\/p>/.exec(body)[1];
  assert.ok(!/还在申请|审核|（/.test(noService), '只说签名服务还没开通，不替开发者猜原因（2026-12-02）');
  // 她怎么说：三种模式、打图时两种
  assert.deepEqual(inPage(/<option value="(read|reply|readThenReply)">/g), ['read', 'reply', 'readThenReply']);
  assert.ok(body.includes('>原样念出来<') && body.includes('>用她的口吻回应<') && body.includes('>先念出来再回应<'));
  assert.deepEqual(inPage(/value="(hold|normal)" data-cfg="live.duringPlay"/g), ['hold', 'normal']);
  assert.ok(body.includes('先攒着，休息段和选歌时再说（醒目留言照常）') && body.includes('>照常说<'));
  assert.ok(/<input type="number" min="2" max="120" data-cfg="live.minGapSec">/.test(body), '间隔的范围和设置一致');
  assert.ok(/<input type="number" min="0" max="10000" step="0.1" data-cfg="live.giftMinYuan">/.test(body));
  assert.ok(/<input type="number" min="1" max="50" data-cfg="live.maxQueue">/.test(body));
  // 礼物的两个子选项在一块（礼物关着时变淡）；关注摆着但点不了，说明为什么
  const gift = /<div class="live-sub" id="live-gift-opts">([\s\S]*?)\n      <\/div>\n/.exec(body);
  assert.ok(gift && gift[1].includes('data-cfg="live.thankFreeGifts"') && gift[1].includes('data-cfg="live.giftMinYuan"'));
  assert.ok(body.includes('人多时会很吵') && body.includes('限流'), '进房欢迎有提醒');
  const follow = /<label class="toggle disabled" id="live-follow"[^>]*>([\s\S]*?)<\/label>/.exec(body);
  assert.ok(follow && follow[1].includes('开放平台不提供关注消息') && /<input type="checkbox" class="switch" disabled/.test(follow[1]) && !follow[1].includes('data-cfg'), '关注：点不了、不存设置、说明原因');
  // 按钮、状态
  assert.deepEqual(inPage(/data-call="([^"]+)"/g), ['live.test', 'live.clear']);
  for (const id of ['live-status', 'live-counts', 'live-queue', 'live-last', 'live-local', 'live-no-service', 'live-gift-opts']) assert.ok(body.includes(`id="${id}"`), `缺 #${id}`);
  assert.ok(!/innerHTML/.test(js), '页面脚本不用 innerHTML');
  // 开放平台的地址在 api.js 允许打开的范围里
  const api = fs.readFileSync(path.join(ROOT, 'app', 'api.js'), 'utf8');
  assert.ok(api.includes("export const BILI_OPEN_LIVE_PAGE = 'https://open-live.bilibili.com/';") && api.includes('target === BILI_OPEN_LIVE_PAGE'), 'external.open 允许开放平台');
  // 页签：在 OBS 和高级之间，图标和别的一样是线条 svg
  assert.ok(/<a href="#obs" data-page="obs">[\s\S]*?<\/a>\n    <a href="#live" data-page="live"><svg viewBox="0 0 24 24">[\s\S]*?<\/svg><span>直播<\/span><\/a>\n    <a href="#advanced"/.test(html), '直播在 OBS 和高级之间');
  assert.ok(js.includes("'live.code': config.live && config.live.hasCode") && js.includes("'live.accessKeySecret': config.live && config.live.hasAccessKeySecret"), '已填的密钥显示「已填」');
  assert.ok(js.includes('renderLive(latest.live, config.live);'));
  assert.ok(fs.readFileSync(path.join(ROOT, 'app', 'smoke.js'), 'utf8').includes("'obs', 'live', 'advanced'"), '离屏自检也截直播页');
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
const fakeDocument = { createElement: (tag) => new FakeNode(tag), createTextNode: (text) => { const node = new FakeNode('#text'); node.textContent = text; return node; } };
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

// 「她最近说的」和总览气泡：直播间那几句不显示成 chat（2026-12-02）
{
  const KIND = /const KIND = (\{[^}]+\});/.exec(js)[1];
  const CHAT_KIND = /const CHAT_KIND = (\{[^}]+\});/.exec(js)?.[1];
  assert.ok(CHAT_KIND, 'settings.js 有 CHAT_KIND');
  const kindName = new Function(`const KIND = ${KIND};\nconst CHAT_KIND = ${CHAT_KIND};\n${pick('kindName')}\nreturn kindName;`)();
  assert.deepEqual(['danmaku', 'superchat', 'gift', 'guard', 'enter'].map((chat) => kindName({ kind: 'chat', chat })), ['回弹幕', '醒目留言', '礼物', '上舰', '进房']);
  assert.equal(kindName({ kind: 'chat' }), '直播间', '没记哪种（总览的 lastComment）');
  assert.equal(kindName({ kind: 'chat', chat: 'chat' }), '直播间');
  assert.equal(kindName({ kind: 'finish' }), '打完');
  assert.equal(kindName({ kind: 'finish', test: true }), '试一句');
  assert.equal(kindName({ kind: 'weird' }), 'weird');
  assert.ok(js.includes('${kindName(last)}') && js.includes('text: kindName(item) }'), '气泡和「她最近说的」都用 kindName');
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

// 直播页的显示（2026-12-02）：状态那一行、收到多少、排队
{
  const textOf = (nodes) => nodes.filter(Boolean).map((node) => node.textContent).join('|');
  const clock = (at) => `T${at}`;
  const pill = (text, kind) => el('span', { class: `pill ${kind}`, text });
  const counts = /const LIVE_COUNT_NAMES = (\[[^;]+\]);/.exec(js)[1];
  const fns = new Function('document', 'el', 'pill', 'clock', '$', 'setChildren',
    `const LIVE_COUNT_NAMES = ${counts};\n${pick('liveCountsText')}\n${pick('liveQueueText')}\n${pick('liveNoService')}\n${pick('liveStatusNodes')}\n${pick('renderLive')}\nreturn { liveCountsText, liveQueueText, liveNoService, liveStatusNodes, renderLive };`);
  const nodes = {};
  const $ = (selector) => {
    if (!nodes[selector]) {
      const node = new FakeNode('div');
      const on = new Set();
      Object.defineProperty(node, 'classList', { value: { on, toggle: (name, yes) => { if (yes) on.add(name); else on.delete(name); } } });
      nodes[selector] = node;
    }
    return nodes[selector];
  };
  const setChildren = (node, ...children) => node.replaceChildren(...children.filter(Boolean));
  const { liveCountsText, liveQueueText, liveNoService, liveStatusNodes, renderLive } = fns(fakeDocument, el, pill, clock, $, setChildren);
  const cfg = { enabled: true, signer: 'service', hasCode: true, appId: '', accessKeyId: '', hasAccessKeySecret: false, gift: true };
  assert.equal(liveCountsText({ danmaku: 12, superchat: 1, gift: 0, guard: 2, enter: 0, like: 30 }), '弹幕 12 · 醒目留言 1 · 上舰 2 · 点赞 30');
  assert.equal(liveCountsText({}), '还没有');
  assert.equal(liveCountsText(null), '还没有');
  assert.equal(liveQueueText({ queue: 3, said: 10, held: 2 }), '排着 3 条 · 已经说了 10 条 · 先攒着 2 条（打图中或难段前后）');
  assert.equal(liveQueueText({ queue: 0, said: 0, held: 0 }), '排着 0 条 · 已经说了 0 条');
  assert.equal(liveQueueText(null), '—');
  assert.equal(textOf(liveStatusNodes(null, cfg)), '用不了| 这个版本没有接 B 站直播间，重开程序试试。');
  assert.equal(textOf(liveStatusNodes({ state: 'live', anchorName: '<b>主播</b>', roomId: 123 }, cfg)), '已连上| 「<b>主播</b>」的直播间（123）', '主播名原样当字放');
  assert.equal(textOf(liveStatusNodes({ state: 'connecting' }, cfg)), '连接中…');
  assert.equal(textOf(liveStatusNodes({ state: 'off' }, { ...cfg, enabled: false })), '未开| 打开上面的「读直播间弹幕」就会连上。');
  const err = liveStatusNodes({ state: 'error', error: { code: 'live.bad-code', error: '身份码不对', hint: '重新复制身份码' } }, cfg);
  assert.equal(textOf(err), '没连上| 身份码不对|重新复制身份码|live.bad-code', '出错：哪里不对 + 该怎么办 + 错误码');
  assert.equal(err[0].className, 'pill bad');
  assert.equal(textOf(liveStatusNodes({ state: 'off' }, { ...cfg, hasCode: false })), '还没连上| 还没填身份码。');
  assert.equal(textOf(liveStatusNodes({ state: 'off' }, { ...cfg, signer: 'local', appId: '1' })), '还没连上| 自己的 key 还没填全。');
  assert.equal(textOf(liveStatusNodes({ state: 'off', serviceReady: false }, cfg)), '还没连上| TomoPet 的签名服务还没开通。');
  assert.equal(liveNoService({ serviceReady: false }, cfg), true);
  assert.equal(liveNoService({ serviceReady: true, error: { code: 'live.no-service' } }, cfg), true, '连的时候报了也算');
  assert.equal(liveNoService({ serviceReady: false }, { ...cfg, signer: 'local' }), false, '用自己的 key：不提');
  assert.equal(liveNoService(null, cfg), false);
  renderLive({ state: 'live', anchorName: '主播A', roomId: 9, serviceReady: true, counts: { danmaku: 2 }, lastMessageAt: 5, chat: { queue: 1, said: 4, held: 0, lastLine: { at: 7, text: '谢谢观众A', kind: 'gift' }, lastError: { error: '模型超时' } } }, { ...cfg, signer: 'local', gift: false });
  assert.deepEqual([$('#live-local').hidden, $('#live-no-service').hidden, $('#live-gift-opts').classList.on.has('off')], [false, true, true], '自己的 key：露出三项；礼物关着：子选项变淡');
  assert.equal($('#live-counts').textContent, '弹幕 2（最近一条 T5）');
  assert.equal($('#live-queue').textContent, '排着 1 条 · 已经说了 4 条');
  assert.equal($('#live-last').textContent, 'T7「谢谢观众A」　之后没说成：模型超时');
  assert.equal(textOf($('#live-status').children), '已连上| 「主播A」的直播间（9）');
  renderLive({ state: 'off', serviceReady: false, counts: {}, chat: null }, cfg);
  assert.deepEqual([$('#live-local').hidden, $('#live-no-service').hidden, $('#live-gift-opts').classList.on.has('off')], [true, false, false], '签名服务没开通：露出提示');
  renderLive(null, cfg);
  assert.deepEqual([$('#live-counts').textContent, $('#live-queue').textContent, $('#live-last').textContent], ['—', '—', '还没说过']);
}

console.log('settings-page: ok');

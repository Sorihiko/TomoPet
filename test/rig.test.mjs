/**
 * 分图层皮肤的渲染器（renderer/rig.ts）：用 esbuild 打成 node 能跑的模块，pixi.js 换成假的（只记位置、父子、顶点），
 * 浏览器对象（window / Image / Audio）也是假的。不真的画，只看节点摆在哪、挂没挂上、网格动没动。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'osu-pet-rig-'));
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

// 假的 pixi.js：rig.ts 用到的几个类，够它摆节点就行。
const FAKE_PIXI = `
class Point { constructor(x = 0, y = 0) { this.x = x; this.y = y; } set(x, y = x) { this.x = x; this.y = y; } }
export class Container {
  constructor() {
    this.position = new Point(); this.pivot = new Point(); this.scale = new Point(1, 1);
    this.children = []; this.parent = null; this.zIndex = 0; this.alpha = 1; this.rotation = 0;
  }
  get x() { return this.position.x; } set x(v) { this.position.x = v; }
  get y() { return this.position.y; } set y(v) { this.position.y = v; }
  addChild(child) {
    if (child.parent) child.parent.children.splice(child.parent.children.indexOf(child), 1);
    child.parent = this; this.children.push(child); return child;
  }
}
export class Sprite extends Container { constructor(texture) { super(); this.texture = texture; this.anchor = new Point(); } }
export class MeshSimple extends Container { constructor(o) { super(); this.texture = o.texture; this.vertices = o.vertices; this.uvs = o.uvs; this.indices = o.indices; } }
export class Texture { constructor(o) { this.source = o.source; } }
export class ImageSource { constructor(o) { this.resource = o.resource; } }
export class Application { async init() { this.canvas = {}; this.stage = new Container(); this.ticker = { add() {} }; } }
`;

const esbuild = await import('esbuild');
const outfile = path.join(sandbox, 'rig.mjs');
await esbuild.build({
  entryPoints: [path.join(ROOT, 'renderer', 'rig.ts')],
  outfile,
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  logLevel: 'silent',
  plugins: [{
    name: 'fake-pixi',
    setup(build) {
      build.onResolve({ filter: /^pixi\.js$/ }, () => ({ path: 'pixi.js', namespace: 'fake-pixi' }));
      build.onLoad({ filter: /.*/, namespace: 'fake-pixi' }, () => ({ contents: FAKE_PIXI, loader: 'js' }));
    },
  }],
});
const { PetRig } = await import(pathToFileURL(outfile).href);

// 假的浏览器
const audios = [];
globalThis.window = { devicePixelRatio: 1, innerWidth: 460, innerHeight: 490, addEventListener() {} };
globalThis.Image = class { decode() { return Promise.resolve(); } };
globalThis.Audio = class {
  constructor(src) { this.src = src; this.duration = 1.5; this.listeners = {}; audios.push(this); }
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
};

const manifest = (layers, rigOptions = {}, interaction) => ({
  schema: 1, id: 'test', name: 'test', rig: 'layered',
  canvas: { w: 1024, h: 1024 }, display: { scale: 0.44 }, hitbox: { x: 0, y: 0, w: 1024, h: 1024 },
  rigOptions, interaction, layers,
});
const layer = (id, role, group = 'head') => ({ id, file: `art/${id}.png`, group, role });
async function makeRig(m) {
  const rig = new PetRig(m, 'file:///skin/');
  await rig.init({ appendChild() {} });
  return rig;
}
const step = (rig, seconds) => { for (let t = 0; t < seconds; t += 0.016) rig.update(0.016); };

// ── 尾巴：没写 tailPivot 时用画布中心，位置和 pivot 要一致（不然整条尾巴往上飘半个画布）─────────
{
  const rig = await makeRig(manifest([layer('body', 'body', 'body'), layer('tail', 'tail', 'body'), layer('face', 'face')]));
  step(rig, 0.5);
  assert.equal(rig.tailWrap.pivot.y, 512);
  assert.ok(Math.abs(rig.tailWrap.y - rig.tailWrap.pivot.y) < 1e-9, `尾巴偏了 ${rig.tailWrap.y - rig.tailWrap.pivot.y}`);
  // 被摸尾巴：往上翘一点，摸完回原位
  rig.tailPet();
  rig.update(0.016);
  assert.ok(rig.tailWrap.y < rig.tailWrap.pivot.y);
  step(rig, 3);
  assert.ok(Math.abs(rig.tailWrap.y - rig.tailWrap.pivot.y) < 1e-9);

  const given = await makeRig(manifest([layer('tail', 'tail', 'body')], { tailPivot: [300, 700] }));
  step(given, 0.5);
  assert.deepEqual([given.tailWrap.pivot.x, given.tailWrap.pivot.y], [300, 700]);
  assert.ok(Math.abs(given.tailWrap.y - 700) < 1e-9);
}

// ── 元气皮肤（mouth.warp）：说话时脸颊网格真的往里瘪，闭嘴后回原样；阴影网格跟着一起变形 ──────────
{
  const warp = { cheeks: [{ cx: 440, cy: 460, rx: 60, ry: 60, dx: 14, dy: -4 }] };
  const moved = (rig) => {
    let max = 0;
    for (let i = 0; i < rig.faceBase.length; i += 1) max = Math.max(max, Math.abs(rig.faceMesh.vertices[i] - rig.faceBase[i]));
    return max;
  };
  const rig = await makeRig(manifest([layer('face', 'face'), layer('eye', 'eye.white.l')], { mouth: { warp } }));
  assert.equal(rig.mouthMode, 'dent');
  assert.notEqual(rig.faceMesh.vertices, rig.faceBase, '网格顶点要是一份拷贝，不能直接改 faceBase');
  step(rig, 0.2);
  assert.equal(moved(rig), 0);
  rig.setMouthOverride(1);
  step(rig, 0.5);
  assert.ok(moved(rig) > 10, `张嘴时脸颊没动（最大位移 ${moved(rig)}）`);
  rig.setMouthOverride(null);
  step(rig, 3);
  assert.equal(moved(rig), 0, '闭嘴后网格要回原样');

  const withDent = await makeRig(manifest([layer('face', 'face')], { mouth: { warp, dent: 'art/dent.png' } }));
  withDent.setMouthOverride(1);
  step(withDent, 0.5);
  assert.ok(moved(withDent) > 10);
  assert.deepEqual(Array.from(withDent.dentMesh.vertices), Array.from(withDent.faceMesh.vertices), '阴影网格要跟脸一起变形');
  assert.ok(withDent.dentMesh.alpha > 0.9);
}

// ── 只给了张嘴叠加图（闭嘴画在脸上、没有 mouth 图层）：叠加图也要挂到头上，排在脸上面、眼睛下面 ────────
{
  const rig = await makeRig(manifest([layer('body', 'body', 'body'), layer('face', 'face'), layer('eye', 'eye.white.l')], { mouth: { open: 'art/open.png' } }));
  assert.equal(rig.mouthMode, 'swap');
  assert.equal(rig.mouthWrap.parent, rig.head, '张嘴叠加图没挂到头上，永远画不出来');
  assert.equal(rig.mouthOpenSprite.parent, rig.mouthWrap);
  const eye = rig.sprites.get('eye');
  assert.ok(rig.mouthWrap.zIndex > rig.faceIndex && rig.mouthWrap.zIndex < eye.zIndex, `嘴的层级 ${rig.mouthWrap.zIndex}`);
  rig.setMouthOverride(1);
  step(rig, 0.5);
  assert.ok(rig.mouthOpenSprite.alpha > 0.9);

  // 有 mouth 图层时照旧：嘴容器就在那一层
  const usual = await makeRig(manifest([layer('face', 'face'), layer('mouth', 'mouth'), layer('eye', 'eye.white.l')], { mouth: { open: 'art/open.png' } }));
  assert.equal(usual.mouthWrap.parent, usual.head);
  assert.equal(usual.mouthWrap.zIndex, 1);
  assert.equal(usual.mouthBase.parent, usual.mouthWrap);
}

// ── 音效加载好了写一行日志：桌面窗口走 window.petHost.log，OBS 页面没有宿主就不写，都不能抛错 ─────────
{
  const logs = [];
  window.petHost = { log: (text) => logs.push(text) };
  audios.length = 0;
  const rig = await makeRig(manifest([layer('face', 'face')], {}, { sounds: { pat: 'sfx/pat.wav' } }));
  assert.equal(rig.soundPool.get('pat').els.length, 3);
  const ready = audios[0].listeners.canplaythrough;
  assert.equal(ready.length, 1);
  assert.doesNotThrow(() => ready[0]());
  assert.deepEqual(logs, ['[sfx] pat ready 1.50s']);

  delete window.petHost;
  audios.length = 0;
  await makeRig(manifest([layer('face', 'face')], {}, { sounds: { pat: 'sfx/pat.wav' } }));
  assert.doesNotThrow(() => audios[0].listeners.canplaythrough[0](), '没有宿主（OBS 页面）时不能抛错');
}

fs.rmSync(sandbox, { recursive: true, force: true });
console.log('rig: ok');

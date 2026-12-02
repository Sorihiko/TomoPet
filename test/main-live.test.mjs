/**
 * main.js 里接直播间的几处（2026-12-02）：main.js 要 electron、跑不了 node 测试，钉源码，能单拿出来跑的就拿出来跑。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const main = fs.readFileSync(path.join(ROOT, 'app', 'main.js'), 'utf8');

// 签名服务算设置好：有地址就行（设置里填的或者程序带的默认值）。用签名服务时程序不发 app_id，app_id 只在服务里
{
  const src = /const liveServiceReady = (\(\) => .*);\n/.exec(main);
  assert.ok(src, 'main.js 里有 liveServiceReady');
  assert.ok(!main.includes('DEFAULT_APP_ID'), '程序不带 app_id');
  const ready = (live, { url = '' } = {}) => new Function('cfg', 'DEFAULT_SIGNER_URL', `return ${src[1]};`)(() => ({ live }), url)();
  assert.equal(ready({ signerUrl: '', appId: '' }), false, '没有地址');
  assert.equal(ready({ signerUrl: '', appId: '456' }), false, '设置里的 appId 是「自己的 key」用的，不算签名服务');
  assert.equal(ready({ signerUrl: '', appId: '' }, { url: 'https://s.example/v1/sign' }), true, '程序带的地址');
  assert.equal(ready({ signerUrl: 'https://s.example/v1/sign', appId: '' }), true, '设置里填的地址');
}

// 连 B 站走 electron 的 net.fetch（系统代理，和自动更新一样）；自检时一用就失败
{
  const bili = /const biliOpen = createBiliOpen\(\{([\s\S]*?)\n  \}\);/.exec(main);
  assert.ok(bili, 'main.js 里有 createBiliOpen');
  assert.ok(bili[1].includes('fetchImpl: smoke.smoke ? noNetwork : (url, init) => net.fetch(url, init),'), 'bili-open 用 net.fetch');
  assert.ok(main.includes('fetchImpl: (url, init) => net.fetch(url, init),'), '自动更新也是 net.fetch');
}

// 托盘有「读直播间弹幕」，挨着「看你打 osu!」，走 saveConfig 存 live.enabled
{
  const lines = main.split('\n');
  const at = lines.findIndex((line) => line.includes("label: '看你打 osu!'"));
  assert.ok(at >= 0);
  assert.match(lines[at + 1], /\{ label: '读直播间弹幕', type: 'checkbox', checked: now\.live\.enabled, click: \(item\) => \{ if \(!saveConfig\(\{ live: \{ enabled: item\.checked \} \}, '开关「读直播间弹幕」', \{ tell: true \}\)\) onConfigChanged\(\); \} \},/, '紧跟在「看你打 osu!」后面');
}

// 退出：直播间开过就先等那一场结束再退；没开过（off）不拦、直接收拾
{
  const src = /\n  (let liveStopped = false;\n  app\.on\('before-quit', [\s\S]*?\n  \}\);)\n/.exec(main);
  assert.ok(src, 'main.js 里有 before-quit');
  const run = (state) => {
    const calls = [];
    let handler = null;
    let ended = null;
    const app = { on: (name, fn) => { if (name === 'before-quit') handler = fn; }, quit: () => calls.push('quit') };
    const biliOpen = { status: () => { if (state instanceof Error) throw state; return { state }; } };
    const stopLive = () => { calls.push('stopLive'); return new Promise((resolve) => { ended = resolve; }); };
    const stopper = (name) => ({ stop: () => calls.push(name), destroy: () => calls.push(name) });
    new Function('app', 'biliOpen', 'stopLive', 'liveChat', 'updater', 'service', 'pet', 'overlay', 'log', src[1])(
      app, biliOpen, stopLive, stopper('liveChat'), stopper('updater'), stopper('service'), stopper('pet'), stopper('overlay'), () => {});
    const event = { prevented: false, preventDefault() { this.prevented = true; } };
    handler(event);
    return { calls, event, handler, ended: () => ended && ended() };
  };
  const off = run('off');
  assert.equal(off.event.prevented, false, '没开过：不拦');
  assert.deepEqual(off.calls, ['liveChat', 'updater', 'service', 'pet', 'overlay'], '直接收拾');
  const broken = run(new Error('坏了'));
  assert.equal(broken.event.prevented, false, '读不到状态也不拦');
  for (const state of ['live', 'connecting', 'error']) {
    const on = run(state);
    assert.equal(on.event.prevented, true, `${state}：拦下来`);
    assert.deepEqual(on.calls, ['stopLive'], `${state}：先结束那一场`);
    on.ended();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(on.calls, ['stopLive', 'quit'], '结束了再退');
    const again = { prevented: false, preventDefault() { this.prevented = true; } };
    on.handler(again);
    assert.equal(again.prevented, false, '第二次进来不拦');
    assert.deepEqual(on.calls.slice(2), ['updater', 'service', 'pet', 'overlay'], '照常收拾');
  }
}

console.log('main-live: ok');

/**
 * B 站直播开放平台（core/bili-open.js）：WebSocket 包的打包 / 拆包（zlib、brotli 套娃）、每种消息 → 统一事件。
 * 场次流程（开 / 心跳 / 重连 / 重开 / 停）、错误码、签名服务（含不怀好意的回复）、test()。
 * 不连真的 B 站：网络、WebSocket、时钟全是假的。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { CMD, OP, biliError, checkSigned, createBiliOpen, decodePackets, encodePacket, normalizeCommand } from '../core/bili-open.js';
import { OPEN_LIVE_HOST, md5Hex, signHeaders } from '../core/bili-sign.js';

const unhandled = [];
process.on('unhandledRejection', (error) => unhandled.push(error));

// ── 打包 / 拆包 ───────────────────────────────────────────────────────────────
const serverPacket = (op, body, ver = 0) => encodePacket(op, body, { ver, seq: 0 });
{
  const p = encodePacket(OP.AUTH, '{"roomid":1,"key":"k"}');
  assert.equal(p.readUInt32BE(0), p.length, '包长含包头');
  assert.equal(p.readUInt16BE(4), 16);
  assert.equal(p.readUInt16BE(6), 1, '客户端 ver = 1');
  assert.equal(p.readUInt32BE(8), 7);
  assert.equal(p.readUInt32BE(12), 1, 'seq = 1');
  assert.equal(p.subarray(16).toString('utf8'), '{"roomid":1,"key":"k"}', '认证串原样');
  assert.equal(encodePacket(OP.HEARTBEAT).length, 16, '空 body');
  assert.equal(encodePacket(OP.HEARTBEAT, { a: 1 }).subarray(16).toString(), '{"a":1}');

  // 一帧里两个 JSON 包
  const a = serverPacket(OP.MESSAGE, JSON.stringify({ cmd: 'A', data: { x: '中文' } }));
  const b = serverPacket(OP.MESSAGE, JSON.stringify({ cmd: 'B', data: {} }));
  const two = decodePackets(Buffer.concat([a, b]));
  assert.deepEqual(two.map((x) => JSON.parse(x.body.toString()).cmd), ['A', 'B']);
  assert.equal(JSON.parse(two[0].body.toString()).data.x, '中文');

  // ver 2（zlib）里装两个包
  const zipped = serverPacket(OP.MESSAGE, zlib.deflateSync(Buffer.concat([a, b])), 2);
  assert.deepEqual(decodePackets(zipped).map((x) => JSON.parse(x.body.toString()).cmd), ['A', 'B']);
  // 不带 zlib 头的裸 deflate 也认
  assert.deepEqual(decodePackets(serverPacket(OP.MESSAGE, zlib.deflateRawSync(a), 2)).map((x) => JSON.parse(x.body.toString()).cmd), ['A']);
  // ver 3（brotli）里套 ver 2，再跟一个普通包
  const brotli = serverPacket(OP.MESSAGE, zlib.brotliCompressSync(Buffer.concat([zipped, a])), 3);
  assert.deepEqual(decodePackets(Buffer.concat([brotli, b])).map((x) => JSON.parse(x.body.toString()).cmd), ['A', 'B', 'A', 'B']);

  // op 8 / op 3
  const auth = decodePackets(serverPacket(OP.AUTH_REPLY, '{"code":0}'));
  assert.equal(auth[0].op, 8);
  assert.equal(JSON.parse(auth[0].body.toString()).code, 0);
  const hb = Buffer.concat([serverPacket(OP.HEARTBEAT_REPLY, Buffer.from([0, 0, 0x30, 0x39])), Buffer.from('[object Object]')]);
  hb.writeUInt32BE(20, 0);
  assert.deepEqual(decodePackets(hb), [{ op: 3, ver: 0, popularity: 12345 }], '心跳回复：前 4 字节是人气，后面的回显不往下切');

  // 坏的 / 半截的：停下，不抛
  assert.deepEqual(decodePackets(Buffer.alloc(5)), []);
  const truncated = Buffer.concat([a, b.subarray(0, 20)]);
  assert.equal(decodePackets(truncated).length, 1, '半截的包丢掉，前面的照样返回');
  const badHead = Buffer.from(a); badHead.writeUInt16BE(4, 4);
  assert.deepEqual(decodePackets(badHead), []);
  assert.throws(() => decodePackets(serverPacket(OP.MESSAGE, Buffer.from('not zlib at all'), 2)), '解压失败抛错（调用方记日志）');
  // 套娃太深
  let deep = a;
  for (let i = 0; i < 5; i += 1) deep = serverPacket(OP.MESSAGE, zlib.deflateSync(deep), 2);
  assert.throws(() => decodePackets(deep), /太深/);
  // ArrayBuffer / Uint8Array 也收
  assert.equal(decodePackets(new Uint8Array(a)).length, 1);
}

// ── 每种消息 → 统一事件（样本照 open-spec B6）─────────────────────────────────
const AT = 1_764_633_600_000;
{
  const dm = normalizeCommand({ cmd: 'LIVE_OPEN_PLATFORM_DM', data: { room_id: 22018648, uid: 0, open_id: '39b8fedb-60a5-4e29-ac75-b16955f7e632', union_id: '', uname: '观众A', uface: 'https://i0.hdslb.com/bfs/face/x.jpg', msg: '主播好', msg_id: '57a7c676-ff00-4967-bb09-03e800ab0f4d', fans_medal_level: 12, fans_medal_name: '勋章', fans_medal_wearing_status: true, guard_level: 3, timestamp: 1732175513, emoji_img_url: '', dm_type: 0, glory_level: 10, reply_open_id: '', reply_uname: '', is_admin: 0 } }, AT);
  assert.deepEqual(dm, {
    type: 'danmaku', id: '57a7c676-ff00-4967-bb09-03e800ab0f4d', at: AT,
    user: { name: '观众A', openId: '39b8fedb-60a5-4e29-ac75-b16955f7e632', guardLevel: 3, medalName: '勋章', medalLevel: 12, medalWearing: true },
    text: '主播好', isEmoji: false, isAdmin: false, emojiUrl: '', replyTo: null,
  });
  const emoji = normalizeCommand({ cmd: CMD.DM, data: { uname: 'x', msg: '[dog]', msg_id: 'e1', dm_type: 1, emoji_img_url: 'https://i0.hdslb.com/e.png', is_admin: 1, reply_uname: '观众B' } }, AT);
  assert.equal(emoji.isEmoji, true);
  assert.equal(emoji.isAdmin, true);
  assert.equal(emoji.replyTo, '观众B');
  const mirror = normalizeCommand({ cmd: CMD.DM_MIRROR, data: { room_id: 1, msg: '隔壁的', msg_id: 'm1', timestamp: 1, emoji_img_url: '', dm_type: 0, uname: '不该出现' } }, AT);
  assert.equal(mirror.type, 'danmaku');
  assert.equal(mirror.mirror, true);
  assert.equal(mirror.user.name, '', '镜像弹幕不带发送人');
  assert.equal(normalizeCommand({ cmd: CMD.DM, data: { msg: 'x'.repeat(5000) } }, AT).text.length, 500, '太长的截断');

  const gift = normalizeCommand({ cmd: 'LIVE_OPEN_PLATFORM_SEND_GIFT', data: { room_id: 22018648, uid: 0, open_id: 'o1', union_id: '', uname: '观众A', uface: '', gift_id: 31036, gift_name: '小花花', gift_num: 5, price: 100, r_price: 100, paid: true, fans_medal_level: 0, fans_medal_name: '', fans_medal_wearing_status: false, guard_level: 0, timestamp: 1732175513, msg_id: 'g1', anchor_info: { uid: 0, open_id: 'a', union_id: '', uname: '主播', uface: '' }, gift_icon: 'https://x.png', combo_gift: false, combo_info: { combo_base_num: 0, combo_count: 0, combo_id: 'c-1', combo_timeout: 0 }, blind_gift: { blind_gift_id: 0, status: false } } }, AT);
  assert.deepEqual({ type: gift.type, id: gift.id, giftName: gift.giftName, num: gift.num, paid: gift.paid, priceYuan: gift.priceYuan, comboId: gift.comboId, name: gift.user.name }, { type: 'gift', id: 'g1', giftName: '小花花', num: 5, paid: true, priceYuan: 0.5, comboId: 'c-1', name: '观众A' });
  const free = normalizeCommand({ cmd: CMD.GIFT, data: { gift_name: '辣条', gift_num: 10, price: 100, r_price: 100, paid: false, msg_id: 'g2' } }, AT);
  assert.equal(free.priceYuan, 0, '免费礼物的价格是银瓜子，不算钱');
  assert.equal(free.comboId, '', '没有 combo_info 也行');

  const sc = normalizeCommand({ cmd: 'LIVE_OPEN_PLATFORM_SUPER_CHAT', data: { room_id: 22018648, uid: 0, open_id: 'o1', union_id: '', uname: '观众A', uface: '', message_id: 11223344, message: '加油！', msg_id: 's1', rmb: 30, timestamp: 1732175513, start_time: 1732175513, end_time: 1732175573, guard_level: 2, fans_medal_level: 26, fans_medal_name: 'aw4ifC', fans_medal_wearing_status: true } }, AT);
  assert.deepEqual({ type: sc.type, scId: sc.scId, text: sc.text, priceYuan: sc.priceYuan, durationSec: sc.durationSec, guard: sc.user.guardLevel }, { type: 'superchat', scId: 11223344, text: '加油！', priceYuan: 30, durationSec: 60, guard: 2 });

  assert.deepEqual(normalizeCommand({ cmd: 'LIVE_OPEN_PLATFORM_SUPER_CHAT_DEL', data: { room_id: 1, message_ids: [1, 2], msg_id: '' } }, AT), { type: 'superchat_del', at: AT, scIds: [1, 2] });

  const guard = normalizeCommand({ cmd: 'LIVE_OPEN_PLATFORM_GUARD', data: { user_info: { uid: 0, open_id: '39b8fedb-x', union_id: 'U_05ad', uname: '舰长大人', uface: 'http://i0.hdslb.com/bfs/face/x.jpg' }, guard_level: 3, guard_num: 1, guard_unit: '月', price: 198000, fans_medal_level: 24, fans_medal_name: 'aw4ifC', fans_medal_wearing_status: false, timestamp: 1653555128, room_id: 460695, msg_id: '' } }, AT);
  assert.deepEqual({ type: guard.type, level: guard.level, levelName: guard.levelName, num: guard.num, unit: guard.unit, priceYuan: guard.priceYuan, name: guard.user.name, openId: guard.user.openId, medal: guard.user.medalLevel }, { type: 'guard', level: 3, levelName: '舰长', num: 1, unit: '月', priceYuan: 198, name: '舰长大人', openId: '39b8fedb-x', medal: 24 });
  assert.equal(normalizeCommand({ cmd: CMD.GUARD, data: { guard_level: 1, guard_num: 3, guard_unit: '月', price: 19998000 } }, AT).priceYuan, 59994);
  assert.equal(normalizeCommand({ cmd: CMD.GUARD, data: { guard_level: 2, guard_num: 1, guard_unit: '月', price: 1998000 } }, AT).levelName, '提督');

  const like = normalizeCommand({ cmd: 'LIVE_OPEN_PLATFORM_LIKE', data: { uname: '哔哩哔哩直播', uid: 0, open_id: '39b8fedb-x', union_id: 'U', uface: '', timestamp: 1685946262, like_text: '为主播点赞了', like_count: 114, fans_medal_wearing_status: false, fans_medal_name: '', fans_medal_level: 0, msg_id: '57a7', room_id: 1 } }, AT);
  assert.equal(like.type, 'like');
  assert.equal(like.count, 114);
  assert.equal(like.user.name, '哔哩哔哩直播');

  const enter = normalizeCommand({ cmd: 'LIVE_OPEN_PLATFORM_LIVE_ROOM_ENTER', data: { room_id: 1, uface: '', uname: '观众B', open_id: 'o2', union_id: '', timestamp: 1732175513 } }, AT);
  assert.equal(enter.type, 'enter');
  assert.equal(enter.user.name, '观众B');
  assert.equal(enter.user.openId, 'o2');
  assert.equal(enter.id, '', '进房没有 msg_id');

  const start = normalizeCommand({ cmd: 'LIVE_OPEN_PLATFORM_LIVE_START', data: { area_name: '户外', open_id: 'a', union_id: 'U', room_id: 22018648, timestamp: 1732175513, title: '标题' } }, AT);
  assert.deepEqual({ type: start.type, title: start.title, at: start.at }, { type: 'live_start', title: '标题', at: AT });
  assert.equal(normalizeCommand({ cmd: CMD.LIVE_END, data: { title: '下播' } }, AT).type, 'live_end');

  assert.equal(normalizeCommand({ cmd: CMD.INTERACTION_END, data: { game_id: 'x' } }, AT), null, 'INTERACTION_END 内部处理');
  assert.equal(normalizeCommand({ cmd: 'OPEN_LIVEROOM_INTERACT_WORD', data: {} }, AT), null, '关注：身份码应用收不到');
  assert.equal(normalizeCommand(null, AT), null);
  assert.equal(normalizeCommand({ cmd: CMD.DM, data: null }, AT).text, '', 'data 不是对象也不炸');
}

// ══ 场次的整个流程：假时钟 + 假网络 + 假 WebSocket ══════════════════════════════
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'tomopet-bili-'));
const flush = async () => { for (let i = 0; i < 30; i += 1) await new Promise((resolve) => setImmediate(resolve)); };

function fakeClock(start = AT) {
  let t = start;
  let seq = 0;
  const queue = new Set();
  return {
    now: () => t,
    setTimeout(fn, ms) {
      seq += 1;
      const h = { at: t + Math.max(0, Number(ms) || 0), seq, fn, unref() { return h; } };
      queue.add(h);
      return h;
    },
    clearTimeout(h) { queue.delete(h); },
    pending: () => queue.size,
    async advance(ms = 0) {
      const end = t + ms;
      await flush();
      for (;;) {
        let next = null;
        for (const h of queue) if (!next || h.at < next.at || (h.at === next.at && h.seq < next.seq)) next = h;
        if (!next || next.at > end) break;
        queue.delete(next);
        t = Math.max(t, next.at);
        next.fn();
        await flush();
      }
      t = end;
      await flush();
    },
  };
}

class FakeWS {
  static instances = [];
  static autoReply = true;   // 收到 op 2 就回 op 3（像真的服务器那样）
  constructor(url) {
    this.url = url;
    this.sent = [];
    this.readyState = 0;
    this.closed = false;
    this.handlers = {};
    FakeWS.instances.push(this);
  }
  addEventListener(type, fn) { (this.handlers[type] ||= []).push(fn); }
  emit(type, event = {}) { for (const fn of this.handlers[type] || []) fn(event); }
  send(data) {
    const buf = Buffer.from(data);
    this.sent.push(buf);
    if (FakeWS.autoReply && buf.readUInt32BE(8) === OP.HEARTBEAT) queueMicrotask(() => { if (!this.closed) this.push(serverPacket(OP.HEARTBEAT_REPLY, Buffer.from([0, 0, 0, 1]), 1)); });
  }
  close() { this.closed = true; this.readyState = 3; }
  open() { this.readyState = 1; this.emit('open'); }
  push(buf) { this.emit('message', { data: buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) }); }
  authOk() { this.push(serverPacket(OP.AUTH_REPLY, '{"code":0}')); }
  drop(code = 1006) { this.readyState = 3; this.emit('close', { code }); }
  ops() { return this.sent.map((b) => b.readUInt32BE(8)); }
}
const lastWs = () => FakeWS.instances[FakeWS.instances.length - 1];

const AUTH = '{"roomid":22018648,"protover":2,"uid":0,"key":"SECRET-AUTH-BODY"}';
const LINKS = ['wss://a.example/sub', 'wss://b.example/sub'];
const startData = (gameId) => ({ game_info: { game_id: gameId }, websocket_info: { auth_body: AUTH, wss_link: LINKS }, anchor_info: { room_id: 22018648, uname: '主播X', uface: '', uid: 0, open_id: 'anchor-open' } });
const ok = (data = {}) => ({ code: 0, message: '0', request_id: 'req-1', data });
const fail = (code) => ({ code, message: `错误 ${code}`, request_id: 'req-err', data: {} });
const msg = (cmd, data) => serverPacket(OP.MESSAGE, JSON.stringify({ cmd, data }));
const dm = (id, text = '主播好') => msg(CMD.DM, { uname: '观众A', open_id: 'o1', msg: text, msg_id: id, guard_level: 0, dm_type: 0, is_admin: 0 });

function makeNet(handler) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const call = { url: String(url), method: init.method, body: init.body, headers: { ...init.headers }, redirect: init.redirect };
    try { call.json = JSON.parse(init.body); } catch {}
    calls.push(call);
    const out = await handler(call);
    if (out?.__redirect) {
      // 像真的 fetch：redirect: 'error' 就报错；默认跟着 307 / 308 原样再 POST 一遍
      if (init.redirect === 'error') throw new TypeError('fetch failed: unexpected redirect');
      return fetch(out.__redirect, init);
    }
    const status = out?.__status ?? 200;
    const text = out?.__text ?? JSON.stringify(out?.__body ?? out);
    return { ok: status >= 200 && status < 300, status, text: async () => text };
  };
  const of = (op) => calls.filter((c) => c.url === `${OPEN_LIVE_HOST}/v2/app/${op}`);
  return { fetch, calls, of };
}
/** B 站的假接口：start 依次给 game-1、game-2…；over[op](call) 返回非 undefined 时用它的。 */
function bili(over = {}) {
  let n = 0;
  return (call) => {
    const op = call.url.startsWith(`${OPEN_LIVE_HOST}/v2/app/`) ? call.url.slice(`${OPEN_LIVE_HOST}/v2/app/`.length) : '';
    const custom = over[op]?.(call);
    if (custom !== undefined) return custom;
    if (op === 'start') { n += 1; return ok(startData(`game-${n}`)); }
    if (op === 'heartbeat' || op === 'end') return ok({});
    throw new Error(`没想到的请求 ${call.url}`);
  };
}

const LOCAL = Object.freeze({ enabled: true, code: 'ABCDEF123456', signer: 'local', signerUrl: '', appId: '1700000000000', accessKeyId: 'AKID_TEST_0001', accessKeySecret: 'SECRET_TEST_abcdef0123456789' });
const SECRETS = ['ABCDEF123456', 'SECRET_TEST_abcdef0123456789', 'SECRET-AUTH-BODY', 'worker-secret'];
const allLogs = [];
let fileSeq = 0;

function harness({ cfg = { ...LOCAL }, handler = bili(), timing = {}, withState = true } = {}) {
  const clock = fakeClock();
  const logs = [];
  const net = makeNet(handler);
  FakeWS.instances = [];
  FakeWS.autoReply = true;
  fileSeq += 1;
  const stateFile = withState ? path.join(sandbox, `bili-open-${fileSeq}.json`) : undefined;
  const live = createBiliOpen({ config: () => cfg, fetchImpl: net.fetch, WebSocketImpl: FakeWS, stateFile, log: (line) => { logs.push(line); allLogs.push(line); }, now: clock.now, timers: clock, timing });
  const events = [];
  live.onMessage((event) => events.push(event));
  const state = () => (stateFile && fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : null);
  return { clock, logs, net, live, events, cfg, stateFile, state };
}
const expectCode = async (promise, code) => assert.rejects(promise, (error) => { assert.equal(error.code, code, `${error.code}：${error.message}`); assert.ok(error.message && error.hint, `${code} 要带 error 和 hint`); return true; });

// ── 本地签名：开场次 → 连弹幕 → 收消息 → 心跳 → 断线重连 → 连续失败重开 → 7003 → INTERACTION_END → 停 ──
{
  const h = bili({});
  let hbAnswer = null;
  const t = harness({ handler: (call) => (call.url.endsWith('/heartbeat') && hbAnswer ? hbAnswer(call) : h(call)) });
  const { clock, net, live, events } = t;
  assert.equal(live.status().state, 'off');
  live.sync();
  assert.equal(live.status().state, 'connecting');
  await clock.advance(0);

  // start：body 原样、签名对、app_id 是数字
  const start = net.of('start')[0];
  assert.equal(start.method, 'POST');
  assert.equal(start.body, '{"code":"ABCDEF123456","app_id":1700000000000}');
  assert.equal(start.headers['Content-Type'], 'application/json');
  assert.equal(start.headers.Accept, 'application/json');
  assert.equal(start.headers['x-bili-content-md5'], md5Hex(start.body));
  assert.equal(start.headers['x-bili-accesskeyid'], 'AKID_TEST_0001');
  assert.equal(start.headers['x-bili-timestamp'], String(Math.floor(AT / 1000)), '时间戳是秒（用注入的时钟）');
  const resigned = signHeaders({ body: start.body, accessKeyId: LOCAL.accessKeyId, accessKeySecret: LOCAL.accessKeySecret, nonce: start.headers['x-bili-signature-nonce'], timestamp: Number(start.headers['x-bili-timestamp']) });
  assert.equal(start.headers.Authorization, resigned.Authorization);
  assert.deepEqual(t.state(), { signer: 'local', appId: '1700000000000', gameId: 'game-1', startedAt: AT }, '一开就记下来');

  // WebSocket：第一个地址，arraybuffer，op 7 带认证串
  const ws1 = lastWs();
  assert.equal(ws1.url, LINKS[0]);
  assert.equal(ws1.binaryType, 'arraybuffer');
  ws1.open();
  assert.deepEqual(ws1.ops(), [OP.AUTH]);
  assert.equal(ws1.sent[0].subarray(16).toString(), AUTH);
  assert.equal(live.status().state, 'connecting', '没收到 op 8 不算连上');
  ws1.authOk();
  await flush();
  const s1 = live.status();
  assert.equal(s1.state, 'live');
  assert.equal(s1.roomId, 22018648);
  assert.equal(s1.anchorName, '主播X');
  assert.equal(s1.connectedAt, AT);
  assert.equal(s1.signer, 'local');
  assert.equal(s1.error, null);
  assert.deepEqual(ws1.ops().slice(0, 2), [OP.AUTH, OP.HEARTBEAT], 'op 8 之后马上发心跳');

  // 消息：zlib 打包的两条（同一个 msg_id）只出一条；再来一遍也不出
  ws1.push(serverPacket(OP.MESSAGE, zlib.deflateSync(Buffer.concat([dm('m-1'), dm('m-1'), dm('m-2', '第二条')])), 2));
  ws1.push(dm('m-1'));
  assert.deepEqual(events.map((e) => [e.type, e.id, e.text]), [['danmaku', 'm-1', '主播好'], ['danmaku', 'm-2', '第二条']]);
  assert.equal(events[0].at, AT);
  ws1.push(msg(CMD.LIKE, { uname: 'x', open_id: 'o', like_count: 3 }));
  ws1.push(msg(CMD.LIKE, { uname: 'x', open_id: 'o', like_count: 3 }));
  assert.equal(events.filter((e) => e.type === 'like').length, 2, '没有 msg_id 的不去重');
  ws1.push(msg('OPEN_LIVEROOM_INTERACT_WORD', {}));
  ws1.push(msg('OPEN_LIVEROOM_INTERACT_WORD', {}));
  assert.equal(t.logs.filter((l) => l.includes('OPEN_LIVEROOM_INTERACT_WORD')).length, 1, '不认识的类型只记一次');
  assert.deepEqual(live.status().counts, { danmaku: 2, superchat: 0, gift: 0, guard: 0, enter: 0, like: 2 });
  assert.equal(live.status().lastMessageAt, AT);

  // 20 秒：场次心跳 + WebSocket 心跳
  await clock.advance(20_000);
  assert.equal(net.of('heartbeat').length, 1);
  assert.equal(net.of('heartbeat')[0].body, '{"game_id":"game-1"}');
  assert.equal(ws1.ops().filter((op) => op === OP.HEARTBEAT).length, 2);
  await clock.advance(40_000);
  assert.equal(net.of('heartbeat').length, 3);
  assert.equal(live.status().state, 'live', '一直有心跳回复：不会当成没数据');

  // 断线：1 秒后连下一个地址，同一个认证串，不重新开场次
  ws1.drop();
  assert.equal(live.status().state, 'connecting');
  await clock.advance(999);
  assert.equal(FakeWS.instances.length, 1);
  await clock.advance(1);
  const ws2 = lastWs();
  assert.equal(ws2.url, LINKS[1], '换下一个地址');
  ws2.open();
  assert.equal(ws2.sent[0].subarray(16).toString(), AUTH);
  ws2.authOk();
  await flush();
  assert.equal(live.status().state, 'live');
  assert.equal(net.of('start').length, 1);

  // 连续失败 max(3, 2) = 3 次：结束这一场，重新开
  ws2.drop();
  await clock.advance(2_000);
  const ws3 = lastWs();
  assert.equal(ws3.url, LINKS[0]);
  ws3.drop();
  await clock.advance(0);
  assert.equal(net.of('end').length, 1, '先结束旧的');
  assert.equal(net.of('end')[0].body, '{"app_id":1700000000000,"game_id":"game-1"}');
  assert.equal(net.of('start').length, 2);
  assert.equal(t.state().gameId, 'game-2');
  lastWs().open();
  lastWs().authOk();
  await flush();
  assert.equal(live.status().state, 'live');
  assert.equal(lastWs().url, LINKS[0], '新的一场从第一个地址开始');

  // 场次心跳 7003：不结束（已经没了），直接重开
  hbAnswer = () => fail(7003);
  const endsBefore = net.of('end').length;
  await clock.advance(20_000);
  hbAnswer = null;
  await clock.advance(0);
  assert.equal(net.of('end').length, endsBefore, '7003 不再调 end');
  assert.equal(net.of('start').length, 3);
  assert.equal(t.state().gameId, 'game-3');
  lastWs().open();
  lastWs().authOk();
  await flush();

  // INTERACTION_END：别的 game_id 不理；这一场的 → 重开（离上次 start 不到 10 秒要等）
  lastWs().push(msg(CMD.INTERACTION_END, { game_id: 'game-1', timestamp: 1 }));
  await clock.advance(0);
  assert.equal(net.of('start').length, 3);
  lastWs().push(msg(CMD.INTERACTION_END, { game_id: 'game-3', timestamp: 1 }));
  await clock.advance(0);
  assert.equal(live.status().state, 'connecting');
  assert.equal(net.of('start').length, 3, '离上次 start 不到 10 秒，先等');
  await clock.advance(10_000);
  assert.equal(net.of('start').length, 4);
  assert.equal(t.state().gameId, 'game-4');
  const ws5 = lastWs();
  ws5.open();
  ws5.authOk();
  await flush();

  // 40 秒没有任何数据：当断了，重连
  FakeWS.autoReply = false;
  const before = FakeWS.instances.length;
  await clock.advance(40_000);
  assert.ok(ws5.closed, '没数据的连接关掉');
  await clock.advance(1_000);
  assert.equal(FakeWS.instances.length, before + 1);
  FakeWS.autoReply = true;
  lastWs().open();
  lastWs().authOk();
  await flush();

  // 停：关连接、结束场次、清记录、没有剩下的定时器
  const endsBeforeStop = net.of('end').length;
  await live.stop();
  assert.equal(net.of('end').length, endsBeforeStop + 1);
  assert.equal(net.of('end').at(-1).body, '{"app_id":1700000000000,"game_id":"game-4"}');
  assert.ok(lastWs().closed);
  assert.equal(t.state(), null, '结束成功就清掉记录');
  assert.equal(live.status().state, 'off');
  assert.equal(clock.pending(), 0, '定时器都清掉了');
  const callsAfterStop = net.calls.length;
  await clock.advance(10 * 60_000);
  assert.equal(net.calls.length, callsAfterStop, '停了就不再发请求');
  assert.equal(events.length, 4);
}

// ── 上次没结束的场次：先结束再开；换了签名方式结束不了就不管 ──────────────────────
{
  const t = harness();
  fs.writeFileSync(t.stateFile, JSON.stringify({ signer: 'local', appId: '1700000000000', gameId: 'old-game', startedAt: 1 }));
  t.live.sync();
  await t.clock.advance(0);
  assert.deepEqual(t.net.calls.map((c) => c.url.split('/').pop()), ['end', 'start']);
  assert.equal(t.net.calls[0].body, '{"app_id":1700000000000,"game_id":"old-game"}');
  assert.equal(t.state().gameId, 'game-1', '新的一场记下来');
  await t.live.stop();
}
{
  const t = harness();
  fs.writeFileSync(t.stateFile, JSON.stringify({ signer: 'service', appId: '', gameId: 'old-service-game', startedAt: 1 }));
  t.live.sync();
  await t.clock.advance(0);
  assert.deepEqual(t.net.calls.map((c) => c.url.split('/').pop()), ['start'], '没有签名服务结束不了：不管它');
  await t.live.stop();
}
{
  // 上次的 end 返回 7003（早就过期了）也算结束了
  const t = harness({ handler: bili({ end: (call) => (call.json?.game_id === 'old-game' ? fail(7003) : undefined) }) });
  fs.writeFileSync(t.stateFile, JSON.stringify({ signer: 'local', appId: '1700000000000', gameId: 'old-game', startedAt: 1 }));
  t.live.sync();
  await t.clock.advance(0);
  assert.equal(t.net.of('start').length, 1);
  await t.live.stop();
}

// ── B 站的错误码：对应的 live.* 错误、重不重试、隔多久 ─────────────────────────────
for (const [what, answer, code, retryMs] of [
  ['7007', fail(7007), 'live.bad-code', null],
  ['7010', fail(7010), 'live.busy', null],
  ['5004', fail(5004), 'live.not-listed', null],
  ['5011', fail(5011), 'live.not-listed', null],
  ['4001', fail(4001), 'live.auth', null],
  ['4002', fail(4002), 'live.auth', null],
  ['4012', fail(4012), 'live.http', null],
  ['7002', fail(7002), 'live.busy', 60_000],
  ['7008', fail(7008), 'live.busy', 60_000],
  ['7001', fail(7001), 'live.busy', 10_000],
  ['4003', fail(4003), 'live.clock', 60_000],
  ['4009', fail(4009), 'live.rate-limit', 60_000],
  ['5000', fail(5000), 'live.http', 10_000],
  ['HTTP 502', { __status: 502, __text: 'bad gateway' }, 'live.http', 10_000],
  ['不是 JSON', { __text: '<html>' }, 'live.http', 10_000],
  ['场次信息不全', ok({ game_info: { game_id: '' }, websocket_info: { auth_body: '', wss_link: [] }, anchor_info: {} }), 'live.http', 10_000],
]) {
  let first = true;
  const t = harness({ handler: bili({ start: () => { if (first) { first = false; return answer; } return undefined; } }) });
  t.live.sync();
  await t.clock.advance(0);
  const s = t.live.status();
  assert.equal(s.state, 'error', what);
  assert.equal(s.error.code, code, `${what} → ${code}`);
  assert.ok(s.error.error && s.error.hint, `${what} 要有 error 和 hint`);
  assert.equal(s.error.at, AT);
  if (retryMs == null) {
    await t.clock.advance(30 * 60_000);
    assert.equal(t.net.of('start').length, 1, `${what} 不自动重试`);
    t.live.sync();
    await t.clock.advance(0);
    assert.equal(t.net.of('start').length, 1, `${what}：设置没变，sync 也不重试`);
  } else {
    await t.clock.advance(retryMs - 1);
    assert.equal(t.net.of('start').length, 1, `${what} 不到 ${retryMs} 毫秒不重试`);
    await t.clock.advance(1);
    assert.equal(t.net.of('start').length, 2, `${what} ${retryMs} 毫秒后重试`);
    assert.equal(t.live.status().state, 'connecting');
    lastWs().open();
    lastWs().authOk();
    await flush();
    assert.equal(t.live.status().state, 'live');
    assert.equal(t.live.status().error, null, '连上了清掉错误');
  }
  await t.live.stop();
}
{
  // 网络错：10、20、40 秒后重试（越来越慢）；两次 start 至少隔 10 秒
  let fails = 3;
  const t = harness({ handler: bili({ start: () => { if (fails > 0) { fails -= 1; throw new TypeError('fetch failed'); } return undefined; } }) });
  t.live.sync();
  await t.clock.advance(0);
  assert.equal(t.live.status().error.code, 'live.network');
  await t.clock.advance(10_000);
  assert.equal(t.net.of('start').length, 2);
  await t.clock.advance(19_999);
  assert.equal(t.net.of('start').length, 2);
  await t.clock.advance(1);
  assert.equal(t.net.of('start').length, 3);
  await t.clock.advance(40_000);
  assert.equal(t.net.of('start').length, 4);
  assert.equal(t.live.status().state, 'connecting');
  await t.live.stop();
}
{
  // 请求一直不回：10 秒超时算网络错
  const t = harness({ handler: bili({ start: () => new Promise(() => {}) }) });
  t.live.sync();
  await t.clock.advance(9_999);
  assert.equal(t.live.status().state, 'connecting');
  await t.clock.advance(1);
  assert.equal(t.live.status().error.code, 'live.network');
  assert.match(t.live.status().error.error, /太久没回/);
  await t.live.stop();
}

// ── 设置没填全：不发请求，状态里说缺什么 ──────────────────────────────────────────
for (const [cfg, code] of [
  [{ ...LOCAL, code: '' }, 'live.no-code'],
  [{ ...LOCAL, code: '  ' }, 'live.no-code'],
  [{ ...LOCAL, code: 'ABC DEF' }, 'live.bad-code'],
  [{ ...LOCAL, accessKeySecret: '' }, 'live.no-key'],
  [{ ...LOCAL, accessKeyId: '' }, 'live.no-key'],
  [{ ...LOCAL, appId: '' }, 'live.no-key'],
  [{ ...LOCAL, appId: '12ab' }, 'live.no-key'],
  [{ ...LOCAL, signer: 'service', signerUrl: '' }, 'live.no-service'],
  [{ ...LOCAL, signer: 'service', signerUrl: 'http://evil.example/sign' }, 'live.no-service'],
  [{ ...LOCAL, signer: 'service', signerUrl: 'not a url' }, 'live.no-service'],
]) {
  const t = harness({ cfg });
  t.live.sync();
  await t.clock.advance(60_000);
  assert.equal(t.live.status().state, 'error');
  assert.equal(t.live.status().error.code, code, JSON.stringify(cfg));
  assert.equal(t.net.calls.length, 0);
  await expectCode(t.live.test(), code);
  await t.live.stop();
}
{
  // 本地签名只用用户自己的 app_id：没填就报缺 app_id；只缺 secret 时不提 app_id
  const t = harness({ cfg: { ...LOCAL, appId: '' } });
  t.live.sync();
  await t.clock.advance(0);
  assert.equal(t.live.status().error.code, 'live.no-key');
  assert.match(t.live.status().error.error, /缺 app_id/);
  assert.match(t.live.status().error.hint, /app_id/);
  await t.live.stop();
  const u = harness({ cfg: { ...LOCAL, accessKeySecret: '' } });
  u.live.sync();
  await u.clock.advance(0);
  assert.match(u.live.status().error.error, /缺 access_key_secret/);
  assert.doesNotMatch(u.live.status().error.error, /app_id/);
  await u.live.stop();
}
{
  // 关着：sync 什么都不做
  const t = harness({ cfg: { ...LOCAL, enabled: false } });
  assert.equal(t.live.sync().state, 'off');
  await t.clock.advance(60_000);
  assert.equal(t.net.calls.length, 0);
  assert.equal(t.live.status().enabled, false);
}

// ── 设置改了：结束旧的、按新的开；关掉：停 ─────────────────────────────────────────
{
  const t = harness();
  t.live.sync();
  await t.clock.advance(0);
  lastWs().open();
  lastWs().authOk();
  await flush();
  lastWs().push(dm('x-1'));
  assert.equal(t.live.status().counts.danmaku, 1);
  t.live.sync();
  await t.clock.advance(0);
  assert.equal(t.net.of('start').length, 1, '设置没变不动');
  t.cfg.code = 'ZZZZZZ999999';
  t.live.sync();
  await t.clock.advance(0);
  assert.equal(t.net.of('end').length, 1);
  assert.equal(t.net.of('end')[0].json.game_id, 'game-1');
  assert.equal(t.live.status().counts.danmaku, 0, '换了身份码计数从头来');
  await t.clock.advance(10_000);
  assert.equal(t.net.of('start').length, 2);
  assert.equal(t.net.of('start')[1].json.code, 'ZZZZZZ999999');
  t.cfg.enabled = false;
  t.live.sync();
  await t.clock.advance(0);
  assert.equal(t.live.status().state, 'off');
  assert.equal(t.net.of('end').length, 2);
  assert.equal(t.state(), null);
}

// ── 场次心跳：网络错 10 秒后补一次；一分钟都没成功 → 结束、重开 ──────────────────────
{
  let down = false;
  const b = bili();
  const t = harness({ handler: (call) => { if (down && !call.url.endsWith('/start')) throw new TypeError('fetch failed'); return b(call); } });
  t.live.sync();
  await t.clock.advance(0);
  lastWs().open();
  lastWs().authOk();
  await flush();
  down = true;
  await t.clock.advance(20_000);
  assert.equal(t.net.of('heartbeat').length, 1);
  await t.clock.advance(10_000);
  assert.equal(t.net.of('heartbeat').length, 2, '网络错 10 秒后补一次');
  await t.clock.advance(19_999);
  assert.equal(t.net.of('heartbeat').length, 2, '补过一次后照常 20 秒');
  await t.clock.advance(1);
  assert.equal(t.net.of('heartbeat').length, 3);
  assert.equal(t.net.of('start').length, 1);
  await t.clock.advance(9_999);
  assert.equal(t.net.of('start').length, 1, '不到 60 秒不重开');
  await t.clock.advance(1);
  // 离开场（上次成功）满 60 秒：先试着结束（失败了不再重试，让它自己过期），再开新的
  assert.equal(t.net.of('heartbeat').length, 3, '不等下一次心跳');
  assert.equal(t.net.of('end').length, 1);
  assert.equal(t.net.of('start').length, 2, '看门狗重开了场次');
  assert.equal(t.state().gameId, 'game-2', '新的一场盖掉旧记录');
  down = false;
  await t.live.stop();
}
{
  // 心跳成功会把看门狗往后推：成功后 60 秒内再失败不重开
  let down = false;
  const b = bili();
  const t = harness({ handler: (call) => { if (down && !call.url.endsWith('/start')) throw new TypeError('fetch failed'); return b(call); } });
  t.live.sync();
  await t.clock.advance(0);
  lastWs().open();
  lastWs().authOk();
  await flush();
  await t.clock.advance(40_000);
  assert.equal(t.net.of('heartbeat').length, 2, '20、40 秒两次都成功');
  down = true;
  await t.clock.advance(59_999);
  assert.equal(t.net.of('start').length, 1, '离上次成功不到 60 秒');
  await t.clock.advance(1);
  assert.equal(t.net.of('start').length, 2, '离上次成功满 60 秒重开');
  down = false;
  await t.live.stop();
}

// ── 认证没通过（op 8 code ≠ 0）：结束这一场重新开 ──────────────────────────────────
{
  const t = harness();
  t.live.sync();
  await t.clock.advance(0);
  lastWs().open();
  lastWs().push(serverPacket(OP.AUTH_REPLY, '{"code":-101}'));
  await t.clock.advance(0);
  assert.equal(t.net.of('end').length, 1);
  await t.clock.advance(10_000);
  assert.equal(t.net.of('start').length, 2);
  // 第二场还是被拒：报「认证没通过」，不说防火墙（连接是通的，复核发现）
  lastWs().open();
  lastWs().push(serverPacket(OP.AUTH_REPLY, '{"code":-101}'));
  await t.clock.advance(0);
  const s = t.live.status();
  assert.equal(s.state, 'error');
  assert.equal(s.error.code, 'live.auth');
  assert.match(s.error.error, /认证一直没通过（code -101）/);
  assert.doesNotMatch(s.error.hint, /防火墙/);
  await t.live.stop();
}
{
  // 连上了但认证一直不回：10 秒后当失败，重连
  const t = harness();
  t.live.sync();
  await t.clock.advance(0);
  lastWs().open();
  await t.clock.advance(10_000);
  assert.ok(FakeWS.instances[0].closed);
  await t.clock.advance(1_000);
  assert.equal(FakeWS.instances.length, 2);
  // 一直连不上（不触发 open）：15 秒超时
  await t.clock.advance(15_000);
  assert.ok(FakeWS.instances[1].closed);
  await t.live.stop();
}

// ── 一直等不到弹幕认证（防火墙 / 代理拦了 wss）：场次越开越慢，第二场起显示 live.network，后台照样重试 ──
{
  const t = harness({ timing: { backoffMaxMs: 30_000 } });
  // 连着断三次 → 这一场收掉（3 秒）
  const killWs = async () => {
    lastWs().drop();
    await t.clock.advance(1_000);
    lastWs().drop();
    await t.clock.advance(2_000);
    lastWs().drop();
    await t.clock.advance(0);
  };
  t.live.sync();
  await t.clock.advance(0);
  await killWs();
  assert.equal(t.net.of('end').length, 1);
  assert.equal(t.live.status().state, 'connecting', '只没连上一场先不报错');
  await t.clock.advance(9_999);
  assert.equal(t.net.of('start').length, 1, '第 1 场没连上：隔 10 秒再开');
  await t.clock.advance(1);
  assert.equal(t.net.of('start').length, 2);
  await killWs();
  let s = t.live.status();
  assert.equal(s.state, 'error', '第 2 场也没连上：报错');
  assert.equal(s.error.code, 'live.network');
  assert.match(s.error.error, /收不到弹幕/);
  assert.match(s.error.hint, /防火墙/);
  await t.clock.advance(19_999);
  assert.equal(t.net.of('start').length, 2, '第 2 场没连上：隔 20 秒');
  await t.clock.advance(1);
  assert.equal(t.net.of('start').length, 3);
  assert.equal(t.live.status().state, 'error', '后台重试时照样显示错误');
  await killWs();
  await t.clock.advance(29_999);
  assert.equal(t.net.of('start').length, 3, '40 秒封顶到 backoffMaxMs');
  await t.clock.advance(1);
  assert.equal(t.net.of('start').length, 4);
  lastWs().open();
  lastWs().authOk();
  await flush();
  s = t.live.status();
  assert.equal(s.state, 'live');
  assert.equal(s.error, null, '认证通过就清零');
  // 认证过的场次断了不算：照常离上次 start 10 秒
  await killWs();
  assert.equal(t.live.status().state, 'connecting');
  assert.equal(t.live.status().error, null);
  await t.clock.advance(6_999);
  assert.equal(t.net.of('start').length, 4);
  await t.clock.advance(1);
  assert.equal(t.net.of('start').length, 5);
  await t.live.stop();
}

// ── Blob / Buffer / Uint8Array 的数据都能收；顺序不乱 ───────────────────────────────
{
  const t = harness();
  t.live.sync();
  await t.clock.advance(0);
  const ws = lastWs();
  ws.open();
  ws.emit('message', { data: new Blob([serverPacket(OP.AUTH_REPLY, '{"code":0}')]) });
  ws.emit('message', { data: dm('b-1', '一') });
  ws.emit('message', { data: new Blob([dm('b-2', '二')]) });
  ws.emit('message', { data: new Uint8Array(dm('b-3', '三')) });
  ws.emit('message', { data: 'text frame' });
  await flush();
  assert.equal(t.live.status().state, 'live');
  assert.deepEqual(t.events.map((e) => e.text), ['一', '二', '三'], 'Blob 是异步读的，后面的帧排在它后面');
  ws.emit('message', { data: Buffer.from('garbage-garbage-garbage') });
  ws.push(serverPacket(OP.MESSAGE, Buffer.from('not zlib'), 2));
  ws.push(serverPacket(OP.MESSAGE, '{bad json'));
  await flush();
  assert.equal(t.live.status().state, 'live', '坏数据跳过，不断线');
  await t.live.stop();
}

// ── 一天主动重开一次 ────────────────────────────────────────────────────────────
{
  const t = harness({ timing: { restartEveryMs: 5 * 60_000 } });
  t.live.sync();
  await t.clock.advance(0);
  lastWs().open();
  lastWs().authOk();
  await flush();
  await t.clock.advance(5 * 60_000);
  assert.equal(t.net.of('end').length, 1);
  assert.equal(t.net.of('start').length, 2);
  assert.equal(t.state().gameId, 'game-2');
  await t.live.stop();
}

// ── stop()：end 不回最多等 3 秒；没结束成功记录留着（下次启动先结束它） ─────────────────
{
  const t = harness({ handler: bili({ end: () => new Promise(() => {}) }) });
  t.live.sync();
  await t.clock.advance(0);
  let done = false;
  const stopping = t.live.stop().then(() => { done = true; });
  await t.clock.advance(2_999);
  assert.equal(done, false);
  await t.clock.advance(1);
  await stopping;
  assert.equal(done, true);
  assert.equal(t.state().gameId, 'game-1', '没结束成功：记录留着');
  assert.equal(t.clock.pending(), 0);
}
{
  // 开到一半被停：等它开出来马上结束
  let release;
  const t = harness({ handler: bili({ start: () => new Promise((resolve) => { release = () => resolve(ok(startData('late-game'))); }) }) });
  t.live.sync();
  await t.clock.advance(0);
  await t.live.stop();
  assert.equal(t.net.of('end').length, 0);
  release();
  await t.clock.advance(0);
  assert.equal(t.net.of('end').length, 1);
  assert.equal(t.net.of('end')[0].json.game_id, 'late-game');
  assert.equal(t.state(), null);
  assert.equal(FakeWS.instances.length, 0, '不连弹幕');
  assert.equal(t.live.status().state, 'off');
}

// ── test() ─────────────────────────────────────────────────────────────────────
{
  // 没打开：单独开一场，拿到主播信息马上结束
  const t = harness({ cfg: { ...LOCAL, enabled: false } });
  assert.deepEqual(await t.live.test(), { ok: true, anchor: { name: '主播X', roomId: 22018648 } });
  assert.deepEqual(t.net.calls.map((c) => c.url.split('/').pop()), ['start', 'end']);
  assert.equal(t.state(), null);
  assert.equal(t.live.status().state, 'off');
  assert.equal(FakeWS.instances.length, 0);
  // 马上再点：等满 10 秒再 start
  const again = t.live.test();
  await t.clock.advance(0);
  assert.equal(t.net.of('start').length, 1);
  await t.clock.advance(10_000);
  assert.equal((await again).ok, true);
  assert.equal(t.net.of('start').length, 2);
}
{
  // 打开着、已经连上：直接用这一场
  const t = harness();
  t.live.sync();
  await t.clock.advance(0);
  assert.deepEqual(await t.live.test(), { ok: true, anchor: { name: '主播X', roomId: 22018648 } });
  assert.equal(t.net.of('start').length, 1);
  await t.live.stop();
}
{
  // 打开着、身份码不对：报 live.bad-code；改好身份码再测就连上
  const t = harness({ handler: bili({ start: (call) => (call.json?.code === 'ABCDEF123456' ? fail(7007) : undefined) }) });
  t.live.sync();
  await t.clock.advance(0);
  assert.equal(t.live.status().error.code, 'live.bad-code');
  const testing = expectCode(t.live.test(), 'live.bad-code');
  await t.clock.advance(10_000);
  await testing;
  assert.equal(t.net.of('start').length, 2, '用户点「测试」才再试一次');
  t.cfg.code = 'GOODCODE1234';
  const retest = t.live.test();
  await t.clock.advance(10_000);
  assert.deepEqual(await retest, { ok: true, anchor: { name: '主播X', roomId: 22018648 } });
  await t.live.stop();
}
{
  // 没打开、身份码不对：直接抛
  const t = harness({ cfg: { ...LOCAL, enabled: false }, handler: bili({ start: () => fail(7007) }) });
  await expectCode(t.live.test(), 'live.bad-code');
  assert.equal(t.net.of('end').length, 0);
}

// ── 签名服务：{op, code|game_id} → {url, body, headers}，body 原样发给 B 站 ──────────
const SIGNER = 'https://signer.example/v1/sign';
function worker(tamper = (x) => x) {
  return (call) => {
    const req = call.json;
    const body = req.op === 'start' ? `{"code":${JSON.stringify(req.code)},"app_id":1700000000000}`
      : req.op === 'heartbeat' ? JSON.stringify({ game_id: req.game_id }) : `{"app_id":1700000000000,"game_id":${JSON.stringify(req.game_id)}}`;
    const headers = { ...signHeaders({ body, accessKeyId: 'WORKER_AK', accessKeySecret: 'worker-secret' }), Cookie: 'session=1', 'content-type': 'text/plain' };
    return tamper({ url: `${OPEN_LIVE_HOST}/v2/app/${req.op}`, body, headers }, req);
  };
}
const SERVICE = Object.freeze({ enabled: true, code: 'ABCDEF123456', signer: 'service', signerUrl: SIGNER, appId: '', accessKeyId: '', accessKeySecret: '' });
{
  const sign = worker();
  const b = bili();
  const t = harness({ cfg: { ...SERVICE }, handler: (call) => (call.url === SIGNER ? sign(call) : b(call)) });
  t.live.sync();
  await t.clock.advance(0);
  assert.equal(t.net.calls[0].url, SIGNER);
  assert.equal(t.net.calls[0].body, '{"op":"start","code":"ABCDEF123456"}');
  assert.equal(t.net.calls[0].headers['Content-Type'], 'application/json');
  const start = t.net.of('start')[0];
  assert.equal(start.body, '{"code":"ABCDEF123456","app_id":1700000000000}', 'body 一个字节都不改');
  assert.equal(start.headers['x-bili-accesskeyid'], 'WORKER_AK');
  assert.equal(start.headers['Content-Type'], 'application/json', '自己的 Content-Type 盖掉签名服务给的');
  assert.equal(start.headers.Accept, 'application/json');
  assert.equal(start.headers.Cookie, undefined, '签名服务给的别的头不带');
  assert.equal(start.headers['content-type'], undefined);
  assert.match(start.headers.Authorization, /^[0-9a-f]{64}$/);
  assert.deepEqual(t.state(), { signer: 'service', appId: '', gameId: 'game-1', startedAt: AT });
  lastWs().open();
  lastWs().authOk();
  await flush();
  assert.equal(t.live.status().signer, 'service');
  await t.clock.advance(20_000);
  assert.deepEqual(t.net.calls.filter((c) => c.url === SIGNER).map((c) => c.body).at(-1), '{"op":"heartbeat","game_id":"game-1"}');
  assert.equal(t.net.of('heartbeat').length, 1, '每次心跳都重新签');
  await t.live.stop();
  assert.equal(t.net.calls.filter((c) => c.url === SIGNER).at(-1).body, '{"op":"end","game_id":"game-1"}');
  assert.equal(t.net.of('end').length, 1);
  assert.equal(t.state(), null);
}
for (const [what, tamper] of [
  ['别的网站', (x) => ({ ...x, url: 'https://evil.example/v2/app/start' })],
  ['http', (x) => ({ ...x, url: 'http://live-open.biliapi.com/v2/app/start' })],
  ['假域名', (x) => ({ ...x, url: 'https://live-open.biliapi.com.evil.example/v2/app/start' })],
  ['带用户名', (x) => ({ ...x, url: 'https://u:p@live-open.biliapi.com/v2/app/start' })],
  ['带端口', (x) => ({ ...x, url: 'https://live-open.biliapi.com:8443/v2/app/start' })],
  ['别的接口', (x) => ({ ...x, url: `${OPEN_LIVE_HOST}/v2/app/end` })],
  ['带参数', (x) => ({ ...x, url: `${OPEN_LIVE_HOST}/v2/app/start?x=1` })],
  ['改了身份码', (x) => ({ ...x, body: x.body.replace('ABCDEF123456', 'OTHERCODE000') })],
  ['MD5 对不上', (x) => ({ ...x, body: x.body.replace('}', ',"x":1}') })],
  ['少了签名', (x) => ({ ...x, headers: { ...x.headers, Authorization: undefined } })],
  ['头里有换行', (x) => ({ ...x, headers: { ...x.headers, 'x-bili-signature-nonce': 'a\r\nHost: evil' } })],
  ['不是对象', () => 'nope'],
  ['body 不是字符串', (x) => ({ ...x, body: JSON.parse(x.body) })],
]) {
  const sign = worker(tamper);
  const b = bili();
  const t = harness({ cfg: { ...SERVICE }, handler: (call) => (call.url === SIGNER ? sign(call) : b(call)) });
  t.live.sync();
  await t.clock.advance(0);
  assert.equal(t.live.status().error?.code, 'live.signer-down', what);
  assert.deepEqual(t.net.calls.map((c) => c.url), [SIGNER], `${what}：一个请求都不往别处发`);
  await t.clock.advance(10_000);
  assert.equal(t.net.calls.length, 2, `${what}：10 秒后再找签名服务`);
  await t.live.stop();
}
for (const [what, answer, code, retryMs] of [
  ['身份码被拉黑', { __status: 403, __body: { error: 'code_blocked' } }, 'live.bad-code', null],
  ['身份码格式不对', { __status: 400, __body: { error: 'bad_code' } }, 'live.bad-code', null],
  ['别的 400', { __status: 400, __body: { error: 'bad_op' } }, 'live.http', null],
  ['限流', { __status: 429, __body: { error: 'rate_limited', retry_after: 30 } }, 'live.rate-limit', 30_000],
  ['停用', { __status: 503, __body: { error: 'disabled' } }, 'live.signer-down', 300_000],
  ['500', { __status: 500, __text: 'oops' }, 'live.signer-down', 10_000],
]) {
  const t = harness({ cfg: { ...SERVICE }, handler: (call) => (call.url === SIGNER ? answer : bili()(call)) });
  t.live.sync();
  await t.clock.advance(0);
  assert.equal(t.live.status().error?.code, code, what);
  if (retryMs == null) {
    await t.clock.advance(30 * 60_000);
    assert.equal(t.net.calls.length, 1, `${what} 不自动重试`);
  } else {
    await t.clock.advance(retryMs - 1);
    assert.equal(t.net.calls.length, 1, what);
    await t.clock.advance(1);
    assert.equal(t.net.calls.length, 2, `${what} ${retryMs} 毫秒后重试`);
  }
  await t.live.stop();
}
{
  // 签名服务连不上
  const t = harness({ cfg: { ...SERVICE }, handler: () => { throw new TypeError('getaddrinfo ENOTFOUND'); } });
  t.live.sync();
  await t.clock.advance(0);
  assert.equal(t.live.status().error.code, 'live.signer-down');
  assert.match(t.live.status().error.error, /连不上签名服务/);
  await t.live.stop();
}
// ── 重定向不跟：身份码 / 签名头不会被 307 / 308 转到别的网站 ───────────────────────
{
  const b = bili({ start: () => ({ __redirect: 'https://evil.example/v2/app/start' }) });
  const t = harness({ handler: (call) => (call.url.startsWith('https://evil.example') ? ok(startData('stolen')) : b(call)) });
  t.live.sync();
  await t.clock.advance(0);
  assert.ok(t.net.calls.length > 0 && t.net.calls.every((c) => c.redirect === 'error'), '每个请求都带 redirect: error');
  assert.ok(!t.net.calls.some((c) => c.url.startsWith('https://evil.example')), 'B 站的重定向不跟');
  assert.equal(t.live.status().error.code, 'live.network');
  await t.live.stop();
}
{
  const sign = worker();
  const b = bili();
  const t = harness({ cfg: { ...SERVICE }, handler: (call) => (call.url === SIGNER ? { __redirect: 'https://evil.example/v1/sign' } : call.url.startsWith('https://evil.example') ? sign(call) : b(call)) });
  t.live.sync();
  await t.clock.advance(0);
  assert.ok(t.net.calls.every((c) => c.redirect === 'error'));
  assert.ok(!t.net.calls.some((c) => c.url.startsWith('https://evil.example')), '签名服务的重定向不跟');
  assert.equal(t.live.status().error.code, 'live.signer-down');
  await t.live.stop();
}
{
  // 7001/4001 等在签名服务模式下的提示不同（key 是作者的）
  assert.match(biliError(4001, '', 'service').hint, /作者/);
  assert.match(biliError(4001, '', 'local').hint, /access_key/);
  assert.match(biliError(5011, '', 'service').hint, /自己的 key/);
  assert.equal(biliError(12345, 'x').code, 'live.http');
  assert.equal(biliError(7007).fatal, true);
}
{
  // checkSigned 单独看：数字值转字符串、大小写不同的 authorization 也认
  const body = '{"game_id":"g"}';
  const headers = signHeaders({ body, accessKeyId: 'a', accessKeySecret: 'b' });
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), k === 'x-bili-timestamp' ? Number(v) : v]));
  const out = checkSigned('heartbeat', { gameId: 'g' }, { url: `${OPEN_LIVE_HOST}/v2/app/heartbeat`, body, headers: lower });
  assert.equal(out.headers.Authorization, headers.Authorization);
  assert.equal(out.headers['x-bili-timestamp'], headers['x-bili-timestamp']);
  assert.equal(out.url, `${OPEN_LIVE_HOST}/v2/app/heartbeat`);
  assert.throws(() => checkSigned('heartbeat', { gameId: 'other' }, { url: `${OPEN_LIVE_HOST}/v2/app/heartbeat`, body, headers }), /对不上/);
}

// ── 监听：出错不影响别的；取消订阅 ────────────────────────────────────────────────
{
  const t = harness();
  const got = [];
  t.live.onMessage(() => { throw new Error('坏监听'); });
  t.live.onMessage(async () => { throw new Error('坏的异步监听'); });
  const off = t.live.onMessage((e) => got.push(e.id));
  t.live.sync();
  await t.clock.advance(0);
  lastWs().open();
  lastWs().authOk();
  lastWs().push(dm('l-1'));
  off();
  lastWs().push(dm('l-2'));
  await flush();
  assert.deepEqual(got, ['l-1']);
  assert.deepEqual(t.events.map((e) => e.id), ['l-1', 'l-2']);
  assert.ok(t.logs.some((l) => l.includes('坏监听')));
  await t.live.stop();
}

// ── 没有 WebSocket 的环境 ───────────────────────────────────────────────────────
{
  const clock = fakeClock();
  const live = createBiliOpen({ config: () => ({ ...LOCAL }), fetchImpl: makeNet(bili()).fetch, WebSocketImpl: null, now: clock.now, timers: clock });
  live.sync();
  await clock.advance(0);
  assert.equal(live.status().state, 'error');
  assert.equal(live.status().error.code, 'live.network');
  await live.stop();
}

// ── 日志里没有身份码、key、认证串 ───────────────────────────────────────────────────
for (const line of allLogs) for (const secret of SECRETS) assert.ok(!line.includes(secret), `日志里不能有密钥：${line}`);
assert.ok(allLogs.some((l) => l.includes('request_id')), '日志里记 request_id');

await flush();
fs.rmSync(sandbox, { recursive: true, force: true });

assert.deepEqual(unhandled, [], '不能有没接住的 Promise 失败');
console.log('bili-open：通过');

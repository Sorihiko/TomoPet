/**
 * 「服务签名」模式的签名服务（signer/worker.js，Cloudflare Worker）：在 Node 里直接 import 测。
 * MD5、官方签名向量、三个 op 的请求体和头、参数校验、封身份码、限流、停用开关、方法和路径、不泄露密钥、不进安装包。
 * 不联网：Worker 本身就不发请求，这里只调它的 fetch(request, env)。
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import worker, {
  CODE_RE, DEFAULT_LIMITS, GAME_ID_RE, OP_PATHS, OPEN_LIVE_HOST,
  buildBody, buildStringToSign, createLimiter, createSigner, hmacSha256Hex, md5Hex, readEnv, signHeaders,
} from '../signer/worker.js';
import { APP_DIRS, APP_FILES } from '../scripts/package-win.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const nodeMd5 = (s) => crypto.createHash('md5').update(s).digest('hex');
const nodeHmac = (secret, s) => crypto.createHmac('sha256', secret).update(s, 'utf8').digest('hex');

// Worker 绝不打日志：整个测试期间盯着 console
const logged = [];
for (const name of ['log', 'info', 'warn', 'error', 'debug']) {
  const orig = console[name];
  console[name] = (...args) => { logged.push(args.join(' ')); orig.apply(console, args); };
}

// ── MD5：和 node:crypto 对拍 ──────────────────────────────────────────────────
{
  // RFC 1321 附录的标准值
  assert.equal(md5Hex(''), 'd41d8cd98f00b204e9800998ecf8427e');
  assert.equal(md5Hex('a'), '0cc175b9c0f1b6a831c399e269772661');
  assert.equal(md5Hex('abc'), '900150983cd24fb0d6963f7d28e17f72');
  assert.equal(md5Hex('message digest'), 'f96b697d7cb7938d525a2f31aaf161d0');
  assert.equal(md5Hex('12345678901234567890123456789012345678901234567890123456789012345678901234567890'), '57edf4a22be3c955ac49da2e2107b67a');
  const samples = [
    '主播好', '身份码ABCDEF123456', '😀🎉👍🏽‍', '混合 mixed テキスト 한국어 ✓ \u0000 \n\t',
    '{"code":"ABCDEF123456","app_id":1700000000000}', '{"game_id":"f0423922-60e9-4f8c-b5f3-6ad2cb888a22"}',
    '\ud83d', // 孤立的代理项：TextEncoder 和 Node 都换成 U+FFFD
    '弹'.repeat(5000), '😀'.repeat(3333), 'x'.repeat(100_000),
  ];
  for (let n = 0; n <= 200; n += 1) samples.push('a'.repeat(n)); // 跨过 55/56/63/64/119/120/128 这些补位边界
  const rnd = crypto.randomBytes(4096).toString('base64');
  for (let n = 0; n < 50; n += 1) samples.push(rnd.slice(0, n * 61));
  for (const s of samples) assert.equal(md5Hex(s), nodeMd5(s), `md5 不一致：长度 ${s.length}`);
  // 也收 Uint8Array（任意字节，不只是合法 UTF-8）
  for (const len of [0, 1, 55, 56, 64, 1000, 65_537]) {
    const bytes = crypto.randomBytes(len);
    assert.equal(md5Hex(new Uint8Array(bytes)), crypto.createHash('md5').update(bytes).digest('hex'), `字节 md5：${len}`);
  }
}

// ── 签名：官方向量 + open-spec B1 的两个算好的例子 ─────────────────────────────
{
  const official = {
    'x-bili-timestamp': '1624594467', // 故意乱序，排序是 buildStringToSign 的事
    'x-bili-accesskeyid': 'xxxx',
    'x-bili-signature-version': '1.0',
    'x-bili-content-md5': 'fa6837e35b2f591865b288dfd859ce9d',
    'x-bili-signature-nonce': 'ad184c09-095f-91c3-0849-230dd3744045',
    'x-bili-signature-method': 'HMAC-SHA256',
  };
  const toSign = buildStringToSign(official);
  assert.ok(!toSign.endsWith('\n') && !toSign.startsWith('\n'), '首尾不加换行');
  assert.equal(toSign.split('\n')[0], 'x-bili-accesskeyid:xxxx');
  assert.equal(await hmacSha256Hex('JzOzZfSHeYYnAMZ', toSign), 'a81c50234b6bbf15bc56e387ee4f19c6f871af2f70b837dc56db16517d4a341f');

  const start = await signHeaders({
    body: '{"code":"ABCDEF123456","app_id":1700000000000}', accessKeyId: 'AKID_TEST_0001', accessKeySecret: 'SECRET_TEST_abcdef0123456789',
    nonce: '0f1e2d3c-4b5a-4968-8778-695a4b3c2d1e', timestamp: 1764633600,
  });
  assert.deepEqual(start, {
    'x-bili-accesskeyid': 'AKID_TEST_0001',
    'x-bili-content-md5': '9ebb2ceac9d264595fea95cdff150c4d',
    'x-bili-signature-method': 'HMAC-SHA256',
    'x-bili-signature-nonce': '0f1e2d3c-4b5a-4968-8778-695a4b3c2d1e',
    'x-bili-signature-version': '1.0',
    'x-bili-timestamp': '1764633600',
    Authorization: '3586dad65d1a33e35a78a8494fd6febbff5adbd49bdb59d4b18c563a43e52b25',
  });
  const hb = await signHeaders({
    body: '{"game_id":"f0423922-60e9-4f8c-b5f3-6ad2cb888a22"}', accessKeyId: 'AKID_TEST_0001', accessKeySecret: 'SECRET_TEST_abcdef0123456789',
    nonce: '11111111-2222-4333-8444-555555555555', timestamp: 1764633620,
  });
  assert.equal(hb['x-bili-content-md5'], '09a91a1bc7a019e5696eee7c3226c923');
  assert.equal(hb.Authorization, 'b7eac65634bee98f2511f106a4e66fdb6fe284a0bf2ec48e85bbad7c698f1bd9');
  // 换了 secret（HMAC 密钥缓存要跟着换）
  assert.notEqual((await signHeaders({ body: 'x', accessKeyId: 'a', accessKeySecret: 'other', nonce: 'n', timestamp: 1 })).Authorization,
    (await signHeaders({ body: 'x', accessKeyId: 'a', accessKeySecret: 'SECRET_TEST_abcdef0123456789', nonce: 'n', timestamp: 1 })).Authorization);
  // 默认值：nonce 是 UUID，时间戳是秒
  const dflt = await signHeaders({ body: '{}', accessKeyId: 'a', accessKeySecret: 'b' });
  assert.match(dflt['x-bili-signature-nonce'], /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.ok(Math.abs(Number(dflt['x-bili-timestamp']) - Date.now() / 1000) < 5, '时间戳是秒，不是毫秒');
}

// ── 请求体：Worker 自己拼，app_id 是 JSON 整数 ────────────────────────────────
{
  assert.equal(buildBody('start', { code: 'ABCDEF123456', appId: '1700000000000' }), '{"code":"ABCDEF123456","app_id":1700000000000}');
  assert.equal(buildBody('heartbeat', { gameId: 'g-1', appId: '1' }), '{"game_id":"g-1"}');
  assert.equal(buildBody('end', { gameId: 'g-1', appId: '42' }), '{"app_id":42,"game_id":"g-1"}');
  assert.equal(buildBody('start', { code: 'X', appId: '98765432109876543210' }), '{"code":"X","app_id":98765432109876543210}', '大数也原样写，不经过 Number 丢精度');
  assert.ok(CODE_RE.test('ABCDEF123456') && CODE_RE.test('ABCDEF12345678') && !CODE_RE.test('abcdef123456') && !CODE_RE.test('ABCDEF12345'));
  assert.ok(GAME_ID_RE.test('f0423922-60e9-4f8c-b5f3-6ad2cb888a22') && GAME_ID_RE.test('f042392260e94f8cb5f36ad2cb888a22') && !GAME_ID_RE.test('F0423922-60E9-4F8C-B5F3-6AD2CB888A22'));
}

// ── 环境变量 ──────────────────────────────────────────────────────────────────
const SECRET = 'SECRET_super_private_9f8e7d6c';
const ENV = { ACCESS_KEY_ID: 'AKID_TEST_0001', ACCESS_KEY_SECRET: SECRET, APP_ID: '1700000000000', DISABLED: 'false', IP_PER_MINUTE: '30', GLOBAL_PER_SECOND: '8' };
{
  const cfg = readEnv(ENV);
  assert.equal(cfg.configured, true);
  assert.equal(cfg.disabled, false);
  assert.deepEqual(cfg.limits, { ...DEFAULT_LIMITS, ipPerMinute: 30, globalPerSecond: 8 });
  assert.equal(readEnv({ ...ENV, ACCESS_KEY_ID: '  ' }).configured, false);
  assert.equal(readEnv({ ...ENV, ACCESS_KEY_SECRET: undefined }).configured, false);
  assert.equal(readEnv({ ...ENV, APP_ID: 'abc' }).configured, false, 'APP_ID 必须是纯数字');
  assert.equal(readEnv({ ...ENV, APP_ID: '0123' }).configured, false);
  assert.equal(readEnv({ ...ENV, APP_ID: ' 1700000000000 ' }).appId, '1700000000000', '首尾空格去掉');
  for (const on of ['true', 'TRUE', '1', 'yes', 'on', ' true ']) assert.equal(readEnv({ ...ENV, DISABLED: on }).disabled, true, on);
  for (const off of ['false', '0', '', undefined, 'no']) assert.equal(readEnv({ ...ENV, DISABLED: off }).disabled, false, String(off));
  assert.equal(readEnv({ ...ENV, IP_PER_MINUTE: 'lots' }).limits.ipPerMinute, DEFAULT_LIMITS.ipPerMinute, '乱填的回到默认值');
  assert.equal(readEnv({ ...ENV, GLOBAL_PER_SECOND: '0' }).limits.globalPerSecond, DEFAULT_LIMITS.globalPerSecond);
  assert.equal(readEnv({ ...ENV, IP_PER_MINUTE: '120' }).limits.ipPerMinute, 120);
  assert.deepEqual([...readEnv({ ...ENV, BLOCKED_CODES: 'AAAAAAAAAAAA, BBBBBBBBBBBB，CCCCCCCCCCCC\nDDDDDDDDDDDD' }).blocked],
    ['AAAAAAAAAAAA', 'BBBBBBBBBBBB', 'CCCCCCCCCCCC', 'DDDDDDDDDDDD']);
  assert.equal(readEnv({}).configured, false);
}

// ── HTTP 工具 ─────────────────────────────────────────────────────────────────
const BASE = 'https://tomopet-signer.example.workers.dev';
const GAME = 'f0423922-60e9-4f8c-b5f3-6ad2cb888a22';
let ipSeq = 0;
const freshIp = () => `203.0.113.${(ipSeq += 1) % 250}|${ipSeq}`;
function post(body, { ip = freshIp(), path: p = '/v1/sign', headers = {} } = {}) {
  return new Request(BASE + p, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip, ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}
async function call(signer, request, env = ENV) {
  const res = await signer.fetch(request, env, { waitUntil() {}, passThroughOnException() {} });
  const text = await res.text();
  assert.ok(!text.includes(SECRET), '响应里绝不能有 secret');
  return { res, status: res.status, text, data: text ? JSON.parse(text) : null };
}

/** 把 Worker 的签名结果当成 B 站来验：重新算 MD5 和 HMAC。 */
function verifySigned(data, { op, nowSec }) {
  assert.equal(data.url, OPEN_LIVE_HOST + OP_PATHS[op]);
  assert.match(data.url, /^https:\/\/live-open\.biliapi\.com\/v2\/app\/(start|heartbeat|end)$/);
  const h = data.headers;
  assert.deepEqual(Object.keys(h).sort(), ['Authorization', 'x-bili-accesskeyid', 'x-bili-content-md5', 'x-bili-signature-method',
    'x-bili-signature-nonce', 'x-bili-signature-version', 'x-bili-timestamp'], '只有六个 x-bili-* 加 Authorization（Content-Type / Accept 客户端自己加）');
  assert.equal(h['x-bili-accesskeyid'], ENV.ACCESS_KEY_ID);
  assert.equal(h['x-bili-content-md5'], nodeMd5(data.body), 'content-md5 对得上原样的 body');
  assert.equal(h['x-bili-signature-method'], 'HMAC-SHA256');
  assert.equal(h['x-bili-signature-version'], '1.0');
  assert.match(h['x-bili-timestamp'], /^\d{10}$/, '秒级时间戳');
  if (nowSec !== undefined) assert.equal(h['x-bili-timestamp'], String(nowSec));
  const toSign = ['x-bili-accesskeyid', 'x-bili-content-md5', 'x-bili-signature-method', 'x-bili-signature-nonce', 'x-bili-signature-version', 'x-bili-timestamp']
    .map((k) => `${k}:${h[k]}`).join('\n');
  assert.equal(h.Authorization, nodeHmac(SECRET, toSign), 'HMAC 自己重算一遍对得上');
  assert.match(h.Authorization, /^[0-9a-f]{64}$/);
}

// ── 三个 op 的正常流程（default export，就是部署上去的那个）─────────────────────
{
  assert.equal(typeof worker.fetch, 'function', 'default export 是 { fetch }');
  const before = Math.floor(Date.now() / 1000);
  const start = await call(worker, post({ op: 'start', code: 'ABCDEF123456', app_id: 999, body: '{"evil":1}' }));
  assert.equal(start.status, 200, start.text);
  assert.match(start.res.headers.get('content-type'), /^application\/json/);
  assert.equal(start.res.headers.get('cache-control'), 'no-store');
  assert.deepEqual(Object.keys(start.data).sort(), ['body', 'headers', 'url']);
  assert.equal(start.data.body, '{"code":"ABCDEF123456","app_id":1700000000000}', '客户端给的 app_id / body 一律不理');
  const parsed = JSON.parse(start.data.body);
  assert.equal(typeof parsed.app_id, 'number', 'app_id 是 JSON 整数');
  assert.equal(Number.isInteger(parsed.app_id), true);
  assert.equal(start.data.body, JSON.stringify(parsed), '紧凑 JSON，没有多余空格');
  verifySigned(start.data, { op: 'start' });
  assert.ok(Math.abs(Number(start.data.headers['x-bili-timestamp']) - before) <= 2);

  const hb = await call(worker, post({ op: 'heartbeat', game_id: GAME }));
  assert.equal(hb.status, 200, hb.text);
  assert.equal(hb.data.body, `{"game_id":"${GAME}"}`);
  verifySigned(hb.data, { op: 'heartbeat' });

  const end = await call(worker, post({ op: 'end', game_id: GAME }));
  assert.equal(end.status, 200, end.text);
  assert.equal(end.data.body, `{"app_id":1700000000000,"game_id":"${GAME}"}`);
  assert.equal(JSON.parse(end.data.body).app_id, 1700000000000);
  verifySigned(end.data, { op: 'end' });

  const nonces = new Set([start, hb, end].map((r) => r.data.headers['x-bili-signature-nonce']));
  assert.equal(nonces.size, 3, '每次签名 nonce 都不一样');
  for (const n of nonces) assert.match(n, /^[0-9a-f-]{36}$/);
  // game_id 不带横线的也认
  const plain = await call(worker, post({ op: 'heartbeat', game_id: GAME.replaceAll('-', '') }));
  assert.equal(plain.status, 200);
}

// ── 固定时钟 / nonce：结果完全确定 ─────────────────────────────────────────────
{
  const signer = createSigner({ now: () => 1764633600_123, randomUUID: () => '0f1e2d3c-4b5a-4968-8778-695a4b3c2d1e' });
  const { status, data } = await call(signer, post({ op: 'start', code: 'ABCDEF123456' }), { ...ENV, ACCESS_KEY_SECRET: 'SECRET_TEST_abcdef0123456789' });
  assert.equal(status, 200);
  assert.equal(data.headers['x-bili-timestamp'], '1764633600', '毫秒向下取整成秒');
  assert.equal(data.headers['x-bili-content-md5'], '9ebb2ceac9d264595fea95cdff150c4d');
  assert.equal(data.headers.Authorization, '3586dad65d1a33e35a78a8494fd6febbff5adbd49bdb59d4b18c563a43e52b25', '和 open-spec B1 算好的例子一致');
}

// ── 参数校验：400 ─────────────────────────────────────────────────────────────
{
  const signer = createSigner();
  const bad = [
    ['not json', 'bad_request'],
    ['', 'bad_request'],
    ['[1,2]', 'bad_request'],
    ['null', 'bad_request'],
    ['"start"', 'bad_request'],
    [JSON.stringify({ op: 'start', code: 'A'.repeat(3000) }), 'bad_request'], // 太大
    [{}, 'bad_op'],
    [{ op: 'START', code: 'ABCDEF123456' }, 'bad_op'],
    [{ op: 'batchHeartbeat', game_ids: [GAME] }, 'bad_op'],
    [{ op: 'toString' }, 'bad_op'],
    [{ op: '__proto__' }, 'bad_op'],
    [{ op: ['start'] }, 'bad_op'],
    [{ op: 'start' }, 'bad_code'],
    [{ op: 'start', code: 'abcdef123456' }, 'bad_code'],
    [{ op: 'start', code: 'ABCDEF12345' }, 'bad_code'],
    [{ op: 'start', code: 'ABCDEF123456789' }, 'bad_code'],
    [{ op: 'start', code: 'ABCDEF12345"' }, 'bad_code'],
    [{ op: 'start', code: 'ABCDEF123456\n' }, 'bad_code'],
    [{ op: 'start', code: ' ABCDEF123456' }, 'bad_code'],
    [{ op: 'start', code: 123456789012 }, 'bad_code'],
    [{ op: 'start', code: 'ＡＢＣＤＥＦ１２３４５６' }, 'bad_code'],
    [{ op: 'heartbeat' }, 'bad_game_id'],
    [{ op: 'heartbeat', game_id: 'short' }, 'bad_game_id'],
    [{ op: 'heartbeat', game_id: GAME.toUpperCase() }, 'bad_game_id'],
    [{ op: 'heartbeat', game_id: `${GAME}","app_id":1` }, 'bad_game_id'],
    [{ op: 'end', game_id: '' }, 'bad_game_id'],
    [{ op: 'end', game_id: 42 }, 'bad_game_id'],
    [{ op: 'end', code: 'ABCDEF123456' }, 'bad_game_id'],
  ];
  for (const [body, error] of bad) {
    const r = await call(signer, post(body));
    assert.equal(r.status, 400, `${JSON.stringify(body).slice(0, 60)} → ${r.text}`);
    assert.equal(r.data.error, error, JSON.stringify(body).slice(0, 60));
    assert.ok(r.data.message, '带一句中文说明');
    assert.ok(!('headers' in r.data) && !('body' in r.data), '出错时什么都不签');
  }
  // 声明的 Content-Length 就超了：不读直接拒
  const big = new Request(`${BASE}/v1/sign`, { method: 'POST', headers: { 'content-length': '999999' }, body: '{}' });
  assert.equal((await call(signer, big)).data.error, 'bad_request');
  // 多字节字符按字节算大小
  const wide = JSON.stringify({ op: 'start', code: 'ABCDEF123456', pad: '弹'.repeat(700) }); // 约 2.1 KB
  assert.ok(wide.length < 2048 && Buffer.byteLength(wide) > 2048);
  assert.equal((await call(signer, post(wide))).data.error, 'bad_request');
  // 字段格式不对被拒的请求不占限流名额（超大的另算，见下）
  const ip = '198.51.100.7';
  for (let i = 0; i < 50; i += 1) await call(signer, post({ op: 'start', code: 'bad' }, { ip }));
  assert.equal((await call(signer, post({ op: 'start', code: 'ABCDEF123456' }, { ip }))).status, 200);
}

// ── 没有 Content-Length 的分块请求体：边读边数，超了立刻停 ─────────────────────
{
  // 1 MB，每块 1 KB，按需产出；记下被读走了多少块、有没有被取消
  const streamed = (total = 1024, chunk = 1024) => {
    const s = { pulled: 0, cancelled: false };
    s.stream = new ReadableStream({
      pull(c) {
        if (s.pulled >= total) { c.close(); return; }
        s.pulled += 1;
        c.enqueue(new Uint8Array(chunk).fill(0x20));
      },
      cancel() { s.cancelled = true; },
    }, { highWaterMark: 0 });
    return s;
  };
  const chunked = (stream, ip) => new Request(`${BASE}/v1/sign`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip }, body: stream, duplex: 'half',
  });
  let t = 1_800_000_000_000;
  const signer = createSigner({ now: () => t });
  const env = { ...ENV, IP_PER_MINUTE: '3', GLOBAL_PER_SECOND: '1000' };
  const ip = '198.51.100.20';

  const big = streamed();
  const req = chunked(big.stream, ip);
  assert.equal(req.headers.get('content-length'), null, '确实没有 Content-Length');
  const r = await call(signer, req, env);
  assert.deepEqual([r.status, r.data.error], [400, 'bad_request']);
  assert.ok(big.pulled <= 4, `超过 2048 字节就该停，却读了 ${big.pulled} KB`);
  assert.ok(big.cancelled, '剩下的流被取消');

  // 小的分块请求体照常签
  const small = new TextEncoder().encode(JSON.stringify({ op: 'start', code: 'ABCDEF123456' }));
  const ok = await call(signer, chunked(new ReadableStream({ start(c) { c.enqueue(small.slice(0, 10)); c.enqueue(small.slice(10)); c.close(); } }), '198.51.100.21'), env);
  assert.equal(ok.status, 200, ok.text);

  // 超大的请求算进同 IP 的总量：再来两次就满了，之后正常请求也 429，超大的连读都不读
  for (let i = 0; i < 2; i += 1) assert.equal((await call(signer, chunked(streamed().stream, ip), env)).status, 400);
  const limited = await call(signer, post({ op: 'heartbeat', game_id: GAME }, { ip }), env);
  assert.deepEqual([limited.status, limited.data.error], [429, 'rate_limited'], '刷超大请求的 IP 被限');
  const more = streamed();
  assert.equal((await call(signer, chunked(more.stream, ip), env)).status, 429);
  assert.equal(more.pulled, 0, '被限的 IP 不读请求体');
  // 声明的 Content-Length 超了也算
  const ip2 = '198.51.100.22';
  for (let i = 0; i < 3; i += 1) {
    const declared = new Request(`${BASE}/v1/sign`, { method: 'POST', headers: { 'content-length': '999999', 'cf-connecting-ip': ip2 }, body: '{}' });
    assert.equal((await call(signer, declared, env)).status, 400);
  }
  assert.equal((await call(signer, post({ op: 'heartbeat', game_id: GAME }, { ip: ip2 }), env)).status, 429);
  assert.equal((await call(signer, post({ op: 'heartbeat', game_id: GAME }, { ip: '198.51.100.23' }), env)).status, 200, '别的 IP 不受影响');
  t += 60_000;
  assert.equal((await call(signer, post({ op: 'heartbeat', game_id: GAME }, { ip }), env)).status, 200, '一分钟后恢复');
}

// ── 封身份码：403 ─────────────────────────────────────────────────────────────
{
  const signer = createSigner();
  const env = { ...ENV, BLOCKED_CODES: 'BLOCKEDCODE1,ZZZZZZZZZZZZ' };
  const r = await call(signer, post({ op: 'start', code: 'BLOCKEDCODE1' }), env);
  assert.deepEqual([r.status, r.data.error], [403, 'code_blocked']);
  assert.ok(r.data.message.includes('自己的 key'));
  assert.ok(!r.text.includes('BLOCKEDCODE1'), '不回显身份码');
  assert.equal((await call(signer, post({ op: 'start', code: 'ABCDEF123456' }), env)).status, 200, '别的照常');
  assert.equal((await call(signer, post({ op: 'heartbeat', game_id: GAME }), env)).status, 200, '续期不看封禁表');
}

// ── 限流：假时钟 ──────────────────────────────────────────────────────────────
{
  let t = 1_800_000_000_000;
  const signer = createSigner({ now: () => t });
  const ip = '192.0.2.10';
  const s = (body, opts = {}) => call(signer, post(body, { ip, ...opts }));

  // 同 IP 同身份码：10 秒一次
  assert.equal((await s({ op: 'start', code: 'ABCDEF123456' })).status, 200);
  t += 3_000;
  let r = await s({ op: 'start', code: 'ABCDEF123456' });
  assert.deepEqual([r.status, r.data.error, r.data.retry_after], [429, 'rate_limited', 7]);
  assert.equal(r.res.headers.get('retry-after'), '7');
  assert.ok(!('headers' in r.data));
  // 同 IP 别的身份码（大内网里另一个主播）不受影响
  assert.equal((await s({ op: 'start', code: 'OTHERCODE123' })).status, 200);
  // 别的 IP 同身份码也不受影响
  assert.equal((await s({ op: 'start', code: 'ABCDEF123456' }, { ip: '192.0.2.11' })).status, 200);
  t += 7_000;
  assert.equal((await s({ op: 'start', code: 'ABCDEF123456' })).status, 200, '10 秒后可以了');

  // 同 IP 开场：每分钟 6 次（已经 3 次了）
  t += 60_000;
  for (let i = 0; i < 6; i += 1) assert.equal((await s({ op: 'start', code: `CODE${String(i).padStart(8, '0')}` })).status, 200, `第 ${i + 1} 次`);
  r = await s({ op: 'start', code: 'CODE99999999' });
  assert.equal(r.status, 429, '第 7 次开场被拒');
  assert.equal(r.data.retry_after, 60);
  assert.equal((await s({ op: 'heartbeat', game_id: GAME })).status, 200, '续期不受开场次数影响');

  // 续期：同 game_id 8 秒一次（客户端每 20 秒一次，出错 10 秒后重试）
  t += 120_000;
  assert.equal((await s({ op: 'heartbeat', game_id: GAME })).status, 200);
  t += 5_000;
  r = await s({ op: 'heartbeat', game_id: GAME });
  assert.deepEqual([r.status, r.data.retry_after], [429, 3]);
  t += 5_000;
  assert.equal((await s({ op: 'heartbeat', game_id: GAME })).status, 200, '10 秒后的重试能过');
  t += 20_000;
  assert.equal((await s({ op: 'heartbeat', game_id: GAME })).status, 200, '正常的 20 秒节奏');

  // 关场：同 game_id 5 秒一次；关场和续期互不影响
  assert.equal((await s({ op: 'end', game_id: GAME })).status, 200);
  assert.equal((await s({ op: 'end', game_id: GAME })).status, 429);
  t += 5_000;
  assert.equal((await s({ op: 'end', game_id: GAME })).status, 200);
}
{
  // 同 IP 所有签名合计：每分钟 IP_PER_MINUTE 次
  let t = 1_800_000_000_000;
  const signer = createSigner({ now: () => t });
  const env = { ...ENV, IP_PER_MINUTE: '5', GLOBAL_PER_SECOND: '1000' };
  const ip = '192.0.2.50';
  const games = Array.from({ length: 6 }, (_, i) => `${String(i).repeat(8)}-60e9-4f8c-b5f3-6ad2cb888a22`);
  for (let i = 0; i < 5; i += 1) {
    assert.equal((await call(signer, post({ op: 'heartbeat', game_id: games[i] }, { ip }), env)).status, 200);
    t += 1_000;
  }
  const r = await call(signer, post({ op: 'heartbeat', game_id: games[5] }, { ip }), env);
  assert.deepEqual([r.status, r.data.retry_after], [429, 55], '最早那次 55 秒后过期');
  assert.equal((await call(signer, post({ op: 'heartbeat', game_id: games[5] }, { ip: '192.0.2.51' }), env)).status, 200, '别的 IP 不受影响');
  t += 55_000;
  assert.equal((await call(signer, post({ op: 'heartbeat', game_id: games[5] }, { ip }), env)).status, 200);
}
{
  // 每个实例的总量：每秒 GLOBAL_PER_SECOND 次（不分 IP）
  let t = 1_800_000_000_000;
  const signer = createSigner({ now: () => t });
  const env = { ...ENV, GLOBAL_PER_SECOND: '3' };
  for (let i = 0; i < 3; i += 1) assert.equal((await call(signer, post({ op: 'end', game_id: GAME }), env)).status, 200);
  const r = await call(signer, post({ op: 'end', game_id: GAME }), env);
  assert.deepEqual([r.status, r.data.retry_after], [429, 1]);
  t += 1_000;
  assert.equal((await call(signer, post({ op: 'end', game_id: GAME }), env)).status, 200);
}
{
  // 没有 CF-Connecting-IP（本地 wrangler dev 之类）：归到同一个 unknown，照样限
  const signer = createSigner({ now: () => 1_800_000_000_000 });
  const req = () => new Request(`${BASE}/v1/sign`, { method: 'POST', body: JSON.stringify({ op: 'start', code: 'ABCDEF123456' }) });
  assert.equal((await call(signer, req())).status, 200);
  assert.equal((await call(signer, req())).status, 429);
}
{
  // 限流器本身：内存不无限涨
  const lim = createLimiter({ maxKeys: 100 });
  let t = 0;
  for (let i = 0; i < 1000; i += 1) { lim.record(`k${i}`, 1_000, t); t += 50; }
  assert.ok(lim.size() <= 100, `键数 ${lim.size()} 超过上限`);
  assert.equal(lim.wait('k999', 1, 1_000, t), 950, '最近的还记得');
  const flood = createLimiter({ maxKeys: 10 });
  for (let i = 0; i < 50; i += 1) flood.record(`f${i}`, 60_000, 0); // 全都没过期 → 清空
  assert.ok(flood.size() <= 10);
  const one = createLimiter();
  assert.equal(one.wait('x', 2, 1_000, 0), 0);
  one.record('x', 1_000, 0); one.record('x', 1_000, 400);
  assert.equal(one.wait('x', 2, 1_000, 500), 500);
  assert.equal(one.wait('x', 2, 1_000, 999), 1);
  assert.equal(one.wait('x', 2, 1_000, 1_000), 0, '第一次过期后只剩一次，又能过了');
  assert.equal(one.wait('x', 1, 1_000, 1_000), 400, '只许一次的规则还要等第二次过期');
}

// ── 停用开关 / 没配好：503 ────────────────────────────────────────────────────
{
  const signer = createSigner();
  const off = await call(signer, post({ op: 'start', code: 'ABCDEF123456' }), { ...ENV, DISABLED: 'true' });
  assert.deepEqual([off.status, off.data.error], [503, 'disabled']);
  assert.ok(off.res.headers.get('retry-after'));
  assert.ok(off.data.message.includes('自己的 key'));
  assert.equal((await call(signer, post({ op: 'heartbeat', game_id: GAME }), { ...ENV, DISABLED: '1' })).status, 503, '续期也停');
  assert.equal((await call(signer, post('garbage'), { ...ENV, DISABLED: 'true' })).data.error, 'disabled', '停用时不看请求体');
  const health = await call(signer, new Request(`${BASE}/`), { ...ENV, DISABLED: 'true' });
  assert.deepEqual([health.status, health.data.enabled], [200, false]);

  for (const env of [{}, { ...ENV, ACCESS_KEY_SECRET: '' }, { ...ENV, ACCESS_KEY_ID: '' }, { ...ENV, APP_ID: '' }, { ...ENV, APP_ID: '17e12' }]) {
    const r = await call(signer, post({ op: 'start', code: 'ABCDEF123456' }), env);
    assert.deepEqual([r.status, r.data.error], [503, 'not_configured'], JSON.stringify(Object.keys(env)));
  }
  const noEnv = await signer.fetch(post({ op: 'start', code: 'ABCDEF123456' }));
  assert.deepEqual([noEnv.status, (await noEnv.json()).error], [503, 'not_configured'], '没有 env 也不炸');
}

// ── 方法和路径 ────────────────────────────────────────────────────────────────
{
  const signer = createSigner();
  const health = await call(signer, new Request(`${BASE}/`));
  assert.equal(health.status, 200);
  assert.deepEqual(health.data, { ok: true, service: 'tomopet-signer', enabled: true, configured: true });
  assert.ok(!health.text.includes(ENV.ACCESS_KEY_ID) && !health.text.includes(ENV.APP_ID), '健康检查不带 key 和 app_id');
  assert.equal((await call(signer, new Request(`${BASE}/`), {})).data.configured, false);
  assert.equal((await signer.fetch(new Request(`${BASE}/`, { method: 'HEAD' }), ENV)).status, 200);
  assert.equal((await call(signer, new Request(`${BASE}/?x=1`))).status, 200, '查询串不影响');

  for (const method of ['GET', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']) {
    const r = await call(signer, new Request(`${BASE}/v1/sign`, { method, ...(method === 'PUT' || method === 'PATCH' ? { body: '{}' } : {}) }));
    assert.deepEqual([r.status, r.data.error], [405, 'method_not_allowed'], method);
    assert.equal(r.res.headers.get('allow'), 'POST');
    assert.equal(r.res.headers.get('access-control-allow-origin'), null, '不给浏览器跨域用');
  }
  for (const method of ['POST', 'PUT', 'DELETE']) {
    const r = await call(signer, new Request(`${BASE}/`, { method, ...(method !== 'DELETE' ? { body: '{}' } : {}) }));
    assert.equal(r.status, 405, `${method} /`);
    assert.equal(r.res.headers.get('allow'), 'GET, HEAD');
  }
  for (const p of ['/sign', '/v1/sign/', '/v1/SIGN', '/v2/sign', '/favicon.ico', '/v1/sign/../x', '/.env']) {
    const r = await call(signer, post({ op: 'start', code: 'ABCDEF123456' }, { path: p }));
    assert.deepEqual([r.status, r.data.error], [404, 'not_found'], p);
  }
  // bililive_dm 那种「随便给个 body 就签」的旧接口不存在
  assert.equal((await call(signer, post('{"code":"ABCDEF123456","app_id":1}', { path: '/sign' }))).status, 404);
  // X-TomoPet-Version 头可带可不带
  assert.equal((await call(signer, post({ op: 'end', game_id: GAME }, { headers: { 'x-tomopet-version': '0.3.0' } }))).status, 200);
}

// ── 出了意外：500，不带细节 ───────────────────────────────────────────────────
{
  const signer = createSigner({ randomUUID: () => { throw new Error(`boom ${SECRET} ABCDEF123456`); } });
  const r = await call(signer, post({ op: 'start', code: 'ABCDEF123456' }));
  assert.deepEqual([r.status, r.data.error], [500, 'internal']);
  assert.ok(!r.text.includes('boom') && !r.text.includes('ABCDEF123456'), '不把异常内容回给客户端');
  const broken = createSigner();
  const throwing = { url: `${BASE}/v1/sign`, method: 'POST', headers: new Headers(), body: new ReadableStream({ pull(c) { c.error(new Error('stream broke')); } }) };
  assert.equal((await call(broken, throwing)).data.error, 'bad_request', '读请求体失败当成坏请求');
  assert.equal((await call(broken, { url: 'not a url', method: 'GET', headers: new Headers() })).status, 500);
}

// ── 不打日志、不泄露 ──────────────────────────────────────────────────────────
assert.deepEqual(logged, [], `Worker 不该打任何日志：${logged.join(' | ')}`);
{
  const src = fs.readFileSync(path.join(ROOT, 'signer', 'worker.js'), 'utf8');
  assert.ok(!/console\.(log|info|warn|error|debug)\s*\(/.test(src), 'worker.js 里没有 console 调用');
  assert.ok(!/\bimport\b[^;]*\bfrom\b/.test(src) && !/\brequire\(/.test(src), 'worker.js 不依赖任何包（Workers 里直接跑）');
  assert.ok(!/\bfetch\(/.test(src.replace(/async fetch\(request/g, '')), 'Worker 自己不发请求（客户端直连 B 站）');
}

// ── 部署配置：不含密钥，日志关掉 ──────────────────────────────────────────────
{
  const toml = fs.readFileSync(path.join(ROOT, 'signer', 'wrangler.toml'), 'utf8');
  assert.match(toml, /^name = "tomopet-signer"$/m);
  assert.match(toml, /^main = "worker\.js"$/m);
  assert.match(toml, /^compatibility_date = "\d{4}-\d{2}-\d{2}"$/m);
  assert.match(toml, /\[observability\]\s*\nenabled = false/, '关掉 Workers 日志');
  assert.match(toml, /^DISABLED = "false"$/m);
  assert.ok(!/^\s*(ACCESS_KEY_ID|ACCESS_KEY_SECRET|APP_ID|BLOCKED_CODES)\s*=/m.test(toml), '密钥和封禁表不写进 wrangler.toml');
  const date = toml.match(/^compatibility_date = "(.+)"$/m)[1];
  assert.ok(Date.parse(date) <= Date.now(), 'compatibility_date 不能是未来的日期');
  const ignore = fs.readFileSync(path.join(ROOT, 'signer', '.gitignore'), 'utf8');
  assert.ok(ignore.includes('.dev.vars') && ignore.includes('.wrangler/'), '本地密钥文件和 wrangler 缓存不进仓库');
  assert.ok(fs.existsSync(path.join(ROOT, 'signer', 'README.md')), '有部署说明');
}

// ── signer/ 不进安装包 ────────────────────────────────────────────────────────
assert.ok(!APP_DIRS.includes('signer') && !APP_FILES.some((f) => f.startsWith('signer')), '打包清单里没有 signer/');
assert.ok(APP_DIRS.every((d) => !d.includes('/') && d !== '.'), '打包按白名单拷文件夹，不会把整个仓库带进去');

console.log('signer ok');

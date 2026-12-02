/**
 * B 站直播开放平台的请求签名（core/bili-sign.js）：官方测试向量 + 两组自己算好的（Node 和 Python 各算过一遍，见 open-spec B1）。
 */
import assert from 'node:assert/strict';
import { OPEN_LIVE_HOST, md5Hex, signHeaders, stringToSign } from '../core/bili-sign.js';

assert.equal(OPEN_LIVE_HOST, 'https://live-open.biliapi.com');
assert.equal(md5Hex(''), 'd41d8cd98f00b204e9800998ecf8427e');
assert.equal(md5Hex('主播好'), 'f0b3f94e58afc6aa06f3996e1605346b', '按 UTF-8 字节算');

// ── 官方测试向量（开放平台「统一鉴权」文档）────────────────────────────────────
{
  const h = signHeaders({
    accessKeyId: 'xxxx',
    accessKeySecret: 'JzOzZfSHeYYnAMZ',
    contentMd5: 'fa6837e35b2f591865b288dfd859ce9d',
    nonce: 'ad184c09-095f-91c3-0849-230dd3744045',
    timestamp: 1624594467,
  });
  assert.equal(h.Authorization, 'a81c50234b6bbf15bc56e387ee4f19c6f871af2f70b837dc56db16517d4a341f');
  assert.equal(h['x-bili-signature-method'], 'HMAC-SHA256');
  assert.equal(h['x-bili-signature-version'], '1.0');
  assert.equal(h['x-bili-timestamp'], '1624594467');
}

// ── 开场次（start）：自己编的 key ───────────────────────────────────────────────
{
  const body = '{"code":"ABCDEF123456","app_id":1700000000000}';
  const h = signHeaders({ body, accessKeyId: 'AKID_TEST_0001', accessKeySecret: 'SECRET_TEST_abcdef0123456789', nonce: '0f1e2d3c-4b5a-4968-8778-695a4b3c2d1e', timestamp: 1764633600 });
  assert.equal(h['x-bili-content-md5'], '9ebb2ceac9d264595fea95cdff150c4d');
  assert.equal(stringToSign(h), [
    'x-bili-accesskeyid:AKID_TEST_0001',
    'x-bili-content-md5:9ebb2ceac9d264595fea95cdff150c4d',
    'x-bili-signature-method:HMAC-SHA256',
    'x-bili-signature-nonce:0f1e2d3c-4b5a-4968-8778-695a4b3c2d1e',
    'x-bili-signature-version:1.0',
    'x-bili-timestamp:1764633600',
  ].join('\n'));
  assert.equal(h.Authorization, '3586dad65d1a33e35a78a8494fd6febbff5adbd49bdb59d4b18c563a43e52b25');
  assert.deepEqual(Object.keys(h).sort(), ['Authorization', 'x-bili-accesskeyid', 'x-bili-content-md5', 'x-bili-signature-method', 'x-bili-signature-nonce', 'x-bili-signature-version', 'x-bili-timestamp']);
  // 毫秒传进来也按秒签
  const ms = signHeaders({ body, accessKeyId: 'AKID_TEST_0001', accessKeySecret: 'SECRET_TEST_abcdef0123456789', nonce: '0f1e2d3c-4b5a-4968-8778-695a4b3c2d1e', timestamp: 1764633600123 });
  assert.equal(ms.Authorization, h.Authorization);
}

// ── 场次心跳（heartbeat）────────────────────────────────────────────────────────
{
  const h = signHeaders({ body: '{"game_id":"f0423922-60e9-4f8c-b5f3-6ad2cb888a22"}', accessKeyId: 'AKID_TEST_0001', accessKeySecret: 'SECRET_TEST_abcdef0123456789', nonce: '11111111-2222-4333-8444-555555555555', timestamp: 1764633620 });
  assert.equal(h['x-bili-content-md5'], '09a91a1bc7a019e5696eee7c3226c923');
  assert.equal(h.Authorization, 'b7eac65634bee98f2511f106a4e66fdb6fe284a0bf2ec48e85bbad7c698f1bd9');
}

// ── 默认值：nonce 每次不一样（UUID），时间戳是秒 ─────────────────────────────────
{
  const before = Math.floor(Date.now() / 1000);
  const a = signHeaders({ body: '{}', accessKeyId: 'id', accessKeySecret: 'secret' });
  const b = signHeaders({ body: '{}', accessKeyId: 'id', accessKeySecret: 'secret' });
  assert.match(a['x-bili-signature-nonce'], /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.notEqual(a['x-bili-signature-nonce'], b['x-bili-signature-nonce']);
  assert.notEqual(a.Authorization, b.Authorization);
  const ts = Number(a['x-bili-timestamp']);
  assert.ok(ts >= before && ts <= before + 2, '秒，不是毫秒');
  assert.match(a.Authorization, /^[0-9a-f]{64}$/);
}

// ── 缺东西直接报错（不签一个注定被拒的请求）──────────────────────────────────────
assert.throws(() => signHeaders({ body: '{}', accessKeyId: '', accessKeySecret: 'x' }));
assert.throws(() => signHeaders({ body: '{}', accessKeyId: 'x', accessKeySecret: '' }));
assert.throws(() => signHeaders({ body: { code: 1 }, accessKeyId: 'x', accessKeySecret: 'y' }), TypeError);

console.log('bili-sign：通过');

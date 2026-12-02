/**
 * TomoPet 的签名服务（Cloudflare Worker）：「服务签名」模式下，主播只填身份码，签名用的 access_key 留在这里，不进 GitHub、不进安装包。
 *
 * 接口（open-spec B8「Recommended contract」）：
 *   POST /v1/sign   体 {"op":"start","code":"<身份码>"} | {"op":"heartbeat","game_id":"…"} | {"op":"end","game_id":"…"}
 *     200 → { url, body, headers }：客户端把 body 原样（一个字节都不改）POST 到 url，头用 headers 再加
 *           Content-Type: application/json 和 Accept: application/json。nonce 只能用一次，时间戳 10 分钟内有效，拿到就发。
 *     400 {"error":"bad_request|bad_op|bad_code|bad_game_id"} · 403 {"error":"code_blocked"} · 405 方法不对
 *     429 {"error":"rate_limited","retry_after":秒} · 503 {"error":"disabled"|"not_configured"} · 404 别的路径
 *   GET /           一个很小的健康检查 JSON（不含任何密钥）。
 *   出错的 JSON 另带一句中文 message，方便用 curl 排查；客户端只认 error。
 *
 * 为什么由 Worker 自己拼请求体：客户端只能给 op 和身份码 / game_id，app_id 固定用 Worker 里配的（JSON 整数），
 * 这样它不是一个「什么都给签」的签名机，别人拿去也只能开 / 续 / 关一场互动玩法。
 *
 * 签名和 open-spec B1 完全一样：六个 x-bili-* 头按名字排序、`名:值` 用 \n 连起来（末尾不加换行），
 * 用 secret 做 HMAC-SHA256 取小写十六进制；x-bili-content-md5 是要发的那串 body 的 MD5。
 * HMAC 用 Web Crypto（crypto.subtle）；MD5 用下面自带的纯 JS 实现（不依赖非标准的 digest('MD5')，Node 里也能跑测试）。
 *
 * 限流是尽力而为：每个 Worker 实例（isolate）各记各的（内存里的 Map），实例多了、重启了就各自重新数。
 * 挡得住一个人狂刷，挡不住分布式滥用；真被刷了就把 DISABLED 设成 true 或在 BLOCKED_CODES 里封身份码（见 README）。
 *
 * 环境变量（wrangler secret / vars）：
 *   ACCESS_KEY_ID、ACCESS_KEY_SECRET（必须是 secret）、APP_ID（纯数字）
 *   DISABLED=true          立刻停用签名（返回 503 disabled）
 *   BLOCKED_CODES=A,B      封掉这些身份码（返回 403 code_blocked；身份码算私密信息，用 secret 存，别写进 wrangler.toml）
 *   IP_PER_MINUTE=30       同一 IP 每分钟最多签几次（所有 op 合计；超大 / 读不了的请求体也算一次）
 *   GLOBAL_PER_SECOND=8    每个实例每秒最多签几次
 *
 * 绝不 console.log：不记密钥、不记身份码、不记 game_id（README「隐私」一节）。
 */

export const OPEN_LIVE_HOST = 'https://live-open.biliapi.com';
export const OP_PATHS = { start: '/v2/app/start', heartbeat: '/v2/app/heartbeat', end: '/v2/app/end' };
// 身份码：blivechat 的经验格式（官方没写死，open-spec A27）；game_id：UUID（带不带横线都认）。
export const CODE_RE = /^[0-9A-Z]{12,14}$/;
export const GAME_ID_RE = /^[0-9a-f-]{32,36}$/;
const APP_ID_RE = /^[1-9][0-9]{0,19}$/;
const MAX_BODY = 2048;

// 限流的默认值。同一 IP 后面可能有好几个主播（运营商大内网很常见），所以按「IP + 身份码 / game_id」限单场的频率，
// 按 IP 只限总量。客户端每 20 秒续一次，网络出错 10 秒后重试一次，所以续期给 8 秒的间隔。
export const DEFAULT_LIMITS = Object.freeze({
  startSameCodeMs: 10_000, // 同 IP 同身份码：10 秒一次
  startPerIpPerMinute: 6, // 同 IP 开场：每分钟 6 次
  heartbeatSameGameMs: 8_000, // 同 IP 同 game_id 续期：8 秒一次
  endSameGameMs: 5_000, // 同 IP 同 game_id 关场：5 秒一次
  ipPerMinute: 30, // 同 IP 所有签名合计：每分钟 30 次（IP_PER_MINUTE）
  globalPerSecond: 8, // 每个实例：每秒 8 次（GLOBAL_PER_SECOND）
});

const ERROR_TEXT = {
  bad_request: '请求体不是 JSON 对象，或者太大了。',
  bad_op: 'op 只能是 start、heartbeat、end。',
  bad_code: '身份码格式不对（应为 12～14 位大写字母和数字）。',
  bad_game_id: 'game_id 格式不对。',
  code_blocked: '这个身份码已被签名服务停用，请改用「自己的 key」模式，或联系作者。',
  rate_limited: '签名请求太频繁了，请稍后再试。',
  disabled: '签名服务暂时停用了，请稍后再试，或改用「自己的 key」模式。',
  not_configured: '签名服务还没配好（缺 ACCESS_KEY_ID / ACCESS_KEY_SECRET / APP_ID）。',
  method_not_allowed: '这个地址不支持这个请求方法。',
  not_found: '没有这个地址。签名接口是 POST /v1/sign。',
  internal: '签名服务内部出错了，请稍后再试。',
};

// ── MD5（RFC 1321，纯 JS）──────────────────────────────────────────────────────
const MD5_S = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];
// K[i] = floor(|sin(i+1)| · 2^32)，直接写死，不靠 Math.sin 的精度。
const MD5_K = new Int32Array([
  0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
  0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
  0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
  0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed, 0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
  0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
  0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
  0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
  0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391,
]);

/** 小写十六进制 MD5。字符串按 UTF-8 算；也可以直接给 Uint8Array。 */
export function md5Hex(input) {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  const len = bytes.length;
  const total = (((len + 8) >>> 6) + 1) * 64; // 补一个 0x80、若干 0、再 8 字节长度，凑成 64 的倍数
  const buf = new Uint8Array(total);
  buf.set(bytes);
  buf[len] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(total - 8, (len * 8) % 0x100000000, true); // 位长度，小端，低 32 位
  view.setUint32(total - 4, Math.floor(len / 0x20000000), true); // 高 32 位
  let a0 = 0x67452301, b0 = 0xefcdab89 | 0, c0 = 0x98badcfe | 0, d0 = 0x10325476;
  const m = new Int32Array(16);
  for (let off = 0; off < total; off += 64) {
    for (let j = 0; j < 16; j += 1) m[j] = view.getInt32(off + j * 4, true);
    let a = a0, b = b0, c = c0, d = d0;
    for (let i = 0; i < 64; i += 1) {
      let f, g;
      if (i < 16) { f = (b & c) | (~b & d); g = i; }
      else if (i < 32) { f = (d & b) | (~d & c); g = (5 * i + 1) & 15; }
      else if (i < 48) { f = b ^ c ^ d; g = (3 * i + 5) & 15; }
      else { f = c ^ (b | ~d); g = (7 * i) & 15; }
      f = (f + a + MD5_K[i] + m[g]) | 0;
      a = d; d = c; c = b;
      b = (b + ((f << MD5_S[i]) | (f >>> (32 - MD5_S[i])))) | 0;
    }
    a0 = (a0 + a) | 0; b0 = (b0 + b) | 0; c0 = (c0 + c) | 0; d0 = (d0 + d) | 0;
  }
  let hex = '';
  for (const word of [a0, b0, c0, d0]) {
    for (let k = 0; k < 4; k += 1) hex += ((word >>> (k * 8)) & 0xff).toString(16).padStart(2, '0');
  }
  return hex;
}

// ── 签名（open-spec B1）────────────────────────────────────────────────────────
/** 待签名串：头按名字排序，`名:值` 用 \n 连起来，首尾都不加换行。 */
export function buildStringToSign(headers) {
  return Object.keys(headers).sort().map((key) => `${key}:${headers[key]}`).join('\n');
}

let cachedKey = null; // { secret, key }：同一个 secret 只导入一次
async function hmacKey(secret) {
  if (cachedKey && cachedKey.secret === secret) return cachedKey.key;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  cachedKey = { secret, key };
  return key;
}

/** HMAC-SHA256(secret, message) 的小写十六进制。 */
export async function hmacSha256Hex(secret, message) {
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(secret), new TextEncoder().encode(message));
  return Array.from(new Uint8Array(sig), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * 给一串要 POST 的 body 签名，返回六个 x-bili-* 头加 Authorization（不含 Content-Type / Accept，那两个客户端自己加）。
 * timestamp 是秒；nonce 默认 crypto.randomUUID()。
 */
export async function signHeaders({ body, accessKeyId, accessKeySecret, timestamp, nonce }) {
  const headers = {
    'x-bili-accesskeyid': accessKeyId,
    'x-bili-content-md5': md5Hex(body),
    'x-bili-signature-method': 'HMAC-SHA256',
    'x-bili-signature-nonce': nonce ?? crypto.randomUUID(),
    'x-bili-signature-version': '1.0',
    'x-bili-timestamp': String(timestamp ?? Math.floor(Date.now() / 1000)),
  };
  headers.Authorization = await hmacSha256Hex(accessKeySecret, buildStringToSign(headers));
  return headers;
}

/** 按 op 拼出要发给 B 站的请求体（字符串）。app_id 是数字串，原样写成 JSON 整数，不经过 Number，不丢精度。 */
export function buildBody(op, { code, gameId, appId }) {
  if (op === 'start') return `{"code":${JSON.stringify(code)},"app_id":${appId}}`;
  if (op === 'heartbeat') return `{"game_id":${JSON.stringify(gameId)}}`;
  return `{"app_id":${appId},"game_id":${JSON.stringify(gameId)}}`;
}

// ── 限流（每个实例内存里的，尽力而为）──────────────────────────────────────────
/** 滑动窗口计数：key → 窗口内的时间戳。check 只看不记，全部通过后再 record；超长、读不出来的请求也记一笔（防止拿大包刷），别的被拒请求不占名额。 */
export function createLimiter({ maxKeys = 20_000 } = {}) {
  const hits = new Map(); // key → { times: number[], windowMs }
  const live = (entry, at) => entry.times.filter((t) => t > at - entry.windowMs);
  return {
    /** 还要等多少毫秒（0 = 可以）。 */
    wait(key, max, windowMs, at) {
      const entry = hits.get(key);
      if (!entry) return 0;
      const times = entry.times.filter((t) => t > at - windowMs);
      return times.length < max ? 0 : times[times.length - max] + windowMs - at;
    },
    record(key, windowMs, at) {
      const entry = hits.get(key) || { times: [], windowMs };
      entry.windowMs = Math.max(entry.windowMs, windowMs);
      entry.times = live(entry, at);
      entry.times.push(at);
      hits.set(key, entry);
      if (hits.size > maxKeys) {
        for (const [k, e] of hits) if (!live(e, at).length) hits.delete(k);
        if (hits.size > maxKeys) hits.clear(); // 实在太多（被刷）就全清，宁可少限也别把内存撑爆
      }
    },
    size: () => hits.size,
  };
}

function intEnv(value, fallback, min, max) {
  const n = Number.parseInt(String(value ?? '').trim(), 10);
  return Number.isFinite(n) && n >= min && n <= max ? n : fallback;
}

function truthy(value) {
  return /^(1|true|yes|on)$/i.test(String(value ?? '').trim());
}

/** 从 env 读配置；缺东西时 configured=false。 */
export function readEnv(env = {}) {
  const accessKeyId = String(env.ACCESS_KEY_ID ?? '').trim();
  const accessKeySecret = String(env.ACCESS_KEY_SECRET ?? '').trim();
  const appId = String(env.APP_ID ?? '').trim();
  const blocked = new Set(String(env.BLOCKED_CODES ?? '').split(/[\s,，]+/).map((s) => s.trim()).filter(Boolean));
  return {
    accessKeyId, accessKeySecret, appId, blocked,
    disabled: truthy(env.DISABLED),
    configured: Boolean(accessKeyId && accessKeySecret && APP_ID_RE.test(appId)),
    limits: {
      ...DEFAULT_LIMITS,
      ipPerMinute: intEnv(env.IP_PER_MINUTE, DEFAULT_LIMITS.ipPerMinute, 1, 10_000),
      globalPerSecond: intEnv(env.GLOBAL_PER_SECOND, DEFAULT_LIMITS.globalPerSecond, 1, 10_000),
    },
  };
}

// ── HTTP ──────────────────────────────────────────────────────────────────────
const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };

function json(status, data, extra = {}) {
  return new Response(JSON.stringify(data), { status, headers: { ...JSON_HEADERS, ...extra } });
}

function fail(status, error, extra = {}, fields = {}) {
  return json(status, { error, ...fields, message: ERROR_TEXT[error] || '' }, extra);
}

function rateLimited(waitMs) {
  const retryAfter = Math.max(1, Math.ceil(waitMs / 1000));
  return fail(429, 'rate_limited', { 'retry-after': String(retryAfter) }, { retry_after: retryAfter });
}

/** 边读边数请求体：超过 MAX_BODY 字节立刻取消，不整个缓存（分块传输没有 Content-Length）。 → 字符串，或 null（太大 / 读失败）。 */
async function readBodyText(request) {
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_BODY) return null;
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY) {
        reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  }
  const bytes = new Uint8Array(size);
  let off = 0;
  for (const c of chunks) { bytes.set(c, off); off += c.byteLength; }
  return new TextDecoder().decode(bytes);
}

/** 读并校验请求体 → { op, code, gameId } 或 { error }；太大 / 读不了的另带 oversized，要算进同 IP 的总量。 */
async function readRequest(request) {
  const text = await readBodyText(request);
  if (text === null) return { error: 'bad_request', oversized: true };
  let data;
  try { data = JSON.parse(text); } catch { return { error: 'bad_request' }; }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { error: 'bad_request' };
  const op = data.op;
  if (typeof op !== 'string' || !Object.hasOwn(OP_PATHS, op)) return { error: 'bad_op' };
  if (op === 'start') {
    if (typeof data.code !== 'string' || !CODE_RE.test(data.code)) return { error: 'bad_code' };
    return { op, code: data.code };
  }
  if (typeof data.game_id !== 'string' || !GAME_ID_RE.test(data.game_id)) return { error: 'bad_game_id' };
  return { op, gameId: data.game_id };
}

/** 这次请求要过的限流规则：[key, max, windowMs]。 */
function rulesFor(req, ip, limits) {
  const rules = [
    ['global', limits.globalPerSecond, 1_000],
    [`ip|${ip}`, limits.ipPerMinute, 60_000],
  ];
  if (req.op === 'start') {
    rules.push([`start|${ip}`, limits.startPerIpPerMinute, 60_000]);
    rules.push([`start|${ip}|${req.code}`, 1, limits.startSameCodeMs]);
  } else if (req.op === 'heartbeat') {
    rules.push([`heartbeat|${ip}|${req.gameId}`, 1, limits.heartbeatSameGameMs]);
  } else {
    rules.push([`end|${ip}|${req.gameId}`, 1, limits.endSameGameMs]);
  }
  return rules;
}

/**
 * 造一个 Worker（测试里可以换掉时钟、nonce 和限流器）。
 * 正式部署用的是文件末尾的 default export（一个实例内共享同一个限流器）。
 */
export function createSigner({ now = () => Date.now(), randomUUID = () => crypto.randomUUID(), limiter = createLimiter() } = {}) {
  async function handleSign(request, env) {
    const cfg = readEnv(env);
    if (cfg.disabled) return fail(503, 'disabled', { 'retry-after': '600' });
    if (!cfg.configured) return fail(503, 'not_configured');
    const ip = request.headers.get('cf-connecting-ip') || 'unknown';
    const ipKey = `ip|${ip}`;
    // 同 IP 总量已满就不读请求体
    const ipWait = limiter.wait(ipKey, cfg.limits.ipPerMinute, 60_000, now());
    if (ipWait > 0) return rateLimited(ipWait);
    const req = await readRequest(request);
    if (req.error) {
      if (req.oversized) limiter.record(ipKey, 60_000, now()); // 超大 / 读不了的算进同 IP 总量
      return fail(400, req.error);
    }
    if (req.op === 'start' && cfg.blocked.has(req.code)) return fail(403, 'code_blocked');

    const at = now();
    const rules = rulesFor(req, ip, cfg.limits);
    const waitMs = Math.max(0, ...rules.map(([key, max, windowMs]) => limiter.wait(key, max, windowMs, at)));
    if (waitMs > 0) return rateLimited(waitMs);
    for (const [key, , windowMs] of rules) limiter.record(key, windowMs, at);

    const body = buildBody(req.op, { code: req.code, gameId: req.gameId, appId: cfg.appId });
    const headers = await signHeaders({
      body,
      accessKeyId: cfg.accessKeyId,
      accessKeySecret: cfg.accessKeySecret,
      timestamp: Math.floor(at / 1000),
      nonce: randomUUID(),
    });
    return json(200, { url: OPEN_LIVE_HOST + OP_PATHS[req.op], body, headers });
  }

  return {
    async fetch(request, env = {}) {
      try {
        const { pathname } = new URL(request.url);
        if (pathname === '/v1/sign') {
          if (request.method !== 'POST') return fail(405, 'method_not_allowed', { allow: 'POST' });
          return await handleSign(request, env);
        }
        if (pathname === '/') {
          if (request.method !== 'GET' && request.method !== 'HEAD') return fail(405, 'method_not_allowed', { allow: 'GET, HEAD' });
          const cfg = readEnv(env);
          return json(200, { ok: true, service: 'tomopet-signer', enabled: !cfg.disabled, configured: cfg.configured });
        }
        return fail(404, 'not_found');
      } catch {
        // 不带任何细节（细节里可能有身份码之类），也不打日志
        return fail(500, 'internal');
      }
    },
  };
}

export default createSigner();

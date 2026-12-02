/**
 * B 站直播弹幕：官方的直播开放平台（身份码玩法），读主播自己直播间的弹幕 / SC / 礼物 / 上舰 / 进房 / 点赞。
 * 只用官方接口，不用网页端那套非官方协议（用户定的）。协议细节见 open-spec（2026-12-02 对照 blivedm / bililive_dm / blivechat 核过）。
 *
 * 一场的流程：
 *   1. 上次没结束的场次（stateFile 里记着）先结束掉；
 *   2. POST /v2/app/start {code, app_id} → game_id、WebSocket 地址和认证串、主播信息；马上记进 stateFile（程序崩了下次也能结束它）；
 *   3. 每 20 秒 POST /v2/app/heartbeat {game_id}；网络错隔 10 秒补一次；7003 = 场次过期，重新开一场；一分钟都没成功也重新开；
 *   4. WebSocket 轮着连 wss_link：发 op 7（认证串原样）→ 等 op 8 {code:0} → 马上发 op 2 心跳，之后每 20 秒一次；
 *      40 秒没收到任何数据当断了；断了按 1、2、4… 秒重连（换下一个地址），连续失败 max(3, 地址数) 次就结束这场重新开；
 *      连着几场都没认证成功（防火墙 / 代理拦了 wss）：下一场隔 10、20、40… 秒再开，第二场起状态显示 live.network，后台照样重试；
 *   5. 收到 INTERACTION_END（game_id 是这一场的）也重新开；连满一天主动重开一次（文档说 7 天会悄悄断）；
 *   6. stop()：关连接，POST /v2/app/end（最多等 3 秒），成功了清掉 stateFile。
 * 两次 start 至少隔 10 秒；7007（身份码不对）/ 7010 / 5004 / 5011 不自动重试，等用户改设置或点「测试」。
 *
 * 签名两种：
 *   local    用户自己在开放平台申请的 app_id / access_key_id / access_key_secret，在这台电脑上签（core/bili-sign.js）；
 *   service  作者的签名服务（Cloudflare Worker）：POST {op, code | game_id} → {url, body, headers}，
 *            再把 body 原样 POST 到 url（只认 https://live-open.biliapi.com/v2/app/<op>）。key 不出作者的服务，用户只填身份码。
 *
 * 身份码、key、认证串都不写进日志。WebSocket 用主进程里 Node 自带的那个（undici）：binaryType 设成 arraybuffer，
 * 收到 Blob / Buffer 也能处理。失败都是带 code / hint 的中文错误（live.*），显示在设置「直播」那一页。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import zlib from 'node:zlib';
import { codedError, isPlainObject, readJson, writeJsonAtomic } from './store.js';
import { OPEN_LIVE_HOST, md5Hex, signHeaders } from './bili-sign.js';

/** 作者的签名服务地址，例如 https://xxx.workers.dev/v1/sign；'' = 还没有。 */
export const DEFAULT_SIGNER_URL = '';

// ── WebSocket 包 ──────────────────────────────────────────────────────────────
// 包头 16 字节，大端：u32 包长（含包头）、u16 包头长 = 16、u16 ver、u32 op、u32 seq。
export const OP = Object.freeze({ HEARTBEAT: 2, HEARTBEAT_REPLY: 3, MESSAGE: 5, AUTH: 7, AUTH_REPLY: 8 });
const HEADER_LEN = 16;
const MAX_INFLATE = 8 * 1024 * 1024;
const MAX_NEST = 3;

/** 打一个包。客户端发的包 ver = 1、seq = 1（和 blivedm 一样）。body：字符串 / Buffer / 对象（转 JSON）。 */
export function encodePacket(op, body = '', { ver = 1, seq = 1 } = {}) {
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
  const head = Buffer.alloc(HEADER_LEN);
  head.writeUInt32BE(HEADER_LEN + payload.length, 0);
  head.writeUInt16BE(HEADER_LEN, 4);
  head.writeUInt16BE(ver, 6);
  head.writeUInt32BE(op, 8);
  head.writeUInt32BE(seq, 12);
  return Buffer.concat([head, payload]);
}

function inflate(body) {
  try {
    return zlib.inflateSync(body, { maxOutputLength: MAX_INFLATE });
  } catch (error) {
    // 万一是不带 zlib 头的裸 deflate（bililive_dm 是跳过两字节头再解的）
    try { return zlib.inflateRawSync(body, { maxOutputLength: MAX_INFLATE }); } catch { throw error; }
  }
}

/**
 * 拆服务器发来的一帧：一帧里可能有好几个包（按包长切）；op 5 的 ver 2 是 zlib、ver 3 是 brotli，解开后里面又是包，递归拆。
 * 返回 [{ op, ver, body: Buffer }]；op 3（心跳回复）是 { op, ver, popularity }，它后面不再往下切（包长不含回显的内容）。
 * 包头坏了 / 半截的就停下，前面拆出来的照样返回。解压失败抛错。
 */
export function decodePackets(input, depth = 0) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  const out = [];
  let off = 0;
  while (off + HEADER_LEN <= buf.length) {
    const packLen = buf.readUInt32BE(off);
    const headLen = buf.readUInt16BE(off + 4);
    const ver = buf.readUInt16BE(off + 6);
    const op = buf.readUInt32BE(off + 8);
    if (headLen < HEADER_LEN || off + headLen > buf.length) break;
    if (op === OP.HEARTBEAT_REPLY) {
      out.push({ op, ver, popularity: off + headLen + 4 <= buf.length ? buf.readUInt32BE(off + headLen) : 0 });
      break;
    }
    if (packLen < headLen || off + packLen > buf.length) break;
    const body = buf.subarray(off + headLen, off + packLen);
    if (op === OP.MESSAGE && (ver === 2 || ver === 3)) {
      if (depth >= MAX_NEST) throw new Error('压缩包套得太深');
      const inner = ver === 2 ? inflate(body) : zlib.brotliDecompressSync(body, { maxOutputLength: MAX_INFLATE });
      out.push(...decodePackets(inner, depth + 1));
    } else {
      out.push({ op, ver, body });
    }
    off += packLen;
  }
  return out;
}

// ── 消息 → 统一的事件 ──────────────────────────────────────────────────────────
export const CMD = Object.freeze({
  DM: 'LIVE_OPEN_PLATFORM_DM',
  DM_MIRROR: 'LIVE_OPEN_PLATFORM_DM_MIRROR',
  GIFT: 'LIVE_OPEN_PLATFORM_SEND_GIFT',
  SUPER_CHAT: 'LIVE_OPEN_PLATFORM_SUPER_CHAT',
  SUPER_CHAT_DEL: 'LIVE_OPEN_PLATFORM_SUPER_CHAT_DEL',
  GUARD: 'LIVE_OPEN_PLATFORM_GUARD',
  LIKE: 'LIVE_OPEN_PLATFORM_LIKE',
  ENTER: 'LIVE_OPEN_PLATFORM_LIVE_ROOM_ENTER',
  LIVE_START: 'LIVE_OPEN_PLATFORM_LIVE_START',
  LIVE_END: 'LIVE_OPEN_PLATFORM_LIVE_END',
  INTERACTION_END: 'LIVE_OPEN_PLATFORM_INTERACTION_END',
});
export const GUARD_NAMES = Object.freeze({ 1: '总督', 2: '提督', 3: '舰长' });

const str = (value, max = 500) => String(value ?? '').slice(0, max);
const num = (value) => { const n = Number(value); return Number.isFinite(n) ? n : 0; };
const money = (value) => Math.round(value * 100) / 100;

/** 观众：open_id 认人（uid 一律是 0）。名字和勋章取 src，粉丝勋章 / 大航海等级取 d（上舰消息的名字在 user_info 里）。 */
function userOf(d, src = d) {
  return {
    name: str(src?.uname, 64),
    openId: str(src?.open_id, 80),
    guardLevel: num(d?.guard_level),
    medalName: str(d?.fans_medal_name, 32),
    medalLevel: num(d?.fans_medal_level),
    medalWearing: Boolean(d?.fans_medal_wearing_status),
  };
}
const NOBODY = Object.freeze({ name: '', openId: '', guardLevel: 0, medalName: '', medalLevel: 0, medalWearing: false });

/**
 * 一条 {cmd, data} → 统一的事件（interfaces.md 里的形状；多出来的几个字段是附带的）。
 * 不认识的 cmd、INTERACTION_END（内部用）返回 null。at 用收到的时间（本机时钟，毫秒）。
 */
export function normalizeCommand(message, at = Date.now()) {
  const cmd = str(message?.cmd, 100).split(':')[0];
  const d = isPlainObject(message?.data) ? message.data : {};
  const id = str(d.msg_id, 100);
  switch (cmd) {
    case CMD.DM:
      return {
        type: 'danmaku', id, at, user: userOf(d), text: str(d.msg), isEmoji: num(d.dm_type) === 1, isAdmin: num(d.is_admin) === 1,
        emojiUrl: str(d.emoji_img_url, 300), replyTo: str(d.reply_uname, 64) || null,
      };
    case CMD.DM_MIRROR:
      // 连麦时别的直播间转过来的弹幕：不带发送人
      return { type: 'danmaku', id, at, user: { ...NOBODY }, text: str(d.msg), isEmoji: num(d.dm_type) === 1, isAdmin: false, emojiUrl: str(d.emoji_img_url, 300), replyTo: null, mirror: true };
    case CMD.GIFT: {
      const giftNum = num(d.gift_num) || 1;
      const paid = d.paid === true || d.paid === 1;
      // 1000 = 1 元。免费礼物的 price / r_price 是银瓜子，不算钱。
      const unit = num(d.r_price ?? d.price);
      return {
        type: 'gift', id, at, user: userOf(d), giftName: str(d.gift_name, 40), num: giftNum, paid,
        priceYuan: paid ? money((unit * giftNum) / 1000) : 0,
        comboId: str(isPlainObject(d.combo_info) ? d.combo_info.combo_id : '', 100),
        giftId: num(d.gift_id), blind: Boolean(isPlainObject(d.blind_gift) && d.blind_gift.status),
      };
    }
    case CMD.SUPER_CHAT:
      return {
        type: 'superchat', id, at, user: userOf(d), scId: num(d.message_id), text: str(d.message), priceYuan: num(d.rmb),
        durationSec: Math.max(0, num(d.end_time) - num(d.start_time)),
      };
    case CMD.SUPER_CHAT_DEL:
      return { type: 'superchat_del', at, scIds: (Array.isArray(d.message_ids) ? d.message_ids : []).map(num).filter(Boolean) };
    case CMD.GUARD: {
      const level = num(d.guard_level);
      const count = num(d.guard_num) || 1;
      const unit = str(d.guard_unit, 8);
      // price 是金瓜子（1000 = 1 元），按「每月」算（open-spec B6：是单价还是总价官方没写清）。
      return {
        type: 'guard', id, at, user: userOf(d, isPlainObject(d.user_info) ? d.user_info : {}), level, levelName: GUARD_NAMES[level] || '',
        num: count, unit, priceYuan: money((num(d.price) * (unit === '月' ? count : 1)) / 1000),
      };
    }
    case CMD.LIKE:
      return { type: 'like', at, user: userOf(d), count: num(d.like_count), text: str(d.like_text, 60), id };
    case CMD.ENTER:
      return { type: 'enter', at, user: userOf(d), id };
    case CMD.LIVE_START:
    case CMD.LIVE_END:
      return { type: cmd === CMD.LIVE_START ? 'live_start' : 'live_end', at, title: str(d.title, 100), area: str(d.area_name, 40), id };
    default:
      return null;
  }
}

// ── 场次 ──────────────────────────────────────────────────────────────────────
/** 各种时间（毫秒）。测试可以整体调小。 */
export const TIMING = Object.freeze({
  requestTimeoutMs: 10_000,        // 一次接口调用（含签名服务）最多等多久
  endTimeoutMs: 3_000,             // 结束场次最多等多久（退出程序时也是这个）
  minStartGapMs: 10_000,           // 两次 start 至少隔多久
  gameHeartbeatMs: 20_000,
  gameHeartbeatRetryMs: 10_000,    // 场次心跳网络错：隔这么久补一次
  gameWatchdogMs: 60_000,          // 场次心跳这么久都没成功 → 重新开一场
  connectTimeoutMs: 15_000,
  authTimeoutMs: 10_000,
  wsHeartbeatMs: 20_000,
  idleMs: 40_000,                  // 这么久没收到任何数据当断了
  reconnectBaseMs: 1_000,
  reconnectMaxMs: 30_000,
  stableMs: 60_000,                // 连上超过这么久再断，失败次数从头算
  restartEveryMs: 24 * 3600_000,
  busyRetryMs: 60_000,             // 7002 / 7008
  cooldownRetryMs: 10_000,         // 7001 / 4004
  rateLimitRetryMs: 60_000,        // 4009
  clockRetryMs: 60_000,            // 4003（用户把时间同步好就自己连上）
  disabledRetryMs: 300_000,        // 签名服务暂停（503）
  backoffBaseMs: 10_000,           // 网络错 / 服务器错：10、20、40… 秒
  backoffMaxMs: 300_000,
  testTimeoutMs: 40_000,
});

const DEDUPE_KEEP = 2000;
const JSON_HEADERS = Object.freeze({ 'Content-Type': 'application/json', Accept: 'application/json' });
const REQUIRED_SIGNED = ['x-bili-accesskeyid', 'x-bili-content-md5', 'x-bili-signature-method', 'x-bili-signature-nonce', 'x-bili-signature-version', 'x-bili-timestamp'];
const HINT_CODE = '打开直播姬（或网页直播中心）→「开播设置」/「我的直播间」，复制「身份码」重新填进设置「直播」；填好会自动连。';
const HINT_WS = '检查防火墙、代理、加速器或杀毒软件有没有拦住 WebSocket（wss）连接；程序在后台一直重试，通了会自己连上。';
const OWN_KEY = '在设置「直播」→「签名方式」里改用「自己的 key」（去 B 站直播开放平台申请 app_id 和 key）';
const emptyCounts = () => ({ danmaku: 0, superchat: 0, gift: 0, guard: 0, enter: 0, like: 0 });
const short = (id) => String(id || '').slice(0, 8);

/** codedError + 重试策略：fatal（不自动重试）/ retryKey（隔 TIMING 里那么久）/ retryMs / backoff（越来越慢）；biliCode 是 B 站的 code。 */
function liveError(code, error, hint, extra = {}) {
  return Object.assign(codedError(code, error, hint), extra);
}

/** 签名服务地址：https；本机调试（wrangler dev）允许 http://localhost / 127.0.0.1。 */
function okSignerUrl(text) {
  try {
    const url = new URL(text);
    if (url.username || url.password) return false;
    if (url.protocol === 'https:') return true;
    return url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  } catch {
    return false;
  }
}

/** B 站接口返回的 code → live.* 错误（open-spec B3）。 */
export function biliError(code, message, signer = 'local') {
  const msg = String(message ?? '').replace(/\s+/g, ' ').slice(0, 120);
  const tail = msg ? `：${msg}` : '';
  const base = { biliCode: code };
  switch (code) {
    case 7007:
      return liveError('live.bad-code', '身份码不对（B 站 7007）', HINT_CODE, { ...base, fatal: true });
    case 5004:
    case 5011:
      return liveError('live.not-listed', `这个应用还没在 B 站上架，只能在开发者自己的直播间用（${code}）`,
        signer === 'service' ? `等作者的应用审核上架；或者先${OWN_KEY}。` : '自己的应用没上架时只能连自己的直播间：身份码要填你自己直播间的。', { ...base, fatal: true });
    case 7002:
    case 7008:
      return liveError('live.busy', `这个直播间已经有一场互动在进行（${code}）`, '关掉别的用身份码连的工具（弹幕姬、互动玩法等）；程序一分钟后自动重试。', { ...base, retryKey: 'busyRetryMs' });
    case 7001:
      return liveError('live.busy', 'B 站说操作太频繁，要冷却一下（7001）', '程序 10 秒后自动重试。', { ...base, retryKey: 'cooldownRetryMs' });
    case 7010:
      return liveError('live.busy', '这个直播间同时连着的工具太多了（7010，同一个应用最多 5 个）', '关掉别的弹幕工具，或者等三分钟左右再点「测试」。', { ...base, fatal: true });
    case 4003:
      return liveError('live.clock', '电脑时间不准，B 站拒绝了请求（4003）', 'Windows 设置 → 时间和语言 → 日期和时间 → 点「立即同步」；同步好一分钟内会自动重连。', { ...base, retryKey: 'clockRetryMs' });
    case 4001:
    case 4002:
      return signer === 'service'
        ? liveError('live.auth', `签名服务的 key 有问题，B 站不认（${code}）`, `这是作者那边的问题，等作者修；或者先${OWN_KEY}。`, { ...base, fatal: true })
        : liveError('live.auth', `B 站不认这组 key（${code}）`, '检查 access_key_id 和 access_key_secret 有没有填反、多了空格；app_id 要是这组 key 对应的那个项目。', { ...base, fatal: true });
    case 4009:
      return liveError('live.rate-limit', 'B 站限制了访问频率（4009）', '程序一分钟后自动重试；一直这样就隔一会儿再打开。', { ...base, retryKey: 'rateLimitRetryMs' });
    case 4004:
      return liveError('live.http', `B 站说签名的随机数用过了（4004）${tail}`, '程序会自动重试。', { ...base, retryKey: 'cooldownRetryMs' });
    case 5005:
      return liveError('live.http', '这个直播间不能用开放平台（5005，被拉黑了）', '这个只能找 B 站客服问。', { ...base, fatal: true });
    case 4007:
    case 4008:
    case 8002:
      return liveError('live.http', `B 站说没有权限（${code}）${tail}`,
        signer === 'service' ? '这是作者那边应用的问题，等作者修；或者先改用自己的 key。' : '检查 app_id 是不是这组 key 名下的项目、项目有没有开通直播开放平台的权限。', { ...base, fatal: true });
    case 4000: case 4005: case 4006: case 4010: case 4011: case 4012: case 4013: case 7004: case 7005:
      return liveError('live.http', `B 站说请求格式不对（${code}）${tail}`, '这是程序的问题：把日志发给作者。', { ...base, fatal: true });
    default:
      return liveError('live.http', `B 站返回错误 ${code}${tail}`, '程序会自动重试；一直这样就看日志。', { ...base, backoff: true });
  }
}

/** 设置 → 签名用的东西（开始那一刻的快照）。缺东西抛 live.no-*。 */
function contextOf(cfg) {
  const code = String(cfg?.code ?? '').trim();
  const signer = cfg?.signer === 'local' ? 'local' : 'service';
  if (!code) throw liveError('live.no-code', '还没填身份码', '在设置「直播」里填身份码：直播姬（或网页直播中心）→「开播设置」里能找到。', { fatal: true });
  if (code.length > 64 || /[\s"\\]/.test(code)) throw liveError('live.bad-code', '身份码的格式不对', HINT_CODE, { fatal: true });
  if (signer === 'service') {
    const signerUrl = String(cfg?.signerUrl ?? '').trim() || DEFAULT_SIGNER_URL;
    if (!signerUrl) throw liveError('live.no-service', '作者的签名服务还没设置好', `先${OWN_KEY}。`, { fatal: true });
    if (!okSignerUrl(signerUrl)) throw liveError('live.no-service', '签名服务的地址不对（要以 https:// 开头）', '检查「签名服务地址」，或者清空它用默认的。', { fatal: true });
    return { signer, code, signerUrl, appId: '' };
  }
  // 本地签名只用用户自己的 app_id（key 是对方自己项目的）；签名服务那边的 app_id 只在服务里，程序不带
  const appId = String(cfg?.appId ?? '').trim();
  const accessKeyId = String(cfg?.accessKeyId ?? '').trim();
  const accessKeySecret = String(cfg?.accessKeySecret ?? '').trim();
  const missing = [!appId && 'app_id', !accessKeyId && 'access_key_id', !accessKeySecret && 'access_key_secret'].filter(Boolean);
  if (missing.length) {
    throw liveError('live.no-key', `自己的 key 没填全（缺 ${missing.join('、')}）`,
      `在设置「直播」里填上 ${missing.join('、')}（B 站直播开放平台 → 开发者中心 → 我的项目；app_id 是你自己项目的 ID）。`, { fatal: true });
  }
  if (!/^[1-9]\d{0,19}$/.test(appId)) throw liveError('live.no-key', 'app_id 应该是一串数字', '去开放平台「我的项目」里复制项目 ID（app_id）。', { fatal: true });
  return { signer, code, appId, accessKeyId, accessKeySecret };
}

/** 本地签名时要发的 body（app_id 是 JSON 数字；手拼，不经过 Number，长 ID 不丢精度）。 */
function bodyFor(op, c, args) {
  if (op === 'start') return `{"code":${JSON.stringify(args.code)},"app_id":${c.appId}}`;
  if (op === 'heartbeat') return JSON.stringify({ game_id: args.gameId });
  return `{"app_id":${c.appId},"game_id":${JSON.stringify(args.gameId)}}`;
}

/** 签名服务的回复 → { url, body, headers }。不对劲的一律拒绝：地址只认 B 站开放平台的这个接口，头只带 x-bili-* 和 Authorization。 */
export function checkSigned(op, args, reply) {
  const bad = (why) => liveError('live.signer-down', `签名服务的回复不对：${why}`, '签名服务可能出问题了或者地址填错了：检查「签名服务地址」，或者改用自己的 key。', { backoff: true });
  if (!isPlainObject(reply)) throw bad('不是 JSON 对象');
  const { url, body, headers } = reply;
  const expected = `${OPEN_LIVE_HOST}/v2/app/${op}`;
  let u;
  try { u = new URL(String(url)); } catch { throw bad('没有请求地址'); }
  if (u.protocol !== 'https:' || u.hostname !== 'live-open.biliapi.com' || u.port || u.username || u.password || u.search || u.hash || u.pathname !== `/v2/app/${op}`) {
    throw bad(`请求地址不是 ${expected}`);
  }
  if (typeof body !== 'string' || !body || body.length > 2000) throw bad('没有请求内容');
  let parsed;
  try { parsed = JSON.parse(body); } catch { throw bad('请求内容不是 JSON'); }
  if (!isPlainObject(parsed)) throw bad('请求内容不是 JSON 对象');
  if (op === 'start' ? parsed.code !== args.code : parsed.game_id !== args.gameId) throw bad('请求内容和要做的事对不上');
  if (!isPlainObject(headers)) throw bad('没有签名头');
  const out = {};
  for (const [key, value] of Object.entries(headers)) {
    const name = key.toLowerCase();
    // 别的头（Cookie、Host、Content-Type…）一律不带
    if (name !== 'authorization' && !/^x-bili-[a-z0-9-]{1,40}$/.test(name)) continue;
    if (typeof value !== 'string' && typeof value !== 'number') throw bad(`签名头 ${key.slice(0, 40)} 不对`);
    const text = String(value);
    if (!text || text.length > 300 || /[\r\n\0]/.test(text)) throw bad(`签名头 ${key.slice(0, 40)} 不对`);
    out[name === 'authorization' ? 'Authorization' : name] = text;
  }
  for (const name of REQUIRED_SIGNED) if (!out[name]) throw bad(`少了 ${name}`);
  if (!/^[0-9a-f]{64}$/i.test(out.Authorization || '')) throw bad('Authorization 不对');
  if (out['x-bili-content-md5'].toLowerCase() !== md5Hex(body)) throw bad('MD5 和请求内容对不上');
  return { url: expected, body, headers: out };
}

/**
 * @param {object} deps
 * @param {() => object} deps.config          设置里 live 那一段（密钥已解密）
 * @param {typeof fetch} [deps.fetchImpl]
 * @param {Function} [deps.WebSocketImpl]     主进程里是 Node 自带的 WebSocket
 * @param {string} [deps.stateFile]           记 { signer, appId, gameId, startedAt }，下次启动先结束上次的场次
 * @param {Function} [deps.log]
 * @param {() => number} [deps.now]
 * @param {{ setTimeout, clearTimeout }} [deps.timers]   测试用假时钟
 * @param {object} [deps.timing]              覆盖 TIMING 里的时间（测试用）
 */
export function createBiliOpen({
  config, fetchImpl = globalThis.fetch, WebSocketImpl = globalThis.WebSocket, stateFile, log = () => {}, now = Date.now,
  timers = { setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms), clearTimeout: (h) => globalThis.clearTimeout(h) }, timing = {},
} = {}) {
  const T = { ...TIMING, ...timing };
  const listeners = new Set();
  const seen = new Set();
  const loggedOnce = new Set();
  let counts = emptyCounts();
  let gen = 0;                // 每次开始 / 重开 / 停止都加一：旧的异步回调看到对不上就什么都不做
  let desired = false;        // 设置里打开了，要连
  let runKey = '';            // 正在用的那套设置（身份码 + 签名方式 + key）的摘要
  let ctx = null;             // 这一场的签名上下文
  let session = null;         // { gameId, authBody, links, roomId, anchorName, anchorOpenId, startedAt }
  let phase = 'off';
  let lastError = null;
  let anchor = null;
  let connectedAt = null;
  let lastMessageAt = null;
  let lastStartAt = -Infinity;
  let starting = false;
  let retryTimer = null;
  let backoffStep = 0;
  let wsCtl = null;
  let wsFailures = 0;
  let linkIndex = 0;
  let deadSessions = 0;       // 连续几场都没等到 op 8 code 0（弹幕认证通过才清零）
  let stuckError = null;      // 连续两场以上没连上弹幕：后台照样重试，状态里显示这个错误
  let waiters = [];

  const readConfig = () => { try { return config?.() || {}; } catch { return {}; } };
  const keyOf = (cfg) => crypto.createHash('sha256').update(JSON.stringify([
    String(cfg.code ?? '').trim(), cfg.signer === 'local' ? 'local' : 'service', String(cfg.signerUrl ?? '').trim(),
    String(cfg.appId ?? '').trim(), String(cfg.accessKeyId ?? '').trim(), String(cfg.accessKeySecret ?? '').trim(),
  ])).digest('hex');
  const logOnce = (key, line) => { if (loggedOnce.has(key) || loggedOnce.size > 100) return; loggedOnce.add(key); log(line); };
  const errText = (error) => String(error?.message ?? error).slice(0, 160);

  /** 一组定时器：clear() 全部取消；key 相同的顶掉旧的；回调出错只记日志。 */
  function bag() {
    const map = new Map();
    let n = 0;
    const run = (fn) => {
      try {
        const out = fn();
        if (out && typeof out.catch === 'function') out.catch((error) => log(`[bili] 出错：${errText(error)}`));
      } catch (error) {
        log(`[bili] 出错：${errText(error)}`);
      }
    };
    const cancel = (key) => {
      if (!map.has(key)) return;
      timers.clearTimeout(map.get(key));
      map.delete(key);
    };
    return {
      set(fn, ms, key) {
        n += 1;
        const k = key ?? `#${n}`;
        cancel(k);
        const handle = timers.setTimeout(() => { map.delete(k); run(fn); }, Math.max(0, ms));
        handle?.unref?.();
        map.set(k, handle);
      },
      cancel,
      clear() {
        for (const handle of map.values()) timers.clearTimeout(handle);
        map.clear();
      },
    };
  }
  const sessionTimers = bag();
  // 场次收掉时定时器被取消，等着的那段异步就停在这里（它后面本来也要看 gen 对不对）
  const sleep = (ms) => new Promise((resolve) => sessionTimers.set(resolve, ms));

  // ── stateFile ──
  function readState() {
    if (!stateFile) return null;
    const rec = readJson(stateFile, null);
    return isPlainObject(rec) && typeof rec.gameId === 'string' && rec.gameId ? rec : null;
  }
  function persist(c, info) {
    if (!stateFile || !info.gameId) return;
    try {
      writeJsonAtomic(stateFile, { signer: c.signer, appId: c.appId || '', gameId: info.gameId, startedAt: info.startedAt });
    } catch (error) {
      log(`[bili] 场次没记下来（${errText(error)}）：程序要是崩了，下次启动结束不了它，只能等它自己过期`);
    }
  }
  /** 只删记着这个 game_id 的（别把新一场的记录删了）。 */
  function clearState(gameId) {
    if (!stateFile) return;
    const rec = readState();
    if (rec && gameId && rec.gameId !== gameId) return;
    try { fs.rmSync(stateFile, { force: true }); } catch {}
  }

  // ── 网络 ──
  async function post(url, body, headers, signal, aborted, who) {
    const down = (error) => {
      const timedOut = signal.aborted;
      if (who === 'signer') {
        return liveError('live.signer-down', timedOut ? '签名服务太久没回' : `连不上签名服务：${errText(error)}`,
          '检查网络（代理 / 防火墙）；一直这样就是签名服务出问题了，可以改用自己的 key。程序会自动重试。', { backoff: true });
      }
      return liveError('live.network', timedOut ? 'B 站开放平台太久没回' : `连不上 B 站开放平台：${errText(error)}`, '检查网络（代理 / 防火墙）；程序会自动重试。', { backoff: true });
    };
    let res;
    try {
      // 不跟重定向：307 / 308 会把身份码和签名头原样 POST 到别的地址，当成连不上
      res = await Promise.race([fetchImpl(url, { method: 'POST', headers, body, signal, redirect: 'error' }), aborted]);
    } catch (error) {
      throw down(error);
    }
    let text = '';
    try { text = String(await Promise.race([res.text(), aborted])); } catch (error) { if (signal.aborted) throw down(error); }
    return { ok: Boolean(res.ok), status: Number(res.status) || 0, text };
  }

  async function askSigner(c, op, args, signal, aborted) {
    const payload = op === 'start' ? { op, code: args.code } : { op, game_id: args.gameId };
    const { ok, status, text } = await post(c.signerUrl, JSON.stringify(payload), { ...JSON_HEADERS }, signal, aborted, 'signer');
    let reply = null;
    try { reply = JSON.parse(text); } catch {}
    if (!ok) {
      const why = String(reply?.error ?? '');
      if (status === 429) {
        const after = Number(reply?.retry_after) * 1000;
        throw liveError('live.rate-limit', '签名服务说请求太频繁了', '程序过一会儿自动重试。', { retryMs: Math.min(600_000, Math.max(T.minStartGapMs, after || T.rateLimitRetryMs)) });
      }
      if (status === 403 && why === 'code_blocked') throw liveError('live.bad-code', '身份码不对（签名服务记着 B 站不认这个身份码）', HINT_CODE, { fatal: true });
      if (status === 400 && why === 'bad_code') throw liveError('live.bad-code', '身份码的格式不对（签名服务不收）', HINT_CODE, { fatal: true });
      if (status === 400) throw liveError('live.http', `签名服务不认这次请求（${why.slice(0, 40) || 'HTTP 400'}）`, '这是程序的问题：把日志发给作者。', { fatal: true });
      if (status === 503) throw liveError('live.signer-down', '签名服务暂时停用了', `等作者恢复，程序五分钟后自动重试；或者先${OWN_KEY}。`, { retryKey: 'disabledRetryMs' });
      throw liveError('live.signer-down', `签名服务出错了（HTTP ${status}）`, '程序会自动重试；一直这样可以改用自己的 key。', { backoff: true });
    }
    return checkSigned(op, args, reply);
  }

  /** 调一次开放平台接口（local 自己签；service 先找签名服务）。成功返回 data；B 站报错抛 biliError。整次调用最多 timeoutMs。 */
  async function request(c, op, args, { timeoutMs = T.requestTimeoutMs } = {}) {
    const ctl = new AbortController();
    const aborted = new Promise((_, reject) => ctl.signal.addEventListener('abort', () => reject(new Error('timeout')), { once: true }));
    aborted.catch(() => {});
    const timer = timers.setTimeout(() => ctl.abort(), timeoutMs);
    timer?.unref?.();
    try {
      let url;
      let body;
      let headers;
      if (c.signer === 'local') {
        body = bodyFor(op, c, args);
        headers = { ...signHeaders({ body, accessKeyId: c.accessKeyId, accessKeySecret: c.accessKeySecret, timestamp: Math.floor(now() / 1000) }), ...JSON_HEADERS };
        url = `${OPEN_LIVE_HOST}/v2/app/${op}`;
      } else {
        const signed = await askSigner(c, op, args, ctl.signal, aborted);
        url = signed.url;
        body = signed.body;
        headers = { ...signed.headers, ...JSON_HEADERS };
      }
      const res = await post(url, body, headers, ctl.signal, aborted, 'bili');
      if (!res.ok) throw liveError('live.http', `B 站开放平台返回 HTTP ${res.status}`, '程序会自动重试；一直这样就看日志。', { backoff: true });
      let env;
      try { env = JSON.parse(res.text); } catch { throw liveError('live.http', 'B 站开放平台的回复看不懂（不是 JSON）', '程序会自动重试；一直这样就看日志。', { backoff: true }); }
      const code = Number(env?.code);
      const requestId = String(env?.request_id ?? '').slice(0, 80);
      if (code !== 0) {
        log(`[bili] ${op} 返回 ${Number.isFinite(code) ? code : '?'}（request_id ${requestId || '无'}）`);
        throw biliError(Number.isFinite(code) ? code : -1, env?.message, c.signer);
      }
      if (op !== 'heartbeat') log(`[bili] ${op} 成功（request_id ${requestId || '无'}）`);
      return isPlainObject(env.data) ? env.data : {};
    } finally {
      timers.clearTimeout(timer);
    }
  }

  async function startGame(c) {
    const data = await request(c, 'start', { code: c.code });
    const wsInfo = isPlainObject(data.websocket_info) ? data.websocket_info : {};
    const a = isPlainObject(data.anchor_info) ? data.anchor_info : {};
    const info = {
      gameId: str(isPlainObject(data.game_info) ? data.game_info.game_id : '', 100),
      authBody: typeof wsInfo.auth_body === 'string' ? wsInfo.auth_body : '',
      links: (Array.isArray(wsInfo.wss_link) ? wsInfo.wss_link : []).map(String).filter((link) => /^wss:\/\/\S+$/i.test(link)).slice(0, 10),
      roomId: num(a.room_id),
      anchorName: str(a.uname, 64),
      anchorOpenId: str(a.open_id, 80),
      startedAt: now(),
    };
    if (!info.authBody || !info.links.length || !(info.roomId > 0)) {
      // 场次已经开了的话结束掉，别占着
      if (info.gameId) endGame(c, info.gameId).catch(() => {});
      throw liveError('live.http', 'B 站返回的场次信息不完整', '程序会自动重试；一直这样就看日志。', { backoff: true });
    }
    return info;
  }

  /** 结束一场。成功（含 7000 / 7003：本来就没在进行）返回 true；失败返回 false，不抛。 */
  async function endGame(c, gameId, timeoutMs = T.endTimeoutMs) {
    if (!gameId || !c) return true;
    try {
      await request(c, 'end', { gameId }, { timeoutMs });
      log(`[bili] 结束了场次 ${short(gameId)}`);
      return true;
    } catch (error) {
      if (error?.biliCode === 7000 || error?.biliCode === 7003) return true;
      log(`[bili] 结束场次 ${short(gameId)} 没成功（${error?.code ?? '?'}）：${errText(error)}`);
      return false;
    }
  }

  /** 上次留下的场次：用当时的签名方式结束（换了方式结束不了的就不管，等它自己过期）。 */
  async function endPersisted(c, skip = '') {
    const rec = readState();
    if (!rec || rec.gameId === skip) return;
    let via = null;
    if (rec.signer === 'local') via = c.signer === 'local' && c.appId === String(rec.appId ?? '') ? c : null;
    else if (c.signer === 'service') via = c;
    else {
      const url = String(readConfig().signerUrl ?? '').trim() || DEFAULT_SIGNER_URL;
      via = okSignerUrl(url) ? { signer: 'service', signerUrl: url, code: '', appId: '' } : null;
    }
    if (!via) {
      log(`[bili] 上次的场次 ${short(rec.gameId)} 用的是别的签名方式，结束不了，等它自己过期`);
      clearState(rec.gameId);
      return;
    }
    log(`[bili] 先结束上次没结束的场次 ${short(rec.gameId)}`);
    if (await endGame(via, rec.gameId)) clearState(rec.gameId);
  }

  // ── 状态 ──
  function setError(error) {
    const code = typeof error?.code === 'string' && error.code.startsWith('live.') ? error.code : 'live.http';
    lastError = { code, error: String(error?.message ?? error).slice(0, 240), hint: typeof error?.hint === 'string' && error.hint ? error.hint : '看日志里的详细信息。', at: now() };
    phase = 'error';
  }
  function settle(error) {
    const list = waiters;
    waiters = [];
    for (const w of list) {
      if (error) w.reject(error);
      else w.resolve({ ok: true, anchor: { name: anchor?.name ?? '', roomId: anchor?.roomId ?? 0 } });
    }
  }
  function clearRetry() {
    if (retryTimer) timers.clearTimeout(retryTimer);
    retryTimer = null;
  }
  function retryDelayOf(error) {
    if (error?.fatal) return null;
    if (error?.retryKey) return T[error.retryKey];
    if (Number(error?.retryMs) > 0) return Number(error.retryMs);
    const delay = Math.min(T.backoffMaxMs, T.backoffBaseMs * 2 ** backoffStep);
    backoffStep += 1;
    return delay;
  }

  function teardownSession() {
    sessionTimers.clear();
    const ctl = wsCtl;
    wsCtl = null;
    ctl?.finish();
    session = null;
    connectedAt = null;
  }

  /**
   * 这一场没等到弹幕认证就收了：记一笔，返回下一场开之前至少等多久（10、20、40… 秒）。
   * rejected：B 站明确回了认证失败（op 8 的 code 不是 0）——连接是通的，不该提示防火墙 / 代理（复核发现）。
   */
  function noteDead(rejected = null) {
    deadSessions += 1;
    if (deadSessions >= 2) {
      stuckError = rejected !== null
        ? { code: 'live.auth', error: `弹幕认证一直没通过（code ${rejected}）`, hint: '身份码或 key 可能失效了：在「直播」页点「测试连接」看看；还不行就重新复制一次身份码。', at: now() }
        : { code: 'live.network', error: '连上了 B 站，但收不到弹幕（长连接连不上）', hint: HINT_WS, at: now() };
    }
    return Math.min(T.backoffMaxMs, T.backoffBaseMs * 2 ** (deadSessions - 1));
  }

  /** 收掉现在这一场（end = 先在 B 站结束它），然后按现在的设置重新开。reset = 换了设置，没连上的场次从头数。 */
  function relaunch(reason, { end = false, reset = false } = {}) {
    const old = session;
    const oldCtx = ctx;
    gen += 1;
    const g = gen;
    clearRetry();
    teardownSession();
    phase = 'connecting';
    starting = true;
    if (reason) log(`[bili] ${reason}`);
    let holdMs = 0;
    if (reset) { deadSessions = 0; stuckError = null; }
    else if (old && !old.authed) holdMs = noteDead(old.authRejected ?? null);
    (async () => {
      let tried = '';
      if (old?.gameId) {
        if (!end) clearState(old.gameId);
        else if (await endGame(oldCtx, old.gameId)) clearState(old.gameId);
        else tried = old.gameId;   // 刚试过没结束掉：开新的时别再等一遍，让它自己过期
      }
      if (g === gen) await runSession(g, tried, holdMs);
    })().catch((error) => log(`[bili] 出错：${errText(error)}`));
  }
  function restart(reason, opts, g) {
    if (g !== gen || !desired) return;
    relaunch(reason, opts);
  }

  function failStart(g, error) {
    starting = false;
    setError(error);
    settle(error);
    log(`[bili] 没连上（${lastError.code}）：${lastError.error}`);
    if (!desired || g !== gen) return;
    const delay = retryDelayOf(error);
    if (delay == null) { log('[bili] 这个问题要改设置或者点「测试」才会再试'); return; }
    log(`[bili] ${Math.round(delay / 1000)} 秒后重试`);
    retryTimer = timers.setTimeout(() => { retryTimer = null; if (desired && g === gen) relaunch(''); }, delay);
    retryTimer?.unref?.();
  }

  async function runSession(g, triedEnd = '', holdMs = 0) {
    let c;
    try { c = contextOf(readConfig()); } catch (error) { failStart(g, error); return; }
    ctx = c;
    await endPersisted(c, triedEnd);
    if (g !== gen) return;
    const wait = Math.max(lastStartAt + T.minStartGapMs - now(), holdMs);
    if (holdMs > 0) log(`[bili] 连续 ${deadSessions} 场都没连上弹幕，${Math.round(wait / 1000)} 秒后再开一场`);
    if (wait > 0) {
      await sleep(wait);
      if (g !== gen) return;
    }
    lastStartAt = now();
    let info;
    try {
      info = await startGame(c);
    } catch (error) {
      if (g === gen) failStart(g, error);
      return;
    }
    persist(c, info);
    if (g !== gen) {
      // 开的过程中被停了 / 换了设置：这一场马上结束
      if (await endGame(c, info.gameId)) clearState(info.gameId);
      return;
    }
    session = info;
    starting = false;
    backoffStep = 0;
    lastError = null;
    seen.clear();
    wsFailures = 0;
    linkIndex = 0;
    anchor = { name: info.anchorName, roomId: info.roomId };
    log(`[bili] 开始了场次 ${short(info.gameId) || '（没有 game_id）'}：直播间 ${info.roomId}（${info.anchorName || '主播'}），${c.signer === 'local' ? '本地签名' : '签名服务'}，${info.links.length} 个弹幕地址`);
    settle(null);
    startHeartbeat(g);
    sessionTimers.set(() => restart('已经连了一天，主动重开一场', { end: true }, g), T.restartEveryMs, 'daily');
    connectWs(g);
  }

  // ── 场次心跳 ──
  function startHeartbeat(g) {
    const s = session;
    const c = ctx;
    if (!s?.gameId) return;
    let retried = false;
    // 看门狗：离上次心跳成功（或开场）满 60 秒就重开，不用等下一次心跳
    const armWatchdog = () => sessionTimers.set(
      () => restart(`场次心跳 ${Math.round(T.gameWatchdogMs / 1000)} 秒都没成功，重新开一场`, { end: true }, g), T.gameWatchdogMs, 'watchdog');
    armWatchdog();
    const tick = async () => {
      if (g !== gen) return;
      let next = T.gameHeartbeatMs;
      try {
        await request(c, 'heartbeat', { gameId: s.gameId });
        if (g !== gen) return;
        armWatchdog();
        retried = false;
      } catch (error) {
        if (g !== gen) return;
        if (error?.biliCode === 7003) { restart('场次过期了（7003），重新开一场', { end: false }, g); return; }
        log(`[bili] 场次心跳失败（${error?.code ?? '?'}）：${errText(error)}`);
        if (!retried && (error?.code === 'live.network' || error?.code === 'live.signer-down')) { retried = true; next = T.gameHeartbeatRetryMs; }
      }
      if (g === gen) sessionTimers.set(tick, next, 'heartbeat');
    };
    sessionTimers.set(tick, T.gameHeartbeatMs, 'heartbeat');
  }

  // ── WebSocket ──
  function connectWs(g) {
    if (g !== gen || !session) return;
    const s = session;
    if (typeof WebSocketImpl !== 'function') {
      setError(liveError('live.network', '这个运行环境没有 WebSocket，收不了弹幕', '更新到最新版的 TomoPet。'));
      return;
    }
    const url = s.links[linkIndex % s.links.length];
    const local = bag();
    const meta = { done: false, liveAt: 0 };
    let sock = null;
    const ctl = {
      finish() {
        if (meta.done) return false;
        meta.done = true;
        local.clear();
        try { sock?.close?.(); } catch {}
        return true;
      },
    };
    const gone = (reason) => {
      if (!ctl.finish() || wsCtl !== ctl || g !== gen) return;
      wsCtl = null;
      socketLost(g, meta, reason);
    };
    const send = (op, body) => {
      if (meta.done || !sock) return;
      if (sock.readyState !== undefined && sock.readyState !== 1) return;
      try { sock.send(encodePacket(op, body)); } catch (error) { gone(`发送失败：${errText(error)}`); }
    };
    const armIdle = () => local.set(() => gone(`${Math.round(T.idleMs / 1000)} 秒没收到数据`), T.idleMs, 'idle');

    const onAuthReply = (body) => {
      let code = NaN;
      try { code = Number(JSON.parse(body.toString('utf8'))?.code); } catch {}
      if (code === 0) {
        local.cancel('auth');
        s.authed = true;
        deadSessions = 0;
        stuckError = null;
        meta.liveAt = now();
        phase = 'live';
        connectedAt = now();
        lastError = null;
        log(`[bili] 弹幕连上了（直播间 ${s.roomId}）`);
        const beat = () => { if (meta.done) return; send(OP.HEARTBEAT, '{}'); local.set(beat, T.wsHeartbeatMs, 'beat'); };
        beat();
        return;
      }
      s.authRejected = Number.isFinite(code) ? code : '?';
      ctl.finish();
      if (wsCtl !== ctl) return;
      wsCtl = null;
      restart(`弹幕认证没通过（code ${Number.isFinite(code) ? code : '?'}），重新开一场`, { end: true }, g);
    };

    const handleFrame = (buf) => {
      if (meta.done || !buf || wsCtl !== ctl) return;
      armIdle();
      let packets;
      try { packets = decodePackets(buf); } catch (error) { logOnce('decode', `[bili] 有弹幕数据解不开：${errText(error)}`); return; }
      for (const p of packets) {
        if (meta.done) return;
        if (p.op === OP.AUTH_REPLY) onAuthReply(p.body);
        else if (p.op === OP.MESSAGE) {
          let message;
          try { message = JSON.parse(p.body.toString('utf8')); } catch { logOnce('json', '[bili] 有一条弹幕消息不是 JSON，跳过'); continue; }
          handleCommand(message, g);
        } else if (p.op !== OP.HEARTBEAT_REPLY) logOnce(`op${p.op}`, `[bili] 收到不认识的包（op ${p.op}），跳过`);
      }
    };

    // Blob 要异步读：之后来的帧排在它后面，保证顺序
    let queued = 0;
    let chain = Promise.resolve();
    const isBlob = (data) => Boolean(data) && typeof data === 'object' && typeof data.arrayBuffer === 'function' && !ArrayBuffer.isView(data);
    const toBuffer = (data) => {
      if (data instanceof ArrayBuffer || Object.prototype.toString.call(data) === '[object ArrayBuffer]') return Buffer.from(data);
      if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
      return null;
    };
    const feed = (data) => {
      if (meta.done) return;
      if (typeof data === 'string') { logOnce('text', '[bili] 收到文本帧（开放平台应该只发二进制），跳过'); armIdle(); return; }
      if (!queued && !isBlob(data)) { handleFrame(toBuffer(data)); return; }
      queued += 1;
      chain = chain.then(async () => {
        try {
          handleFrame(isBlob(data) ? Buffer.from(await data.arrayBuffer()) : toBuffer(data));
        } catch (error) {
          logOnce('blob', `[bili] 读弹幕数据出错：${errText(error)}`);
        } finally {
          queued -= 1;
        }
      });
    };

    wsCtl = ctl;
    phase = 'connecting';
    try {
      sock = new WebSocketImpl(url);
    } catch (error) {
      gone(`建不了连接：${errText(error)}`);
      return;
    }
    try { sock.binaryType = 'arraybuffer'; } catch {}
    const on = (type, fn) => {
      if (typeof sock.addEventListener === 'function') sock.addEventListener(type, fn);
      else sock[`on${type}`] = fn;
    };
    on('open', () => {
      if (meta.done) return;
      local.cancel('connect');
      send(OP.AUTH, s.authBody);
      local.set(() => gone(`认证 ${Math.round(T.authTimeoutMs / 1000)} 秒没回`), T.authTimeoutMs, 'auth');
      armIdle();
    });
    on('message', (event) => feed(event?.data));
    on('close', (event) => gone(`连接关了${event?.code ? `（${event.code}）` : ''}`));
    on('error', (event) => {
      const why = event?.message || event?.error?.message;
      gone(`连接出错${why ? `：${String(why).slice(0, 80)}` : ''}`);
    });
    local.set(() => gone(`${Math.round(T.connectTimeoutMs / 1000)} 秒没连上`), T.connectTimeoutMs, 'connect');
  }

  function socketLost(g, meta, reason) {
    connectedAt = null;
    if (meta.liveAt && now() - meta.liveAt >= T.stableMs) wsFailures = 0;
    wsFailures += 1;
    linkIndex += 1;
    const limit = Math.max(3, session?.links.length ?? 0);
    log(`[bili] 弹幕连接断了：${reason}（连续第 ${wsFailures} 次）`);
    if (wsFailures >= limit) { restart(`弹幕连续 ${wsFailures} 次没连上，重新开一场`, { end: true }, g); return; }
    phase = 'connecting';
    const delay = Math.min(T.reconnectMaxMs, T.reconnectBaseMs * 2 ** (wsFailures - 1));
    sessionTimers.set(() => connectWs(g), delay, 'reconnect');
  }

  function handleCommand(message, g) {
    const cmd = str(message?.cmd, 100).split(':')[0];
    if (cmd === CMD.INTERACTION_END) {
      const id = String(message?.data?.game_id ?? '');
      if (session?.gameId && id === session.gameId) restart('B 站结束了这一场（INTERACTION_END），重新开一场', { end: false }, g);
      return;
    }
    const event = normalizeCommand(message, now());
    if (!event) { logOnce(`cmd:${cmd}`, `[bili] 没处理的消息类型：${cmd.slice(0, 60) || '（空）'}`); return; }
    if (event.id) {
      if (seen.has(event.id)) return;
      seen.add(event.id);
      if (seen.size > DEDUPE_KEEP) seen.delete(seen.values().next().value);
    }
    lastMessageAt = now();
    if (event.type in counts) counts[event.type] += 1;
    for (const fn of [...listeners]) {
      try {
        const out = fn(event);
        if (out && typeof out.catch === 'function') out.catch((error) => log(`[bili] 处理消息出错：${errText(error)}`));
      } catch (error) {
        log(`[bili] 处理消息出错：${errText(error)}`);
      }
    }
  }

  // ── 对外 ──
  function status() {
    const cfg = readConfig();
    const stuck = Boolean(stuckError) && phase === 'connecting';
    return {
      enabled: Boolean(cfg.enabled),
      state: stuck ? 'error' : phase,
      signer: cfg.signer === 'local' ? 'local' : 'service',
      roomId: anchor?.roomId ?? null,
      anchorName: anchor?.name ?? '',
      connectedAt,
      lastMessageAt,
      counts: { ...counts },
      error: lastError ? { ...lastError } : stuck ? { ...stuckError } : null,
    };
  }

  /** 按设置来：打开了就连（没填全显示缺什么）；关了就停；身份码 / 签名方式 / key 改了就结束旧的重新开。 */
  function sync() {
    const cfg = readConfig();
    if (!cfg.enabled) {
      if (desired || session || phase !== 'off') stop().catch(() => {});
      return status();
    }
    const key = keyOf(cfg);
    if (desired && key === runKey) return status();
    const fresh = !desired;
    const changed = key !== runKey;
    if (changed) { counts = emptyCounts(); anchor = null; lastMessageAt = null; backoffStep = 0; }
    desired = true;
    runKey = key;
    relaunch(fresh ? '开始连 B 站直播弹幕' : '直播设置改了，重新连', { end: true, reset: changed });
    return status();
  }

  /** 关连接、在 B 站结束场次（最多等 3 秒），结束成功才清掉记录（没成功留着，下次启动先结束它）。不会失败。 */
  async function stop() {
    const was = desired || Boolean(session) || phase !== 'off';
    const old = session;
    const oldCtx = ctx;
    desired = false;
    runKey = '';
    gen += 1;
    starting = false;
    clearRetry();
    teardownSession();
    phase = 'off';
    lastError = null;
    deadSessions = 0;
    stuckError = null;
    settle(liveError('live.http', '直播弹幕已经关掉了', '要用就在设置「直播」里打开。'));
    if (old?.gameId) {
      try { if (await endGame(oldCtx, old.gameId, T.endTimeoutMs)) clearState(old.gameId); } catch {}
    }
    if (was) log('[bili] 停了');
  }

  /** 设置页「测试」：验证身份码和 key，返回主播信息。打开着就用正在跑的那一场（或等它连上）；没打开就单独开一场，拿到信息马上结束。 */
  async function test() {
    const cfg = readConfig();
    const c = contextOf(cfg);
    if (cfg.enabled) {
      if (desired && keyOf(cfg) === runKey && session) return { ok: true, anchor: { name: session.anchorName, roomId: session.roomId } };
      const result = new Promise((resolve, reject) => {
        let timer = null;
        const w = {
          resolve: (value) => { timers.clearTimeout(timer); resolve(value); },
          reject: (error) => { timers.clearTimeout(timer); reject(error); },
        };
        timer = timers.setTimeout(() => {
          waiters = waiters.filter((x) => x !== w);
          reject(liveError('live.network', `等了 ${Math.round(T.testTimeoutMs / 1000)} 秒还没连上`, '看「直播」页上的状态和日志；网络慢的话过一会儿再点「测试」。'));
        }, T.testTimeoutMs);
        timer?.unref?.();
        waiters.push(w);
      });
      sync();
      if (!starting) relaunch('测试连接');
      return result;
    }
    await endPersisted(c);
    const gap = lastStartAt + T.minStartGapMs - now();
    if (gap > 0) await new Promise((resolve) => { const h = timers.setTimeout(resolve, gap); h?.unref?.(); });
    lastStartAt = now();
    const info = await startGame(c);
    persist(c, info);
    if (await endGame(c, info.gameId)) clearState(info.gameId);
    anchor = { name: info.anchorName, roomId: info.roomId };
    log(`[bili] 测试通过：直播间 ${info.roomId}（${info.anchorName || '主播'}）`);
    return { ok: true, anchor: { name: info.anchorName, roomId: info.roomId } };
  }

  function onMessage(fn) {
    if (typeof fn !== 'function') return () => {};
    listeners.add(fn);
    return () => { listeners.delete(fn); };
  }

  return { sync, stop, test, onMessage, status };
}

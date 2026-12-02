/**
 * B 站直播开放平台（身份码玩法）的请求签名。本地签名（用户自己的 key）和作者的签名服务算法完全一样。
 *
 * 规则（照官方「统一鉴权」文档 + blivedm 的实现，2026-12-02 用官方测试向量核对过，见 test/bili-sign.test.mjs）：
 *   · 六个小写的 x-bili-* 头：accesskeyid、content-md5（要发出去的那串 body 的 MD5）、signature-method=HMAC-SHA256、
 *     signature-nonce（每次都换）、signature-version=1.0、timestamp（Unix 秒，官方 JS 示例写成毫秒是错的）；
 *   · 按名字字母顺序拼成「名:值」，用 \n 连起来（首尾都不加换行），用 access_key_secret 做 HMAC-SHA256，小写十六进制就是 Authorization。
 *   · body 必须是最后真正 POST 出去的那串字符，签完不能再重新序列化（不然 MD5 对不上，B 站回 4012）。
 */
import crypto from 'node:crypto';

export const OPEN_LIVE_HOST = 'https://live-open.biliapi.com';

/** UTF-8 字符串的 MD5，小写十六进制。 */
export function md5Hex(text) {
  return crypto.createHash('md5').update(String(text ?? ''), 'utf8').digest('hex');
}

/** 要签的那串字：x-bili-* 头按名字排序，「名:值」用 \n 连起来。 */
export function stringToSign(headers) {
  return Object.keys(headers).filter((name) => name.startsWith('x-bili-')).sort().map((name) => `${name}:${headers[name]}`).join('\n');
}

/**
 * 给一次请求签名。
 * @param {object} opts
 * @param {string} opts.body              要 POST 的那串 JSON（原样发送，别再序列化）
 * @param {string} opts.accessKeyId
 * @param {string} opts.accessKeySecret
 * @param {number} [opts.timestamp]       Unix 秒（默认现在）
 * @param {string} [opts.nonce]           默认 crypto.randomUUID()；同一个 nonce 不能用两次（B 站回 4004）
 * @param {string} [opts.contentMd5]      直接给 MD5（只给测试用：官方测试向量只给了 MD5 没给 body）
 * @returns {Record<string, string>}      六个 x-bili-* 头 + Authorization
 */
export function signHeaders({ body, accessKeyId, accessKeySecret, timestamp, nonce, contentMd5 } = {}) {
  if (!accessKeyId || !accessKeySecret) throw new Error('签名要 access_key_id 和 access_key_secret');
  if (contentMd5 === undefined && typeof body !== 'string') throw new TypeError('body 要是最后真正发出去的那串字符');
  let ts = timestamp ?? Math.floor(Date.now() / 1000);
  // 传成毫秒的（13 位）按秒算：B 站只认秒，差十分钟以上就回 4003。
  if (Number(ts) > 1e11) ts = Math.floor(Number(ts) / 1000);
  const headers = {
    'x-bili-accesskeyid': String(accessKeyId),
    'x-bili-content-md5': contentMd5 === undefined ? md5Hex(body) : String(contentMd5),
    'x-bili-signature-method': 'HMAC-SHA256',
    'x-bili-signature-nonce': String(nonce ?? crypto.randomUUID()),
    'x-bili-signature-version': '1.0',
    'x-bili-timestamp': String(ts),
  };
  headers.Authorization = crypto.createHmac('sha256', String(accessKeySecret)).update(stringToSign(headers), 'utf8').digest('hex');
  return headers;
}

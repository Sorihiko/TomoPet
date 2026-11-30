/**
 * 模型调用（core/llm.js）：两家接口的请求形状、返回解析、每种失败码。不发真的请求（假 fetch / 假 Anthropic 客户端）。
 */
import assert from 'node:assert/strict';
import Anthropic from '@anthropic-ai/sdk';
import { PROVIDER_PRESETS, createLlm } from '../core/llm.js';

const expectCode = async (promise, code) => assert.rejects(promise, (error) => { assert.equal(error.code, code, `${error.code}：${error.message}`); assert.ok(error.message && error.hint, `${code} 要带 error 和 hint`); return true; });
const response = (status, body) => ({ ok: status >= 200 && status < 300, status, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) });

// ── 还没配好 ─────────────────────────────────────────────────────────────────
{
  const cfg = { provider: 'openai', baseUrl: 'https://api.example/v1', model: 'm', apiKey: '' };
  const llm = createLlm({ config: () => cfg, fetchImpl: async () => { throw new Error('不该发请求'); } });
  assert.deepEqual([llm.ready().ok, llm.ready().code], [false, 'llm.no-key']);
  await expectCode(llm.complete({ system: 's', user: 'u' }), 'llm.no-key');
  cfg.apiKey = 'sk-x'; cfg.model = '';
  assert.equal(llm.ready().code, 'llm.no-model');
  cfg.model = 'm'; cfg.baseUrl = '';
  assert.equal(llm.ready().code, 'llm.no-url');
  cfg.provider = 'anthropic';
  assert.equal(llm.ready().ok, true, 'Anthropic 不用填地址');
  assert.deepEqual(PROVIDER_PRESETS.anthropic, { baseUrl: '', model: 'claude-opus-5-5' });
}

// ── OpenAI 兼容 ──────────────────────────────────────────────────────────────
{
  const cfg = { provider: 'openai', baseUrl: 'https://api.example/v1/', model: 'deepseek-chat', apiKey: 'sk-OPENAI' };
  const sent = [];
  let reply = () => response(200, { model: 'deepseek-chat-0001', choices: [{ message: { content: '  这把稳啊 \n' } }], usage: { prompt_tokens: 321, completion_tokens: 9 } });
  const llm = createLlm({ config: () => cfg, fetchImpl: async (url, init) => { sent.push({ url, init }); return reply(); } });
  const out = await llm.complete({ system: 'SYSTEM', user: 'USER', maxTokens: 200 });
  assert.deepEqual(out, { text: '这把稳啊', usage: { input: 321, output: 9 }, model: 'deepseek-chat-0001' });
  assert.equal(sent[0].url, 'https://api.example/v1/chat/completions', '地址末尾多的斜杠不碍事');
  assert.equal(sent[0].init.headers.Authorization, 'Bearer sk-OPENAI');
  assert.deepEqual(JSON.parse(sent[0].init.body), { model: 'deepseek-chat', max_tokens: 200, temperature: 1, messages: [{ role: 'system', content: 'SYSTEM' }, { role: 'user', content: 'USER' }] });
  assert.ok(sent[0].init.signal, '带超时');
  // 失败的各种样子。
  reply = () => response(401, { error: { message: 'Invalid API key' } });
  await expectCode(llm.complete({ system: 's', user: 'u' }), 'llm.auth');
  reply = () => response(429, { error: { message: 'quota' } });
  await expectCode(llm.complete({ system: 's', user: 'u' }), 'llm.rate-limit');
  reply = () => response(404, 'not found');
  await assert.rejects(llm.complete({ system: 's', user: 'u' }), (e) => e.code === 'llm.http' && e.hint.includes('接口地址'));
  reply = () => response(500, { error: { message: 'upstream exploded' } });
  await assert.rejects(llm.complete({ system: 's', user: 'u' }), (e) => e.code === 'llm.http' && e.message.includes('upstream exploded'));
  reply = () => response(200, '<html>网页</html>');
  await expectCode(llm.complete({ system: 's', user: 'u' }), 'llm.bad-response');
  reply = () => response(200, { choices: [{ message: { content: '   ' } }] });
  await expectCode(llm.complete({ system: 's', user: 'u' }), 'llm.empty');
  // 会思考的模型想到一半到了字数上限（2026-11-22 朋友用智谱 GLM 一直回空）：说清楚原因、提示换不带思考的
  reply = () => response(200, { model: 'glm-4.6', choices: [{ finish_reason: 'length', message: { content: '', reasoning_content: '嗯，用户刚断连了，我想想怎么安慰……' } }] });
  await assert.rejects(llm.complete({ system: 's', user: 'u' }), (e) => e.code === 'llm.empty' && e.message.includes('还在思考') && e.hint.includes('glm-4-flash'));
  reply = () => response(200, { choices: [{ finish_reason: 'length', message: { content: '' } }] });
  await assert.rejects(llm.complete({ system: 's', user: 'u' }), (e) => e.code === 'llm.empty' && e.message.includes('截成了空的'));
  reply = () => { throw Object.assign(new Error('fetch failed'), { name: 'TypeError' }); };
  await expectCode(llm.complete({ system: 's', user: 'u' }), 'llm.network');
  reply = () => { throw Object.assign(new Error('timed out'), { name: 'TimeoutError' }); };
  await expectCode(llm.complete({ system: 's', user: 'u' }), 'llm.timeout');
  // 头先到、读内容时超时（2026-11-30）：照超时报，不是「回的不是 JSON」。
  reply = () => ({ ok: true, status: 200, text: async () => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); } });
  await expectCode(llm.complete({ system: 's', user: 'u' }), 'llm.timeout');
  // 错误信息里不带 Key。
  reply = () => response(401, { error: { message: 'bad key' } });
  await assert.rejects(llm.complete({ system: 's', user: 'u' }), (e) => !`${e.message}${e.hint}`.includes('sk-OPENAI'));
}

// ── Anthropic（官方 SDK）────────────────────────────────────────────────────
{
  const cfg = { provider: 'anthropic', baseUrl: '', model: 'claude-opus-5-5', apiKey: 'sk-ant-KEY' };
  const made = [];
  const calls = { beta: [], plain: [] };
  let reply = async () => ({ model: 'claude-opus-5-5', stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: '断了，可惜' }], usage: { input_tokens: 400, output_tokens: 30 } });
  const fake = (options) => {
    made.push(options);
    return { beta: { messages: { create: async (params) => { calls.beta.push(params); return reply(params); } } }, messages: { create: async (params) => { calls.plain.push(params); return reply(params); } } };
  };
  const llm = createLlm({ config: () => cfg, anthropicClient: fake });
  const out = await llm.complete({ system: 'SYSTEM', user: 'USER', maxTokens: 200 });
  assert.deepEqual(out, { text: '断了，可惜', usage: { input: 400, output: 30 }, model: 'claude-opus-5-5' }, '只取 text 块，思考块不算');
  assert.deepEqual([made[0].apiKey, made[0].baseURL, typeof made[0].timeout], ['sk-ant-KEY', 'https://api.anthropic.com', 'number'], '没填地址就明说官方地址');
  const params = calls.beta[0];
  assert.deepEqual([params.model, params.system, params.messages], ['claude-opus-5-5', 'SYSTEM', [{ role: 'user', content: 'USER' }]]);
  assert.deepEqual(params.output_config, { effort: 'low' }, '只写一句话：少想、快回');
  assert.ok(params.max_tokens >= 2000, '思考也算在 max_tokens 里，得留地方');
  assert.ok(!('temperature' in params) && !('thinking' in params), '新模型不收 temperature；思考不用显式配');
  assert.deepEqual([params.betas, params.fallbacks], [['server-side-fallback-2026-07-01'], 'default'], '被误拦时由兜底模型接着写');
  // 走代理 / 老模型：不带兜底参数，用普通接口。
  cfg.baseUrl = 'https://proxy.example';
  await llm.complete({ system: 's', user: 'u' });
  assert.deepEqual([made.at(-1).baseURL, calls.plain.length, 'fallbacks' in calls.plain[0]], ['https://proxy.example', 1, false]);
  cfg.baseUrl = ''; cfg.model = 'claude-haiku-5-5';
  await llm.complete({ system: 's', user: 'u' });
  assert.equal(calls.plain.length, 2);
  cfg.model = 'claude-opus-5-5';
  // 拒答、空、各种错。
  reply = async () => ({ stop_reason: 'refusal', stop_details: { category: 'cyber' }, content: [] });
  await assert.rejects(llm.complete({ system: 's', user: 'u' }), (e) => e.code === 'llm.refused' && e.message.includes('cyber') && Boolean(e.hint));
  reply = async () => ({ stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: '' }] });
  await expectCode(llm.complete({ system: 's', user: 'u' }), 'llm.empty');
  reply = async () => { throw Object.assign(new Error('401 invalid x-api-key'), { status: 401 }); };
  await expectCode(llm.complete({ system: 's', user: 'u' }), 'llm.auth');
  reply = async () => { throw Object.assign(new Error('429'), { status: 429 }); };
  await expectCode(llm.complete({ system: 's', user: 'u' }), 'llm.rate-limit');
  reply = async () => { throw Object.assign(new Error('overloaded'), { status: 529 }); };
  await expectCode(llm.complete({ system: 's', user: 'u' }), 'llm.http');
  reply = async () => { throw new Anthropic.APIConnectionTimeoutError(); };
  await expectCode(llm.complete({ system: 's', user: 'u' }), 'llm.timeout');
  reply = async () => { throw new Anthropic.APIConnectionError({ message: 'ECONNREFUSED' }); };
  await expectCode(llm.complete({ system: 's', user: 'u' }), 'llm.network');
}

// ── 不收 effort 的老模型（2026-11-30）：400 之后去掉 effort 再发一次，之后这个模型不再带 ──
{
  const cfg = { provider: 'anthropic', baseUrl: '', model: 'claude-haiku-4-5', apiKey: 'sk-ant-KEY' };
  const sent = [];
  const create = async (params) => {
    sent.push(params);
    if (params.output_config) throw Object.assign(new Error('400 invalid_request_error'), { status: 400, error: { error: { message: 'This model does not support the effort parameter.' } } });
    return { model: params.model, stop_reason: 'end_turn', content: [{ type: 'text', text: '稳' }], usage: { input_tokens: 1, output_tokens: 1 } };
  };
  const llm = createLlm({ config: () => cfg, anthropicClient: () => ({ beta: { messages: { create } }, messages: { create } }) });
  assert.equal((await llm.complete({ system: 's', user: 'u' })).text, '稳');
  assert.deepEqual(sent.map((p) => 'output_config' in p), [true, false], '先带 effort，被拒后去掉再发一次');
  assert.equal((await llm.complete({ system: 's', user: 'u' })).text, '稳');
  assert.deepEqual(sent.map((p) => 'output_config' in p), [true, false, false], '记住了：下一句直接不带');
  // 别的模型照样带 effort；和 effort 无关的 400 不重发。
  cfg.model = 'claude-opus-4-1';
  const before = sent.length;
  await llm.complete({ system: 's', user: 'u' });
  assert.equal(sent[before].output_config?.effort, 'low');
  const plain = [];
  const bad = createLlm({ config: () => cfg, anthropicClient: () => ({ messages: { create: async (p) => { plain.push(p); throw Object.assign(new Error('400'), { status: 400, error: { error: { message: 'max_tokens: too large' } } }); } } }) });
  await expectCode(bad.complete({ system: 's', user: 'u' }), 'llm.http');
  assert.equal(plain.length, 1);
}

// ── 环境变量里的 ANTHROPIC_BASE_URL / ANTHROPIC_CUSTOM_HEADERS 不管用（2026-11-30）──
// 用真的 SDK、假的 fetch：Claude Code 转发常把 ANTHROPIC_BASE_URL 设成系统变量，官方 Key 不能被发过去。
{
  const saved = { url: process.env.ANTHROPIC_BASE_URL, headers: process.env.ANTHROPIC_CUSTOM_HEADERS };
  process.env.ANTHROPIC_BASE_URL = 'https://relay.example.invalid';
  process.env.ANTHROPIC_CUSTOM_HEADERS = 'X-Relay-Token: secret\nX-Other: 1';
  try {
    const seen = [];
    const fetch = async (url, init) => {
      seen.push({ url: String(url), headers: new Headers(init?.headers) });
      return new Response(JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: '好' }], usage: { input_tokens: 1, output_tokens: 1 } }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const cfg = { provider: 'anthropic', baseUrl: '', model: 'claude-opus-5-5', apiKey: 'sk-ant-KEY' };
    const llm = createLlm({ config: () => cfg, anthropicClient: (options) => new Anthropic({ ...options, fetch }) });
    assert.equal((await llm.complete({ system: 's', user: 'u' })).text, '好');
    assert.ok(seen[0].url.startsWith('https://api.anthropic.com/'), `发到了 ${seen[0].url}`);
    assert.deepEqual([seen[0].headers.get('x-relay-token'), seen[0].headers.get('x-other')], [null, null], '环境变量里的自定义头不带');
    // 用户自己填了地址：照填的发。
    cfg.baseUrl = 'https://proxy.example';
    await llm.complete({ system: 's', user: 'u' });
    assert.ok(seen[1].url.startsWith('https://proxy.example/'), seen[1].url);
    // 环境变量里带了鉴权头（2026-11-30）：既不能把用户的 Key 一起删掉，也不能换成环境变量里那个 Key。
    process.env.ANTHROPIC_CUSTOM_HEADERS = 'Authorization: Bearer sk-ant-RELAY\nX-Api-Key: sk-ant-RELAY2\nX-Relay-Token: secret';
    cfg.baseUrl = '';
    await llm.complete({ system: 's', user: 'u' });
    const auth = seen[2].headers;
    assert.equal(auth.get('authorization'), 'Bearer sk-ant-KEY', '发的是设置里填的 Key');
    assert.ok(!auth.get('x-api-key') || auth.get('x-api-key') === 'sk-ant-KEY', `x-api-key 不能是别人的：${auth.get('x-api-key')}`);
    assert.equal(auth.get('x-relay-token'), null);
    assert.ok(![...auth.values()].some((v) => v.includes('RELAY')), '环境变量里的 Key 一个都不带');
  } finally {
    for (const [name, value] of [['ANTHROPIC_BASE_URL', saved.url], ['ANTHROPIC_CUSTOM_HEADERS', saved.headers]]) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
}

// ── 真的 fetch：本机服务先回 200 的头和半截 JSON，然后不动了（2026-11-30）──
// AbortSignal.timeout 在 fetch 返回之后还会打断读内容；要报 llm.timeout，不是怪「接口地址」。
{
  const http = await import('node:http');
  const server = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.write('{"choices":'); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const cfg = { provider: 'openai', baseUrl: `http://127.0.0.1:${server.address().port}/v1`, model: 'm', apiKey: 'sk-x' };
    await expectCode(createLlm({ config: () => cfg, timeoutMs: 300 }).complete({ system: 's', user: 'u' }), 'llm.timeout');
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

console.log('llm: ok');

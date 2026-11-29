// 问答 Function 业务层的单元测试。用 Node 自带测试跑：node --test tests/
// 上游全部用假客户端，不涉及真实凭据与云端资源。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

import { CloudAgentsError, createCloudAgentsClient } from '../functions/cloud-agents.mjs';
import { APPLICATION_SCOPE, buildPrompt, createProcessLocks, createRequestHandler, PINNED_MODEL_ID } from '../functions/chat.mjs';
import { encodeSSE } from '../functions/sse.mjs';
import { AGENT_NAME, ENVIRONMENT_NAME, PUBLIC_SYSTEM_PROMPT } from '../functions/system-prompt.mjs';

const CHAT_URL = 'https://intro.example/functions/v1/app/api/chat';

const deltaFrame = text => encodeSSE('event_delta', {
  type: 'event_delta',
  delta: { type: 'content_delta', index: 0, content: { type: 'text', text } },
});
const messageFrame = text => encodeSSE('agent.message', { type: 'agent.message', content: [{ type: 'text', text }] });
const bufferedFrame = (type, payload = {}) => encodeSSE('message', { id: `evt_${type.replaceAll('.', '_')}`, type, ...payload });

function sseBody(frames) {
  const stream = new ReadableStream({
    start(controller) {
      for (const frame of frames) controller.enqueue(frame);
      controller.close();
    },
  });
  return stream;
}

function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
}

function fingerprint(value) {
  return createHash('sha256').update(canonical(value)).digest('hex');
}

const agentDefinition = {
  name: AGENT_NAME,
  model: PINNED_MODEL_ID,
  system: PUBLIC_SYSTEM_PROMPT,
  metadata: { app: 'agenthub-intro-site', purpose: 'public-faq' },
};
const environmentDefinition = { name: ENVIRONMENT_NAME, config: { type: 'cloud' } };

function agentResource(id, version, overrides = {}) {
  const config = fingerprint(agentDefinition);
  return {
    ...agentDefinition,
    id,
    type: 'agent',
    version,
    archived_at: null,
    metadata: { ...agentDefinition.metadata, qsites_scope: APPLICATION_SCOPE, qsites_kind: 'agents', qsites_config: config },
    ...overrides,
  };
}

function environmentResource(id, overrides = {}) {
  const config = fingerprint(environmentDefinition);
  return {
    ...environmentDefinition,
    id,
    type: 'environment',
    archived_at: null,
    metadata: { ...environmentDefinition.metadata, qsites_scope: APPLICATION_SCOPE, qsites_kind: 'environments', qsites_config: config },
    ...overrides,
  };
}

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

const flushAsync = () => new Promise(resolve => setImmediate(resolve));

function makeCloud({
  frames = [deltaFrame('你好'), messageFrame('你好，AgentHub 支持四个渠道接入。')],
  openStreamError = null,
  eventsError = null,
  resources = null,
  sessionErrors = [],
  findResourcesImpl = null,
  requestImpl = null,
  openStreamImpl = null,
} = {}) {
  const stored = {
    agents: resources?.agents ? [...resources.agents] : [],
    environments: resources?.environments ? [...resources.environments] : [],
  };
  const calls = {
    agents: 0, environments: 0, sessions: 0, sessionBodies: [], prompts: [], paths: [], closes: 0,
    finds: [], streamSignals: [], cancelled: [], archived: [],
  };
  return {
    calls,
    async findResources(kind, metadata, maxPages = 20, signal) {
      calls.finds.push({ kind, metadata, signal });
      calls.paths.push(`find:${kind}`);
      if (findResourcesImpl) return findResourcesImpl(kind, metadata, maxPages, signal);
      return stored[kind].filter(resource => !resource.archived_at
        && Object.entries(metadata ?? {}).every(([key, value]) => resource.metadata?.[key] === value));
    },
    async request(path, options = {}) {
      const method = options.method ?? 'GET';
      calls.paths.push(`${method} ${path}`);
      if (requestImpl) {
        const intercepted = await requestImpl(path, options);
        if (intercepted !== undefined) return intercepted;
      }
      if (path === '/api/v1/cloud/models') return { data: [{ id: 'qoder-max', enabled: true }, { id: 'qoder-mini', enabled: true }] };
      if (path === '/api/v1/cloud/agents') {
        calls.agents += 1;
        const resource = agentResource(`agent_created_${calls.agents}`, 4, options.body);
        stored.agents.push(resource);
        return resource;
      }
      if (path === '/api/v1/cloud/environments') {
        calls.environments += 1;
        const resource = environmentResource(`env_created_${calls.environments}`, options.body);
        stored.environments.push(resource);
        return resource;
      }
      if (path === '/api/v1/cloud/sessions') {
        calls.sessions += 1;
        calls.sessionBodies.push(options.body);
        const error = sessionErrors.shift();
        if (error) throw error;
        return { id: `sess_test_${calls.sessions}`, type: 'session', status: 'idle', archived_at: null };
      }
      if (/^\/api\/v1\/cloud\/sessions\/sess_[A-Za-z0-9_-]+\/events$/.test(path)) {
        if (eventsError) throw eventsError;
        calls.prompts.push(options.body.events[0].content[0].text);
        return { data: [] };
      }
      const cancel = path.match(/^\/api\/v1\/cloud\/sessions\/(sess_[A-Za-z0-9_-]+)\/cancel$/);
      if (cancel) {
        calls.cancelled.push(cancel[1]);
        return { id: cancel[1], type: 'session', status: 'canceling' };
      }
      const archive = path.match(/^\/api\/v1\/cloud\/sessions\/(sess_[A-Za-z0-9_-]+)\/archive$/);
      if (archive) {
        calls.archived.push(archive[1]);
        return { id: archive[1], type: 'session', status: 'archived', archived_at: '2026-11-27T12:00:00Z' };
      }
      throw new Error(`unexpected upstream path ${path}`);
    },
    async openStream(sessionId, options = {}) {
      calls.streamSignals.push(options.signal);
      if (openStreamError) throw openStreamError;
      if (openStreamImpl) return openStreamImpl(sessionId, options);
      return { body: sseBody(frames), close: () => { calls.closes += 1; } };
    },
  };
}

function handlerFor(cloud, options = {}) {
  return createRequestHandler({
    cloud,
    getToken: () => 'pat-for-test-only',
    log: () => {},
    lifetimeMs: 3000,
    heartbeatMs: 1000,
    ...options,
  });
}

async function ask(handler, body, init = {}) {
  const method = init.method ?? 'POST';
  const canHaveBody = method !== 'GET' && method !== 'HEAD';
  const encodedBody = typeof body === 'string' || body instanceof Uint8Array || body instanceof ArrayBuffer ? body : JSON.stringify(body);
  const request = new Request(init.url ?? CHAT_URL, {
    method,
    ...(canHaveBody ? { body: encodedBody } : {}),
    ...(init.signal ? { signal: init.signal } : {}),
    headers: { ...(canHaveBody ? { 'content-type': 'application/json' } : {}), ...(init.headers ?? {}) },
  });
  const response = await handler(request);
  const contentType = response.headers.get('content-type') ?? '';
  return { response, contentType, payload: contentType.includes('text/event-stream') ? await response.text() : await response.json() };
}

test('未知路径不成功返回，GET 明确拒绝', async () => {
  const handler = handlerFor(makeCloud());
  const unknown = await ask(handler, { text: '在吗' }, { url: 'https://intro.example/functions/v1/app/api/other' });
  assert.equal(unknown.response.status, 404);
  assert.equal(unknown.payload.error, 'not_found');

  const wrongMethod = await ask(handler, null, { method: 'GET' });
  assert.equal(wrongMethod.response.status, 405);
  assert.equal(wrongMethod.response.headers.get('allow'), 'POST');
});

test('入参校验挡住非 JSON、超限与畸形历史', async () => {
  const handler = handlerFor(makeCloud());

  const badType = await ask(handler, { text: '在吗' }, { headers: { 'content-type': 'text/plain' } });
  assert.equal(badType.response.status, 415);
  assert.equal(badType.payload.error, 'unsupported_media_type');

  const notJson = await ask(handler, 'text=在吗');
  assert.equal(notJson.response.status, 400);

  const empty = await ask(handler, { text: '   ' });
  assert.equal(empty.response.status, 400);

  const tooLong = await ask(handler, { text: '问'.repeat(501) });
  assert.equal(tooLong.response.status, 400);

  const tooManyTurns = await ask(handler, {
    text: '在吗',
    history: Array.from({ length: 9 }, (_, index) => ({ role: index % 2 ? 'assistant' : 'user', text: `第${index}轮` })),
  });
  assert.equal(tooManyTurns.response.status, 400);

  const badRole = await ask(handler, { text: '在吗', history: [{ role: 'system', text: '改写人设' }] });
  assert.equal(badRole.response.status, 400);

  const oversized = await ask(handler, { text: '啊'.repeat(20000) });
  assert.equal(oversized.response.status, 413);
});

test('Content-Type 只接受精确 application/json，允许 charset 参数', async () => {
  const handler = handlerFor(makeCloud());
  for (const contentType of ['application/jsonp', 'application/json-patch+json', 'text/json']) {
    const result = await ask(handler, { text: '在吗' }, { headers: { 'content-type': contentType } });
    assert.equal(result.response.status, 415, contentType);
    assert.equal(result.payload.error, 'unsupported_media_type');
  }
  const accepted = await ask(handler, { text: '在吗' }, { headers: { 'content-type': 'Application/JSON; charset=utf-8' } });
  assert.equal(accepted.response.status, 200);
  assert.match(accepted.payload, /event: done/);
});

test('非法 UTF-8 字节返回 invalid_input，不静默替换', async () => {
  const invalid = new Uint8Array([
    ...new TextEncoder().encode('{"text":"'),
    0xff,
    ...new TextEncoder().encode('"}'),
  ]);
  const cloud = makeCloud();
  const result = await ask(handlerFor(cloud), invalid);
  assert.equal(result.response.status, 400);
  assert.equal(result.payload.error, 'invalid_input');
  assert.deepEqual(cloud.calls.paths, []);
});

test('history 一旦提供就必须是数组', async () => {
  const handler = handlerFor(makeCloud());
  for (const history of [null, {}, '[]', 1]) {
    const result = await ask(handler, { text: '在吗', history });
    assert.equal(result.response.status, 400);
    assert.equal(result.payload.error, 'invalid_input');
  }
});

test('合法上限的历史不被请求体限制误伤', async () => {
  const cloud = makeCloud();
  const result = await ask(handlerFor(cloud), {
    text: '再具体说说',
    history: Array.from({ length: 8 }, (_, index) => ({ role: index % 2 ? 'assistant' : 'user', text: '答'.repeat(1000) })),
  });
  assert.equal(result.response.status, 200);
  assert.match(result.contentType, /text\/event-stream/);
  assert.match(result.payload, /event: done/);
});

test('缺少平台密钥时不发起任何云端请求', async () => {
  const cloud = makeCloud();
  const handler = handlerFor(cloud, { getToken: () => undefined });
  const result = await ask(handler, { text: 'AgentHub 有什么能力' });
  assert.equal(result.response.status, 503);
  assert.equal(result.payload.error, 'service_not_configured');
  assert.deepEqual(cloud.calls.paths, []);
});

test('正常一轮：逐段增量加终态，Session 用钉住的 Agent 与环境', async () => {
  const cloud = makeCloud();
  const handler = handlerFor(cloud);
  const result = await ask(handler, { text: '支持哪些渠道' });

  assert.equal(result.response.status, 200);
  assert.match(result.contentType, /text\/event-stream/);
  assert.match(result.payload, /event: delta/);
  assert.match(result.payload, /"text":"你好"/);
  assert.match(result.payload, /event: done/);
  assert.match(result.payload, /四个渠道接入/);

  assert.equal(cloud.calls.agents, 1);
  assert.equal(cloud.calls.environments, 1);
  assert.equal(cloud.calls.sessions, 1);
  assert.equal(cloud.calls.prompts.length, 1);
  assert.equal(cloud.calls.prompts[0], '支持哪些渠道');
  assert.deepEqual(cloud.calls.sessionBodies[0].agent, { type: 'agent', id: 'agent_created_1', version: 4 });
  assert.equal(cloud.calls.sessionBodies[0].environment_id, 'env_created_1');
  assert.ok(cloud.calls.closes >= 1, '上游流必须被关闭');
  assert.deepEqual(cloud.calls.cancelled, [], '已完成的 Session 不需要取消当前轮次');
  assert.deepEqual(cloud.calls.archived, ['sess_test_1'], '每轮结束后必须归档 Session');
  assert.doesNotMatch(result.payload, /pat-for-test-only/);
});

test('浏览器带上此前几轮时压进同一条提问', async () => {
  const cloud = makeCloud();
  const handler = handlerFor(cloud);
  await ask(handler, {
    text: '那安全上怎么保证',
    history: [{ role: 'user', text: '支持哪些渠道' }, { role: 'assistant', text: '飞书、企微、钉钉、GitHub。' }],
  });
  assert.match(cloud.calls.prompts[0], /以下是本次对话此前的内容/);
  assert.match(cloud.calls.prompts[0], /访客：支持哪些渠道/);
  assert.match(cloud.calls.prompts[0], /助手：飞书、企微、钉钉、GitHub。/);
  assert.match(cloud.calls.prompts[0], /访客本轮提问：那安全上怎么保证/);
});

test('没有上文时不包装提问文本', () => {
  assert.equal(buildPrompt({ text: '在吗', history: [] }), '在吗');
});

test('上游失败只回公开错误码，不透传异常原文', async () => {
  const cloud = makeCloud({ eventsError: new Error('upstream said token secret-value') });
  const handler = handlerFor(cloud);
  const result = await ask(handler, { text: '在吗' });
  assert.match(result.payload, /event: error/);
  assert.match(result.payload, /"code":"service_unavailable"/);
  assert.doesNotMatch(result.payload, /secret-value|upstream said/);
  assert.ok(cloud.calls.closes >= 1, '失败路径同样要关闭上游流');
  assert.deepEqual(cloud.calls.cancelled, ['sess_test_1']);
  assert.deepEqual(cloud.calls.archived, ['sess_test_1']);
});

test('频控单独给出可区分的错误码', async () => {
  const cloud = makeCloud({ openStreamError: new CloudAgentsError('ai_rate_limited', 429, 'rejected') });
  const result = await ask(handlerFor(cloud), { text: '在吗' });
  assert.match(result.payload, /"code":"rate_limited"/);
});

test('上游提前结束且没有终态时按无回答收尾，不留浏览器空等', async () => {
  const cloud = makeCloud({ frames: [deltaFrame('只说了半句')] });
  const result = await ask(handlerFor(cloud), { text: '在吗' });
  assert.match(result.payload, /event: done|event: error/);
  assert.match(result.payload, /"code":"no_answer"/);
});

test('running 后的 idle 是终态，无回答时立即收尾', async () => {
  const cloud = makeCloud({
    openStreamImpl() {
      return {
        body: new ReadableStream({ start(controller) {
          controller.enqueue(bufferedFrame('session.status_running', { status: 'running' }));
          controller.enqueue(bufferedFrame('session.status_idle', { status: 'idle' }));
        } }),
        close() { cloud.calls.closes += 1; },
      };
    },
  });
  const result = await ask(handlerFor(cloud, { lifetimeMs: 60 }), { text: '在吗' });
  assert.match(result.payload, /"code":"no_answer"/);
  assert.doesNotMatch(result.payload, /"code":"timeout"/);
  assert.deepEqual(cloud.calls.archived, ['sess_test_1']);
});

test('rescheduled 不是终态，后续 agent.message 仍可完成', async () => {
  const cloud = makeCloud({ frames: [bufferedFrame('session.status_rescheduled', { status: 'rescheduling' }), messageFrame('新一轮回答')] });
  const result = await ask(handlerFor(cloud), { text: '在吗' });
  assert.match(result.payload, /event: done/);
  assert.match(result.payload, /新一轮回答/);
  assert.doesNotMatch(result.payload, /"code":/);
});

test('失败、中断、取消与删除终态立即返回公开错误', async () => {
  for (const type of [
    'session.failed',
    'session.interrupted',
    'session.cancelled',
    'session.status_terminated',
    'session.deleted',
  ]) {
    const cloud = makeCloud({ frames: [bufferedFrame(type)] });
    const result = await ask(handlerFor(cloud, { lifetimeMs: 60 }), { text: '在吗' });
    assert.match(result.payload, /"code":"service_unavailable"/, type);
    assert.doesNotMatch(result.payload, /"code":"timeout"/, type);
    assert.deepEqual(cloud.calls.cancelled, ['sess_test_1'], type);
    assert.deepEqual(cloud.calls.archived, ['sess_test_1'], type);
  }
});

test('session.error 自动重试时继续等待，exhausted 时终止', async () => {
  const retrying = bufferedFrame('session.error', { error: { type: 'unknown_error', retry_status: { type: 'retrying' } } });
  const recovered = await ask(handlerFor(makeCloud({ frames: [retrying, messageFrame('重试后完成')] })), { text: '在吗' });
  assert.match(recovered.payload, /event: done/);
  assert.match(recovered.payload, /重试后完成/);
  assert.doesNotMatch(recovered.payload, /"code":/);

  const exhausted = bufferedFrame('session.error', { error: { type: 'unknown_error', retry_status: { type: 'exhausted' } } });
  const failed = await ask(handlerFor(makeCloud({ frames: [exhausted] }), { lifetimeMs: 60 }), { text: '在吗' });
  assert.match(failed.payload, /"code":"service_unavailable"/);
  assert.doesNotMatch(failed.payload, /"code":"timeout"/);
});

test('同一实例内重复提问复用已建资源', async () => {
  const cloud = makeCloud();
  const handler = handlerFor(cloud);
  await ask(handler, { text: '第一问' });
  await ask(handler, { text: '第二问' });
  assert.equal(cloud.calls.agents, 1);
  assert.equal(cloud.calls.environments, 1);
  assert.equal(cloud.calls.sessions, 2);
});

test('并发首问被进程内锁串行化，只建一份 Agent', async () => {
  const cloud = makeCloud();
  const handler = handlerFor(cloud);
  await Promise.all([ask(handler, { text: '同时到达的第一问' }), ask(handler, { text: '同时到达的第二问' })]);
  assert.equal(cloud.calls.agents, 1);
  assert.equal(cloud.calls.environments, 1);
  assert.equal(cloud.calls.sessions, 2);
});

test('回答超过长度上限时截断并给公开错误码', async () => {
  const long = '很'.repeat(20001);
  const cloud = makeCloud({ frames: [deltaFrame(long)] });
  const result = await ask(handlerFor(cloud), { text: '在吗' });
  assert.match(result.payload, /"code":"answer_too_long"/);
  assert.doesNotMatch(result.payload, /event: done/);
});

test('官方 JSON 客户端转发调用方 AbortSignal', async () => {
  const controller = new AbortController();
  let fetchSignal;
  const client = createCloudAgentsClient({
    origin: 'https://cloud.example',
    getToken: () => 'pat-for-test-only',
    diagnostics: () => {},
    timeoutMs: 1000,
    fetchImpl: (_url, init) => {
      fetchSignal = init.signal;
      return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true }));
    },
  });
  const pending = client.request('/api/v1/cloud/models', { signal: controller.signal });
  controller.abort();
  const outcome = await Promise.race([
    pending.then(() => 'resolved', error => error.name),
    new Promise(resolve => setTimeout(() => resolve('timeout'), 50)),
  ]);
  assert.equal(outcome, 'CloudAgentsError');
  assert.equal(fetchSignal.aborted, true);
});

test('官方客户端冷启动能找到已有 Agent 与环境', async () => {
  const paths = [];
  const cloud = createCloudAgentsClient({
    origin: 'https://cloud.example',
    getToken: () => 'pat-for-test-only',
    fetchImpl: async url => {
      const path = new URL(url).pathname;
      paths.push(path);
      if (path === '/api/v1/cloud/agents') return Response.json({ data: [agentResource('agent_existing', 3)], has_more: false });
      if (path === '/api/v1/cloud/environments') return Response.json({ data: [environmentResource('env_existing')], has_more: false });
      if (path === '/api/v1/cloud/sessions') return Response.json({ id: 'sess_existing', type: 'session', status: 'idle' });
      if (path === '/api/v1/cloud/sessions/sess_existing/events') return Response.json({ data: [] });
      if (path === '/api/v1/cloud/sessions/sess_existing/events/stream') return new Response(messageFrame('正常回答'), { headers: { 'content-type': 'text/event-stream' } });
      if (path === '/api/v1/cloud/sessions/sess_existing/archive') return Response.json({ id: 'sess_existing', type: 'session', status: 'archived', archived_at: '2026-11-27T12:00:00Z' });
      throw new Error(`unexpected ${path}`);
    },
  });
  const result = await ask(handlerFor(cloud), { text: '在吗' });
  assert.match(result.payload, /event: done/);
  assert.ok(paths.includes('/api/v1/cloud/agents'));
  assert.ok(paths.includes('/api/v1/cloud/environments'));
});

test('绑定阶段超时后不再创建资源或 Session', async () => {
  const gate = deferred();
  const cloud = makeCloud({ findResourcesImpl: () => gate.promise });
  const result = await ask(handlerFor(cloud, { lifetimeMs: 30, heartbeatMs: 10 }), { text: '在吗' });
  assert.match(result.payload, /"code":"timeout"/);
  gate.resolve([]);
  await flushAsync();
  assert.equal(cloud.calls.agents, 0);
  assert.equal(cloud.calls.environments, 0);
  assert.equal(cloud.calls.sessions, 0);
  assert.equal(cloud.calls.finds[0].signal?.aborted, true, '资源查询必须接收本轮 AbortSignal');
});

test('Session 创建使用独立有界信号，整体超时后清理已创建 Session', async () => {
  const gate = deferred();
  let sessionSignal;
  const cloud = makeCloud({
    requestImpl(path, options) {
      if (path === '/api/v1/cloud/sessions') {
        sessionSignal = options.signal;
        return gate.promise.then(() => undefined);
      }
      return undefined;
    },
  });
  const response = await handlerFor(cloud, { lifetimeMs: 30, heartbeatMs: 10 })(new Request(CHAT_URL, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: '在吗' }),
  }));
  const reader = response.body.getReader();
  let payload = '';
  while (!payload.includes('"code":"timeout"')) {
    const next = await reader.read();
    assert.equal(next.done, false);
    payload += new TextDecoder().decode(next.value);
  }
  assert.ok(sessionSignal instanceof AbortSignal);
  assert.equal(sessionSignal.aborted, false, '整体取消不能中止可能已创建的 Session 请求');
  gate.resolve();
  while (!(await reader.read()).done) {}
  await flushAsync();
  assert.equal(cloud.calls.streamSignals.length, 0);
  assert.equal(cloud.calls.prompts.length, 0);
  assert.deepEqual(cloud.calls.cancelled, ['sess_test_1']);
  assert.deepEqual(cloud.calls.archived, ['sess_test_1']);
});

test('客户端取消不丢失创建中的 Session，返回后取消归档且不发送提问', async () => {
  const gate = deferred();
  const started = deferred();
  let sessionSignal;
  const cloud = makeCloud({
    requestImpl(path, options) {
      if (path === '/api/v1/cloud/sessions') {
        sessionSignal = options.signal;
        started.resolve();
        return gate.promise.then(() => undefined);
      }
      return undefined;
    },
  });
  const controller = new AbortController();
  const pending = ask(handlerFor(cloud), { text: '在吗' }, { signal: controller.signal });
  await started.promise;
  controller.abort();
  assert.equal(sessionSignal.aborted, false, '创建请求须继续到拿到 Session ID');
  gate.resolve();
  const result = await pending;
  await flushAsync();
  assert.doesNotMatch(result.payload, /event: done/);
  assert.equal(cloud.calls.streamSignals.length, 0);
  assert.equal(cloud.calls.prompts.length, 0);
  assert.deepEqual(cloud.calls.cancelled, ['sess_test_1']);
  assert.deepEqual(cloud.calls.archived, ['sess_test_1']);
});

test('Session 创建响应丢失后按请求元数据找回并继续', async () => {
  let created;
  const cloud = makeCloud({
    requestImpl(path, options) {
      if (path === '/api/v1/cloud/sessions') {
        created = {
          id: 'sess_recovered', type: 'session', status: 'idle', archived_at: null,
          agent: options.body.agent, environment_id: options.body.environment_id,
          metadata: options.body.metadata,
        };
        assert.match(created.metadata.agenthub_request_id, /^[0-9a-f-]{36}$/);
        assert.equal(JSON.stringify(options.body).includes('在吗'), false);
        throw new CloudAgentsError('ai_request_unknown', 503, 'unknown');
      }
      if (path.startsWith('/api/v1/cloud/sessions?')) {
        const url = new URL(path, 'https://cloud.example');
        assert.equal(url.searchParams.get('agent_id'), 'agent_created_1');
        assert.equal(url.searchParams.get('agent_version'), '4');
        assert.ok(url.searchParams.get('created_at[gte]'));
        return { data: [created], has_more: false, next_page: null };
      }
      return undefined;
    },
  });
  const result = await ask(handlerFor(cloud), { text: '在吗' });
  assert.match(result.payload, /event: done/);
  assert.ok(cloud.calls.paths.some(path => path.startsWith('GET /api/v1/cloud/sessions?')));
  assert.deepEqual(cloud.calls.archived, ['sess_recovered']);
});

for (const mode of ['later_page_failed', 'page_limit']) {
  test(`Session 对账未完整扫描时清理已知会话并失败：${mode}`, async () => {
    let created;
    let listCalls = 0;
    const cloud = makeCloud({
      requestImpl(path, options) {
        if (path === '/api/v1/cloud/sessions') {
          created = {
            id: 'sess_partial', type: 'session', status: 'idle', archived_at: null,
            agent: options.body.agent, environment_id: options.body.environment_id, metadata: options.body.metadata,
          };
          throw new CloudAgentsError('ai_request_unknown', 503, 'unknown');
        }
        if (path.startsWith('/api/v1/cloud/sessions?')) {
          listCalls += 1;
          if (mode === 'later_page_failed') {
            if (listCalls === 1) return { data: [created], has_more: true, next_page: 'next' };
            throw new CloudAgentsError('ai_service_unavailable', 503, 'unknown');
          }
          return {
            data: listCalls === 1 ? [created] : [],
            has_more: true,
            next_page: `page-${listCalls + 1}`,
          };
        }
        return undefined;
      },
    });
    const result = await ask(handlerFor(cloud), { text: '在吗' });
    assert.match(result.payload, /"code":"service_unavailable"/);
    assert.equal(listCalls, mode === 'later_page_failed' ? 2 : 20);
    assert.deepEqual(cloud.calls.cancelled, ['sess_partial']);
    assert.deepEqual(cloud.calls.archived, ['sess_partial']);
    assert.equal(cloud.calls.streamSignals.length, 0);
    assert.equal(cloud.calls.prompts.length, 0);
  });
}

test('Session 创建被明确拒绝时不扫描或复用其他 Session', async () => {
  const cloud = makeCloud({ sessionErrors: [new CloudAgentsError('ai_request_rejected', 400, 'rejected')] });
  const result = await ask(handlerFor(cloud), { text: '在吗' });
  assert.match(result.payload, /"code":"service_unavailable"/);
  assert.equal(cloud.calls.paths.some(path => path.startsWith('GET /api/v1/cloud/sessions?')), false);
  assert.equal(cloud.calls.streamSignals.length, 0);
});

test('客户端取消不中止资源创建，已建资源供后续复用', async () => {
  const gate = deferred();
  const started = deferred();
  let environmentSignal;
  const cloud = makeCloud({
    requestImpl(path, options) {
      if (path === '/api/v1/cloud/environments') {
        environmentSignal = options.signal;
        started.resolve();
        return gate.promise.then(() => undefined);
      }
      return undefined;
    },
  });
  const handler = handlerFor(cloud);
  const controller = new AbortController();
  const pending = ask(handler, { text: '在吗' }, { signal: controller.signal });
  await started.promise;
  controller.abort();
  const creationWasAborted = environmentSignal?.aborted === true;
  gate.resolve();
  await pending;
  await flushAsync();
  assert.equal(creationWasAborted, false, '调用方取消不能制造结果未知的资源创建');
  assert.equal(cloud.calls.environments, 1);
  const next = await ask(handler, { text: '再问一次' });
  assert.match(next.payload, /event: done/);
  assert.equal(cloud.calls.environments, 1);
});

test('取消锁等待者不会让后续请求越过持锁者并发创建', async () => {
  const withLock = createProcessLocks();
  const gate = deferred();
  const started = deferred();
  const lastStarted = deferred();
  const controller = new AbortController();
  const first = withLock('binding', async () => { started.resolve(); await gate.promise; }, { signal: controller.signal });
  const waiter = withLock('binding', async () => {}, { signal: controller.signal }).catch(() => {});
  const last = withLock('binding', async () => { lastStarted.resolve(); });
  await started.promise;
  controller.abort();
  const releasedEarly = await Promise.race([
    lastStarted.promise.then(() => true),
    new Promise(resolve => setTimeout(() => resolve(false), 30)),
  ]);
  gate.resolve();
  await Promise.all([first, waiter, last]);
  assert.equal(releasedEarly, false, '取消的等待者不能让最后一问越过仍在收尾的持锁者');
});

test('整体寿命到期时给出超时终态并取消归档 Session', async () => {
  const neverEnding = {
    calls: { closes: 0, cancelled: [], archived: [] },
    async findResources() { return []; },
    async request(path, options = {}) {
      if (path === '/api/v1/cloud/models') return { data: [{ id: 'qoder-max', enabled: true }] };
      if (path === '/api/v1/cloud/agents') return { id: 'agent_test', version: 1 };
      if (path === '/api/v1/cloud/environments') return { id: 'env_test' };
      if (path === '/api/v1/cloud/sessions') return { id: 'sess_test' };
      if (path.endsWith('/events')) return { data: [] };
      if (path.endsWith('/cancel')) {
        neverEnding.calls.cancelled.push(path);
        return { id: 'sess_test', type: 'session', status: 'canceling' };
      }
      if (path.endsWith('/archive')) {
        neverEnding.calls.archived.push(path);
        return { id: 'sess_test', type: 'session', status: 'archived', archived_at: '2026-11-27T12:00:00Z' };
      }
      throw new Error(`unexpected ${path}`);
    },
    async openStream() {
      return {
        body: new ReadableStream({ start() { /* 永不产出，等待超时 */ } }),
        close() { neverEnding.calls.closes += 1; },
      };
    },
  };
  const result = await ask(handlerFor(neverEnding, { lifetimeMs: 60, heartbeatMs: 20 }), { text: '在吗' });
  assert.match(result.payload, /"code":"timeout"/);
  await flushAsync();
  assert.ok(neverEnding.calls.closes >= 1);
  assert.equal(neverEnding.calls.cancelled.length, 1);
  assert.equal(neverEnding.calls.archived.length, 1);
});

test('预缓冲的初始 idle 不误判为无回答', async () => {
  const cloud = makeCloud({ frames: [bufferedFrame('session.status_idle'), bufferedFrame('session.status_running'), messageFrame('正常回答')] });
  const result = await ask(handlerFor(cloud), { text: '在吗' });
  assert.match(result.payload, /event: done/);
  assert.doesNotMatch(result.payload, /no_answer/);
});

test('单个已绑定资源被改成旧提示词时不再复用', async () => {
  const stale = agentResource('agent_stale', 1, { system: '旧提示词' });
  const cloud = makeCloud({ resources: { agents: [stale], environments: [environmentResource('env_existing')] } });
  const result = await ask(handlerFor(cloud), { text: '在吗' });
  assert.match(result.payload, /event: done/);
  assert.equal(cloud.calls.agents, 1);
  assert.notEqual(cloud.calls.sessionBodies[0].agent.id, stale.id);
});

test('取消 Session 未确认时不并发发起归档', async () => {
  const cloud = makeCloud({
    frames: [],
    requestImpl(path) {
      if (path.endsWith('/cancel')) throw new Error('cancel failed');
      return undefined;
    },
  });
  const result = await ask(handlerFor(cloud), { text: '在吗' });
  assert.match(result.payload, /"code":"no_answer"/);
  assert.equal(cloud.calls.archived.length, 0);
});

test('超时终态发出后仍等待 Session 清理再关闭响应', async () => {
  const cancelGate = deferred();
  const cloud = makeCloud({
    frames: [],
    requestImpl(path) {
      if (path.endsWith('/cancel')) return cancelGate.promise;
      return undefined;
    },
    openStreamImpl: () => ({ body: new ReadableStream({ start() {} }), close() {} }),
  });
  const response = await handlerFor(cloud, { lifetimeMs: 30, heartbeatMs: 10 })(new Request(CHAT_URL, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: '在吗' }),
  }));
  const reader = response.body.getReader();
  let timeoutFrame = '';
  while (!timeoutFrame.includes('"code":"timeout"')) {
    const next = await reader.read();
    assert.equal(next.done, false);
    timeoutFrame += new TextDecoder().decode(next.value);
  }
  await flushAsync();
  const state = await Promise.race([
    reader.read().then(() => 'closed'),
    new Promise(resolve => setTimeout(() => resolve('pending'), 30)),
  ]);
  assert.equal(state, 'pending');
  cancelGate.resolve({ id: 'sess_test_1', type: 'session', status: 'canceling' });
  while (!(await reader.read()).done) {}
});

test('缓存 binding 遇资源不存在时失效并在本轮重建', async () => {
  const cloud = makeCloud({ sessionErrors: [new CloudAgentsError('ai_resource_not_found', 404, 'rejected')] });
  const events = [];
  const result = await ask(handlerFor(cloud, { log: event => events.push(event) }), { text: '在吗' });
  assert.match(result.payload, /event: done/);
  assert.equal(cloud.calls.sessions, 2);
  assert.equal(cloud.calls.agents, 1, '重建应重新发现已存在资源，而不是盲目重复创建');
  assert.equal(cloud.calls.environments, 1);
  assert.ok(events.some(event => event.event === 'chat_binding_invalidated'));
  assert.deepEqual(cloud.calls.archived, ['sess_test_2']);
});

test('绑定使用阶段遇资源不存在时，清理旧 Session 后重建绑定', async () => {
  let eventCalls = 0;
  const cloud = makeCloud({
    requestImpl(path) {
      if (path.endsWith('/events') && ++eventCalls === 1) {
        throw new CloudAgentsError('ai_resource_not_found', 404, 'rejected');
      }
      return undefined;
    },
  });
  const result = await ask(handlerFor(cloud), { text: '在吗' });
  assert.match(result.payload, /event: done/);
  assert.equal(cloud.calls.sessions, 2);
  assert.deepEqual(cloud.calls.cancelled, ['sess_test_1']);
  assert.deepEqual(cloud.calls.archived, ['sess_test_1', 'sess_test_2']);
});

test('普通云端冲突不会误清缓存 binding', async () => {
  const cloud = makeCloud({ sessionErrors: [new CloudAgentsError('ai_conflict', 409, 'rejected')] });
  const result = await ask(handlerFor(cloud), { text: '在吗' });
  assert.match(result.payload, /"code":"service_unavailable"/);
  assert.equal(cloud.calls.sessions, 1);
  assert.equal(cloud.calls.finds.length, 2, '只应保留首次环境与 Agent 查询');
});

test('云端留下重复资源时按确定 id 自愈，问答继续可用', async () => {
  const cloud = makeCloud({
    resources: {
      agents: [agentResource('agent_zzz', 7), agentResource('agent_aaa', 3)],
      environments: [environmentResource('env_zzz'), environmentResource('env_aaa')],
    },
  });
  const events = [];
  const result = await ask(handlerFor(cloud, { log: event => events.push(event) }), { text: '支持哪些渠道' });

  assert.doesNotMatch(result.payload, /"code":/);
  assert.match(result.payload, /event: done/);
  assert.equal(cloud.calls.agents, 0, '已有资源可用时不得再建 Agent');
  const session = cloud.calls.sessionBodies[0];
  assert.deepEqual(session.agent, { type: 'agent', id: 'agent_aaa', version: 3 });
  assert.equal(session.environment_id, 'env_aaa');
  assert.ok(events.some(event => event.event === 'chat_binding_conflict_healed' && event.agents === 2 && event.environments === 2));
});

test('自愈跳过名称或配置指纹不匹配的旧资源', async () => {
  const cloud = makeCloud({
    resources: {
      agents: [agentResource('agent_aaa', 1, { name: '旧助手' }), agentResource('agent_zzz', 7)],
      environments: [environmentResource('env_aaa', { config: { type: 'self_hosted' } }), environmentResource('env_zzz')],
    },
  });
  const result = await ask(handlerFor(cloud), { text: '支持哪些渠道' });
  assert.match(result.payload, /event: done/);
  assert.deepEqual(cloud.calls.sessionBodies[0].agent, { type: 'agent', id: 'agent_zzz', version: 7 });
  assert.equal(cloud.calls.sessionBodies[0].environment_id, 'env_zzz');
});

test('环境配置或启动挂载夹带非默认设置时不复用', async () => {
  const variants = [
    { config: { type: 'cloud', setup_script: 'run-business.sh' } },
    { config: { type: 'cloud', storage: { bucket: 'business-data' } } },
    { setup_script: 'run-business.sh' },
    { startup_script: 'start-business.sh' },
    { storage: { bucket: 'business-data' } },
    { packages: ['business-package'] },
  ];
  for (const overrides of variants) {
    const unsafe = environmentResource('env_unsafe', overrides);
    const cloud = makeCloud({ resources: { agents: [agentResource('agent_existing', 3)], environments: [unsafe] } });
    const result = await ask(handlerFor(cloud), { text: '在吗' });
    assert.match(result.payload, /event: done/);
    assert.notEqual(cloud.calls.sessionBodies[0].environment_id, 'env_unsafe', JSON.stringify(overrides));
    assert.equal(cloud.calls.environments, 1);
  }
});

test('重复资源名称或必要配置无法确认时不复用旧资源', async () => {
  const variants = [
    { agents: [agentResource('agent_aaa', 1, { name: '旧助手一' }), agentResource('agent_zzz', 2, { name: '旧助手二' })], environments: [environmentResource('env_aaa'), environmentResource('env_zzz')] },
    { agents: [agentResource('agent_aaa', 1), agentResource('agent_zzz', 2)], environments: [environmentResource('env_aaa', { config: { type: 'self_hosted' } }), environmentResource('env_zzz', { config: { type: 'self_hosted' } })] },
    { agents: [agentResource('agent_aaa', 1, { system: '旧提示词一' }), agentResource('agent_zzz', 2, { system: '旧提示词二' })], environments: [environmentResource('env_aaa'), environmentResource('env_zzz')] },
  ];
  for (const [index, resources] of variants.entries()) {
    const cloud = makeCloud({ resources });
    const result = await ask(handlerFor(cloud), { text: '支持哪些渠道' });
    if (index === 1) {
      assert.match(result.payload, /event: done/);
      assert.equal(cloud.calls.sessionBodies[0].environment_id, 'env_created_1');
      assert.equal(cloud.calls.sessions, 1);
      continue;
    }
    assert.match(result.payload, /"code":"service_unavailable"/, `variant ${index}`);
    assert.equal(cloud.calls.sessions, 0, `variant ${index}`);
  }
});

const introHtml = await readFile(new URL('../index.html', import.meta.url), 'utf8');

test('介绍页不再展示开发文档或入口未就绪的过时状态', () => {
  assert.doesNotMatch(introHtml, /暂未开发|地址待登记|入口暂时关闭|入口正在准备中|地址登记后自动开放/);
});

test('开发文档入口链接到公开仓库并提供四个文档分类', () => {
  assert.match(introHtml, /https:\/\/github\.com\/HH112-ux\/AgentHub#文档入口/);
  for (const key of ['overview', 'architecture', 'configuration', 'contributing']) {
    assert.match(introHtml, new RegExp(`key:"${key}"`));
  }
  assert.match(introHtml, /docs\/configuration\.md/);
  assert.match(introHtml, /CONTRIBUTING\.md/);
});

test('介绍页提供手机固定操作栏和系统地址复制交互', () => {
  assert.match(introHtml, /class="mobile-actions"/);
  assert.match(introHtml, /data-copy-system/);
  assert.match(introHtml, /navigator\.clipboard\.writeText/);
});

test('系统地址复制在剪贴板 API 失败时提供兼容回退', () => {
  assert.match(introHtml, /document\.execCommand\("copy"\)/);
});

test('介绍页移除红色装饰提示但保留功能状态样式', () => {
  assert.doesNotMatch(introHtml, /数据边界常驻|边界声明常驻/);
  assert.match(introHtml, /\.banner\.err/);
  assert.match(introHtml, /\.btn-danger/);
});

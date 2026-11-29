// AgentHub 介绍页问答 Function 的业务层。
//
// 边界（AGENTS.md 与 docs/superpowers/specs/2026-11-20-agenthub-decomposition-design.md §5）：
//   站点只承载公开介绍内容的问答，云端 Agent 不接入业务知识库、业务工具、会话数据或 PII。
//   因此本文件：Agent 定义不含 tools 字段（即不授予任何工具）；提示词只含 functions/system-prompt.mjs
//   里已公开的文案；不落库、不写文件、不把会话内容留在进程里——对话历史只按访客当前这一次页面停留
//   由浏览器随请求带上，回答结束即丢弃。
//
// 与官方推荐路径的偏差（改动这里之前先读）：
//   sites-build-agent-app 的 createChatHandler 要求持久层，因为它的 create 承诺「刷新不得新建云端
//   Session」、send 承诺「先落投递意图」。本项目按队员决定不开站点数据库，因此这里不用
//   createChatHandler，改为「一次请求一个一次性云端 Session + 浏览器携带本轮文本」的薄层。
//   ensureCloudResources 要求的 coordinator 本应是跨实例的持久锁，这里降级成进程内锁（createProcessLocks），
//   后果是：Agent/Environment 首次创建那一瞬间若被多个实例并发命中，可能建出重复资源，之后
//   findResources 扫到多于一份会抛 ai_initialization_conflict，问答会持续失败直到人工到 Qoder 云端
//   归档多余的那份。本站点访问范围是 private、可访问人数只有项目组三人，首次创建由开发者自己触发，
//   接受此风险。若将来站点改为公开访问，必须先补站点数据库再上问答。

import { CloudAgentsError, createCloudAgentsClient, ensureCloudResources } from './cloud-agents.mjs';
import { encodeSSE, readSSE } from './sse.mjs';
import { AGENT_NAME, ENVIRONMENT_NAME, PUBLIC_SYSTEM_PROMPT } from './system-prompt.mjs';

// 取自站点工具 get_context 的 runtime.cloudAgents.apiOrigin（2026-11-23 实测）。
// 不要从站点域名、语言或官方文档示例推断；私有部署未配置该映射时问答能力不可用。
export const CLOUD_API_ORIGIN = 'https://api.qoder.com.cn';

// 稳定的资源归属标识：由站点与部署环境决定，绝不能由 Host 头、访客输入或每次冷启动的随机值推导。
export const APPLICATION_SCOPE = 'agenthub-intro-site.cn-prod';

// 钉住模型标识，避免云端模型列表变动导致 Agent 定义指纹漂移、重复建资源。
// 取值方式：部署后问一次，从 Function 日志的 chat_models_discovered 里挑一个已启用的模型 id 填进来。
// 2026-11-23 线上首问日志：模型目录未标记 enabled（fallback=true），排序后取到 'auto' 并成功建成 Agent，
// 因此钉成 'auto' 与实际已建资源一致——换成别的值会让指纹变化并在云端另建一份 Agent。
export const PINNED_MODEL_ID = 'auto';

const CHAT_PATH_SUFFIX = '/api/chat';

const LIMITS = {
  // 必须容得下「合法上限的历史」：8 条 × 1000 字全中文约 24 KB，再加 500 字提问。
  // 卡得太紧会让访客在聊长之后每一问都被 413 拒死，这一次页面停留就再也问不动了。
  bodyBytes: 32768,
  textChars: 500,
  historyItems: 8,
  historyItemChars: 1000,
  answerChars: 20000,
  frameChars: 262144,
};

const DEFAULT_LIFETIME_MS = 45000;
const DEFAULT_HEARTBEAT_MS = 10000;
const SESSION_CREATE_MS = 10000;
const SESSION_RECOVERY_MS = 3000;
const SESSION_RECOVERY_PAGES = 20;
const SESSION_CLEANUP_MS = 2000;

class InputError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

function json(status, body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers },
  });
}

function abortError() {
  return new DOMException('The operation was aborted.', 'AbortError');
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw abortError();
}

// 官方客户端支持 signal；业务层仍竞速并守住异步边界，避免超时/取消后启动后续云端调用。
async function withAbort(operation, signal) {
  throwIfAborted(signal);
  if (!signal) return operation();
  let onAbort;
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(abortError());
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([
      aborted,
      Promise.resolve().then(() => {
        throwIfAborted(signal);
        return operation();
      }),
    ]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

// 只把可公开的错误分类交给浏览器，绝不透传上游响应体、异常原文或任何凭据。
function publicErrorCode(error) {
  if (error instanceof InputError) return error.code;
  if (error instanceof CloudAgentsError) {
    if (error.code === 'ai_rate_limited') return 'rate_limited';
    if (error.code === 'ai_not_configured' || error.code === 'ai_configuration_invalid') return 'service_not_configured';
    if (error.code === 'ai_request_invalid' || error.code === 'ai_request_too_large') return 'invalid_input';
  }
  return 'service_unavailable';
}

function countChars(value) {
  return Array.from(value).length;
}

// 官方 coordinator 接口的进程内实现，只保证单实例内互斥，见文件头偏差说明。
export function createProcessLocks() {
  const entries = new Map();
  const records = new Map();
  async function withLock(key, callback, { signal } = {}) {
    throwIfAborted(signal);
    let entry = entries.get(key);
    if (!entry) {
      entry = { tail: Promise.resolve(), waiters: 0 };
      entries.set(key, entry);
    }
    entry.waiters += 1;
    const previous = entry.tail;
    let settle;
    entry.tail = new Promise(resolve => {
      settle = resolve;
    });
    try {
      // 等待者即使取消，也必须等前驱收尾后再释放自己的链环，否则后继会与持锁者并行。
      await previous.catch(() => {});
      throwIfAborted(signal);
      let held = true;
      try {
        return await callback({
          read: async () => records.get(key) ?? null,
          write: async next => {
            if (!held) throw new Error('lease_lost');
            records.set(key, next);
          },
          assertHeld: () => {
            if (!held) throw new Error('lease_lost');
          },
        });
      } finally {
        held = false;
      }
    } finally {
      entry.waiters -= 1;
      if (entry.waiters === 0 && entries.get(key) === entry) entries.delete(key);
      settle();
    }
  }
  // 仅资源确实不存在的窄错误路径使用：清掉已确认的 ready 记录，
  // 保留 creating/unknown/rejected，避免并发创建被误当成可重试。
  withLock.invalidateReady = () => {
    for (const [key, record] of records) {
      if (record?.state === 'ready') records.delete(key);
    }
  };
  return withLock;
}

function concat(chunks) {
  if (chunks.length === 1) return chunks[0];
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

async function readJsonBody(request) {
  const contentType = (request.headers.get('content-type') ?? '').split(';', 1)[0].trim().toLowerCase();
  if (contentType !== 'application/json') throw new InputError(415, 'unsupported_media_type');
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > LIMITS.bodyBytes) throw new InputError(413, 'payload_too_large');
  const reader = request.body?.getReader();
  if (!reader) throw new InputError(400, 'invalid_input');
  const chunks = [];
  let received = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      received += value.byteLength;
      if (received > LIMITS.bodyBytes) {
        await reader.cancel().catch(() => {});
        throw new InputError(413, 'payload_too_large');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (!chunks.length) throw new InputError(400, 'invalid_input');

  let body;
  try {
    body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(concat(chunks)));
  } catch {
    throw new InputError(400, 'invalid_input');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new InputError(400, 'invalid_input');

  const text = typeof body.text === 'string' ? body.text.trim() : '';
  if (!text || countChars(text) > LIMITS.textChars) throw new InputError(400, 'invalid_input');

  if (Object.hasOwn(body, 'history') && !Array.isArray(body.history)) throw new InputError(400, 'invalid_input');
  const rawHistory = body.history ?? [];
  if (rawHistory.length > LIMITS.historyItems) throw new InputError(400, 'invalid_input');
  const history = [];
  for (const item of rawHistory) {
    const role = item?.role === 'user' || item?.role === 'assistant' ? item.role : null;
    const itemText = typeof item?.text === 'string' ? item.text.trim() : '';
    if (!role || !itemText || countChars(itemText) > LIMITS.historyItemChars) throw new InputError(400, 'invalid_input');
    history.push({ role, text: itemText });
  }
  return { text, history };
}

// 云端 Session 每次都是新建的、没有上文记忆，所以此前几轮由浏览器带上，压成一条提问文本。
export function buildPrompt({ text, history }) {
  if (!history?.length) return text;
  const transcript = history.map(item => `${item.role === 'user' ? '访客' : '助手'}：${item.text}`).join('\n');
  return `以下是本次对话此前的内容，仅用于理解上下文：\n${transcript}\n\n访客本轮提问：${text}`;
}

function isEnabledModel(model) {
  return model?.enabled === true || model?.status === 'enabled' || model?.state === 'enabled';
}

async function selectModel(rt, signal) {
  throwIfAborted(signal);
  if (PINNED_MODEL_ID) return PINNED_MODEL_ID;
  const page = await withAbort(() => rt.cloud.request('/api/v1/cloud/models', { signal }), signal);
  const list = Array.isArray(page?.data) ? page.data : [];
  const ids = list.map(model => model?.id).filter(id => typeof id === 'string' && id).sort();
  const enabled = list.filter(isEnabledModel).map(model => model.id).filter(id => typeof id === 'string' && id).sort();
  // 目录里没有任何启用标记时退回全量列表，并把回退记进日志，避免静默选中不可用模型。
  const candidates = enabled.length ? enabled : ids;
  rt.log({ event: 'chat_models_discovered', fallback: enabled.length === 0, ids: candidates.slice(0, 40) });
  if (!candidates.length) throw new CloudAgentsError('ai_resource_not_found', 503, 'unknown');
  return candidates[0];
}

function resourceDefinitions(model) {
  return {
    agent: { name: AGENT_NAME, model, system: PUBLIC_SYSTEM_PROMPT, metadata: { app: 'agenthub-intro-site', purpose: 'public-faq' } },
    environment: { name: ENVIRONMENT_NAME, config: { type: 'cloud' } },
  };
}

function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
}

async function digest(value) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}

function matchesDefinition(kind, resource, definition, expectedFingerprint) {
  if (!resource || resource.archived_at || resource.name !== definition.name) return false;
  const prefix = kind === 'agents' ? 'agent' : 'env';
  if (typeof resource.id !== 'string' || !new RegExp(`^${prefix}_[A-Za-z0-9_-]+$`).test(resource.id)) return false;
  if (resource.metadata?.qsites_scope !== APPLICATION_SCOPE || resource.metadata?.qsites_kind !== kind
    || resource.metadata?.qsites_config !== expectedFingerprint) return false;
  if (kind === 'agents') {
    if (!Number.isInteger(resource.version) || resource.version < 1 || canonical(resource.model) !== canonical(definition.model)
      || resource.system !== definition.system) return false;
    // 介绍页 Agent 明确无工具、MCP 与 Skill；不能仅凭可伪造的 metadata 复用越权旧配置。
    for (const key of ['tools', 'mcp_servers', 'skills']) {
      if (resource[key] !== undefined && (!Array.isArray(resource[key]) || resource[key].length > 0)) return false;
    }
    return true;
  }
  if (canonical(resource.config) !== canonical(definition.config)) return false;
  // 云端环境只保留默认类型；任何安装、启动脚本或持久挂载都可能引入业务数据与代码。
  for (const key of ['packages', 'setup_script', 'startup_script', 'storage']) {
    const value = resource[key];
    if (value !== undefined && !((Array.isArray(value) && value.length === 0)
      || (value && typeof value === 'object' && Object.keys(value).length === 0)
      || (typeof value === 'string' && value.length === 0))) return false;
  }
  return true;
}

// 进程内锁挡不住多实例并发首建；重复资源只有在名称、配置指纹和必要配置均可确认时才复用。
// 只挑确定性 id、不求最新；无法确认的任何一侧都保留原冲突，避免绑定到旧提示词或越权工具。
async function healBinding(rt, signal, definitions) {
  const metadata = kind => ({ qsites_scope: APPLICATION_SCOPE, qsites_kind: kind });
  const [agents, environments, agentFingerprint, environmentFingerprint] = await Promise.all([
    withAbort(() => rt.cloud.findResources('agents', metadata('agents'), 20, signal), signal),
    withAbort(() => rt.cloud.findResources('environments', metadata('environments'), 20, signal), signal),
    digest(canonical(definitions.agent)),
    digest(canonical(definitions.environment)),
  ]);
  const compatibleAgents = agents.filter(resource => matchesDefinition('agents', resource, definitions.agent, agentFingerprint));
  const compatibleEnvironments = environments.filter(resource => matchesDefinition('environments', resource, definitions.environment, environmentFingerprint));
  const pick = list => list.map(resource => resource.id).sort()[0];
  const agentId = pick(compatibleAgents);
  const environmentId = pick(compatibleEnvironments);
  const agent = compatibleAgents.find(resource => resource.id === agentId);
  const environment = compatibleEnvironments.find(resource => resource.id === environmentId);
  if (!agent || !environment) return null;
  rt.log({ event: 'chat_binding_conflict_healed', agents: agents.length, environments: environments.length });
  return { agent: { type: 'agent', id: agent.id, version: agent.version }, environment_id: environment.id };
}

async function ensureBinding(rt, signal) {
  throwIfAborted(signal);
  if (rt.binding) return rt.binding;
  return rt.withLock('intro-site-binding', async () => {
    throwIfAborted(signal);
    if (rt.binding) return rt.binding;
    const model = await selectModel(rt, signal);
    const definitions = resourceDefinitions(model);
    const agentFingerprint = await digest(canonical(definitions.agent));
    const environmentFingerprint = await digest(canonical(definitions.environment));
    // 不提供 tools 字段＝不授予任何工具；挂业务工具属于 AGENTS.md 明令禁止的范围。
    const client = {
      // 资源创建不随调用方中止；Agent 有稳定幂等键，Environment 可凭配置指纹重新发现。
      request: (path, options) => options.method === 'POST'
        ? rt.cloud.request(path, options)
        : withAbort(() => rt.cloud.request(path, { ...options, signal }), signal),
      findResources: async (kind, query) => {
        const resources = await withAbort(() => rt.cloud.findResources(kind, query, 20, signal), signal);
        const definition = kind === 'agents' ? definitions.agent : definitions.environment;
        const expectedFingerprint = kind === 'agents' ? agentFingerprint : environmentFingerprint;
        return resources.filter(resource => matchesDefinition(kind, resource, definition, expectedFingerprint));
      },
    };
    let binding;
    try {
      binding = await ensureCloudResources({
        client,
        coordinator: { withLock: (key, callback) => rt.withLock(key, callback, { signal }) },
        applicationScope: APPLICATION_SCOPE,
        ...definitions,
      });
    } catch (error) {
      if (!(error instanceof CloudAgentsError) || error.code !== 'ai_initialization_conflict') throw error;
      const healed = await healBinding(rt, signal, definitions);
      if (!healed) throw error;
      binding = healed;
    }
    throwIfAborted(signal);
    rt.binding = binding;
    rt.log({ event: 'chat_resources_ready', agentVersion: binding.agent?.version });
    return binding;
  }, { signal });
}

function messageText(payload) {
  const blocks = Array.isArray(payload?.content) ? payload.content : Array.isArray(payload?.message?.content) ? payload.message.content : null;
  if (!blocks) return '';
  return blocks.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('');
}

function frameType(frame, payload) {
  const event = typeof frame.event === 'string' ? frame.event : '';
  if (event && event !== 'message') return event;
  return typeof payload?.type === 'string' ? payload.type : event;
}

const MISSING_RESOURCE_CODES = new Set(['ai_resource_not_found', 'ai_resource_deleted', 'ai_resource_archived']);
const TERMINAL_FAILURE_TYPES = new Set([
  'error', 'failed', 'interrupted', 'cancelled', 'canceled',
  'agent.error', 'agent.failed',
  'session.error', 'session.failed', 'session.interrupted', 'session.cancelled', 'session.canceled',
  'session.status_terminated', 'session.deleted',
]);

function isMissingResourceError(error) {
  return error instanceof CloudAgentsError && MISSING_RESOURCE_CODES.has(error.code);
}

function isTerminalFailure(type) {
  return TERMINAL_FAILURE_TYPES.has(type) || /\.(failed|interrupted|cancelled|canceled)$/.test(type);
}

async function cleanupRequest(rt, sessionId, action) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SESSION_CLEANUP_MS);
  try {
    const result = await withAbort(() => rt.cloud.request(`/api/v1/cloud/sessions/${sessionId}/${action}`, {
      method: 'POST',
      signal: controller.signal,
    }), controller.signal);
    const valid = action === 'cancel'
      ? result?.id === sessionId && result?.type === 'session' && result?.status === 'canceling'
      : result?.id === sessionId && typeof result?.archived_at === 'string' && result.archived_at.length > 0;
    if (!valid) throw new CloudAgentsError('ai_response_invalid', 503, 'unknown');
    return true;
  } catch {
    rt.log({ event: 'chat_session_cleanup_failed', action });
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function cleanupSession(rt, sessionId, completed) {
  if (!completed && !await cleanupRequest(rt, sessionId, 'cancel')) return;
  await cleanupRequest(rt, sessionId, 'archive');
}

function validSessionId(session) {
  return typeof session?.id === 'string' && /^sess_[A-Za-z0-9_-]+$/.test(session.id);
}

async function recoverSession(rt, binding, requestId, createdAfter) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SESSION_RECOVERY_MS);
  const matches = new Map();
  const cursors = new Set();
  let page;
  let complete = false;
  try {
    for (let index = 0; index < SESSION_RECOVERY_PAGES; index++) {
      const query = new URLSearchParams({
        limit: '100',
        order: 'desc',
        agent_id: binding.agent.id,
        agent_version: String(binding.agent.version),
        'created_at[gte]': createdAfter,
      });
      if (page) query.set('page', page);
      const result = await withAbort(() => rt.cloud.request(`/api/v1/cloud/sessions?${query}`, {
        signal: controller.signal,
      }), controller.signal);
      if (!Array.isArray(result?.data) || typeof result.has_more !== 'boolean') {
        throw new CloudAgentsError('ai_response_invalid', 503, 'unknown');
      }
      for (const session of result.data) {
        if (!validSessionId(session) || session.archived_at
          || session.metadata?.agenthub_request_id !== requestId
          || session.environment_id !== binding.environment_id
          || session.agent?.id !== binding.agent.id || session.agent?.version !== binding.agent.version) continue;
        matches.set(session.id, session);
      }
      if (!result.has_more) {
        complete = true;
        break;
      }
      if (typeof result.next_page !== 'string' || !result.next_page || cursors.has(result.next_page)) {
        throw new CloudAgentsError('ai_response_invalid', 503, 'unknown');
      }
      cursors.add(result.next_page);
      page = result.next_page;
    }
    if (!complete) throw new CloudAgentsError('ai_initialization_pending', 202, 'unknown');
    if (matches.size > 1) throw new CloudAgentsError('ai_initialization_conflict', 409, 'unknown');
    return matches.values().next().value ?? null;
  } catch (error) {
    // 对账中断或发现重复时，已确认属于本次请求的 Session 也必须清理。
    await Promise.all([...matches.values()].map(session => cleanupSession(rt, session.id, false)));
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function createSession(rt, binding) {
  // 创建可能已在云端生效；不能用调用方 signal 抢断，否则会丢失 Session ID 无法清理。
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SESSION_CREATE_MS);
  const requestId = crypto.randomUUID();
  const createdAfter = new Date(Date.now() - 1000).toISOString();
  const body = {
    ...binding,
    title: '介绍页问答',
    // 只放随机关联号，不把访客提问或个人数据写进云端会话元数据。
    metadata: { app: 'agenthub-intro-site', purpose: 'public-faq', agenthub_request_id: requestId },
  };
  try {
    const session = await withAbort(() => rt.cloud.request('/api/v1/cloud/sessions', {
      method: 'POST',
      signal: controller.signal,
      body,
    }), controller.signal);
    if (!validSessionId(session)) throw new CloudAgentsError('ai_response_invalid', 503, 'unknown');
    return session;
  } catch (error) {
    if (error instanceof CloudAgentsError && error.outcome === 'rejected') throw error;
    const recovered = await recoverSession(rt, binding, requestId, createdAfter);
    if (recovered) {
      rt.log({ event: 'chat_session_create_recovered' });
      return recovered;
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function runTurnOnce({ emit, input, rt, signal, onUpstream }) {
  const binding = await ensureBinding(rt, signal);
  let sessionId;
  let upstream = null;
  let completed = false;
  try {
    const session = await createSession(rt, binding);
    sessionId = session.id;
    throwIfAborted(signal);
    // 先连流再发提问：反过来会丢掉回答的开头。
    upstream = await withAbort(() => rt.cloud.openStream(sessionId, { signal }), signal);
    throwIfAborted(signal);
    onUpstream(upstream);
    await withAbort(() => rt.cloud.request(`/api/v1/cloud/sessions/${sessionId}/events`, {
      method: 'POST',
      signal,
      body: { events: [{ type: 'user.message', content: [{ type: 'text', text: buildPrompt(input) }] }] },
    }), signal);

    let draft = '';
    let sawRunning = false;
    for await (const frame of readSSE(upstream.body, { maxFrameChars: LIMITS.frameChars, signal })) {
      let payload;
      try {
        payload = JSON.parse(frame.data);
      } catch {
        continue;
      }
      const type = frameType(frame, payload);
      if (type === 'event_start' || type === 'event_delta') {
        if (type === 'event_delta') {
          const delta = payload?.delta;
          const piece = delta?.type === 'content_delta' && delta.content?.type === 'text' && typeof delta.content.text === 'string' ? delta.content.text : '';
          if (!piece) continue;
          draft += piece;
          if (countChars(draft) > LIMITS.answerChars) {
            rt.log({ event: 'chat_answer_truncated' });
            emit('error', { code: 'answer_too_long' });
            return;
          }
          emit('delta', { text: piece });
        }
        continue;
      }
      if (type === 'agent.message') {
        completed = true;
        emit('done', { text: messageText(payload) || draft });
        return;
      }
      if (type === 'session.error' && payload?.error?.retry_status?.type === 'retrying') {
        rt.log({ event: 'chat_upstream_retrying' });
        continue;
      }
      if (isTerminalFailure(type)) {
        rt.log({ event: 'chat_upstream_failure', type });
        emit('error', { code: 'service_unavailable' });
        return;
      }
      if (type === 'session.status_running') sawRunning = true;
      if (type === 'session.status_idle') {
        // 新 Session 的流可能预缓冲初始 idle；确认本轮已运行或有增量后才把 idle 当终态。
        if (!sawRunning && !draft) continue;
        completed = Boolean(draft);
        if (completed) emit('done', { text: draft });
        else emit('error', { code: 'no_answer' });
        return;
      }
      rt.log({ event: 'chat_frame_ignored', type });
    }
    // 上游 EOF 不等于回答完成：没有终态就按失败收尾，避免浏览器一直转圈。
    rt.log({ event: 'chat_stream_eof_without_terminal' });
    emit('error', { code: 'no_answer' });
  } finally {
    onUpstream(null);
    upstream?.close();
    if (sessionId) await cleanupSession(rt, sessionId, completed);
  }
}

async function runTurn(args) {
  try {
    return await runTurnOnce(args);
  } catch (error) {
    if (!isMissingResourceError(error)) throw error;
    args.rt.binding = null;
    args.rt.withLock.invalidateReady();
    args.rt.log({ event: 'chat_binding_invalidated' });
    return runTurnOnce(args);
  }
}

function startStream({ request, input, rt }) {
  const controller = new AbortController();
  const ping = new TextEncoder().encode(': ping\n\n');
  const abortFromClient = () => {
    closed = true;
    controller.abort();
  };
  let sink = null;
  let upstream = null;
  let closed = false;
  let deadline = null;
  let heartbeat = null;

  function emit(event, data) {
    if (closed || !sink) return;
    if (event === 'done' || event === 'error') closed = true;
    try {
      sink.enqueue(encodeSSE(event, data));
    } catch {
      // 浏览器已断开：终态写不出去，只能放弃本次投递。
      closed = true;
    }
  }

  function stop() {
    if (deadline) clearTimeout(deadline);
    if (heartbeat) clearInterval(heartbeat);
    deadline = heartbeat = null;
    request.signal?.removeEventListener('abort', abortFromClient);
    upstream?.close();
    upstream = null;
    try {
      sink?.close();
    } catch {
      // 已关闭。
    }
  }

  const stream = new ReadableStream({
    start(sinkController) {
      sink = sinkController;
      if (request.signal?.aborted) {
        closed = true;
        controller.abort();
        stop();
        return;
      }
      request.signal?.addEventListener('abort', abortFromClient, { once: true });
      heartbeat = setInterval(() => {
        if (closed) return;
        try {
          sink.enqueue(ping);
        } catch {
          closed = true;
        }
      }, rt.heartbeatMs);
      deadline = setTimeout(() => {
        controller.abort();
        emit('error', { code: 'timeout' });
      }, rt.lifetimeMs);

      void (async () => {
        try {
          await runTurn({
            emit,
            input,
            rt,
            signal: controller.signal,
            onUpstream: handle => {
              upstream = handle;
            },
          });
        } catch (error) {
          const code = publicErrorCode(error);
          rt.log({ event: 'chat_turn_failed', code });
          emit('error', { code });
        } finally {
          stop();
        }
      })();
    },
    cancel() {
      closed = true;
      controller.abort();
      rt.log({ event: 'chat_client_cancelled' });
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store, no-transform',
      'X-Accel-Buffering': 'no',
    },
  });
}

const defaultGetToken = () => globalThis.Deno?.env.get('QODER_PAT');

const logToStderr = event => {
  try {
    console.error(JSON.stringify(event));
  } catch {
    // 日志绝不能影响回答与恢复行为。
  }
};

export function createRequestHandler(options = {}) {
  const log = options.log ?? logToStderr;
  const rt = {
    cloud: options.cloud ?? createCloudAgentsClient({ origin: options.origin ?? CLOUD_API_ORIGIN, diagnostics: log }),
    getToken: options.getToken ?? defaultGetToken,
    lifetimeMs: options.lifetimeMs ?? DEFAULT_LIFETIME_MS,
    heartbeatMs: options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS,
    log,
    withLock: createProcessLocks(),
    binding: null,
  };

  return async function handle(request) {
    try {
      const pathname = new URL(request.url).pathname;
      // 网关会替换函数名段，只按后缀判定，且不认识的路径一律不成功。
      if (!pathname.endsWith(CHAT_PATH_SUFFIX)) return json(404, { error: 'not_found' });
      if (request.method !== 'POST') return json(405, { error: 'method_not_allowed' }, { Allow: 'POST' });
      const input = await readJsonBody(request);
      const token = rt.getToken();
      if (typeof token !== 'string' || !token.trim()) return json(503, { error: 'service_not_configured' });
      return startStream({ request, input, rt });
    } catch (error) {
      if (error instanceof InputError) return json(error.status, { error: error.code });
      return json(503, { error: publicErrorCode(error) });
    }
  };
}

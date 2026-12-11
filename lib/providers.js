/**
 * lib/providers.js — backend adapters.
 *
 * Two wire formats cover every supported backend:
 *   kind "openai" → POST {base}/v1/chat/completions, SSE deltas   (DeepSeek, vLLM, llama.cpp, LM Studio)
 *   kind "ollama" → POST {base}/api/chat, NDJSON deltas           (Ollama native)
 *
 * Everything returns text incrementally through `onDelta({delta, text})`, where
 * `text` is the cumulative answer so far. All thrown errors carry `.friendly`
 * (Chinese, safe to show in the UI) so callers never surface stack traces.
 */

import { isAbortError } from './util.js';

export const PROVIDERS = Object.freeze({
  deepseek: {
    id: 'deepseek',
    label: 'DeepSeek 云端',
    kind: 'openai',
    defaultBaseUrl: 'https://api.deepseek.com',
    defaultModel: 'deepseek-chat',
    knownModels: ['deepseek-chat', 'deepseek-reasoner'],
    hint: '需要 API Key，按 token 计费',
    keyUrl: 'https://platform.deepseek.com/api_keys',
  },
  local: {
    id: 'local',
    label: '本地模型',
    kind: 'auto',
    defaultBaseUrl: 'http://127.0.0.1:11434',
    defaultModel: '',
    knownModels: [],
    hint: 'Ollama / vLLM / llama.cpp / LM Studio',
  },
});

const NETWORK_HINT =
  '无法连接到模型服务。请依次检查：① 服务是否已启动；② Base URL 是否正确；' +
  '③ 是否允许跨域（CORS）——Ollama 需要设置环境变量 OLLAMA_ORIGINS=chrome-extension://* 后重启，' +
  'vLLM 需要 --allowed-origins，llama.cpp 需要 --cors。';

const CORS_HINT =
  '浏览器拒绝了这次请求（通常是跨域 CORS）。Ollama 请设置 OLLAMA_ORIGINS=chrome-extension://* 后重启服务；' +
  'vLLM / llama.cpp / LM Studio 请开启允许跨域的启动参数。';

/** Error whose message is already user-facing Chinese. */
export class ApiError extends Error {
  constructor(message, { code = 'api', status = 0, hint = '', detail = '' } = {}) {
    super(message);
    this.name = 'ApiError';
    this.friendly = message;
    this.code = code;
    this.status = status;
    this.hint = hint;
    this.detail = detail;
  }
}

export function asFriendlyError(err) {
  if (err && err.friendly) return err;
  if (isAbortError(err)) return new ApiError('已停止生成。', { code: 'aborted' });
  return new ApiError(`出了点问题：${err?.message || '未知错误'}`, { code: 'unknown' });
}

function trimSlash(url) {
  return String(url || '').trim().replace(/\/+$/, '');
}

/** Ollama's native API never lives under /v1. */
export function ollamaBase(baseUrl) {
  return trimSlash(baseUrl).replace(/\/v1$/i, '');
}

/** Normalize any user-entered base URL into a full chat-completions endpoint. */
export function chatUrl(baseUrl) {
  const base = trimSlash(baseUrl);
  if (!base) throw new ApiError('Base URL 为空，请到设置页填写。', { code: 'config' });
  if (/\/chat\/completions$/i.test(base)) return base;
  if (/\/v\d+(?:beta)?$/i.test(base)) return `${base}/chat/completions`;
  return `${base}/v1/chat/completions`;
}

export function modelsUrl(baseUrl) {
  const base = trimSlash(baseUrl);
  if (!base) throw new ApiError('Base URL 为空，请到设置页填写。', { code: 'config' });
  if (/\/models$/i.test(base)) return base;
  if (/\/v\d+(?:beta)?$/i.test(base)) return `${base}/models`;
  return `${base}/v1/models`;
}

function joinUrl(base, path) {
  return `${trimSlash(base)}${path}`;
}

function authHeaders(apiKey) {
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  return headers;
}

/* ──────────────────────────── transport ──────────────────────────── */

function combineSignals(signal, timeoutMs) {
  const list = [];
  if (signal) list.push(signal);
  if (timeoutMs) list.push(AbortSignal.timeout(timeoutMs));
  if (list.length === 0) return undefined;
  if (list.length === 1) return list[0];
  if (typeof AbortSignal.any === 'function') return AbortSignal.any(list);
  return list[0];
}

async function request(url, { method = 'GET', headers, body, signal, timeoutMs = 0, label = '' } = {}) {
  const combined = combineSignals(signal, timeoutMs);
  try {
    return await fetch(url, {
      method,
      headers,
      body,
      signal: combined,
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'follow',
    });
  } catch (err) {
    if (isAbortError(err)) {
      if (signal?.aborted) throw new ApiError('已停止生成。', { code: 'aborted' });
      throw new ApiError(
        `${label || '请求'}超时：服务没有在预期时间内响应。`,
        { code: 'timeout', hint: '本地模型首次加载可能较慢，可再试一次。' },
      );
    }
    if (err?.name === 'TimeoutError') {
      throw new ApiError(
        `${label || '请求'}超时：服务没有在预期时间内响应。`,
        { code: 'timeout', hint: '本地模型首次加载可能较慢，可再试一次；也可以检查 Base URL 是否指向了正确的端口。' },
      );
    }
    // fetch() rejects with TypeError for DNS/CORS/refused connections.
    throw new ApiError(NETWORK_HINT, { code: 'network', hint: CORS_HINT, detail: String(err?.message || '') });
  }
}

async function readErrorBody(res) {
  try {
    const text = await res.text();
    if (!text) return '';
    try {
      const data = JSON.parse(text);
      const msg = data?.error?.message || data?.error || data?.message || data?.detail || '';
      return typeof msg === 'string' ? msg : JSON.stringify(msg);
    } catch {
      return text;
    }
  } catch {
    return '';
  }
}

function statusMessage(status) {
  switch (status) {
    case 400:
      return '请求格式有误（400）。请检查模型名是否被该服务支持。';
    case 401:
      return 'API Key 无效或已过期（401）。请到设置页重新填写。';
    case 402:
      return '账户余额不足（402）。请充值后重试。';
    case 403:
      return '访问被拒绝（403）。请检查 Key 权限或服务端的跨域白名单。';
    case 404:
      return '接口不存在（404）。请检查 Base URL 与模型名是否正确。';
    case 413:
      return '请求内容过大（413）。请调低「上下文上限」后重试。';
    case 422:
      return '请求参数无法处理（422）。请检查模型名与温度设置。';
    case 429:
      return '请求过于频繁（429）。请稍等片刻再试。';
    default:
      return status >= 500
        ? `模型服务内部错误（${status}）。请稍后重试，或检查服务端日志。`
        : `请求失败（${status}）。`;
  }
}

async function assertOk(res) {
  if (res.ok) return res;
  const detail = await readErrorBody(res);
  const hint = res.status === 401 || res.status === 403 ? '到设置页检查 API Key。' : '';
  throw new ApiError(statusMessage(res.status), {
    code: 'http',
    status: res.status,
    hint,
    detail: detail.slice(0, 300),
  });
}

/**
 * Read a response body line by line. UTF-8 safe across chunk boundaries, and
 * tolerant of both `\n` and `\r\n` framing (SSE and NDJSON both fit).
 */
async function readLines(res, onLine) {
  if (!res.body || typeof res.body.getReader !== 'function') {
    const text = await res.text();
    text.split('\n').forEach((line) => {
      const clean = line.replace(/\r$/, '');
      if (clean) onLine(clean);
    });
    return;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let index;
      while ((index = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, index).replace(/\r$/, '');
        buffer = buffer.slice(index + 1);
        if (line) onLine(line);
      }
    }
    buffer += decoder.decode();
    const tail = buffer.replace(/\r$/, '');
    if (tail) onLine(tail);
  } finally {
    try {
      reader.cancel();
    } catch {
      /* already closed */
    }
  }
}

/**
 * Report a delta. Reasoning tokens (deepseek-reasoner, Ollama "thinking") are
 * forwarded to the UI but deliberately kept out of the returned answer text.
 */
function emitDelta(state, delta, onDelta, reasoning = false) {
  if (!delta) return;
  if (!reasoning) state.text += delta;
  else state.reasoning = (state.reasoning || '') + delta;
  if (typeof onDelta === 'function') onDelta({ delta, text: state.text, reasoning });
}

/* ──────────────────────────── chat: OpenAI wire ──────────────────────────── */

async function streamOpenAI({ baseUrl, model, apiKey, messages, temperature, signal, onDelta, stream }) {
  const url = chatUrl(baseUrl);
  const payload = {
    model,
    messages,
    stream: !!stream,
    temperature,
  };
  if (stream) payload.stream_options = { include_usage: false };

  const res = await assertOk(
    await request(url, {
      method: 'POST',
      headers: authHeaders(apiKey),
      body: JSON.stringify(payload),
      signal,
      label: '模型请求',
    }),
  );

  const state = { text: '' };

  if (!stream) {
    const data = await res.json().catch(() => null);
    const text = data?.choices?.[0]?.message?.content ?? '';
    if (!text) {
      throw new ApiError('模型没有返回内容。请检查模型名是否可用。', {
        code: 'empty',
        detail: JSON.stringify(data).slice(0, 300),
      });
    }
    emitDelta(state, text, onDelta);
    return { text: state.text, model: data?.model || model };
  }

  let sawData = false;
  let reportedModel = model;
  await readLines(res, (line) => {
    if (!line.startsWith('data:')) return;
    const raw = line.slice(5).trim();
    if (!raw) return;
    if (raw === '[DONE]') return;
    sawData = true;
    let event;
    try {
      event = JSON.parse(raw);
    } catch {
      return; // ignore keep-alives / non-JSON frames
    }
    if (event.error) {
      throw new ApiError(event.error?.message || '模型服务返回了错误。', { code: 'stream' });
    }
    if (event.model) reportedModel = event.model;
    const choice = event.choices?.[0];
    if (!choice) return;
    const delta = choice.delta || choice.message || {};
    if (delta.reasoning_content) emitDelta(state, delta.reasoning_content, onDelta, true);
    emitDelta(state, delta.content || '', onDelta);
  });

  if (!sawData) {
    throw new ApiError('模型服务没有返回数据流。请确认该地址是 OpenAI 兼容接口。', { code: 'empty' });
  }
  return { text: state.text, model: reportedModel };
}

/* ──────────────────────────── chat: Ollama wire ──────────────────────────── */

async function streamOllama({ baseUrl, model, apiKey, messages, temperature, signal, onDelta, stream }) {
  const url = joinUrl(ollamaBase(baseUrl), '/api/chat');
  const payload = {
    model,
    messages,
    stream: !!stream,
    options: { temperature },
  };

  const res = await assertOk(
    await request(url, {
      method: 'POST',
      headers: authHeaders(apiKey),
      body: JSON.stringify(payload),
      signal,
      label: '模型请求',
    }),
  );

  const state = { text: '' };

  if (!stream) {
    const data = await res.json().catch(() => null);
    const text = data?.message?.content ?? data?.response ?? '';
    if (!text) throw new ApiError('模型没有返回内容。请检查模型是否已下载。', { code: 'empty' });
    emitDelta(state, text, onDelta);
    return { text: state.text, model: data?.model || model };
  }

  let sawData = false;
  await readLines(res, (line) => {
    const raw = line.trim();
    if (!raw) return;
    let event;
    try {
      event = JSON.parse(raw);
    } catch {
      return;
    }
    sawData = true;
    if (event.error) {
      throw new ApiError(event.error?.message || String(event.error), { code: 'stream' });
    }
    if (event.message?.thinking) emitDelta(state, event.message.thinking, onDelta, true);
    emitDelta(state, event.message?.content || event.response || '', onDelta);
  });

  if (!sawData) throw new ApiError('Ollama 没有返回数据流。', { code: 'empty' });
  return { text: state.text, model };
}

/* ──────────────────────────── public chat API ──────────────────────────── */

/**
 * @param {object} opts
 * @param {"openai"|"ollama"} opts.kind
 * @param {string} opts.baseUrl
 * @param {string} opts.model
 * @param {string} [opts.apiKey]
 * @param {Array<{role:string,content:string}>} opts.messages
 * @param {number} [opts.temperature]
 * @param {AbortSignal} [opts.signal]
 * @param {(d:{delta:string,text:string,reasoning?:boolean}) => void} [opts.onDelta]
 * @param {boolean} [opts.stream]
 * @returns {Promise<{text:string, model:string}>}
 */
export async function streamChat(opts) {
  const {
    kind = 'openai',
    baseUrl,
    model,
    apiKey = '',
    messages = [],
    temperature = 0.3,
    signal,
    onDelta,
    stream = true,
  } = opts || {};

  if (!model) {
    throw new ApiError('尚未选择模型。请到设置页选择或检测可用模型。', { code: 'no-model' });
  }
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new ApiError('没有可发送的消息。', { code: 'no-messages' });
  }

  try {
    return kind === 'ollama'
      ? await streamOllama({ baseUrl, model, apiKey, messages, temperature, signal, onDelta, stream })
      : await streamOpenAI({ baseUrl, model, apiKey, messages, temperature, signal, onDelta, stream });
  } catch (err) {
    throw asFriendlyError(err);
  }
}

/* ──────────────────────────── discovery ──────────────────────────── */

function extractOllamaModels(data) {
  const list = Array.isArray(data?.models) ? data.models : Array.isArray(data) ? data : [];
  return list
    .map((m) => (typeof m === 'string' ? m : m?.name || m?.model || ''))
    .filter(Boolean);
}

function extractOpenAIModels(data) {
  const list = Array.isArray(data?.data) ? data.data : Array.isArray(data) ? data : [];
  const loaded = [];
  const rest = [];
  for (const entry of list) {
    const id = typeof entry === 'string' ? entry : entry?.id || entry?.name || '';
    if (!id) continue;
    // Servers such as Unsloth Studio list every quantisation but flag the loaded
    // ones; those must win the default-model pick.
    if (entry && typeof entry === 'object' && entry.loaded === true) loaded.push(id);
    else rest.push(id);
  }
  return [...new Set([...loaded, ...rest])];
}

/**
 * Probe a local endpoint and report which wire format it speaks.
 * Ollama is tried first because it also answers OpenAI-style `/v1/models`.
 * Some local servers (Unsloth Studio, vLLM behind a key) require auth even for
 * discovery, so the caller's API key is forwarded.
 *
 * @returns {Promise<{mode:"ollama"|"openai", models:string[], baseUrl:string}>}
 */
export async function probeLocal(baseUrl, { signal, timeoutMs = 8000, apiKey = '' } = {}) {
  const base = trimSlash(baseUrl) || PROVIDERS.local.defaultBaseUrl;
  const headers = { Accept: 'application/json', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) };
  const failures = [];

  try {
    const res = await request(joinUrl(ollamaBase(base), '/api/tags'), {
      headers,
      signal,
      timeoutMs,
      label: '探测 Ollama',
    });
    if (res.ok) {
      const data = await res.json().catch(() => null);
      const models = extractOllamaModels(data);
      if (models.length || Array.isArray(data?.models)) {
        return { mode: 'ollama', models, baseUrl: base };
      }
    } else {
      failures.push(`/api/tags → HTTP ${res.status}`);
    }
  } catch (err) {
    failures.push(`/api/tags → ${err?.message || err}`);
  }

  try {
    const res = await request(modelsUrl(base), {
      headers,
      signal,
      timeoutMs,
      label: '探测 OpenAI 兼容接口',
    });
    if (res.ok) {
      const data = await res.json().catch(() => null);
      const models = extractOpenAIModels(data);
      if (models.length || Array.isArray(data?.data)) {
        return { mode: 'openai', models, baseUrl: base };
      }
    } else {
      failures.push(`/v1/models → HTTP ${res.status}`);
    }
  } catch (err) {
    failures.push(`/v1/models → ${err?.message || err}`);
  }

  const statuses = failures
    .map((entry) => {
      const match = /HTTP (\d{3})/.exec(entry);
      return match ? Number(match[1]) : 0;
    })
    .filter(Boolean);
  const authRequired = statuses.includes(401) || statuses.includes(403);

  throw new ApiError(
    authRequired
      ? '这个本地服务要求 API Key（返回 401/403）。请把服务端生成的 Key 填到设置页「本地模型 → API Key」。'
      : CORS_HINT,
    {
      code: authRequired ? 'auth' : 'probe',
      status: authRequired ? 401 : 0,
      hint: authRequired
        ? 'Unsloth Studio 的 Key 形如 sk-unsloth-…；vLLM 用启动参数 --api-key 指定。'
        : '确认服务已启动后，再检查 CORS 设置；受保护的服务还需要在设置页填写 API Key。',
      detail: failures.join('；').slice(0, 300),
    },
  );
}

/**
 * Ports the extension tries when the configured endpoint is unreachable.
 * Order matters: the first service that answers wins.
 */
export const LOCAL_CANDIDATES = Object.freeze([
  { baseUrl: 'http://127.0.0.1:11434', label: 'Ollama' },
  { baseUrl: 'http://127.0.0.1:8888', label: 'Unsloth Studio' },
  { baseUrl: 'http://127.0.0.1:1234', label: 'LM Studio' },
  { baseUrl: 'http://127.0.0.1:8000', label: 'vLLM / llama.cpp' },
  { baseUrl: 'http://127.0.0.1:8080', label: '本地服务 8080' },
]);

const NO_LOCAL_HINT =
  '请先启动一个本地模型服务：Ollama（ollama serve）、Unsloth Studio（默认 8888）、' +
  'LM Studio（开启 Local Server）或 vLLM / llama.cpp。也可以到设置页手动填写地址与 API Key。';

/**
 * Probe the common local ports in parallel and return the first service that
 * answers, in priority order. This is what makes the extension work out of the
 * box no matter which local runtime the user happens to run.
 *
 * @returns {Promise<{mode:"ollama"|"openai", models:string[], baseUrl:string, label:string}>}
 */
export async function discoverLocalEndpoint(options = {}) {
  const { signal, apiKey = '', timeoutMs = 2500, candidates = LOCAL_CANDIDATES } = options || {};

  const unique = [];
  const seen = new Set();
  for (const candidate of candidates) {
    const base = trimSlash(candidate.baseUrl) || candidate.baseUrl;
    if (seen.has(base)) continue;
    seen.add(base);
    unique.push({ ...candidate, baseUrl: base });
  }

  const probes = unique.map((candidate, index) =>
    probeLocal(candidate.baseUrl, { signal, apiKey, timeoutMs })
      .then((result) => ({ ok: true, index, candidate, result }))
      .catch((error) => ({ ok: false, index, candidate, error })),
  );
  const results = await Promise.all(probes);

  if (signal?.aborted) throw new ApiError('已停止。', { code: 'aborted' });

  const winner = results
    .filter((entry) => entry.ok)
    .sort((a, b) => a.index - b.index)
    .find((entry) => (entry.result.models || []).length > 0 || entry.result.baseUrl);

  if (winner) {
    return {
      mode: winner.result.mode,
      models: winner.result.models || [],
      baseUrl: winner.candidate.baseUrl,
      label: winner.candidate.label,
    };
  }

  const authRequired = results.some((entry) =>
    /HTTP 40[13]/.test(String(entry.error?.detail || entry.error?.message || '')),
  );

  const describe = (entry) => {
    const detail = String(entry.error?.detail || entry.error?.message || '');
    const auth = /HTTP (40[13])/.exec(detail);
    if (auth) return `HTTP ${auth[1]}（需要鉴权）`;
    const status = /HTTP (\d{3})/.exec(detail);
    if (status) return `HTTP ${status[1]}`;
    if (entry.error?.status) return `HTTP ${entry.error.status}`;
    if (entry.error?.code === 'network') return '连接失败';
    return entry.error?.code || '连接失败';
  };
  const tried = unique.map((candidate) => candidate.baseUrl.replace(/^https?:\/\//, '')).join(' / ');
  const detail = results
    .map((entry) => `${entry.candidate.baseUrl.replace(/^https?:\/\//, '')} → ${describe(entry)}`)
    .join('；');

  throw new ApiError(
    authRequired
      ? '探测到本地服务，但它要求鉴权：请把该服务的 API Key 填到设置页「本地模型 → API Key」。'
      : `本机没有探测到可用的模型服务（已尝试 ${tried}）。`,
    { code: 'discover', hint: NO_LOCAL_HINT, detail: detail.slice(0, 400) },
  );
}

/** List usable models for a provider; falls back to known models for DeepSeek. */
export async function listModels(providerId, settings, { signal } = {}) {
  if (providerId === 'deepseek') {
    const cfg = settings?.deepseek || {};
    const base = trimSlash(cfg.baseUrl) || PROVIDERS.deepseek.defaultBaseUrl;
    try {
      const res = await request(modelsUrl(base), {
        headers: { Accept: 'application/json', ...(cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {}) },
        signal,
        timeoutMs: 15000,
        label: '获取模型列表',
      });
      const data = await (await assertOk(res)).json().catch(() => null);
      const models = extractOpenAIModels(data);
      if (models.length) return models;
    } catch (err) {
      // A UI that only needs a picker should still offer the documented models.
      if (err?.status === 401 || err?.status === 404) throw err;
    }
    return [...PROVIDERS.deepseek.knownModels];
  }

  const cfg = settings?.local || {};
  const base = trimSlash(cfg.baseUrl) || PROVIDERS.local.defaultBaseUrl;
  const probe = await probeLocal(base, { signal, apiKey: cfg.apiKey || '' });
  return probe.models;
}

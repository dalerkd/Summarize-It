/**
 * lib/llm.js — one entry point the UI uses to talk to whichever backend is active.
 *
 * Responsibilities:
 *   - resolve the active provider into a concrete wire config;
 *   - make local backends work with zero configuration: probe the configured
 *     address, and if it is not there, discover a running service on the common
 *     local ports (Ollama 11434, Unsloth Studio 8888, LM Studio 1234, …), cache the
 *     result, and pick a loaded model automatically;
 *   - if DeepSeek is selected but no API key was entered yet, fall back to a local
 *     service so the first run is useful instead of a configuration wall;
 *   - turn every failure into a user-facing Chinese message.
 */

import { saveSettings } from './settings.js';
import {
  ApiError,
  PROVIDERS,
  asFriendlyError,
  discoverLocalEndpoint,
  probeLocal,
  streamChat,
} from './providers.js';

/**
 * @param {object} settings
 * @param {string} [providerId] force a provider, otherwise settings.activeProvider
 * @returns {{providerId:string, kind:string, label:string, baseUrl:string, model:string,
 *            apiKey:string, temperature:number, needsProbe:boolean}}
 */
export function resolveProviderConfig(settings, providerId) {
  const id =
    providerId === 'local' || providerId === 'deepseek'
      ? providerId
      : settings?.activeProvider === 'local'
        ? 'local'
        : 'deepseek';

  if (id === 'deepseek') {
    const cfg = settings?.deepseek || {};
    return {
      providerId: 'deepseek',
      kind: 'openai',
      label: 'DeepSeek',
      baseUrl: (cfg.baseUrl || PROVIDERS.deepseek.defaultBaseUrl).trim(),
      model: (cfg.model || PROVIDERS.deepseek.defaultModel).trim(),
      apiKey: cfg.apiKey || '',
      temperature: Number.isFinite(Number(cfg.temperature)) ? Number(cfg.temperature) : 0.3,
      needsProbe: false,
    };
  }

  const cfg = settings?.local || {};
  const explicitKind = cfg.mode === 'ollama' || cfg.mode === 'openai' ? cfg.mode : '';
  const kind = explicitKind || cfg.detected || '';
  return {
    providerId: 'local',
    kind,
    label: '本地模型',
    baseUrl: (cfg.baseUrl || PROVIDERS.local.defaultBaseUrl).trim(),
    model: (cfg.model || '').trim(),
    apiKey: cfg.apiKey || '',
    temperature: Number.isFinite(Number(cfg.temperature)) ? Number(cfg.temperature) : 0.3,
    needsProbe: !kind,
  };
}

/** Persisting discovery results must never break generation. */
let settingsWriteChain = Promise.resolve();

function rememberLocal(patch) {
  settingsWriteChain = settingsWriteChain
    .then(() => saveSettings({ local: patch }))
    .catch(() => {});
  return settingsWriteChain;
}

async function ensureLocalReady(config, { signal, settings } = {}) {
  const next = { ...config };
  const apiKey = next.apiKey || settings?.local?.apiKey || '';
  const autoDiscover = settings?.local?.autoDiscover !== false;
  const configuredBase = next.baseUrl || PROVIDERS.local.defaultBaseUrl;

  let probe = null;
  let probeError = null;
  try {
    probe = await probeLocal(configuredBase, { signal, timeoutMs: 4000, apiKey });
  } catch (error) {
    probeError = error;
    if (signal?.aborted) throw asFriendlyError(error);
  }

  const usable = probe && (probe.models || []).length > 0;
  if (!usable && autoDiscover) {
    // Configured endpoint is down (very common on first run): look for a local
    // runtime on the usual ports instead of sending the user to the settings page.
    try {
      const found = await discoverLocalEndpoint({ signal, apiKey });
      probe = found;
      next.baseUrl = found.baseUrl;
      next.kind = found.mode;
      next.discovered = true;
    } catch (error) {
      if (signal?.aborted) throw asFriendlyError(error);
      throw asFriendlyError(probeError || error);
    }
  } else if (!usable) {
    throw asFriendlyError(probeError || new ApiError('本地模型服务没有返回可用模型。', { code: 'probe' }));
  }

  if (!next.kind) next.kind = probe.mode || 'openai';
  if (!next.model) next.model = (probe.models || [])[0] || '';

  if (!next.model) {
    throw new ApiError(
      '本地服务已连接，但没有发现可用模型。请先在服务里加载一个模型，或到设置页手动填写模型名。',
      { code: 'no-model' },
    );
  }

  // One write for everything the probe/discovery learned, so concurrent updates
  // cannot clobber each other (a partial write previously lost the discovered URL).
  rememberLocal({ baseUrl: next.baseUrl, detected: next.kind, ...(config.model ? {} : { model: next.model }) });

  return next;
}

/**
 * Stream a chat completion from the active provider.
 *
 * @param {object} opts
 * @param {object} opts.settings
 * @param {Array<{role:string,content:string}>} opts.messages
 * @param {string} [opts.providerId]
 * @param {AbortSignal} [opts.signal]
 * @param {(d:{delta:string,text:string,reasoning?:boolean}) => void} [opts.onDelta]
 * @returns {Promise<{text:string, providerId:string, model:string, label:string, baseUrl:string, discovered:boolean}>}
 */
export async function runChat({ settings, messages, providerId, signal, onDelta }) {
  try {
    let config = resolveProviderConfig(settings, providerId);

    if (config.providerId === 'deepseek' && !config.apiKey) {
      // Out-of-the-box behaviour: without a cloud key, try a local runtime first.
      let localConfig = resolveProviderConfig(settings, 'local');
      let fallback = null;
      let fallbackError = null;
      try {
        fallback = await ensureLocalReady(localConfig, { signal, settings });
      } catch (error) {
        fallbackError = error;
      }
      if (!fallback || !fallback.model) {
        throw new ApiError(
          '还没有填写 DeepSeek API Key，也没有找到可用的本地模型。请二选一：到设置页填入 Key，或启动本地服务（Unsloth Studio 8888 / Ollama 11434 / LM Studio 1234）。',
          {
            code: 'no-key',
            hint: fallbackError?.hint || '设置页 → DeepSeek 云端 → API Key',
          },
        );
      }
      config = { ...fallback, label: '本地模型（自动）' };
    } else if (config.providerId === 'local') {
      config = await ensureLocalReady(config, { signal, settings });
    }

    const result = await streamChat({
      kind: config.kind,
      baseUrl: config.baseUrl,
      model: config.model,
      apiKey: config.apiKey,
      messages,
      temperature: config.temperature,
      signal,
      onDelta,
      stream: settings?.streaming !== false,
    });

    if (!String(result.text || '').trim()) {
      throw new ApiError('模型返回了空内容。请重试，或换一个模型。', { code: 'empty' });
    }

    return {
      text: result.text,
      providerId: config.providerId,
      model: result.model || config.model,
      label: config.label,
      baseUrl: config.baseUrl,
      discovered: Boolean(config.discovered),
    };
  } catch (err) {
    throw asFriendlyError(err);
  }
}

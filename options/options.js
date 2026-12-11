/**
 * Summarize It — Settings page (options/options.js)
 *
 * 纯 ES module，只依赖 lib/：settings.js、providers.js、util.js。
 * 所有导出名与 docs/CONTRACT.md 一致；本文件不使用任何构建步骤或第三方依赖。
 *
 * 契约假设（供 lead review，如与 lib 实现不符请反馈）：
 *  - getSettings()                 → 合并默认值后的 Settings 对象
 *  - saveSettings(patch)           → 深合并写入并返回 Settings（本页据此回填 baseline）
 *  - resetSettings()               → 恢复默认并返回 Settings
 *  - onSettingsChanged(cb)         → 返回 unsubscribe；cb 参数不依赖（本页回调里重新 getSettings）
 *  - PROVIDERS{deepseek,local}.{label,hint,defaultBaseUrl,defaultModel,knownModels}
 *      knownModels 兼容 string[] 与 {id,label}[] 两种形态
 *  - probeLocal(baseUrl, {signal}) → {mode:"ollama"|"openai", models:string[], baseUrl}
 *  - listModels(providerId, settings, {signal}) → string[]
 *  - settings.local.detected 是 lib/llm.js 维护的探测缓存：本页保存时原样保留，
 *    仅在 local.baseUrl 被修改时清空（见 buildPatch），避免多标签页互相覆盖。
 */

import {
  getSettings,
  saveSettings,
  resetSettings,
  onSettingsChanged,
} from '../lib/settings.js';
import { PROVIDERS, probeLocal, listModels } from '../lib/providers.js';
import { escapeHtml, clamp } from '../lib/util.js';

/* ==========================================================================
   常量
   ========================================================================== */

const NETWORK_TIMEOUT_MS = 12000;
const LOCAL_TEST_TIMEOUT_MS = 9000;
const LOCAL_LIST_TIMEOUT_MS = 8000;

const PROVIDER_FALLBACK = {
  deepseek: {
    id: 'deepseek',
    label: 'DeepSeek',
    hint: '官方 API',
    defaultBaseUrl: 'https://api.deepseek.com',
    defaultModel: 'deepseek-chat',
    knownModels: ['deepseek-chat', 'deepseek-reasoner'],
  },
  local: {
    id: 'local',
    label: '本地模型',
    hint: 'Ollama / OpenAI 兼容服务',
    defaultBaseUrl: 'http://127.0.0.1:11434',
    defaultModel: '',
    knownModels: [],
  },
};

const LOCAL_MODE_LABELS = {
  auto: '自动探测',
  ollama: 'Ollama 原生',
  openai: 'OpenAI 兼容',
};

const DETECTED_MODE_LABELS = {
  ollama: 'Ollama 原生 API',
  openai: 'OpenAI 兼容 API',
};

const MODEL_CONF = {
  deepseek: {
    selectId: 'ds-model',
    customId: 'ds-model-custom',
    modelPath: 'deepseek.model',
    allowEmpty: false,
  },
  local: {
    selectId: 'local-model',
    customId: 'local-model-custom',
    modelPath: 'local.model',
    allowEmpty: true,
  },
};

/** 有校验器的字段（错误只阻止该字段保存）。 */
const VALIDATORS = {
  'deepseek.baseUrl': validateHttpUrl,
  'deepseek.model': validateModelRequired,
  'local.baseUrl': validateHttpUrl,
  'chat.maxContextChars': validateMaxContext,
};

/** 校验错误的落点（label / 输入框 / aria-live 错误节点）。 */
const FIELD_CONF = {
  'deepseek.baseUrl': {
    label: 'DeepSeek Base URL',
    inputIds: ['ds-base'],
    errorId: 'err-deepseek-baseUrl',
  },
  'deepseek.model': {
    label: 'DeepSeek 模型',
    inputIds: ['ds-model', 'ds-model-custom'],
    errorId: 'err-deepseek-model',
  },
  'local.baseUrl': {
    label: '本地 Base URL',
    inputIds: ['local-base'],
    errorId: 'err-local-baseUrl',
  },
  'chat.maxContextChars': {
    label: '对话上下文上限',
    inputIds: ['chat-max-context'],
    errorId: 'err-chat-maxContextChars',
  },
};

const NUMBER_PATHS = new Set([
  'deepseek.temperature',
  'local.temperature',
  'chat.maxContextChars',
  'ui.dockHeight',
  'ui.readingSize',
]);

const TRIM_PATHS = [
  'deepseek.apiKey',
  'deepseek.baseUrl',
  'deepseek.model',
  'local.apiKey',
  'local.baseUrl',
  'local.model',
];

/** 保存成功后把 lib 返回的规范化值回填到 draft，避免“已保存但仍显示未保存”。 */
const UI_PATHS = [
  'activeProvider',
  'deepseek.apiKey',
  'deepseek.baseUrl',
  'deepseek.model',
  'deepseek.temperature',
  'local.baseUrl',
  'local.mode',
  'local.detected',
  'local.model',
  'local.apiKey',
  'local.temperature',
  'summary.length',
  'summary.language',
  'summary.format',
  'chat.maxContextChars',
  'chat.includePageContext',
  'ui.mode',
  'ui.theme',
  'ui.dockHeight',
  'streaming',
];

/* ==========================================================================
   状态
   ========================================================================== */

const state = {
  baseline: null, // 最近一次读取 / 保存的设置（服务器真相）
  draft: null, // 当前表单工作副本
  loading: true,
  saving: false,
  resetting: false,
  dirty: false,
  invalid: new Set(),
  testing: { deepseek: false, local: false },
  probe: { deepseek: null, local: null }, // {ok, count, mode}
  discovered: { deepseek: [], local: [] }, // 从 API / 本地探测补充的模型
  localAutoProbed: false,
  lastLocalSaveAt: 0,
  bound: false,
  toastTimer: 0,
  codeSeq: 0,
};

let resetConfirmOpen = false;
let settingsSubscribed = false;

/* ==========================================================================
   DOM 缓存
   ========================================================================== */

const els = {};

function byId(id) {
  return document.getElementById(id);
}

function cacheEls() {
  els.boot = byId('boot');
  els.bootText = byId('boot-text');
  els.bootRetry = byId('boot-retry');
  els.form = byId('settings-form');
  els.metaProvider = byId('meta-provider');
  els.metaSave = byId('meta-save');
  els.savebar = byId('savebar');
  els.savebarText = byId('savebar-text');
  els.saveBtn = byId('save-btn');
  els.saveBtnLabel = byId('save-btn-label');
  els.discardBtn = byId('discard-btn');
  els.toast = byId('toast');

  els.dsKey = byId('ds-key');
  els.dsKeyToggle = byId('ds-key-toggle');
  els.dsBase = byId('ds-base');
  els.dsModel = byId('ds-model');
  els.dsModelCustom = byId('ds-model-custom');
  els.dsModelRefresh = byId('ds-model-refresh');
  els.dsModelNote = byId('ds-model-note');
  els.dsTemp = byId('ds-temp');
  els.dsTempOut = byId('ds-temp-out');
  els.dsResult = byId('ds-result');

  els.localBase = byId('local-base');
  els.localModel = byId('local-model');
  els.localModelCustom = byId('local-model-custom');
  els.localModelRefresh = byId('local-model-refresh');
  els.localModelNote = byId('local-model-note');
  els.localKey = byId('local-key');
  els.localKeyToggle = byId('local-key-toggle');
  els.localTemp = byId('local-temp');
  els.localTempOut = byId('local-temp-out');
  els.localResult = byId('local-result');

  els.dockHeight = byId('dock-height');
  els.dockHeightOut = byId('dock-height-out');
  els.dockHeightField = byId('dock-height-field');
  els.dockDisabledNote = byId('dock-height-disabled');

  els.readingSize = byId('reading-size');
  els.readingSizeOut = byId('reading-size-out');
  els.typePreview = byId('type-preview');

  els.resetOpen = byId('reset-open');
  els.resetConfirm = byId('reset-confirm');
  els.resetCancel = byId('reset-cancel');
  els.resetConfirmBtn = byId('reset-confirm-btn');
  els.fixtureBtn = byId('open-fixture');

  els.connProviders = { deepseek: els.dsResult, local: els.localResult };
}

/* ==========================================================================
   小工具
   ========================================================================== */

function clone(value) {
  if (value === null || value === undefined) return value;
  return JSON.parse(JSON.stringify(value));
}

function getPath(object, path) {
  if (!object || typeof path !== 'string') return undefined;
  return path.split('.').reduce((value, key) => (value === null || value === undefined ? value : value[key]), object);
}

function setPath(object, path, value) {
  if (!object || typeof path !== 'string') return object;
  const keys = path.split('.');
  let cursor = object;
  for (let index = 0; index < keys.length - 1; index += 1) {
    const key = keys[index];
    if (cursor[key] === null || typeof cursor[key] !== 'object') cursor[key] = {};
    cursor = cursor[key];
  }
  cursor[keys[keys.length - 1]] = value;
  return object;
}

function sameValue(a, b) {
  if (a === b) return true;
  if (typeof a === 'number' && typeof b === 'number' && Number.isFinite(a) && Number.isFinite(b)) {
    return Math.abs(a - b) < 1e-9;
  }
  return String(a) === String(b);
}

function trimTrailingSlash(url) {
  return String(url || '').trim().replace(/\/+$/, '');
}

function hostOf(url) {
  try {
    const parsed = new URL(String(url || '').trim());
    return parsed.host;
  } catch (error) {
    return '';
  }
}

function friendlyMessage(error) {
  if (!error) return '未知错误';
  if (typeof error === 'string') return error;
  if (typeof error.friendly === 'string' && error.friendly.trim()) return error.friendly.trim();
  if (typeof error.message === 'string' && error.message.trim()) {
    return error.message.trim().replace(/^Error:\s*/i, '');
  }
  return '未知错误';
}

function prefersReducedMotion() {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function cssEscapeValue(value) {
  return String(value).replace(/["\\]/g, '\\$&');
}

/* ==========================================================================
   校验
   ========================================================================== */

function validateHttpUrl(value) {
  const text = String(value || '').trim();
  if (!text) return '请填写 Base URL';
  if (!/^https?:\/\//i.test(text)) return '必须以 http:// 或 https:// 开头';
  try {
    const parsed = new URL(text);
    if (!parsed.hostname) return '地址缺少主机名';
  } catch (error) {
    return '不是合法的 URL';
  }
  return '';
}

function validateModelRequired(value) {
  return String(value || '').trim() ? '' : '请选择或输入模型 ID';
}

function validateMaxContext(value) {
  const raw = String(value === null || value === undefined ? '' : value).trim();
  if (raw === '') return '请输入数字';
  const number = Number(raw);
  if (!Number.isFinite(number)) return '请输入数字';
  if (!Number.isInteger(number)) return '必须是整数';
  if (number < 4000 || number > 100000) return '必须在 4000–100000 之间';
  return '';
}

function validateField(path) {
  const validator = VALIDATORS[path];
  const message = validator ? validator(getPath(state.draft, path)) || '' : '';
  paintFieldError(path, message);
  return message;
}

function validateAllFields() {
  const invalidPaths = [];
  for (const path of Object.keys(VALIDATORS)) {
    const message = VALIDATORS[path](getPath(state.draft, path)) || '';
    paintFieldError(path, message);
    if (message) invalidPaths.push(path);
  }
  return invalidPaths;
}

function paintFieldError(path, message) {
  const conf = FIELD_CONF[path];
  if (message) state.invalid.add(path);
  else state.invalid.delete(path);

  if (!conf) {
    updateDirtyState();
    return;
  }

  const errorEl = byId(conf.errorId);
  const inputs = (conf.inputIds || []).map(byId).filter(Boolean);
  const fieldEl = errorEl ? errorEl.closest('.field') : null;

  if (message) {
    if (errorEl) {
      errorEl.textContent = message;
      errorEl.hidden = false;
    }
    for (const input of inputs) {
      input.setAttribute('aria-invalid', 'true');
      addDescribedBy(input, conf.errorId);
    }
    if (fieldEl) fieldEl.classList.add('is-invalid');
  } else {
    if (errorEl) {
      errorEl.hidden = true;
      errorEl.textContent = '';
    }
    for (const input of inputs) {
      input.removeAttribute('aria-invalid');
      removeDescribedBy(input, conf.errorId);
    }
    if (fieldEl) fieldEl.classList.remove('is-invalid');
  }
  updateDirtyState();
}

function clearAllFieldErrors() {
  for (const path of Object.keys(VALIDATORS)) paintFieldError(path, '');
  state.invalid.clear();
}

function addDescribedBy(element, id) {
  const ids = new Set((element.getAttribute('aria-describedby') || '').split(/\s+/).filter(Boolean));
  ids.add(id);
  element.setAttribute('aria-describedby', [...ids].join(' '));
}

function removeDescribedBy(element, id) {
  const ids = (element.getAttribute('aria-describedby') || '')
    .split(/\s+/)
    .filter(Boolean)
    .filter((entry) => entry !== id);
  if (ids.length) element.setAttribute('aria-describedby', ids.join(' '));
  else element.removeAttribute('aria-describedby');
}

/* ==========================================================================
   PROVIDERS 元数据 / 模型列表
   ========================================================================== */

function providerMeta(providerId) {
  const fallback = PROVIDER_FALLBACK[providerId] || {};
  let live = {};
  if (PROVIDERS && typeof PROVIDERS === 'object' && PROVIDERS[providerId]) {
    live = PROVIDERS[providerId];
  }
  const knownSource = Array.isArray(live.knownModels) && live.knownModels.length
    ? live.knownModels
    : fallback.knownModels;
  return {
    ...fallback,
    ...live,
    knownModels: normalizeModelList(knownSource),
  };
}

function normalizeModelList(list) {
  if (!Array.isArray(list)) return [];
  const result = [];
  const seen = new Set();
  for (const item of list) {
    let id = '';
    let label = '';
    if (typeof item === 'string') {
      id = item.trim();
      label = id;
    } else if (item && typeof item === 'object') {
      const rawId = typeof item.id === 'string' ? item.id : typeof item.name === 'string' ? item.name : '';
      if (!rawId.trim()) continue;
      id = rawId.trim();
      const rawLabel = typeof item.label === 'string' ? item.label.trim() : '';
      label = rawLabel || id;
    }
    if (!id || seen.has(id)) continue;
    seen.add(id);
    result.push({ id, label });
  }
  return result;
}

function mergeModelLists(first, second) {
  const map = new Map();
  for (const model of normalizeModelList(first)) map.set(model.id, model);
  for (const model of normalizeModelList(second)) {
    if (!map.has(model.id)) map.set(model.id, model);
  }
  return [...map.values()];
}

function mergedModels(providerId) {
  const map = new Map();
  for (const model of providerMeta(providerId).knownModels) map.set(model.id, model);
  for (const model of normalizeModelList(state.discovered[providerId])) {
    if (!map.has(model.id)) map.set(model.id, model);
  }
  return [...map.values()];
}

function modelValueFor(providerId) {
  if (!state.draft) return '';
  const conf = MODEL_CONF[providerId];
  return String(getPath(state.draft, conf.modelPath) || '').trim();
}

function setModelSelect(providerId, modelValue) {
  const conf = MODEL_CONF[providerId];
  const select = byId(conf.selectId);
  const custom = byId(conf.customId);
  if (!select) return;

  const current = modelValue === null || modelValue === undefined ? '' : String(modelValue).trim();
  const known = mergedModels(providerId);

  select.textContent = '';
  if (conf.allowEmpty) select.appendChild(new Option('自动 / 留空（交给面板选择）', ''));
  for (const model of known) {
    const label = model.label && model.label !== model.id ? `${model.id} — ${model.label}` : model.id;
    select.appendChild(new Option(label, model.id));
  }
  select.appendChild(new Option('自定义模型…', '__custom__'));

  const isKnown = current !== '' && known.some((model) => model.id === current);
  if (current === '' && conf.allowEmpty) {
    select.value = '';
    if (custom) {
      custom.hidden = true;
      custom.value = '';
    }
    return;
  }
  if (current !== '' && isKnown) {
    select.value = current;
    if (custom) {
      custom.hidden = true;
      custom.value = current;
    }
    return;
  }
  select.value = '__custom__';
  if (custom) {
    custom.hidden = false;
    custom.value = current;
  }
}

function setModelNote(providerId, text, tone) {
  const el = providerId === 'local' ? els.localModelNote : els.dsModelNote;
  if (!el) return;
  if (!text) {
    el.hidden = true;
    el.textContent = '';
    el.className = 'field__note';
    return;
  }
  el.hidden = false;
  el.textContent = text;
  el.className = 'field__note';
  if (tone === 'error') el.classList.add('is-error');
  else if (tone === 'warn') el.classList.add('is-warn');
}

/* ==========================================================================
   主题
   ========================================================================== */

function applyTheme() {
  const setting = (state.draft && state.draft.ui && state.draft.ui.theme) || 'auto';
  let theme = setting;
  if (setting !== 'light' && setting !== 'dark') {
    theme = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.colorScheme = theme;
}

/* ==========================================================================
   表单填充 / 派生渲染
   ========================================================================== */

function setControl(path, value) {
  const selector = `[data-path="${cssEscapeValue(path)}"]`;
  for (const element of document.querySelectorAll(selector)) {
    if (element.type === 'radio') {
      element.checked = String(element.value) === String(value);
    } else if (element.type === 'checkbox') {
      element.checked = Boolean(value);
    } else {
      element.value = value === null || value === undefined ? '' : String(value);
    }
  }
}

function fillForm() {
  if (!state.draft) return;
  const draft = state.draft;

  setControl('activeProvider', draft.activeProvider);
  setControl('summary.length', draft.summary && draft.summary.length);
  setControl('summary.language', draft.summary && draft.summary.language);
  setControl('summary.format', draft.summary && draft.summary.format);
  setControl('chat.maxContextChars', draft.chat && draft.chat.maxContextChars);
  setControl('chat.includePageContext', Boolean(draft.chat && draft.chat.includePageContext));
  setControl('streaming', Boolean(draft.streaming));
  setControl('ui.mode', draft.ui && draft.ui.mode);
  setControl('ui.theme', draft.ui && draft.ui.theme);
  setControl('ui.fontFamily', draft.ui && draft.ui.fontFamily);
  setControl('ui.readingSize', draft.ui && draft.ui.readingSize);
  setControl('ui.dockHeight', draft.ui && draft.ui.dockHeight);
  setControl('local.mode', draft.local && draft.local.mode);
  setControl('deepseek.temperature', draft.deepseek && draft.deepseek.temperature);
  setControl('local.temperature', draft.local && draft.local.temperature);

  if (els.dsKey) els.dsKey.value = (draft.deepseek && draft.deepseek.apiKey) || '';
  if (els.dsBase) els.dsBase.value = (draft.deepseek && draft.deepseek.baseUrl) || '';
  if (els.localBase) els.localBase.value = (draft.local && draft.local.baseUrl) || '';
  if (els.localKey) els.localKey.value = (draft.local && draft.local.apiKey) || '';

  setModelSelect('deepseek', draft.deepseek && draft.deepseek.model);
  setModelSelect('local', draft.local && draft.local.model);

  applyTheme();
  clearAllFieldErrors();
  syncRangeOutputs();
  syncTypePreview();
  syncDerivedState();
}

function syncRangeOutputs() {
  if (!state.draft) return;
  syncRangeOutput(els.dsTemp, els.dsTempOut, state.draft.deepseek && state.draft.deepseek.temperature, 0, 2, (value) => Number(value).toFixed(1));
  syncRangeOutput(els.localTemp, els.localTempOut, state.draft.local && state.draft.local.temperature, 0, 2, (value) => Number(value).toFixed(1));
  syncRangeOutput(els.dockHeight, els.dockHeightOut, state.draft.ui && state.draft.ui.dockHeight, 25, 85, (value) => `${Math.round(value)}%`);
  syncRangeOutput(els.readingSize, els.readingSizeOut, state.draft.ui && state.draft.ui.readingSize, 14, 24, (value) => `${Math.round(value)}px`);
}

/** 与面板共用同一套字体栈：优先本机霞鹜文楷，未安装时回退系统雅黑。 */
const TYPE_FONT_STACKS = {
  wenkai:
    '"LXGW WenKai Screen", "LXGW WenKai", "Microsoft YaHei", "PingFang SC", "Hiragino Sans GB", "Segoe UI", sans-serif',
  ink: 'Georgia, "Iowan Old Style", Cambria, "Songti SC", "SimSun", serif',
  system: '"Segoe UI Variable Text", "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif',
};

function syncTypePreview() {
  if (!els.typePreview) return;
  const ui = (state.draft && state.draft.ui) || {};
  const family = TYPE_FONT_STACKS[ui.fontFamily] || TYPE_FONT_STACKS.wenkai;
  const size = clamp(Number(ui.readingSize) || 17, 14, 24);
  els.typePreview.style.fontFamily = family;
  els.typePreview.style.fontSize = `${Math.round(size)}px`;
}

function syncRangeOutput(input, output, value, min, max, format) {
  if (!input) return;
  let number = Number(value);
  if (!Number.isFinite(number)) number = min;
  const clamped = clamp(number, min, max);
  if (document.activeElement !== input) input.value = String(clamped);
  const percent = max === min ? 0 : ((clamped - min) / (max - min)) * 100;
  input.style.setProperty('--fill', `${Math.max(0, Math.min(100, percent))}%`);
  if (output) output.textContent = format(clamped);
}

function syncDockControls() {
  if (!state.draft) return;
  const isBottom = state.draft.ui && state.draft.ui.mode === 'bottom';
  if (els.dockHeight) {
    els.dockHeight.disabled = !isBottom;
    els.dockHeight.setAttribute('aria-disabled', isBottom ? 'false' : 'true');
  }
  if (els.dockDisabledNote) els.dockDisabledNote.hidden = Boolean(isBottom);
  if (els.dockHeightField) els.dockHeightField.classList.toggle('is-disabled', !isBottom);
}

function setCardMeta(providerId, text) {
  const element = document.querySelector(`[data-card-meta="${providerId}"]`);
  if (element) element.textContent = text;
}

function updateCardStatus(providerId) {
  const element = document.querySelector(`[data-card-status="${providerId}"]`);
  if (!element) return;
  const info = cardStatus(providerId);
  element.textContent = info.text;
  element.dataset.state = info.state;
}

function cardStatus(providerId) {
  if (state.testing[providerId]) {
    return { text: providerId === 'local' ? '探测中' : '测试中', state: 'busy' };
  }
  const probe = state.probe[providerId];
  if (probe) {
    if (probe.ok) {
      if (providerId === 'local') {
        const count = Number(probe.count) || 0;
        return { text: `已连接 · ${count} 模型`, state: 'ok' };
      }
      return { text: '连接正常', state: 'ok' };
    }
    return { text: '连接失败', state: 'error' };
  }
  if (providerId === 'deepseek') {
    const deepseek = state.draft.deepseek || {};
    if (!String(deepseek.apiKey || '').trim()) return { text: '未配置密钥', state: 'warn' };
    return { text: '待测试', state: 'idle' };
  }
  const local = state.draft.local || {};
  if (validateHttpUrl(local.baseUrl)) return { text: '地址有误', state: 'error' };
  return { text: '待探测', state: 'idle' };
}

function syncProviderCards() {
  if (!state.draft) return;
  const active = state.draft.activeProvider === 'local' ? 'local' : 'deepseek';
  document.body.dataset.activeProvider = active;
  for (const card of document.querySelectorAll('[data-provider-card]')) {
    card.classList.toggle('is-active', card.dataset.providerCard === active);
  }
  const deepseek = state.draft.deepseek || {};
  const local = state.draft.local || {};
  setCardMeta('deepseek', `${hostOf(deepseek.baseUrl) || '未填写地址'} · ${deepseek.model || '未选择模型'}`);
  const localBits = [hostOf(local.baseUrl) || '未填写地址', LOCAL_MODE_LABELS[local.mode] || LOCAL_MODE_LABELS.auto];
  if (local.model) localBits.push(local.model);
  setCardMeta('local', localBits.join(' · '));
  updateCardStatus('deepseek');
  updateCardStatus('local');
}

function syncDerivedState() {
  if (!state.draft) {
    updateDirtyState();
    return;
  }
  if (els.metaProvider) {
    els.metaProvider.textContent = state.draft.activeProvider === 'local' ? '本地模型' : 'DeepSeek 云端';
  }
  syncProviderCards();
  syncRangeOutputs();
  syncTypePreview();
  syncDockControls();
  updateDirtyState();
}

function updateDirtyState() {
  if (!els.savebar) return;
  if (!state.draft || !state.baseline) {
    els.savebar.classList.remove('is-open');
    els.savebar.inert = true;
    return;
  }

  const dirty = JSON.stringify(state.draft) !== JSON.stringify(state.baseline);
  state.dirty = dirty;
  document.body.classList.toggle('is-dirty', dirty);
  document.body.classList.toggle('is-invalid', state.invalid.size > 0);

  if (els.metaSave) {
    els.metaSave.textContent = state.saving ? '保存中' : dirty ? '未保存' : '已保存';
    els.metaSave.dataset.state = state.saving ? 'saving' : dirty ? 'dirty' : 'saved';
  }

  const visible = dirty || state.saving;
  els.savebar.classList.toggle('is-open', visible);
  els.savebar.inert = !visible;

  if (els.savebarText) {
    if (state.saving) {
      els.savebarText.textContent = '正在保存…';
    } else if (state.invalid.size > 0) {
      els.savebarText.textContent = `有未保存的更改 · ${state.invalid.size} 项校验未通过`;
    } else {
      els.savebarText.textContent = '有未保存的更改';
    }
  }
  if (els.saveBtn) els.saveBtn.disabled = state.saving || state.loading || !dirty;
  if (els.saveBtnLabel) els.saveBtnLabel.textContent = state.saving ? '保存中…' : '保存设置';
  if (els.discardBtn) els.discardBtn.disabled = state.saving || !dirty;
}

/* ==========================================================================
   输入处理
   ========================================================================== */

function readElValue(element, path) {
  if (element.type === 'checkbox') return element.checked;
  if (element.type === 'radio') return element.value;
  if (NUMBER_PATHS.has(path)) {
    const raw = String(element.value || '').trim();
    return raw === '' ? '' : Number(raw);
  }
  return element.value;
}

function commitControl(element) {
  if (!state.draft) return;
  const path = element.dataset.path;
  if (!path) return;
  const nextValue = readElValue(element, path);
  const previous = getPath(state.draft, path);
  setPath(state.draft, path, nextValue);
  const changed = !sameValue(previous, nextValue);

  if (changed) afterDraftChange(path);
  if (changed && VALIDATORS[path] && state.invalid.has(path)) validateField(path);
  syncDerivedState();
}

function afterDraftChange(path) {
  if (!state.draft) return;
  if (path.startsWith('deepseek.')) {
    if (path === 'deepseek.baseUrl' || path === 'deepseek.apiKey') {
      state.probe.deepseek = null;
      renderConn('deepseek', null);
      if (path === 'deepseek.apiKey') setModelNote('deepseek', '');
    }
    return;
  }
  if (path.startsWith('local.')) {
    state.probe.local = null;
    if (path === 'local.baseUrl') {
      state.discovered.local = [];
      setModelSelect('local', state.draft.local.model);
      renderConn('local', null);
      setModelNote('local', '');
    }
    if (path === 'local.mode') renderConn('local', null);
    return;
  }
  if (path === 'ui.theme') applyTheme();
}

function onFormInput(event) {
  const target = event.target;
  if (!(target instanceof Element)) return;
  const element = target.closest('[data-path]');
  if (!element) return;
  if (element.type === 'radio' || element.type === 'checkbox' || element.tagName === 'SELECT') return;
  commitControl(element);
}

function onFormChange(event) {
  const target = event.target;
  if (!(target instanceof Element)) return;
  const element = target.closest('[data-path]');
  if (!element) return;
  if (element.type !== 'radio' && element.type !== 'checkbox' && element.tagName !== 'SELECT') return;
  commitControl(element);
}

function onFormFocusOut(event) {
  const target = event.target;
  if (!(target instanceof Element)) return;
  const element = target.closest('[data-path]');
  if (!element) return;
  if (VALIDATORS[element.dataset.path]) validateField(element.dataset.path);
}

/* ==========================================================================
   保存 / 撤销 / 恢复默认
   ========================================================================== */

function settingsForLib() {
  const snapshot = clone(state.draft || {});
  for (const path of TRIM_PATHS) {
    const value = getPath(snapshot, path);
    if (typeof value === 'string') setPath(snapshot, path, value.trim());
  }
  return snapshot;
}

function buildPatch(invalidPaths) {
  const patch = clone(state.draft);
  for (const path of invalidPaths) {
    const fallback = state.baseline ? getPath(state.baseline, path) : getPath(state.draft, path);
    setPath(patch, path, clone(fallback));
  }
  for (const path of TRIM_PATHS) {
    const value = getPath(patch, path);
    if (typeof value === 'string') setPath(patch, path, value.trim());
  }
  // local.detected 是 lib/llm.js 的探测缓存：端点没变就保留最新值（从 patch 中移除，
  // 让 saveSettings 的深层合并保留存储中的值）；端点变了才清空，避免用错的 wire format。
  if (patch.local && typeof patch.local === 'object') {
    const draftBase = String(getPath(state.draft, 'local.baseUrl') || '').trim();
    const savedBase = String(getPath(state.baseline, 'local.baseUrl') || '').trim();
    if (draftBase !== savedBase) setPath(patch, 'local.detected', '');
    else delete patch.local.detected;
  }
  const numbers = [
    ['deepseek.temperature', 0.3, 1],
    ['local.temperature', 0.3, 1],
    ['chat.maxContextChars', 24000, 0],
    ['ui.dockHeight', 42, 0],
  ];
  for (const [path, fallback, digits] of numbers) {
    let value = Number(getPath(patch, path));
    if (!Number.isFinite(value)) value = Number(getPath(state.baseline, path));
    if (!Number.isFinite(value)) value = fallback;
    const factor = digits ? 10 : 1;
    value = Math.round(value * factor) / factor;
    setPath(patch, path, value);
  }
  return patch;
}

async function saveAll() {
  if (!state.draft || !state.baseline || state.loading || state.saving) return;
  if (!state.dirty) {
    showToast('没有需要保存的更改', 'warn');
    return;
  }

  const invalidPaths = validateAllFields();
  const patch = buildPatch(invalidPaths);
  state.saving = true;
  syncDerivedState();

  try {
    const saved = await saveSettings(patch);
    state.lastLocalSaveAt = Date.now();
    const savedData = saved && typeof saved === 'object' ? saved : patch;
    state.baseline = clone(savedData);
    for (const path of UI_PATHS) {
      if (invalidPaths.includes(path)) continue;
      const value = getPath(state.baseline, path);
      if (value !== undefined) setPath(state.draft, path, clone(value));
    }
    state.saving = false;
    syncDerivedState();
    if (invalidPaths.length) {
      const labels = invalidPaths
        .map((path) => (FIELD_CONF[path] && FIELD_CONF[path].label) || path)
        .join('、');
      showToast(`已保存其余设置；${invalidPaths.length} 项未通过校验：${labels}`, 'warn');
    } else {
      showToast('设置已保存', 'ok');
    }
  } catch (error) {
    state.saving = false;
    syncDerivedState();
    showToast(`保存失败：${friendlyMessage(error)}`, 'error');
  }
}

function discardChanges() {
  if (!state.baseline || !state.dirty || state.saving) return;
  state.draft = clone(state.baseline);
  state.invalid.clear();
  state.probe = { deepseek: null, local: null };
  renderConn('deepseek', null);
  renderConn('local', null);
  setModelNote('deepseek', '');
  setModelNote('local', '');
  fillForm();
  syncDerivedState();
  showToast('已撤销未保存的更改', 'ok');
}

function openResetConfirm() {
  if (!els.resetConfirm) return;
  resetConfirmOpen = true;
  els.resetConfirm.hidden = false;
  if (els.resetOpen) els.resetOpen.setAttribute('aria-expanded', 'true');
  if (els.resetConfirmBtn) els.resetConfirmBtn.focus();
}

function closeResetConfirm(restoreFocus) {
  if (!els.resetConfirm) return;
  resetConfirmOpen = false;
  els.resetConfirm.hidden = true;
  if (els.resetOpen) els.resetOpen.setAttribute('aria-expanded', 'false');
  if (restoreFocus && els.resetOpen) els.resetOpen.focus();
}

async function performReset() {
  if (state.saving || state.resetting) return;
  state.resetting = true;
  if (els.resetConfirmBtn) els.resetConfirmBtn.disabled = true;
  try {
    const fresh = await resetSettings();
    if (!fresh || typeof fresh !== 'object') throw new Error('重置后未返回设置数据');
    state.baseline = clone(fresh);
    state.draft = clone(fresh);
    state.probe = { deepseek: null, local: null };
    state.discovered = { deepseek: [], local: [] };
    state.invalid.clear();
    state.lastLocalSaveAt = Date.now();
    state.localAutoProbed = false;
    closeResetConfirm(true);
    fillForm();
    renderConn('deepseek', null);
    renderConn('local', null);
    setModelNote('deepseek', '');
    setModelNote('local', '');
    syncDerivedState();
    showToast('已恢复默认设置', 'ok');
    maybeAutoProbeLocal();
  } catch (error) {
    showToast(`恢复默认失败：${friendlyMessage(error)}`, 'error');
  } finally {
    state.resetting = false;
    if (els.resetConfirmBtn) els.resetConfirmBtn.disabled = false;
  }
}

/* ==========================================================================
   网络探测（测试连接）
   ========================================================================== */

async function requestJson(url, options = {}) {
  const apiKey = options.apiKey || '';
  const method = options.method || 'GET';
  const timeoutMs = options.timeoutMs || NETWORK_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  const headers = { Accept: 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  let payload;
  if (options.body !== undefined && options.body !== null) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(options.body);
  }
  try {
    const response = await fetch(url, {
      method,
      headers,
      body: payload,
      signal: controller.signal,
      cache: 'no-store',
      credentials: 'omit',
    });
    const text = await response.text().catch(() => '');
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch (error) {
      json = null;
    }
    return { ok: true, url, status: response.status, json, text };
  } catch (error) {
    const timedOut = controller.signal.aborted;
    return {
      ok: false,
      url,
      error: timedOut ? 'timeout' : 'network',
      detail: error instanceof Error ? error.message : String(error),
    };
  } finally {
    window.clearTimeout(timer);
  }
}

async function callWithTimeout(factory, timeoutMs) {
  const controller = new AbortController();
  let timer = 0;
  const timeout = new Promise((resolve, reject) => {
    timer = window.setTimeout(() => {
      controller.abort();
      const error = new Error('请求超时');
      error.code = 'timeout';
      reject(error);
    }, timeoutMs);
  });
  try {
    return await Promise.race([factory(controller.signal), timeout]);
  } finally {
    window.clearTimeout(timer);
  }
}

function apiCandidates(baseUrl, suffix) {
  const base = trimTrailingSlash(baseUrl);
  const candidates = [];
  if (/\/v1$/i.test(base)) {
    candidates.push(`${base}${suffix}`);
    candidates.push(`${base.replace(/\/v1$/i, '')}${suffix}`);
  } else {
    candidates.push(`${base}/v1${suffix}`);
    candidates.push(`${base}${suffix}`);
  }
  return [...new Set(candidates)];
}

function extractModelIds(json) {
  const result = [];
  const push = (item) => {
    if (typeof item === 'string') {
      const id = item.trim();
      if (id && !result.includes(id)) result.push(id);
      return;
    }
    if (item && typeof item === 'object') {
      const rawId = item.id || item.name || item.model;
      if (typeof rawId === 'string' && rawId.trim() && !result.includes(rawId.trim())) {
        result.push(rawId.trim());
      }
    }
  };
  if (!json) return result;
  const list = Array.isArray(json.data)
    ? json.data
    : Array.isArray(json.models)
      ? json.models
      : Array.isArray(json)
        ? json
        : [];
  list.forEach(push);
  return result;
}

function extractServerMessage(attempt) {
  if (!attempt) return '';
  const json = attempt.json;
  if (json && typeof json === 'object') {
    if (typeof json.error === 'string') return json.error;
    if (json.error && typeof json.error.message === 'string') return json.error.message;
    if (typeof json.message === 'string') return json.message;
    if (typeof json.detail === 'string') return json.detail;
  }
  const raw = String(attempt.text || '').replace(/\s+/g, ' ').trim();
  return raw ? raw.slice(0, 240) : '';
}

function normalizeDetectedMode(mode) {
  return mode === 'ollama' || mode === 'openai' ? mode : null;
}

function corsCommands() {
  return [
    { label: 'OLLAMA · WINDOWS', value: 'setx OLLAMA_ORIGINS "chrome-extension://*"' },
    { label: 'OLLAMA · MACOS / LINUX', value: 'export OLLAMA_ORIGINS="chrome-extension://*"' },
    { label: 'VLLM', value: 'vllm serve <model> --allowed-origins "*"' },
    { label: 'LLAMA.CPP', value: 'llama-server -m <model.gguf> --cors' },
  ];
}

/* ---------- DeepSeek ---------- */

async function probeDeepseekConnection(base, apiKey) {
  const attempts = [];
  for (const url of apiCandidates(base, '/models')) {
    const attempt = await requestJson(url, { apiKey });
    attempts.push(attempt);
    if (!attempt.ok) return { phase: 'models', attempts, failure: attempt };
    if (attempt.status === 404) continue;
    return { phase: 'models', attempts, response: attempt };
  }

  const model = modelValueFor('deepseek') || providerMeta('deepseek').defaultModel || 'deepseek-chat';
  for (const url of apiCandidates(base, '/chat/completions')) {
    const attempt = await requestJson(url, {
      apiKey,
      method: 'POST',
      timeoutMs: 15000,
      body: {
        model,
        messages: [{ role: 'user', content: 'ping' }],
        max_tokens: 1,
        temperature: 0,
        stream: false,
      },
    });
    attempts.push(attempt);
    if (!attempt.ok) return { phase: 'chat', attempts, failure: attempt, modelUsed: model };
    if (attempt.status === 404) continue;
    return { phase: 'chat', attempts, response: attempt, modelUsed: model };
  }
  return { phase: 'chat', attempts, noEndpoint: true, modelUsed: model };
}

function interpretDeepseekProbe(probe) {
  const urls = probe.attempts.map((attempt) => attempt.url);
  const finalUrl = urls[urls.length - 1] || '';

  if (probe.failure) {
    const failure = probe.failure;
    const target = failure.url || finalUrl;
    if (failure.error === 'timeout') {
      return {
        state: 'error',
        title: '连接超时',
        body: `请求 ${target} 在超时时间内没有响应。`,
        advice: ['检查网络代理或 VPN 是否拦截了 api.deepseek.com。', '稍后重试，或改用本地模型。'],
        detail: target,
      };
    }
    return {
      state: 'error',
      title: '无法连接到服务器',
      body: '浏览器没有完成这次请求：可能是断网、代理拦截或域名不可达。',
      advice: [
        '检查网络与代理设置，确认可以访问 Base URL。',
        '若使用自建中转服务，确认其 HTTPS 证书有效且服务在线。',
        '扩展已声明 host_permissions，此错误通常不是 CORS 导致的。',
      ],
      detail: [failure.detail, target].filter(Boolean).join(' · '),
    };
  }

  if (probe.noEndpoint) {
    return {
      state: 'error',
      title: '端点不存在（404）',
      body: '在填写的 Base URL 下没有找到模型列表或对话接口。',
      advice: [
        'DeepSeek 官方 Base URL 为 https://api.deepseek.com（可带或省略 /v1）。',
        '如果使用中转服务，确认它兼容 OpenAI Chat Completions 接口。',
      ],
      detail: urls.join(' → '),
    };
  }

  const response = probe.response || {};
  const status = Number(response.status) || 0;
  const serverMessage = extractServerMessage(response);

  if (status >= 200 && status < 300) {
    const models = normalizeModelList(extractModelIds(response.json));
    const selected = modelValueFor('deepseek');
    const advice = [];
    let severity = 'ok';
    if (probe.phase === 'models' && models.length && selected && !models.some((model) => model.id === selected)) {
      severity = 'warn';
      advice.push(`当前选择的「${selected}」不在服务返回的模型列表中，请确认模型 ID 是否正确。`);
    }
    if (probe.phase === 'chat') {
      advice.push(`模型列表端点不可用，已改用 ${probe.modelUsed || selected} 发送一次最小对话请求验证鉴权。`);
    }
    return {
      state: severity,
      title: probe.phase === 'chat' ? '连接成功（对话端点）' : '连接成功',
      body: probe.phase === 'models'
        ? `鉴权有效，读取到 ${models.length} 个模型。`
        : '对话端点响应正常，API Key 有效。',
      advice,
      detail: finalUrl,
    };
  }

  const detail = [
    status ? `HTTP ${status}` : '',
    finalUrl,
    serverMessage,
  ].filter(Boolean).join(' · ');

  switch (status) {
    case 401:
      return {
        state: 'error',
        title: 'API Key 无效（401）',
        body: 'DeepSeek 拒绝了这次请求：Key 无效、已过期或被删除。',
        advice: [
          '确认 Key 以 sk- 开头、没有多余空格，且已完整粘贴。',
          '到 platform.deepseek.com → API Keys 重新创建密钥。',
          '如果使用中转服务，确认它的鉴权方式与官方一致。',
        ],
        detail,
      };
    case 402:
      return {
        state: 'error',
        title: '账户余额不足（402）',
        body: 'Key 有效，但 DeepSeek 账户余额不足，无法完成请求。',
        advice: [
          '在 platform.deepseek.com 充值或查看用量账单。',
          '也可以临时切换到本地模型继续使用。',
        ],
        detail,
      };
    case 403:
      return {
        state: 'error',
        title: '无权访问（403）',
        body: '账号或 Key 没有访问该接口的权限。',
        advice: [
          '确认 Key 属于可用的 DeepSeek 账号。',
          '如果使用代理/中转，检查它的访问策略。',
        ],
        detail,
      };
    case 429:
      return {
        state: 'error',
        title: '请求过于频繁（429）',
        body: '触发了 DeepSeek 的限流。',
        advice: ['稍等几十秒再重试。', '检查是否有其他程序共用同一个 Key。'],
        detail,
      };
    default:
      if (status >= 500) {
        return {
          state: 'error',
          title: `DeepSeek 服务端错误（${status}）`,
          body: '请求到达了服务端，但服务端处理失败。',
          advice: ['稍后重试。', '查看 status.deepseek.com 是否有故障公告。'],
          detail,
        };
      }
      return {
        state: 'error',
        title: status ? `请求被拒绝（${status}）` : '请求失败',
        body: '服务返回了非成功响应。',
        advice: serverMessage
          ? [`服务端说明：${serverMessage}`, '检查 Base URL、模型名与账户状态。']
          : ['检查 Base URL、模型名与账户状态。'],
        detail,
      };
  }
}

async function testDeepseekConnection() {
  if (!state.draft || state.testing.deepseek) return;
  const base = String(state.draft.deepseek.baseUrl || '').trim();
  const apiKey = String(state.draft.deepseek.apiKey || '').trim();
  const urlError = validateHttpUrl(base);

  if (urlError) {
    paintFieldError('deepseek.baseUrl', urlError);
    renderConn('deepseek', {
      state: 'error',
      title: 'Base URL 不正确',
      body: '请先填写以 http(s):// 开头的 Base URL，例如 https://api.deepseek.com。',
      advice: ['测试会请求 {Base URL}/v1/models 来验证密钥。'],
    });
    focusField('ds-base');
    return;
  }
  if (!apiKey) {
    renderConn('deepseek', {
      state: 'warn',
      title: '尚未填写 API Key',
      body: 'DeepSeek 云端需要 API Key。密钥可在 platform.deepseek.com 的「API Keys」页面创建。',
      advice: ['把以 sk- 开头的一整串密钥粘贴到上方「API 密钥」。', '密钥仅保存在本机 chrome.storage.local。'],
    });
    focusField('ds-key');
    return;
  }

  setTesting('deepseek', true);
  const pendingUrl = apiCandidates(base, '/models')[0];
  renderConn('deepseek', {
    state: 'pending',
    title: '正在连接 DeepSeek…',
    body: '先请求模型列表验证鉴权；若模型端点返回 404，会回退到一次 1 token 的最小对话请求。',
    detail: `GET ${pendingUrl}`,
  });

  try {
    const probe = await probeDeepseekConnection(base, apiKey);
    const result = interpretDeepseekProbe(probe);
    let count = 0;
    if (result.state !== 'error' && probe.phase === 'models' && probe.response) {
      const models = normalizeModelList(extractModelIds(probe.response.json));
      count = models.length;
      if (models.length) {
        state.discovered.deepseek = mergeModelLists(state.discovered.deepseek, models);
        setModelSelect('deepseek', state.draft.deepseek.model);
        setModelNote('deepseek', `已从 API 获取 ${models.length} 个可用模型。`, 'ok');
      }
    }
    state.probe.deepseek = result.state === 'error' ? { ok: false } : { ok: true, count };
    renderConn('deepseek', result);
  } catch (error) {
    state.probe.deepseek = { ok: false };
    renderConn('deepseek', {
      state: 'error',
      title: '测试过程出错',
      body: '测试请求没有正常完成，请稍后重试。',
      detail: friendlyMessage(error),
    });
  } finally {
    setTesting('deepseek', false);
    syncDerivedState();
  }
}

async function refreshDeepseekModels() {
  if (!state.draft) return;
  const base = String(state.draft.deepseek.baseUrl || '').trim();
  const urlError = validateHttpUrl(base);
  if (urlError) {
    paintFieldError('deepseek.baseUrl', urlError);
    showToast('请先填写有效的 Base URL', 'warn');
    focusField('ds-base');
    return;
  }
  if (!String(state.draft.deepseek.apiKey || '').trim()) {
    showToast('填写 API Key 后才能从 API 获取模型列表', 'warn');
    focusField('ds-key');
    return;
  }

  setButtonBusy(els.dsModelRefresh, true, '获取中…');
  setModelNote('deepseek', '正在从 DeepSeek API 获取模型列表…', '');
  try {
    const ids = await callWithTimeout(
      (signal) => listModels('deepseek', settingsForLib(), { signal }),
      12000,
    );
    const models = normalizeModelList(ids);
    if (!models.length) {
      setModelNote('deepseek', 'API 未返回模型列表，可手动选择或使用自定义模型。', 'warn');
      return;
    }
    state.discovered.deepseek = mergeModelLists(state.discovered.deepseek, models);
    setModelSelect('deepseek', state.draft.deepseek.model);
    setModelNote('deepseek', `已获取 ${models.length} 个可用模型。`, 'ok');
    showToast(`已获取 ${models.length} 个 DeepSeek 模型`, 'ok');
  } catch (error) {
    setModelNote('deepseek', `获取模型列表失败：${friendlyMessage(error)}`, 'error');
  } finally {
    setButtonBusy(els.dsModelRefresh, false);
  }
}

/* ---------- Local ---------- */

function applyLocalProbeResult(models, detectedMode) {
  const list = normalizeModelList(models);
  state.discovered.local = mergeModelLists(state.discovered.local, list);

  let autoFilled = '';
  const current = String((state.draft.local && state.draft.local.model) || '');
  if (!current && list.length) {
    state.draft.local.model = list[0].id;
    autoFilled = list[0].id;
  }
  setModelSelect('local', state.draft.local.model);

  if (list.length) {
    const modeText = detectedMode ? `（${DETECTED_MODE_LABELS[detectedMode]}）` : '';
    setModelNote(
      'local',
      `已探测到 ${list.length} 个本地模型${modeText}${autoFilled ? `；自动选中「${autoFilled}」（保存后生效）` : ''}。`,
      'ok',
    );
  } else {
    setModelNote('local', '服务可用，但没有返回模型列表；请确认已拉取模型（Ollama 可运行 ollama pull <模型名>）。', 'warn');
  }
  syncDerivedState();
  return { list, autoFilled };
}

function localSuccessResult(models, detectedMode, autoFilled, detailUrl) {
  const list = normalizeModelList(models);
  const modeText = detectedMode ? DETECTED_MODE_LABELS[detectedMode] : '本地服务';
  const advice = [];
  let severity = 'ok';

  const selectedMode = state.draft.local.mode;
  if (detectedMode && selectedMode !== 'auto' && selectedMode !== detectedMode) {
    severity = 'warn';
    advice.push(
      `接口模式选中了「${LOCAL_MODE_LABELS[selectedMode]}」，但探测结果更像「${DETECTED_MODE_LABELS[detectedMode]}」；建议改成「自动探测」。`,
    );
  }

  return {
    state: severity,
    title: '连接成功：本地服务可用',
    body: list.length
      ? `服务可用，探测到 ${list.length} 个模型（${modeText}）。`
      : '服务响应正常，但没有返回模型列表；请确认本地已拉取 / 加载模型。',
    advice,
    detail: detailUrl,
    footnote: autoFilled ? `已将模型下拉自动选为「${autoFilled}」，保存设置后生效。` : '',
  };
}

async function diagnoseLocal(base, apiKey, preferredMode) {
  const endpoints = [];
  const trimmed = trimTrailingSlash(base);
  if (preferredMode !== 'openai') endpoints.push({ mode: 'ollama', url: `${trimmed}/api/tags` });
  if (preferredMode !== 'ollama') endpoints.push({ mode: 'openai', url: apiCandidates(base, '/models')[0] });

  const results = [];
  for (const endpoint of endpoints) {
    const attempt = await requestJson(endpoint.url, { apiKey: apiKey || '', timeoutMs: 6000 });
    results.push({ ...endpoint, ...attempt });
    if (!attempt.ok) {
      return { kind: attempt.error, url: endpoint.url, results, detail: attempt.detail };
    }
    if (attempt.status >= 200 && attempt.status < 300) {
      return {
        kind: 'ok',
        mode: endpoint.mode,
        url: endpoint.url,
        models: extractModelIds(attempt.json),
        results,
      };
    }
  }
  if (!results.length) return { kind: 'http', status: 0, url: trimmed, results };
  const notFoundOnly = results.every((entry) => entry.status === 404);
  const chosen = notFoundOnly ? results[results.length - 1] : results.find((entry) => entry.status !== 404);
  return {
    kind: 'http',
    status: chosen.status,
    url: chosen.url,
    modes: results.map((entry) => entry.mode),
    serverMessage: extractServerMessage(chosen),
    results,
  };
}

function interpretLocalFailure(diagnosis, base, preferredMode, probeFailure) {
  const rawFailure = probeFailure ? friendlyMessage(probeFailure) : '';
  const serverMessage = diagnosis.serverMessage || '';
  const detailParts = [diagnosis.url || base, serverMessage, rawFailure].filter(Boolean);
  const detail = [...new Set(detailParts)].join(' · ');
  const modeHint = preferredMode === 'auto'
    ? '如果拿不准接口类型，可先把「接口模式」改成 Ollama 原生或 OpenAI 兼容再重试。'
    : '';

  if (diagnosis.kind === 'timeout') {
    return {
      state: 'error',
      title: '探测超时',
      body: `本地服务在超时时间内没有响应（${base}）。`,
      advice: ['确认服务已启动并监听该端口。', 'Ollama 在 CPU 上冷启动可能较慢，稍等几秒再试。', '使用 OpenAI 兼容服务时，确认 Base URL 指向正确的端口。'],
      commands: corsCommands(),
      detail,
    };
  }

  if (diagnosis.kind === 'network') {
    return {
      state: 'error',
      title: '无法访问本地服务',
      body: `请求 ${base} 没有返回响应：服务可能没有启动，或浏览器 / 服务端拒绝了跨域请求。`,
      advice: [
        '确认本地服务已启动（例如终端运行 ollama list；或 curl 该地址验证）。',
        'Ollama 需要允许扩展来源：设置 OLLAMA_ORIGINS 后必须重启服务（命令见下）。',
        '确认 Base URL 的协议、端口与路径正确，例如 http://127.0.0.1:11434。',
      ],
      commands: corsCommands(),
      detail,
    };
  }

  const status = Number(diagnosis.status) || 0;
  const httpDetail = [status ? `HTTP ${status}` : '', diagnosis.url || '', serverMessage].filter(Boolean).join(' · ');

  if (status === 401) {
    return {
      state: 'error',
      title: '需要鉴权（401）',
      body: '本地服务要求 API Key，但当前没有提供或密钥不正确。',
      advice: [
        '在「API 密钥」填入服务端配置的密钥（例如 vLLM 的 --api-key），或关闭服务的鉴权。',
        'Ollama 默认不需要密钥，通常留空即可。',
      ],
      detail: httpDetail,
    };
  }

  if (status === 403) {
    const probablyOllamaOrigin = preferredMode !== 'openai';
    if (probablyOllamaOrigin) {
      return {
        state: 'error',
        title: '本地服务拒绝了扩展来源（403）',
        body: '服务端口可访问，但校验了请求的 Origin 头并拒绝来自 chrome-extension:// 的请求。',
        advice: [
          '按下方命令允许扩展来源，然后重启服务（Ollama 必须重启才会读取新的 OLLAMA_ORIGINS）。',
          '如果已经设置过，确认是在启动 Ollama 的那个环境里生效。',
        ],
        commands: corsCommands(),
        detail: httpDetail,
      };
    }
    return {
      state: 'error',
      title: '无权访问（403）',
      body: '服务拒绝了这次请求。',
      advice: ['检查服务端 CORS 白名单是否允许 chrome-extension:// 来源。', '检查 API Key 权限与服务端日志。'],
      commands: corsCommands(),
      detail: httpDetail,
    };
  }

  if (status === 404) {
    const advice = [
      'Ollama 默认地址 http://127.0.0.1:11434，模型列表端点为 /api/tags。',
      'vLLM / LM Studio 的 OpenAI 兼容端点通常以 /v1 结尾，可把 Base URL 设为 http://127.0.0.1:8000/v1。',
      'llama.cpp server 默认端口 8080，可用 --host / --port 指定。',
    ];
    if (modeHint) advice.push(modeHint);
    return {
      state: 'error',
      title: '端点不存在（404）',
      body: '端口可以访问，但没有找到 Ollama（/api/tags）或 OpenAI 兼容（/v1/models）端点。',
      advice,
      detail: httpDetail,
    };
  }

  if (status === 429) {
    return {
      state: 'error',
      title: '请求过于频繁（429）',
      body: '本地服务触发了限流。',
      advice: ['稍后重试。', '检查服务端的并发 / 速率限制配置。'],
      detail: httpDetail,
    };
  }

  if (status >= 500) {
    return {
      state: 'error',
      title: `本地服务内部错误（${status}）`,
      body: '请求到达了本地服务，但服务端处理失败。',
      advice: ['查看本地服务终端日志中的报错。', '确认模型文件完整且已成功加载。'],
      detail: httpDetail,
    };
  }

  const advice = ['确认 Base URL 与接口模式匹配。', '查看本地服务日志以定位原因。'];
  if (serverMessage) advice.unshift(`服务端说明：${serverMessage}`);
  if (modeHint) advice.push(modeHint);
  return {
    state: 'error',
    title: status ? `连接失败（${status}）` : '连接失败',
    body: '本地服务返回了意料之外的响应。',
    advice,
    detail: httpDetail || rawFailure,
  };
}

async function testLocalConnection() {
  if (!state.draft || state.testing.local) return;
  const base = String(state.draft.local.baseUrl || '').trim();
  const urlError = validateHttpUrl(base);
  if (urlError) {
    paintFieldError('local.baseUrl', urlError);
    renderConn('local', {
      state: 'error',
      title: 'Base URL 不正确',
      body: '请填写本地服务地址，例如 http://127.0.0.1:11434。',
      advice: ['Base URL 必须以 http:// 或 https:// 开头。'],
    });
    focusField('local-base');
    return;
  }

  const preferredMode = state.draft.local.mode || 'auto';
  const apiKey = String(state.draft.local.apiKey || '').trim();

  setTesting('local', true);
  renderConn('local', {
    state: 'pending',
    title: '正在探测本地服务…',
    body: '依次尝试 Ollama 的 /api/tags 与 OpenAI 兼容的 /v1/models；成功后自动填充模型下拉。',
    detail: base,
  });

  try {
    let models = [];
    let detectedMode = null;
    let detailUrl = base;
    let probeFailure = null;
    let probe = null;

    try {
      probe = await callWithTimeout((signal) => probeLocal(base, { signal }), LOCAL_TEST_TIMEOUT_MS);
      models = normalizeModelList(probe && probe.models);
      detectedMode = normalizeDetectedMode(probe && probe.mode);
    } catch (error) {
      probeFailure = error;
    }

    if (!probe) {
      try {
        const ids = await callWithTimeout(
          (signal) => listModels('local', settingsForLib(), { signal }),
          LOCAL_LIST_TIMEOUT_MS,
        );
        const listed = normalizeModelList(ids);
        if (listed.length) {
          models = listed;
          detailUrl = `${base}（listModels 回退）`;
          probeFailure = null;
        }
      } catch (error) {
        /* 保留最初的 probe 失败原因 */
      }
    }

    if (probe || models.length) {
      const applied = applyLocalProbeResult(models, detectedMode);
      state.probe.local = { ok: true, count: models.length, mode: detectedMode };
      setTesting('local', false);
      renderConn('local', localSuccessResult(models, detectedMode, applied.autoFilled, detailUrl));
    } else {
      const diagnosis = await diagnoseLocal(base, apiKey, preferredMode);
      if (diagnosis.kind === 'ok') {
        const listed = normalizeModelList(diagnosis.models);
        const applied = applyLocalProbeResult(listed, normalizeDetectedMode(diagnosis.mode));
        state.probe.local = { ok: true, count: listed.length, mode: normalizeDetectedMode(diagnosis.mode) };
        setTesting('local', false);
        renderConn('local', localSuccessResult(listed, normalizeDetectedMode(diagnosis.mode), applied.autoFilled, diagnosis.url));
      } else {
        state.probe.local = { ok: false };
        setTesting('local', false);
        renderConn('local', interpretLocalFailure(diagnosis, base, preferredMode, probeFailure));
      }
    }
  } catch (error) {
    state.probe.local = { ok: false };
    renderConn('local', {
      state: 'error',
      title: '测试过程出错',
      body: '测试请求没有正常完成，请稍后重试。',
      detail: friendlyMessage(error),
    });
  } finally {
    if (state.testing.local) setTesting('local', false);
    syncDerivedState();
  }
}

async function refreshLocalModels() {
  if (!state.draft) return;
  const base = String(state.draft.local.baseUrl || '').trim();
  const urlError = validateHttpUrl(base);
  if (urlError) {
    paintFieldError('local.baseUrl', urlError);
    focusField('local-base');
    return;
  }

  setButtonBusy(els.localModelRefresh, true, '探测中…');
  setModelNote('local', '正在探测本地模型…', '');
  try {
    const probe = await callWithTimeout((signal) => probeLocal(base, { signal }), LOCAL_LIST_TIMEOUT_MS);
    const models = normalizeModelList(probe && probe.models);
    const detectedMode = normalizeDetectedMode(probe && probe.mode);
    applyLocalProbeResult(models, detectedMode);
    state.probe.local = { ok: true, count: models.length, mode: detectedMode };
  } catch (error) {
    try {
      const ids = await callWithTimeout(
        (signal) => listModels('local', settingsForLib(), { signal }),
        LOCAL_LIST_TIMEOUT_MS,
      );
      const models = normalizeModelList(ids);
      if (!models.length) throw error;
      applyLocalProbeResult(models, null);
      state.probe.local = { ok: true, count: models.length, mode: null };
    } catch (fallbackError) {
      state.probe.local = { ok: false };
      setModelNote('local', `探测失败：${friendlyMessage(error)}`, 'error');
      showToast('未能探测到本地模型，可在「测试连接」中查看具体原因', 'warn');
    }
  } finally {
    setButtonBusy(els.localModelRefresh, false);
    syncDerivedState();
  }
}

function maybeAutoProbeLocal() {
  if (state.localAutoProbed || !state.draft) return;
  const base = String(state.draft.local.baseUrl || '').trim();
  if (validateHttpUrl(base)) return;
  state.localAutoProbed = true;
  window.setTimeout(async () => {
    try {
      const probe = await callWithTimeout((signal) => probeLocal(base, { signal }), 4000);
      const models = normalizeModelList(probe && probe.models);
      if (!models.length || !state.draft) return;
      const detectedMode = normalizeDetectedMode(probe && probe.mode);
      state.discovered.local = mergeModelLists(state.discovered.local, models);
      setModelSelect('local', state.draft.local.model);
      setModelNote(
        'local',
        `加载时已自动探测到 ${models.length} 个本地模型${detectedMode ? `（${DETECTED_MODE_LABELS[detectedMode]}）` : ''}。`,
        'ok',
      );
      state.probe.local = { ok: true, count: models.length, mode: detectedMode };
      syncDerivedState();
    } catch (error) {
      /* 首屏静默：探测失败不打扰用户，点「探测模型」或「测试连接」会给出详细原因 */
    }
  }, 350);
}

/* ==========================================================================
   测试按钮状态 / 结果渲染
   ========================================================================== */

function setTesting(providerId, busy) {
  state.testing[providerId] = busy;
  const buttons = document.querySelectorAll(`[data-test-btn="${providerId}"]`);
  for (const button of buttons) {
    if (busy) {
      if (!button.dataset.idleLabel) button.dataset.idleLabel = button.textContent;
      button.textContent = providerId === 'local' ? '探测中…' : '测试中…';
      button.disabled = true;
      button.setAttribute('aria-busy', 'true');
    } else {
      button.textContent = button.dataset.idleLabel || '测试连接';
      button.disabled = false;
      button.removeAttribute('aria-busy');
    }
  }
  updateCardStatus(providerId);
}

function setButtonBusy(button, busy, busyLabel) {
  if (!button) return;
  if (busy) {
    if (!button.dataset.idleLabel) button.dataset.idleLabel = button.textContent;
    button.textContent = busyLabel || '处理中…';
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
  } else {
    button.textContent = button.dataset.idleLabel || button.textContent;
    button.disabled = false;
    button.removeAttribute('aria-busy');
  }
}

function appendCommand(container, label, value) {
  const wrap = document.createElement('div');
  wrap.className = 'conn__cmd';
  if (label) {
    const labelEl = document.createElement('p');
    labelEl.className = 'cmd-block__label mono';
    labelEl.textContent = label;
    wrap.appendChild(labelEl);
  }
  const row = document.createElement('div');
  row.className = 'cmd';
  const code = document.createElement('code');
  code.className = 'cmd__code mono';
  code.id = `conn-cmd-${(state.codeSeq += 1)}`;
  code.textContent = value;
  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'cmd__copy mono';
  copyBtn.textContent = '复制';
  copyBtn.dataset.copyTarget = code.id;
  row.append(code, copyBtn);
  wrap.appendChild(row);
  container.appendChild(wrap);
}

const CONN_STATE_LABELS = { pending: '进行中', ok: '成功', warn: '注意', error: '失败' };

function renderConn(providerId, result) {
  const box = providerId === 'local' ? els.localResult : els.dsResult;
  if (!box) return;
  if (!result) {
    box.hidden = true;
    box.textContent = '';
    box.removeAttribute('data-state');
    return;
  }

  box.hidden = false;
  box.dataset.state = result.state || 'pending';

  const title = result.title || '';
  const body = result.body || '';
  const detail = result.detail || '';
  // 动态文本全部经 escapeHtml 转义后再进入模板；没有任何未转义的用户输入拼接。
  box.innerHTML = `
    <div class="conn__head">
      <p class="conn__title"><span class="conn__dot" aria-hidden="true"></span>${escapeHtml(title)}</p>
      <span class="conn__state mono">${escapeHtml(CONN_STATE_LABELS[result.state] || '')}</span>
    </div>
    ${body ? `<p class="conn__body">${escapeHtml(body)}</p>` : ''}
    ${detail ? `<p class="conn__detail mono">${escapeHtml(detail)}</p>` : ''}
  `;

  if (Array.isArray(result.advice) && result.advice.length) {
    const list = document.createElement('ul');
    list.className = 'conn__advice';
    for (const item of result.advice) {
      if (!item) continue;
      const li = document.createElement('li');
      li.textContent = String(item);
      list.appendChild(li);
    }
    if (list.children.length) box.appendChild(list);
  }

  if (Array.isArray(result.commands) && result.commands.length) {
    for (const command of result.commands) appendCommand(box, command.label, command.value);
  }

  if (result.footnote) {
    const note = document.createElement('p');
    note.className = 'conn__note';
    note.textContent = result.footnote;
    box.appendChild(note);
  }

  if (result.state !== 'pending') {
    try {
      box.scrollIntoView({ block: 'nearest', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
    } catch (error) {
      /* 某些环境不支持 scrollIntoView 选项，忽略 */
    }
  }
}

/* ==========================================================================
   剪贴板 / toast / 示例页
   ========================================================================== */

async function copyToClipboard(text, button) {
  if (!text) return;
  let copied = false;
  try {
    await navigator.clipboard.writeText(text);
    copied = true;
  } catch (error) {
    try {
      const helper = document.createElement('textarea');
      helper.value = text;
      helper.setAttribute('readonly', '');
      helper.style.position = 'fixed';
      helper.style.top = '-1000px';
      helper.style.opacity = '0';
      document.body.appendChild(helper);
      helper.select();
      copied = document.execCommand('copy');
      helper.remove();
    } catch (fallbackError) {
      copied = false;
    }
  }

  if (!copied) {
    showToast('复制失败，请手动选中命令文本复制', 'error');
    return;
  }
  if (button) {
    const original = button.textContent;
    button.textContent = '已复制';
    button.classList.add('is-copied');
    window.setTimeout(() => {
      button.textContent = original;
      button.classList.remove('is-copied');
    }, 1600);
  }
}

function showToast(message, variant = 'ok') {
  if (!els.toast) return;
  const toast = els.toast;
  window.clearTimeout(state.toastTimer);
  toast.textContent = message;
  toast.dataset.variant = variant;
  toast.hidden = false;
  // 触发一次 reflow，保证过渡动画生效
  void toast.offsetWidth;
  toast.classList.add('is-visible');
  state.toastTimer = window.setTimeout(() => {
    toast.classList.remove('is-visible');
    window.setTimeout(() => {
      if (!toast.classList.contains('is-visible')) toast.hidden = true;
    }, 220);
  }, variant === 'error' ? 4200 : 2800);
}

function openFixturePage() {
  // 示例页必须通过 http 打开（chrome-extension:// 页面不会注入 content script）。
  const url = 'http://127.0.0.1:8765/article.html';
  const chromeApi = globalThis.chrome;
  const canOpenTab = chromeApi && chromeApi.tabs && typeof chromeApi.tabs.create === 'function';
  if (canOpenTab) {
    try {
      chromeApi.tabs.create({ url, active: true }, () => {
        const lastError = chromeApi.runtime && chromeApi.runtime.lastError;
        if (lastError) {
          showToast('请先在项目目录运行 npm run fixture，再打开示例页。', 'warn');
        }
      });
      return;
    } catch (error) {
      showToast('请先在项目目录运行 npm run fixture，再手动打开示例页。', 'warn');
      return;
    }
  }
  try {
    const opened = window.open(url, '_blank', 'noopener');
    if (!opened) showToast('请先运行 npm run fixture，再打开 http://127.0.0.1:8765/article.html。', 'warn');
  } catch (error) {
    showToast('请先在项目目录运行 npm run fixture，再手动打开示例页。', 'warn');
  }
}

/* ==========================================================================
   焦点辅助
   ========================================================================== */

function focusField(id) {
  const element = byId(id);
  if (!element) return;
  element.focus();
}

/* ==========================================================================
   事件绑定
   ========================================================================== */

function bindPasswordToggle(buttonId, inputId, label) {
  const button = byId(buttonId);
  const input = byId(inputId);
  if (!button || !input) return;
  button.addEventListener('click', () => {
    const reveal = input.type === 'password';
    input.type = reveal ? 'text' : 'password';
    button.setAttribute('aria-pressed', reveal ? 'true' : 'false');
    button.setAttribute('aria-label', `${reveal ? '隐藏' : '显示'}${label}`);
  });
}

function bindModelControls(providerId) {
  const conf = MODEL_CONF[providerId];
  const select = byId(conf.selectId);
  const custom = byId(conf.customId);
  if (!select) return;

  select.addEventListener('change', () => {
    if (!state.draft) return;
    if (select.value === '__custom__') {
      if (custom) {
        custom.hidden = false;
        custom.focus();
      }
      setPath(state.draft, conf.modelPath, custom ? custom.value.trim() : '');
    } else {
      if (custom) {
        custom.hidden = true;
        custom.value = select.value;
      }
      setPath(state.draft, conf.modelPath, select.value);
    }
    validateField(conf.modelPath);
    syncDerivedState();
  });

  if (!custom) return;
  custom.addEventListener('input', () => {
    if (!state.draft || custom.hidden) return;
    setPath(state.draft, conf.modelPath, custom.value);
    if (state.invalid.has(conf.modelPath)) validateField(conf.modelPath);
    syncDerivedState();
  });
  custom.addEventListener('focusout', () => {
    if (!state.draft) return;
    setPath(state.draft, conf.modelPath, custom.value);
    validateField(conf.modelPath);
  });
}

function onDocumentClick(event) {
  const target = event.target;
  if (!(target instanceof Element)) return;

  const copyButton = target.closest('[data-copy-target]');
  if (copyButton) {
    event.preventDefault();
    const source = document.getElementById(copyButton.dataset.copyTarget);
    const text = source ? source.textContent : '';
    copyToClipboard(text, copyButton);
    return;
  }

  const testButton = target.closest('[data-test-btn]');
  if (testButton) {
    event.preventDefault();
    if (testButton.dataset.testBtn === 'deepseek') testDeepseekConnection();
    else testLocalConnection();
    return;
  }

  if (resetConfirmOpen && !target.closest('#reset-confirm') && !target.closest('#reset-open')) {
    closeResetConfirm(false);
  }
}

function onDocumentKeydown(event) {
  const saveShortcut = (event.metaKey || event.ctrlKey)
    && !event.altKey
    && !event.shiftKey
    && event.key.toLowerCase() === 's';
  if (saveShortcut) {
    event.preventDefault();
    if (state.loading) return;
    if (state.dirty) saveAll();
    else showToast('没有需要保存的更改', 'warn');
    return;
  }
  if (event.key === 'Escape' && resetConfirmOpen) {
    event.preventDefault();
    closeResetConfirm(true);
  }
}

function onBeforeUnload(event) {
  if (!state.dirty) return;
  event.preventDefault();
  event.returnValue = '';
}

function bindEvents() {
  if (state.bound) return;
  state.bound = true;

  if (els.form) {
    els.form.addEventListener('input', onFormInput);
    els.form.addEventListener('change', onFormChange);
    els.form.addEventListener('focusout', onFormFocusOut);
    els.form.addEventListener('submit', (event) => {
      event.preventDefault();
      saveAll();
    });
  }

  if (els.saveBtn) els.saveBtn.addEventListener('click', () => saveAll());
  if (els.discardBtn) els.discardBtn.addEventListener('click', () => discardChanges());

  bindPasswordToggle('ds-key-toggle', 'ds-key', 'API 密钥');
  bindPasswordToggle('local-key-toggle', 'local-key', '本地 API 密钥');
  bindModelControls('deepseek');
  bindModelControls('local');

  if (els.dsModelRefresh) els.dsModelRefresh.addEventListener('click', () => refreshDeepseekModels());
  if (els.localModelRefresh) els.localModelRefresh.addEventListener('click', () => refreshLocalModels());

  if (els.resetOpen) els.resetOpen.addEventListener('click', () => openResetConfirm());
  if (els.resetCancel) els.resetCancel.addEventListener('click', () => closeResetConfirm(true));
  if (els.resetConfirmBtn) els.resetConfirmBtn.addEventListener('click', () => performReset());

  if (els.fixtureBtn) els.fixtureBtn.addEventListener('click', () => openFixturePage());
  if (els.bootRetry) {
    els.bootRetry.addEventListener('click', async () => {
      els.bootRetry.hidden = true;
      if (els.boot) els.boot.removeAttribute('data-state');
      if (els.bootText) els.bootText.textContent = '正在重新读取设置…';
      await loadSettings();
    });
  }

  document.addEventListener('click', onDocumentClick);
  document.addEventListener('keydown', onDocumentKeydown);
  window.addEventListener('beforeunload', onBeforeUnload);

  const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
  const onSchemeChange = () => {
    const setting = state.draft && state.draft.ui && state.draft.ui.theme;
    if (!setting || setting === 'auto') applyTheme();
  };
  if (typeof mediaQuery.addEventListener === 'function') mediaQuery.addEventListener('change', onSchemeChange);
  else if (typeof mediaQuery.addListener === 'function') mediaQuery.addListener(onSchemeChange);
}

/* ==========================================================================
   导航高亮
   ========================================================================== */

function initScrollspy() {
  const sections = [...document.querySelectorAll('main section.sec[id]')];
  if (!sections.length) return;
  const links = new Map();
  for (const link of document.querySelectorAll('.navlink')) {
    const href = link.getAttribute('href') || '';
    if (href.startsWith('#')) links.set(href.slice(1), link);
  }

  let ticking = false;
  const update = () => {
    ticking = false;
    const threshold = window.scrollY + Math.min(window.innerHeight * 0.32, 260);
    let current = sections[0];
    for (const section of sections) {
      const top = section.getBoundingClientRect().top + window.scrollY;
      if (top <= threshold) current = section;
    }
    if (window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 8) {
      current = sections[sections.length - 1];
    }
    for (const [id, link] of links) {
      const active = id === current.id;
      link.classList.toggle('is-active', active);
      if (active) link.setAttribute('aria-current', 'true');
      else link.removeAttribute('aria-current');
    }
  };

  const requestUpdate = () => {
    if (ticking) return;
    ticking = true;
    window.requestAnimationFrame(update);
  };

  window.addEventListener('scroll', requestUpdate, { passive: true });
  window.addEventListener('resize', requestUpdate, { passive: true });
  update();
}

/* ==========================================================================
   启动
   ========================================================================== */

function updateVersionLabels() {
  let version = '1.0.0';
  try {
    const chromeApi = globalThis.chrome;
    if (chromeApi && chromeApi.runtime && typeof chromeApi.runtime.getManifest === 'function') {
      const manifest = chromeApi.runtime.getManifest();
      if (manifest && manifest.version) version = manifest.version;
    }
  } catch (error) {
    version = '1.0.0';
  }
  for (const element of document.querySelectorAll('.js-version')) element.textContent = version;
}

function hideBoot() {
  if (els.boot) els.boot.hidden = true;
}

function showBootFailure(error) {
  if (!els.boot) return;
  els.boot.hidden = false;
  els.boot.dataset.state = 'error';
  if (els.bootText) els.bootText.textContent = `读取设置失败：${friendlyMessage(error)}`;
  if (els.bootRetry) els.bootRetry.hidden = false;
}

function subscribeSettings() {
  if (settingsSubscribed) return;
  settingsSubscribed = true;
  try {
    onSettingsChanged(async () => {
      if (state.saving || state.resetting) return;
      if (Date.now() - state.lastLocalSaveAt < 900) return;
      try {
        const fresh = await getSettings();
        if (!fresh || typeof fresh !== 'object') return;
        if (state.dirty) {
          showToast('设置已在其他窗口更新；当前页有未保存的更改，已保留你的编辑。', 'warn');
          return;
        }
        state.baseline = clone(fresh);
        state.draft = clone(fresh);
        state.invalid.clear();
        fillForm();
        showToast('设置已同步更新', 'ok');
      } catch (error) {
        /* 读不到新设置时保持现状 */
      }
    });
  } catch (error) {
    /* 订阅失败时静默降级：页面仍可读写设置 */
  }
}

async function loadSettings() {
  state.loading = true;
  updateDirtyState();
  try {
    const settings = await getSettings();
    if (!settings || typeof settings !== 'object') throw new Error('未读取到设置数据');
    state.baseline = clone(settings);
    state.draft = clone(settings);
    state.invalid.clear();
    state.loading = false;
    fillForm();
    hideBoot();
    document.body.classList.add('is-ready');
    subscribeSettings();
    maybeAutoProbeLocal();
  } catch (error) {
    state.loading = false;
    showBootFailure(error);
    document.body.classList.add('is-ready');
    updateDirtyState();
  }
}

function init() {
  cacheEls();
  bindEvents();
  updateVersionLabels();
  initScrollspy();
  // 首帧主题：在设置读取完成前先跟随系统，避免闪白 / 闪黑
  document.documentElement.dataset.theme = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  document.documentElement.style.colorScheme = document.documentElement.dataset.theme;
  loadSettings();
}

init();

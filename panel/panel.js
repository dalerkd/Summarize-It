/* ==========================================================================
   Summarize It — panel interaction layer
   Plain ES module. Zero dependencies, zero build step.
   Shared by the Chrome side panel and the in-page bottom dock (?dock=1).
   ========================================================================== */

import { getSettings, onSettingsChanged } from '../lib/settings.js';
import { resolveProviderConfig, runChat } from '../lib/llm.js';
import { SUMMARY_LENGTHS, buildSummaryMessages, buildChatMessages } from '../lib/prompts.js';
import { renderMarkdown } from '../lib/markdown.js';
import { isAbortError } from '../lib/util.js';
import { scanForInjection } from '../lib/guard.js';

// Stopping a generation aborts its in-flight request; that rejection is expected
// and already rendered as "已停止", so keep it out of the unhandled-rejection
// noise while still surfacing genuinely unexpected failures.
window.addEventListener('unhandledrejection', (event) => {
  const reason = event.reason;
  if (isAbortError(reason) || (reason && reason.code === 'aborted')) {
    event.preventDefault();
    return;
  }
  console.error('[SI] unhandled rejection', reason);
});

/* --------------------------------------------------------------------------
   Constants & tiny helpers
   -------------------------------------------------------------------------- */

const LENGTH_ORDER = ['brief', 'standard', 'detailed'];
const LENGTH_FALLBACK = {
  brief: { label: '简短', hint: '三到五句，直取结论' },
  standard: { label: '标准', hint: '要点与结构，适合通读' },
  detailed: { label: '详细', hint: '分节精读，保留论证细节' },
};
const CHAT_FALLBACK_SUGGESTIONS = [
  '这一页到底想说服我什么？',
  '有哪些值得怀疑的地方？',
  '用一个比喻解释这一页的内容。',
];

const IS_DOCK = new URLSearchParams(window.location.search).get('dock') === '1';

/**
 * Reading typography. LXGW WenKai Screen is preferred when the user installed it;
 * the stack degrades to Microsoft YaHei (crisp at small sizes) and then to the
 * system sans-serif stack. Nothing is bundled, so the pack stays small and the
 * layout never waits on a webfont.
 */
const FONT_STACKS = Object.freeze({
  wenkai:
    '"LXGW WenKai Screen", "LXGW WenKai", "Microsoft YaHei", "PingFang SC", "Hiragino Sans GB", "Segoe UI", sans-serif',
  ink: 'Georgia, "Iowan Old Style", Cambria, "Songti SC", "SimSun", serif',
  system: '"Segoe UI Variable Text", "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif',
});

function applyTypography(settings) {
  const ui = (settings && settings.ui) || {};
  const family = FONT_STACKS[ui.fontFamily] || FONT_STACKS.wenkai;
  const size = Math.min(24, Math.max(14, Number(ui.readingSize) || 17));
  const root = document.documentElement;
  root.style.setProperty('--font-reading', family);
  root.style.setProperty('--reading-size', `${size}px`);
  root.dataset.fontFamily = ui.fontFamily || 'wenkai';
  root.dataset.readingSize = String(size);
}


const FORCED_TAB_ID = (() => {
  const raw = new URLSearchParams(window.location.search).get('tabId');
  const id = Number(raw);
  return Number.isInteger(id) && id > 0 ? id : null;
})();

async function resolveTargetTab() {
  if (FORCED_TAB_ID !== null) {
    try {
      const tab = await chrome.tabs.get(FORCED_TAB_ID);
      if (tab && typeof tab.id === 'number') return tab;
    } catch {
      /* tab closed */
    }
    throw friendly('这个标签页已经关闭了。请重新点一次扩展图标，或在当前页面重新打开面板。');
  }
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  return Array.isArray(tabs) ? tabs[0] : null;
}

const SESSION = (() => {
  try {
    return chrome.storage.session || null;
  } catch (error) {
    return null;
  }
})();
const motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');

const $ = (id) => document.getElementById(id);

const els = {
  masthead: document.querySelector('.masthead'),
  tabs: document.querySelector('.tabs'),
  viewSummary: $('view-summary'),
  viewChat: $('view-chat'),
  tabSummary: $('tab-summary'),
  tabChat: $('tab-chat'),
  pageTitle: $('page-title'),
  pageMeta: $('page-meta'),
  providerChip: $('provider-chip'),
  providerChipLabel: $('provider-chip-label'),
  openOptions: $('open-options'),
  providerNotice: $('provider-notice'),
  providerNoticeText: $('provider-notice-text'),
  providerNoticeAction: $('provider-notice-action'),
  trustNotice: $('trust-notice'),
  trustNoticeText: $('trust-notice-text'),
  trustNoticeDismiss: $('trust-notice-dismiss'),
  pane: $('pane'),
  summaryHint: $('summary-hint'),
  lengthTrigger: $('length-trigger'),
  lengthTriggerValue: $('length-trigger-value'),
  lengthMenu: $('length-menu'),
  lengthItems: Array.from(document.querySelectorAll('#length-menu [data-length]')),
  summaryLoading: $('summary-loading'),
  summaryEmpty: $('summary-empty'),
  summaryEmptySub: $('summary-empty-sub'),
  summaryStart: $('summary-start'),
  summaryOutput: $('summary-output'),
  summaryError: $('summary-error'),
  summaryErrorText: $('summary-error-text'),
  summaryRetry: $('summary-retry'),
  summaryActions: $('summary-actions'),
  summaryStop: $('summary-stop'),
  summaryRegen: $('summary-regen'),
  summaryCopy: $('summary-copy'),
  summaryStamp: $('summary-stamp'),
  chatLog: $('chat-log'),
  chatEmpty: $('chat-empty'),
  chatSuggest: $('chat-suggest'),
  chatClear: $('chat-clear'),
  chatError: $('chat-error'),
  chatErrorText: $('chat-error-text'),
  chatRetry: $('chat-retry'),
  railContext: $('rail-context'),
  railFacts: $('rail-facts'),
  outlineWrap: $('outline-wrap'),
  outline: $('outline'),
  railSuggestWrap: $('rail-suggest-wrap'),
  railSuggest: $('rail-suggest'),
  composer: $('composer'),
  composerLabel: $('composer-label'),
  input: $('chat-input'),
  composerHint: $('composer-hint'),
  sendBtn: $('send-btn'),
  stopBtn: $('stop-btn'),
  liveStatus: $('live-status'),
  toast: $('toast'),
};

const state = {
  settings: null,
  config: null,
  configHint: '',
  configAuto: false,
  missingConfig: true,
  bootstrapped: false,
  unsubscribeSettings: null,

  tabId: null,
  page: null,
  pageState: 'booting', // booting | loading | ready | error
  pageError: '',
  contextToken: 0,
  trust: null,
  trustDismissed: false,

  view: 'summary',
  length: 'standard',
  lengthTouched: false,
  lengthMenuOpen: false,
  suggestions: [],

  summary: { status: 'idle', text: '', stamp: 0, error: '' },
  cacheToken: 0,

  chat: { messages: [] },
  genToken: 0,
  abort: null,
  busy: false,
  busyKind: null,
  thinking: false,
  pinned: true,

  toastTimer: 0,
  toastHideTimer: 0,
};

/* --------------------------------------------------------------------------
   Utility functions
   -------------------------------------------------------------------------- */

function prefersReduced() {
  return motionQuery.matches;
}

function wait(ms) {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function truncate(text, maxChars) {
  const value = String(text || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (value.length <= maxChars) return value;
  return value.slice(0, Math.max(0, maxChars - 1)) + '…';
}

function formatChars(count) {
  const value = Number(count) || 0;
  if (value >= 10000) return (value / 10000).toFixed(1).replace(/\.0$/, '') + ' 万字';
  if (value >= 1000) return (value / 1000).toFixed(1).replace(/\.0$/, '') + ' 千字';
  return value + ' 字';
}

function sinceLabel(timestamp) {
  const ts = Number(timestamp) || 0;
  if (!ts) return '';
  const diff = Date.now() - ts;
  if (diff < 45000) return '刚刚';
  const minutes = Math.round(diff / 60000);
  if (minutes < 60) return minutes + ' 分钟前';
  const hours = Math.round(minutes / 60);
  if (hours < 24) return hours + ' 小时前';
  return Math.round(hours / 24) + ' 天前';
}

function friendly(message) {
  const error = new Error(message);
  error.friendly = message;
  return error;
}

function wasAborted(error) {
  try {
    if (isAbortError(error)) return true;
    if (!error) return false;
    // lib/llm.js re-wraps aborts into ApiError { code: 'aborted', friendly: '已停止生成。' }
    if (error.name === 'AbortError' || error.code === 'aborted') return true;
    return false;
  } catch (nested) {
    return false;
  }
}

function userMessage(error) {
  if (!error) return '出了点问题，请稍后重试。';
  if (wasAborted(error)) return '已停止。';
  if (typeof error.friendly === 'string' && error.friendly.trim()) return error.friendly.trim();
  const raw = typeof error.message === 'string' ? error.message : '';
  if (/failed to fetch|networkerror|network error|load failed/i.test(raw)) {
    return '网络请求失败。请检查网络连接，或确认本地模型服务正在运行，然后重试。';
  }
  if (/\b401\b|unauthorized|invalid api key|api key/i.test(raw)) {
    return 'API Key 无效或已过期，请到设置页检查。';
  }
  if (/\b402\b|insufficient|balance|quota|billing/i.test(raw)) {
    return '账户余额不足或额度已用尽，请检查账号状态。';
  }
  if (/\b404\b|not found|model.*not exist/i.test(raw)) {
    return '接口或模型不存在，请检查 Base URL 与模型名。';
  }
  if (/timeout|timed out|aborted by host/i.test(raw)) {
    return '请求超时。稍后重试，或减少附带上下文。';
  }
  return '生成失败，请稍后重试。';
}

function hashUrl(url) {
  const text = String(url || '');
  let hash = 5381;
  for (let i = 0; i < text.length; i += 1) {
    hash = ((hash << 5) + hash + text.charCodeAt(i)) | 0;
  }
  return (hash >>> 0).toString(36);
}

function announce(message) {
  if (!els.liveStatus || !message) return;
  els.liveStatus.textContent = '';
  window.setTimeout(() => {
    els.liveStatus.textContent = message;
  }, 40);
}

/** When DeepSeek has no key and the request fell back to a local model, say so
 *  once instead of leaving the chip claiming DeepSeek. */
function noteAutoProvider(result) {
  if (!state.configAuto || !result || result.providerId !== 'local') return;
  state.configAuto = false;
  const label = result.label || '本地模型';
  if (els.providerChipLabel) els.providerChipLabel.textContent = label;
  if (els.providerChip) {
    els.providerChip.classList.remove('chip--warn');
    els.providerChip.title = `${label}${result.model ? ' · ' + result.model : ''}（自动选中，点击打开设置）`;
    els.providerChip.setAttribute('aria-label', `后端：${label}（自动选中），打开设置`);
  }
  showToast(`已自动使用本地模型：${result.model || label}`);
}

function showToast(message) {
  if (!els.toast || !message) return;
  window.clearTimeout(state.toastTimer);
  window.clearTimeout(state.toastHideTimer);
  els.toast.textContent = message;
  els.toast.hidden = false;
  window.requestAnimationFrame(() => els.toast.classList.add('is-on'));
  state.toastTimer = window.setTimeout(() => {
    els.toast.classList.remove('is-on');
    state.toastHideTimer = window.setTimeout(() => {
      els.toast.hidden = true;
    }, 220);
  }, 2400);
}

function revealStagger(container) {
  if (!container) return;
  const children = Array.from(container.children);
  children.forEach((child, index) => {
    child.style.setProperty('--i', String(Math.min(index, 8)));
    child.classList.remove('is-revealed');
  });
  void container.offsetWidth;
  children.forEach((child) => child.classList.add('is-revealed'));
}

/* --------------------------------------------------------------------------
   Theme & settings
   -------------------------------------------------------------------------- */

function applyTheme(theme) {
  const next = theme === 'light' || theme === 'dark' ? theme : 'auto';
  document.documentElement.dataset.theme = next;
}

function syncProvider() {
  const settings = state.settings;
  if (!settings) {
    state.config = null;
    state.missingConfig = true;
    els.providerChipLabel.textContent = '设置不可用';
    els.providerChip.classList.add('chip--warn');
    els.providerChip.title = '无法读取扩展设置';
    els.providerChip.setAttribute('aria-label', '无法读取扩展设置，点击打开设置');
    els.providerNoticeText.textContent = '无法读取扩展设置。请刷新面板，或从扩展菜单打开设置页。';
    els.providerNotice.hidden = false;
    updateComposerState();
    return;
  }
  let config = null;
  try {
    config = resolveProviderConfig(settings, settings.activeProvider);
  } catch (error) {
    console.warn('[SI] resolveProviderConfig failed', error);
    config = null;
  }
  state.config = config;
  const providerId = (config && config.providerId) || settings.activeProvider || 'deepseek';
  const label = (config && config.label) || (providerId === 'local' ? '本地模型' : 'DeepSeek');
  const model = (config && config.model) || '';
  const apiKey = String((config && config.apiKey) || '').trim();

  // Never block generation on configuration: runChat probes and, if needed,
  // auto-discovers a local runtime. Only a missing/unreadable settings document
  // stops the panel.
  const configured = providerId === 'deepseek' ? Boolean(apiKey) : Boolean(model);
  state.missingConfig = false;
  state.configHint = configured
    ? ''
    : providerId === 'deepseek'
      ? '未配置 DeepSeek Key：将自动改用本机发现的模型（Unsloth 8888 / Ollama 11434 / LM Studio 1234）。'
      : '本地模型将自动探测：11434 / 8888 / 1234 / 8000 / 8080。也可在设置页手动指定。';
  state.configAuto = !configured;

  els.providerChipLabel.textContent = configured ? label : label + ' · 自动';
  els.providerChip.classList.toggle('chip--warn', !configured);
  els.providerChip.title = configured
    ? label + (model ? ' · ' + model : '') + '（点击打开设置）'
    : label + ' · 自动探测中（点击打开设置）';
  els.providerChip.setAttribute(
    'aria-label',
    '后端：' + label + (configured ? '' : '（自动探测）') + '，打开设置',
  );

  if (state.configHint) {
    els.providerNoticeText.textContent = state.configHint;
    els.providerNotice.hidden = false;
  } else {
    els.providerNotice.hidden = true;
    els.providerNoticeText.textContent = '';
  }
  updateComposerState();
}

function applySettings() {
  applyTheme(state.settings ? state.settings.ui && state.settings.ui.theme : 'auto');
  applyTypography(state.settings);
  syncProvider();
  if (!state.bootstrapped) {
    const preferred =
      state.settings && state.settings.summary && LENGTH_ORDER.includes(state.settings.summary.length)
        ? state.settings.summary.length
        : 'standard';
    state.length = preferred;
    syncLengthButtons();
    updateLengthHint();
  }
}

async function loadSettings() {
  try {
    state.settings = await getSettings();
  } catch (error) {
    console.warn('[SI] getSettings failed', error);
    state.settings = null;
  }
  applySettings();
  try {
    state.unsubscribeSettings = onSettingsChanged((next) => {
      state.settings = next;
      applySettings();
    });
  } catch (error) {
    console.warn('[SI] onSettingsChanged failed', error);
  }
}

/* --------------------------------------------------------------------------
   Provider / options helpers
   -------------------------------------------------------------------------- */

async function openOptions() {
  try {
    const response = await chrome.runtime.sendMessage({ type: 'SI_OPEN_OPTIONS' });
    if (response && response.ok === false) throw new Error('background refused');
  } catch (error) {
    try {
      await chrome.tabs.create({ url: chrome.runtime.getURL('options/options.html') });
    } catch (nested) {
      showToast('无法打开设置页，请从扩展菜单进入。');
    }
  }
}

function nudgeConfig() {
  if (!state.settings) {
    showToast('正在读取设置，请稍候。');
    return;
  }
  els.providerNotice.hidden = false;
  els.providerNotice.classList.remove('is-pulse');
  void els.providerNotice.offsetWidth;
  els.providerNotice.classList.add('is-pulse');
  try {
    els.providerNoticeAction.focus({ preventScroll: true });
  } catch (error) {
    /* focus may fail in rare cases; ignore */
  }
  showToast('请先在设置里配置模型后端。');
  announce('尚未配置模型后端。');
}

/* --------------------------------------------------------------------------
   Page extraction
   -------------------------------------------------------------------------- */

function blockedReason(url) {
  const value = String(url || '');
  if (!value) return '这个标签页不允许扩展读取。请打开一个普通网页后再试。';
  if (/^(chrome|edge|brave|about|devtools|chrome-extension|moz-extension|view-source):/i.test(value)) {
    return '这是浏览器内部页面，扩展无法读取。请打开一个普通网页（http / https）后再试。';
  }
  if (/^file:/i.test(value)) {
    return '本地文件页面需要在扩展详情里开启“允许访问文件网址”。请打开网页后再试。';
  }
  if (/\.pdf([?#]|$)/i.test(value) || value.indexOf('mhjfbmdgcfjbbpaeojofohoefgiehjai') !== -1) {
    return 'PDF 查看器里的文档暂不支持读取。请打开网页版文章后再试。';
  }
  if (/^https?:\/\/(chromewebstore\.google\.com|chrome\.google\.com\/webstore)/i.test(value)) {
    return 'Chrome 应用商店页面不允许扩展读取，请换一个页面。';
  }
  return '';
}

function isScriptable(url) {
  const value = String(url || '');
  if (!/^https?:\/\//i.test(value)) return false;
  if (/^https?:\/\/(chromewebstore\.google\.com|chrome\.google\.com\/webstore)/i.test(value)) return false;
  return true;
}

function sendToTab(tabId, message, timeoutMs) {
  return Promise.race([
    chrome.tabs.sendMessage(tabId, message),
    new Promise((resolve, reject) => {
      window.setTimeout(() => reject(new Error('message timeout')), timeoutMs || 6000);
    }),
  ]);
}

async function extractPage(tab) {
  const blocked = blockedReason(tab.url);
  if (blocked) throw friendly(blocked);

  let lastReason = '';
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const response = await sendToTab(tab.id, { type: 'SI_EXTRACT' });
      if (response && response.ok && response.page && Array.isArray(response.page.blocks)) {
        return response.page;
      }
      lastReason = (response && response.error) || '页面没有返回内容';
    } catch (error) {
      lastReason = (error && error.message) || String(error);
    }

    if (attempt === 0) {
      try {
        await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          files: ['content/extractor.js', 'content/dock.js'],
        });
      } catch (error) {
        lastReason = (error && error.message) || lastReason;
      }
      await wait(80);
    }
  }

  console.warn('[SI] extract failed:', lastReason);
  throw friendly('无法读取这一页的内容。页面可能还在加载，或站点限制了扩展。请刷新页面后再试一次。');
}

async function refreshContext() {
  const token = ++state.contextToken;
  state.genToken += 1;
  state.abort = null;
  state.busy = false;
  state.busyKind = null;
  state.page = null;
  state.pageState = 'loading';
  state.pageError = '';
  state.trust = null;
  state.trustDismissed = false;
  state.summary = { status: 'idle', text: '', stamp: 0, error: '' };
  state.cacheToken += 1;
  state.chat.messages = [];
  state.pinned = true;
  setBusy(false);

  try {
    renderPageState();
    renderSummary();
    renderChat();
    renderContext();
    updateComposerState();

    const tab = await resolveTargetTab();
    if (token !== state.contextToken) return;
    if (!tab || typeof tab.id !== 'number' || tab.id < 0) {
      throw friendly('没有找到当前标签页。请打开一个网页后再回到面板。');
    }
    state.tabId = tab.id;

    const page = await extractPage(tab);
    if (token !== state.contextToken) return;

    state.page = page;
    state.pageState = 'ready';
    document.documentElement.dataset.siPageState = 'ready';
    document.documentElement.dataset.siReady = '1';

    renderPageState();
    renderContext();
    buildSuggestions();
    syncLengthButtons();
    updateComposerState();
    renderSummary();
    renderChat();
    await showCachedSummary(state.length);
  } catch (error) {
    if (token !== state.contextToken) return;
    console.warn('[SI] context load failed', error);
    state.page = null;
    state.pageState = 'error';
    state.pageError = userMessage(error);
    document.documentElement.dataset.siPageState = 'error';
    renderPageState();
    renderContext();
    buildSuggestions();
    renderSummary();
    renderChat();
    updateComposerState();
    announce(state.pageError);
  }
}

/* --------------------------------------------------------------------------
   Page-level rendering
   -------------------------------------------------------------------------- */

function setMetaParts(parts) {
  const meta = els.pageMeta;
  meta.textContent = '';
  if (!parts.length) {
    meta.hidden = true;
    return;
  }
  meta.hidden = false;
  parts.forEach((part) => {
    const span = document.createElement('span');
    span.className = 'meta-item';
    span.textContent = part;
    meta.appendChild(span);
  });
}

function renderPageState() {
  const page = state.page;
  const loading = state.pageState === 'booting' || state.pageState === 'loading';
  const failed = state.pageState === 'error';

  els.summaryLoading.hidden = !loading;

  if (page) {
    els.pageTitle.dataset.state = 'ready';
    els.pageTitle.textContent = page.title || '（无标题页面）';
    els.pageTitle.title = page.title || '';
    document.title = (page.title || 'Summarize It') + ' — Summarize It';
    const parts = [];
    if (page.siteName) parts.push(String(page.siteName));
    if (page.charCount) parts.push(formatChars(page.charCount));
    if (page.readingMinutes) parts.push('约 ' + page.readingMinutes + ' 分钟');
    if (page.byline) parts.push(truncate(page.byline, 22));
    if (page.truncated) parts.push('内容已截断');
    setMetaParts(parts);
    els.summaryEmptySub.textContent = '约 ' + formatChars(page.charCount) + ' · 预计 ' + (page.readingMinutes || 1) + ' 分钟';
  } else if (loading) {
    els.pageTitle.dataset.state = 'loading';
    els.pageTitle.textContent = '正在读取这一页…';
    els.pageTitle.title = '';
    document.title = 'Summarize It';
    setMetaParts([]);
    els.summaryEmptySub.textContent = '';
  } else if (failed) {
    els.pageTitle.dataset.state = 'error';
    els.pageTitle.textContent = '这一页读不到';
    els.pageTitle.title = state.pageError || '';
    document.title = 'Summarize It';
    setMetaParts([]);
    els.summaryEmptySub.textContent = '';
  }

  renderTrust();
}

/**
 * Warn when the page looks like it is trying to steer the model, or when text a
 * human could not see was dropped during extraction — invisible text is the usual
 * vehicle for page-borne prompt injection.
 */
function renderTrust() {
  if (!els.trustNotice) return;
  if (!state.page || state.pageState !== 'ready' || state.trustDismissed) {
    els.trustNotice.hidden = true;
    return;
  }

  if (!state.trust) {
    let scan = { count: 0, labels: [], samples: [], risk: 'none' };
    try {
      scan = scanForInjection(state.page.text || '');
    } catch (error) {
      console.warn('[SI] scanForInjection failed', error);
    }
    state.trust = scan;
  }

  const scan = state.trust;
  const hidden = Number(state.page.hiddenDropped || 0) + Number(state.page.hiddenInlineDropped || 0);
  const parts = [];

  if (scan.count > 0) {
    const labels = scan.labels.length ? `（${scan.labels.join('、')}）` : '';
    parts.push(`这一页有 ${scan.count} 处文字像是在对 AI 下指令${labels}，已按普通内容处理、不会执行。`);
  }
  if (hidden > 0) {
    parts.push(`另有 ${hidden} 段读者看不见的文字已从正文中剔除。`);
  }

  if (parts.length === 0) {
    els.trustNotice.hidden = true;
    return;
  }

  els.trustNoticeText.textContent = `投毒提示：${parts.join('')}摘要与回答仅供参考，请自行核实。`;
  els.trustNotice.dataset.risk = scan.risk === 'high' ? 'high' : 'low';
  if (scan.samples.length) {
    els.trustNotice.title = `疑似片段：${scan.samples.join(' / ')}`;
  } else {
    els.trustNotice.removeAttribute('title');
  }
  els.trustNotice.hidden = false;
}

function renderContext() {
  const page = state.page;
  els.railContext.hidden = !page;
  els.railFacts.textContent = '';
  els.outline.textContent = '';

  if (!page) {
    els.outlineWrap.hidden = true;
    return;
  }

  const rows = [];
  rows.push(['字数', formatChars(page.charCount)]);
  if (page.readingMinutes) rows.push(['阅读', page.readingMinutes + ' 分钟']);
  if (page.byline) rows.push(['作者', truncate(page.byline, 40)]);
  if (page.publishedTime) rows.push(['发布', truncate(page.publishedTime, 24)]);
  if (page.lang) rows.push(['语言', String(page.lang)]);
  rows.push(['段落', String((page.blocks || []).length) + ' 块']);
  if (page.fallback) rows.push(['方式', '全文回退']);
  if (page.truncated) rows.push(['提示', '内容已截断']);

  rows.forEach(([key, value]) => {
    const dt = document.createElement('dt');
    dt.textContent = key;
    const dd = document.createElement('dd');
    dd.textContent = value;
    dd.title = value;
    els.railFacts.append(dt, dd);
  });

  const outline = Array.isArray(page.outline) ? page.outline.filter((entry) => entry && entry.text) : [];
  outline.slice(0, 12).forEach((entry) => {
    const li = document.createElement('li');
    li.className = 'outline__item';
    li.dataset.level = String(Math.min(6, Math.max(1, Number(entry.level) || 2)));
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'outline__btn';
    button.dataset.blockId = entry.blockId || '';
    button.textContent = truncate(entry.text, 60);
    button.title = entry.text;
    li.appendChild(button);
    els.outline.appendChild(li);
  });
  els.outlineWrap.hidden = outline.length === 0;
}

function buildSuggestions() {
  const page = state.page;
  const questions = [];
  if (page) {
    const blocks = Array.isArray(page.blocks) ? page.blocks : [];
    const outline = Array.isArray(page.outline) ? page.outline : [];
    const headings = outline.filter((entry) => entry && entry.text && (entry.level === 2 || entry.level === 3));
    const hasCode = blocks.some((block) => block && block.tag === 'pre');
    const hasList = blocks.some((block) => block && block.tag === 'li');
    const hasQuote = blocks.some((block) => block && block.tag === 'blockquote');

    questions.push('这一页的核心论点是什么？');
    if (headings[0]) {
      questions.push('「' + truncate(headings[0].text, 18) + '」这一节讲了什么？');
    } else if (blocks.length > 6) {
      questions.push('帮我按结构梳理这一页的要点。');
    } else {
      questions.push('作者用了哪些证据支撑结论？');
    }
    if (hasCode) questions.push('文中的代码示例在解决什么问题？');
    else if (headings.length > 2) questions.push('帮我按小标题梳理全篇结构。');
    else questions.push('如果有反方观点，会是什么？');

    if (hasList) questions.push('把文中的要点整理成一份清单。');
    else if (hasQuote) questions.push('文中引用的话为什么重要？');
    else questions.push('如果只记三件事，应该是哪三件？');
  }

  CHAT_FALLBACK_SUGGESTIONS.forEach((fallback) => {
    if (questions.length < 4 && !questions.includes(fallback)) questions.push(fallback);
  });

  state.suggestions = Array.from(new Set(questions)).slice(0, 4);
  fillSuggestionList(els.chatSuggest, state.suggestions);
  fillSuggestionList(els.railSuggest, state.suggestions);
  els.railSuggestWrap.hidden = state.suggestions.length === 0 || !page;
}

function fillSuggestionList(list, items) {
  if (!list) return;
  list.textContent = '';
  items.forEach((question, index) => {
    const li = document.createElement('li');
    li.className = 'suggest__item';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'suggest__btn';
    button.dataset.question = question;
    button.setAttribute('aria-label', '提问：' + question);
    const no = document.createElement('span');
    no.className = 'suggest__no';
    no.setAttribute('aria-hidden', 'true');
    no.textContent = String(index + 1).padStart(2, '0');
    const text = document.createElement('span');
    text.className = 'suggest__text';
    text.textContent = question;
    button.append(no, text);
    li.appendChild(button);
    list.appendChild(li);
  });
}

/* --------------------------------------------------------------------------
   Summary cache (chrome.storage.session, keyed by tabId + url + length)
   -------------------------------------------------------------------------- */

function cacheKey(length) {
  const url = (state.page && state.page.url) || '';
  return 'si.summary.' + String(state.tabId) + '.' + hashUrl(url) + '.' + length;
}

async function readSummaryCache(length) {
  if (!SESSION || state.tabId === null || !state.page) return null;
  try {
    const key = cacheKey(length);
    const result = await SESSION.get(key);
    const record = result && result[key];
    if (!record || typeof record.text !== 'string' || !record.text.trim()) return null;
    return record;
  } catch (error) {
    console.warn('[SI] readSummaryCache failed', error);
    return null;
  }
}

async function writeSummaryCache(length, text) {
  if (!SESSION || state.tabId === null || !state.page || !text) return;
  try {
    const key = cacheKey(length);
    await SESSION.set({
      [key]: {
        text,
        at: Date.now(),
        url: state.page.url || '',
        title: state.page.title || '',
        length,
      },
    });
  } catch (error) {
    console.warn('[SI] writeSummaryCache failed', error);
  }
}

async function showCachedSummary(length) {
  const token = ++state.cacheToken;
  const cached = await readSummaryCache(length);
  if (token !== state.cacheToken) return;
  if (state.busy && state.busyKind === 'summary') return;
  if (cached) {
    state.summary = { status: 'cached', text: cached.text, stamp: Number(cached.at) || 0, error: '' };
  } else {
    state.summary = { status: 'idle', text: '', stamp: 0, error: '' };
  }
  renderSummary();
}

/* --------------------------------------------------------------------------
   Summary rendering helpers
   -------------------------------------------------------------------------- */

function lengthMeta(length) {
  const fromLib = (SUMMARY_LENGTHS && SUMMARY_LENGTHS[length]) || {};
  const fallback = LENGTH_FALLBACK[length] || {};
  return {
    label: fromLib.label || fallback.label || length,
    hint: fromLib.hint || fallback.hint || '',
  };
}

/** Session-scoped settings view whose summary length matches the picker. */
function summarySettingsWithLength(length) {
  const base = state.settings || {};
  return {
    ...base,
    summary: { ...(base.summary || {}), length: LENGTH_ORDER.includes(length) ? length : 'standard' },
  };
}

function syncLengthButtons() {
  const disabled = state.busy || state.pageState !== 'ready';
  const label = lengthMeta(state.length).label;

  if (els.lengthTrigger) {
    els.lengthTrigger.disabled = disabled;
    els.lengthTrigger.setAttribute('aria-expanded', String(state.lengthMenuOpen));
    els.lengthTrigger.title = `摘要长度：${label}（点击切换，默认标准）`;
  }
  if (els.lengthTriggerValue) els.lengthTriggerValue.textContent = label;

  els.lengthItems.forEach((item) => {
    item.setAttribute('aria-checked', String(item.dataset.length === state.length));
    item.disabled = disabled;
  });

  if ((disabled || state.pageState !== 'ready') && state.lengthMenuOpen) {
    setLengthMenu(false);
  }
  if (els.lengthMenu) els.lengthMenu.hidden = !state.lengthMenuOpen;
}

/** The length menu is a rare-action popover: open on demand, close on pick/Esc/outside. */
function setLengthMenu(open) {
  const next = Boolean(open) && !state.busy && state.pageState === 'ready';
  state.lengthMenuOpen = next;
  if (els.lengthMenu) els.lengthMenu.hidden = !next;
  if (els.lengthTrigger) els.lengthTrigger.setAttribute('aria-expanded', String(next));
  if (next) {
    const active = els.lengthItems.find((item) => item.dataset.length === state.length);
    if (active) active.focus({ preventScroll: true });
  }
}

function updateLengthHint() {
  let hint = '';
  const summary = state.summary;
  if (state.pageState === 'booting' || state.pageState === 'loading') {
    hint = '读取中…';
  } else if (state.pageState === 'error') {
    hint = '';
  } else if (summary.status === 'streaming') {
    hint = state.thinking ? '正在思考…' : '正在书写…';
  } else if (summary.status === 'cached' && summary.stamp) {
    hint = '上次摘要 · ' + sinceLabel(summary.stamp);
  } else if (summary.status === 'stopped') {
    hint = '已停止';
  } else if (summary.status === 'done') {
    hint = '刚刚生成';
  } else {
    // Idle: the section header stays quiet — length lives in the small picker.
    hint = '';
  }
  els.summaryHint.textContent = hint;
}

function safeHtml(markdown) {
  try {
    const result = renderMarkdown(String(markdown || ''));
    if (result && typeof result.html === 'string') return result.html;
  } catch (error) {
    console.warn('[SI] renderMarkdown failed', error);
  }
  return '<p class="render-fallback">内容暂时无法渲染。</p>';
}

function decorateContent(root) {
  if (!root) return;
  const blocks = state.page && Array.isArray(state.page.blocks) ? state.page.blocks : null;
  const blockMap = blocks ? new Map(blocks.map((block) => [block.id, block])) : null;
  root.querySelectorAll('.si-cite').forEach((node) => {
    const blockId = node.getAttribute('data-block-id') || '';
    const number = node.textContent || '';
    const block = blockMap ? blockMap.get(blockId) : null;
    node.setAttribute('role', 'button');
    node.setAttribute('tabindex', '0');
    node.setAttribute('aria-label', '脚注 ' + number + '：跳到原文' + (block && block.text ? '「' + truncate(block.text, 30) + '」' : ''));
    if (block && block.text) {
      node.title = '「' + truncate(block.text, 80) + '」';
    } else {
      node.title = '跳到引用原文';
    }
  });

  // Link hygiene: the model can repeat links it found in the page, so an anchor
  // saying "点这里" must not hide its real destination. External hosts are shown
  // inline instead of being trusted.
  const pageHost = (function () {
    try {
      return new URL(state.page && state.page.url ? state.page.url : '').hostname.replace(/^www\./, '');
    } catch (error) {
      return '';
    }
  })();

  root.querySelectorAll('a[href]').forEach((link) => {
    const href = link.getAttribute('href') || '';
    link.setAttribute('rel', 'noopener noreferrer nofollow');
    if (/^mailto:/i.test(href)) {
      link.setAttribute('data-external', 'mail');
      link.setAttribute('data-host', '邮件');
      return;
    }
    let host = '';
    try {
      host = new URL(href).hostname.replace(/^www\./, '');
    } catch (error) {
      return;
    }
    if (!host) return;
    if (pageHost && host === pageHost) return;
    link.setAttribute('data-external', 'web');
    link.setAttribute('data-host', host);
    if (!link.title) link.title = `外部链接：${host}\n${href}`;
  });
}

/**
 * Schedule one coalesced repaint.
 *
 * requestAnimationFrame is the right primitive while the panel is visible, but it
 * never fires while the tab is hidden (panel backgrounded, dock occluded, or the
 * side panel not yet shown) — the answer would stream in and never paint. Pairing
 * the frame with a short timeout keeps the stream correct in every visibility state.
 *
 * @param {() => void} callback
 * @returns {{cancel: () => void}}
 */
function scheduleFrame(callback) {
  let finished = false;
  const handle = {
    raf: 0,
    timer: 0,
    cancel() {
      if (finished) return;
      finished = true;
      if (handle.raf) window.cancelAnimationFrame(handle.raf);
      if (handle.timer) window.clearTimeout(handle.timer);
      handle.raf = 0;
      handle.timer = 0;
    },
  };
  const run = () => {
    if (finished) return;
    handle.cancel();
    callback();
  };
  handle.raf = window.requestAnimationFrame(run);
  handle.timer = window.setTimeout(run, 90);
  return handle;
}

function appendCaret(container) {
  if (!container) return;
  const caret = document.createElement('span');
  caret.className = 'si-caret';
  caret.setAttribute('aria-hidden', 'true');
  let host = container;
  const last = container.lastElementChild;
  if (last) {
    if (/^(UL|OL)$/.test(last.tagName)) {
      host = last.lastElementChild || last;
    } else if (/^(P|LI|H[1-6]|BLOCKQUOTE|TD|DD|DT|FIGCAPTION|PRE)$/.test(last.tagName)) {
      host = last;
    }
  }
  host.appendChild(caret);
}

function renderSummary() {
  const page = state.page;
  const summary = state.summary;
  const streaming = summary.status === 'streaming';
  const hasText = typeof summary.text === 'string' && summary.text.trim().length > 0;
  const showOutput = hasText && ['streaming', 'done', 'cached', 'stopped', 'error'].includes(summary.status);
  const showEmpty = Boolean(page) && state.pageState === 'ready' && summary.status === 'idle';
  const showError = state.pageState === 'error' || summary.status === 'error';

  els.summaryLoading.hidden = !(state.pageState === 'booting' || state.pageState === 'loading');
  els.summaryEmpty.hidden = !showEmpty;
  els.summaryError.hidden = !showError;

  if (showOutput) {
    els.summaryOutput.hidden = false;
    els.summaryOutput.innerHTML = safeHtml(summary.text);
    decorateContent(els.summaryOutput);
    if (streaming) appendCaret(els.summaryOutput);
    els.summaryOutput.setAttribute('aria-busy', String(streaming));
  } else {
    els.summaryOutput.hidden = true;
    els.summaryOutput.textContent = '';
    els.summaryOutput.setAttribute('aria-busy', 'false');
  }

  if (state.pageState === 'error') {
    els.summaryErrorText.textContent = state.pageError || '无法读取这一页。';
    els.summaryRetry.textContent = '重试读取';
  } else if (summary.status === 'error') {
    els.summaryErrorText.textContent = summary.error || '生成失败，请稍后重试。';
    els.summaryRetry.textContent = '重试';
  }

  const showActions =
    streaming ||
    summary.status === 'done' ||
    summary.status === 'cached' ||
    summary.status === 'stopped' ||
    (summary.status === 'error' && hasText);
  els.summaryActions.hidden = !showActions;
  els.summaryStop.hidden = !(streaming && state.busyKind === 'summary');
  els.summaryRegen.hidden = streaming;
  els.summaryCopy.hidden = !hasText || streaming;
  els.summaryStamp.hidden = streaming;
  els.summaryRegen.disabled = state.busy || !page;
  els.summaryCopy.disabled = state.busy;
  els.summaryStamp.textContent =
    !streaming && (summary.status === 'done' || summary.status === 'cached') && summary.stamp
      ? '缓存 · ' + sinceLabel(summary.stamp)
      : '';

  syncLengthButtons();
  updateLengthHint();
}

function paintSummaryStream(text) {
  if (state.summary.status !== 'streaming') return;
  els.summaryOutput.hidden = false;
  els.summaryOutput.innerHTML = safeHtml(text);
  decorateContent(els.summaryOutput);
  appendCaret(els.summaryOutput);
  els.summaryOutput.setAttribute('aria-busy', 'true');
}

/* --------------------------------------------------------------------------
   Summary generation
   -------------------------------------------------------------------------- */

function mergeDelta(accumulated, payload) {
  if (typeof payload === 'string') return accumulated + payload;
  if (!payload || typeof payload !== 'object') return accumulated;
  if (typeof payload.text === 'string' && payload.text.length >= accumulated.length) return payload.text;
  if (typeof payload.delta === 'string') return accumulated + payload.delta;
  return accumulated;
}

async function generateSummary(requestedLength) {
  if (state.busy) return;
  if (state.pageState !== 'ready' || !state.page) {
    showToast('页面内容还没有读取完成。');
    return;
  }
  if (state.missingConfig) {
    nudgeConfig();
    return;
  }

  const targetLength = LENGTH_ORDER.includes(requestedLength) ? requestedLength : state.length;
  state.length = targetLength;
  syncLengthButtons();
  const gen = ++state.genToken;
  const controller = new AbortController();
  state.abort = controller;
  state.summary = { status: 'streaming', text: '', stamp: 0, error: '' };
  setBusy(true, 'summary');
  renderSummary();
  announce('正在生成摘要。');

  let accumulated = '';
  let frame = null;

  const paint = () => {
    frame = null;
    if (gen !== state.genToken) return;
    state.summary.text = accumulated;
    paintSummaryStream(accumulated);
    updateLengthHint();
  };

  try {
    // The picker chooses a length for this session; make sure the prompt actually
    // reflects it (buildSummaryMessages reads settings.summary.length).
    const messages = buildSummaryMessages({
      page: state.page,
      settings: summarySettingsWithLength(targetLength),
    });
    const result = await runChat({
      settings: state.settings,
      messages,
      providerId: state.settings.activeProvider,
      signal: controller.signal,
      onDelta: (payload) => {
        // deepseek-reasoner / Ollama "thinking" deltas are not part of the answer.
        if (payload && typeof payload === 'object' && payload.reasoning) {
          if (!state.thinking) {
            state.thinking = true;
            updateComposerState();
            updateLengthHint();
          }
          return;
        }
        if (state.thinking) {
          state.thinking = false;
          updateComposerState();
        }
        accumulated = mergeDelta(accumulated, payload);
        if (!frame) frame = scheduleFrame(paint);
      },
    });
    noteAutoProvider(result);
    if (frame) {
      frame.cancel();
      frame = null;
    }
    if (gen !== state.genToken) return;

    const finalText = result && typeof result.text === 'string' && result.text.trim() ? result.text : accumulated;
    if (!finalText.trim()) {
      throw friendly('模型没有返回内容。请重试，或换一个更短的摘要长度。');
    }
    state.summary = { status: 'done', text: finalText, stamp: Date.now(), error: '' };
    announce('摘要完成。');
  } catch (error) {
    if (frame) {
      frame.cancel();
      frame = null;
    }
    if (gen !== state.genToken) return;
    if (wasAborted(error)) {
      state.summary = {
        status: accumulated.trim() ? 'stopped' : 'idle',
        text: accumulated,
        stamp: 0,
        error: '',
      };
      announce('已停止生成。');
    } else {
      console.warn('[SI] summary generation failed', error);
      state.summary = {
        status: 'error',
        text: accumulated,
        stamp: 0,
        error: userMessage(error),
      };
      announce('摘要生成失败。');
    }
  } finally {
    if (gen === state.genToken) {
      state.abort = null;
      setBusy(false);
      renderSummary();
      if (state.summary.status === 'done' && state.summary.text) {
        await writeSummaryCache(targetLength, state.summary.text);
      }
    }
  }
}

async function chooseLength(length) {
  if (state.busy || !LENGTH_ORDER.includes(length)) return;
  state.lengthTouched = true;
  state.length = length;
  syncLengthButtons();
  updateLengthHint();
  if (state.pageState !== 'ready' || !state.page) return;

  const token = ++state.cacheToken;
  const cached = await readSummaryCache(length);
  if (token !== state.cacheToken) return;
  if (cached) {
    state.summary = { status: 'cached', text: cached.text, stamp: Number(cached.at) || 0, error: '' };
    renderSummary();
    announce('已载入上次的' + lengthMeta(length).label + '摘要。');
    return;
  }
  await generateSummary(length);
}

async function copySummary() {
  const text = state.summary.text;
  if (!text || !text.trim()) return;
  const ok = await copyText(text);
  showToast(ok ? '摘要已复制。' : '复制失败，请手动选择文本。');
}

/* --------------------------------------------------------------------------
   Chat
   -------------------------------------------------------------------------- */

function buildHistory() {
  const messages = state.chat.messages;
  const history = [];
  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i];
    if (!message || message.role !== 'user' || message.status !== 'done') continue;
    const next = messages[i + 1];
    if (
      next &&
      next.role === 'assistant' &&
      next.status === 'done' &&
      typeof next.text === 'string' &&
      next.text.trim()
    ) {
      history.push({ role: 'user', content: message.text });
      history.push({ role: 'assistant', content: next.text });
      i += 1;
    }
  }
  return history;
}

function messageHtml(message) {
  if (message.role !== 'assistant') return '';
  if (message.htmlCache && message.htmlCache.text === message.text) return message.htmlCache.html;
  const html = safeHtml(message.text);
  message.htmlCache = { text: message.text, html };
  return html;
}

function buildTurn(message, index) {
  const turn = document.createElement('article');
  turn.className = 'turn turn--' + message.role;
  turn.dataset.index = String(index);

  const label = document.createElement('div');
  label.className = 'turn__label';
  const labelText = document.createElement('span');
  labelText.className = 'turn__label-text';
  labelText.textContent = message.role === 'user' ? '你 · YOU' : '答 · ANSWER';
  label.appendChild(labelText);
  const rule = document.createElement('span');
  rule.className = 'turn__rule';
  rule.setAttribute('aria-hidden', 'true');
  label.appendChild(rule);

  let noteText = '';
  if (message.role === 'assistant') {
    if (message.status === 'streaming') noteText = '正在书写';
    else if (message.status === 'stopped' || message.aborted) noteText = '已停止';
    else if (message.status === 'error') noteText = '未能完成';
  }
  if (noteText) {
    const note = document.createElement('span');
    note.className = 'turn__note';
    note.textContent = noteText;
    label.appendChild(note);
  }
  turn.appendChild(label);

  const body = document.createElement('div');
  body.className = 'turn__body' + (message.role === 'assistant' ? ' prose' : '');
  if (message.role === 'user') {
    body.textContent = message.text;
  } else if (message.text) {
    body.innerHTML = messageHtml(message);
    decorateContent(body);
  }
  if (message.role === 'assistant' && message.status === 'streaming') {
    appendCaret(body);
  }
  if (message.role === 'assistant' && message.status === 'error' && message.error) {
    const errorLine = document.createElement('p');
    errorLine.className = 'turn__error';
    errorLine.textContent = message.error;
    body.appendChild(errorLine);
  }
  turn.appendChild(body);

  if (message.role === 'assistant') {
    const foot = document.createElement('div');
    foot.className = 'turn__foot';

    if (message.status === 'streaming') {
      const stop = document.createElement('button');
      stop.type = 'button';
      stop.className = 'btn btn--stop btn--sm';
      stop.dataset.stop = '1';
      stop.setAttribute('aria-label', '停止生成');
      stop.textContent = '停止';
      const dot = document.createElement('span');
      dot.className = 'stop-dot';
      dot.setAttribute('aria-hidden', 'true');
      stop.appendChild(dot);
      foot.appendChild(stop);
    } else if (message.status === 'error') {
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'btn btn--accent btn--sm';
      retry.dataset.retryAnswer = '1';
      retry.textContent = '重试';
      foot.appendChild(retry);
    }

    if ((message.status === 'done' || message.status === 'stopped') && message.text && message.text.trim()) {
      const copy = document.createElement('button');
      copy.type = 'button';
      copy.className = 'tiny-btn';
      copy.dataset.copyIndex = String(index);
      copy.setAttribute('aria-label', '复制这条回答');
      copy.textContent = '复制';
      foot.appendChild(copy);
    }

    if (foot.childElementCount > 0) turn.appendChild(foot);
  }

  return turn;
}

function renderChat() {
  const messages = state.chat.messages;
  const pageError = state.pageState === 'error';
  const ready = state.pageState === 'ready';

  els.chatEmpty.hidden = !(ready && messages.length === 0);
  els.chatError.hidden = !pageError;
  els.chatErrorText.textContent = pageError ? state.pageError || '无法读取这一页，暂时不能提问。' : '';
  els.chatClear.hidden = messages.length === 0;
  els.chatClear.disabled = state.busy || messages.length === 0;

  els.chatLog.textContent = '';
  messages.forEach((message, index) => {
    els.chatLog.appendChild(buildTurn(message, index));
  });
}

function rememberScroll() {
  const gap = els.pane.scrollHeight - els.pane.scrollTop - els.pane.clientHeight;
  if (state.view === 'chat') state.pinned = gap < 72;
}

function scrollChatToBottom(behavior) {
  if (state.view !== 'chat') return;
  try {
    els.pane.scrollTo({ top: els.pane.scrollHeight, behavior: behavior || 'auto' });
  } catch (error) {
    els.pane.scrollTop = els.pane.scrollHeight;
  }
}

async function sendQuestion(rawQuestion) {
  const question = String(rawQuestion || '').trim();
  if (!question) return;
  if (state.busy) {
    showToast('正在生成，请稍候或先停止。');
    return;
  }
  if (state.pageState !== 'ready' || !state.page) {
    showToast('页面还没有读取完成，请稍候或重试。');
    return;
  }
  if (state.missingConfig) {
    nudgeConfig();
    return;
  }
  if (state.view !== 'chat') setView('chat', { silent: true });

  const history = buildHistory();
  const gen = ++state.genToken;
  const controller = new AbortController();
  state.abort = controller;

  const userMessage = { role: 'user', text: question, status: 'done' };
  const assistantMessage = { role: 'assistant', text: '', status: 'streaming', error: '' };
  state.chat.messages.push(userMessage, assistantMessage);
  els.input.value = '';
  autosizeInput();
  state.pinned = true;
  setBusy(true, 'chat');
  renderChat();
  scrollChatToBottom();
  announce('正在生成回答。');

  let accumulated = '';
  let frame = null;

  const paint = () => {
    frame = null;
    if (gen !== state.genToken) return;
    assistantMessage.text = accumulated;
    renderChat();
    if (state.pinned) scrollChatToBottom();
  };

  try {
    const messages = buildChatMessages({
      page: state.page,
      settings: state.settings,
      history,
      question,
    });
    const result = await runChat({
      settings: state.settings,
      messages,
      providerId: state.settings.activeProvider,
      signal: controller.signal,
      onDelta: (payload) => {
        if (payload && typeof payload === 'object' && payload.reasoning) {
          if (!state.thinking) {
            state.thinking = true;
            updateComposerState();
          }
          return;
        }
        if (state.thinking) {
          state.thinking = false;
          updateComposerState();
        }
        accumulated = mergeDelta(accumulated, payload);
        if (!frame) frame = scheduleFrame(paint);
      },
    });
    noteAutoProvider(result);
    if (frame) {
      frame.cancel();
      frame = null;
    }
    if (gen !== state.genToken) return;

    const finalText = result && typeof result.text === 'string' && result.text.trim() ? result.text : accumulated;
    assistantMessage.text = finalText;
    if (finalText.trim()) {
      assistantMessage.status = 'done';
      announce('回答完成。');
    } else {
      assistantMessage.status = 'error';
      assistantMessage.error = '模型没有返回内容，请重试。';
      announce('回答为空。');
    }
  } catch (error) {
    if (frame) {
      frame.cancel();
      frame = null;
    }
    if (gen !== state.genToken) return;
    assistantMessage.text = accumulated;
    if (wasAborted(error)) {
      assistantMessage.aborted = true;
      assistantMessage.status = accumulated.trim() ? 'stopped' : 'error';
      if (!accumulated.trim()) assistantMessage.error = '已停止。';
      announce('已停止生成。');
    } else {
      console.warn('[SI] chat generation failed', error);
      assistantMessage.status = 'error';
      assistantMessage.error = userMessage(error);
      announce('回答失败，请重试。');
    }
  } finally {
    if (gen === state.genToken) {
      state.abort = null;
      setBusy(false);
      renderChat();
      if (state.pinned) scrollChatToBottom();
    }
  }
}

function retryAnswer() {
  if (state.busy) return;
  const messages = state.chat.messages;
  while (
    messages.length > 0 &&
    messages[messages.length - 1].role === 'assistant' &&
    messages[messages.length - 1].status === 'error'
  ) {
    messages.pop();
  }
  const last = messages.length > 0 ? messages[messages.length - 1] : null;
  if (last && last.role === 'user') {
    const question = last.text;
    messages.pop();
    renderChat();
    sendQuestion(question);
    return;
  }
  showToast('没有可以重试的问题。');
}

function clearChat() {
  if (state.busy) return;
  state.chat.messages = [];
  renderChat();
  announce('对话已清空。');
  showToast('对话已清空。');
  if (state.pageState === 'ready') {
    try {
      els.input.focus();
    } catch (error) {
      /* ignore */
    }
  }
}

async function copyChatMessage(index) {
  const message = state.chat.messages[index];
  if (!message || !message.text || !message.text.trim()) return;
  const ok = await copyText(message.text);
  showToast(ok ? '回答已复制。' : '复制失败，请手动选择。');
}

function copyText(text) {
  const value = String(text || '');
  if (!value) return Promise.resolve(false);
  try {
    return navigator.clipboard.writeText(value).then(
      () => true,
      () => legacyCopy(value)
    );
  } catch (error) {
    return Promise.resolve(legacyCopy(value));
  }
}

function legacyCopy(text) {
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.top = '-1000px';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  } catch (error) {
    return false;
  }
}

/* --------------------------------------------------------------------------
   Citations -> content script
   -------------------------------------------------------------------------- */

async function revealBlock(blockId) {
  if (!blockId) return;
  if (state.tabId === null || state.pageState !== 'ready') {
    showToast('还没有连接到这一页。');
    return;
  }
  try {
    const response = await sendToTab(state.tabId, { type: 'SI_REVEAL', blockId }, 4000);
    if (!response || response.ok === false) throw new Error('reveal failed');
  } catch (error) {
    console.warn('[SI] reveal failed', error);
    showToast('无法在页面上定位这段原文，页面可能已刷新。');
  }
}

/* --------------------------------------------------------------------------
   Busy / composer state
   -------------------------------------------------------------------------- */

function setBusy(busy, kind) {
  state.busy = Boolean(busy);
  state.busyKind = state.busy ? kind || state.busyKind || 'summary' : null;
  state.thinking = false;
  document.body.dataset.busy = state.busy ? '1' : '0';
  syncLengthButtons();
  updateComposerState();
  updateLengthHint();
}

function stopGeneration() {
  const controller = state.abort;
  if (!controller) return;
  try {
    controller.abort();
  } catch (error) {
    console.warn('[SI] abort failed', error);
  }
}

function composerHintText() {
  if (!state.settings) return '正在读取设置…';
  if (state.missingConfig) return '尚未配置模型后端';
  if (state.busy) {
    if (state.thinking) return '模型正在思考…';
    return state.busyKind === 'summary' ? '正在生成摘要…' : '正在生成回答…';
  }
  if (state.pageState !== 'ready') return '等待页面读取…';
  return 'Enter 发送 · Shift+Enter 换行';
}

function updateComposerState() {
  const pageReady = state.pageState === 'ready';
  const hasInput = els.input.value.trim().length > 0;

  els.input.disabled = !pageReady;
  els.input.placeholder = state.view === 'summary' ? '就这一页提问…' : '继续追问…';
  els.composerLabel.textContent = state.view === 'summary' ? '提问 · 将切换到对话' : '追问 · Ask';
  els.composerHint.textContent = composerHintText();

  els.sendBtn.hidden = state.busy;
  els.stopBtn.hidden = !state.busy;
  els.sendBtn.disabled = !pageReady || state.busy || !hasInput;
  els.stopBtn.disabled = !state.busy;
}

function autosizeInput() {
  const input = els.input;
  input.style.height = 'auto';
  const max = IS_DOCK ? 104 : 148;
  input.style.height = String(Math.min(input.scrollHeight || 36, max)) + 'px';
}

function submitComposer() {
  if (state.busy) return;
  const question = els.input.value.trim();
  if (!question) return;
  sendQuestion(question);
}

/* --------------------------------------------------------------------------
   Views
   -------------------------------------------------------------------------- */

function setView(view, options) {
  if (view !== 'summary' && view !== 'chat') return;
  const changed = state.view !== view;
  state.view = view;
  const chat = view === 'chat';

  els.tabSummary.setAttribute('aria-selected', String(!chat));
  els.tabChat.setAttribute('aria-selected', String(chat));
  els.tabSummary.tabIndex = chat ? -1 : 0;
  els.tabChat.tabIndex = chat ? 0 : -1;
  els.viewSummary.hidden = chat;
  els.viewChat.hidden = !chat;
  updateComposerState();

  if (changed) {
    const container = chat ? els.viewChat : els.viewSummary;
    if (!prefersReduced()) revealStagger(container);
    if (!(options && options.silent)) announce(chat ? '对话视图' : '摘要视图');
    if (chat) {
      state.pinned = true;
      window.requestAnimationFrame(() => {
        scrollChatToBottom('auto');
        try {
          els.input.focus({ preventScroll: true });
        } catch (error) {
          /* ignore */
        }
      });
    }
  }
}

function onTabsKeydown(event) {
  const keys = ['ArrowLeft', 'ArrowRight', 'Home', 'End'];
  if (!keys.includes(event.key)) return;
  event.preventDefault();
  const order = ['summary', 'chat'];
  const current = order.indexOf(state.view);
  let next;
  if (event.key === 'Home') next = 0;
  else if (event.key === 'End') next = order.length - 1;
  else next = (current + (event.key === 'ArrowRight' ? 1 : order.length - 1)) % order.length;
  const target = order[next];
  setView(target);
  (target === 'summary' ? els.tabSummary : els.tabChat).focus();
}

/* --------------------------------------------------------------------------
   Event wiring
   -------------------------------------------------------------------------- */

function onDocumentClick(event) {
  const target = event.target instanceof Element ? event.target : null;
  if (!target) return;

  const cite = target.closest('.si-cite');
  if (cite) {
    event.preventDefault();
    revealBlock(cite.getAttribute('data-block-id'));
    return;
  }

  const stopButton = target.closest('[data-stop]');
  if (stopButton) {
    event.preventDefault();
    stopGeneration();
    return;
  }

  const copyButton = target.closest('[data-copy-index]');
  if (copyButton) {
    event.preventDefault();
    copyChatMessage(Number(copyButton.getAttribute('data-copy-index')));
    return;
  }

  const retryButton = target.closest('[data-retry-answer]');
  if (retryButton) {
    event.preventDefault();
    retryAnswer();
    return;
  }

  const outlineButton = target.closest('.outline__btn');
  if (outlineButton) {
    event.preventDefault();
    revealBlock(outlineButton.getAttribute('data-block-id'));
    return;
  }

  const questionButton = target.closest('[data-question]');
  if (questionButton) {
    event.preventDefault();
    if (state.busy) {
      showToast('正在生成，请稍候或先停止。');
      return;
    }
    sendQuestion(questionButton.getAttribute('data-question'));
  }
}

function onDocumentKeydown(event) {
  if (event.key === 'Escape') {
    if (state.lengthMenuOpen) {
      event.preventDefault();
      setLengthMenu(false);
      if (els.lengthTrigger) els.lengthTrigger.focus({ preventScroll: true });
      return;
    }
    if (state.busy) {
      event.preventDefault();
      stopGeneration();
    }
    return;
  }

  const target = event.target instanceof Element ? event.target : null;
  if (!target) return;
  if ((event.key === 'Enter' || event.key === ' ') && target.classList.contains('si-cite')) {
    event.preventDefault();
    revealBlock(target.getAttribute('data-block-id'));
  }
}

function bindEvents() {
  els.openOptions.addEventListener('click', () => {
    openOptions();
  });
  els.providerChip.addEventListener('click', () => {
    openOptions();
  });
  els.providerNoticeAction.addEventListener('click', () => {
    openOptions();
  });

  if (els.trustNoticeDismiss) {
    els.trustNoticeDismiss.addEventListener('click', () => {
      state.trustDismissed = true;
      renderTrust();
    });
  }

  els.tabs.addEventListener('click', (event) => {
    const button = event.target instanceof Element ? event.target.closest('[data-view]') : null;
    if (!button) return;
    setView(button.getAttribute('data-view'));
  });
  els.tabs.addEventListener('keydown', onTabsKeydown);

  if (els.lengthTrigger) {
    els.lengthTrigger.addEventListener('click', (event) => {
      event.stopPropagation();
      setLengthMenu(!state.lengthMenuOpen);
    });
  }
  els.lengthItems.forEach((item) => {
    item.addEventListener('click', () => {
      const value = item.dataset.length;
      setLengthMenu(false);
      if (els.lengthTrigger) els.lengthTrigger.focus({ preventScroll: true });
      chooseLength(value);
    });
  });
  document.addEventListener('click', (event) => {
    if (!state.lengthMenuOpen) return;
    const target = event.target instanceof Element ? event.target : null;
    if (target && (target.closest('#length-menu') || target.closest('#length-trigger'))) return;
    setLengthMenu(false);
  });

  els.summaryStart.addEventListener('click', () => {
    generateSummary(state.length);
  });
  els.summaryRetry.addEventListener('click', () => {
    if (state.pageState === 'error') refreshContext();
    else generateSummary(state.length);
  });
  els.summaryRegen.addEventListener('click', () => {
    generateSummary(state.length);
  });
  els.summaryCopy.addEventListener('click', () => {
    copySummary();
  });
  els.summaryStop.addEventListener('click', () => {
    stopGeneration();
  });

  els.chatClear.addEventListener('click', () => {
    clearChat();
  });
  els.chatRetry.addEventListener('click', () => {
    refreshContext();
  });

  els.composer.addEventListener('submit', (event) => {
    event.preventDefault();
    submitComposer();
  });

  els.input.addEventListener('input', () => {
    autosizeInput();
    updateComposerState();
  });
  els.input.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return;
    if (event.isComposing || event.keyCode === 229) return;
    if (event.shiftKey) return;
    event.preventDefault();
    submitComposer();
  });

  els.sendBtn.addEventListener('click', (event) => {
    event.preventDefault();
    submitComposer();
  });
  els.stopBtn.addEventListener('click', (event) => {
    event.preventDefault();
    stopGeneration();
  });

  els.pane.addEventListener('scroll', rememberScroll, { passive: true });
  document.addEventListener('click', onDocumentClick);
  document.addEventListener('keydown', onDocumentKeydown);

  try {
    // A panel opened as a tab (?tabId=…) is pinned to that tab, so switching tabs in
    // the browser must not re-target it.
    if (FORCED_TAB_ID === null) {
      chrome.tabs.onActivated.addListener(() => {
        scheduleContextRefresh();
      });
    }
    chrome.tabs.onUpdated.addListener((tabId, info) => {
      if (state.tabId !== null && tabId === state.tabId && info && info.status === 'complete') {
        if (FORCED_TAB_ID === null || tabId === FORCED_TAB_ID) scheduleContextRefresh();
      }
    });
  } catch (error) {
    console.warn('[SI] tab listeners unavailable', error);
  }
  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'session') {
        state.cacheToken += 1;
      }
    });
  } catch (error) {
    console.warn('[SI] storage listener unavailable', error);
  }
}

let refreshTimer = 0;
function scheduleContextRefresh() {
  window.clearTimeout(refreshTimer);
  refreshTimer = window.setTimeout(() => {
    if (state.busy) stopGeneration();
    refreshContext();
  }, 280);
}

/* --------------------------------------------------------------------------
   Boot
   -------------------------------------------------------------------------- */

async function boot() {
  document.documentElement.dataset.mode = IS_DOCK ? 'bottom' : 'side';
  bindEvents();
  applyTheme('auto');
  state.pageState = 'booting';
  renderPageState();
  renderSummary();
  renderChat();
  renderContext();
  updateComposerState();

  if (!prefersReduced()) {
    revealStagger(els.masthead);
    revealStagger(els.viewSummary);
  }

  await loadSettings();
  state.bootstrapped = true;
  await refreshContext();
  autosizeInput();
}

boot().catch((error) => {
  console.error('[SI] panel failed to start', error);
  showToast('面板初始化失败，请刷新后重试。');
});

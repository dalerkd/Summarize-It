/**
 * lib/settings.js — single source of truth for persisted settings.
 *
 * Everything lives in chrome.storage.local under one key so that the whole
 * document can be merged atomically and observed with one listener.
 * Reads always merge over DEFAULT_SETTINGS, so partially written objects
 * (older versions, manual edits, content-script patches) stay valid.
 */

export const SETTINGS_KEY = 'si_settings';

/**
 * Bumped when a stored default changes in a way existing installs must pick up.
 * v2: summary.language default flipped from "auto" (follow page language, so an
 * English site produced an English summary) to "zh" (always Chinese).
 */
export const SETTINGS_VERSION = 2;

export const DEFAULT_SETTINGS = Object.freeze({
  _version: SETTINGS_VERSION,
  activeProvider: 'deepseek', // "deepseek" | "local"
  deepseek: {
    apiKey: '',
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-chat',
    temperature: 0.3,
  },
  local: {
    baseUrl: 'http://127.0.0.1:11434',
    mode: 'auto', // "auto" | "ollama" | "openai"
    detected: '', // cached probe result: "" | "ollama" | "openai"
    model: '',
    apiKey: '',
    autoDiscover: true, // probe common local ports when the configured one is down
    temperature: 0.3,
  },
  summary: {
    length: 'standard', // "brief" | "standard" | "detailed"
    language: 'zh', // "zh" (default) | "auto" (follow the page) | "en"
    format: 'bullets', // "bullets" | "prose"
  },
  chat: {
    maxContextChars: 24000,
    includePageContext: true,
  },
  ui: {
    mode: 'side', // "side" | "bottom"
    theme: 'auto', // "auto" | "light" | "dark"
    fontFamily: 'wenkai', // "wenkai" (LXGW WenKai Screen → Microsoft YaHei → sans) | "ink" | "system"
    readingSize: 17, // px for summary/answer body, 14–24
    dockHeight: 42, // percent of viewport height
  },
  streaming: true,
});

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Deep-merge plain objects; arrays and primitives from `patch` win outright. */
export function deepMerge(base, patch) {
  if (!isPlainObject(base) || !isPlainObject(patch)) {
    return patch === undefined ? base : patch;
  }
  const out = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (isPlainObject(value) && isPlainObject(base[key])) {
      out[key] = deepMerge(base[key], value);
    } else if (value !== undefined) {
      out[key] = value;
    }
  }
  return out;
}

export function withDefaults(raw) {
  return deepMerge(structuredClone(DEFAULT_SETTINGS), isPlainObject(raw) ? raw : {});
}

function normalize(settings) {
  const s = withDefaults(settings);
  s.local.mode = ['auto', 'ollama', 'openai'].includes(s.local.mode) ? s.local.mode : 'auto';
  s.local.detected = ['ollama', 'openai'].includes(s.local.detected) ? s.local.detected : '';
  s.local.autoDiscover = s.local.autoDiscover !== false;
  s.local.baseUrl = String(s.local.baseUrl ?? '').trim();
  s.summary.length = ['brief', 'standard', 'detailed'].includes(s.summary.length)
    ? s.summary.length
    : 'standard';
  s.summary.language = ['auto', 'zh', 'en'].includes(s.summary.language) ? s.summary.language : 'auto';
  s.summary.format = ['bullets', 'prose'].includes(s.summary.format) ? s.summary.format : 'bullets';
  s.ui.mode = s.ui.mode === 'bottom' ? 'bottom' : 'side';
  s.ui.theme = ['auto', 'light', 'dark'].includes(s.ui.theme) ? s.ui.theme : 'auto';
  s.ui.fontFamily = ['wenkai', 'ink', 'system'].includes(s.ui.fontFamily) ? s.ui.fontFamily : 'wenkai';
  const readingSize = Number(s.ui.readingSize);
  s.ui.readingSize = Number.isFinite(readingSize)
    ? Math.min(24, Math.max(14, Math.round(readingSize)))
    : DEFAULT_SETTINGS.ui.readingSize;
  const maxChars = Number(s.chat.maxContextChars);
  s.chat.maxContextChars = Number.isFinite(maxChars)
    ? Math.min(100000, Math.max(4000, Math.round(maxChars)))
    : DEFAULT_SETTINGS.chat.maxContextChars;
  const dock = Number(s.ui.dockHeight);
  s.ui.dockHeight = Number.isFinite(dock) ? Math.min(85, Math.max(25, Math.round(dock))) : 42;
  s.activeProvider = s.activeProvider === 'local' ? 'local' : 'deepseek';
  return s;
}

/**
 * One-time migration for existing installs. Reading is where it has to happen:
 * every context (panel, options, background) goes through getSettings, and the
 * stored document wins over defaults, so a changed default alone would never
 * reach a user who already saved settings.
 */
function migrate(settings, raw) {
  const storedVersion = Number(raw && raw._version);
  if (storedVersion === SETTINGS_VERSION) return null;
  if (!(storedVersion >= 2) && settings.summary.language === 'auto') {
    // v1 shipped "auto" as the default, which meant an English page produced an
    // English summary; the product default is Chinese.
    settings.summary.language = 'zh';
  }
  settings._version = SETTINGS_VERSION;
  return settings;
}

export async function getSettings() {
  const stored = await chrome.storage.local.get(SETTINGS_KEY);
  const raw = stored?.[SETTINGS_KEY];
  const settings = normalize(raw);
  const hadStoredDocument = isPlainObject(raw) && Object.keys(raw).length > 0;
  const migrated = migrate(settings, isPlainObject(raw) ? raw : {});
  if (migrated && hadStoredDocument) {
    // Only persist when there was a real document to upgrade; an empty store just
    // gets the defaults, and writing them would fire a spurious change event.
    try {
      await chrome.storage.local.set({ [SETTINGS_KEY]: migrated });
    } catch {
      /* storage may be read-only while shutting down; the value is still returned */
    }
    return migrated;
  }
  return migrated || settings;
}

/**
 * Deep-merge `patch` into the stored settings and persist.
 * @param {object} patch
 * @returns {Promise<object>} the full settings after the write
 */
export async function saveSettings(patch) {
  const current = await getSettings();
  const next = normalize(deepMerge(current, patch || {}));
  next._version = SETTINGS_VERSION;
  await chrome.storage.local.set({ [SETTINGS_KEY]: next });
  return next;
}

export async function resetSettings() {
  const next = structuredClone(DEFAULT_SETTINGS);
  next._version = SETTINGS_VERSION;
  await chrome.storage.local.set({ [SETTINGS_KEY]: next });
  return next;
}

/**
 * Subscribe to settings changes (any extension context can write).
 * @returns {() => void} unsubscribe
 */
export function onSettingsChanged(callback) {
  const listener = (changes, areaName) => {
    if (areaName !== 'local' || !changes[SETTINGS_KEY]) return;
    callback(normalize(changes[SETTINGS_KEY].newValue), changes[SETTINGS_KEY].oldValue);
  };
  chrome.storage.onChanged.addListener(listener);
  return () => chrome.storage.onChanged.removeListener(listener);
}

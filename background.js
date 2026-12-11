/**
 * background.js — MV3 service worker.
 *
 * Job: decide where the UI lives (native side panel or injected bottom dock),
 * keep the toolbar/context-menu/keyboard entry points working, and route the
 * few messages that need an extension-privileged context.
 *
 * Gesture rule that shapes this file: `chrome.sidePanel.open()` may only be called
 * while the user gesture that triggered it is still alive. An `await` before the
 * call (e.g. reading settings from storage) loses that gesture and the call fails
 * with "may only be called in response to a user gesture" — silently, if the error
 * is swallowed. So the toolbar path opens the panel SYNCHRONOUSLY, using a cached
 * mode, and `openPanelOnActionClick` is kept in sync so Chrome itself can handle
 * the click. Every failure falls back to opening the panel in a real tab bound to
 * the source tab, so a click never does "nothing".
 */

import { getSettings } from './lib/settings.js';

const CONTENT_SCRIPTS = ['content/extractor.js', 'content/dock.js'];
const MENU_ID = 'si-summarize-page';
const OPEN_ERROR_KEY = 'si_last_open_error';
const RESTRICTED_PREFIXES = ['chrome://', 'chrome-extension://', 'edge://', 'about:', 'devtools://', 'view-source:'];

/** Panel mode cached for the synchronous click path. Default = side. */
let cachedMode = 'side';
let cacheReady = false;

async function ensureContentScripts(tabId) {
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: CONTENT_SCRIPTS });
    return true;
  } catch (err) {
    console.warn('[Summarize It] 无法注入内容脚本：', err?.message || err);
    return false;
  }
}

function isRestrictedUrl(url) {
  if (!url) return true;
  const lower = String(url).toLowerCase();
  if (RESTRICTED_PREFIXES.some((prefix) => lower.startsWith(prefix))) return true;
  if (lower.startsWith('https://chromewebstore.google.com/')) return true;
  if (lower.startsWith('https://chrome.google.com/webstore')) return true;
  return false;
}

/* ────────────────────────── settings cache ────────────────────────── */

function applySettings(settings) {
  cachedMode = settings?.ui?.mode === 'bottom' ? 'bottom' : 'side';
  cacheReady = true;
}

async function syncPanelBehavior() {
  try {
    const api = chrome.sidePanel;
    if (!api || typeof api.setPanelBehavior !== 'function') return;
    // Side mode → let Chrome open the panel on action click (no gesture risk at all).
    // Bottom mode → we handle the click and inject the dock.
    await api.setPanelBehavior({ openPanelOnActionClick: cachedMode === 'side' });
  } catch (err) {
    console.warn('[Summarize It] setPanelBehavior 失败：', err?.message || err);
  }
}

async function refreshCachedSettings() {
  try {
    applySettings(await getSettings());
  } catch (err) {
    console.warn('[Summarize It] 读取设置失败：', err?.message || err);
  }
  await syncPanelBehavior();
  return cachedMode;
}

/* ────────────────────────── open paths ────────────────────────── */

async function recordOpenError(message) {
  try {
    await chrome.storage.session.set({
      [OPEN_ERROR_KEY]: { message: String(message || '').slice(0, 300), at: Date.now() },
    });
  } catch {
    /* session storage is unavailable in some Chrome versions */
  }
}

/**
 * Fallback that always produces a visible result: open the panel as a normal tab,
 * bound to the tab the user was looking at (`?tabId=`). Used when the side panel
 * cannot be opened (missing gesture, policy, unsupported window type).
 */
async function openPanelInTab(tab) {
  try {
    const base = chrome.runtime.getURL('panel/panel.html');
    const url = tab && typeof tab.id === 'number' ? `${base}?tabId=${encodeURIComponent(tab.id)}` : base;
    await chrome.tabs.create({ url, active: true });
    return true;
  } catch (err) {
    console.warn('[Summarize It] 兜底打开标签页失败：', err?.message || err);
    return false;
  }
}

/**
 * Open the native side panel synchronously (keeps the user gesture).
 * @returns {boolean} true when the call was issued
 */
function openSidePanelSync(tab, source) {
  const api = chrome.sidePanel;
  if (!api || typeof api.open !== 'function') return false;
  let result;
  try {
    result = api.open({ windowId: tab.windowId });
  } catch (err) {
    void handleOpenFailure(tab, err, source);
    return true;
  }
  if (result && typeof result.catch === 'function') {
    result.catch((err) => {
      void handleOpenFailure(tab, err, source);
    });
  }
  return true;
}

async function handleOpenFailure(tab, err, source) {
  const message = String(err?.message || err || 'unknown error');
  console.warn(`[Summarize It] 侧栏打开失败（${source}）：${message}`);
  await recordOpenError(message);
  await openPanelInTab(tab);
}

async function openDock(tab) {
  if (!tab || typeof tab.id !== 'number') return false;
  if (isRestrictedUrl(tab.url)) {
    // The dock cannot be injected into browser pages; show the settings page instead
    // of failing silently.
    await openPanelInTab(tab);
    return false;
  }
  const injected = await ensureContentScripts(tab.id);
  if (!injected) return false;
  try {
    const response = await chrome.tabs.sendMessage(tab.id, { type: 'SI_TOGGLE_DOCK' });
    return Boolean(response && response.ok);
  } catch {
    return false;
  }
}

/**
 * Single synchronous entry point for toolbar click / context menu / shortcut.
 * Never awaits before opening the side panel.
 */
function activatePanel(tab, source) {
  if (!tab || typeof tab.id !== 'number') {
    void refreshCachedSettings();
    return;
  }

  if (cachedMode === 'bottom') {
    void openDock(tab).then((ok) => {
      if (!ok) void openPanelInTab(tab);
    });
    void refreshCachedSettings();
    return;
  }

  const issued = openSidePanelSync(tab, source);
  if (!issued) {
    // No sidePanel API at all (older Chrome): fall back to a tab.
    void openPanelInTab(tab);
  }
  void refreshCachedSettings();
}

/* ────────────────────────── lifecycle ────────────────────────── */

// Warm the cache as soon as the worker starts, so the first click is accurate.
void refreshCachedSettings();

chrome.runtime.onInstalled.addListener((details) => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: MENU_ID,
      title: '用 Summarize It 总结此页',
      contexts: ['page', 'selection'],
    });
  });

  void refreshCachedSettings();

  if (details.reason === 'install') {
    chrome.tabs.create({ url: chrome.runtime.getURL('options/options.html?welcome=1') });
  }
});

chrome.runtime.onStartup.addListener(() => {
  void refreshCachedSettings();
});

if (chrome.storage && chrome.storage.onChanged) {
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local' || !changes.si_settings) return;
    applySettings(changes.si_settings.newValue);
    void syncPanelBehavior();
  });
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== MENU_ID) return;
  activatePanel(tab, 'context-menu');
});

chrome.action.onClicked.addListener((tab) => {
  activatePanel(tab, 'action');
});

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== 'toggle-panel') return;
  // A shortcut has no synchronous window id; the panel open may lose the gesture,
  // in which case the tab fallback keeps the shortcut useful.
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) return;
  if (cachedMode === 'bottom') {
    if (!(await openDock(tab))) await openPanelInTab(tab);
    return;
  }
  const api = chrome.sidePanel;
  try {
    await api.open({ windowId: tab.windowId });
  } catch (err) {
    await handleOpenFailure(tab, err, 'command');
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message.type !== 'string') return false;

  switch (message.type) {
    case 'SI_OPEN_OPTIONS':
      chrome.runtime.openOptionsPage();
      sendResponse({ ok: true });
      return false;

    case 'SI_OPEN_SIDE_PANEL': {
      chrome.tabs
        .query({ active: true, currentWindow: true })
        .then(async ([tab]) => {
          if (!tab) return false;
          try {
            await chrome.sidePanel.open({ windowId: tab.windowId });
            return true;
          } catch (err) {
            await recordOpenError(String(err?.message || err));
            return false;
          }
        })
        .then((ok) => sendResponse({ ok: Boolean(ok) }))
        .catch(() => sendResponse({ ok: false }));
      return true;
    }

    /** Diagnostics: lets the options page show why the last open failed. */
    case 'SI_OPEN_DIAGNOSTICS': {
      chrome.storage.session
        .get(OPEN_ERROR_KEY)
        .then((stored) => {
          sendResponse({
            ok: true,
            mode: cachedMode,
            cacheReady,
            sidePanel: Boolean(chrome.sidePanel && chrome.sidePanel.open),
            lastError: stored?.[OPEN_ERROR_KEY] || null,
          });
        })
        .catch(() => sendResponse({ ok: false }));
      return true;
    }

    case 'SI_DOCK_STATE':
      sendResponse({ ok: true });
      return false;

    case 'SI_PING':
      sendResponse({ ok: true, version: chrome.runtime.getManifest().version });
      return false;

    default:
      return false;
  }
});

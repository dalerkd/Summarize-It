/**
 * content/dock.js — "Summarize It" floating bottom dock.
 *
 * Classic content script (IIFE, no ES modules, zero dependencies), injected by
 * manifest.json right after content/extractor.js.
 *
 * Owns exactly one message: SI_TOGGLE_DOCK ({force?, height?}) ->
 * {ok:true, open:boolean}. It builds a fixed bottom panel holding an iframe of
 * panel/panel.html?dock=1 inside a CLOSED shadow root, lets the user drag the
 * top edge to resize (persisted to chrome.storage.local -> si_settings.ui.dockHeight,
 * everything else in the stored object is preserved verbatim), closes on
 * Escape, and shows a small launcher capsule while the dock is closed.
 *
 * All listeners are installed once (double-injection guard) and every message
 * branch is defensive: a broken page or an invalidated extension context must
 * never produce an uncaught exception. Messages owned by other content scripts
 * are left unanswered (listener returns undefined).
 */
(function () {
  'use strict';

  const GLOBAL_KEY = '__SI_dock';
  if (globalThis[GLOBAL_KEY]) return; // double injection guard

  const HOST_ID = 'si-dock-root';
  const SETTINGS_KEY = 'si_settings';
  const PANEL_URL_PATH = 'panel/panel.html?dock=1';

  const MIN_HEIGHT = 25;
  const MAX_HEIGHT = 85;
  const DEFAULT_HEIGHT = 42;
  const Z_INDEX = '2147483647';
  const PERSIST_DELAY = 260;

  const FRAME_CLASS = 'si-frame';
  const HANDLE_CLASS = 'si-handle';
  const IFRAME_CLASS = 'si-iframe';
  const CLOSE_CLASS = 'si-close';
  const LAUNCHER_CLASS = 'si-launcher';
  const LAUNCHER_DOT_CLASS = 'si-launcher-dot';
  const STYLE_ID = 'si-dock-style';

  const DOCK_CSS = [
    ':host { all: initial; }',
    '*, *::before, *::after { box-sizing: border-box; }',
    '.' + FRAME_CLASS + ' {',
    '  position: fixed; left: 0; right: 0; bottom: 0;',
    '  display: none; flex-direction: column; height: 42vh;',
    '  z-index: ' + Z_INDEX + '; pointer-events: auto;',
    '  background: #F6F2EA; border-top: 1px solid #E2DACC;',
    '  box-shadow: 0 -10px 36px rgba(27, 23, 19, 0.22);',
    '  font-family: "Segoe UI Variable Text", "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;',
    '}',
    '.' + FRAME_CLASS + '[data-open="true"] { display: flex; animation: si-dock-rise 180ms ease-out; }',
    '.' + HANDLE_CLASS + ' {',
    '  position: relative; flex: 0 0 12px; height: 12px;',
    '  cursor: ns-resize; touch-action: none; background: #F6F2EA;',
    '  display: flex; align-items: center; justify-content: center;',
    '}',
    '.' + HANDLE_CLASS + '::before {',
    '  content: ""; width: 46px; height: 4px; border-radius: 999px;',
    '  background: #E2DACC; transition: background-color 160ms ease;',
    '}',
    '.' + HANDLE_CLASS + '[data-dragging="true"]::before,',
    '.' + HANDLE_CLASS + ':hover::before { background: #BF3B26; }',
    '.' + CLOSE_CLASS + ' {',
    '  position: absolute; right: 8px; top: -2px; width: 18px; height: 18px;',
    '  padding: 0; display: flex; align-items: center; justify-content: center;',
    '  border: 1px solid transparent; border-radius: 6px; background: transparent;',
    '  color: #6B6257; font: 15px/1 "Segoe UI", sans-serif; cursor: pointer;',
    '}',
    '.' + CLOSE_CLASS + ':hover { color: #BF3B26; border-color: #E2DACC; background: #FFFDF7; }',
    '.' + CLOSE_CLASS + ':focus-visible { outline: 2px solid #BF3B26; outline-offset: 1px; }',
    '.' + IFRAME_CLASS + ' {',
    '  flex: 1 1 auto; width: 100%; height: 100%; min-height: 0;',
    '  display: block; border: 0; background: #F6F2EA;',
    '}',
    '.' + LAUNCHER_CLASS + ' {',
    '  position: fixed; right: 18px; bottom: 18px;',
    '  z-index: ' + Z_INDEX + '; pointer-events: auto;',
    '  display: none; align-items: center; gap: 7px;',
    '  height: 36px; padding: 0 14px;',
    '  border: 1px solid #E2DACC; border-radius: 999px;',
    '  background: #FFFDF7; color: #1B1713;',
    '  font: 600 13px/1 "Segoe UI Variable Text", "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;',
    '  box-shadow: 0 6px 20px rgba(27, 23, 19, 0.18);',
    '  cursor: pointer; user-select: none; -webkit-user-select: none;',
    '  transition: transform 160ms ease, box-shadow 160ms ease;',
    '}',
    '.' + LAUNCHER_CLASS + '[data-visible="true"] { display: inline-flex; animation: si-dock-fade 180ms ease-out; }',
    '.' + LAUNCHER_CLASS + ':hover { transform: translateY(-1px); box-shadow: 0 9px 24px rgba(27, 23, 19, 0.22); }',
    '.' + LAUNCHER_CLASS + ':focus-visible { outline: 2px solid #BF3B26; outline-offset: 2px; }',
    '.' + LAUNCHER_DOT_CLASS + ' { width: 7px; height: 7px; border-radius: 50%; background: #BF3B26; display: inline-block; }',
    '@keyframes si-dock-rise { from { transform: translateY(14px); opacity: 0; } to { transform: translateY(0); opacity: 1; } }',
    '@keyframes si-dock-fade { from { opacity: 0; } to { opacity: 1; } }',
    '@media (prefers-color-scheme: dark) {',
    '  .' + FRAME_CLASS + ' { background: #15120F; border-top-color: #332C25; box-shadow: 0 -10px 36px rgba(0, 0, 0, 0.5); }',
    '  .' + HANDLE_CLASS + ' { background: #15120F; }',
    '  .' + HANDLE_CLASS + '::before { background: #332C25; }',
    '  .' + HANDLE_CLASS + '[data-dragging="true"]::before, .' + HANDLE_CLASS + ':hover::before { background: #E4714F; }',
    '  .' + CLOSE_CLASS + ' { color: #A29889; }',
    '  .' + CLOSE_CLASS + ':hover { color: #E4714F; border-color: #332C25; background: #1E1A16; }',
    '  .' + IFRAME_CLASS + ' { background: #15120F; }',
    '  .' + LAUNCHER_CLASS + ' { background: #1E1A16; color: #EDE6D8; border-color: #332C25; box-shadow: 0 6px 20px rgba(0, 0, 0, 0.45); }',
    '  .' + LAUNCHER_DOT_CLASS + ' { background: #E4714F; }',
    '}',
    '@media (prefers-reduced-motion: reduce) {',
    '  .' + FRAME_CLASS + ', .' + LAUNCHER_CLASS + ' { animation: none !important; transition: none !important; }',
    '}',
  ].join('\n');

  const state = {
    host: null,
    shadow: null,
    frame: null,
    iframe: null,
    handle: null,
    closeBtn: null,
    launcher: null,
    open: false,
    heightPct: DEFAULT_HEIGHT,
    userAdjustedHeight: false,
    drag: null,
    rafId: 0,
    pendingPct: null,
    persistTimer: 0,
  };

  let rafRequest = null;
  let rafCancel = null;
  try {
    rafRequest = typeof requestAnimationFrame === 'function'
      ? requestAnimationFrame.bind(window)
      : function (cb) { return setTimeout(cb, 16); };
    rafCancel = typeof cancelAnimationFrame === 'function'
      ? cancelAnimationFrame.bind(window)
      : function (id) { clearTimeout(id); };
  } catch (err) {
    rafRequest = function (cb) { return setTimeout(cb, 16); };
    rafCancel = function (id) { clearTimeout(id); };
  }

  // ---------------------------------------------------------------------------
  // storage helpers — content scripts cannot use lib/settings.js, so read the
  // whole si_settings object and write it back, replacing only ui.dockHeight.
  // ---------------------------------------------------------------------------

  function storageGet(key) {
    return new Promise(function (resolve) {
      try {
        if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) {
          resolve({});
          return;
        }
        chrome.storage.local.get(key, function (result) {
          try { void chrome.runtime.lastError; } catch (err) { /* ignore */ }
          resolve(result && typeof result === 'object' ? result : {});
        });
      } catch (err) {
        resolve({});
      }
    });
  }

  function storageSet(value) {
    return new Promise(function (resolve) {
      try {
        if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) {
          resolve(false);
          return;
        }
        chrome.storage.local.set(value, function () {
          try { void chrome.runtime.lastError; } catch (err) { /* ignore */ }
          resolve(true);
        });
      } catch (err) {
        resolve(false);
      }
    });
  }

  function clampHeight(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return DEFAULT_HEIGHT;
    return Math.round(Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, n)));
  }

  function applyHeight() {
    if (state.frame) state.frame.style.height = state.heightPct + 'vh';
    applyHostSize();
  }

  /**
   * The host element itself also tracks the dock footprint: some extension
   * flows (and the e2e check) read the host's position/size, so it must be the
   * fixed, full-width, bottom-anchored box while open (0 high while closed).
   */
  function applyHostSize() {
    if (!state.host) return;
    try {
      state.host.style.height = state.open ? state.heightPct + 'vh' : '0px';
    } catch (err) { /* ignore */ }
  }

  function schedulePersist() {
    if (state.persistTimer) {
      try { clearTimeout(state.persistTimer); } catch (err) { /* ignore */ }
    }
    state.persistTimer = setTimeout(function () {
      state.persistTimer = 0;
      persistDockHeight();
    }, PERSIST_DELAY);
  }

  function persistDockHeight() {
    const pct = clampHeight(state.heightPct);
    storageGet(SETTINGS_KEY).then(function (stored) {
      const raw = stored && stored[SETTINGS_KEY];
      const current = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
      const ui = current.ui && typeof current.ui === 'object' && !Array.isArray(current.ui) ? current.ui : {};
      if (Number(ui.dockHeight) === pct) return;
      const next = Object.assign({}, current, {
        ui: Object.assign({}, ui, { dockHeight: pct }),
      });
      const payload = {};
      payload[SETTINGS_KEY] = next;
      return storageSet(payload);
    }).catch(function () { /* storage unavailable — height simply is not persisted */ });
  }

  /**
   * Load the persisted dock height and, when the user configured the bottom
   * dock as their panel mode, mount the closed-state launcher right away.
   * (Side-panel users never see any DOM injected by this script until the
   * background explicitly sends SI_TOGGLE_DOCK.)
   */
  function loadStoredPreferences() {
    storageGet(SETTINGS_KEY).then(function (stored) {
      const raw = stored && stored[SETTINGS_KEY];
      if (!raw || typeof raw !== 'object') return;
      const ui = raw.ui && typeof raw.ui === 'object' && !Array.isArray(raw.ui) ? raw.ui : null;
      if (!ui) return;
      const value = Number(ui.dockHeight);
      if (Number.isFinite(value) && !state.userAdjustedHeight && !state.drag) {
        state.heightPct = clampHeight(value);
        applyHeight();
      }
      if (String(ui.mode) === 'bottom') {
        try {
          ensureHost();
          // Report the freshly mounted (closed) dock so the background can
          // resync its own open/closed bookkeeping.
          sendDockState();
        } catch (err) { /* ignore */ }
      }
    }).catch(function () { /* ignore */ });
  }

  function attachStorageWatcher() {
    try {
      if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.onChanged) return;
      chrome.storage.onChanged.addListener(function (changes, areaName) {
        try {
          if (areaName !== 'local' || !changes || !changes[SETTINGS_KEY]) return;
          const next = changes[SETTINGS_KEY].newValue;
          if (!next || !next.ui || next.ui.dockHeight === undefined) return;
          const value = Number(next.ui.dockHeight);
          if (!Number.isFinite(value) || state.drag) return;
          state.heightPct = clampHeight(value);
          applyHeight();
        } catch (err) { /* ignore */ }
      });
    } catch (err) { /* ignore */ }
  }

  // ---------------------------------------------------------------------------
  // messaging
  // ---------------------------------------------------------------------------

  function describeError(err) {
    try {
      return String(err && err.message ? err.message : err).slice(0, 300);
    } catch (inner) {
      return 'unknown dock error';
    }
  }

  function respond(sendResponse, payload) {
    try {
      if (typeof sendResponse === 'function') sendResponse(payload);
    } catch (err) { /* channel already closed */ }
  }

  function sendDockState() {
    try {
      if (typeof chrome === 'undefined' || !chrome.runtime || typeof chrome.runtime.sendMessage !== 'function') {
        return;
      }
      const result = chrome.runtime.sendMessage({ type: 'SI_DOCK_STATE', open: !!state.open });
      if (result && typeof result.catch === 'function') result.catch(function () { /* no receiver */ });
    } catch (err) { /* extension context invalidated */ }
  }

  // ---------------------------------------------------------------------------
  // DOM construction (everything lives inside a closed shadow root)
  // ---------------------------------------------------------------------------

  function createElement(tag, className, attrs) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (attrs) {
      const keys = Object.keys(attrs);
      for (let i = 0; i < keys.length; i += 1) {
        try { el.setAttribute(keys[i], attrs[keys[i]]); } catch (err) { /* ignore */ }
      }
    }
    return el;
  }

  function ensureIframeSrc() {
    if (!state.iframe) return;
    let current = '';
    try { current = state.iframe.getAttribute('src') || ''; } catch (err) { current = ''; }
    if (current) return;
    let url = '';
    try {
      if (typeof chrome !== 'undefined' && chrome.runtime && typeof chrome.runtime.getURL === 'function') {
        url = chrome.runtime.getURL(PANEL_URL_PATH);
      }
    } catch (err) {
      url = '';
    }
    if (!url) return;
    try {
      state.iframe.setAttribute('src', url);
    } catch (err) { /* ignore */ }
  }

  function buildFrame(shadow) {
    const frame = createElement('div', FRAME_CLASS, { 'data-open': 'false', 'data-si-dock-part': 'frame' });
    const handle = createElement('div', HANDLE_CLASS, {
      'data-si-dock-part': 'handle',
      role: 'separator',
      'aria-orientation': 'horizontal',
      'aria-label': '拖拽调整面板高度',
    });
    const closeBtn = createElement('button', CLOSE_CLASS, {
      type: 'button',
      'aria-label': '关闭摘要面板',
      title: '关闭（Esc）',
    });
    closeBtn.textContent = '\u00d7'; // ×
    const iframe = createElement('iframe', IFRAME_CLASS, {
      title: 'Summarize It 摘要面板',
      'data-si-dock-part': 'iframe',
      loading: 'eager',
    });

    handle.appendChild(closeBtn);
    frame.appendChild(handle);
    frame.appendChild(iframe);
    shadow.appendChild(frame);

    state.frame = frame;
    state.handle = handle;
    state.closeBtn = closeBtn;
    state.iframe = iframe;
  }

  function buildLauncher(shadow) {
    const launcher = createElement('div', LAUNCHER_CLASS, {
      'data-visible': 'false',
      'data-si-dock-part': 'launcher',
      role: 'button',
      tabindex: '0',
      'aria-label': '打开 Summarize It 摘要面板',
      title: '打开 Summarize It 摘要面板',
    });
    launcher.appendChild(createElement('span', LAUNCHER_DOT_CLASS));
    const label = document.createElement('span');
    label.textContent = '摘要';
    launcher.appendChild(label);
    shadow.appendChild(launcher);
    state.launcher = launcher;
  }

  function ensureHost() {
    if (state.host && state.host.isConnected) return state.host;
    const parent = document.documentElement || document.body;
    if (!parent) return null;

    let host = null;
    try {
      const existing = document.getElementById(HOST_ID);
      if (existing && existing.getAttribute && existing.getAttribute('data-si-dock') === '1') host = existing;
    } catch (err) {
      host = null;
    }
    if (!host) {
      host = document.createElement('div');
      host.id = HOST_ID;
      host.setAttribute('data-si-dock', '1');
      try {
        host.style.cssText = [
          'position:fixed',
          'left:0',
          'right:0',
          'bottom:0',
          'height:0',
          'margin:0',
          'padding:0',
          'border:0',
          'background:transparent',
          'overflow:visible',
          'pointer-events:none',
          'z-index:' + Z_INDEX,
        ].join(';') + ';';
      } catch (err) { /* ignore */ }
      parent.appendChild(host);
    }

    let shadow = host.shadowRoot || null;
    if (!shadow) {
      try {
        shadow = host.attachShadow({ mode: 'closed' });
      } catch (err) {
        return null;
      }
    }

    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = DOCK_CSS;
    shadow.appendChild(style);

    buildFrame(shadow);
    buildLauncher(shadow);
    bindUiEvents();

    state.host = host;
    state.shadow = shadow;
    applyHeight();
    updateVisibility();
    return host;
  }

  function updateVisibility() {
    try {
      if (state.frame) state.frame.setAttribute('data-open', state.open ? 'true' : 'false');
      if (state.launcher) state.launcher.setAttribute('data-visible', state.open ? 'false' : 'true');
      applyHostSize();
    } catch (err) { /* ignore */ }
  }

  function setIframeInteractive(interactive) {
    if (!state.iframe) return;
    try {
      state.iframe.style.pointerEvents = interactive ? '' : 'none';
    } catch (err) { /* ignore */ }
  }

  // ---------------------------------------------------------------------------
  // open / close / resize behaviour
  // ---------------------------------------------------------------------------

  function setOpen(nextOpen, options) {
    const opts = options && typeof options === 'object' ? options : {};
    ensureHost();
    if (typeof opts.height !== 'undefined') {
      state.heightPct = clampHeight(opts.height);
      state.userAdjustedHeight = true;
      applyHeight();
      schedulePersist();
    }
    const next = !!nextOpen;
    const changed = state.open !== next;
    state.open = next;
    updateVisibility();
    if (state.open) ensureIframeSrc();
    if (changed) sendDockState();
    return state.open;
  }

  function toggleOpen(request) {
    const force = request && typeof request.force === 'boolean' ? request.force : undefined;
    const rawHeight = request ? request.height : undefined;
    const height = rawHeight !== undefined && rawHeight !== null && Number.isFinite(Number(rawHeight))
      ? Number(rawHeight)
      : undefined;
    const next = force === undefined ? !state.open : force;
    return setOpen(next, { height: height });
  }

  function flushPendingHeight() {
    state.rafId = 0;
    if (state.pendingPct === null) return;
    state.heightPct = state.pendingPct;
    state.pendingPct = null;
    applyHeight();
  }

  function scheduleHeightFrame() {
    if (state.rafId) return;
    state.rafId = rafRequest(flushPendingHeight);
  }

  function viewportHeight() {
    try {
      return window.innerHeight || (document.documentElement && document.documentElement.clientHeight) || 0;
    } catch (err) {
      return 0;
    }
  }

  function onHandlePointerDown(event) {
    try {
      if (!state.open) return;
      if (typeof event.button === 'number' && event.button !== 0) return;
      // The close button sits inside the drag handle; never start a resize
      // gesture from it.
      if (state.closeBtn && event.target === state.closeBtn) return;
      state.drag = {
        pointerId: event.pointerId,
        startY: event.clientY,
        startPct: state.heightPct,
      };
      setIframeInteractive(false);
      if (state.handle) {
        try { state.handle.setPointerCapture(event.pointerId); } catch (err) { /* ignore */ }
        state.handle.setAttribute('data-dragging', 'true');
      }
      if (event.preventDefault) event.preventDefault();
    } catch (err) { /* ignore */ }
  }

  function onHandlePointerMove(event) {
    try {
      const drag = state.drag;
      if (!drag || event.pointerId !== drag.pointerId) return;
      const height = viewportHeight();
      if (!height) return;
      const deltaPct = ((drag.startY - event.clientY) / height) * 100;
      state.pendingPct = clampHeight(drag.startPct + deltaPct);
      scheduleHeightFrame();
      if (event.preventDefault) event.preventDefault();
    } catch (err) { /* ignore */ }
  }

  function endDrag(event) {
    try {
      const drag = state.drag;
      if (!drag) return;
      if (event && typeof event.pointerId === 'number' && event.pointerId !== drag.pointerId) return;
      state.drag = null;
      if (state.handle) {
        try {
          if (event && typeof event.pointerId === 'number') {
            state.handle.releasePointerCapture(event.pointerId);
          }
        } catch (err) { /* ignore */ }
        state.handle.removeAttribute('data-dragging');
      }
      setIframeInteractive(true);
      if (state.rafId) {
        try { rafCancel(state.rafId); } catch (err) { /* ignore */ }
        state.rafId = 0;
      }
      if (state.pendingPct !== null) {
        state.heightPct = state.pendingPct;
        state.pendingPct = null;
      }
      applyHeight();
      state.userAdjustedHeight = true;
      schedulePersist();
    } catch (err) { /* ignore */ }
  }

  function onKeyDown(event) {
    try {
      if (!state.open) return;
      const key = event && event.key;
      if (key === 'Escape' || key === 'Esc') setOpen(false);
    } catch (err) { /* ignore */ }
  }

  function bindUiEvents() {
    if (state.handle) {
      state.handle.addEventListener('pointerdown', onHandlePointerDown);
      state.handle.addEventListener('pointermove', onHandlePointerMove);
      state.handle.addEventListener('pointerup', endDrag);
      state.handle.addEventListener('pointercancel', endDrag);
    }
    if (state.closeBtn) {
      state.closeBtn.addEventListener('click', function (event) {
        try { event.preventDefault(); } catch (err) { /* ignore */ }
        setOpen(false);
      });
    }
    if (state.launcher) {
      const openFromLauncher = function (event) {
        try { if (event && event.preventDefault) event.preventDefault(); } catch (err) { /* ignore */ }
        setOpen(true);
      };
      state.launcher.addEventListener('click', openFromLauncher);
      state.launcher.addEventListener('keydown', function (event) {
        try {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            setOpen(true);
          }
        } catch (err) { /* ignore */ }
      });
    }
    try {
      window.addEventListener('keydown', onKeyDown, true);
      window.addEventListener('pointerup', endDrag, true);
      window.addEventListener('pointercancel', endDrag, true);
    } catch (err) { /* ignore */ }
  }

  // ---------------------------------------------------------------------------
  // public entry point
  // ---------------------------------------------------------------------------

  function handleMessage(message, sender, sendResponse) {
    try {
      const type = message && message.type;
      if (type !== 'SI_TOGGLE_DOCK') {
        // Unknown / foreign message: stay silent so content/extractor.js (or
        // any other listener) can answer it.
        return;
      }
      const open = toggleOpen(message);
      respond(sendResponse, { ok: true, open: !!open });
    } catch (err) {
      respond(sendResponse, { ok: false, error: describeError(err) });
    }
  }

  function installMessageListener() {
    let runtime = null;
    try {
      runtime = typeof chrome !== 'undefined' && chrome ? chrome.runtime : null;
    } catch (err) {
      runtime = null;
    }
    if (!runtime || !runtime.onMessage || typeof runtime.onMessage.addListener !== 'function') {
      return false;
    }
    try {
      runtime.onMessage.addListener(handleMessage);
      return true;
    } catch (err) {
      return false;
    }
  }

  attachStorageWatcher();
  loadStoredPreferences();
  const listening = installMessageListener();
  globalThis[GLOBAL_KEY] = Object.freeze({ version: 1, listening: listening });
})();

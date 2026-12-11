/**
 * tests/settings.test.mjs — persistence tests against an in-memory chrome.storage mock.
 * settings.js only touches chrome.* inside functions, so installing the global at
 * test time is enough.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_SETTINGS,
  SETTINGS_KEY,
  SETTINGS_VERSION,
  getSettings,
  onSettingsChanged,
  resetSettings,
  saveSettings,
} from '../lib/settings.js';

function installChromeMock() {
  const store = new Map();
  const listeners = new Set();
  globalThis.chrome = {
    storage: {
      local: {
        async get(key) {
          const keys = typeof key === 'string' ? [key] : Array.isArray(key) ? key : Object.keys(key || {});
          const out = {};
          for (const k of keys) {
            if (store.has(k)) out[k] = structuredClone(store.get(k));
          }
          return out;
        },
        async set(patch) {
          const changes = {};
          for (const [key, value] of Object.entries(patch)) {
            changes[key] = { oldValue: store.get(key), newValue: structuredClone(value) };
            store.set(key, structuredClone(value));
          }
          for (const listener of listeners) listener(changes, 'local');
        },
      },
      onChanged: {
        addListener(fn) {
          listeners.add(fn);
        },
        removeListener(fn) {
          listeners.delete(fn);
        },
      },
    },
  };
  return {
    store,
    listeners,
    reset() {
      store.clear();
      listeners.clear();
    },
  };
}

test('getSettings returns defaults when storage is empty', async () => {
  const mock = installChromeMock();
  try {
    const settings = await getSettings();
    assert.equal(settings.activeProvider, DEFAULT_SETTINGS.activeProvider);
    assert.equal(settings.deepseek.model, 'deepseek-chat');
    assert.equal(settings.ui.mode, 'side');
    assert.equal(settings.summary.language, 'zh', 'Chinese is the product default');
    assert.equal(settings._version, SETTINGS_VERSION);
  } finally {
    mock.reset();
  }
});

test('v1 installs are migrated from language "auto" to Chinese once', async () => {
  const mock = installChromeMock();
  try {
    // A v1 document: no _version and the old "auto" default, plus user data.
    mock.store.set(SETTINGS_KEY, {
      activeProvider: 'local',
      deepseek: { apiKey: 'sk-keep', baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat' },
      summary: { length: 'brief', language: 'auto', format: 'prose' },
      ui: { dockHeight: 60 },
    });

    const migrated = await getSettings();
    assert.equal(migrated.summary.language, 'zh', 'old default becomes Chinese');
    assert.equal(migrated.summary.length, 'brief', 'user choices are preserved');
    assert.equal(migrated.summary.format, 'prose');
    assert.equal(migrated.deepseek.apiKey, 'sk-keep');
    assert.equal(migrated.ui.dockHeight, 60);
    assert.equal(migrated._version, SETTINGS_VERSION);

    const stored = mock.store.get(SETTINGS_KEY);
    assert.equal(stored._version, SETTINGS_VERSION, 'migration is persisted');
    assert.equal(stored.summary.language, 'zh');

    // A deliberate "auto" choice after migration must survive.
    await saveSettings({ summary: { language: 'auto' } });
    const explicit = await getSettings();
    assert.equal(explicit.summary.language, 'auto', 'auto stays selectable once migrated');
  } finally {
    mock.reset();
  }
});

test('saveSettings deep-merges a partial patch and persists atomically', async () => {
  const mock = installChromeMock();
  try {
    await saveSettings({ deepseek: { apiKey: 'sk-123' } });
    await saveSettings({ ui: { mode: 'bottom', dockHeight: 60 } });

    const settings = await getSettings();
    assert.equal(settings.deepseek.apiKey, 'sk-123', 'earlier patch must survive');
    assert.equal(settings.deepseek.model, 'deepseek-chat', 'unspecified keys keep defaults');
    assert.equal(settings.ui.mode, 'bottom');
    assert.equal(settings.ui.dockHeight, 60);
    assert.equal(mock.store.size, 1, 'a single storage key holds the whole document');
    assert.ok(mock.store.has(SETTINGS_KEY));
  } finally {
    mock.reset();
  }
});

test('saveSettings normalizes invalid enum and numeric values', async () => {
  const mock = installChromeMock();
  try {
    const settings = await saveSettings({
      activeProvider: 'nope',
      summary: { length: 'epic' },
      ui: { mode: 'floating', theme: 'neon', dockHeight: 500 },
      chat: { maxContextChars: 12 },
      local: { mode: 'bogus', detected: 'grpc' },
    });
    assert.equal(settings.activeProvider, 'deepseek');
    assert.equal(settings.summary.length, 'standard');
    assert.equal(settings.ui.mode, 'side');
    assert.equal(settings.ui.theme, 'auto');
    assert.equal(settings.ui.dockHeight, 85);
    assert.equal(settings.chat.maxContextChars, 4000);
    assert.equal(settings.local.mode, 'auto');
    assert.equal(settings.local.detected, '');
  } finally {
    mock.reset();
  }
});

test('onSettingsChanged fires for local writes and unsubscribes cleanly', async () => {
  const mock = installChromeMock();
  try {
    const seen = [];
    const unsubscribe = onSettingsChanged((next) => seen.push(next));
    await saveSettings({ activeProvider: 'local' });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].activeProvider, 'local');
    unsubscribe();
    await saveSettings({ activeProvider: 'deepseek' });
    assert.equal(seen.length, 1, 'listener must stop after unsubscribe');
    assert.equal(mock.listeners.size, 0);
  } finally {
    mock.reset();
  }
});

test('reading typography defaults and clamps', async () => {
  const mock = installChromeMock();
  try {
    const settings = await getSettings();
    assert.equal(settings.ui.fontFamily, 'wenkai', 'WenKai-first stack is the default');
    assert.equal(settings.ui.readingSize, 17, 'default body size is bigger than the old 13.5px');

    const tooBig = await saveSettings({ ui: { readingSize: 30, fontFamily: 'comic-sans' } });
    assert.equal(tooBig.ui.readingSize, 24);
    assert.equal(tooBig.ui.fontFamily, 'wenkai', 'unknown family falls back to the default');

    const tooSmall = await saveSettings({ ui: { readingSize: 8, fontFamily: 'system' } });
    assert.equal(tooSmall.ui.readingSize, 14);
    assert.equal(tooSmall.ui.fontFamily, 'system');

    const rounded = await saveSettings({ ui: { readingSize: 18.6 } });
    assert.equal(rounded.ui.readingSize, 19);
  } finally {
    mock.reset();
  }
});

test('resetSettings restores defaults without sharing object identity', async () => {
  const mock = installChromeMock();
  try {
    await saveSettings({ deepseek: { apiKey: 'sk-1' } });
    const settings = await resetSettings();
    assert.equal(settings.deepseek.apiKey, '');
    assert.notEqual(settings.deepseek, DEFAULT_SETTINGS.deepseek);
    // Mutating the returned copy must not corrupt the frozen defaults.
    settings.deepseek.apiKey = 'mutated';
    assert.equal(DEFAULT_SETTINGS.deepseek.apiKey, '');
  } finally {
    mock.reset();
  }
});

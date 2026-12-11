/**
 * tests/cdp.mjs — minimal Chrome DevTools Protocol client + launcher.
 *
 * No dependencies: Node 24 ships a global WebSocket and fetch, which is all CDP
 * needs. Used by tests/e2e.mjs to drive a real Chrome with the extension loaded.
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';

export const CHROME_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  `${process.env.LOCALAPPDATA || ''}\\Google\\Chrome\\Application\\chrome.exe`,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
];

export function findChrome() {
  for (const candidate of CHROME_CANDIDATES) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return '';
}

/** Chrome derives an unpacked extension's id from the hash of its absolute path. */
export function extensionIdFromPath(absolutePath) {
  const digest = createHash('sha256').update(absolutePath, 'utf8').digest();
  let id = '';
  for (let i = 0; i < 16; i += 1) {
    const byte = digest[i];
    id += String.fromCharCode(97 + (byte >> 4));
    id += String.fromCharCode(97 + (byte & 0x0f));
  }
  return id;
}

export class CDP {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.closed = false;

    ws.addEventListener('message', (event) => {
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      if (message.id && this.pending.has(message.id)) {
        const { resolve, reject } = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error) reject(new Error(`${message.error.message} (${message.error.code})`));
        else resolve(message.result);
        return;
      }
      if (message.method) {
        const handlers = this.listeners.get(message.method);
        if (handlers) for (const handler of handlers) handler(message.params || {});
      }
    });

    ws.addEventListener('close', () => {
      this.closed = true;
      for (const { reject } of this.pending.values()) reject(new Error('CDP socket closed'));
      this.pending.clear();
    });
  }

  static connect(wsUrl, { timeoutMs = 15000 } = {}) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const timer = setTimeout(() => {
        try {
          ws.close();
        } catch {
          /* ignore */
        }
        reject(new Error(`CDP connect timeout: ${wsUrl}`));
      }, timeoutMs);

      ws.addEventListener(
        'open',
        () => {
          clearTimeout(timer);
          resolve(new CDP(ws));
        },
        { once: true },
      );
      ws.addEventListener(
        'error',
        () => {
          clearTimeout(timer);
          reject(new Error(`CDP connect failed: ${wsUrl}`));
        },
        { once: true },
      );
    });
  }

  send(method, params = {}, { timeoutMs = 60000, sessionId = undefined } = {}) {
    if (this.closed) return Promise.reject(new Error('CDP socket closed'));
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      const envelope = { id, method, params };
      if (sessionId) envelope.sessionId = sessionId;
      this.ws.send(JSON.stringify(envelope));
    });
  }

  on(method, handler) {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set());
    this.listeners.get(method).add(handler);
    return () => this.listeners.get(method)?.delete(handler);
  }

  /** Evaluate in the page/worker context and return the JSON-serializable result. */
  async evaluate(expression, { awaitPromise = true, timeoutMs = 60000, sessionId = undefined } = {}) {
    const result = await this.send(
      'Runtime.evaluate',
      {
        expression,
        awaitPromise,
        returnByValue: true,
        userGesture: true,
        allowUnsafeEvalBlockedByCSP: true,
      },
      { timeoutMs, sessionId },
    );
    if (result.exceptionDetails) {
      const detail = result.exceptionDetails.exception?.description || result.exceptionDetails.text;
      throw new Error(`evaluate failed: ${detail}`);
    }
    return result.result?.value;
  }

  async screenshot({ format = 'png', timeoutMs = 30000 } = {}) {
    const shot = await this.send('Page.captureScreenshot', { format, captureBeyondViewport: false }, { timeoutMs });
    return Buffer.from(shot.data, 'base64');
  }

  close() {
    try {
      this.ws.close();
    } catch {
      /* ignore */
    }
  }
}

async function httpJson(url, { method = 'GET' } = {}) {
  const res = await fetch(url, { method });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json();
}

export async function waitForCdp(port, { timeoutMs = 30000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      return await httpJson(`http://127.0.0.1:${port}/json/version`);
    } catch (err) {
      lastError = err;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  throw new Error(`Chrome CDP did not come up on ${port}: ${lastError?.message || 'timeout'}`);
}

export function listTargets(port) {
  return httpJson(`http://127.0.0.1:${port}/json/list`);
}

/** Browser-level CDP connection: required to see and attach to workers. */
export async function connectBrowser(port) {
  const version = await waitForCdp(port);
  if (!version.webSocketDebuggerUrl) throw new Error('CDP 浏览器端点缺少 webSocketDebuggerUrl');
  return CDP.connect(version.webSocketDebuggerUrl);
}

export async function listAllTargets(browser) {
  const { targetInfos } = await browser.send('Target.getTargets');
  return targetInfos || [];
}

/**
 * Attach to the extension's MV3 service worker through the browser endpoint.
 * @returns {Promise<{sessionId:string, targetId:string, evaluate:Function, close:Function}>}
 */
export async function attachServiceWorker(browser, extensionId, { timeoutMs = 20000 } = {}) {
  const target = await waitFor(
    async () => {
      const infos = await listAllTargets(browser);
      return (
        infos.find(
          (info) =>
            (info.type === 'service_worker' || info.type === 'background_page') &&
            String(info.url).includes(extensionId),
        ) || null
      );
    },
    { timeoutMs, label: 'service worker 目标' },
  );

  const { sessionId } = await browser.send('Target.attachToTarget', {
    targetId: target.targetId,
    flatten: true,
  });
  return {
    sessionId,
    targetId: target.targetId,
    evaluate: (expression, options = {}) => browser.evaluate(expression, { ...options, sessionId }),
    close: () => browser.send('Target.detachFromTarget', { sessionId }).catch(() => {}),
  };
}

export async function newTab(port, url) {
  const res = await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`, {
    method: 'PUT',
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} creating tab`);
  return res.json();
}

/** Create a tab through the browser-level protocol (reliable in headless). */
export async function createTarget(browser, url) {
  const { targetId } = await browser.send('Target.createTarget', { url });
  return targetId;
}

/** Resolve a target's own DevTools WebSocket URL. */
export async function targetWsFor(port, targetId, { timeoutMs = 15000 } = {}) {
  return waitFor(
    async () => {
      const targets = await listTargets(port);
      const match = targets.find((target) => target.id === targetId);
      return match?.webSocketDebuggerUrl || null;
    },
    { timeoutMs, label: `target ${targetId} 调试地址` },
  );
}

/** Connect straight to a target created with createTarget. */
export async function connectTarget(port, targetId) {
  return CDP.connect(await targetWsFor(port, targetId));
}

/**
 * Launch Chrome with the extension loaded.
 * @returns {Promise<{proc:import('node:child_process').ChildProcess, port:number, profileDir:string}>}
 */
export async function launchChrome({
  root,
  port = 9333,
  profileDir = join(root, '.e2e', 'profile'),
  headless = true,
  args = [],
  cliLoadExtension = false,
} = {}) {
  const chrome = findChrome();
  if (!chrome) throw new Error('找不到 Chrome。请安装 Google Chrome 或修改 CHROME_CANDIDATES。');

  rmSync(profileDir, { recursive: true, force: true });
  mkdirSync(profileDir, { recursive: true });

  // Chrome writes extension load errors here; invaluable when the extension
  // silently fails to register a service worker.
  const logPath = join(dirname(profileDir), 'chrome.log');
  const logFd = openSync(logPath, 'w');

  const argv = [
    ...(headless ? ['--headless'] : []),
    '--enable-logging=stderr',
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--no-crashpad',
    '--disable-breakpad',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--no-first-run',
    '--no-default-browser-check',
    // Chrome 137+ disables --load-extension in branded builds; these two flags
    // restore it for local testing (Chrome for Testing has it enabled already).
    '--disable-features=DisableLoadExtensionCommandLineSwitch',
    '--enable-unsafe-extension-debugging',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--window-size=1440,940',
    `--user-data-dir=${profileDir}`,
    `--remote-debugging-port=${port}`,
    ...(cliLoadExtension ? [`--load-extension=${root}`, `--disable-extensions-except=${root}`] : []),
    ...args,
    'about:blank',
  ];

  const proc = spawn(chrome, argv, { stdio: ['ignore', logFd, logFd], windowsHide: true });

  try {
    await waitForCdp(port);
  } catch (err) {
    // Most common cause inside a restricted sandbox: Mojo/named-pipe access denied.
    const hint =
      '\n提示：Chrome 需要命名管道与多进程 IPC；在受限沙箱里会以 "platform_channel.cc: Check failed" 崩溃。' +
      '\n请在完全权限（full access）下运行本脚本。';
    throw new Error(`${err.message}${hint}`);
  }

  return { proc, port, profileDir, logPath };
}

/** Last N lines of the Chrome log, for failure diagnostics. */
export function tailLog(logPath, lines = 40) {
  try {
    return readFileSync(logPath, 'utf8').split('\n').slice(-lines).join('\n');
  } catch {
    return '';
  }
}

export function killChrome(proc) {
  if (!proc || proc.killed) return;
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      proc.kill('SIGTERM');
    }
  } catch {
    /* ignore */
  }
}

export function saveShot(dir, name, buffer) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  writeFileSync(file, buffer);
  return file;
}

/** Poll an async predicate until truthy or the deadline passes. */
export async function waitFor(fn, { timeoutMs = 20000, intervalMs = 200, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`等待超时：${label}${lastError ? ` (${lastError.message})` : ''}`);
}

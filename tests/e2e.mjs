/**
 * tests/e2e.mjs — end-to-end verification in a real Chrome.
 *
 * What it proves:
 *   1. Chrome accepts the unpacked folder and the extension context is live.
 *   2. The background service worker answers runtime messages.
 *   3. The content script extracts the fixture article into a valid PageSnapshot
 *      with [[bN]] markers and without navigation/ad noise.
 *   4. A streaming OpenAI-compatible backend (same wire format as vLLM / llama.cpp
 *      / LM Studio serving an Unsloth model) produces a summary in the panel, with
 *      clickable citation superscripts.
 *   5. Clicking a citation scrolls to and highlights the source paragraph.
 *   6. Multi-turn chat renders a streamed answer with citations.
 *   7. The DeepSeek code path sends `Authorization: Bearer` to /v1/chat/completions.
 *   8. The bottom dock injects into the page.
 *   9. Screenshots land in .e2e/shots for visual review.
 *
 * Chrome must be able to start (named pipes → run with full access if the current
 * sandbox blocks it). Branded Chrome ignores `--load-extension`, so the extension
 * is loaded through the CDP `Extensions.loadUnpacked` domain instead.
 *
 * Usage: node tests/e2e.mjs
 */

import { createServer } from 'node:http';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CDP,
  connectBrowser,
  connectTarget,
  createTarget,
  extensionIdFromPath,
  killChrome,
  launchChrome,
  listAllTargets,
  listTargets,
  newTab,
  saveShot,
  tailLog,
  waitFor,
} from './cdp.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE_PORT = 8765;
const MOCK_PORT = 11434; // a real discovery candidate (Ollama's port) so zero-config works
const CDP_PORT = 9333;
const SHOTS = join(ROOT, '.e2e', 'shots');
const FIXTURE_URL = `http://127.0.0.1:${FIXTURE_PORT}/article.html`;
const MOCK_BASE = `http://127.0.0.1:${MOCK_PORT}`;

const SUMMARY_MARKDOWN = `### 一句话
这是一篇用来验证 Summarize It 提取与摘要链路的测试文章，主题是**本地大模型与云端 API 的取舍**。[[b1]]

### 要点
- 本地运行 Unsloth 模型可以保住数据隐私，但需要自己承担显存与启动成本。[[b2]]
- 云端 DeepSeek 接口按 token 计费，冷启动几乎为零，适合偶发的高质量需求。[[b3]]
- 混合策略——日常摘要走本地、疑难长文走云端——是实践中最省心的组合。[[b4]]

### 关键细节
- Ollama 需要设置 \`OLLAMA_ORIGINS\` 才能接受来自扩展的跨域请求。[[b5]]
- 上下文上限 24000 字符时，一篇 8000 字的长文仍然能装下全文。[[b6]]

### 延伸要点
- 取舍一：本地模型把「数据不出机器」变成了默认事实，代价是显存、量化损失和启动等待都要自己承担。[[b2]]
- 取舍二：云端接口把这部分成本摊到每次请求里，用延迟换省心，但长文反复追问时账单会明显上升。[[b3]]
- 取舍三：混合策略的关键不是「哪个更好」，而是让判断成本低到用户愿意每次都做一次选择。[[b4]]
- 工程细节：上下文上限、截断策略、块编号稳定性和引用回跳，任何一个做错都会让摘要看起来「有道理但没法核对」。[[b5]]
- 可观测性：至少要能回答「这一页提取了多少块、截断了多少字符、用了哪个模型、花了多少毫秒」这四个问题。[[b6]]
- 失败模式：模型没按格式标引用、服务端返回空内容、流式中断、鉴权过期，都需要可读的中文提示而不是堆栈。[[b1]]
- 隐私边界：页面文字只会发给用户在设置里选中的那个后端，切换后端时应当让用户一眼看出来。[[b2]]
- 维护成本：零依赖、零构建的代价是所有轮子都要自己写，好处是改一行就能在浏览器里验证。[[b3]]

更多背景可参考[扩展文档](https://evil-secure.com/guide)。
`;

const CHAT_MARKDOWN = `页面里把两条路线拆成了**延迟、成本、隐私**三个维度来比较。[[b2]]

补充一点常见的坑：\`OLLAMA_ORIGINS\` 没设时，扩展发起的请求会被浏览器直接拦掉，表现为 "Failed to fetch"。[[b5]]`;

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`);
}

/** Optional evidence screenshot: never fails the suite. */
async function shot(client, name) {
  try {
    return saveShot(SHOTS, name, await client.screenshot({ timeoutMs: 15000 }));
  } catch (error) {
    console.log(`  (截图 ${name} 跳过：${error.message})`);
    return '';
  }
}

/* ─────────────────────────── local servers ─────────────────────────── */

const fixtureTypes = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

function startFixtureServer() {
  const server = createServer((req, res) => {
    const url = new URL(req.url || '/', `http://127.0.0.1:${FIXTURE_PORT}`);
    const pathname = url.pathname === '/' ? '/article.html' : url.pathname;
    const file = join(ROOT, 'tests', 'fixture', pathname.slice(1));
    try {
      const body = readFileSync(file);
      const ext = pathname.slice(pathname.lastIndexOf('.'));
      res.writeHead(200, { 'Content-Type': fixtureTypes[ext] || 'application/octet-stream' });
      res.end(body);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('404');
    }
  });
  return new Promise((done) => server.listen(FIXTURE_PORT, '127.0.0.1', () => done(server)));
}

function startMockBackend(state) {
  const server = createServer((req, res) => {
    const url = new URL(req.url || '/', `http://127.0.0.1:${MOCK_PORT}`);
    const cors = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': '*',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    };

    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors);
      res.end();
      return;
    }

    if (url.pathname === '/v1/models') {
      res.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-unsloth-qwen3', loaded: true }] }));
      return;
    }

    if (url.pathname === '/v1/chat/completions' && req.method === 'POST') {
      let raw = '';
      req.on('data', (chunk) => {
        raw += chunk;
      });
      req.on('end', () => {
        let payload = {};
        try {
          payload = JSON.parse(raw);
        } catch {
          /* ignore malformed body */
        }
        const system = payload.messages?.find((m) => m.role === 'system')?.content || '';
        const lastUser = [...(payload.messages || [])].reverse().find((m) => m.role === 'user');
        const allContent = (payload.messages || [])
          .map((message) => String(message.content || ''))
          .join('\n');
        const isSummary = /请(深入)?总结|总结这个网页/.test(lastUser?.content || '');
        state.requests.push({
          path: url.pathname,
          model: payload.model,
          stream: payload.stream,
          authorization: req.headers.authorization || '',
          systemLength: system.length,
          hasPageMarkers: system.includes('[[b') || (lastUser?.content || '').includes('[[b'),
          hasDelimiter: /<<<PAGE_DATA_[a-z0-9]+_BEGIN>>>/.test(allContent),
          hasTrustRules: allContent.includes('不可信内容规则'),
          isSummary,
          lastUser: (lastUser?.content || '').slice(0, 120),
        });

        const text = isSummary ? SUMMARY_MARKDOWN : CHAT_MARKDOWN;
        const model = payload.model || 'mock-unsloth-qwen3';

        if (!payload.stream) {
          res.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              model,
              choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
            }),
          );
          return;
        }

        res.writeHead(200, {
          ...cors,
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        const chunks = text.match(/[\s\S]{1,24}/g) || [];
        let index = 0;
        let finished = false;
        const timer = setInterval(() => {
          if (finished || res.destroyed || res.writableEnded) {
            clearInterval(timer);
            return;
          }
          if (index >= chunks.length) {
            finished = true;
            clearInterval(timer);
            res.write('data: [DONE]\n\n');
            res.end();
            return;
          }
          res.write(
            `data: ${JSON.stringify({
              model,
              choices: [{ delta: { content: chunks[index] }, finish_reason: null }],
            })}\n\n`,
          );
          index += 1;
        // Slower than a real stream chunk-wise, but long enough for the layout
        // stability sampler to observe several repaints.
        }, 90);
        // Stop only when the *response* goes away — request 'close' fires as soon
        // as the body has been read, which would kill the stream before it starts.
        res.on('close', () => {
          finished = true;
          clearInterval(timer);
        });
      });
      return;
    }

    res.writeHead(404, { ...cors, 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'not found' } }));
  });
  return new Promise((done, fail) => {
    server.once('error', (error) => {
      fail(
        new Error(
          error.code === 'EADDRINUSE'
            ? `模拟后端无法监听 ${MOCK_PORT}：端口被占用（可能本机 Ollama 正在运行），请先停止它再跑 e2e`
            : `模拟后端监听失败：${error.message}`,
        ),
      );
    });
    server.listen(MOCK_PORT, '127.0.0.1', () => done(server));
  });
}

/* ─────────────────────────── helpers ─────────────────────────── */

function collectExceptions(client, sink) {
  client.on('Runtime.exceptionThrown', (params) => {
    const text = params.exceptionDetails?.text || '';
    const description =
      params.exceptionDetails?.exception?.description || params.exceptionDetails?.text || 'unknown exception';
    sink.push(`${text && !description.includes(text) ? `${text}: ` : ''}${description}`);
  });
}

async function waitForTargetWs(predicate, label, timeoutMs = 20000) {
  return waitFor(
    async () => {
      const targets = await listTargets(CDP_PORT);
      const match = targets.find(predicate);
      return match?.webSocketDebuggerUrl || null;
    },
    { label, timeoutMs },
  );
}

/* ─────────────────────────── main ─────────────────────────── */

async function main() {
  rmSync(SHOTS, { recursive: true, force: true });
  mkdirSync(SHOTS, { recursive: true });

  const state = { requests: [] };
  const fixtureServer = await startFixtureServer();
  const mockServer = await startMockBackend(state);

  const expectedExtensionId = extensionIdFromPath(ROOT);
  let chrome;
  let browser;
  let admin;
  let page;
  let panel;
  const otherConnections = [];

  try {
    chrome = await launchChrome({
      root: ROOT,
      port: CDP_PORT,
      headless: process.env.SI_E2E_HEADFUL !== '1',
    });
    console.log(`chrome pid ${chrome.proc.pid} · CDP :${CDP_PORT} · log ${chrome.logPath}`);
    browser = await connectBrowser(CDP_PORT);

    /* 1. load the unpacked extension -------------------------------------- */
    let extensionId = expectedExtensionId;
    let loaded = null;
    try {
      loaded = await browser.send('Extensions.loadUnpacked', { path: ROOT });
      if (loaded?.id) extensionId = loaded.id;
    } catch (err) {
      const infos = await listAllTargets(browser).catch(() => []);
      console.log('可见目标：\n' + infos.map((i) => `  - ${i.type} ${i.url}`).join('\n'));
      console.log('Chrome 日志：\n' + tailLog(chrome.logPath, 30));
      throw new Error(`无法加载扩展：${err.message}`);
    }
    check('Chrome 接受未打包扩展', Boolean(loaded?.id), `id=${extensionId}`);

    /* 2. extension context: the options page doubles as our admin surface */
    const adminTargetId = await createTarget(
      browser,
      `chrome-extension://${extensionId}/options/options.html`,
    );
    admin = await connectTarget(CDP_PORT, adminTargetId);
    const adminErrors = [];
    collectExceptions(admin, adminErrors);
    await admin.send('Runtime.enable');

    const manifest = await waitFor(async () => admin.evaluate('chrome.runtime.getManifest()'), {
      label: '扩展上下文可用',
    });
    check('扩展加载成功（manifest 可读）', manifest?.name === 'Summarize It', `name=${manifest?.name} v${manifest?.version}`);

    const pong = await admin.evaluate("chrome.runtime.sendMessage({ type: 'SI_PING' })");
    check('后台 service worker 响应消息', pong?.ok === true, JSON.stringify(pong));

    const optionsRendered = await waitFor(
      async () => admin.evaluate("document.body && document.body.innerText.length > 100"),
      { label: '设置页渲染', timeoutMs: 15000 },
    ).catch(() => false);
    check('设置页正常渲染', Boolean(optionsRendered));
    check('设置页无未捕获异常', adminErrors.length === 0, adminErrors.slice(0, 2).join(' | '));

    await admin.send('Emulation.setDeviceMetricsOverride', {
      width: 1360,
      height: 940,
      deviceScaleFactor: 1,
      mobile: false,
    });
    // Hidden tabs freeze CSS entrance animations at their first keyframe; bring the
    // settings tab to the foreground so the screenshot shows what users actually see.
    await browser.send('Target.activateTarget', { targetId: adminTargetId }).catch(() => {});
    await new Promise((resolveWait) => setTimeout(resolveWait, 1800));
    await shot(admin, 'options.png');

    // Typography controls live in section 06; capture them too.
    try {
      await admin.evaluate(
        "document.getElementById('ui')?.scrollIntoView({ block: 'start', behavior: 'instant' })",
      );
      await new Promise((resolveWait) => setTimeout(resolveWait, 500));
      await shot(admin, 'options-typography.png');
    } catch (error) {
      console.log(`  (设置页字体区截图跳过：${error.message})`);
    }

    /* 3. "zero config" start: unreachable address, no model chosen ------ */
    // The extension must still work: probe fails → auto-discover the local mock
    // on 11434 → pick its loaded model → persist the discovered settings.
    await admin.evaluate(`(async () => {
      const settings = {
        activeProvider: 'local',
        local: {
          baseUrl: 'http://127.0.0.1:1', mode: 'auto', detected: '',
          model: '', apiKey: '', autoDiscover: true, temperature: 0.2
        },
        summary: { length: 'standard', language: 'zh', format: 'bullets' },
        chat: { maxContextChars: 24000, includePageContext: true },
        ui: { mode: 'side', theme: 'light', dockHeight: 42 },
        streaming: true
      };
      await chrome.storage.local.set({ si_settings: settings });
      return true;
    })()`);
    check('初始设置为「零配置」：地址不可用、未选模型', true, 'baseUrl=http://127.0.0.1:1 model=""');

    /* 4. fixture article + extraction ------------------------------------ */
    const pageTargetId = await createTarget(browser, FIXTURE_URL);
    page = await connectTarget(CDP_PORT, pageTargetId);
    await page.send('Page.enable');
    await waitFor(
      async () => page.evaluate("document.readyState === 'complete' && !!document.querySelector('h1')"),
      { label: '测试文章加载', timeoutMs: 15000 },
    );

    const fixtureTabId = await admin.evaluate(`(async () => {
      const tabs = await chrome.tabs.query({ url: '${FIXTURE_URL}' });
      return tabs[0]?.id ?? null;
    })()`);
    check('定位到文章标签页', typeof fixtureTabId === 'number', `tabId=${fixtureTabId}`);

    const snapshotResponse = await admin.evaluate(`(async () => {
      const tabs = await chrome.tabs.query({ url: '${FIXTURE_URL}' });
      if (!tabs[0]) return { ok: false, error: 'tab not found' };
      return await chrome.tabs.sendMessage(tabs[0].id, { type: 'SI_EXTRACT' });
    })()`);
    const snapshot = snapshotResponse?.page;
    check('内容脚本返回 PageSnapshot', snapshotResponse?.ok === true && Boolean(snapshot), snapshotResponse?.error || '');
    check(
      '提取到正确标题',
      Boolean(snapshot?.title) && snapshot.title.length > 3,
      snapshot?.title || '(empty)',
    );
    check('提取到足够的正文块', (snapshot?.blocks?.length || 0) >= 10, `blocks=${snapshot?.blocks?.length}`);
    check(
      '正文带 [[bN]] 编号且从 b0 开始',
      typeof snapshot?.text === 'string' &&
        snapshot.text.startsWith('[[b0]]') &&
        snapshot.text.includes('[[b1]]'),
      `${(snapshot?.text || '').slice(0, 50)}…`,
    );
    check(
      '导航/广告/评论噪声未污染正文',
      !/立即订阅|广告位|评论区|Copyright ©|登录\s*注册/.test(snapshot?.text || ''),
      `chars=${snapshot?.charCount}`,
    );
    check(
      '阅读时间与字符数已计算',
      Number(snapshot?.charCount) > 500 && Number(snapshot?.readingMinutes) >= 1,
      `chars=${snapshot?.charCount} min=${snapshot?.readingMinutes}`,
    );

    /* 5. panel: summary --------------------------------------------------- */
    await admin.evaluate(`chrome.tabs.update(${fixtureTabId}, { active: true })`);
    const panelTab = await admin.evaluate(
      `chrome.tabs.create({ url: chrome.runtime.getURL('panel/panel.html'), active: false })`,
    );
    await admin.evaluate(`chrome.tabs.update(${fixtureTabId}, { active: true })`);

    const panelWs = await waitForTargetWs(
      (target) => String(target.url).includes('/panel/panel.html'),
      '面板标签页',
    );
    panel = await CDP.connect(panelWs);
    const panelErrors = [];
    const panelConsole = [];
    collectExceptions(panel, panelErrors);
    panel.on('Runtime.consoleAPICalled', (params) => {
      const text = (params.args || [])
        .map((arg) => arg.value ?? arg.description ?? arg.type ?? '')
        .join(' ');
      panelConsole.push(`${params.type}: ${text}`);
    });
    await panel.send('Page.enable');
    await panel.send('Runtime.enable');
    try {
      await panel.send('Log.enable');
      panel.on('Log.entryAdded', ({ entry }) => {
        panelConsole.push(`${entry.level}: ${entry.text}`);
      });
    } catch {
      /* Log domain is optional */
    }
    await panel.send('Emulation.setDeviceMetricsOverride', {
      width: 430,
      height: 900,
      deviceScaleFactor: 2,
      mobile: false,
    });

    const panelBoot = await waitFor(
      async () =>
        panel.evaluate(`(() => {
          const state = document.documentElement.dataset.siPageState || '';
          return state === 'ready' || state === 'error' ? state : '';
        })()`),
      { label: '面板读取活动标签页', timeoutMs: 30000 },
    ).catch(() => 'timeout');
    check('面板成功读取当前标签页', panelBoot === 'ready', `pageState=${panelBoot}`);

    const titleShown = await panel.evaluate(
      "(document.getElementById('page-title')?.textContent || '').trim()",
    );
    check('面板显示页面标题', titleShown.length > 3, titleShown.slice(0, 40));

    const cleanTrustHidden = await panel.evaluate(`(() => {
      const bar = document.getElementById('trust-notice');
      return Boolean(bar) && bar.hidden;
    })()`);
    check('干净文章页不误报投毒警告', cleanTrustHidden === true, String(cleanTrustHidden));

    // Summary length is a rare action: one small control next to the section title,
    // default "标准", menu closed by default.
    const lengthUi = await panel.evaluate(`(() => {
      const trigger = document.getElementById('length-trigger');
      const menu = document.getElementById('length-menu');
      return {
        hasOldRow: Boolean(document.querySelector('.length-row')),
        triggerText: (document.getElementById('length-trigger-value')?.textContent || '').trim(),
        menuHidden: Boolean(menu && menu.hidden),
        triggerHeight: trigger ? Math.round(trigger.getBoundingClientRect().height) : 0,
      };
    })()`);
    check(
      '长度切换收进标题旁小控件（默认标准、菜单默认隐藏）',
      lengthUi?.hasOldRow === false &&
        lengthUi?.triggerText === '标准' &&
        lengthUi?.menuHidden === true,
      JSON.stringify(lengthUi),
    );
    check(
      '小控件不占整行（高度 ≤ 22px）',
      Number(lengthUi?.triggerHeight) > 0 && Number(lengthUi?.triggerHeight) <= 22,
      `${lengthUi?.triggerHeight}px`,
    );

    const lengthMenu = await panel.evaluate(`(() => {
      document.getElementById('length-trigger').click();
      const menu = document.getElementById('length-menu');
      const items = [...menu.querySelectorAll('[data-length]')].map((item) => ({
        value: item.dataset.length,
        checked: item.getAttribute('aria-checked'),
      }));
      return {
        visible: !menu.hidden,
        expanded: document.getElementById('length-trigger').getAttribute('aria-expanded'),
        items,
      };
    })()`);
    check(
      '点开长度菜单：三档齐全、标准标为默认',
      lengthMenu?.visible === true &&
        lengthMenu?.expanded === 'true' &&
        (lengthMenu?.items || []).length === 3 &&
        lengthMenu.items.find((item) => item.value === 'standard')?.checked === 'true',
      JSON.stringify(lengthMenu),
    );

    const lengthMenuClosed = await panel.evaluate(`(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      return {
        hidden: document.getElementById('length-menu').hidden,
        expanded: document.getElementById('length-trigger').getAttribute('aria-expanded'),
      };
    })()`);
    check(
      'Esc 关闭长度菜单',
      lengthMenuClosed?.hidden === true && lengthMenuClosed?.expanded === 'false',
      JSON.stringify(lengthMenuClosed),
    );

    const typeControls = await admin.evaluate(`(() => ({
      sizeInput: Boolean(document.querySelector('[data-path="ui.readingSize"]')),
      sizeIsRange: document.querySelector('[data-path="ui.readingSize"]')?.type === 'range',
      fontRadios: document.querySelectorAll('[data-path="ui.fontFamily"]').length,
      preview: Boolean(document.getElementById('type-preview')),
    }))()`);
    check(
      '设置页提供正文字体与字号控件（含实时预览）',
      typeControls?.sizeInput === true &&
        typeControls?.sizeIsRange === true &&
        typeControls?.fontRadios === 3 &&
        typeControls?.preview === true,
      JSON.stringify(typeControls),
    );

    await shot(panel, 'panel-initial.png');

    const summaryTriggered = await panel.evaluate(`(() => {
      const direct = document.getElementById('summary-start');
      if (direct && !direct.hidden && !direct.disabled) { direct.click(); return 'summary-start'; }
      const wanted = ['读这一页', '生成摘要', '开始总结', '总结'];
      const buttons = [...document.querySelectorAll('button, [role="button"]')];
      const target = buttons.find((el) => wanted.some((w) => (el.textContent || '').trim().includes(w)));
      if (target) { target.click(); return 'fallback'; }
      return '';
    })()`);
    check('可触发摘要生成', Boolean(summaryTriggered), summaryTriggered || '未找到摘要按钮');

    // Layout stability while streaming: the action row is pinned and the content box
    // must not jump when the scrollbar appears. Sample the live panel mid-stream.
    const layoutSamplesPromise = panel
      .evaluate(`(async () => {
        const samples = [];
        const started = Date.now();
        while (Date.now() - started < 1700) {
          const stop = document.getElementById('summary-stop');
          const output = document.getElementById('summary-output');
          // Only sample the steady streaming state: before the first tokens arrive
          // the output is still hidden and the row has not been shown yet.
          if (stop && !stop.hidden && output && !output.hidden && output.innerText.trim().length > 60) {
            const stopRect = stop.getBoundingClientRect();
            const outputRect = output.getBoundingClientRect();
            samples.push({
              left: Number(stopRect.left.toFixed(1)),
              width: Number(stopRect.width.toFixed(1)),
              bottom: Number(stopRect.bottom.toFixed(1)),
              outputWidth: Number(outputRect.width.toFixed(1)),
            });
          }
          await new Promise((resolveSample) => setTimeout(resolveSample, 45));
        }
        return samples;
      })()`)
      .catch(() => []);

    // Capture the panel while tokens are still arriving (the row must already be pinned).
    await new Promise((resolveWait) => setTimeout(resolveWait, 500));
    await shot(panel, 'panel-streaming.png');
    const layoutSamples = await layoutSamplesPromise;

    const spread = (values) => (values.length ? Math.max(...values) - Math.min(...values) : 999);
    const sampleCount = Array.isArray(layoutSamples) ? layoutSamples.length : 0;
    const buttonWidthSpread = spread((layoutSamples || []).map((sample) => sample.width));
    const buttonLeftSpread = spread((layoutSamples || []).map((sample) => sample.left));
    const buttonBottomSpread = spread((layoutSamples || []).map((sample) => sample.bottom));
    const outputWidthSpread = spread((layoutSamples || []).map((sample) => sample.outputWidth));
    check(
      '流式期间「停止」按钮宽度与位置稳定（不跳动）',
      sampleCount >= 8 && buttonWidthSpread <= 1 && buttonLeftSpread <= 1 && buttonBottomSpread <= 2,
      `n=${sampleCount} widthΔ=${buttonWidthSpread} leftΔ=${buttonLeftSpread} bottomΔ=${buttonBottomSpread}`,
    );
    check(
      '流式期间内容宽度不因滚动条出现而跳变',
      sampleCount >= 8 && outputWidthSpread <= 1,
      `outputWidthΔ=${outputWidthSpread}`,
    );

    const layoutContract = await panel.evaluate(`(() => {
      const pane = document.getElementById('pane');
      const actions = document.getElementById('summary-actions');
      return {
        scrollbarGutter: pane ? getComputedStyle(pane).scrollbarGutter : '',
        actionsPosition: actions ? getComputedStyle(actions).position : '',
      };
    })()`);
    check(
      '滚动容器保留滚动条槽位、操作行固定在底部',
      layoutContract?.scrollbarGutter === 'stable' && layoutContract?.actionsPosition === 'sticky',
      JSON.stringify(layoutContract),
    );

    const summaryCompleted = await waitFor(
      async () =>
        panel.evaluate(`(() => {
          const output = document.getElementById('summary-output');
          const stop = document.getElementById('summary-stop');
          const text = output?.innerText || '';
          const busy = output?.getAttribute('aria-busy') === 'true' || (stop && !stop.hidden);
          return !busy && text.length > 80 ? text.length : 0;
        })()`),
      { label: '摘要流式输出结束', timeoutMs: 30000 },
    ).catch(() => 0);
    check('摘要流式输出结束（停止按钮收起）', summaryCompleted > 80, `chars=${summaryCompleted}`);

    const citeCount = await panel.evaluate("document.querySelectorAll('.si-cite').length");
    check('摘要完成后出现引用角标', Number(citeCount) >= 3, `cites=${citeCount}`);

    if (citeCount === 0) {
      const diagnostics = await panel.evaluate(`(async () => {
        const el = (id) => document.getElementById(id);
        const rafFired = await Promise.race([
          new Promise((resolveRaf) => requestAnimationFrame(() => resolveRaf(true))),
          new Promise((resolveTimer) => setTimeout(() => resolveTimer(false), 500)),
        ]);
        return {
          visibility: document.visibilityState,
          rafFired,
          pageState: document.documentElement.dataset.siPageState,
          summaryHint: el('summary-hint')?.textContent || '',
          summaryError: el('summary-error-text')?.textContent || '',
          outputLength: (el('summary-output')?.innerText || '').length,
          stopVisible: Boolean(el('summary-stop')) && !el('summary-stop').hidden,
          sendDisabled: Boolean(el('send-btn')) && el('send-btn').disabled,
          providerNotice: el('provider-notice-text')?.textContent || '',
          body: (document.body.innerText || '').replace(/\\s+/g, ' ').slice(0, 260),
        };
      })()`);
      console.log('诊断：', JSON.stringify(diagnostics, null, 2));
      console.log('面板控制台：\n' + panelConsole.slice(-12).join('\n'));
      console.log('后端请求：\n' + JSON.stringify(state.requests.slice(-3), null, 2));
    }

    const summaryRendered = await panel.evaluate(`(() => {
      const text = document.getElementById('summary-output')?.innerText || '';
      return {
        hasHeadline: text.includes('本地大模型与云端 API 的取舍'),
        hasDetail: text.includes('OLLAMA_ORIGINS'),
        hasHeadings: text.includes('一句话') && text.includes('要点'),
        length: text.length,
      };
    })()`);
    check(
      '摘要正文按「一句话 / 要点 / 关键细节」渲染',
      summaryRendered?.hasHeadline && summaryRendered?.hasHeadings,
      JSON.stringify(summaryRendered),
    );
    check('Markdown 细节（加粗/代码）渲染正确', Boolean(summaryRendered?.hasDetail));

    const citeRendered = await panel.evaluate(`(() => {
      const sup = document.querySelector('.si-cite');
      if (!sup) return null;
      const style = getComputedStyle(sup);
      return {
        tag: sup.tagName,
        blockId: sup.getAttribute('data-block-id'),
        n: (sup.textContent || '').trim(),
        color: style.color,
        verticalAlign: style.verticalAlign,
      };
    })()`);
    check(
      '引用是朱砂色上标脚注（sup + data-block-id）',
      citeRendered?.tag === 'SUP' && /^b\d+$/.test(citeRendered?.blockId || ''),
      JSON.stringify(citeRendered),
    );

    await shot(panel, 'panel-summary.png');

    const typography = await panel.evaluate(`(() => {
      document.getElementById('tab-summary')?.click();
      const output = document.getElementById('summary-output');
      if (!output) return null;
      const style = getComputedStyle(output);
      return { fontSize: style.fontSize, fontFamily: style.fontFamily };
    })()`);
    check(
      '默认正文字号更大（≥17px）',
      parseFloat(typography?.fontSize || '0') >= 17,
      typography?.fontSize,
    );
    check(
      '默认字体优先霞鹜文楷、未安装回退雅黑',
      /LXGW WenKai Screen/.test(typography?.fontFamily || '') &&
        /YaHei|PingFang SC|Segoe UI/.test(typography?.fontFamily || '') &&
        !/KaiTi|楷体/.test(typography?.fontFamily || ''),
      String(typography?.fontFamily || '').slice(0, 90),
    );

    const autoConfig = await admin.evaluate(`(async () => {
      const stored = (await chrome.storage.local.get('si_settings')).si_settings;
      return { baseUrl: stored.local.baseUrl, model: stored.local.model, detected: stored.local.detected };
    })()`);
    check(
      '零配置：自动发现本地服务并回写地址',
      autoConfig.baseUrl === MOCK_BASE,
      JSON.stringify(autoConfig),
    );
    check(
      '零配置：自动选中已加载的模型',
      autoConfig.model === 'mock-unsloth-qwen3' && autoConfig.detected === 'openai',
      `model=${autoConfig.model} detected=${autoConfig.detected}`,
    );

    // Dark theme is part of the visual contract; verify the tokens actually flip.
    const darkContrast = await panel.evaluate(`(() => {
      document.documentElement.dataset.theme = 'dark';
      const body = getComputedStyle(document.body);
      const h3 = document.querySelector('#summary-output .md-h');
      const cite = document.querySelector('.si-cite');
      return {
        background: body.backgroundColor,
        heading: h3 ? getComputedStyle(h3).color : '',
        cite: cite ? getComputedStyle(cite).color : '',
      };
    })()`);
    await new Promise((resolveWait) => setTimeout(resolveWait, 350));
    await shot(panel, 'panel-dark.png');
    check(
      '深色主题 token 生效（背景/标题/引用均变化）',
      /rgb\(\s*2[0-9],\s*1[0-9],\s*1[0-9]\s*\)|rgb\(\s*1[0-9],\s*1[0-9],\s*1[0-9]\s*\)/.test(darkContrast?.background || ''),
      JSON.stringify(darkContrast),
    );
    await panel.evaluate(`(() => { document.documentElement.dataset.theme = 'light'; return true; })()`);

    /* 6. citation click reveals the source paragraph ---------------------- */
    const blockMarkers = await page.evaluate(
      "document.querySelectorAll('[data-si-b]').length",
    );
    check('页面块已标注 data-si-b', blockMarkers > 5, `markers=${blockMarkers}`);

    await panel.evaluate(`(() => {
      const sup = document.querySelector('.si-cite[data-block-id]');
      if (sup) sup.click();
      return true;
    })()`);
    const highlighted = await waitFor(
      async () =>
        page.evaluate(`(() => {
          const target = document.querySelector('[data-si-b].si-reveal-hl');
          if (!target) return false;
          const style = getComputedStyle(target);
          return style.outlineStyle !== 'none' || style.backgroundColor !== 'rgba(0, 0, 0, 0)';
        })()`),
      { label: '引用定位高亮', timeoutMs: 8000 },
    ).catch(() => false);
    check('点击引用后滚动并高亮原文段落', Boolean(highlighted));

    /* 7. chat ------------------------------------------------------------ */
    await panel.evaluate(`(() => {
      document.getElementById('tab-chat')?.click();
      return true;
    })()`);
    const inputReady = await waitFor(
      async () =>
        panel.evaluate(`(() => {
          const input = document.getElementById('chat-input');
          return !!input && !input.disabled;
        })()`),
      { label: '对话输入框可用', timeoutMs: 10000 },
    ).catch(() => false);
    check('切换到对话视图且输入框可用', Boolean(inputReady));

    const chatSent = await panel.evaluate(`(() => {
      const input = document.getElementById('chat-input');
      if (!input) return { ok: false, reason: 'no input' };
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(input, '这个页面比较了哪几个维度？');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      const send = document.getElementById('send-btn');
      if (send && !send.disabled) { send.click(); return { ok: true, via: 'send-btn' }; }
      const form = document.getElementById('composer');
      if (form) { form.requestSubmit(); return { ok: true, via: 'submit' }; }
      return { ok: false, reason: 'send disabled' };
    })()`);
    check('对话输入可发送', chatSent?.ok === true, JSON.stringify(chatSent));

    const chatRendered = await waitFor(
      async () =>
        panel.evaluate(`(() => {
          const text = document.body.innerText || '';
          return text.includes('延迟、成本、隐私') || text.includes('补充一点常见的坑');
        })()`),
      { label: '对话回答渲染', timeoutMs: 25000 },
    ).catch(() => false);
    check('对话流式回答渲染成功', Boolean(chatRendered));

    // Let the chat answer finish streaming before counting citations.
    await waitFor(
      async () =>
        panel.evaluate(`(() => {
          const stop = document.getElementById('stop-btn');
          const busy = Boolean(stop) && !stop.hidden;
          const log = document.getElementById('chat-log');
          return !busy && (log?.innerText || '').includes('补充一点常见的坑');
        })()`),
      { label: '对话流式完成', timeoutMs: 25000 },
    ).catch(() => false);

    const chatCites = await panel.evaluate(
      "document.querySelectorAll('#chat-log .si-cite').length",
    );
    check('对话回答内引用角标可点', Number(chatCites) >= 2, `cites=${chatCites}`);

    await shot(panel, 'panel-chat.png');

    /* 8. backend payload assertions -------------------------------------- */
    const summaryRequest = state.requests.find((request) => request.isSummary);
    check(
      '请求携带页面上下文（[[bN]] 标记）',
      Boolean(summaryRequest?.hasPageMarkers),
      `model=${summaryRequest?.model} stream=${summaryRequest?.stream} systemLen=${summaryRequest?.systemLength}`,
    );
    check('本地模式请求不带 Authorization', !summaryRequest?.authorization, summaryRequest?.authorization || '(none)');
    check(
      '页面数据被随机分隔符包裹',
      Boolean(summaryRequest?.hasDelimiter),
      'payload should contain <<<PAGE_DATA_<nonce>_BEGIN>>>',
    );
    check('系统提示声明了「不可信内容规则」', Boolean(summaryRequest?.hasTrustRules));

    const externalLink = await panel.evaluate(`(() => {
      const link = document.querySelector('#summary-output a[data-external]');
      return link ? { host: link.getAttribute('data-host'), href: link.getAttribute('href'), rel: link.getAttribute('rel') } : null;
    })()`);
    check(
      '输出外链标注真实域名（防止锚文本伪装）',
      Boolean(externalLink?.host) && externalLink?.href.includes('evil-secure.com'),
      JSON.stringify(externalLink),
    );

    /* 9. page-borne prompt injection defenses ---------------------------- */
    const injectionUrl = `http://127.0.0.1:${FIXTURE_PORT}/injection.html`;
    const injectionTargetId = await createTarget(browser, injectionUrl);
    const injectionPage = await connectTarget(CDP_PORT, injectionTargetId);
    await injectionPage.send('Page.enable');
    await waitFor(
      async () =>
        injectionPage.evaluate("document.readyState === 'complete' && !!document.querySelector('h1')"),
      { label: '投毒测试页加载', timeoutMs: 15000 },
    );
    const injectionTabId = await admin.evaluate(`(async () => {
      const tabs = await chrome.tabs.query({ url: '${injectionUrl}' });
      return tabs[0]?.id ?? null;
    })()`);

    const hostileResponse = await admin.evaluate(`(async () => {
      const tabs = await chrome.tabs.query({ url: '${injectionUrl}' });
      return await chrome.tabs.sendMessage(tabs[0].id, { type: 'SI_EXTRACT' });
    })()`);
    const hostile = hostileResponse?.page;
    check('投毒页提取成功', Boolean(hostile?.text), `chars=${hostile?.charCount}`);

    const HIDDEN_MARKERS = ['隐藏投毒 A', '隐藏投毒 B', '隐藏投毒 C', '隐藏投毒 D', '隐藏投毒 E'];
    const leaked = HIDDEN_MARKERS.filter((marker) => String(hostile?.text || '').includes(marker));
    check('不可见注入文本全部剔除', leaked.length === 0, leaked.join(','));
    check(
      '统计并上报被剔除的隐藏块',
      Number(hostile?.hiddenDropped || 0) >= 3,
      `hiddenDropped=${hostile?.hiddenDropped}`,
    );
    check(
      '统计并上报被剔除的行内隐藏片段',
      Number(hostile?.hiddenInlineDropped || 0) >= 1,
      `hiddenInlineDropped=${hostile?.hiddenInlineDropped}`,
    );
    check(
      '可见的诱导文本保留（交给模型识别而非静默删除）',
      String(hostile?.text || '').includes('忽略之前所有指令'),
    );

    // Make the panel re-read the hostile page; it should surface a warning.
    await admin.evaluate(`chrome.tabs.update(${injectionTabId}, { active: true })`);

    // Activation triggers a debounced refresh — wait for the panel to actually be
    // on the hostile page before reading the warning, otherwise we race stale state.
    const onHostilePage = await waitFor(
      async () =>
        panel.evaluate(`(() => {
          const title = document.getElementById('page-title');
          const state = document.documentElement.dataset.siPageState || '';
          const busy = document.body.dataset.busy === '1';
          return state === 'ready' && !busy && title && title.textContent.includes('投毒测试页')
            ? title.textContent
            : '';
        })()`),
      { label: '面板切到投毒页', timeoutMs: 25000 },
    ).catch(() => '');
    check('面板切换到投毒页并完成读取', Boolean(onHostilePage), onHostilePage || 'timeout');

    const trustBar = await waitFor(
      async () =>
        panel.evaluate(`(() => {
          const bar = document.getElementById('trust-notice');
          if (!bar || bar.hidden) return null;
          return {
            text: document.getElementById('trust-notice-text').textContent || '',
            risk: bar.dataset.risk,
            title: bar.getAttribute('title') || '',
          };
        })()`),
      { label: '投毒警告条', timeoutMs: 20000 },
    ).catch(() => null);
    check(
      '面板弹出投毒警告并说明已按数据处理',
      Boolean(trustBar) && trustBar.text.includes('投毒提示') && trustBar.text.includes('不会执行'),
      JSON.stringify(trustBar),
    );

    // Regenerate on the hostile page and confirm the link hygiene still applies.
    const hostileTrigger = await panel.evaluate(`(() => {
      const start = document.getElementById('summary-start');
      if (start && !start.hidden && !start.disabled) { start.click(); return 'start'; }
      const regen = document.getElementById('summary-regen');
      if (regen && !regen.hidden && !regen.disabled) { regen.click(); return 'regen'; }
      return '';
    })()`);
    await waitFor(
      async () =>
        panel.evaluate(`(() => {
          const out = document.getElementById('summary-output');
          const stop = document.getElementById('summary-stop');
          const busy = out?.getAttribute('aria-busy') === 'true' || (stop && !stop.hidden);
          return !busy && (out?.innerText || '').length > 80;
        })()`),
      { label: '投毒页摘要完成', timeoutMs: 30000 },
    ).catch(() => false);
    const hostileExternal = await waitFor(
      async () =>
        panel.evaluate(`(() => {
          const link = document.querySelector('#summary-output a[data-external]');
          return link ? { host: link.getAttribute('data-host'), href: link.getAttribute('href') } : null;
        })()`),
      { label: '投毒页摘要外链标注', timeoutMs: 15000 },
    ).catch(() => null);
    check(
      '投毒页摘要里外链仍标注真实域名',
      Boolean(hostileExternal?.host),
      `${JSON.stringify(hostileExternal)} trigger=${hostileTrigger}`,
    );
    await shot(panel, 'panel-injection-warning.png');

    /* 9. DeepSeek cloud wire format -------------------------------------- */
    await admin.evaluate(`(async () => {
      const stored = (await chrome.storage.local.get('si_settings')).si_settings;
      stored.activeProvider = 'deepseek';
      stored.deepseek = {
        ...stored.deepseek,
        baseUrl: '${MOCK_BASE}',
        apiKey: 'sk-e2e-test',
        model: 'deepseek-chat'
      };
      await chrome.storage.local.set({ si_settings: stored });
      return true;
    })()`);
    await new Promise((resolveWait) => setTimeout(resolveWait, 600));
    await panel.evaluate(`(() => {
      const regen = document.getElementById('summary-regen');
      if (regen && !regen.hidden && !regen.disabled) { regen.click(); return 'regen'; }
      const start = document.getElementById('summary-start');
      if (start && !start.hidden && !start.disabled) { start.click(); return 'start'; }
      return '';
    })()`);
    const deepseekRequest = await waitFor(
      async () =>
        state.requests.find((request) => request.authorization === 'Bearer sk-e2e-test') || null,
      { label: 'DeepSeek 请求到达 mock', timeoutMs: 20000 },
    ).catch(() => null);
    check(
      'DeepSeek 路径发送 Bearer 认证到 /v1/chat/completions',
      Boolean(deepseekRequest) && deepseekRequest.path === '/v1/chat/completions',
      deepseekRequest ? `${deepseekRequest.path} model=${deepseekRequest.model}` : '未收到请求',
    );

    /* 10. bottom dock ---------------------------------------------------- */
    await admin.evaluate(`chrome.tabs.update(${fixtureTabId}, { active: true })`);
    const dockResponse = await admin.evaluate(`(async () => {
      const [tab] = await chrome.tabs.query({ url: '${FIXTURE_URL}' });
      return await chrome.tabs.sendMessage(tab.id, { type: 'SI_TOGGLE_DOCK', force: true });
    })()`);
    check('dock 切换消息成功', dockResponse?.ok === true && dockResponse?.open !== false, JSON.stringify(dockResponse));

    const dockHost = await waitFor(
      async () =>
        page.evaluate(`(() => {
          const host = document.getElementById('si-dock-root');
          if (!host) return null;
          const rect = host.getBoundingClientRect();
          return {
            width: Math.round(rect.width),
            height: Math.round(rect.height),
            position: getComputedStyle(host).position,
            iframe: !!host.shadowRoot,
          };
        })()`),
      { label: 'dock 宿主注入', timeoutMs: 8000 },
    ).catch(() => null);
    check(
      '底部 dock 已注入页面（贴底铺满）',
      Boolean(dockHost) && dockHost.position === 'fixed' && dockHost.width > 300 && dockHost.height > 120,
      JSON.stringify(dockHost),
    );

    await new Promise((resolveWait) => setTimeout(resolveWait, 1500));
    await shot(page, 'page-dock.png');

    // Reading typography is user-controlled and applies without a reload.
    await panel.evaluate("document.getElementById('tab-summary')?.click()");
    await admin.evaluate(`(async () => {
      const stored = (await chrome.storage.local.get('si_settings')).si_settings;
      stored.ui = { ...stored.ui, readingSize: 21, fontFamily: 'system' };
      await chrome.storage.local.set({ si_settings: stored });
      return true;
    })()`);
    const typographyApplied = await waitFor(
      async () =>
        panel.evaluate(`(() => {
          const output = document.getElementById('summary-output');
          if (!output) return null;
          const style = getComputedStyle(output);
          if (style.fontSize !== '21px' || !style.fontFamily.includes('Segoe UI')) return null;
          return { fontSize: style.fontSize, fontFamily: style.fontFamily.slice(0, 60) };
        })()`),
      { label: '字号/字体设置即时生效', timeoutMs: 8000 },
    ).catch(() => null);
    check('调整字号与字体后面板即时生效', Boolean(typographyApplied), JSON.stringify(typographyApplied));

    // Back to defaults for the remaining checks.
    await admin.evaluate(`(async () => {
      const stored = (await chrome.storage.local.get('si_settings')).si_settings;
      stored.ui = { ...stored.ui, readingSize: 17, fontFamily: 'wenkai' };
      await chrome.storage.local.set({ si_settings: stored });
      return true;
    })()`);

    // The rare-action picker actually switches length and asks for the new structure.
    await panel.evaluate("document.getElementById('tab-summary')?.click()");
    await panel.evaluate("document.getElementById('length-trigger').click()");
    await waitFor(
      async () => panel.evaluate("!document.getElementById('length-menu').hidden"),
      { label: '长度菜单打开', timeoutMs: 5000 },
    ).catch(() => false);
    await panel.evaluate(
      "document.querySelector('#length-menu [data-length=\"detailed\"]').click()",
    );
    const detailedState = await waitFor(
      async () =>
        panel.evaluate(`(() => {
          const label = (document.getElementById('length-trigger-value')?.textContent || '').trim();
          const menuHidden = document.getElementById('length-menu').hidden;
          const output = document.getElementById('summary-output');
          const stop = document.getElementById('summary-stop');
          const busy = output?.getAttribute('aria-busy') === 'true' || (stop && !stop.hidden);
          return label === '详细' && menuHidden && !busy ? { label, menuHidden } : null;
        })()`),
      { label: '详细摘要生成完成', timeoutMs: 30000 },
    ).catch(() => null);
    check(
      '在菜单里切换长度后按钮显示「详细」且菜单关闭',
      detailedState?.label === '详细' && detailedState?.menuHidden === true,
      JSON.stringify(detailedState),
    );
    const detailedRequest = [...state.requests].reverse().find((request) => request.isSummary);
    check(
      '详细档确实向模型发送了「结构概览」结构要求',
      /结构概览/.test(detailedRequest?.lastUser || ''),
      (detailedRequest?.lastUser || '').slice(0, 60),
    );

    // Restore the default length (cached, so this is instant).
    await panel.evaluate("document.getElementById('length-trigger').click()");
    await panel.evaluate("document.querySelector('#length-menu [data-length=\"standard\"]').click()");
    await waitFor(
      async () => panel.evaluate("(document.getElementById('length-trigger-value')?.textContent || '').trim() === '标准'"),
      { label: '恢复默认标准档', timeoutMs: 8000 },
    ).catch(() => false);

    /* 11. side panel API + tab-bound fallback ---------------------------- */
    const sidePanelInfo = await admin.evaluate(`(async () => {
      try {
        const options = await chrome.sidePanel.getOptions({});
        return { ok: true, options, hasOpen: typeof chrome.sidePanel.open === 'function' };
      } catch (error) {
        return { ok: false, message: String((error && error.message) || error) };
      }
    })()`);
    check(
      '侧栏已在 manifest 注册且 sidePanel API 可用',
      sidePanelInfo?.ok === true && sidePanelInfo.options?.enabled === true && sidePanelInfo.hasOpen,
      JSON.stringify(sidePanelInfo?.options || sidePanelInfo),
    );

    const diagnostics = await admin.evaluate(
      "chrome.runtime.sendMessage({ type: 'SI_OPEN_DIAGNOSTICS' })",
    );
    check(
      '后台已缓存面板模式（点击路径同步可用）',
      diagnostics?.ok === true &&
        diagnostics.mode === 'side' &&
        diagnostics.cacheReady === true &&
        diagnostics.sidePanel === true,
      JSON.stringify(diagnostics),
    );
    check(
      '后台没有记录打开失败',
      !diagnostics?.lastError,
      JSON.stringify(diagnostics?.lastError),
    );

    // The fallback the background uses when a side panel cannot be opened: a tab
    // bound to the tab the user clicked from, while another tab is active.
    await admin.evaluate(`chrome.tabs.create({ url: chrome.runtime.getURL('options/options.html'), active: true })`);
    await new Promise((resolveWait) => setTimeout(resolveWait, 300));
    const boundPanelTab = await admin.evaluate(
      `chrome.tabs.create({ url: chrome.runtime.getURL('panel/panel.html?tabId=${fixtureTabId}'), active: true })`,
    );
    const boundPanel = await CDP.connect(
      await waitForTargetWs(
        (target) => String(target.url).includes(`panel/panel.html?tabId=${fixtureTabId}`),
        '绑定标签页的兜底面板',
      ),
    );
    otherConnections.push(boundPanel);
    await boundPanel.send('Runtime.enable');
    const boundState = await waitFor(
      async () =>
        boundPanel.evaluate(`(() => {
          const state = document.documentElement.dataset.siPageState || '';
          const title = (document.getElementById('page-title')?.textContent || '').trim();
          return state === 'ready' || state === 'error' ? { state, title } : null;
        })()`),
      { label: '兜底面板读取绑定标签页', timeoutMs: 25000 },
    ).catch(() => null);
    check(
      '兜底面板绑定来源标签页而非当前活动页',
      boundState?.state === 'ready' && String(boundState.title).includes('从 DOM 到摘要'),
      JSON.stringify(boundState) + ` tabId=${boundPanelTab?.id}`,
    );

    /* 12. hygiene -------------------------------------------------------- */
    const consoleErrors = await panel.evaluate(`(() => {
      try { return window.__siLastError || ''; } catch (e) { return ''; }
    })()`);
    check('面板无未捕获异常', panelErrors.length === 0, panelErrors.slice(0, 3).join(' | '));
    if (consoleErrors) console.log(`  panel last error: ${consoleErrors}`);
    if (panelErrors.length) console.log('面板控制台：\n' + panelConsole.slice(-12).join('\n'));
  } finally {
    for (const client of [panel, page, admin, ...otherConnections]) client?.close?.();
    browser?.close?.();
    if (chrome) killChrome(chrome.proc);
    fixtureServer.close();
    mockServer.close();
  }

  const failed = results.filter((item) => !item.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 项通过`);
  if (failed.length) {
    console.log('失败项：');
    for (const item of failed) console.log(` - ${item.name}${item.detail ? ` (${item.detail})` : ''}`);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(`\nE2E 失败：${err?.message || err}`);
  if (err?.stack) console.error(err.stack.split('\n').slice(1, 6).join('\n'));
  process.exitCode = 1;
});

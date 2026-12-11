# Summarize It — 设计说明

日期：2026-12-11
状态：已确认（三项关键取舍由用户在开工前选定）

## 问题

用户每天读大量长文，需要一个不打断阅读的边栏工具：**先判断值不值得读，再就内容追问**。
现有摘要插件要么绑定单一云端模型（贵、隐私顾虑），要么做不了"基于全文的追问"。
本扩展同时支持 DeepSeek 云端与本地模型（Unsloth / Ollama / vLLM 等），把选择权交给用户。

## 三项已确认的决策

| 决策 | 选择 | 理由 |
|---|---|---|
| 本地后端接入方式 | Ollama + OpenAI 兼容双协议，自动探测 | Unsloth 是微调框架，推理要落在别的服务上；同时覆盖 Ollama 原生与 vLLM/llama.cpp/LM Studio，兼容性最好，无需用户理解协议差异 |
| 面板形态 | 右侧栏为主，可切底部悬浮栏 | 右侧栏原生 `sidePanel` 不受页面 CSS 干扰，是主路径；底部栏更适合宽屏长文阅读，用 iframe + closed shadow root 复用同一套 UI |
| 第一版功能边界 | 摘要 + 全文对话 + 引用定位 | 引用定位是差异化核心：摘要与回答里的上标脚注可点，直接滚回原文并高亮，避免"AI 说了什么但不知道出处" |

## 架构

零构建、零依赖的 Manifest V3 扩展。浏览器直接加载 `chrome://extensions` → 加载已解压的扩展程序。

```
┌──────────────────────────── Chrome ────────────────────────────┐
│                                                                │
│  [网页]  content/extractor.js ──PageSnapshot──▶ 消息通道         │
│          content/dock.js ──iframe──▶ panel/panel.html?dock=1    │
│                                                                │
│  side panel: panel/panel.html ──┐                              │
│                                 ├─▶ lib/llm.js ─▶ lib/providers.js ─▶ fetch
│  options/options.html ──────────┘        │                         │
│                                          └─ lib/prompts.js          ├─▶ DeepSeek API
│  background.js（面板开合、右键菜单、快捷键）  lib/markdown.js           └─▶ 本地 127.0.0.1
└────────────────────────────────────────────────────────────────┘
```

### 数据流

1. 面板查询当前活动标签页，向内容脚本发 `SI_EXTRACT`。
2. `content/extractor.js` 自带启发式正文提取（无 Readability 依赖）：剔除导航/广告/评论，
   对 `article/main` 等候选容器按文本长度、标点密度加分，按链接/表单密度减分；
   收集块元素，编号 `b0..bN`，同时把 `data-si-b` 写回真实 DOM。
3. 面板把页面拼成带 `[[bN]]` 编号的上下文，交给 `lib/prompts.js` 构造消息。
4. `lib/llm.js` 解析当前 provider，本地模式下按需探测协议（先 `/api/tags` 判 Ollama，
   再 `/v1/models` 判 OpenAI 兼容），把探测结果缓存到 settings。
5. `lib/providers.js` 统一两种线格式：OpenAI 走 SSE，Ollama 走 NDJSON，都按行增量解析，
   `onDelta` 回传累积文本；错误统一映射为中文 `friendly` 文案。
6. 模型输出里的 `[[bN]]` 由 `lib/markdown.js` 转成朱砂红上标脚注；点击 → `SI_REVEAL`
   → 内容脚本滚动并高亮原文段落。
7. 模型输出全程经过转义后再渲染，原始 HTML 永不解释，链接只允许 http(s)/mailto。

### 关键设计取舍

- **LLM 调用放在面板页而非 service worker**：扩展页有 host 权限可跨域，`ReadableStream`
  流式读取简单直接；service worker 会因空闲被回收，且消息转发流式数据更复杂。
- **上下文放 system 消息**：DeepSeek 前缀缓存对稳定前缀生效，多轮对话时不必重复计费整篇正文。
- **不持久化聊天记录**：面板实例内存里保存，摘要按 `tabId + url + 长度档` 缓存到
  `chrome.storage.session`，关闭浏览器即清空。隐私优先，也避免垃圾数据。
- **不引入 npm**：目标环境无法访问 npm registry；零依赖同时换来"改一行就生效"的开发体验。

### 错误处理

所有对外错误都有中文可执行提示，绝不把堆栈抛给用户：

| 场景 | 提示方向 |
|---|---|
| 本地服务未启动 / CORS 拦截 | 指向 `OLLAMA_ORIGINS=chrome-extension://*`、`--cors`、`--allowed-origins` |
| 401 / 402 | 检查 API Key / 余额 |
| 404 | 检查 Base URL 与模型名 |
| 请求超时 | 说明本地模型首次加载慢，建议重试 |
| `chrome://` 等受限页面 | 说明浏览器不允许注入，建议换普通网页 |
| 未配置 Key 或模型 | 内联引导到设置页，而不是报错 |

### 测试策略

- `tests/all.mjs`（38 项）：markdown 转义/XSS/引用编号、prompt 构造与历史裁剪、
  providers 的 URL 归一化与 SSE/NDJSON 解析、错误映射、settings 深合并与规范化。
  全部用 stub 的 `fetch`/`chrome.storage` 完成，无需网络与浏览器。
- `tests/e2e.mjs`：真实 Chrome + 本地 mock 的 OpenAI 兼容服务（与 vLLM 服务 Unsloth
  模型是同一条线格式），验证扩展加载 → 提取 → 流式摘要 → 引用渲染 → 点击回原文 →
  多轮对话 → 底部 dock，并输出 `.e2e/shots/*.png` 供人工复核。
  该脚本需要 Chrome 能启动（命名管道），沙箱内需完全权限运行。

## 视觉方向

「墨纸 / Ink & Paper」：暖纸底、墨色正文、单一朱砂红强调、衬线标题、hairline 分隔线。
不加圆角卡片堆叠。把引用做成印刷体上标脚注——这是与通用 AI 侧栏最明显的区别，
也让"AI 的每句话都能回到原文"这件事在视觉上成立。

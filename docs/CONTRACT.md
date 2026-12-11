# Summarize It — Build Contract (v1)

Single source of truth for module boundaries. **Do not change exported names or data shapes
without updating this file first.**

## Product

Chrome MV3 extension named **Summarize It**. Summarizes the current page and lets the user chat
with the page. Backends: DeepSeek cloud API and local models (Ollama native API or any
OpenAI-compatible server such as vLLM / llama.cpp / LM Studio — e.g. an Unsloth model served locally).

Panel lives in the Chrome side panel by default, with an alternative floating bottom dock.

**Hard constraint: zero build step, zero npm dependencies.** Plain ES modules for extension pages
and the service worker; plain classic IIFE scripts for content scripts. The folder must load
directly via `chrome://extensions` → "Load unpacked".

## File ownership

| Path | Owner | Notes |
|---|---|---|
| `manifest.json`, `background.js` | lead | |
| `lib/**` | lead | Shared ES modules |
| `panel/**` | panel-ui | Side panel + dock UI |
| `content/**`, `tests/fixture/**` | content-extract | Classic scripts, no imports |
| `options/**` | options-page | Settings page |
| `icons/**`, `tests/*.mjs`, `README.md`, `docs/**` | lead | |

Never write outside your scope.

## PageSnapshot (content script → panel)

Produced by `content/extractor.js`, consumed by `lib/prompts.js` and `panel/panel.js`.

```js
{
  version: 1,
  url: "https://example.com/post",
  title: "Article title",
  siteName: "Example",
  description: "meta description or ''",
  lang: "zh-CN" | "en" | "",
  byline: "Author name or ''",
  publishedTime: "2026-01-01 or ''",
  charCount: 12400,              // plain-text chars of extracted content
  readingMinutes: 6,             // ceil(charCount / 500) for zh, /1000 for latin-ish; just be sensible
  blocks: [                      // ordered, extraction order
    { id: "b0", tag: "h1", text: "Title", depth: 0 },
    { id: "b1", tag: "p",  text: "Paragraph text …", depth: 0 }
  ],
  outline: [                     // navigation entries, from h1–h6
    { blockId: "b0", level: 1, text: "Title" }
  ],
  text: "…",                     // assembled plaintext, each block prefixed by its marker
  truncated: false,              // true if extraction itself hit a hard cap
  fallback: false,               // true if no main container was found and body text was used
  hiddenDropped: 0,              // blocks dropped because a human could not see them
  hiddenInlineDropped: 0         // inline text runs dropped for the same reason
}
```

`hiddenDropped` / `hiddenInlineDropped` are the page-borne prompt-injection signal:
invisible text is a classic carrier for instructions aimed at a model, so the extractor
removes it and reports the count. The panel turns either count (or any `lib/guard.js`
injection match) into a "投毒提示" warning strip.

Rules:
- `blocks` ids are stable within one extraction: `b0`, `b1`, … ascending in DOM order.
- Only meaningful block elements: `h1..h6`, `p`, `li`, `blockquote`, `pre`, `td`, `dd`, `dt`, `figcaption`.
- `text` assembles blocks as `[[b3]] content` separated by `\n\n` — this is what the model sees, so
  the model can cite with `[[b3]]`.
- Extraction cap: stop after ~120,000 chars of block text; set `truncated: true`.

## Citations

Model is instructed to emit citations as `[[b12]]`. `lib/markdown.js` converts them into
`<sup class="si-cite" data-block-id="b12">N</sup>` with sequential numbering in order of appearance.
The panel delegates clicks on `.si-cite` to `chrome.tabs.sendMessage(tabId, {type:'SI_REVEAL', blockId})`.

## Runtime message protocol

All via `chrome.runtime.sendMessage` / `chrome.tabs.sendMessage`.

| Type | Direction | Payload | Response |
|---|---|---|---|
| `SI_EXTRACT` | panel/background → content | `{}` | `{ok:true, page:PageSnapshot}` or `{ok:false, error:string}` |
| `SI_REVEAL` | panel → content | `{blockId}` | `{ok:true}` |
| `SI_TOGGLE_DOCK` | background → content | `{force?:boolean, height?:number}` | `{ok:true, open:boolean}` |
| `SI_DOCK_STATE` | content → background | `{open:boolean}` | `{ok:true}` |
| `SI_GET_PAGE` | panel/background → content | `{}` | same as `SI_EXTRACT` |
| `SI_OPEN_OPTIONS` | any → background | `{}` | `{ok:true}` |

Content scripts must answer messages from extension pages. Panel must handle "receiving end does not
exist" (content script not injected, e.g. `chrome://` pages) with a friendly Chinese error.

## Settings (`chrome.storage.local`, key `si_settings`)

`lib/settings.js` merges defaults on every read, so partial objects are safe.

```js
{
  activeProvider: "deepseek",            // "deepseek" | "local"
  deepseek: { apiKey: "", baseUrl: "https://api.deepseek.com", model: "deepseek-chat", temperature: 0.3 },
  local:    { baseUrl: "http://127.0.0.1:11434", mode: "auto",   // "auto" | "ollama" | "openai"
              detected: "",              // cached probe result, lib/llm.js writes it: "" | "ollama" | "openai"
              autoDiscover: true,        // probe 11434/8888/1234/8000/8080 when the configured URL is down
              model: "", apiKey: "", temperature: 0.3 },
  summary:  { length: "standard",        // "brief" | "standard" | "detailed"
              language: "zh",            // "zh" (default, always Chinese) | "auto" (page language) | "en"
              format: "bullets" },       // "bullets" | "prose"
  chat:     { maxContextChars: 24000, includePageContext: true },
  ui:       { mode: "side",              // "side" | "bottom"
              theme: "auto",             // "auto" | "light" | "dark"
              fontFamily: "wenkai",      // "wenkai" (LXGW WenKai Screen → Microsoft YaHei → sans) | "ink" | "system"
              readingSize: 17,           // px for summary/answer body, 14–24
              dockHeight: 42 },          // percent of viewport height, 25–85
  streaming: true
}
```

`local.detected` is a cache written by `lib/llm.js` after an `auto`-mode probe so later calls
skip the detection round-trip; UI code may read it but should not overwrite it while the base URL
is unchanged.

`_version` carries `SETTINGS_VERSION` (currently 2) and drives a one-time migration inside
`getSettings()`: v1 defaulted `summary.language` to `"auto"`, which produced English summaries on
English pages, so an untagged/old document is rewritten to `"zh"` once. A deliberate `"auto"`
choice made after that migration is preserved.

## lib/ exports (exact)

```js
// lib/settings.js  (an `si_settings` change also fires chrome.storage.onChanged)
export const DEFAULT_SETTINGS;
export async function getSettings();                 // → merged Settings
export async function saveSettings(patch);           // deep-merge patch, persist, → Settings
export async function resetSettings();               // → Settings
export function onSettingsChanged(cb);               // → unsubscribe()

// lib/guard.js — page text is untrusted data
export const INJECTION_PATTERNS;                     // [{id,label,re}] directive-looking phrasing
export function scanForInjection(text);              // → {count, risk:"none"|"low"|"high", labels[], samples[]}
export function createNonce();                       // → 12-char unguessable token
export function wrapUntrusted(text, nonce, label?);  // → "<<<PAGE_DATA_<nonce>_BEGIN>>> … <<<PAGE_DATA_<nonce>_END>>>"
export const UNTRUSTED_MARKER_HINT;                  // stable system-prompt description of the markers

// lib/util.js
export function escapeHtml(str);
export function debounce(fn, ms);
export function clamp(n, min, max);
export function estimateReadingMinutes(chars);
export function formatRelativeTime(ts);
export function sleep(ms);
export function isAbortError(err);

// lib/providers.js
export const PROVIDERS;          // {deepseek:{...}, local:{...}} metadata: id, label, hint, defaultBaseUrl, defaultModel, knownModels
export function chatUrl(baseUrl);           // normalize OpenAI-compatible endpoint
export async function probeLocal(baseUrl, {signal, timeoutMs, apiKey});
                                            // → {mode:"ollama"|"openai", models:string[]}
export const LOCAL_CANDIDATES;              // [{baseUrl,label}] 11434 Ollama / 8888 Unsloth Studio /
                                            // 1234 LM Studio / 8000 vLLM / 8080
export async function discoverLocalEndpoint({signal, apiKey, timeoutMs, candidates});
                                            // probes candidates in parallel, first success wins
                                            // → {mode, models, baseUrl, label}; throws ApiError on failure
export async function listModels(providerId, settings, {signal}); // → string[]
export async function streamChat({kind, baseUrl, model, apiKey, messages, temperature, signal, onDelta});
                                            // kind: "openai" | "ollama". → {text}
                                            // onDelta({delta, text}) called progressively

// lib/llm.js
export function resolveProviderConfig(settings, providerId);  // → {providerId, kind, label, baseUrl, model, apiKey}
export async function runChat({settings, messages, providerId, signal, onDelta});
                                            // → {text, providerId, model, label, baseUrl, discovered}
                                            // Zero-config: local probes the configured URL, then auto-discovers
                                            // LOCAL_CANDIDATES (unless local.autoDiscover=false), picks the first
                                            // (preferably loaded) model and persists it; a DeepSeek request with no
                                            // API key falls back to a discovered local model.
                                            // throws Error with .friendly (Chinese, user-facing) on failure

// lib/prompts.js
export const SUMMARY_LENGTHS;                 // {brief:{label, hint}, standard:{...}, detailed:{...}}
export function buildPageContext(page, maxChars);        // → string with [[bN]] markers, may truncate cleanly
export function buildSummaryMessages({page, settings});  // → [{role,content}, ...]
export function buildChatMessages({page, settings, history, question}); // → messages[]

// lib/markdown.js
export function renderMarkdown(md);   // → {html, cites:[{blockId, n}]}; escapes all HTML; safe links only
```

## Content script rules (content-extract)

- Classic scripts, no `import`. Expose nothing globally except the minimum (`globalThis.__SI_extractor`).
- Listeners installed once (guard against double injection).
- `content/extractor.js` owns extraction + `SI_REVEAL` highlight. `content/dock.js` owns the bottom dock.
- The dock is an `<iframe src="chrome.runtime.getURL('panel/panel.html?dock=1')">` inside a **closed**
  shadow root, `position:fixed; bottom:0; left:0; right:0`, z-index 2147483647. Resizable by dragging
  its top edge (persist height to `chrome.storage.local` via `saveSettings({ui:{dockHeight}})`),
  `Escape` to close, plus a small launcher button when closed.
- Never modify page text/structure beyond `data-si-b` attributes and one `<style>` element.

## Panel rules (panel-ui)

- `chrome-extension://` page: can `fetch` cross-origin thanks to `host_permissions`. Do LLM calls here
  (not in the service worker) so streaming stays simple.
- Tabs: **摘要 / 对话**. Header shows page title + provider chip + settings gear.
- Summary: three length tabs (简短/标准/详细) calling `buildSummaryMessages` + `runChat`; render with
  `renderMarkdown`; show cite chips; regenerate / copy / stop buttons; persist last summary per tab
  in `chrome.storage.session`.
- Chat: message list with user/assistant turns, streaming assistant bubble with blinking caret,
  stop button, "问本页" suggested questions, markdown rendering, citation chips, auto-scroll
  (respect user scroll-up). History kept in memory per panel instance; a "清空" control.
- Empty/loading/error states in Chinese. Never show raw stack traces.
- Must work at 320px width (side panel is resizable) and full width in the dock.

## Visual system — "Ink & Paper"

Editorial, printed-critical-edition feel. Warm paper, ink text, one vermilion accent.

```
--paper:#F6F2EA;  --paper-raised:#FFFDF7;  --ink:#1B1713;  --ink-soft:#6B6257;
--line:#E2DACC;   --accent:#BF3B26;        --accent-soft:#F2DCD6;  --ok:#3D6B4F;
dark: --paper:#15120F; --paper-raised:#1E1A16; --ink:#EDE6D8; --ink-soft:#A29889;
      --line:#332C25;  --accent:#E4714F;   --accent-soft:#3A211A;
```

- Display/headings: `Georgia, "Iowan Old Style", Cambria, "Songti SC", "SimSun", serif`.
- Body/UI: `"Segoe UI Variable Text", "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif`.
- Mono: `"Cascadia Code", Consolas, "SFMono-Regular", monospace`.
- Layout: generous 20px gutters, hairline rules (1px `--line`), uppercase 10px letter-spaced labels,
  no rounded-card-soup — use rules and spacing for grouping. Border radius max 10px.
- Citations render as vermilion superscript footnote numbers (the signature detail).
- Motion: 160–240ms ease-out; content fades/rises on first paint; caret blink on streaming;
  respect `prefers-reduced-motion`.
- Dark theme via `[data-theme="dark"]` on `<html>`, default follows `prefers-color-scheme`.
- Accessibility: focus-visible rings in accent, `aria-live="polite"` on streaming output, real
  buttons, contrast ≥ 4.5:1.

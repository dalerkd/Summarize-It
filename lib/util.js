/**
 * lib/util.js — small, dependency-free helpers shared by every extension page.
 * Keep this module free of chrome.* access so it stays unit-testable.
 */

/** Escape a string for safe interpolation into HTML text or attribute contexts. */
export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Trailing-edge debounce. */
export function debounce(fn, ms = 120) {
  let timer = null;
  const wrapped = (...args) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      fn(...args);
    }, ms);
  };
  wrapped.cancel = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };
  return wrapped;
}

export function clamp(n, min, max) {
  const v = Number(n);
  if (!Number.isFinite(v)) return min;
  return Math.min(max, Math.max(min, v));
}

/**
 * Rough reading time. CJK characters read ~500/min, latin words ~220/min.
 * Works on a char count so it stays cheap; the 60% CJK assumption is fine here.
 */
export function estimateReadingMinutes(chars) {
  const n = Math.max(0, Number(chars) || 0);
  if (n === 0) return 0;
  const minutes = n / 500 * 0.6 + n / 1100 * 0.4;
  return Math.max(1, Math.round(minutes));
}

/** "刚刚 / 3 分钟前 / 2 小时前 / 昨天 / 3 天前 / 2026-01-02" */
export function formatRelativeTime(ts) {
  const t = Number(ts);
  if (!Number.isFinite(t) || t <= 0) return '';
  const diff = Date.now() - t;
  if (diff < 0) return '刚刚';
  const min = Math.floor(diff / 60000);
  if (min < 1) return '刚刚';
  if (min < 60) return `${min} 分钟前`;
  const hours = Math.floor(min / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days === 1) return '昨天';
  if (days < 7) return `${days} 天前`;
  const d = new Date(t);
  const p = (v) => String(v).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** True for AbortController / DOMException aborts and our own stop sentinel. */
export function isAbortError(err) {
  if (!err) return false;
  return (
    err.name === 'AbortError' ||
    err.code === 'ABORT_ERR' ||
    err.code === 'SI_ABORTED' ||
    /aborted|abort/i.test(String(err.message || ''))
  );
}

/** Human-friendly count: 1234 → "1.2k". */
export function formatCount(n) {
  const v = Number(n) || 0;
  if (v < 1000) return String(v);
  if (v < 1_000_000) return `${(v / 1000).toFixed(v < 10_000 ? 1 : 0)}k`;
  return `${(v / 1_000_000).toFixed(1)}M`;
}

/** Truncate text on a character boundary, adding an ellipsis. */
export function truncateText(text, max) {
  const s = String(text ?? '');
  if (s.length <= max) return s;
  return `${s.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

/** Collapse whitespace, used for text dedupe and prompt hygiene. */
export function squash(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

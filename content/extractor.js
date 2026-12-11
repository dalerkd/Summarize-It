/**
 * content/extractor.js — "Summarize It" page content extractor.
 *
 * Classic content script (IIFE, no ES modules, zero dependencies). It is
 * injected by manifest.json together with content/dock.js and answers:
 *
 *   SI_EXTRACT / SI_GET_PAGE  ->  { ok:true, page:PageSnapshot }
 *   SI_REVEAL                 ->  { ok:true }  (scrolls to and highlights a block)
 *
 * It never answers messages it does not own (returns undefined) so that the
 * dock script in the same page context can own SI_TOGGLE_DOCK.
 *
 * Extraction strategy (see docs/CONTRACT.md for the PageSnapshot shape):
 *   1. Reset stale extraction state so repeat extractions are idempotent.
 *   2. Discover a shortlist of article-ish containers (article, main,
 *      [role=main], [itemprop=articleBody], common content class names).
 *   3. Score each candidate: prose length, punctuation and comma density add;
 *      link density, form/control density and media share subtract. Hard noise
 *      (script/nav/header/footer/aside/…, roles, aria-hidden, inline hidden)
 *      is skipped while measuring.
 *   4. Descend into a dominant candidate child (layout wrapper -> article
 *      body) so unrelated chrome inside the wrapper is not extracted.
 *   5. Prune class/id "noise word" containers only when they are link-heavy or
 *      carry a negligible share of the document text; a real paragraph inside
 *      e.g. class="article-nav-notes" is kept.
 *   6. Walk the surviving subtree in document order, collect block elements,
 *      drop tiny non-heading blocks and boilerplate repeated >= 3 times,
 *      assign b0..bN, build [[bN]] text and stop at the 120k character cap.
 *
 * Only two kinds of page mutations are performed: transient data-si-b
 * attributes (cleared at the beginning of every extraction) and one <style>
 * element used by the reveal highlight.
 */
(function () {
  'use strict';

  const GLOBAL_KEY = '__SI_extractor';
  if (globalThis[GLOBAL_KEY]) return; // double injection guard

  const STYLE_ID = 'si-extract-style';
  const HIGHLIGHT_CLASS = 'si-reveal-hl';
  const HIGHLIGHT_MS = 2500;

  const MAX_TEXT_CHARS = 120000;
  const MAX_BLOCKS = 4000;
  const MIN_MAIN_CHARS = 500;
  const MIN_BLOCK_CHARS = 12;
  const REPEAT_LIMIT = 3;
  const MAX_CANDIDATES = 30;
  const MAX_MEASURED_NODES = 160000;
  const MAX_COLLECT_NODES = 220000;

  // Invisible text is the classic vehicle for prompt injection: readers never see
  // it, but a model does. Blocks that a human could not see are dropped, counted,
  // and reported in the snapshot so the panel can warn the reader.
  const HIDDEN_CHECK_BUDGET = 1500;
  const VISIBLE_TEXT_NODE_BUDGET = 60000;

  let hiddenDroppedCount = 0;
  let hiddenInlineCount = 0;
  let hiddenChecksUsed = 0;
  let visibleTextNodesUsed = 0;

  const BLOCK_LIST = [
    'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
    'p', 'li', 'blockquote', 'pre', 'td', 'th', 'dd', 'dt', 'figcaption',
  ];
  const BLOCK_SELECTOR = BLOCK_LIST.join(',');
  const BLOCK_TAGS = new Set(BLOCK_LIST);
  const HEADING_TAGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
  const CONTAINER_BLOCK_TAGS = new Set(['li', 'blockquote', 'td', 'th', 'dd', 'dt']);
  const STRUCTURAL_TAGS = new Set([
    'ul', 'ol', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'dl', 'figure',
    'div', 'section', 'article', 'main', 'header', 'footer', 'aside', 'nav', 'details',
  ]);

  const NOISE_TAGS = new Set([
    'script', 'style', 'noscript', 'template', 'iframe', 'frame', 'frameset',
    'svg', 'canvas', 'form', 'input', 'button', 'select', 'textarea', 'label',
    'nav', 'header', 'footer', 'aside', 'menu', 'menuitem', 'dialog',
    'video', 'audio', 'object', 'embed', 'map', 'area', 'marquee', 'head',
  ]);

  const NOISE_ROLES = new Set([
    'navigation', 'banner', 'contentinfo', 'complementary', 'search',
    'dialog', 'alertdialog', 'menu', 'menubar', 'toolbar', 'tablist',
  ]);

  // Tokens that usually indicate page chrome. Matching is conditional: a
  // container is only pruned when it also looks like chrome (link-heavy or
  // negligible text share), never because of the class name alone.
  const NOISE_WORDS = new Set([
    'ad', 'ads', 'adbox', 'adslot', 'adunit', 'advert', 'adverts',
    'advertisement', 'advertisements', 'advertising', 'advertorial',
    'sidebar', 'sidebars', 'comment', 'comments', 'commentlist', 'disqus',
    'cookie', 'cookies', 'banner', 'banners', 'share', 'sharing', 'social',
    'promo', 'promotion', 'promotions', 'subscribe', 'subscription',
    'newsletter', 'related', 'recommend', 'recommended', 'recommendation',
    'recommendations', 'breadcrumb', 'breadcrumbs', 'nav', 'navbar',
    'navigation', 'navlinks', 'footer', 'menu', 'menubar', 'masthead',
    'toolbar', 'paywall', 'popup', 'modal', 'overlay', 'sponsor', 'sponsored',
    'trending', 'popular', 'outbrain', 'taboola', 'skyscraper', 'mpu',
  ]);

  const NOISE_WORD_PREFIXES = ['advert', 'sponsor', 'recommend', 'newsletter', 'cookie', 'breadcrumb'];

  const CANDIDATE_SELECTOR = [
    'article',
    'main',
    '[role="main"]',
    '[itemprop="articleBody"]',
    '.post-content', '.entry-content', '.article-body', '.article-content',
    '.markdown-body', '.post-body', '.story-body', '.main-content',
    '.page-content', '.content', '.post', '.article', '.prose',
    '#content', '#main', '#article',
  ].join(',');

  const CANDIDATE_MIN_TEXT = 150;

  const HIDDEN_STYLE_RE = /display\s*:\s*none|visibility\s*:\s*hidden/i;
  const PUNCT_RE = /[,;.!?，。；！？：、·]/g;
  const COMMA_RE = /[,，、]/g;
  const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g;
  const LATIN_WORD_RE = /[A-Za-z][A-Za-z'\u2019-]*/g;

  const STYLE_CSS = [
    '.' + HIGHLIGHT_CLASS + ' {',
    '  outline: 2px solid #BF3B26 !important;',
    '  outline-offset: 3px !important;',
    '  background-color: rgba(191, 59, 38, 0.14) !important;',
    '  background-image: none !important;',
    '  box-shadow: 0 0 0 6px rgba(191, 59, 38, 0.08) !important;',
    '  border-radius: 3px !important;',
    '  scroll-margin-block: 30vh !important;',
    '  transition: background-color 180ms ease, box-shadow 180ms ease !important;',
    '}',
    '@media (prefers-reduced-motion: reduce) {',
    '  .' + HIGHLIGHT_CLASS + ' { transition: none !important; }',
    '}',
  ].join('\n');

  // ---------------------------------------------------------------------------
  // tiny helpers (all defensive: a hostile page must never break extraction)
  // ---------------------------------------------------------------------------

  function tagOf(el) {
    try {
      return el && el.tagName ? String(el.tagName).toLowerCase() : '';
    } catch (err) {
      return '';
    }
  }

  function textOf(el) {
    try {
      return el && typeof el.textContent === 'string' ? el.textContent : '';
    } catch (err) {
      return '';
    }
  }

  function squash(value) {
    return String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  }

  function clampNumber(value, min, max) {
    const n = Number(value);
    if (!Number.isFinite(n)) return min;
    return Math.min(max, Math.max(min, n));
  }

  function queryAll(root, selector) {
    if (!root || !selector) return [];
    try {
      return Array.prototype.slice.call(root.querySelectorAll(selector));
    } catch (err) {
      return [];
    }
  }

  function queryFirst(root, selector) {
    if (!root || !selector) return null;
    try {
      return root.querySelector(selector);
    } catch (err) {
      return null;
    }
  }

  function countMatches(text, re) {
    if (!text) return 0;
    const found = String(text).match(re);
    return found ? found.length : 0;
  }

  function metaContent(selector) {
    const el = queryFirst(document, selector);
    if (!el) return '';
    try {
      return squash(el.getAttribute('content') || el.getAttribute('value') || '');
    } catch (err) {
      return '';
    }
  }

  function describeError(err) {
    try {
      if (err && err.message) return String(err.message).slice(0, 300);
      return String(err).slice(0, 300);
    } catch (inner) {
      return 'unknown extraction error';
    }
  }

  // ---------------------------------------------------------------------------
  // metadata (all fields of PageSnapshot except blocks/text)
  // ---------------------------------------------------------------------------

  function getPageTitle() {
    const og = metaContent('meta[property="og:title"]');
    if (og) return og.slice(0, 500);
    const twitter = metaContent('meta[name="twitter:title"]');
    if (twitter) return twitter.slice(0, 500);
    try {
      const docTitle = squash(document.title);
      if (docTitle) return docTitle.slice(0, 500);
    } catch (err) { /* ignore */ }
    const h1 = queryFirst(document, 'h1');
    return h1 ? squash(textOf(h1)).slice(0, 500) : '';
  }

  function getSiteName() {
    const og = metaContent('meta[property="og:site_name"]');
    if (og) return og.slice(0, 160);
    try {
      return String(location.hostname || '').replace(/^www\./i, '').slice(0, 160);
    } catch (err) {
      return '';
    }
  }

  function getDescription() {
    const description = metaContent('meta[name="description"]') || metaContent('meta[property="og:description"]');
    return description.slice(0, 600);
  }

  function getByline() {
    const meta = metaContent('meta[name="author"]') || metaContent('meta[property="article:author"]');
    if (meta) return meta.slice(0, 160);
    const el = queryFirst(
      document,
      '[rel="author"], .byline, .author-name, [itemprop="author"] .name, [itemprop="author"]'
    );
    return el ? squash(textOf(el)).slice(0, 160) : '';
  }

  function getPublishedTime() {
    const meta = metaContent('meta[property="article:published_time"]')
      || metaContent('meta[name="date"]')
      || metaContent('meta[name="publish-date"]')
      || metaContent('meta[itemprop="datePublished"]');
    if (meta) return meta.slice(0, 64);
    const el = queryFirst(document, 'time[datetime], [itemprop="datePublished"]');
    if (!el) return '';
    try {
      return String(el.getAttribute('datetime') || el.getAttribute('content') || squash(textOf(el)) || '').slice(0, 64);
    } catch (err) {
      return '';
    }
  }

  function detectLang(sample) {
    try {
      const explicit = squash(document.documentElement.getAttribute('lang') || '');
      if (explicit) return explicit.slice(0, 32);
    } catch (err) { /* ignore */ }
    const text = String(sample || '').slice(0, 4000);
    if (countMatches(text, CJK_RE) >= 30) return 'zh';
    if (countMatches(text, LATIN_WORD_RE) >= 20) return 'en';
    return '';
  }

  function estimateReadingMinutes(chars, plainText) {
    if (!chars) return 0;
    const cjk = countMatches(plainText, CJK_RE);
    const latinWords = countMatches(plainText, LATIN_WORD_RE);
    const minutes = cjk / 500 + latinWords / 220;
    if (!Number.isFinite(minutes) || minutes <= 0) return 1;
    return Math.max(1, Math.ceil(minutes));
  }

  // ---------------------------------------------------------------------------
  // noise detection
  // ---------------------------------------------------------------------------

  function isHardNoise(el) {
    const tag = tagOf(el);
    if (NOISE_TAGS.has(tag)) return true;
    let role = '';
    try {
      role = String(el.getAttribute('role') || '').toLowerCase().trim();
    } catch (err) { /* ignore */ }
    if (role && NOISE_ROLES.has(role)) return true;
    try {
      if (el.getAttribute('aria-hidden') === 'true') return true;
    } catch (err) { /* ignore */ }
    try {
      if (el.hasAttribute('hidden')) return true;
    } catch (err) { /* ignore */ }
    let styleAttr = '';
    try {
      styleAttr = el.getAttribute('style') || '';
    } catch (err) { /* ignore */ }
    if (styleAttr && HIDDEN_STYLE_RE.test(styleAttr)) return true;
    return false;
  }

  function hasNoiseWord(el) {
    let raw = '';
    try {
      raw = String(el.id || '') + ' ' + String(el.getAttribute('class') || '');
    } catch (err) {
      return false;
    }
    if (!raw.trim()) return false;
    const tokens = raw
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .toLowerCase()
      .split(/[^a-z0-9]+/);
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i];
      if (!token) continue;
      if (NOISE_WORDS.has(token)) return true;
      for (let p = 0; p < NOISE_WORD_PREFIXES.length; p += 1) {
        const prefix = NOISE_WORD_PREFIXES[p];
        if (token.length > prefix.length + 2 && token.indexOf(prefix) === 0) return true;
      }
    }
    return false;
  }

  /**
   * Class/id hits only become removal when the container actually behaves like
   * chrome. Real prose (>= 160 chars, low link density) always survives, so an
   * article paragraph inside class="article-nav-notes" is never mis-killed.
   */
  function shouldPruneContainer(el, docTextLength) {
    const textLength = textOf(el).length;
    if (textLength < 24) return true;
    let linkLength = 0;
    const links = queryAll(el, 'a');
    for (let i = 0; i < links.length; i += 1) linkLength += textOf(links[i]).length;
    const linkDensity = linkLength / Math.max(1, textLength);
    if (linkDensity >= 0.5) return true;
    if (textLength >= 160 && linkDensity < 0.35) return false;
    return textLength / Math.max(1, docTextLength) <= 0.03;
  }

  /** Shared, memoised noise predicate for one extraction run. */
  function createNoiseClassifier(docTextLength) {
    const memo = new WeakMap();
    function isNoise(el) {
      if (!el || el.nodeType !== 1) return false;
      if (memo.has(el)) return memo.get(el);
      let result = isHardNoise(el);
      if (!result && hasNoiseWord(el)) result = shouldPruneContainer(el, docTextLength);
      memo.set(el, result);
      return result;
    }
    return { isNoise: isNoise };
  }

  // ---------------------------------------------------------------------------
  // candidate scoring
  // ---------------------------------------------------------------------------

  function specificityBonus(el) {
    const tag = tagOf(el);
    let itemprop = '';
    let role = '';
    try {
      itemprop = String(el.getAttribute('itemprop') || '').toLowerCase();
      role = String(el.getAttribute('role') || '').toLowerCase();
    } catch (err) { /* ignore */ }
    if (tag === 'article' || itemprop === 'articlebody') return 250;
    if (tag === 'main' || role === 'main') return 150;
    return 80;
  }

  function isElementVisible(el) {
    try {
      if (typeof getComputedStyle !== 'function') return true;
      const style = getComputedStyle(el);
      if (!style) return true;
      if (style.display === 'none' || style.visibility === 'hidden') return false;
    } catch (err) { /* ignore */ }
    return true;
  }

  function contains(parent, child) {
    if (!parent || !child || parent === child) return false;
    try {
      return parent.contains(child);
    } catch (err) {
      return false;
    }
  }

  /**
   * Measure one candidate subtree. Text statistics come from text nodes so
   * hard noise subtrees are skipped; links/controls/media are counted over the
   * whole subtree (chrome links therefore lower the score, which is intended).
   */
  function measureCandidate(el, classifier, budget) {
    let textLength = 0;
    let punctuation = 0;
    let commas = 0;
    let blockCount = 0;
    const stack = [el];
    while (stack.length) {
      if (budget.nodes <= 0) break;
      const node = stack.pop();
      budget.nodes -= 1;
      if (node.nodeType === 3) {
        const value = node.nodeValue;
        if (value) {
          textLength += value.length;
          punctuation += countMatches(value, PUNCT_RE);
          commas += countMatches(value, COMMA_RE);
        }
        continue;
      }
      if (node.nodeType !== 1) continue;
      if (node !== el && classifier.isNoise(node)) continue;
      if (BLOCK_TAGS.has(tagOf(node))) blockCount += 1;
      const children = node.childNodes;
      if (!children) continue;
      for (let i = children.length - 1; i >= 0; i -= 1) stack.push(children[i]);
    }

    let linkLength = 0;
    const links = queryAll(el, 'a');
    for (let i = 0; i < links.length; i += 1) linkLength += textOf(links[i]).length;
    const formCount = queryAll(el, 'form, input, button, select, textarea').length;
    const mediaCount = queryAll(el, 'img, picture, video, canvas').length;

    const linkDensity = clampNumber(linkLength / Math.max(1, textLength), 0, 1);
    const formPenalty = clampNumber((formCount * 80) / Math.max(220, textLength), 0, 0.65);
    const mediaPenalty = clampNumber((mediaCount * 150) / Math.max(400, textLength), 0, 0.5);

    let score = textLength + punctuation * 2 + commas * 5 + Math.min(blockCount, 400) * 4;
    score *= 1 - linkDensity * 0.9;
    score *= 1 - formPenalty;
    score *= 1 - mediaPenalty;
    score += specificityBonus(el);

    return {
      el: el,
      score: score,
      textLength: textLength,
      linkDensity: linkDensity,
      blockCount: blockCount,
    };
  }

  function chooseMainContainer(classifier) {
    const nodes = queryAll(document, CANDIDATE_SELECTOR);
    const seen = new Set();
    const candidates = [];
    for (let i = 0; i < nodes.length; i += 1) {
      const el = nodes[i];
      if (!el || typeof el.tagName !== 'string') continue;
      if (seen.has(el)) continue;
      seen.add(el);
      if (el.isConnected === false) continue;
      const tag = tagOf(el);
      if (tag === 'html' || tag === 'body') continue;
      if (isHardNoise(el)) continue;
      // Cheap pre-filter first: a candidate without meaningful text is never
      // worth a full walk. textContent is native and much cheaper than our JS
      // traversal, so building the shortlist from it pays for itself.
      const rawLength = textOf(el).length;
      if (rawLength < CANDIDATE_MIN_TEXT) continue;
      candidates.push({ el: el, rawLength: rawLength });
    }
    if (!candidates.length) return null;

    // Keep the largest candidates (so a page with hundreds of .content cards
    // cannot push the real article out of the shortlist), then measure from
    // the smallest up so the traversal budget is spent on article bodies first
    // and on giant layout wrappers last.
    candidates.sort(function (a, b) { return b.rawLength - a.rawLength; });
    const shortlist = candidates.slice(0, MAX_CANDIDATES);
    shortlist.sort(function (a, b) { return a.rawLength - b.rawLength; });

    const budget = { nodes: MAX_MEASURED_NODES };
    const perCandidateCap = 60000;
    const measured = [];
    for (let i = 0; i < shortlist.length; i += 1) {
      if (budget.nodes <= 0) break;
      const cap = Math.min(perCandidateCap, budget.nodes);
      const localBudget = { nodes: cap };
      const result = measureCandidate(shortlist[i].el, classifier, localBudget);
      budget.nodes -= Math.max(0, cap - localBudget.nodes);
      measured.push(result);
    }
    if (!measured.length) return null;

    measured.sort(function (a, b) { return b.score - a.score; });

    let best = null;
    for (let i = 0; i < measured.length && i < 8; i += 1) {
      if (isElementVisible(measured[i].el)) {
        best = measured[i];
        break;
      }
    }
    if (!best) best = measured[0];

    // Layout wrapper usually out-scores the article body because it contains
    // more text; descend while one candidate child dominates the wrapper.
    for (let guard = 0; guard < 4; guard += 1) {
      let dominant = null;
      for (let i = 0; i < measured.length; i += 1) {
        const candidate = measured[i];
        if (candidate === best) continue;
        if (candidate.textLength < 200) continue;
        if (!contains(best.el, candidate.el)) continue;
        if (candidate.textLength < best.textLength * 0.6) continue;
        if (!dominant || candidate.textLength > dominant.textLength) dominant = candidate;
      }
      if (!dominant) break;
      if (!isElementVisible(dominant.el)) break;
      best = dominant;
    }

    return best;
  }

  // ---------------------------------------------------------------------------
  // block extraction
  // ---------------------------------------------------------------------------

  function hasBlockDescendant(el) {
    return !!queryFirst(el, BLOCK_SELECTOR);
  }

  /**
   * Text of a block container (li/blockquote/td/…) that itself contains block
   * elements: only its own inline text is used, nested blocks are collected on
   * their own so the same prose never appears twice.
   */
  function ownInlineText(el) {
    const parts = [];
    function visit(node) {
      if (!node) return;
      if (node.nodeType === 3) {
        if (node.nodeValue) parts.push(node.nodeValue);
        return;
      }
      if (node.nodeType !== 1) return;
      if (node !== el && isHiddenElement(node)) {
        hiddenInlineCount += 1;
        return;
      }
      if (node === el) {
        const children = el.childNodes;
        for (let i = 0; i < children.length; i += 1) visit(children[i]);
        return;
      }
      const tag = tagOf(node);
      if (BLOCK_TAGS.has(tag)) return;
      if (STRUCTURAL_TAGS.has(tag)) {
        if (!queryFirst(node, BLOCK_SELECTOR)) parts.push(' ' + textOf(node) + ' ');
        return;
      }
      const children = node.childNodes;
      for (let i = 0; i < children.length; i += 1) visit(children[i]);
    }
    visit(el);
    return squash(parts.join(''));
  }

  function preText(value) {
    return String(value == null ? '' : value)
      .replace(/\r\n?/g, '\n')
      .replace(/[ \t]+$/gm, '')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function extractBlockText(el, tag) {
    if (tag === 'pre') return preText(visibleTextOf(el));
    if (HEADING_TAGS.has(tag)) return squash(visibleTextOf(el));
    if (CONTAINER_BLOCK_TAGS.has(tag) && hasBlockDescendant(el)) return ownInlineText(el);
    return squash(visibleTextOf(el));
  }

  /**
   * True when a human cannot see this element: hidden by CSS, fully transparent,
   * zero font size, collapsed, or parked outside the viewport (`text-indent:-9999px`).
   * `cheap: true` only asks the browser (checkVisibility) and skips the style reads
   * that cost a layout flush, which is what inline text filtering can afford.
   */
  function isHiddenElement(el, options) {
    if (!el) return false;
    const cheap = !!(options && options.cheap);
    try {
      if (typeof el.checkVisibility === 'function') {
        const visible = el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
        if (!visible) return true;
      }
    } catch (err) { /* fall through to manual checks */ }
    if (cheap) return false;
    if (hiddenChecksUsed >= HIDDEN_CHECK_BUDGET) return false;
    hiddenChecksUsed += 1;
    try {
      const style = getComputedStyle(el);
      if (!style) return false;
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return true;
      if (Number(style.opacity) === 0) return true;
      if (parseFloat(style.fontSize) < 2) return true;
      const color = String(style.color || '');
      if (color === 'transparent') return true;
      const rgba = /^rgba?\(([^)]+)\)$/.exec(color);
      if (rgba) {
        const parts = rgba[1].split(',');
        if (parts.length === 4 && parseFloat(parts[3]) <= 0.05) return true;
      }
      // White-on-white (or any text painted the same colour as its own background).
      const background = String(style.backgroundColor || '');
      if (
        background &&
        background !== 'transparent' &&
        background !== 'rgba(0, 0, 0, 0)' &&
        color &&
        color === background
      ) {
        return true;
      }
      const rect = el.getBoundingClientRect();
      if (rect) {
        if (rect.width <= 1 && rect.height <= 1) return true;
        if (rect.right < -2000 || rect.left > (window.innerWidth + 5000)) return true;
      }
    } catch (err) {
      return false;
    }
    return false;
  }

  /** textContent minus runs that are visually hidden. */
  function visibleTextOf(el) {
    if (!el) return '';
    if (visibleTextNodesUsed > VISIBLE_TEXT_NODE_BUDGET) return textOf(el);
    const parts = [];
    function visit(node) {
      visibleTextNodesUsed += 1;
      if (node.nodeType === 3) {
        if (node.nodeValue) parts.push(node.nodeValue);
        return;
      }
      if (node.nodeType !== 1) return;
      const tag = tagOf(node);
      if (tag === 'script' || tag === 'style' || tag === 'noscript' || tag === 'template' || tag === 'svg') return;
      if (isHiddenElement(node)) {
        hiddenInlineCount += 1;
        return;
      }
      const children = node.childNodes;
      for (let i = 0; i < children.length; i += 1) visit(children[i]);
    }
    try {
      visit(el);
    } catch (err) {
      return textOf(el);
    }
    return parts.join('');
  }

  function listDepth(el, root) {
    let depth = 0;
    let parent = el.parentElement;
    while (parent && parent !== root && depth < 4) {
      if (tagOf(parent) === 'li') depth += 1;
      parent = parent.parentElement;
    }
    return depth;
  }

  function collectRawBlocks(root, classifier) {
    const raw = [];
    const stack = [root];
    let visited = 0;
    let capped = false;
    while (stack.length) {
      if (visited >= MAX_COLLECT_NODES) {
        capped = true;
        break;
      }
      const node = stack.pop();
      visited += 1;
      if (!node || node.nodeType !== 1) continue;
      if (node !== root && classifier.isNoise(node)) continue;
      const tag = tagOf(node);
      let descend = true;
      if (node !== root && BLOCK_TAGS.has(tag)) {
        if (isHiddenElement(node)) {
          // A human never saw this block, so a model should not either.
          hiddenDroppedCount += 1;
          descend = false;
        } else {
          const text = extractBlockText(node, tag);
          if (text) raw.push({ el: node, tag: tag, text: text, key: squash(text) });
          descend = CONTAINER_BLOCK_TAGS.has(tag);
        }
      }
      if (descend) {
        const children = node.children;
        if (!children) continue;
        for (let i = children.length - 1; i >= 0; i -= 1) stack.push(children[i]);
      }
    }
    return { raw: raw, capped: capped };
  }

  function finalizeBlocks(raw) {
    const counts = new Map();
    for (let i = 0; i < raw.length; i += 1) {
      const key = raw[i].key;
      counts.set(key, (counts.get(key) || 0) + 1);
    }

    const blocks = [];
    let totalChars = 0;
    let truncated = false;

    for (let i = 0; i < raw.length; i += 1) {
      const item = raw[i];
      if (blocks.length >= MAX_BLOCKS) {
        truncated = true;
        break;
      }
      const isHeading = HEADING_TAGS.has(item.tag);
      if (!isHeading) {
        if (item.text.length < MIN_BLOCK_CHARS) continue;
        if ((counts.get(item.key) || 0) >= REPEAT_LIMIT) continue; // template boilerplate
      } else if (!item.text) {
        continue;
      }
      if (totalChars + item.text.length > MAX_TEXT_CHARS) {
        truncated = true;
        break;
      }
      totalChars += item.text.length;
      blocks.push(item);
    }

    return { blocks: blocks, truncated: truncated, totalChars: totalChars };
  }

  function buildPageSnapshot(root, fallback, classifier) {
    hiddenDroppedCount = 0;
    hiddenInlineCount = 0;
    hiddenChecksUsed = 0;
    visibleTextNodesUsed = 0;

    const collected = collectRawBlocks(root, classifier);
    const finalized = finalizeBlocks(collected.raw);

    const blocks = [];
    const outline = [];
    const textParts = [];
    const plainParts = [];

    for (let i = 0; i < finalized.blocks.length; i += 1) {
      const item = finalized.blocks[i];
      const id = 'b' + i;
      blocks.push({
        id: id,
        tag: item.tag,
        text: item.text,
        depth: item.tag === 'li' ? listDepth(item.el, root) : 0,
      });
      if (HEADING_TAGS.has(item.tag)) {
        outline.push({ blockId: id, level: Number(item.tag.charAt(1)), text: item.text });
      }
      textParts.push('[[' + id + ']] ' + item.text);
      plainParts.push(item.text);
      try {
        item.el.setAttribute('data-si-b', id);
      } catch (err) { /* ignore */ }
    }

    const plainText = plainParts.join(' ');
    const charCount = finalized.totalChars;

    return {
      version: 1,
      url: (function () { try { return location.href; } catch (err) { return ''; } })(),
      title: getPageTitle(),
      siteName: getSiteName(),
      description: getDescription(),
      lang: detectLang(plainText),
      byline: getByline(),
      publishedTime: getPublishedTime(),
      charCount: charCount,
      readingMinutes: estimateReadingMinutes(charCount, plainText),
      blocks: blocks,
      outline: outline,
      text: textParts.join('\n\n'),
      truncated: finalized.truncated || collected.capped,
      fallback: fallback,
      hiddenDropped: hiddenDroppedCount,
      hiddenInlineDropped: hiddenInlineCount,
    };
  }

  // ---------------------------------------------------------------------------
  // idempotency + reveal
  // ---------------------------------------------------------------------------

  let revealTimer = null;
  let revealedEl = null;

  function removeHighlight(el) {
    if (!el) return;
    try {
      el.classList.remove(HIGHLIGHT_CLASS);
    } catch (err) { /* ignore */ }
  }

  function clearRevealState() {
    if (revealTimer) {
      try { clearTimeout(revealTimer); } catch (err) { /* ignore */ }
      revealTimer = null;
    }
    removeHighlight(revealedEl);
    revealedEl = null;
    const hot = queryAll(document, '.' + HIGHLIGHT_CLASS);
    for (let i = 0; i < hot.length; i += 1) removeHighlight(hot[i]);
  }

  function cleanupStaleState() {
    clearRevealState();
    const staleStyle = (function () {
      try { return document.getElementById(STYLE_ID); } catch (err) { return null; }
    })();
    if (staleStyle && staleStyle.parentNode) {
      try { staleStyle.parentNode.removeChild(staleStyle); } catch (err) { /* ignore */ }
    }
    const staleBlocks = queryAll(document, '[data-si-b]');
    for (let i = 0; i < staleBlocks.length; i += 1) {
      try { staleBlocks[i].removeAttribute('data-si-b'); } catch (err) { /* ignore */ }
    }
  }

  function ensureStyle() {
    let style = (function () {
      try { return document.getElementById(STYLE_ID); } catch (err) { return null; }
    })();
    if (style) return style;
    try {
      style = document.createElement('style');
      style.id = STYLE_ID;
      style.textContent = STYLE_CSS;
      const host = document.head || document.documentElement;
      if (host) host.appendChild(style);
    } catch (err) { /* ignore */ }
    return style;
  }

  function revealBlock(blockId) {
    if (!blockId || typeof blockId !== 'string' || !/^b\d{1,5}$/.test(blockId)) {
      return { ok: false, error: 'invalid blockId' };
    }
    const selector = '[data-si-b="' + blockId + '"]';
    const el = queryFirst(document, selector);
    if (!el) return { ok: false, error: 'block not found: ' + blockId };

    clearRevealState();
    try {
      el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    } catch (err) {
      try { el.scrollIntoView(); } catch (inner) { /* ignore */ }
    }
    try { el.classList.add(HIGHLIGHT_CLASS); } catch (err) { /* ignore */ }
    revealedEl = el;
    ensureStyle();
    revealTimer = setTimeout(function () {
      revealTimer = null;
      removeHighlight(el);
      if (revealedEl === el) revealedEl = null;
    }, HIGHLIGHT_MS);
    return { ok: true };
  }

  // ---------------------------------------------------------------------------
  // public entry points
  // ---------------------------------------------------------------------------

  function emptySnapshot() {
    return {
      version: 1,
      url: (function () { try { return location.href; } catch (err) { return ''; } })(),
      title: getPageTitle(),
      siteName: getSiteName(),
      description: getDescription(),
      lang: detectLang(''),
      byline: getByline(),
      publishedTime: getPublishedTime(),
      charCount: 0,
      readingMinutes: 0,
      blocks: [],
      outline: [],
      text: '',
      truncated: false,
      fallback: true,
      hiddenDropped: 0,
      hiddenInlineDropped: 0,
    };
  }

  function extractPage() {
    cleanupStaleState();
    ensureStyle();

    const body = (function () {
      try { return document.body || document.documentElement; } catch (err) { return null; }
    })();
    if (!body) return emptySnapshot();

    const docTextLength = textOf(body).length;
    const classifier = createNoiseClassifier(docTextLength);

    let root = null;
    let fallback = false;
    const best = chooseMainContainer(classifier);
    if (best && best.textLength >= MIN_MAIN_CHARS) {
      root = best.el;
    } else {
      root = body;
      fallback = true;
    }
    if (!root) return emptySnapshot();

    let snapshot = buildPageSnapshot(root, fallback, classifier);
    if (!fallback && snapshot.blocks.length === 0) {
      // The chosen container held text but none of it lived in recognizable
      // block elements (heavy div/span layouts). Retry on the whole body so a
      // few real paragraphs elsewhere on the page are not lost.
      snapshot = buildPageSnapshot(body, true, classifier);
    }
    return snapshot;
  }

  function respond(sendResponse, payload) {
    try {
      if (typeof sendResponse === 'function') sendResponse(payload);
    } catch (err) { /* message channel already closed — nothing to do */ }
  }

  function handleMessage(message, sender, sendResponse) {
    try {
      const type = message && message.type;
      if (type === 'SI_EXTRACT' || type === 'SI_GET_PAGE') {
        const page = extractPage();
        respond(sendResponse, { ok: true, page: page });
        return;
      }
      if (type === 'SI_REVEAL') {
        respond(sendResponse, revealBlock(message && message.blockId));
        return;
      }
      // Unknown type: keep silent so content/dock.js or another listener can
      // answer it. Returning undefined does not claim the message channel.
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

  const listening = installMessageListener();
  globalThis[GLOBAL_KEY] = Object.freeze({ version: 1, listening: listening });
})();

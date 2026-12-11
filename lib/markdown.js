/**
 * lib/markdown.js — tiny, safe Markdown renderer for model output.
 *
 * Why hand-rolled: the extension ships with zero dependencies and no build step.
 * Security: the source is HTML-escaped *before* any markup is produced, raw HTML
 * in the model answer is never interpreted, and links are restricted to
 * http(s)/mailto. Citations `[[b12]]` become vermilion footnote superscripts that
 * the panel wires to the real page.
 */

import { escapeHtml } from './util.js';

const CITE_RE = /\[\[\s*(b\d+)\s*\]\]/g;
const FENCE_OPEN_RE = /^ {0,3}```([\w+#.-]*)\s*$/;
const FENCE_CLOSE_RE = /^ {0,3}```\s*$/;
const HEADING_RE = /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const HR_RE = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/;
const QUOTE_RE = /^ {0,3}>/;
const LIST_RE = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;

function safeHref(raw) {
  const url = String(raw || '').trim();
  // Already HTML-escaped by the time we get here; schemes contain no entities.
  if (!/^(https?:\/\/|mailto:)/i.test(url)) return '';
  return url;
}

/**
 * @param {string} markdown
 * @returns {{html: string, cites: Array<{blockId: string, n: number}>}}
 */
export function renderMarkdown(markdown) {
  const cites = [];
  const citeIndex = new Map();

  function renderInline(text) {
    if (!text) return '';
    let out = escapeHtml(text);

    // 1. Protect inline code first so markdown inside it stays literal.
    const codes = [];
    out = out.replace(/`([^`\n]+)`/g, (_match, code) => {
      codes.push(code);
      return `\u0000C${codes.length - 1}\u0000`;
    });

    // 2. Citations → footnote superscripts, numbered by first appearance.
    out = out.replace(CITE_RE, (_match, blockId) => {
      let n = citeIndex.get(blockId);
      if (!n) {
        n = cites.length + 1;
        citeIndex.set(blockId, n);
        cites.push({ blockId, n });
      }
      return `<sup class="si-cite" data-block-id="${blockId}" role="button" tabindex="0" title="跳到原文段落">${n}</sup>`;
    });

    // 3. Links — only http(s)/mailto survive.
    out = out.replace(/\[([^\]]{1,200})\]\(([^)\s]{1,800})\)/g, (_match, label, url) => {
      const href = safeHref(url);
      if (!href) return label;
      return `<a href="${href}" target="_blank" rel="noopener noreferrer nofollow">${label}</a>`;
    });

    // 4. Emphasis.
    out = out.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    out = out.replace(/(^|[^*\w])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');
    out = out.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');

    // 5. Restore code spans.
    out = out.replace(/\u0000C(\d+)\u0000/g, (_match, idx) => `<code>${codes[Number(idx)]}</code>`);
    return out;
  }

  function isTableStart(lines, index) {
    if (index + 1 >= lines.length) return false;
    if (!lines[index].includes('|')) return false;
    const separator = lines[index + 1];
    return /^\s*\|?[\s:|-]*-[\s:|-]*\|?\s*$/.test(separator) && separator.includes('-') && separator.includes('|');
  }

  function splitRow(line) {
    return line
      .trim()
      .replace(/^\|/, '')
      .replace(/\|$/, '')
      .split('|')
      .map((cell) => cell.trim());
  }

  function isBlockStart(lines, index) {
    const line = lines[index];
    return (
      FENCE_OPEN_RE.test(line) ||
      HEADING_RE.test(line) ||
      HR_RE.test(line) ||
      QUOTE_RE.test(line) ||
      LIST_RE.test(line) ||
      isTableStart(lines, index)
    );
  }

  function buildList(items) {
    const roots = [];
    const stack = [];
    for (const raw of items) {
      const node = { indent: raw.indent, ordered: raw.ordered, text: raw.text, children: [] };
      while (stack.length && stack[stack.length - 1].indent >= node.indent) stack.pop();
      if (stack.length) stack[stack.length - 1].node.children.push(node);
      else roots.push(node);
      stack.push({ indent: node.indent, node });
    }

    const renderNodes = (nodes) => {
      let html = '';
      let i = 0;
      while (i < nodes.length) {
        const ordered = nodes[i].ordered;
        const group = [];
        while (i < nodes.length && nodes[i].ordered === ordered) {
          group.push(nodes[i]);
          i += 1;
        }
        const tag = ordered ? 'ol' : 'ul';
        html += `<${tag}>`;
        for (const node of group) {
          const nested = node.children.length ? renderNodes(node.children) : '';
          html += `<li>${renderInline(node.text)}${nested}</li>`;
        }
        html += `</${tag}>`;
      }
      return html;
    };

    return renderNodes(roots);
  }

  function renderBlocks(lines) {
    let html = '';
    let i = 0;

    while (i < lines.length) {
      const line = lines[i];

      if (!line.trim()) {
        i += 1;
        continue;
      }

      // Fenced code
      const fence = line.match(FENCE_OPEN_RE);
      if (fence) {
        const lang = fence[1] || '';
        i += 1;
        const buffer = [];
        while (i < lines.length && !FENCE_CLOSE_RE.test(lines[i])) {
          buffer.push(lines[i]);
          i += 1;
        }
        i += 1; // closing fence
        const cls = lang ? ` class="lang-${escapeHtml(lang)}"` : '';
        html += `<pre class="md-pre"><code${cls}>${escapeHtml(buffer.join('\n'))}</code></pre>\n`;
        continue;
      }

      // Heading
      const heading = line.match(HEADING_RE);
      if (heading) {
        const level = heading[1].length;
        html += `<h${level} class="md-h">${renderInline(heading[2])}</h${level}>\n`;
        i += 1;
        continue;
      }

      // Horizontal rule
      if (HR_RE.test(line)) {
        html += '<hr class="md-hr">\n';
        i += 1;
        continue;
      }

      // Blockquote (recursive)
      if (QUOTE_RE.test(line)) {
        const buffer = [];
        while (i < lines.length && QUOTE_RE.test(lines[i])) {
          buffer.push(lines[i].replace(/^ {0,3}> ?/, ''));
          i += 1;
        }
        html += `<blockquote class="md-quote">${renderBlocks(buffer)}</blockquote>\n`;
        continue;
      }

      // Table
      if (isTableStart(lines, i)) {
        const header = splitRow(lines[i]);
        i += 2; // header + separator
        const rows = [];
        while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
          rows.push(splitRow(lines[i]));
          i += 1;
        }
        html += '<div class="md-table-wrap"><table class="md-table"><thead><tr>';
        html += header.map((cell) => `<th>${renderInline(cell)}</th>`).join('');
        html += '</tr></thead><tbody>';
        for (const row of rows) {
          html += '<tr>';
          for (let c = 0; c < header.length; c += 1) {
            html += `<td>${renderInline(row[c] ?? '')}</td>`;
          }
          html += '</tr>';
        }
        html += '</tbody></table></div>\n';
        continue;
      }

      // List (supports one level of nesting per indent step)
      if (LIST_RE.test(line)) {
        const items = [];
        while (i < lines.length) {
          const current = lines[i];
          const match = current.match(LIST_RE);
          if (match) {
            const indent = match[1].replace(/\t/g, '  ').length;
            items.push({
              indent,
              ordered: /\d/.test(match[2]),
              text: match[3],
            });
            i += 1;
            continue;
          }
          // Blank line inside a list: continue only if the list resumes.
          if (!current.trim()) {
            if (i + 1 < lines.length && LIST_RE.test(lines[i + 1])) {
              i += 1;
              continue;
            }
            break;
          }
          // Continuation of the previous item.
          if (items.length && /^\s{2,}\S/.test(current) && !isBlockStart(lines, i)) {
            items[items.length - 1].text += ` ${current.trim()}`;
            i += 1;
            continue;
          }
          break;
        }
        html += `${buildList(items)}\n`;
        continue;
      }

      // Paragraph
      const paragraph = [];
      while (i < lines.length && lines[i].trim() && !isBlockStart(lines, i)) {
        paragraph.push(lines[i].trim());
        i += 1;
      }
      if (paragraph.length) {
        html += `<p>${renderInline(paragraph.join(' '))}</p>\n`;
      } else {
        // Defensive: never loop forever on an unrecognized line.
        html += `<p>${renderInline(line.trim())}</p>\n`;
        i += 1;
      }
    }

    return html;
  }

  const source = String(markdown ?? '')
    .replace(/\r\n?/g, '\n')
    .trim();

  if (!source) return { html: '', cites: [] };

  const html = renderBlocks(source.split('\n')).trim();
  return { html, cites };
}

/** Plain text of a markdown answer, used for copy-to-clipboard fallbacks. */
export function markdownToText(markdown) {
  return String(markdown ?? '')
    .replace(CITE_RE, '')
    .replace(/```[\s\S]*?```/g, (block) => block.replace(/```[\w+#.-]*\n?/g, ''))
    .replace(/[*_~`>#]/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

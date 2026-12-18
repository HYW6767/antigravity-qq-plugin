function escHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Render inline Markdown safely to HTML.
 * Protects inline code spans first so `*`, `**`, `~~`, etc. inside backticks
 * never break outer bold/italic parsing (e.g. `**移除 `gemini-4-argon-*` 映射**`).
 */
export function renderInlineMarkdown(text) {
  const codeSpans = [];
  const withPlaceholders = String(text ?? '').replace(/`([^`\r\n]+)`/g, (_m, code) => {
    const idx = codeSpans.length;
    codeSpans.push(`<code>${escHtml(code)}</code>`);
    return `\u0000CODE${idx}\u0000`;
  });

  let html = escHtml(withPlaceholders);

  // Safe links (http/https only)
  html = html.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label, url) => {
    return `<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`;
  });

  // Bold (**text**)
  html = html.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');

  // Strikethrough (~~text~~)
  html = html.replace(/~~(.+?)~~/g, '<del>$1</del>');

  // Italic (*text*)
  html = html.replace(/(?<!\*)\*([^*\r\n]+)\*(?!\*)/g, '<em>$1</em>');

  // Restore protected inline code spans
  html = html.replace(/\u0000CODE(\d+)\u0000/g, (_m, idx) => codeSpans[Number(idx)] ?? '');

  return html;
}

/**
 * Render Changelog / GitHub Release Markdown to safe HTML.
 * Supports headings (##/###/####), nested unordered & ordered lists,
 * blockquotes, horizontal rules, inline code, bold, italic, strikethrough, and safe links.
 */
export function renderChangelogHtml(markdown) {
  if (!markdown || !String(markdown).trim()) {
    return '<p class="hint">暂无更新日志。</p>';
  }

  const lines = String(markdown).split(/\r?\n/);
  const out = [];
  // Stack of { tag: 'ul' | 'ol', indent: number }
  const listStack = [];

  const closeListsTo = (targetIndent) => {
    while (listStack.length > 0 && listStack[listStack.length - 1].indent > targetIndent) {
      const popped = listStack.pop();
      out.push(`</${popped.tag}>`);
    }
  };

  const closeAllLists = () => {
    while (listStack.length > 0) {
      const popped = listStack.pop();
      out.push(`</${popped.tag}>`);
    }
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      closeAllLists();
      continue;
    }

    if (/^(?:---+|\*\*\*+|___+)$/.test(trimmed)) {
      closeAllLists();
      out.push('<hr class="changelog-hr" />');
      continue;
    }

    const headingMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      closeAllLists();
      const level = headingMatch[1].length;
      if (level === 1) continue; // Skip top document title (# 更新日志)
      out.push(`<h${level}>${renderInlineMarkdown(headingMatch[2])}</h${level}>`);
      continue;
    }

    const quoteMatch = trimmed.match(/^>\s?(.*)$/);
    if (quoteMatch) {
      closeAllLists();
      out.push(`<blockquote>${renderInlineMarkdown(quoteMatch[1])}</blockquote>`);
      continue;
    }

    const indent = rawLine.match(/^(\s*)/)[1].replace(/\t/g, '  ').length;
    const ulMatch = trimmed.match(/^[-*+]\s+(.+)$/);
    const olMatch = !ulMatch ? trimmed.match(/^\d+\.\s+(.+)$/) : null;

    if (ulMatch || olMatch) {
      const tag = ulMatch ? 'ul' : 'ol';
      const content = ulMatch ? ulMatch[1] : olMatch[1];

      closeListsTo(indent);
      const top = listStack[listStack.length - 1];
      if (!top || indent > top.indent) {
        out.push(`<${tag}>`);
        listStack.push({ tag, indent });
      } else if (top.tag !== tag) {
        out.push(`</${top.tag}>`);
        listStack.pop();
        out.push(`<${tag}>`);
        listStack.push({ tag, indent });
      }
      out.push(`<li>${renderInlineMarkdown(content)}</li>`);
      continue;
    }

    closeAllLists();
    out.push(`<p class="hint">${renderInlineMarkdown(trimmed)}</p>`);
  }

  closeAllLists();
  return out.join('');
}

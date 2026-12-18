import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderChangelogHtml, renderInlineMarkdown } from '../ui/markdown.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

test('renderInlineMarkdown renders bold wrapping inline code containing asterisks without raw **', () => {
  const input =
    '**移除已下线的 `氩`（`Ar` / `gemini-4-argon-*`）代号映射**：避免输入 `/model 氩` 后被回退。';
  const html = renderInlineMarkdown(input);
  assert.equal(
    html,
    '<strong>移除已下线的 <code>氩</code>（<code>Ar</code> / <code>gemini-4-argon-*</code>）代号映射</strong>：避免输入 <code>/model 氩</code> 后被回退。'
  );
  assert.doesNotMatch(html, /\*\*/);
});

test('renderInlineMarkdown supports italic, strikethrough, safe links, and blocks XSS', () => {
  const html = renderInlineMarkdown(
    '支持 *斜体*、~~删除线~~、[文档](https://example.com) 与 [恶意](javascript:alert(1)) <script>x</script>'
  );
  assert.match(html, /<em>斜体<\/em>/);
  assert.match(html, /<del>删除线<\/del>/);
  assert.match(html, /<a href="https:\/\/example\.com" target="_blank" rel="noopener noreferrer">文档<\/a>/);
  assert.doesNotMatch(html, /href="javascript:/i);
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /&lt;script&gt;x&lt;\/script&gt;/);
});

test('renderChangelogHtml supports nested lists, ordered lists, hr, blockquotes, and h4', () => {
  const md = [
    '# Title',
    '## v1.1.6',
    '### 新增',
    '- **外层项**：',
    '  - 子项 1 `gemini-helium-*`',
    '  - 子项 2',
    '#### 小节',
    '1. 第一步',
    '2. 第二步',
    '> 提示内容',
    '---',
  ].join('\n');
  const html = renderChangelogHtml(md);
  assert.doesNotMatch(html, /<h1>/);
  assert.match(html, /<h2>v1\.1\.6<\/h2>/);
  assert.match(html, /<h3>新增<\/h3>/);
  assert.match(html, /<ul><li><strong>外层项<\/strong>：<\/li><ul><li>子项 1 <code>gemini-helium-\*<\/code><\/li><li>子项 2<\/li><\/ul><\/ul>/);
  assert.match(html, /<h4>小节<\/h4>/);
  assert.match(html, /<ol><li>第一步<\/li><li>第二步<\/li><\/ol>/);
  assert.match(html, /<blockquote>提示内容<\/blockquote>/);
  assert.match(html, /<hr class="changelog-hr" \/>/);
});

test('renderChangelogHtml cleanly renders repository CHANGELOG.md with no stray ** or backticks', () => {
  const changelog = fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8');
  const html = renderChangelogHtml(changelog);
  assert.doesNotMatch(html, /\*\*/, 'CHANGELOG HTML should have no unrendered ** markers');
  assert.doesNotMatch(html, /`/, 'CHANGELOG HTML should have no unrendered backticks');
  assert.match(html, /<strong>移除已下线的 <code>氩<\/code>（<code>Ar<\/code> \/ <code>gemini-4-argon-\*<\/code>）代号映射<\/strong>/);
});

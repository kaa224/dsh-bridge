import test from 'node:test'
import assert from 'node:assert/strict'
import { renderMarkdown } from '../public/markdown.mjs'

const XSS = [
  '<script>alert(1)</script>',
  '<img src=x onerror=alert(1)>',
  '<svg onload=alert(1)>',
  '[click](javascript:alert(1))',
  '[click](JaVaScRiPt:alert(1))',
  '[click](data:text/html,<script>alert(1)</script>)',
  '**<script>alert(1)</script>**',
  '`<script>alert(1)</script>`',
  '| a | b |\n|---|---|\n| <script>alert(1)</script> | ok |',
  '<iframe src="https://evil.example"></iframe>',
  '<a href="javascript:alert(1)">x</a>',
]

test('Markdown never emits raw HTML / dangerous links', () => {
  for (const payload of XSS) {
    const html = renderMarkdown(payload)
    assert.doesNotMatch(html, /<script\b/i, `script for ${payload}`)
    assert.doesNotMatch(html, /<[^>]+\son[a-z]+\s*=/i, `event handler attribute for ${payload}`)
    assert.doesNotMatch(html, /href\s*=\s*["']?javascript:/i, `javascript href for ${payload}`)
    assert.doesNotMatch(html, /<iframe\b/i, `iframe for ${payload}`)
  }
})

test('Markdown escapes text and keeps safe formatting', () => {
  const html = renderMarkdown('# Заголовок\n\n**жирный** и `код`\n\n- один\n- два\n\n> цитата')
  assert.match(html, /<h1>Заголовок<\/h1>/)
  assert.match(html, /<strong>жирный<\/strong>/)
  assert.match(html, /<code>код<\/code>/)
  assert.match(html, /<ul><li>один<\/li><li>два<\/li><\/ul>/)
  assert.match(html, /<blockquote>цитата<\/blockquote>/)
})

test('Markdown allows only http/https/mailto links', () => {
  const safe = renderMarkdown('[ok](https://example.com/a?x=1&y=2)')
  assert.match(safe, /href="https:\/\/example\.com\/a\?x=1&amp;y=2"/)
  assert.match(safe, /rel="noopener noreferrer"/)
  const mail = renderMarkdown('[mail](mailto:user@example.com)')
  assert.match(mail, /href="mailto:user@example\.com"/)
  const bad = renderMarkdown('[bad](ftp://example.com/x)')
  assert.doesNotMatch(bad, /<a\b/)
})

test('Markdown renders tables and fenced code without executing HTML', () => {
  const html = renderMarkdown('| A | B |\n|---|---|\n| 1 | <b>2</b> |\n\n```js\n<script>x</script>\n```')
  assert.match(html, /<table>/)
  assert.match(html, /&lt;b&gt;2&lt;\/b&gt;/)
  assert.match(html, /<pre><code>&lt;script&gt;x&lt;\/script&gt;<\/code><\/pre>/)
})

test('Markdown handles empty and huge input', () => {
  assert.equal(renderMarkdown(''), '')
  assert.equal(renderMarkdown(null), '')
  const html = renderMarkdown('x'.repeat(250000))
  assert.ok(html.length <= 200050)
})

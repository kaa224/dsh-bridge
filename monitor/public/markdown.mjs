// Escape-first Markdown renderer. Никакой сырой HTML не проходит: весь текст
// экранируется до генерации тегов, ссылки допускаются только http/https/mailto.
// Модуль не зависит от DOM и покрыт тестами XSS.

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }
export const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (ch) => ESC[ch])

const mdCell = (row) => {
  const cells = row.split('|').map((cell) => cell.trim())
  if (cells[0] === '') cells.shift()
  if (cells[cells.length - 1] === '') cells.pop()
  return cells
}

const mdBlockStart = (value) => /^\s*(?:#+\s|```|~~~|>\s|[+\-*]\s|\d+\.\s|\|)/.test(value) || /^\s*([-*_])\1\1\s*$/.test(value)

function mdInline(value) {
  let output = value
  output = output.replace(/`([^`]+)`/g, '<code>$1</code>')
  output = output.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
  output = output.replace(/(^|[\s(>])\*([^*\n]+)\*/g, '$1<em>$2</em>')
  return output.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+|mailto:[^)\s"]+)\)/g, (match, label, href) => {
    return `<a href="${href}" target="_blank" rel="noopener noreferrer">${label}</a>`
  })
}

export function renderMarkdown(source) {
  const lines = String(source ?? '').slice(0, 200000).replace(/\r\n?/g, '\n').split('\n')
  const output = []
  let index = 0
  const lineAt = (offset) => lines[offset]
  const inline = (text) => mdInline(escapeHtml(text))

  while (index < lines.length) {
    while (index < lines.length && !lineAt(index).trim()) index++
    if (index >= lines.length) break
    const line = lineAt(index)
    const fence = line.match(/^\s*(```|~~~)(\S*)\s*$/)
    if (fence) {
      const buffer = []
      index++
      while (index < lines.length && !lines[index].match(/^\s*(?:```|~~~)/)) buffer.push(lines[index++])
      index++
      output.push('<pre><code>' + escapeHtml(buffer.join('\n')) + '</code></pre>')
      continue
    }
    const heading = line.match(/^\s*(#+)\s+(.*?)\s*#*\s*$/)
    if (heading) {
      const level = Math.min(heading[1].length, 6)
      output.push(`<h${level}>${inline(heading[2])}</h${level}>`)
      index++
      continue
    }
    if (/^\s*([-*_])\1\1\s*$/.test(line)) {
      output.push('<hr>')
      index++
      continue
    }
    const quote = line.match(/^\s*>\s?(.*)$/)
    if (quote) {
      const values = [quote[1]]
      index++
      while (index < lines.length) {
        const match = lines[index].match(/^\s*>\s?(.*)$/)
        if (!match) break
        values.push(match[1])
        index++
      }
      output.push('<blockquote>' + inline(values.join(' ')) + '</blockquote>')
      continue
    }
    if (/^\s*\|/.test(line)) {
      let end = index
      const rows = []
      while (end < lines.length && lineAt(end).includes('|')) rows.push(lineAt(end++))
      if (rows.length >= 2) {
        const headers = mdCell(rows[0])
        const separators = mdCell(rows[1])
        if (headers.length >= 2 && separators.length >= headers.length && separators.every((cell) => /^:?-+:?$/.test(cell))) {
          let table = '<table><thead><tr>' + headers.map((cell) => '<th>' + inline(cell) + '</th>').join('') + '</tr></thead>'
          const body = rows.slice(2).filter((row) => row.trim()).map(mdCell)
          if (body.length) table += '<tbody>' + body.map((row) => '<tr>' + row.map((cell) => '<td>' + inline(cell) + '</td>').join('') + '</tr>').join('') + '</tbody>'
          output.push(table + '</table>')
          index = end
          continue
        }
      }
    }
    const item = line.match(/^\s*(?:([-*+])\s+(.+)|(\d+)\.\s+(.+))$/)
    if (item) {
      const tag = item[1] === undefined ? 'ol' : 'ul'
      const items = []
      while (index < lines.length) {
        const match = lines[index].match(/^\s*(?:[-*+]\s+(.+)|(\d+)\.\s+(.+))$/)
        if (!match) break
        items.push(inline(match[1] ?? match[3]))
        index++
      }
      output.push('<' + tag + '>' + items.map((value) => '<li>' + value + '</li>').join('') + '</' + tag + '>')
      continue
    }
    const paragraph = []
    while (index < lines.length && lineAt(index).trim() && !mdBlockStart(lineAt(index))) paragraph.push(lineAt(index++).trim())
    if (paragraph.length) output.push('<p>' + inline(paragraph.join(' ')) + '</p>')
    else {
      output.push('<p>' + inline(line) + '</p>')
      index++
    }
  }
  return output.join('\n')
}

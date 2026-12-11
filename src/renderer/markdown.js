// Small, safe Markdown renderer for Claude's answers (escapes all HTML first). From Ember.
(function () {
  const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

  function inline(s) {
    const codes = []
    s = s.replace(/`([^`\n]+)`/g, (_, c) => { codes.push(c); return `\u0000${codes.length - 1}\u0000` })
    s = esc(s)
    s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, t, u) => `<a href="${u}" data-href="${u}">${t}</a>`)
    s = s.replace(/(^|[\s(])(https?:\/\/[^\s<)]+[^\s<).,;:!?'"])/g, (_, p, u) => `${p}<a href="${u}" data-href="${u}">${u}</a>`)
    s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    s = s.replace(/(^|[^*\w])\*([^*\n]+)\*(?!\w)/g, '$1<em>$2</em>')
    s = s.replace(/(^|[^_\w])_([^_\n]+)_(?!\w)/g, '$1<em>$2</em>')
    s = s.replace(/~~([^~]+)~~/g, '<del>$1</del>')
    s = s.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${esc(codes[+i])}</code>`)
    return s
  }

  function render(md) {
    const lines = String(md || '').replace(/\r/g, '').split('\n')
    const out = []
    let i = 0
    while (i < lines.length) {
      let line = lines[i]
      const fence = line.match(/^\s*```(\w*)/)
      if (fence) {
        const buf = []
        i++
        while (i < lines.length && !/^\s*```/.test(lines[i])) buf.push(lines[i++])
        i++
        out.push(`<pre><button class="copy-code" title="Copy">Copy</button><code>${esc(buf.join('\n'))}</code></pre>`)
        continue
      }
      const h = line.match(/^(#{1,4})\s+(.*)/)
      if (h) { out.push(`<h${h[1].length + 2}>${inline(h[2])}</h${h[1].length + 2}>`); i++; continue }
      if (/^\s*(---|\*\*\*)\s*$/.test(line)) { out.push('<hr>'); i++; continue }
      if (/^\s*>/.test(line)) {
        const buf = []
        while (i < lines.length && /^\s*>/.test(lines[i])) buf.push(lines[i++].replace(/^\s*>\s?/, ''))
        out.push(`<blockquote>${render(buf.join('\n'))}</blockquote>`)
        continue
      }
      if (/^\s*\|.*\|\s*$/.test(line) && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1])) {
        const row = l => l.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim())
        const head = row(line)
        i += 2
        const body = []
        while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) body.push(row(lines[i++]))
        out.push(`<table><thead><tr>${head.map(c => `<th>${inline(c)}</th>`).join('')}</tr></thead><tbody>${body.map(r => `<tr>${r.map(c => `<td>${inline(c)}</td>`).join('')}</tr>`).join('')}</tbody></table>`)
        continue
      }
      const li = line.match(/^(\s*)([-*+]|\d+[.)])\s+(.*)/)
      if (li) {
        const ordered = /\d/.test(li[2])
        const items = []
        while (i < lines.length) {
          const m = lines[i].match(/^(\s*)([-*+]|\d+[.)])\s+(.*)/)
          if (m) { items.push({ depth: m[1].length, text: m[3] }); i++ }
          else if (/^\s{2,}\S/.test(lines[i]) && items.length) { items[items.length - 1].text += ' ' + lines[i].trim(); i++ }
          else break
        }
        const tag = ordered ? 'ol' : 'ul'
        out.push(`<${tag}>${items.map(it => `<li${it.depth >= 2 ? ' class="sub"' : ''}>${inline(it.text.replace(/^\[( |x)\]\s*/i, (m0, c) => c.trim() ? '☑ ' : '☐ '))}</li>`).join('')}</${tag}>`)
        continue
      }
      if (!line.trim()) { i++; continue }
      const buf = [line]
      i++
      while (i < lines.length && lines[i].trim() && !/^(\s*```|#{1,4}\s|\s*([-*+]|\d+[.)])\s|\s*>|\s*\|)/.test(lines[i])) buf.push(lines[i++])
      out.push(`<p>${buf.map(inline).join('<br>')}</p>`)
    }
    return out.join('')
  }
  window.renderMarkdown = render
})()

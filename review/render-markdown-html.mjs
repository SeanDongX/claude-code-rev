import { readFile, writeFile } from 'fs/promises'
import { basename, relative, resolve } from 'path'

function usage() {
  console.error('Usage: node _docs/render-markdown-html.mjs <source.md> <target.html>')
  process.exit(1)
}

const [, , sourceArg, targetArg] = process.argv

if (!sourceArg || !targetArg) {
  usage()
}

const sourcePath = resolve(sourceArg)
const targetPath = resolve(targetArg)

function escapeHtml(value) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

function slugify(text, index) {
  const ascii = text
    .toLowerCase()
    .replace(/[`*_~()[\]<>]/g, '')
    .replace(/[^\p{Letter}\p{Number}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
  return ascii ? `${ascii}-${index}` : `section-${index}`
}

function splitTableRow(line) {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '')
  return trimmed.split('|').map(cell => cell.trim())
}

function isTableSeparator(line) {
  const cells = splitTableRow(line)
  if (cells.length === 0) return false
  return cells.every(cell => /^:?-{3,}:?$/.test(cell.replace(/\s+/g, '')))
}

function parseSvgEmbedCode(code) {
  const lines = code
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)

  const entries = {}
  for (const line of lines) {
    const separator = line.indexOf(':')
    if (separator === -1) continue
    const key = line.slice(0, separator).trim().toLowerCase()
    const value = line.slice(separator + 1).trim()
    if (key && value) {
      entries[key] = value
    }
  }

  if (!entries.src) {
    return null
  }

  return {
    src: entries.src,
    eyebrow: entries.eyebrow || 'Embedded Diagram',
    caption: entries.caption || basename(entries.src),
    alt: entries.alt || entries.caption || basename(entries.src),
    linkLabel: entries.linklabel || 'SVG',
  }
}

function renderSvgEmbedFigure(embed) {
  return `<figure class="diagram-card">
  <div class="diagram-header">
    <div>
      <div class="diagram-eyebrow">${escapeHtml(embed.eyebrow)}</div>
      <figcaption>${escapeHtml(embed.caption)}</figcaption>
    </div>
    <a class="diagram-link" href="${escapeHtml(embed.src)}">${escapeHtml(embed.linkLabel)}</a>
  </div>
  <img class="diagram-image" src="${escapeHtml(embed.src)}" alt="${escapeHtml(embed.alt)}">
</figure>`
}

function parseMermaidCode(code) {
  const lines = code.split('\n')
  const meta = {}
  let index = 0

  while (index < lines.length) {
    const trimmed = lines[index].trim()
    const match = trimmed.match(/^%%\s*([a-zA-Z][\w-]*)\s*:\s*(.+)$/)
    if (!match) break
    meta[match[1].toLowerCase()] = match[2].trim()
    index += 1
  }

  const diagramCode = lines.slice(index).join('\n').trim()
  const firstLine =
    diagramCode
      .split('\n')
      .map(line => line.trim())
      .find(Boolean) || ''

  let eyebrow = 'Mermaid Diagram'
  let caption = 'Mermaid 图'

  if (firstLine.startsWith('sequenceDiagram')) {
    eyebrow = 'Sequence Diagram'
    caption = 'Mermaid 时序图'
  } else if (
    firstLine.startsWith('flowchart') ||
    firstLine.startsWith('graph')
  ) {
    eyebrow = 'Flow Diagram'
    caption = 'Mermaid 流程图'
  }

  return {
    code: diagramCode,
    eyebrow: meta.eyebrow || eyebrow,
    caption: meta.caption || caption,
    source: meta.source || '',
    linkLabel: meta.linklabel || 'Mermaid',
  }
}

function renderMermaidFigure(code) {
  const diagram = parseMermaidCode(code)
  const headerAction = diagram.source
    ? `<a class="diagram-link" href="${escapeHtml(diagram.source)}">${escapeHtml(diagram.linkLabel)}</a>`
    : `<div class="diagram-note">Mermaid</div>`

  return `<figure class="diagram-card mermaid-card">
  <div class="diagram-header">
    <div>
      <div class="diagram-eyebrow">${escapeHtml(diagram.eyebrow)}</div>
      <figcaption>${escapeHtml(diagram.caption)}</figcaption>
    </div>
    ${headerAction}
  </div>
  <div class="mermaid-render">
    <pre class="mermaid">${escapeHtml(diagram.code)}</pre>
  </div>
  <details class="mermaid-source">
    <summary>查看 Mermaid 源码</summary>
    <pre class="mermaid-source-block"><code>${escapeHtml(diagram.code)}</code></pre>
  </details>
</figure>`
}

function parseInline(input) {
  const placeholders = []
  let value = input

  value = value.replace(/`([^`]+)`/g, (_, code) => {
    const key = `@@CODE_${placeholders.length}@@`
    placeholders.push({
      key,
      html: `<code>${escapeHtml(code)}</code>`,
    })
    return key
  })

  value = escapeHtml(value)
  value = value.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, label, href) => {
    const safeHref = escapeHtml(href)
    return `<a href="${safeHref}">${label}</a>`
  })
  value = value.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
  value = value.replace(/\*([^*\n]+)\*/g, '<em>$1</em>')
  value = value.replace(/~~([^~\n]+)~~/g, '<del>$1</del>')

  for (const placeholder of placeholders) {
    value = value.replaceAll(placeholder.key, placeholder.html)
  }

  return value
}

function renderParagraph(lines) {
  const chunks = []

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const trimmed = line.trim()
    if (!trimmed) continue
    chunks.push(parseInline(trimmed))

    if (i < lines.length - 1) {
      chunks.push(line.endsWith('  ') ? '<br>' : ' ')
    }
  }

  return `<p>${chunks.join('')}</p>`
}

function parseMarkdown(markdown) {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n')
  const blocks = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i]

    if (!line.trim()) {
      i += 1
      continue
    }

    const headingMatch = line.match(/^(#{1,6})\s+(.*)$/)
    if (headingMatch) {
      blocks.push({
        type: 'heading',
        level: headingMatch[1].length,
        text: headingMatch[2].trim(),
      })
      i += 1
      continue
    }

    if (line.startsWith('```')) {
      const language = line.slice(3).trim() || 'text'
      i += 1
      const codeLines = []
      while (i < lines.length && !lines[i].startsWith('```')) {
        codeLines.push(lines[i])
        i += 1
      }
      if (i < lines.length && lines[i].startsWith('```')) {
        i += 1
      }
      blocks.push({
        type: 'code',
        language,
        code: codeLines.join('\n'),
      })
      continue
    }

    if (
      line.trim().startsWith('|') &&
      i + 1 < lines.length &&
      isTableSeparator(lines[i + 1])
    ) {
      const header = splitTableRow(line)
      i += 2
      const rows = []
      while (i < lines.length && lines[i].trim().startsWith('|')) {
        rows.push(splitTableRow(lines[i]))
        i += 1
      }
      blocks.push({
        type: 'table',
        header,
        rows,
      })
      continue
    }

    if (/^\s*>\s?/.test(line)) {
      const quoteLines = []
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ''))
        i += 1
      }
      blocks.push({
        type: 'blockquote',
        lines: quoteLines,
      })
      continue
    }

    if (/^\s*[-*]\s+/.test(line)) {
      const items = []
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*]\s+/, '').trim())
        i += 1
      }
      blocks.push({
        type: 'list',
        ordered: false,
        items,
      })
      continue
    }

    if (/^\s*\d+\.\s+/.test(line)) {
      const items = []
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+\.\s+/, '').trim())
        i += 1
      }
      blocks.push({
        type: 'list',
        ordered: true,
        items,
      })
      continue
    }

    if (/^\s*(?:---|\*\*\*|___)\s*$/.test(line)) {
      blocks.push({ type: 'rule' })
      i += 1
      continue
    }

    const paragraphLines = []
    while (i < lines.length) {
      const current = lines[i]
      if (!current.trim()) break
      if (/^(#{1,6})\s+/.test(current)) break
      if (current.startsWith('```')) break
      if (
        current.trim().startsWith('|') &&
        i + 1 < lines.length &&
        isTableSeparator(lines[i + 1])
      ) {
        break
      }
      if (/^\s*>\s?/.test(current)) break
      if (/^\s*[-*]\s+/.test(current)) break
      if (/^\s*\d+\.\s+/.test(current)) break
      if (/^\s*(?:---|\*\*\*|___)\s*$/.test(current)) break
      paragraphLines.push(current)
      i += 1
    }

    blocks.push({
      type: 'paragraph',
      lines: paragraphLines,
    })
  }

  return blocks
}

function renderBlock(block) {
  switch (block.type) {
    case 'paragraph':
      return renderParagraph(block.lines)
    case 'code':
      if (block.language === 'svg-embed') {
        const embed = parseSvgEmbedCode(block.code)
        if (embed) {
          return renderSvgEmbedFigure(embed)
        }
      }
      if (block.language === 'mermaid') {
        return renderMermaidFigure(block.code)
      }
      return `<pre class="code-block"><div class="code-label">${escapeHtml(block.language)}</div><code>${escapeHtml(block.code)}</code></pre>`
    case 'table': {
      const width = Math.max(
        block.header.length,
        ...block.rows.map(row => row.length),
      )
      const normalizedHeader = Array.from({ length: width }, (_, index) => {
        return block.header[index] ?? ''
      })
      const rows = block.rows
        .map(
          row => {
            const normalizedRow = Array.from({ length: width }, (_, index) => {
              return row[index] ?? ''
            })
            return `<tr>${normalizedRow
              .map(cell => `<td>${parseInline(cell)}</td>`)
              .join('')}</tr>`
          },
        )
        .join('')
      return `<div class="table-wrap"><table><thead><tr>${normalizedHeader
        .map(cell => `<th>${parseInline(cell)}</th>`)
        .join('')}</tr></thead><tbody>${rows}</tbody></table></div>`
    }
    case 'blockquote':
      return `<blockquote>${renderParagraph(block.lines)}</blockquote>`
    case 'list': {
      const tag = block.ordered ? 'ol' : 'ul'
      return `<${tag}>${block.items
        .map(item => `<li>${parseInline(item)}</li>`)
        .join('')}</${tag}>`
    }
    case 'rule':
      return '<hr>'
    default:
      return ''
  }
}

function buildHtml(markdown, sourceDisplay) {
  const blocks = parseMarkdown(markdown)
  const hasMermaid = blocks.some(
    block => block.type === 'code' && block.language === 'mermaid',
  )
  const headingIndex = { value: 0 }
  const headings = blocks
    .filter(block => block.type === 'heading')
    .map(block => {
      headingIndex.value += 1
      return {
        ...block,
        id: slugify(block.text, headingIndex.value),
      }
    })

  let headingCursor = 0
  let title = 'Markdown Document'
  let introParagraph = ''
  const sectionChunks = []
  let currentSection = null
  let currentBody = []

  function closeSection() {
    if (!currentSection) return
    sectionChunks.push(`
      <section class="doc-section" id="${currentSection.id}">
        <div class="section-kicker">Section</div>
        <h2>${parseInline(currentSection.text)}</h2>
        <div class="section-body">
          ${currentBody.join('\n')}
        </div>
      </section>
    `)
    currentSection = null
    currentBody = []
  }

  for (const block of blocks) {
    if (block.type === 'heading') {
      const heading = headings[headingCursor]
      headingCursor += 1

      if (block.level === 1) {
        title = block.text
        continue
      }

      if (block.level === 2) {
        closeSection()
        currentSection = heading
        continue
      }

      const tag = block.level === 3 ? 'h3' : block.level === 4 ? 'h4' : 'h5'
      currentBody.push(
        `<${tag} id="${heading.id}" class="subheading">${parseInline(
          block.text,
        )}</${tag}>`,
      )
      continue
    }

    const rendered = renderBlock(block)
    if (!introParagraph && block.type === 'paragraph') {
      introParagraph = block.lines.join(' ').trim()
    }

    if (!currentSection) {
      currentBody.push(rendered)
    } else {
      currentBody.push(rendered)
    }
  }

  if (!currentSection && currentBody.length > 0) {
    sectionChunks.unshift(`
      <section class="doc-section intro-card">
        <div class="section-kicker">Overview</div>
        <h2>文档导读</h2>
        <div class="section-body">
          ${currentBody.join('\n')}
        </div>
      </section>
    `)
    currentBody = []
  }

  closeSection()

  const tocGroups = []
  let currentTocGroup = null
  for (const heading of headings.filter(
    heading => heading.level === 2 || heading.level === 3,
  )) {
    if (heading.level === 2) {
      currentTocGroup = { parent: heading, children: [] }
      tocGroups.push(currentTocGroup)
      continue
    }

    if (!currentTocGroup) {
      currentTocGroup = { parent: null, children: [] }
      tocGroups.push(currentTocGroup)
    }
    currentTocGroup.children.push(heading)
  }

  const tocItems = tocGroups
    .map((group, index) => {
      if (!group.parent) {
        return group.children
          .map(
            heading => `
              <a class="toc-item toc-level-3 toc-orphan" href="#${heading.id}">
                <span>${parseInline(heading.text)}</span>
              </a>
            `,
          )
          .join('\n')
      }

      const groupId = `toc-group-${group.parent.id}`
      const hasChildren = group.children.length > 0
      return `
        <section
          class="toc-group"
          data-group-id="${group.parent.id}"
          data-collapsed="false"
        >
          <div class="toc-group-header">
            <a class="toc-item toc-level-2 toc-parent" href="#${group.parent.id}">
              <span>${parseInline(group.parent.text)}</span>
            </a>
            ${
              hasChildren
                ? `<button
              class="toc-group-toggle"
              type="button"
              aria-expanded="true"
              aria-controls="${groupId}"
              aria-label="收起子标题"
            >
              <span class="toc-group-toggle-glyph" aria-hidden="true">▾</span>
            </button>`
                : ''
            }
          </div>
          ${
            hasChildren
              ? `<div class="toc-children" id="${groupId}">
            ${group.children
              .map(
                heading => `
                  <a class="toc-item toc-level-3" href="#${heading.id}">
                    <span>${parseInline(heading.text)}</span>
                  </a>
                `,
              )
              .join('\n')}
          </div>`
              : ''
          }
        </section>
      `
    })
    .join('\n')

  const sectionCount = headings.filter(heading => heading.level === 2).length
  const subsectionCount = headings.filter(heading => heading.level === 3).length

  return `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>${escapeHtml(title)}</title>
    <meta name="color-scheme" content="dark">
    <style>
      :root {
        --bg: #060b16;
        --panel: rgba(10, 18, 34, 0.74);
        --panel-strong: rgba(12, 21, 39, 0.92);
        --line: rgba(108, 187, 255, 0.16);
        --line-strong: rgba(108, 187, 255, 0.32);
        --ink: #edf6ff;
        --ink-soft: #9fb3d1;
        --accent: #73e7ff;
        --accent-2: #5d7cff;
        --accent-3: #ff7d59;
        --shadow: 0 28px 100px rgba(0, 0, 0, 0.42);
        --radius: 24px;
        --radius-sm: 16px;
      }

      * {
        box-sizing: border-box;
      }

      html {
        scroll-behavior: smooth;
      }

      body {
        margin: 0;
        color: var(--ink);
        background:
          radial-gradient(circle at 12% 0%, rgba(93, 124, 255, 0.24), transparent 24%),
          radial-gradient(circle at 88% 8%, rgba(115, 231, 255, 0.18), transparent 22%),
          radial-gradient(circle at 70% 40%, rgba(255, 125, 89, 0.12), transparent 26%),
          linear-gradient(180deg, #060b16 0%, #091121 42%, #060914 100%);
        font-family: "Avenir Next", "SF Pro Display", "PingFang SC", "Helvetica Neue", Arial, sans-serif;
        line-height: 1.8;
      }

      body::before {
        content: "";
        position: fixed;
        inset: 0;
        pointer-events: none;
        background-image:
          linear-gradient(rgba(115, 231, 255, 0.055) 1px, transparent 1px),
          linear-gradient(90deg, rgba(115, 231, 255, 0.055) 1px, transparent 1px);
        background-size: 24px 24px;
        mask-image: radial-gradient(circle at center, black 34%, transparent 88%);
      }

      body::after {
        content: "";
        position: fixed;
        inset: 0;
        pointer-events: none;
        background:
          radial-gradient(circle at 18% 18%, rgba(93, 124, 255, 0.13), transparent 20%),
          radial-gradient(circle at 82% 12%, rgba(115, 231, 255, 0.12), transparent 20%),
          radial-gradient(circle at 72% 72%, rgba(255, 125, 89, 0.08), transparent 24%);
      }

      a {
        color: var(--accent);
        text-decoration: none;
      }

      a:hover {
        text-decoration: underline;
      }

      .shell {
        max-width: 1440px;
        margin: 0 auto;
        padding: 40px 24px 72px;
      }

      .hero {
        position: relative;
        overflow: hidden;
        padding: 48px;
        border: 1px solid rgba(115, 231, 255, 0.22);
        border-radius: 32px;
        background:
          radial-gradient(circle at top right, rgba(115, 231, 255, 0.14), transparent 34%),
          radial-gradient(circle at bottom left, rgba(93, 124, 255, 0.12), transparent 32%),
          linear-gradient(135deg, rgba(10, 18, 34, 0.92), rgba(8, 14, 28, 0.82));
        box-shadow: var(--shadow);
        backdrop-filter: blur(18px);
      }

      .hero::after {
        content: "";
        position: absolute;
        width: 420px;
        height: 420px;
        right: -120px;
        top: -160px;
        border-radius: 999px;
        background: radial-gradient(circle, rgba(115, 231, 255, 0.2), transparent 64%);
      }

      .eyebrow {
        display: inline-flex;
        align-items: center;
        gap: 10px;
        margin-bottom: 18px;
        padding: 8px 14px;
        border: 1px solid rgba(115, 231, 255, 0.24);
        border-radius: 999px;
        background: rgba(12, 24, 42, 0.72);
        color: var(--accent);
        font: 600 12px/1 "Avenir Next", "Helvetica Neue", "PingFang SC", sans-serif;
        letter-spacing: 0.12em;
        text-transform: uppercase;
      }

      .hero h1 {
        margin: 0;
        max-width: 11ch;
        font: 700 clamp(2.6rem, 5vw, 4.6rem)/1.02 "Avenir Next", "Helvetica Neue", "PingFang SC", sans-serif;
        letter-spacing: -0.04em;
        background: linear-gradient(135deg, #ffffff 0%, #9ee9ff 42%, #7b89ff 100%);
        -webkit-background-clip: text;
        background-clip: text;
        color: transparent;
      }

      .hero p {
        position: relative;
        z-index: 1;
        margin: 20px 0 0;
        max-width: 72ch;
        color: #b7cae5;
        font-size: 1.02rem;
      }

      .hero-meta {
        display: flex;
        flex-wrap: wrap;
        gap: 12px;
        margin-top: 26px;
      }

      .meta-chip {
        padding: 10px 14px;
        border: 1px solid rgba(108, 187, 255, 0.18);
        border-radius: 14px;
        background: rgba(11, 21, 38, 0.72);
        color: #c4d4eb;
        font: 500 0.95rem/1.2 "Avenir Next", "Helvetica Neue", "PingFang SC", sans-serif;
      }

      .layout {
        display: grid;
        grid-template-columns: minmax(0, 1fr) 300px;
        gap: 28px;
        margin-top: 28px;
        align-items: start;
      }

      .article {
        display: grid;
        gap: 22px;
      }

      .doc-section,
      .toc {
        border: 1px solid rgba(108, 187, 255, 0.14);
        border-radius: var(--radius);
        background: var(--panel);
        backdrop-filter: blur(14px);
        box-shadow: var(--shadow);
      }

      .doc-section {
        padding: 28px 30px 30px;
      }

      .intro-card {
        background:
          radial-gradient(circle at top right, rgba(115, 231, 255, 0.1), transparent 32%),
          linear-gradient(180deg, rgba(12, 22, 40, 0.92), rgba(9, 17, 31, 0.84));
      }

      .section-kicker {
        margin-bottom: 10px;
        color: var(--accent);
        font: 700 0.75rem/1 "Avenir Next", "Helvetica Neue", "PingFang SC", sans-serif;
        letter-spacing: 0.14em;
        text-transform: uppercase;
      }

      .doc-section h2 {
        margin: 0 0 18px;
        font: 700 clamp(1.75rem, 3vw, 2.5rem)/1.12 "Avenir Next", "Helvetica Neue", "PingFang SC", sans-serif;
        letter-spacing: -0.03em;
        color: #f4f9ff;
      }

      .subheading {
        margin: 30px 0 12px;
        padding-top: 18px;
        border-top: 1px solid var(--line);
        font-family: "Avenir Next", "Helvetica Neue", "PingFang SC", sans-serif;
        letter-spacing: -0.02em;
      }

      .subheading:first-child {
        margin-top: 0;
        padding-top: 0;
        border-top: 0;
      }

      .doc-section h3 {
        font-size: 1.3rem;
      }

      .doc-section h4,
      .doc-section h5 {
        font-size: 1.05rem;
      }

      .doc-section p,
      .doc-section li,
      .doc-section td,
      .doc-section th,
      .doc-section blockquote {
        font-size: 1rem;
      }

      .doc-section p,
      .doc-section ul,
      .doc-section ol,
      .doc-section blockquote,
      .doc-section .table-wrap,
      .doc-section .diagram-card,
      .code-block,
      .doc-section hr {
        margin: 0 0 18px;
      }

      .doc-section p:last-child,
      .doc-section ul:last-child,
      .doc-section ol:last-child,
      .doc-section blockquote:last-child,
      .doc-section .table-wrap:last-child,
      .doc-section .code-block:last-child {
        margin-bottom: 0;
      }

      .doc-section ul,
      .doc-section ol {
        padding-left: 1.35rem;
      }

      .doc-section li + li {
        margin-top: 8px;
      }

      .doc-section strong {
        color: #ffffff;
      }

      .doc-section code {
        padding: 0.15em 0.45em;
        border-radius: 8px;
        background: rgba(93, 124, 255, 0.16);
        color: #97f1ff;
        font-family: "SF Mono", "JetBrains Mono", "Menlo", monospace;
        font-size: 0.92em;
      }

      .code-block {
        position: relative;
        padding: 52px 18px 18px;
        overflow: auto;
        border: 1px solid rgba(108, 187, 255, 0.18);
        border-radius: 18px;
        background:
          radial-gradient(circle at top right, rgba(93, 124, 255, 0.2), transparent 30%),
          linear-gradient(180deg, #0a1324, #08101e);
        color: #e9eef6;
      }

      .code-block code {
        display: block;
        padding: 0;
        background: transparent;
        color: inherit;
        white-space: pre;
        font-size: 0.9rem;
        line-height: 1.6;
      }

      .code-label {
        position: absolute;
        top: 14px;
        left: 16px;
        padding: 6px 10px;
        border-radius: 999px;
        background: rgba(255, 255, 255, 0.08);
        color: rgba(255, 255, 255, 0.86);
        font: 600 0.76rem/1 "Avenir Next", "Helvetica Neue", "PingFang SC", sans-serif;
        letter-spacing: 0.08em;
        text-transform: uppercase;
      }

      blockquote {
        padding: 18px 20px;
        border-left: 4px solid rgba(115, 231, 255, 0.72);
        border-radius: 0 16px 16px 0;
        background: rgba(18, 36, 60, 0.82);
        color: #b8cae4;
      }

      blockquote p {
        margin: 0;
      }

      hr {
        border: 0;
        border-top: 1px solid var(--line);
      }

      .table-wrap {
        overflow: auto;
        border: 1px solid var(--line);
        border-radius: 18px;
        background: rgba(11, 20, 37, 0.84);
      }

      .table-wrap table {
        min-width: 680px;
      }

      table {
        width: 100%;
        border-collapse: collapse;
      }

      th,
      td {
        padding: 14px 16px;
        text-align: left;
        vertical-align: top;
        border-bottom: 1px solid rgba(108, 187, 255, 0.1);
      }

      thead th {
        background: linear-gradient(180deg, rgba(18, 34, 56, 0.96), rgba(13, 26, 45, 0.94));
        font-family: "Avenir Next", "Helvetica Neue", "PingFang SC", sans-serif;
      }

      tbody tr:last-child td {
        border-bottom: 0;
      }

      tbody tr:nth-child(even) td {
        background: rgba(93, 124, 255, 0.06);
      }

      .diagram-card {
        overflow: hidden;
        border: 1px solid var(--line);
        border-radius: 22px;
        background:
          radial-gradient(circle at top right, rgba(115, 231, 255, 0.12), transparent 28%),
          linear-gradient(180deg, rgba(10, 19, 35, 0.96), rgba(8, 15, 28, 0.88));
        box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.03);
      }

      .diagram-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 16px;
        padding: 18px 18px 0;
      }

      .diagram-eyebrow {
        margin-bottom: 6px;
        color: var(--accent);
        font: 700 0.72rem/1 "Avenir Next", "Helvetica Neue", "PingFang SC", sans-serif;
        letter-spacing: 0.12em;
        text-transform: uppercase;
      }

      .diagram-header figcaption {
        font: 700 1.05rem/1.2 "Avenir Next", "Helvetica Neue", "PingFang SC", sans-serif;
      }

      .diagram-link {
        flex: none;
        padding: 10px 12px;
        border: 1px solid var(--line);
        border-radius: 12px;
        background: rgba(14, 27, 46, 0.9);
        color: #9feaff;
        font: 600 0.9rem/1 "Avenir Next", "Helvetica Neue", "PingFang SC", sans-serif;
      }

      .diagram-link:hover {
        text-decoration: none;
        background: rgba(93, 124, 255, 0.16);
      }

      .diagram-note {
        flex: none;
        padding: 10px 12px;
        border: 1px solid var(--line);
        border-radius: 12px;
        background: rgba(14, 27, 46, 0.9);
        color: #bad0ec;
        font: 600 0.84rem/1 "Avenir Next", "Helvetica Neue", "PingFang SC", sans-serif;
      }

      .diagram-image {
        display: block;
        width: 100%;
        height: auto;
        padding: 14px;
      }

      .mermaid-card {
        padding-bottom: 14px;
        background:
          radial-gradient(circle at top right, rgba(115, 231, 255, 0.14), transparent 30%),
          radial-gradient(circle at bottom left, rgba(93, 124, 255, 0.12), transparent 28%),
          linear-gradient(180deg, rgba(9, 18, 34, 0.98), rgba(8, 14, 27, 0.9));
      }

      .mermaid-render {
        padding: 8px 14px 0;
      }

      .mermaid {
        display: block;
        margin: 0;
        overflow: auto;
        padding: 18px 16px;
        border: 1px solid rgba(108, 187, 255, 0.14);
        border-radius: 20px;
        background:
          radial-gradient(circle at top right, rgba(115, 231, 255, 0.12), transparent 28%),
          linear-gradient(180deg, rgba(9, 18, 34, 0.96), rgba(10, 16, 30, 0.98));
        box-shadow:
          inset 0 1px 0 rgba(255, 255, 255, 0.05),
          0 0 0 1px rgba(93, 124, 255, 0.04);
        min-height: 220px;
      }

      .mermaid svg {
        display: block;
        width: 100%;
        height: auto;
      }

      .mermaid-source {
        margin: 14px 14px 0;
        border: 1px solid var(--line);
        border-radius: 16px;
        background: rgba(11, 20, 36, 0.88);
      }

      .mermaid-source summary {
        cursor: pointer;
        padding: 12px 14px;
        color: var(--ink-soft);
        font: 600 0.9rem/1.2 "Avenir Next", "Helvetica Neue", "PingFang SC", sans-serif;
      }

      .mermaid-source-block {
        margin: 0;
        padding: 0 14px 14px;
        overflow: auto;
        color: var(--ink);
      }

      .mermaid-source-block code {
        display: block;
        white-space: pre;
        padding: 14px;
        border-radius: 14px;
        background: rgba(93, 124, 255, 0.08);
        color: #d9ecff;
      }

      .toc {
        position: sticky;
        top: 24px;
        padding: 24px 20px;
      }

      .toc h2 {
        margin: 0 0 12px;
        font: 700 1rem/1.1 "Avenir Next", "Helvetica Neue", "PingFang SC", sans-serif;
        letter-spacing: 0.04em;
        text-transform: uppercase;
        color: #ffffff;
      }

      .toc p {
        margin: 0 0 18px;
        color: var(--ink-soft);
        font-size: 0.94rem;
      }

      .toc-scroll {
        max-height: calc(100vh - 180px);
        overflow: auto;
        padding-right: 6px;
      }

      .toc-scroll::-webkit-scrollbar {
        width: 10px;
      }

      .toc-scroll::-webkit-scrollbar-thumb {
        border: 2px solid transparent;
        border-radius: 999px;
        background: rgba(115, 231, 255, 0.22);
        background-clip: padding-box;
      }

      .toc-scroll::-webkit-scrollbar-track {
        background: rgba(8, 15, 28, 0.24);
        border-radius: 999px;
      }

      .toc-nav {
        display: grid;
        gap: 12px;
      }

      .toc-group {
        display: grid;
        gap: 8px;
      }

      .toc-group + .toc-group {
        padding-top: 12px;
        border-top: 1px solid var(--line);
      }

      .toc-group-header {
        display: grid;
        grid-template-columns: minmax(0, 1fr) auto;
        gap: 8px;
        align-items: start;
      }

      .toc-children {
        display: grid;
        gap: 8px;
        padding-left: 8px;
        overflow: hidden;
        transition: max-height 180ms ease, opacity 180ms ease, padding-top 180ms ease;
      }

      .toc-group[data-collapsed="true"] .toc-children {
        max-height: 0;
        opacity: 0;
        padding-top: 0;
      }

      .toc-group[data-collapsed="false"] .toc-children {
        max-height: 480px;
        opacity: 1;
      }

      .toc-group-toggle {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 34px;
        height: 34px;
        border: 1px solid rgba(108, 187, 255, 0.18);
        border-radius: 11px;
        background: rgba(14, 25, 44, 0.88);
        color: var(--ink-soft);
        cursor: pointer;
        transition: background 160ms ease, border-color 160ms ease, color 160ms ease;
      }

      .toc-group-toggle:hover {
        background: rgba(93, 124, 255, 0.14);
        border-color: rgba(115, 231, 255, 0.32);
        color: var(--ink);
      }

      .toc-group-toggle:focus-visible {
        outline: 2px solid rgba(115, 231, 255, 0.72);
        outline-offset: 3px;
      }

      .toc-group-toggle-glyph {
        display: inline-block;
        font-size: 0.95rem;
        line-height: 1;
        transition: transform 180ms ease;
      }

      .toc-group[data-collapsed="true"] .toc-group-toggle-glyph {
        transform: rotate(-90deg);
      }

      .toc-item {
        display: block;
        padding: 10px 12px;
        border-radius: 12px;
        color: var(--ink);
        transition: background 160ms ease, transform 160ms ease;
      }

      .toc-item:hover {
        background: rgba(93, 124, 255, 0.12);
        text-decoration: none;
        transform: translateX(2px);
      }

      .toc-level-3 {
        margin-left: 12px;
        color: var(--ink-soft);
        font-size: 0.94rem;
      }

      .toc-parent {
        font-weight: 600;
      }

      .toc-orphan {
        margin-left: 0;
      }

      .footer-note {
        margin-top: 16px;
        padding-top: 16px;
        border-top: 1px solid var(--line);
        color: var(--ink-soft);
        font-size: 0.9rem;
      }

      @media (max-width: 1080px) {
        .layout {
          grid-template-columns: 1fr;
        }

        .toc {
          position: static;
          order: -1;
        }

        .toc-scroll {
          max-height: 44vh;
        }
      }

      @media (max-width: 720px) {
        .shell {
          padding: 18px 14px 40px;
        }

        .hero {
          padding: 28px 22px;
          border-radius: 24px;
        }

        .doc-section {
          padding: 22px 18px;
          border-radius: 22px;
        }

        .hero h1 {
          max-width: none;
        }

        .toc {
          padding: 18px 16px;
          border-radius: 22px;
        }

        .toc h2 {
          margin-bottom: 12px;
        }

        .toc-scroll {
          max-height: 38vh;
        }
      }
    </style>
  </head>
  <body>
    <div class="shell">
      <header class="hero">
        <div class="eyebrow">Static HTML Export</div>
        <h1>${escapeHtml(title)}</h1>
        <p>${escapeHtml(
          introParagraph || '由 Markdown 文档生成的静态阅读版页面。',
        )}</p>
        <div class="hero-meta">
          <div class="meta-chip">${sectionCount} 个一级章节</div>
          <div class="meta-chip">${subsectionCount} 个子章节</div>
          <div class="meta-chip">源文件：${escapeHtml(sourceDisplay)}</div>
        </div>
      </header>

      <div class="layout">
        <main class="article">
          ${sectionChunks.join('\n')}
        </main>

        <aside class="toc">
          <h2>Contents</h2>
          <p>点击每个上级标题右侧按钮，可折叠它下面的子标题。</p>
          <div class="toc-scroll">
            <nav class="toc-nav">
              ${tocItems}
            </nav>
            <div class="footer-note">
              对应 Markdown：<a href="${escapeHtml(
                basename(sourceDisplay),
              )}">${escapeHtml(basename(sourceDisplay))}</a>
            </div>
          </div>
        </aside>
      </div>
    </div>
    <script>
      (() => {
        const groups = [...document.querySelectorAll('.toc-group[data-group-id]')];
        if (groups.length === 0) return;

        const storageKey = 'review-toc-groups-v2';
        let savedState = {};

        try {
          savedState = JSON.parse(window.localStorage.getItem(storageKey) || '{}');
        } catch {}

        const apply = (group, collapsed) => {
          const button = group.querySelector('.toc-group-toggle');
          const children = group.querySelector('.toc-children');
          if (!button || !children) return;

          group.dataset.collapsed = collapsed ? 'true' : 'false';
          button.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
          button.setAttribute('aria-label', collapsed ? '展开子标题' : '收起子标题');
          children.hidden = collapsed;
        };

        groups.forEach(group => {
          const groupId = group.dataset.groupId;
          if (!groupId) return;

          const collapsed = savedState[groupId] ?? true;
          apply(group, collapsed);

          const button = group.querySelector('.toc-group-toggle');
          if (!button) return;

          button.addEventListener('click', () => {
            const nextCollapsed = group.dataset.collapsed !== 'true';
            savedState[groupId] = nextCollapsed;
            window.localStorage.setItem(storageKey, JSON.stringify(savedState));
            apply(group, nextCollapsed);
          });
        });
      })();
    </script>
    ${hasMermaid
      ? `
    <script type="module">
      import mermaid from 'https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.esm.min.mjs';
      mermaid.initialize({
        startOnLoad: false,
        theme: 'base',
        securityLevel: 'loose',
        themeVariables: {
          background: '#09121f',
          fontFamily: 'Avenir Next, Helvetica Neue, PingFang SC, sans-serif',
          primaryColor: '#0f1930',
          primaryTextColor: '#edf6ff',
          primaryBorderColor: '#39d7ff',
          secondaryColor: '#0d1629',
          tertiaryColor: '#121f39',
          lineColor: '#46dbff',
          signalColor: '#46dbff',
          actorBorder: '#39d7ff',
          actorBkg: '#0f1930',
          actorTextColor: '#edf6ff',
          activationBkgColor: '#16314e',
          activationBorderColor: '#61dfff',
          sequenceNumberColor: '#09121f',
          labelBoxBkgColor: '#182440',
          labelBoxBorderColor: '#5d7cff',
          labelTextColor: '#edf6ff',
          loopTextColor: '#c8d8f0',
          noteTextColor: '#fff5ef',
          noteBkgColor: '#3a1e22',
          noteBorderColor: '#ff8d68'
        },
        themeCSS: '.messageText, .labelText, .loopText, .noteText, .actor text, text, .nodeLabel, .edgeLabel { fill: #edf6ff !important; color: #edf6ff !important; font-family: Avenir Next, Helvetica Neue, PingFang SC, sans-serif !important; } .actor rect, .actor line, .actor-man line, .actor-man circle { fill: #0f1930 !important; stroke: #39d7ff !important; } .messageLine0, .messageLine1, .loopLine, .flowchart-link { stroke: #46dbff !important; } .labelBox, .edgeLabel rect { fill: #182440 !important; stroke: #5d7cff !important; } .note { fill: #3a1e22 !important; stroke: #ff8d68 !important; } .activation0, .activation1, .activation2 { fill: #16314e !important; stroke: #61dfff !important; } .node rect, .node path, .node polygon, .node circle, .node ellipse { stroke-width: 1.4px !important; filter: drop-shadow(0 0 12px rgba(70, 219, 255, 0.14)); }'
      });

      const nodes = [...document.querySelectorAll('.mermaid')];
      if (nodes.length > 0) {
        try {
          await mermaid.run({ nodes });
        } catch (error) {
          console.error('Mermaid render failed:', error);
        }
      }
    </script>`
      : ''}
  </body>
</html>`
}

const markdown = await readFile(sourcePath, 'utf8')
const html = buildHtml(markdown, relative(process.cwd(), sourcePath))
await writeFile(targetPath, html, 'utf8')
console.log(`Generated ${relative(process.cwd(), targetPath)}`)

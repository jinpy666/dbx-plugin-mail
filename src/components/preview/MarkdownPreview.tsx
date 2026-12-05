/**
 * Markdown 渲染视图（参考 ssh/frontend/src/components/MarkdownRender.vue）：
 * 零依赖安全白名单子集——全文先做 HTML 转义再匹配块级与行内语法，
 * 拦截 javascript:/data:/vbscript: 链接；大文档（>256KB）或解析异常自动降级源码。
 */
import { useEffect, useMemo } from 'react'
import { openExternalLink } from '../../lib/workbench'

const CODE_SLOT = '\u0000'
const RENDER_INLINE_MAX_CHARS = 256 * 1024

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function renderInline(raw: string): string {
  const escaped = escapeHtml(raw)
  const codeSpans: string[] = []
  let working = escaped.replace(/`([^`]+)`/g, (_match, code: string) => {
    codeSpans.push(`<code class="preview-md-code-inline">${code}</code>`)
    return `${CODE_SLOT}${codeSpans.length - 1}${CODE_SLOT}`
  })
  working = working.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (match, label: string, href: string) => {
    const scheme = (/^([a-z][a-z0-9+.-]*):/i.exec(href)?.[1] ?? '').toLowerCase()
    if (scheme && scheme !== 'http' && scheme !== 'https' && scheme !== 'mailto') return match
    if (!scheme && href.startsWith('//')) return match
    return `<a class="preview-md-link" href="${href}" target="_blank" rel="noopener noreferrer">${label}</a>`
  })
  working = working.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
  working = working.replace(/__([^_\n]+)__/g, '<strong>$1</strong>')
  working = working.replace(/\*([^*\n]+)\*/g, '<em>$1</em>')
  working = working.replace(/(^|[\s(])_([^_\n]+)_(?=$|[\s).,;:!?])/g, '$1<em>$2</em>')
  working = working.replace(
    new RegExp(`${CODE_SLOT}(\\d+)${CODE_SLOT}`, 'g'),
    (_match, index: string) => codeSpans[Number(index)] ?? '',
  )
  return working
}

type Block =
  | { kind: 'inline'; lines: string[] }
  | { kind: 'list'; ordered: boolean; items: string[] }
  | { kind: 'quote'; lines: string[] }
  | { kind: 'fence'; content: string }

function groupBlocks(lines: string[]): Block[] {
  const blocks: Block[] = []
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    const fence = /^ {0,3}(`{3,}|~{3,})/.exec(line)
    if (fence) {
      const marker = fence[1] ?? ''
      const close = new RegExp(`^ {0,3}[${marker[0] === '~' ? '~' : '`'}]{${marker.length},}\\s*$`)
      const buffer: string[] = []
      i += 1
      while (i < lines.length && !close.test(lines[i] ?? '')) {
        buffer.push(lines[i] ?? '')
        i += 1
      }
      blocks.push({ kind: 'fence', content: buffer.join('\n') })
      continue
    }
    const quote = /^ {0,3}>(?: ?)(.*)$/.exec(line)
    if (quote) {
      const inner: string[] = [quote[1] ?? '']
      while (i + 1 < lines.length) {
        const next = /^ {0,3}>(?: ?)(.*)$/.exec(lines[i + 1] ?? '')
        if (!next) break
        inner.push(next[1] ?? '')
        i += 1
      }
      blocks.push({ kind: 'quote', lines: inner })
      continue
    }
    const bullet = /^ {0,3}[-*+] +(.*)$/.exec(line)
    if (bullet) {
      const items = [bullet[1] ?? '']
      while (i + 1 < lines.length) {
        const next = /^ {0,3}[-*+] +(.*)$/.exec(lines[i + 1] ?? '')
        if (!next) break
        items.push(next[1] ?? '')
        i += 1
      }
      blocks.push({ kind: 'list', ordered: false, items })
      continue
    }
    const numbered = /^ {0,3}\d+[.)] +(.*)$/.exec(line)
    if (numbered) {
      const items = [numbered[1] ?? '']
      while (i + 1 < lines.length) {
        const next = /^ {0,3}\d+[.)] +(.*)$/.exec(lines[i + 1] ?? '')
        if (!next) break
        items.push(next[1] ?? '')
        i += 1
      }
      blocks.push({ kind: 'list', ordered: true, items })
      continue
    }
    if (line.trim() === '') {
      const last = blocks[blocks.length - 1]
      if (last?.kind === 'inline' && last.lines.length) {
        blocks.push({ kind: 'inline', lines: [] })
      }
      continue
    }
    const last = blocks[blocks.length - 1]
    if (last?.kind === 'inline' && last.lines.length) {
      last.lines.push(line)
    } else {
      blocks.push({ kind: 'inline', lines: [line] })
    }
  }
  return blocks
}

function renderBlocks(lines: string[]): string {
  const out: string[] = []
  for (const block of groupBlocks(lines)) {
    if (block.kind === 'fence') {
      out.push(`<pre class="preview-md-code"><code>${escapeHtml(block.content)}</code></pre>`)
      continue
    }
    if (block.kind === 'quote') {
      out.push(`<blockquote class="preview-md-quote">${renderBlocks(block.lines)}</blockquote>`)
      continue
    }
    if (block.kind === 'list') {
      const tag = block.ordered ? 'ol' : 'ul'
      out.push(
        `<${tag} class="preview-md-list">${block.items.map((item) => `<li>${renderInline(item)}</li>`).join('')}</${tag}>`,
      )
      continue
    }
    if (!block.lines.length) continue
    const sole = block.lines.length === 1 ? block.lines[0] ?? '' : ''
    const heading = /^(#{1,6}) (.*)$/.exec(sole)
    if (heading) {
      const level = (heading[1] ?? '#').length
      out.push(`<h${level} class="preview-md-h">${renderInline(heading[2] ?? '')}</h${level}>`)
      continue
    }
    if (/^ {0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/.test(sole)) {
      out.push('<hr class="preview-md-hr">')
      continue
    }
    out.push(`<p class="preview-md-p">${block.lines.map(renderInline).join('<br>')}</p>`)
  }
  return out.join('\n')
}

function renderMarkdown(text: string): string {
  return renderBlocks(text.replace(/\r\n?/g, '\n').replace(/\u0000/g, '').split('\n'))
}

export function MarkdownPreview({
  text,
  onRenderError,
}: {
  text: string
  onRenderError?: () => void
}) {
  const tooLarge = text.length > RENDER_INLINE_MAX_CHARS
  const parsed = useMemo<{ html: string; failed: boolean }>(() => {
    if (tooLarge) return { html: '', failed: false }
    try {
      return { html: renderMarkdown(text), failed: false }
    } catch {
      return { html: '', failed: true }
    }
  }, [text, tooLarge])

  useEffect(() => {
    if (parsed.failed) onRenderError?.()
  }, [parsed.failed, onRenderError])

  if (parsed.failed || tooLarge) {
    return (
      <div className="preview-md-render" data-test="md-render">
        <pre className="preview-text">{text}</pre>
      </div>
    )
  }

  return (
    <div
      className="preview-md-render"
      data-test="md-render"
      onClick={(event) => {
        const target = event.target
        if (!(target instanceof Element)) return
        const anchor = target.closest('a[href]')
        if (!anchor) return
        const href = anchor.getAttribute('href') ?? ''
        if (/^https?:/i.test(href)) {
          event.preventDefault()
          void openExternalLink(href)
        }
      }}
    >
      <div className="preview-md-body" dangerouslySetInnerHTML={{ __html: parsed.html }} />
    </div>
  )
}

/**
 * 双语对照正文（段落对照 / 沉浸式翻译风格）
 *
 * 目标：原文全部保留，每个原文块后面紧跟对应的译文块。译文由后端翻译服务返回，
 * 这里只负责把两份内容按文档顺序配对；对不上时退化为「原文 + 整段译文」，
 * 绝不丢原文。
 *
 * HTML 邮件的配对规则：
 * - 用 <template> 解析（惰性文档片段，不会发起请求）；
 * - 按选择器收集「最内层」可翻译块：自身 textContent 非空，且没有带文本的同类后代，
 *   这样拿到的是段落/单元格/标题等真正的文本块，而不是层层包裹的容器；
 * - 两侧数量一致时，把译文块克隆到对应原文块之后，加 class / lang / dir；
 * - 数量不一致（或为 0）时，原文原样渲染，译文整段放在分隔线之后。
 *
 * 安全：译文 HTML 必须先经过与原文相同的清洗（prepareMailBody），
 * 纯文本路径一律用 React 文本节点渲染，不碰 dangerouslySetInnerHTML。
 */
import { Fragment, useMemo } from 'react'
import type { MouseEvent, RefObject } from 'react'
import { adaptForDark, prepareMailBody } from '../../lib/html'
import type { MessageTranslation } from '../../lib/rpc/ai'

/** 可作为段落配对的最内层块元素 */
const BLOCK_SELECTOR = 'p, div, li, blockquote, td, th, h1, h2, h3, h4, h5, h6, pre'

/** 节点是否带有可读文本 */
function hasText(element: Element): boolean {
  return Boolean(element.textContent && element.textContent.trim())
}

/**
 * 文档顺序收集最内层可翻译块。
 * 只保留自身有文本、且没有「带文本的同类后代」的元素，避免把外层容器
 * 和其内部段落重复计数。
 */
export function collectTranslatableBlocks(root: ParentNode): Element[] {
  return Array.from(root.querySelectorAll(BLOCK_SELECTOR)).filter((element) => {
    if (!hasText(element)) return false
    for (const nested of Array.from(element.querySelectorAll(BLOCK_SELECTOR))) {
      if (hasText(nested)) return false
    }
    return true
  })
}

/** 纯文本 → 转义后的段落 HTML（只在译文缺少 HTML 时兜底使用） */
function textToParagraphHtml(text: string | null | undefined): string {
  if (!text) return ''
  const normalized = text.replace(/\r\n?/g, '\n').trim()
  if (!normalized) return ''
  return normalized
    .split(/\n{2,}/)
    .map((block) => `<p>${escapeHtml(block).replace(/\n/g, '<br>')}</p>`)
    .join('')
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function escapeAttribute(value: string): string {
  return escapeHtml(value)
}

export interface BilingualHtmlOptions {
  /** 目标语言（primary subtag 或完整 tag） */
  target: string
  rightToLeft: boolean
}

export interface BilingualHtmlResult {
  /** 可安全赋给 innerHTML 的对照 HTML */
  html: string
  /** 是否按块配对成功；false 表示走了整段回退布局 */
  paired: boolean
}

/**
 * 生成 HTML 双语对照。
 * @param originalHtml 已清洗（必要时已深色适配）的原文 HTML
 * @param translatedHtml 已清洗（必要时已深色适配）的译文 HTML
 */
export function buildBilingualHtml(
  originalHtml: string,
  translatedHtml: string,
  options: BilingualHtmlOptions,
): BilingualHtmlResult {
  const originalTemplate = document.createElement('template')
  originalTemplate.innerHTML = originalHtml
  const translatedTemplate = document.createElement('template')
  translatedTemplate.innerHTML = translatedHtml

  const originalBlocks = collectTranslatableBlocks(originalTemplate.content)
  const translatedBlocks = collectTranslatableBlocks(translatedTemplate.content)

  // 只按相同标签配对：<p>/<li>/<td> 与原文块一一对应时才逐段插入，
  // 否则（服务重排结构）退回全文对照，避免把 <p> 塞进 <tr> 之类的非法位置。
  const pairable =
    originalBlocks.length > 0 &&
    originalBlocks.length === translatedBlocks.length &&
    originalBlocks.every((original, index) => original.tagName === translatedBlocks[index].tagName)
  if (pairable) {
    originalBlocks.forEach((original, index) => {
      const clone = translatedBlocks[index].cloneNode(true) as Element
      clone.classList.add('mail-bilingual-block')
      if (options.target) clone.setAttribute('lang', options.target)
      if (options.rightToLeft) clone.setAttribute('dir', 'rtl')
      // 译文来自另一份文档，id 与原文重复会破坏锚点/样式，统一摘掉
      clone.removeAttribute('id')
      for (const withId of Array.from(clone.querySelectorAll('[id]'))) {
        withId.removeAttribute('id')
      }
      original.parentNode?.insertBefore(clone, original.nextSibling)
    })
    return { html: originalTemplate.innerHTML, paired: true }
  }

  // 回退：原文保持原样，译文整段接在分隔线之后
  const attrs = ['class="mail-bilingual-full"']
  if (options.target) attrs.push(`lang="${escapeAttribute(options.target)}"`)
  if (options.rightToLeft) attrs.push('dir="rtl"')
  const translated = translatedHtml.trim() ? translatedHtml : ''
  return {
    html: `${originalHtml}<div ${attrs.join(' ')}>${translated}</div>`,
    paired: false,
  }
}

/** 纯文本按空行分段（与 TextBody 的切分保持一致） */
export function splitTextParagraphs(text: string): string[] {
  const normalized = text.replace(/\r\n?/g, '\n').trim()
  return normalized ? normalized.split(/\n{2,}/) : []
}

/** 与 TextBody 相同的段内渲染：保留换行与引用符 */
function renderLines(block: string) {
  const lines = block.split('\n')
  return lines.map((line, lineIndex) => (
    <span key={lineIndex} className={line.startsWith('>') ? 'mail-text-quote' : undefined}>
      {line}
      {lineIndex < lines.length - 1 ? <br /> : null}
    </span>
  ))
}

export interface BilingualTextBodyProps {
  text: string
  translation: MessageTranslation
  target: string
  rightToLeft: boolean
}

/**
 * 纯文本双语对照：段落数一致时逐段穿插，否则原文在前、整段译文在后。
 * 全程用 React 文本节点，不注入 HTML。
 */
export function BilingualTextBody({ text, translation, target, rightToLeft }: BilingualTextBodyProps) {
  const originalBlocks = useMemo(() => splitTextParagraphs(text), [text])
  const translatedBlocks = useMemo(
    () => splitTextParagraphs(translation.text ?? ''),
    [translation.text],
  )
  const paired = originalBlocks.length > 0 && originalBlocks.length === translatedBlocks.length
  const translatedAttrs = {
    lang: target || undefined,
    dir: rightToLeft ? ('rtl' as const) : undefined,
  }

  if (paired) {
    return (
      <div className="mail-text-prose">
        {originalBlocks.map((block, index) => (
          <Fragment key={index}>
            <p>{renderLines(block)}</p>
            <p className="mail-bilingual-block" {...translatedAttrs}>
              {renderLines(translatedBlocks[index])}
            </p>
          </Fragment>
        ))}
      </div>
    )
  }

  return (
    <div className="mail-text-prose">
      {originalBlocks.map((block, index) => (
        <p key={index}>{renderLines(block)}</p>
      ))}
      {translatedBlocks.length > 0 && (
        <div className="mail-bilingual-full" {...translatedAttrs}>
          {translatedBlocks.map((block, index) => (
            <p key={index}>{renderLines(block)}</p>
          ))}
        </div>
      )}
    </div>
  )
}

export interface BilingualBodyProps {
  /** 已清洗的原文 HTML（MessageBody 里的 html） */
  html: string
  /** 原文纯文本（showHtml=false 时使用） */
  text: string | null
  translation: MessageTranslation
  /** true 渲染 HTML 对照；false 渲染纯文本段落对照 */
  showHtml: boolean
  /** 原文是否已套用深色适配（isDark && !darkSafe） */
  isDark: boolean
  darkSafe: boolean
  /** 目标语言（通常取 translation.target） */
  target: string
  rightToLeft: boolean
  /** HTML 容器类名（复用 mail-html / reader-mode / dark-safe） */
  className?: string
  bodyRef?: RefObject<HTMLDivElement | null>
  onClickBody?: (event: MouseEvent<HTMLDivElement>) => void
}

/**
 * 读取译文 HTML：优先用服务返回的 html；缺失时把纯文本译文转成安全段落。
 * 然后按与原文完全一致的方式清洗，并预挂远程资源占位。
 */
function prepareTranslatedHtml(translation: MessageTranslation, isDark: boolean, darkSafe: boolean): string {
  const source =
    translation.html && translation.html.trim()
      ? translation.html
      : textToParagraphHtml(translation.text)
  if (!source.trim()) return ''
  const clean = prepareMailBody(source, isDark && !darkSafe).html
  return isDark && !darkSafe ? adaptForDark(clean) : clean
}

export function BilingualBody({
  html,
  text,
  translation,
  showHtml,
  isDark,
  darkSafe,
  target,
  rightToLeft,
  className,
  bodyRef,
  onClickBody,
}: BilingualBodyProps) {
  const interleaved = useMemo(() => {
    if (!showHtml) return ''
    const translated = prepareTranslatedHtml(translation, isDark, darkSafe)
    if (!translated) return html
    return buildBilingualHtml(html, translated, { target, rightToLeft }).html
  }, [showHtml, html, translation, isDark, darkSafe, target, rightToLeft])

  if (!showHtml) {
    return (
      <BilingualTextBody
        text={text ?? ''}
        translation={translation}
        target={target}
        rightToLeft={rightToLeft}
      />
    )
  }

  return (
    <div
      className={className}
      ref={bodyRef}
      onClick={onClickBody}
      dangerouslySetInnerHTML={{ __html: interleaved }}
    />
  )
}

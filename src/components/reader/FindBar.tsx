/**
 * 会话内查找条（B7）：对已渲染的 reader DOM 文本节点做 mark 高亮与计数导航。
 *
 * 约束：只在渲染容器上叠加 <mark>，不触碰 html.ts 的清洗逻辑；每次搜索前
 * 清空上一轮标记再重建，容器内容由 React 管理（dangerouslySetInnerHTML），
 * 拆分文本节点是安全的——React 不 diff 内层节点，会话切换时整树重建。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, RefObject } from 'react'
import { ChevronDown, ChevronUp, X } from 'lucide-react'
import { t } from '../../lib/i18n'
import { useUI } from '../../stores/ui'

const MARK_CLASS = 'reader-find-mark'
const CURRENT_CLASS = 'reader-find-current'
/** 输入防抖 */
const SEARCH_DEBOUNCE = 160

/** 收集容器里参与匹配的文本节点（跳过 script/style 与已有 mark） */
function collectTextNodes(root: HTMLElement): Text[] {
  const nodes: Text[] = []
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = (node as Text).parentElement
      if (!parent || parent.closest('script, style, mark')) return NodeFilter.FILTER_REJECT
      return NodeFilter.FILTER_ACCEPT
    },
  })
  while (walker.nextNode()) nodes.push(walker.currentNode as Text)
  return nodes
}

/** 拆掉上一轮的所有 mark（还原为文本并合并相邻节点） */
export function clearFindMarks(root: HTMLElement) {
  const parents = new Set<Node>()
  root.querySelectorAll(`mark.${MARK_CLASS}`).forEach((mark) => {
    const parent = mark.parentNode
    if (!parent) return
    parents.add(parent)
    parent.replaceChild(document.createTextNode(mark.textContent ?? ''), mark)
  })
  parents.forEach((parent) => parent.normalize())
}

/** 把 query 的所有出现位置包进 mark，返回 mark 列表（文档顺序） */
function applyFindMarks(root: HTMLElement, query: string): HTMLElement[] {
  const needle = query.toLowerCase()
  if (!needle) return []
  const marks: HTMLElement[] = []
  for (const node of collectTextNodes(root)) {
    let current: Text | null = node
    while (current) {
      const value = current.nodeValue ?? ''
      const at = value.toLowerCase().indexOf(needle)
      if (at < 0) break
      let hit: Text = current
      if (at > 0) hit = current.splitText(at)
      const tail: Text = hit.splitText(needle.length)
      const mark = document.createElement('mark')
      mark.className = MARK_CLASS
      hit.parentNode?.insertBefore(mark, hit)
      mark.appendChild(hit)
      marks.push(mark)
      current = tail
    }
  }
  return marks
}

export function FindBar({
  containerRef,
  resetKey,
  onClose,
}: {
  containerRef: RefObject<HTMLElement | null>
  /** 会话/消息切换时变化，触发重搜 */
  resetKey: string
  onClose: () => void
}) {
  const locale = useUI((state) => state.locale)
  const [query, setQuery] = useState('')
  const [total, setTotal] = useState(0)
  const [current, setCurrent] = useState(0)
  const marksRef = useRef<HTMLElement[]>([])
  const inputRef = useRef<HTMLInputElement | null>(null)

  const focusMark = useCallback((marks: HTMLElement[], index: number) => {
    marks.forEach((mark, position) => {
      mark.classList.toggle(CURRENT_CLASS, position === index)
    })
    marks[index]?.scrollIntoView({ block: 'center' })
  }, [])

  const runSearch = useCallback(
    (needle: string) => {
      const root = containerRef.current
      if (!root) return
      clearFindMarks(root)
      marksRef.current = []
      if (!needle.trim()) {
        setTotal(0)
        setCurrent(0)
        return
      }
      const marks = applyFindMarks(root, needle)
      marksRef.current = marks
      setTotal(marks.length)
      setCurrent(marks.length ? 1 : 0)
      if (marks.length) focusMark(marks, 0)
    },
    [containerRef, focusMark],
  )

  // 输入防抖搜索
  useEffect(() => {
    const timer = window.setTimeout(() => runSearch(query), SEARCH_DEBOUNCE)
    return () => window.clearTimeout(timer)
  }, [query, runSearch])

  // 会话/消息切换：React 重建正文后重搜（保持当前词）
  useEffect(() => {
    if (query.trim()) runSearch(query)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resetKey, runSearch])

  // 卸载时清掉残留 mark
  useEffect(() => {
    const root = containerRef.current
    return () => {
      if (root) clearFindMarks(root)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const step = (delta: number) => {
    const marks = marksRef.current
    if (!marks.length) return
    const next = (current - 1 + delta + marks.length) % marks.length
    setCurrent(next + 1)
    focusMark(marks, next)
  }

  const onKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') {
      event.preventDefault()
      step(event.shiftKey ? -1 : 1)
    } else if (event.key === 'Escape') {
      event.preventDefault()
      // 阻止冒泡：全局 Esc 会关闭整个会话，这里只收起查找条。
      event.stopPropagation()
      onClose()
    }
  }

  return (
    <div className="reader-find-bar" role="search">
      <input
        ref={inputRef}
        className="reader-find-input"
        type="text"
        autoFocus
        value={query}
        placeholder={t(locale, 'reader.findPlaceholder')}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={onKeyDown}
        aria-label={t(locale, 'reader.find')}
      />
      <span className={`reader-find-count ${total ? '' : 'empty'}`}>
        {query.trim()
          ? total
            ? t(locale, 'reader.findCount', { current, total })
            : t(locale, 'reader.findNoResults')
          : ''}
      </span>
      <button
        className="icon-btn"
        title={t(locale, 'reader.findPrev')}
        disabled={!total}
        onClick={() => step(-1)}
      >
        <ChevronUp size={15} />
      </button>
      <button
        className="icon-btn"
        title={t(locale, 'reader.findNext')}
        disabled={!total}
        onClick={() => step(1)}
      >
        <ChevronDown size={15} />
      </button>
      <button className="icon-btn" title={t(locale, 'action.close')} onClick={onClose}>
        <X size={15} />
      </button>
    </div>
  )
}

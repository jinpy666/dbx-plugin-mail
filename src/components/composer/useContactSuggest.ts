/**
 * 撰写器收件人自动补全 hook（B9）。
 *
 * 对 To/Cc 输入框的末段 token 做防抖补全：有发件账户时走
 * `contact/autocomplete`（core `list_contacts` 前缀补全，账户范围），
 * 否则走 `contact/suggest`（按互动频率排名，全账户）。
 * 自包含，不改 Composer.tsx——接线 patch 见批次报告。
 */
import { useEffect, useState } from 'react'
import {
  contactAutocomplete,
  contactSuggest,
  type ContactSuggestion,
} from '../../lib/rpc/contacts'

const DEBOUNCE_MS = 200
const MAX_ITEMS = 8

/** 取输入框里正在输入的末段（逗号/分号之后） */
function activeToken(text: string): string {
  const lastSeparator = Math.max(text.lastIndexOf(','), text.lastIndexOf(';'))
  return text.slice(lastSeparator + 1).trim()
}

/** 选中候选后生成新输入框文本：末段替换为 `email, ` */
export function insertSuggestion(text: string, email: string): string {
  const lastSeparator = Math.max(text.lastIndexOf(','), text.lastIndexOf(';'))
  const head = text.slice(0, lastSeparator + 1)
  return `${head}${head && !head.endsWith(' ') ? ' ' : ''}${email}, `
}

export function useContactSuggest(text: string, accountId?: number) {
  const [items, setItems] = useState<ContactSuggestion[]>([])
  const [open, setOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const [activeIndex, setActiveIndex] = useState(0)

  const token = activeToken(text)
  const tokenKey = token.toLowerCase()

  useEffect(() => {
    if (!tokenKey) {
      setOpen(false)
      setItems([])
      return
    }
    let cancelled = false
    setLoading(true)
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const result =
            accountId && accountId > 0
              ? await contactAutocomplete(token, accountId, MAX_ITEMS)
              : await contactSuggest(token, MAX_ITEMS)
          if (cancelled) return
          setItems(result.items)
          setOpen(result.items.length > 0)
          setActiveIndex(0)
        } catch {
          if (!cancelled) {
            setOpen(false)
            setItems([])
          }
        } finally {
          if (!cancelled) setLoading(false)
        }
      })()
    }, DEBOUNCE_MS)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [tokenKey, accountId])

  const close = () => setOpen(false)

  /**
   * 键盘导航（补全面板打开时消费 ArrowUp/Down/Enter/Esc）。
   * Enter 命中候选时回调 `onPick`，由调用方写回收件人输入框。
   */
  const onKeyDown = (
    event: React.KeyboardEvent<HTMLInputElement>,
    onPick?: (email: string) => void,
  ): boolean => {
    if (!open || !items.length) return false
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      setActiveIndex((index) => (index + 1) % items.length)
      return true
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      setActiveIndex((index) => (index - 1 + items.length) % items.length)
      return true
    }
    if (event.key === 'Enter') {
      const picked = items[activeIndex]
      if (picked) {
        event.preventDefault()
        setOpen(false)
        onPick?.(picked.email)
        return true
      }
    }
    if (event.key === 'Escape') {
      setOpen(false)
      return true
    }
    return false
  }

  return {
    items,
    open,
    loading,
    activeIndex,
    setActiveIndex,
    close,
    onKeyDown,
  }
}

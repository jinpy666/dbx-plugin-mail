/**
 * 撰写器联系人补全浮层（对标上游 composer-contact-menu.slint）。
 *
 * 显示 `useContactSuggest` 的候选（姓名 + 邮箱 + 互动热度），由 Composer
 * 接线 patch 挂到收件人输入框下（不直接改 Composer.tsx）。
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { t } from '../../lib/i18n'
import type { ContactSuggestion } from '../../lib/rpc/contacts'

interface Props {
  locale: string
  items: ContactSuggestion[]
  activeIndex: number
  /** 收件人输入框元素，浮层贴其下方定位 */
  anchor: HTMLElement | null
  onSelect: (suggestion: ContactSuggestion) => void
  onHover: (index: number) => void
}

interface Position {
  left: number
  top: number
  width: number
}

export function ComposerContactMenu({ locale, items, activeIndex, anchor, onSelect, onHover }: Props) {
  const [position, setPosition] = useState<Position | null>(null)
  const nodeRef = useRef<HTMLDivElement | null>(null)

  useLayoutEffect(() => {
    if (!anchor) {
      setPosition(null)
      return
    }
    const update = () => {
      const rect = anchor.getBoundingClientRect()
      setPosition({
        left: rect.left,
        top: rect.bottom + 4,
        width: Math.max(rect.width, 260),
      })
    }
    update()
    window.addEventListener('resize', update)
    window.addEventListener('scroll', update, true)
    return () => {
      window.removeEventListener('resize', update)
      window.removeEventListener('scroll', update, true)
    }
  }, [anchor, items.length])

  // 活动项滚进可视区
  useEffect(() => {
    const node = nodeRef.current?.children[activeIndex]
    node?.scrollIntoView({ block: 'nearest' })
  }, [activeIndex])

  if (!position || !items.length) return null

  return (
    <div
      ref={nodeRef}
      className="cmp-contact-menu"
      style={{ position: 'fixed', left: position.left, top: position.top, width: position.width }}
      data-testid="composer-contact-menu"
    >
      {items.map((item, index) => (
        <button
          key={`${item.email}-${index}`}
          type="button"
          className={`cmp-contact-menu-item${index === activeIndex ? ' active' : ''}`}
          onMouseEnter={() => onHover(index)}
          onMouseDown={(event) => {
            // mousedown 抢在输入框 blur 之前完成选择
            event.preventDefault()
            onSelect(item)
          }}
        >
          <span className="cmp-contact-menu-name">{item.name || item.email}</span>
          <span className="cmp-contact-menu-email">{item.email}</span>
          {item.interactions > 0 && (
            <span className="cmp-contact-menu-heat">{t(locale, 'contacts.interactions', { count: item.interactions })}</span>
          )}
        </button>
      ))}
    </div>
  )
}

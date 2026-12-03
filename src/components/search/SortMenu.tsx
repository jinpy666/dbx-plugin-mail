/**
 * 列表排序菜单（B3）：最新 / 最早。
 *
 * 状态由调用方持有（stores/searchPrefs 按范围记忆），本组件只负责选择。
 */
import { useEffect, useRef, useState } from 'react'
import { ArrowDownUp, Check } from 'lucide-react'
import { t } from '../../lib/i18n'
import { useUI } from '../../stores/ui'
import type { ListSortOrder } from '../../stores/searchPrefs'

const OPTIONS: Array<{ value: ListSortOrder; label: string }> = [
  { value: 'newest', label: 'search.sort.newest' },
  { value: 'oldest', label: 'search.sort.oldest' },
]

export function SortMenu({
  value,
  onChange,
}: {
  value: ListSortOrder
  onChange: (order: ListSortOrder) => void
}) {
  const locale = useUI((state) => state.locale)
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!open) return
    const onDown = (event: MouseEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [open])

  return (
    <div className="sort-menu" ref={ref}>
      <button
        type="button"
        className="sort-menu-btn"
        title={t(locale, value === 'oldest' ? 'search.sort.oldest' : 'search.sort.newest')}
        aria-label={t(locale, value === 'oldest' ? 'search.sort.oldest' : 'search.sort.newest')}
        onClick={() => setOpen((prev) => !prev)}
      >
        <ArrowDownUp size={14} />
        <span>{t(locale, value === 'oldest' ? 'search.sort.oldest' : 'search.sort.newest')}</span>
      </button>
      {open && (
        <div className="sort-menu-pop" role="menu">
          {OPTIONS.map((option) => (
            <button
              key={option.value}
              type="button"
              role="menuitemradio"
              aria-checked={value === option.value}
              className={`sort-menu-item ${value === option.value ? 'active' : ''}`}
              onClick={() => {
                setOpen(false)
                onChange(option.value)
              }}
            >
              <span className="sort-menu-check">
                {value === option.value && <Check size={12} />}
              </span>
              {t(locale, option.label)}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

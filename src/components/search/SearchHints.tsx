/**
 * 搜索提示面板（B3）：全部操作符速查。
 *
 * 入口：搜索框旁的问号按钮（ThreadList）与工具栏菜单；`open` 时覆盖显示，
 * 点背景或关闭按钮退出。
 */
import { HelpCircle, X } from 'lucide-react'
import { t } from '../../lib/i18n'
import { useUI } from '../../stores/ui'

const HINT_KEYS = [
  'search.hints.text',
  'search.hints.prefix',
  'search.hints.from',
  'search.hints.to',
  'search.hints.subject',
  'search.hints.flag',
  'search.hints.attachment',
  'search.hints.filename',
  'search.hints.in',
  'search.hints.date',
  'search.hints.age',
  'search.hints.size',
  'search.hints.or',
  'search.hints.negate',
] as const

export function SearchHintsOpenButton({ onOpen }: { onOpen: () => void }) {
  const locale = useUI((state) => state.locale)
  return (
    <button
      type="button"
      className="search-hints-btn"
      title={t(locale, 'search.hints.open')}
      aria-label={t(locale, 'search.hints.open')}
      onClick={onOpen}
    >
      <HelpCircle size={14} />
    </button>
  )
}

export function SearchHints({ open, onClose }: { open: boolean; onClose: () => void }) {
  const locale = useUI((state) => state.locale)
  if (!open) return null
  return (
    <div className="search-hints-overlay" onClick={onClose}>
      <div
        className="search-hints-panel"
        role="dialog"
        aria-label={t(locale, 'search.hints.title')}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="search-hints-head">
          <span>{t(locale, 'search.hints.title')}</span>
          <button type="button" className="search-hints-close" onClick={onClose} aria-label={t(locale, 'search.hints.open')}>
            <X size={14} />
          </button>
        </div>
        <ul className="search-hints-list">
          {HINT_KEYS.map((key) => (
            <li key={key}>{t(locale, key)}</li>
          ))}
        </ul>
        <div className="search-hints-foot">{t(locale, 'search.opsHint')}</div>
      </div>
    </div>
  )
}

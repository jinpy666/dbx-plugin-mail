/**
 * 侧栏「联系人」导航行（顶层视图切换）。
 * 由 nav/viewsSections.tsx 注册（contacts.nav 入口 patch，见批次报告）。
 */
import { Users } from 'lucide-react'
import { t } from '../../lib/i18n'
import { useUI } from '../../stores/ui'

export function ContactsNavEntry() {
  const locale = useUI((state) => state.locale)
  const view = useUI((state) => state.view)
  const setView = useUI((state) => state.setView)

  return (
    <button
      type="button"
      className={`nav-row${view === 'contacts' ? ' active' : ''}`}
      data-testid="nav-contacts"
      onClick={() => setView('contacts')}
    >
      <span className="nav-icon">
        <Users size={15} />
      </span>
      <span className="nav-text">{t(locale, 'contacts.nav')}</span>
    </button>
  )
}

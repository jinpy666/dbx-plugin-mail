/** 顶层视图入口（B8/B9 注册；B11 后续加文件入口）。 */
import { t } from '../../lib/i18n'
import { useUI } from '../../stores/ui'
import { ContactsNavEntry } from '../contacts/navEntry'
import type { NavSection } from './extraSections'

export const viewsNavSections: NavSection[] = [
  { id: 'contacts', render: () => <ContactsNavEntry /> },
  {
    id: 'files',
    render: () => (
      <button
        className="nav-row"
        data-testid="nav-files"
        onClick={() => useUI.getState().setView('files')}
      >
        <span className="nav-icon">📁</span>
        <span className="nav-text">{t(useUI((state) => state.locale), 'files.title')}</span>
      </button>
    ),
  },
  {
    id: 'calendar',
    render: () => (
      <button
        className="nav-row"
        data-testid="nav-calendar"
        onClick={() => useUI.getState().setView('calendar')}
      >
        <span className="nav-icon">📅</span>
        <span className="nav-text">{t(useUI((state) => state.locale), 'calendar.title')}</span>
      </button>
    ),
  },
]

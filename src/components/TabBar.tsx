import { ChevronDown, Inbox, Mail, Plus, X } from 'lucide-react'
import { t } from '../lib/i18n'
import { useMail } from '../stores/mail'
import { useTabs, type TabItem } from '../stores/tabs'
import { scopeTitle } from './ThreadList'
import { activeProfile, useUI } from '../stores/ui'
import { openNewMessage } from '../stores/composer'

/**
 * 窗口顶栏：左侧 Profile（工作区）选择 + 中间会话标签 + 右侧新邮件。
 *
 * 对齐 flectar 的 top-bar 形态：标签条横跨整个窗口，位于侧栏/列表/阅读区
 * 之上；标签仍只是「会话快捷方式」，点击走 useMail.openThread，中键 / ×
 * 关闭，关闭当前标签后自动打开相邻标签。
 */
export function TopBar() {
  const tabs = useTabs((state) => state.tabs)
  const activeKey = useTabs((state) => state.activeKey)
  const locale = useUI((state) => state.locale)
  const profile = useUI((state) => activeProfile(state))
  const openDialog = useUI((state) => state.openDialog)
  const scopeLabel = scopeTitle(useMail((state) => state.scope), locale)
  const homeActive = !useMail((state) => state.thread)

  const activate = (tab: TabItem) => {
    if (tab.key === activeKey) return
    useTabs.getState().activate(tab.key)
    void useMail.getState().openThread(tab.thread)
  }

  const close = (key: string) => {
    const { next } = useTabs.getState().close(key)
    const mail = useMail.getState()
    if (next) void mail.openThread(next)
    else mail.closeThread()
  }

  return (
    <header className="top-strip">
      <button
        className="workspace-pill"
        title={t(locale, 'profile.title')}
        onClick={() => openDialog('settings')}
      >
        <span className="workspace-avatar">
          <Mail size={13} />
        </span>
        <span className="workspace-name">{profile?.name || t(locale, 'profile.allAccounts')}</span>
        <ChevronDown size={12} className="workspace-chevron" />
      </button>

      <div className="tab-bar" role="tablist" aria-label={t(locale, 'tab.open')}>
        <button
          className={`tab-item home ${homeActive ? 'active' : ''}`}
          onClick={() => {
            useMail.getState().closeThread()
            useTabs.setState({ activeKey: '' })
          }}
        >
          <span className="tab-icon">
            <Inbox size={13} />
          </span>
          <span className="tab-title">{scopeLabel}</span>
        </button>
        {tabs.map((tab) => {
          const subject = tab.thread.subject || t(locale, 'misc.noSubject')
          const active = tab.key === activeKey
          return (
            <div
              key={tab.key}
              role="tab"
              tabIndex={0}
              aria-selected={active}
              className={`tab-item ${active ? 'active' : ''}`}
              title={subject}
              onClick={() => activate(tab)}
              onAuxClick={(event) => {
                if (event.button === 1) {
                  event.preventDefault()
                  close(tab.key)
                }
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault()
                  activate(tab)
                }
              }}
            >
              <span className="tab-icon">
                <Mail size={13} />
              </span>
              <span className="tab-title">{subject}</span>
              <button
                className="tab-close"
                title={t(locale, 'tab.close')}
                onClick={(event) => {
                  event.stopPropagation()
                  close(tab.key)
                }}
              >
                <X size={13} />
              </button>
            </div>
          )
        })}
      </div>

      <button
        className="tab-new"
        title={t(locale, 'action.compose')}
        onClick={() => openNewMessage()}
      >
        <Plus size={16} />
      </button>
    </header>
  )
}

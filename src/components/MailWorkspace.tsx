/**
 * 邮件工作区（B0 并发脚手架）：从 App.tsx 原样搬入的邮件域外壳。
 *
 * App 负责全局 effect / 弹层 / Toaster / 顶层视图路由；
 * 只有 view === 'mail' 时才渲染本组件。内容与搬出前逐字一致。
 */
import { useMemo } from 'react'
import { AlertTriangle, Mail, Plus, RefreshCw } from 'lucide-react'
import { t } from '../lib/i18n'
import { useMail } from '../stores/mail'
import { useUI } from '../stores/ui'
import { Sidebar } from './Sidebar'
import { ThreadList } from './ThreadList'
import { TopBar } from './TabBar'
import { Reader } from './Reader'

export function MailWorkspace({ booted }: { booted: boolean }) {
  const mail = useMail()
  const ui = useUI()

  const appClass = useMemo(() => {
    const classes = ['app']
    if (ui.sidebarHidden) classes.push('sidebar-hidden')
    if (ui.appearance === 'dark') classes.push('dark')
    if (ui.workspaceMode === 'minimal') classes.push('workspace-minimal')
    if (mail.thread) classes.push('mobile-reader')
    return classes.join(' ')
  }, [ui.sidebarHidden, ui.appearance, ui.workspaceMode, mail.thread])

  const needsAccount = booted && !mail.error && mail.accounts.length === 0

  return (
    <div className={appClass} data-workspace={ui.workspaceMode}>
      <TopBar />
      <Sidebar />
      {needsAccount ? (
        <Onboarding />
      ) : (
        <>
          <ThreadList />
          <div className="reader-shell">
            <Reader />
          </div>
        </>
      )}
    </div>
  )
}

function Onboarding() {
  const locale = useUI((state) => state.locale)
  const openDialog = useUI((state) => state.openDialog)
  const error = useMail((state) => state.error)
  const init = useMail((state) => state.init)

  return (
    <main className="reader-pane" style={{ gridColumn: '2 / -1', gridRow: 2 }}>
      <div className="placeholder">
        <div className="placeholder-inner" style={{ maxWidth: 400 }}>
          <div className="placeholder-art">{error ? <AlertTriangle size={26} /> : <Mail size={26} />}</div>
          <div className="placeholder-title">
            {error ? t(locale, 'app.noBackend') : t(locale, 'app.noAccountTitle')}
          </div>
          <div className="placeholder-desc">
            {error ? error : t(locale, 'app.noAccountDesc')}
          </div>
          <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
            {error ? (
              <button className="btn btn-primary" onClick={() => void init()}>
                <RefreshCw size={14} /> {t(locale, 'action.retry')}
              </button>
            ) : (
              <button className="btn btn-primary" onClick={() => openDialog('wizard')}>
                <Plus size={14} /> {t(locale, 'nav.addAccount')}
              </button>
            )}
          </div>
        </div>
      </div>
    </main>
  )
}

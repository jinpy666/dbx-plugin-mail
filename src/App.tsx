import { useEffect, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { Toaster } from 'sonner'
import { bridge, awaitHostReady, hostAppearance, watchHostAppearance, onHostInit, applyHostContext } from './lib/bridge'
import { subscribeHostEnvironment } from '../../shared/frontend/hostThemeRuntime'
import { t } from './lib/i18n'
import { useMail } from './stores/mail'
import { setWorkbenchTitle, onWorkbenchClose } from './lib/workbench'
import { useUI } from './stores/ui'
import { useTabs } from './stores/tabs'
import { openForward, openNewMessage, openReply } from './stores/composer'
import { scopeTitle } from './components/ThreadList'
import { MailWorkspace } from './components/MailWorkspace'
import { DomainView } from './components/views/registry'
import { ComposerLayer } from './components/Composer'
import { SettingsDialog } from './components/SettingsDialog'
import { AccountWizard } from './components/AccountWizard'
import { ShortcutsDialog } from './components/ShortcutsDialog'
import { DirPickerDialog } from './components/DirPicker'
// B5：应用内通知中心（右上铃铛，挂在顶栏区）与通用撤销条
import { NotificationCenter } from './components/notifications/NotificationCenter'
import { UndoBar } from './components/undo/UndoBar'

export default function App() {
  const mail = useMail()
  const ui = useUI()
  const [booted, setBooted] = useState(false)

  useEffect(() => {
    let cancelled = false
    // 先订阅宿主 init：context 经 postMessage 下发，可能晚于插件启动
    const offHostInit = onHostInit(() => {
      if (!cancelled) void useMail.getState().applyConnectionScope()
    })
    void (async () => {
      await awaitHostReady()
      if (cancelled) return
      // 宿主就绪后再读一次 theme.tokens：default 预设主色跟随宿主强调色（W7）
      useUI.getState().applyHostAccentTokens()
      // F1：bridge 注入时 locale 是硬编码 'en'，真实语言随 init 消息（晚于 iframe
      // 加载）才到达——awaitHostReady 返回后重读一次；env 事件只覆盖后续变化。
      useUI.getState().applyHostLocale()
      await useMail.getState().init()
      // init 里已读过一次 context；若宿主 init 尚未到达，onInit 回调兜底
      await useMail.getState().applyConnectionScope()
      setBooted(true)
    })()
    return () => {
      cancelled = true
      offHostInit()
    }
  }, [])

  // 外观：跟随宿主 / 系统 / 手动
  useEffect(() => {
    const stopHost = watchHostAppearance(applyAppearanceFromState)
    const media = window.matchMedia('(prefers-color-scheme: dark)')
    media.addEventListener('change', applyAppearanceFromState)
    return () => {
      stopHost()
      media.removeEventListener('change', applyAppearanceFromState)
    }
  }, [])

  // 手动主题切换 / 初次挂载：立即按当前设置应用一次（env 路径之外的常规入口）
  useEffect(() => {
    applyAppearanceFromState()
  }, [mail.settings.theme])

  // W7 宿主环境订阅：env 事件（locale/theme）混在后端事件流里推送。
  // 语言仅「跟随 DBX」模式生效；theme 推送刷新宿主强调色跟随与系统外观跟随
  // （幂等；html[data-dbx-theme] MutationObserver 保留，兜底不推 env 的老宿主）。
  // HARM-1：context 推送（reopen/连接作用域切换）→ applyHostContext 存最新
  // connectionId 并刷新 mail store 的连接作用域，与 ssh/files 兄弟插件一致。
  useEffect(() => {
    const host = bridge()
    if (!host) return
    // bridge 的 onEvent 收 unknown；公共运行时收结构化 env 形状——包一层适配。
    // context 通道：真桥是 onContext/onContextChange（ssh 同款），缺了回退 onInit。
    const hostWithContext = host as {
      onContext?: (listener: (context: unknown) => void) => () => void
      onContextChange?: (listener: (context: unknown) => void) => () => void
      onInit?: (listener: () => void) => () => void
    }
    const api = {
      onEvent: host.onEvent
        ? (listener: (event: { type?: unknown; locale?: unknown; theme?: unknown }) => void) =>
            host.onEvent!((event) => listener(event as { type?: unknown; locale?: unknown; theme?: unknown }))
        : undefined,
      onContext: (listener: (context: Record<string, unknown>) => void) => {
        const push = (context: unknown) => {
          applyHostContext(context)
          listener(context && typeof context === 'object' ? (context as Record<string, unknown>) : {})
        }
        if (typeof hostWithContext.onContext === 'function') return hostWithContext.onContext(push)
        if (typeof hostWithContext.onContextChange === 'function') return hostWithContext.onContextChange(push)
        // 老桥：init 消息即 context 到达（bridge.onInit 已解包，不重复传参）
        if (typeof hostWithContext.onInit === 'function') {
          return hostWithContext.onInit(() => {
            applyHostContext(null)
            const context = bridge()?.context
            listener(context && typeof context === 'object' ? (context as Record<string, unknown>) : {})
          })
        }
        return () => {}
      },
    }
    const off = subscribeHostEnvironment<{ appearance?: unknown }, { appearance?: unknown; tokens?: Record<string, string> }>(
      api,
      {
        onLocale: (raw) => useUI.getState().applyHostLocale(raw),
        onContext: () => {
          // HARM-1：宿主 reopen / 连接作用域切换后重新绑定邮箱账户
          void useMail.getState().applyConnectionScope()
        },
        onTheme: () => {
          useUI.getState().applyHostAccentTokens()
          applyAppearanceFromState()
        },
      },
    )
    return () => {
      off()
    }
  }, [])

  useEffect(() => {
    document.documentElement.dataset.density = mail.settings.density
    document.documentElement.lang = ui.locale
  }, [mail.settings.density, ui.locale])

  // 标签条跟随列表选中态：默认在当前标签内导航（flectar 语义），
  // 只有中键/Ctrl 点击等显式“新标签”入口才会额外插入标签。
  useEffect(() => {
    if (mail.thread) useTabs.getState().openInCurrent(mail.thread)
  }, [mail.thread?.threadId, mail.thread?.accountId])

  // 刷新后会话已关闭，但 sessionStorage 里还留着标签：不要假装它是激活态
  useEffect(() => {
    if (!useMail.getState().thread) useTabs.setState({ activeKey: '' })
  }, [])

  // 未读数写进标题（宿主内也能看到）
  useEffect(() => {
    const unread = mail.counts.inboxUnread
    document.title = unread > 0 ? `(${unread}) ${t(ui.locale, 'app.name')}` : t(ui.locale, 'app.name')
  }, [mail.counts.inboxUnread, ui.locale])

  // 后端事件（协议 v2）：没有 onEvent 能力时完全不订阅，也不做任何补轮询
  useEffect(() => {
    const api = bridge()
    if (!api || typeof api.onEvent !== 'function') return
    let off: undefined | (() => void)
    try {
      off = api.onEvent((event) => useMail.getState().handleHostEvent(event))
    } catch {
      off = undefined
    }
    return () => {
      try {
        off?.()
      } catch {
        /* 宿主卸载时忽略 */
      }
    }
  }, [])

  // 定时刷新发件箱与自动同步
  useEffect(() => {
    if (!booted || !mail.accounts.length) return
    const interval = window.setInterval(() => {
      if (mail.settings.syncInterval > 0 && !document.hidden) {
        void useMail.getState().sync()
      }
    }, Math.max(1, mail.settings.syncInterval) * 60_000)
    // W7：工作台关闭即停表（宿主 optional 能力，方法缺失时 no-op）
    const stopClose = onWorkbenchClose(() => window.clearInterval(interval))
    return () => {
      window.clearInterval(interval)
      stopClose()
    }
  }, [booted, mail.accounts.length, mail.settings.syncInterval])

  useEffect(() => {
    let gAt = 0
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      const typing =
        !!target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      const state = useMail.getState()
      const chrome = useUI.getState()

      if (event.key === 'Escape') {
        if (chrome.dialog) {
          chrome.closeDialog()
          return
        }
        if (chrome.dirPicker) {
          chrome.closeDirPicker(null)
          return
        }
        const composers = document.querySelectorAll('.composer')
        if (composers.length) return
        if (state.thread) state.closeThread()
        return
      }

      const mod = event.metaKey || event.ctrlKey

      // Cmd/Ctrl+K：聚焦搜索（浏览器默认会打开地址栏，必须拦截）
      if (mod && !event.altKey && (event.key === 'k' || event.key === 'K')) {
        if (typing) return
        event.preventDefault()
        window.dispatchEvent(new CustomEvent('mail:search'))
        return
      }

      // Cmd/Ctrl+W：关闭当前会话标签
      if (mod && !event.altKey && (event.key === 'w' || event.key === 'W')) {
        if (typing) return
        const activeKey = useTabs.getState().activeKey
        if (!activeKey && !state.thread) return
        event.preventDefault()
        if (activeKey) {
          const { next } = useTabs.getState().close(activeKey)
          if (next) void state.openThread(next)
          else state.closeThread()
        } else {
          state.closeThread()
        }
        return
      }

      if (typing || mod || event.altKey) return
      if (chrome.dialog || chrome.dirPicker) return

      // g 前缀跳转：g i 收件箱 / g s 星标 / g d 草稿 / g t 已发送
      if (gAt && Date.now() - gAt < 900) {
        gAt = 0
        const destinations: Record<string, { kind: 'all-inbox' | 'starred' | 'drafts' | 'sent' }> = {
          i: { kind: 'all-inbox' },
          s: { kind: 'starred' },
          d: { kind: 'drafts' },
          t: { kind: 'sent' },
        }
        const destination = destinations[event.key]
        if (destination) {
          event.preventDefault()
          state.setScope(destination)
          return
        }
      }
      if (event.key === 'g') {
        gAt = Date.now()
        return
      }
      gAt = 0

      switch (event.key) {
        case 'c':
          event.preventDefault()
          openNewMessage()
          break
        case 'r':
          if (state.detail) {
            event.preventDefault()
            openReply(state.detail)
          }
          break
        case 'a':
          if (state.detail) {
            event.preventDefault()
            openReply(state.detail, true)
          }
          break
        case 'f':
          if (state.detail) {
            event.preventDefault()
            openForward(state.detail)
          }
          break
        case 'j':
        case 'k': {
          event.preventDefault()
          const list = state.threads
          if (!list.length) return
          const index = list.findIndex(
            (item) => item.threadId === state.thread?.threadId && item.accountId === state.thread?.accountId,
          )
          const next = event.key === 'j' ? Math.min(list.length - 1, index + 1) : Math.max(0, index - 1)
          const target = list[index < 0 ? 0 : next]
          if (target) void state.openThread(target)
          break
        }
        case 'e':
          if (state.thread) {
            event.preventDefault()
            void state.archive([state.activeId ?? state.thread.latestId])
          }
          break
        case '#':
          if (state.thread) {
            event.preventDefault()
            void state.trash([state.activeId ?? state.thread.latestId])
          }
          break
        case 's':
          if (state.thread) {
            event.preventDefault()
            void state.setMessageFlag([state.activeId ?? state.thread.latestId], {
              flagged: !state.messages.some((message) => message.flagged),
            })
          }
          break
        case 'u':
          if (state.thread) {
            event.preventDefault()
            state.closeThread()
            useTabs.setState({ activeKey: '' })
          }
          break
        case 'U':
          if (state.activeId) {
            event.preventDefault()
            void state.setMessageFlag([state.activeId], { seen: false })
          }
          break
        case 'x': {
          const id = state.activeId ?? state.thread?.latestId
          if (id) {
            event.preventDefault()
            state.toggleCheck(id)
          }
          break
        }
        case '?':
          event.preventDefault()
          chrome.openDialog('shortcuts')
          break
        case '/':
          event.preventDefault()
          window.dispatchEvent(new CustomEvent('mail:search'))
          break
        default:
          break
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  // DBX 工作台标签页标题：打开的会话用主题，否则用当前范围 + 未读数。
  useEffect(() => {
    if (!bridge()) return
    if (mail.thread?.subject) {
      setWorkbenchTitle(mail.thread.subject)
      return
    }
    const label = scopeTitle(mail.scope, ui.locale)
    setWorkbenchTitle(mail.counts.inboxUnread > 0 ? `${label} (${mail.counts.inboxUnread})` : label)
  }, [mail.thread?.subject, mail.scope, mail.counts.inboxUnread, ui.locale])

  // 顶层视图路由（B0 并发脚手架）：view === 'mail' 渲染邮件工作区，
  // 其余视图交给 views/registry（当前注册表为空 → 占位卡片）。
  // 弹层 / Toaster / 全局 effect 与视图无关，保持在 App。
  return (
    <>
      {ui.view === 'mail' ? (
        <MailWorkspace booted={booted} />
      ) : (
        <div className="domain-shell">
          <div className="domain-top">
            <button
              className="btn btn-sm"
              data-testid="view-mail"
              onClick={() => useUI.getState().setView('mail')}
            >
              ← {t(ui.locale, 'app.name')}
            </button>
            <span className="domain-title">{t(ui.locale, ui.view === 'calendar' ? 'calendar.title' : ui.view === 'contacts' ? 'contacts.title' : 'workspace.full')}</span>
          </div>
          <DomainView view={ui.view} />
        </div>
      )}

      {/* B5：通知铃铛（fixed 定位落在顶栏右区）+ 撤销条（底部居中） */}
      {booted && <NotificationCenter />}
      <UndoBar />

      <ComposerLayer />
      {ui.dialog === 'settings' && <SettingsDialog />}
      {ui.dialog === 'wizard' && <AccountWizard />}
      {ui.dialog === 'shortcuts' && <ShortcutsDialog />}
      <DirPickerDialog />

      {!booted && (
        <div className="overlay" style={{ zIndex: 60 }}>
          <div style={{ display: 'grid', justifyItems: 'center', gap: 10, color: 'var(--ink-dim)' }}>
            <Loader2 size={22} className="spin" style={{ color: 'var(--accent)' }} />
            <span style={{ fontSize: 13 }}>{t(ui.locale, 'app.loading')}</span>
          </div>
        </div>
      )}

      <Toaster
        position="bottom-right"
        theme={ui.appearance}
        toastOptions={{
          style: {
            fontFamily: 'var(--font)',
            fontSize: '13px',
            borderRadius: '12px',
            background: 'var(--popover)',
            color: 'var(--ink)',
            border: '1px solid var(--border)',
          },
        }}
      />
    </>
  )
}

/** 解析实际外观：手动优先，其次宿主，最后系统偏好 */
function resolveAppearance(theme: string): 'light' | 'dark' {
  if (theme === 'light' || theme === 'dark') return theme
  if (bridge()) return hostAppearance()
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

/** 按最新 state 应用外观到 root（env 推送 / MutationObserver / 主题设置共用；幂等） */
function applyAppearanceFromState(): void {
  const appearance = resolveAppearance(useMail.getState().settings.theme)
  document.documentElement.dataset.theme = appearance
  useUI.getState().setAppearance(appearance)
}

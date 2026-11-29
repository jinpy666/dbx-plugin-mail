/**
 * 应用内通知中心（B5）：右上铃铛 + 下拉面板。
 *
 * 数据：`notify/list`（未读新邮件通知快照 + 消息已读状态）。刷新时机：
 * 挂载、面板打开、60 秒轮询、后端 `mail/updated` / `mail/new` 事件
 * （事件订阅直接走现有 bridge，不改 stores）。
 *
 * 交互（对标 features.md 的 New-mail notifications）：
 * - 未读 >3 条合并为一条摘要行（展开可看全部）；
 * - 单条「标为已读」（notify/read）/ 忽略（notify/dismiss）/ 全部已读；
 * - 点击条目跳转对应会话（mail store 现有 openThread 只读调用）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Bell, Check, CheckCheck, ChevronDown, ChevronUp, X } from 'lucide-react'
import { toast } from 'sonner'
import { t } from '../../lib/i18n'
import { bridge } from '../../lib/bridge'
import { onWorkbenchClose } from '../../lib/workbench'
import { notifyDismiss, notifyList, notifyRead } from '../../lib/rpc/feedback'
import type { NotifyItem } from '../../lib/rpc/feedback'
import { formatListTime } from '../../lib/format'
import { useMail } from '../../stores/mail'
import { useUI } from '../../stores/ui'
import '../../styles/feedback.css'

/** 轮询周期：60 秒（事件在位时事件先行，轮询兜底） */
const POLL_MS = 60_000
/** 未读超过这个条数就合并成一条摘要 */
const SUMMARY_THRESHOLD = 3

export function NotificationCenter() {
  const locale = useUI((state) => state.locale)
  const [open, setOpen] = useState(false)
  const [items, setItems] = useState<NotifyItem[]>([])
  const [unread, setUnread] = useState(0)
  const [expanded, setExpanded] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const wrapRef = useRef<HTMLDivElement | null>(null)

  const refresh = useCallback(async () => {
    try {
      const result = await notifyList()
      setItems(result.items ?? [])
      setUnread(result.unread ?? 0)
      setLoaded(true)
    } catch {
      /* legacy 引擎 -32004：铃铛仍在，面板显示空态 */
      setLoaded(true)
    }
  }, [])

  // 挂载 + 60 秒轮询（W7：工作台关闭时停表；宿主无 onClose 时 no-op）
  useEffect(() => {
    void refresh()
    const timer = window.setInterval(() => {
      if (!document.hidden) void refresh()
    }, POLL_MS)
    const stopClose = onWorkbenchClose(() => window.clearInterval(timer))
    return () => {
      window.clearInterval(timer)
      stopClose()
    }
  }, [refresh])

  // 后端事件：mail/new 与 mail/updated 都可能改变通知的新旧/已读状态
  useEffect(() => {
    const api = bridge()
    if (!api || typeof api.onEvent !== 'function') return
    let off: undefined | (() => void)
    try {
      off = api.onEvent((raw) => {
        const event = raw as { type?: unknown } | null
        const type = typeof event?.type === 'string' ? event.type : ''
        if (type === 'mail/new' || type === 'mail/updated') void refresh()
      })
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
  }, [refresh])

  // 点击面板外关闭
  useEffect(() => {
    if (!open) return
    const onDown = (event: globalThis.MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [open])

  // 打开面板时刷新一次
  useEffect(() => {
    if (open) {
      setExpanded(false)
      void refresh()
    }
  }, [open, refresh])

  const unreadItems = useMemo(() => items.filter((item) => !item.read && !item.withdrawn), [items])

  const openThreadFor = (item: NotifyItem) => {
    if (item.threadId == null) return
    const mail = useMail.getState()
    const account = mail.accounts.find((entry) => entry.id === item.accountId)
    void mail.openThread({
      threadId: String(item.threadId),
      subject: item.subject,
      snippet: '',
      date: item.date,
      fromName: item.sender,
      fromAddr: item.sender,
      toAddrs: [],
      accountId: item.accountId,
      accountEmail: account?.email ?? '',
      accountColor: account?.color ?? '',
      mailboxId: 0,
      mailboxRole: 'inbox',
      latestId: item.messageId ?? 0,
      count: 1,
      unread: item.read ? 0 : 1,
      flagged: false,
      hasAttachments: false,
      answered: false,
      participants: [{ name: item.sender, email: item.sender }],
      labelIds: [],
    })
    setOpen(false)
  }

  const markRead = async (item: NotifyItem) => {
    try {
      await notifyRead([item.id])
      void refresh()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    }
  }

  const markAllRead = async () => {
    const ids = unreadItems.map((item) => item.id)
    if (!ids.length) return
    try {
      await notifyRead(ids)
      void refresh()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    }
  }

  const dismissItem = async (item: NotifyItem) => {
    try {
      await notifyDismiss([item.id])
      void refresh()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    }
  }

  const aggregated = unreadItems.length > SUMMARY_THRESHOLD && !expanded
  const shownItems = aggregated
    ? items.filter((item) => item.read || item.withdrawn)
    : items
  const summaryNames = unreadItems
    .slice(0, 2)
    .map((item) => item.sender)
    // F11：分隔符按语言（中日用 、，其余用逗号）
    .join(t(locale, 'misc.listSeparator'))

  return (
    <div className="notify-bell-wrap" ref={wrapRef}>
      <button
        className={`notify-bell${unread > 0 ? ' has-unread' : ''}`}
        data-testid="notify-bell"
        title={t(locale, 'notify.title')}
        aria-label={t(locale, 'notify.title')}
        onClick={() => setOpen((value) => !value)}
      >
        <Bell size={15} />
        {unread > 0 && (
          <span className="notify-bell-badge" data-testid="notify-badge">
            {unread > 9 ? '9+' : unread}
          </span>
        )}
      </button>

      {open && (
        <div className="notify-panel" data-testid="notify-panel" role="dialog" aria-label={t(locale, 'notify.title')}>
          <div className="notify-panel-head">
            <span className="notify-panel-title">{t(locale, 'notify.title')}</span>
            <button
              className="notify-read-all"
              data-testid="notify-read-all"
              disabled={unreadItems.length === 0}
              onClick={() => void markAllRead()}
            >
              <CheckCheck size={13} /> {t(locale, 'notify.markAllRead')}
            </button>
          </div>

          {aggregated && (
            <button
              className="notify-item notify-summary"
              data-testid="notify-summary"
              onClick={() => setExpanded(true)}
            >
              <span className="notify-item-main">
                <span className="notify-item-subject">
                  {summaryNames
                    ? t(locale, 'notify.unreadSummaryMore', { count: unreadItems.length, senders: summaryNames })
                    : t(locale, 'notify.unreadSummary', { count: unreadItems.length })}
                </span>
                <span className="notify-item-meta">
                  {t(locale, 'notify.expand')} <ChevronDown size={12} />
                </span>
              </span>
            </button>
          )}

          <div className="notify-list">
            {!loaded ? (
              <div className="notify-empty">{t(locale, 'notify.loading')}</div>
            ) : shownItems.length === 0 ? (
              <div className="notify-empty" data-testid="notify-empty">
                {t(locale, 'notify.empty')}
              </div>
            ) : (
              shownItems.map((item) => (
                <div
                  key={item.id}
                  className={`notify-item${item.read || item.withdrawn ? ' is-muted' : ''}${!item.read && !item.withdrawn ? ' is-unread' : ''}`}
                  data-testid="notify-item"
                >
                  <button className="notify-item-main" onClick={() => openThreadFor(item)}>
                    <span className="notify-item-top">
                      <span className="notify-item-sender">{item.sender || '—'}</span>
                      <span className="notify-item-time">{formatListTime(item.date, locale)}</span>
                    </span>
                    <span className="notify-item-subject">{item.subject || t(locale, 'misc.noSubject')}</span>
                  </button>
                  <span className="notify-item-actions">
                    {!item.read && !item.withdrawn && (
                      <button
                        className="notify-icon-btn"
                        data-testid="notify-mark-read"
                        title={t(locale, 'notify.markRead')}
                        onClick={() => void markRead(item)}
                      >
                        <Check size={13} />
                      </button>
                    )}
                    <button
                      className="notify-icon-btn"
                      title={t(locale, 'notify.dismiss')}
                      onClick={() => void dismissItem(item)}
                    >
                      <X size={13} />
                    </button>
                  </span>
                </div>
              ))
            )}
          </div>

          {unreadItems.length > SUMMARY_THRESHOLD && expanded && (
            <button className="notify-collapse" onClick={() => setExpanded(false)}>
              {t(locale, 'notify.collapse')} <ChevronUp size={12} />
            </button>
          )}
        </div>
      )}
    </div>
  )
}

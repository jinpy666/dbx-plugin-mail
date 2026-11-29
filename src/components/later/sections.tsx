/**
 * 侧栏「稍后」区块：已稍后 / 提醒 / 已定时三个导航行（含徽标）+ 提醒解除
 * 面板 + 已定时运维面板 + 弹层宿主。经 nav/extraSections 注册（不改 Sidebar.tsx）。
 *
 * 提醒/已定时的「解除/改期/立即发送/取消」内联在侧栏（ThreadList 的行是
 * 通用会话行，无法挂域内按钮）；点击导航行切换 mail store 作用域，列表区
 * 走对应视图数据。
 */
import { AlarmClock, CalendarClock, Clock3, X } from 'lucide-react'
import type { ReactNode } from 'react'
import { t } from '../../lib/i18n'
import { useUI } from '../../stores/ui'
import { useMail } from '../../stores/mail'
import type { ReminderItem } from '../../lib/rpc/later'
import { LaterHost } from './host'
import { ScheduledPanel } from './schedule'
import { formatSnoozeTime } from './snooze'

export function LaterSections() {
  const locale = useUI((state) => state.locale)
  const laterCounts = useMail((state) => state.laterCounts)
  const scopeKind = useMail((state) => state.scope.kind)
  const setScope = useMail((state) => state.setScope)

  const rows: Array<{ kind: 'snoozed' | 'reminders' | 'scheduled'; icon: ReactNode; label: string; count: number }> = [
    { kind: 'snoozed', icon: <Clock3 size={15} />, label: t(locale, 'later.snoozed'), count: laterCounts.snoozed },
    { kind: 'reminders', icon: <AlarmClock size={15} />, label: t(locale, 'later.reminders'), count: laterCounts.reminders },
    { kind: 'scheduled', icon: <CalendarClock size={15} />, label: t(locale, 'later.scheduled'), count: laterCounts.scheduled },
  ]

  return (
    <div className="lat-section">
      <div className="side-label">{t(locale, 'later.section.more')}</div>
      {rows.map((row) => (
        <button
          key={row.kind}
          className={`nav-row ${scopeKind === row.kind ? 'active' : ''}`}
          onClick={() => setScope({ kind: row.kind })}
        >
          <span className="nav-icon">{row.icon}</span>
          <span className="nav-text">{row.label}</span>
          {row.count > 0 && <span className="nav-count">{row.count}</span>}
        </button>
      ))}
      {scopeKind === 'reminders' && <RemindersPanel />}
      {scopeKind === 'scheduled' && <ScheduledPanel />}
      <LaterHost />
    </div>
  )
}

/** 侧栏「提醒」内联面板：每条提醒附「解除」（core dismiss_reply_reminder 语义） */
function RemindersPanel() {
  const locale = useUI((state) => state.locale)
  const threads = useMail((state) => state.threads) as ReminderItem[]
  const dismissReminder = useMail((state) => state.dismissReminder)

  if (threads.length === 0) {
    return <div className="lat-empty">{t(locale, 'later.emptyReminders')}</div>
  }
  return (
    <div className="lat-panel">
      {threads.map((item) => (
        <div key={`${item.accountId}-${item.threadId}`} className="lat-send-row">
          <div className="lat-send-subject" title={item.subject}>
            {item.subject}
          </div>
          <div className="lat-send-meta">
            <span className="lat-when">{formatSnoozeTime(item.remindAt, locale)}</span>
            {item.due && <span className="lat-state">{t(locale, 'later.reminderDue')}</span>}
          </div>
          <div className="lat-send-ops">
            <button
              className="lat-op"
              title={t(locale, 'later.dismiss')}
              onClick={() => void dismissReminder(item.threadId)}
            >
              <X size={13} />
            </button>
          </div>
        </div>
      ))}
    </div>
  )
}

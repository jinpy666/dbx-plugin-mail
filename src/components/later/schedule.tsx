/**
 * 已定时：改期弹层 + 侧栏内联面板（列表 / 改期 / 立即发送 / 取消）。
 *
 * 取消按 core 语义：邮件回到草稿（`cancelled`）；另一设备可能仍会发出时
 * 提示 `mayStillGoOut`。面板放在侧栏区块内（ThreadList 不可挂自定义行）。
 */
import { useState } from 'react'
import { Ban, Clock3, Send } from 'lucide-react'
import { t } from '../../lib/i18n'
import { useUI } from '../../stores/ui'
import { useMail } from '../../stores/mail'
import type { ScheduledSendItem } from '../../lib/rpc/later'
import { useLaterUI } from './host'
import { formatSnoozeTime, fromLocalInput, toLocalInput } from './snooze'

export function RescheduleDialog() {
  const locale = useUI((state) => state.locale)
  const target = useLaterUI((state) => state.reschedule)
  const close = useLaterUI((state) => state.close)
  const scheduledReschedule = useMail((state) => state.scheduledReschedule)
  const [value, setValue] = useState('')

  if (!target) return null
  const current = value || toLocalInput(target.sendAt)

  const submit = async () => {
    const sendAt = fromLocalInput(current)
    if (!(sendAt > 0)) return
    try {
      await scheduledReschedule(target.id, sendAt, target.draftId)
    } catch (error) {
      console.error(error)
    }
    close()
  }

  return (
    <div className="lat-overlay" onClick={close}>
      <div className="lat-card" onClick={(event) => event.stopPropagation()}>
        <div className="lat-title">
          <Clock3 size={15} />
          {t(locale, 'later.reschedule')}
        </div>
        <input
          className="lat-input"
          type="datetime-local"
          value={current}
          onChange={(event) => setValue(event.target.value)}
        />
        <div className="lat-hint">{formatSnoozeTime(fromLocalInput(current) || target.sendAt, locale)}</div>
        <div className="lat-foot">
          <button className="lat-btn" onClick={close}>
            {t(locale, 'action.cancel')}
          </button>
          <button className="lat-btn primary" onClick={() => void submit()}>
            {t(locale, 'action.confirm')}
          </button>
        </div>
      </div>
    </div>
  )
}

/** 侧栏「已定时」内联面板：每行 改期 / 立即发送 / 取消 */
export function ScheduledPanel() {
  const locale = useUI((state) => state.locale)
  const items = useMail((state) => state.scheduledItems)
  const scheduledSendNow = useMail((state) => state.scheduledSendNow)
  const scheduledCancel = useMail((state) => state.scheduledCancel)
  const openReschedule = useLaterUI((state) => state.openReschedule)

  if (items.length === 0) {
    return <div className="lat-empty">{t(locale, 'later.emptyScheduled')}</div>
  }
  return (
    <div className="lat-panel">
      {items.map((send: ScheduledSendItem) => (
        <div key={send.actionId} className="lat-send-row">
          <div className="lat-send-subject" title={send.subject}>
            {send.subject || `#${send.draftId}`}
          </div>
          <div className="lat-send-meta">
            <span className="lat-when">{formatSnoozeTime(send.sendAt, locale)}</span>
            {send.state && send.state !== 'pending' && (
              <span className="lat-state">{send.state}</span>
            )}
          </div>
          <div className="lat-send-ops">
            <button
              className="lat-op"
              title={t(locale, 'later.reschedule')}
              onClick={() => openReschedule(send.actionId, send.draftId, send.sendAt)}
            >
              <Clock3 size={13} />
            </button>
            <button
              className="lat-op"
              title={t(locale, 'later.sendNow')}
              onClick={() => void scheduledSendNow(send.actionId, send.draftId)}
            >
              <Send size={13} />
            </button>
            <button
              className="lat-op"
              title={t(locale, 'later.cancelScheduled')}
              onClick={() => void scheduledCancel(send.actionId, send.draftId)}
            >
              <Ban size={13} />
            </button>
          </div>
        </div>
      ))}
    </div>
  )
}

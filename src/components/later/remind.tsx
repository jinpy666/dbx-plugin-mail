/**
 * 回复提醒弹层：阅读器「提醒我」→ 选时间（+备注，core 暂不持久化备注）。
 */
import { useState } from 'react'
import { AlarmClock } from 'lucide-react'
import { t } from '../../lib/i18n'
import { useUI } from '../../stores/ui'
import { useMail } from '../../stores/mail'
import { presetTomorrow } from '../../lib/rpc/later'
import { useLaterUI } from './host'
import { formatSnoozeTime, fromLocalInput, toLocalInput } from './snooze'

export function ReminderDialog() {
  const locale = useUI((state) => state.locale)
  const threadId = useLaterUI((state) => state.reminderThreadId)
  const close = useLaterUI((state) => state.close)
  const setReminder = useMail((state) => state.setReminder)
  const [value, setValue] = useState(() => toLocalInput(presetTomorrow()))
  const [note, setNote] = useState('')

  if (!threadId) return null

  const submit = async () => {
    const at = fromLocalInput(value)
    if (!(at > 0)) return
    try {
      await setReminder(threadId, at, note || undefined)
    } catch (error) {
      console.error(error)
    }
    close()
  }

  return (
    <div className="lat-overlay" onClick={close}>
      <div className="lat-card" onClick={(event) => event.stopPropagation()}>
        <div className="lat-title">
          <AlarmClock size={15} />
          {t(locale, 'later.remindTitle')}
        </div>
        <input
          className="lat-input"
          type="datetime-local"
          value={value}
          onChange={(event) => setValue(event.target.value)}
        />
        <div className="lat-hint">{formatSnoozeTime(fromLocalInput(value) || Date.now(), locale)}</div>
        <input
          className="lat-input"
          type="text"
          placeholder={t(locale, 'later.remindNote')}
          value={note}
          onChange={(event) => setNote(event.target.value)}
        />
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

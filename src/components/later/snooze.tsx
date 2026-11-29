/**
 * 稍后处理弹层：Snooze 预设选择器（含自定义日期时间）。
 *
 * 时间语义：core 存 UTC 毫秒；预设计算与 datetime-local 输入都在本地时区，
 * 提交前换算回 UTC 毫秒。overlay 居中（插槽 run(ctx) 拿不到锚点元素）。
 */
import { useState } from 'react'
import { CalendarClock, Clock3, PartyPopper, Sunrise } from 'lucide-react'
import { t } from '../../lib/i18n'
import { useUI } from '../../stores/ui'
import { useMail } from '../../stores/mail'
import {
  presetLaterToday,
  presetNextWeek,
  presetTomorrow,
  presetWeekend,
  type SnoozePresetKind,
} from '../../lib/rpc/later'
import { useLaterUI } from './host'

/** 稍后处理时间戳的本地展示（列表、面板、toast 共用） */
export function formatSnoozeTime(ts: number, locale: string, now = Date.now()): string {
  const date = new Date(ts)
  const oneDay = 86_400_000
  const sameDay = (a: Date, b: Date) =>
    a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()
  const nowDate = new Date(now)
  const time = date.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })
  if (sameDay(date, nowDate)) return time
  const tomorrow = new Date(now + oneDay)
  if (sameDay(date, tomorrow)) return `${t(locale, 'later.preset.tomorrow')} ${time}`
  if (ts - now < 7 * oneDay) {
    return `${date.toLocaleDateString(locale, { weekday: 'short' })} ${time}`
  }
  return `${date.toLocaleDateString(locale, { month: 'short', day: 'numeric' })} ${time}`
}

/** datetime-local 输入值 ⇄ UTC 毫秒（本地时区） */
export function toLocalInput(ts: number): string {
  const pad = (value: number) => String(value).padStart(2, '0')
  const date = new Date(ts)
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export function fromLocalInput(value: string): number {
  const ts = new Date(value).getTime()
  return Number.isFinite(ts) ? ts : 0
}

const PRESETS: Array<{ kind: SnoozePresetKind; key: string; compute: () => number }> = [
  { kind: 'laterToday', key: 'later.preset.laterToday', compute: presetLaterToday },
  { kind: 'tomorrow', key: 'later.preset.tomorrow', compute: presetTomorrow },
  { kind: 'nextWeek', key: 'later.preset.nextWeek', compute: presetNextWeek },
  { kind: 'weekend', key: 'later.preset.weekend', compute: presetWeekend },
]

export function SnoozeDialog() {
  const locale = useUI((state) => state.locale)
  const snoozeIds = useLaterUI((state) => state.snoozeIds)
  const snoozeThreadId = useLaterUI((state) => state.snoozeThreadId)
  const close = useLaterUI((state) => state.close)
  const snoozeThreads = useMail((state) => state.snoozeThreads)
  const [customOpen, setCustomOpen] = useState(false)
  const [customValue, setCustomValue] = useState('')

  if (!snoozeIds && !snoozeThreadId) return null

  const run = async (wakeAt: number) => {
    try {
      await snoozeThreads(snoozeIds ?? [], wakeAt, snoozeThreadId ?? undefined)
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
          {t(locale, 'later.pickTitle')}
        </div>
        {PRESETS.map((preset) => {
          const wakeAt = preset.compute()
          return (
            <button key={preset.kind} className="lat-row" onClick={() => void run(wakeAt)}>
              {preset.kind === 'laterToday' ? <Sunrise size={15} /> : <CalendarClock size={15} />}
              <span>{t(locale, preset.key)}</span>
              <span className="lat-when">{formatSnoozeTime(wakeAt, locale)}</span>
            </button>
          )
        })}
        <button className="lat-row" onClick={() => setCustomOpen(!customOpen)}>
          <PartyPopper size={15} />
          <span>{t(locale, 'later.preset.custom')}</span>
        </button>
        {customOpen && (
          <div className="lat-custom">
            <input
              className="lat-input"
              type="datetime-local"
              value={customValue}
              onChange={(event) => setCustomValue(event.target.value)}
            />
            <div className="lat-foot">
              <button className="lat-btn" onClick={() => setCustomOpen(false)}>
                {t(locale, 'action.cancel')}
              </button>
              <button
                className="lat-btn primary"
                disabled={!customValue}
                onClick={() => {
                  const wakeAt = fromLocalInput(customValue)
                  if (wakeAt > 0) void run(wakeAt)
                }}
              >
                {t(locale, 'action.confirm')}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

/**
 * 日历域共享工具：周起始日、时间格式化与事件着色（B8）。
 *
 * 时间语义与后端一致：core 存 UTC 毫秒，展示/输入换算都在本地时区完成。
 * 周起始日跟随界面语言：中日文从周一开始，en/es/it/pt 从周日开始。
 */

import type { CalCalendar, CalEvent } from '../../lib/rpc/calendar'

/** 界面语言 → 周起始（0=周日，1=周一） */
export function weekStartOf(locale: string): 0 | 1 {
  if (/^(zh|ja)/i.test(locale)) return 1
  return 0
}

/** 可本地化的星期序（short） */
export function weekdayLabels(locale: string, weekStart: 0 | 1): string[] {
  const formatter = new Intl.DateTimeFormat(locale, { weekday: 'short' })
  // 2023-01-01 是周日；取 7 天得到完整周序
  return Array.from({ length: 7 }, (_, index) =>
    formatter.format(new Date(Date.UTC(2023, 0, 1 + ((index + weekStart) % 7)))),
  )
}

/** 含该时刻的视图周期起点（月/周/日），align 到周起始 */
export function periodStart(view: 'month' | 'week' | 'day', anchor: number, weekStart: 0 | 1): number {
  const date = new Date(anchor)
  date.setHours(0, 0, 0, 0)
  if (view === 'day') return date.getTime()
  if (view === 'week') {
    const shift = (date.getDay() - weekStart + 7) % 7
    date.setDate(date.getDate() - shift)
    return date.getTime()
  }
  date.setDate(1)
  const shift = (date.getDay() - weekStart + 7) % 7
  date.setDate(date.getDate() - shift)
  return date.getTime()
}

/** 月视图覆盖 6 周（42 天）；周/日视图各 7/1 天 */
export function periodDays(view: 'month' | 'week' | 'day'): number {
  if (view === 'month') return 42
  if (view === 'week') return 7
  return 1
}

export function addDays(ms: number, days: number): number {
  const date = new Date(ms)
  date.setDate(date.getDate() + days)
  return date.getTime()
}

/** 周期标题：月视图「2026年3月」；周视图「M月d日 – M月d日」；日视图「M月d日 EEEE」 */
export function periodTitle(locale: string, view: 'month' | 'week' | 'day', start: number): string {
  const startDate = new Date(start)
  if (view === 'month') {
    return new Intl.DateTimeFormat(locale, { year: 'numeric', month: 'long' }).format(startDate)
  }
  if (view === 'week') {
    const end = new Date(addDays(start, 6))
    const sameMonth = startDate.getMonth() === end.getMonth()
    const left = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' }).format(startDate)
    const right = sameMonth
      ? new Intl.DateTimeFormat(locale, { day: 'numeric' }).format(end)
      : new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' }).format(end)
    return `${left} – ${right}`
  }
  return new Intl.DateTimeFormat(locale, { month: 'long', day: 'numeric', weekday: 'long' }).format(startDate)
}

export function isSameLocalDay(a: number, b: number): boolean {
  const left = new Date(a)
  const right = new Date(b)
  return (
    left.getFullYear() === right.getFullYear()
    && left.getMonth() === right.getMonth()
    && left.getDate() === right.getDate()
  )
}

/** 事件块时间前缀：全天无；否则 HH:mm */
export function timeLabel(locale: string, ms: number): string {
  return new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit' }).format(new Date(ms))
}

/** datetime-local / date 输入值与 UTC 毫秒互转（本地时区语义） */
export function msToLocalInput(ms: number, allDay: boolean): string {
  const date = new Date(ms)
  const pad = (value: number) => String(value).padStart(2, '0')
  const day = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
  return allDay ? day : `${day}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export function localInputToMs(value: string, allDay: boolean): number {
  if (allDay) {
    const [year, month, day] = value.split('-').map(Number)
    return new Date(year, (month ?? 1) - 1, day ?? 1, 0, 0, 0, 0).getTime()
  }
  const parsed = new Date(value).getTime()
  return Number.isFinite(parsed) ? parsed : 0
}

/** 事件显示色：归属日历的颜色，缺省回退主题主色 */
export function eventColor(event: CalEvent, calendars: CalCalendar[]): string {
  const calendar = calendars.find((item) => item.id === event.calendarId)
  return calendar?.color || 'var(--primary)'
}

/** 重复规则的短标签（RRULE 词表里挑常用项，其余原样截断） */
export function rruleLabel(rule: string): string | null {
  const freq = /FREQ=([A-Z]+)/i.exec(rule)?.[1]
  if (!freq) return rule.length > 24 ? `${rule.slice(0, 24)}…` : rule
  return { DAILY: 'calendar.editor.recurrence.daily', WEEKLY: 'calendar.editor.recurrence.weekly', MONTHLY: 'calendar.editor.recurrence.monthly' }[
    freq.toUpperCase() as 'DAILY' | 'WEEKLY' | 'MONTHLY'
  ] ?? null
}

/** core 答复词表 → 协议答案 */
export function rsvpAnswerOf(status: string | null): 'accept' | 'maybe' | 'decline' | null {
  if (status === 'ACCEPTED') return 'accept'
  if (status === 'TENTATIVE') return 'maybe'
  if (status === 'DECLINED') return 'decline'
  return null
}

/** 编辑器的重复选择：RRULE/回显规则 → 预设或自定义 */
export function recurrenceChoice(event: Pick<CalEvent, 'rrule' | 'recurrence'>): string {
  const rule = event.recurrence ?? event.rrule ?? ''
  if (!rule) return 'none'
  const freq = /FREQ=([A-Z]+)/i.exec(rule)?.[1]?.toUpperCase()
  if (freq === 'DAILY' && !/INTERVAL=[2-9]/i.test(rule)) return 'daily'
  if (freq === 'WEEKLY' && !/INTERVAL=[2-9]/i.test(rule)) return 'weekly'
  if (freq === 'MONTHLY' && !/INTERVAL=[2-9]/i.test(rule)) return 'monthly'
  return rule
}

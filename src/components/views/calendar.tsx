/**
 * B8 填充：日历顶层视图（月/周/日/议程 + 事件编辑器 + 邀请答复）。
 *
 * 布局：左侧日历列表（启用过滤/颜色/默认标记）+ 右侧视图区；工具栏含
 * 视图切换、今天/前后导航、本地时区、立即同步与设置入口（内嵌
 * CalendarSettingsSection）。周起始日跟随界面语言；今天高亮；事件块
 * 着色取归属日历的颜色。
 *
 * 数据：core `calendar/events` 已把重复系列展开为实例（实例带主行 id，
 * 编辑作用于整个系列）；日程改动后按当前范围刷新。
 */

import { useCallback, useEffect, useMemo, useState } from 'react'
import type { CalCalendar, CalEvent } from '../../lib/rpc/calendar'
import { listCalendars, listEvents, syncCalendars } from '../../lib/rpc/calendar'
import { useUI } from '../../stores/ui'
import { t } from '../../lib/i18n'
import { EventEditor } from '../calendar/EventEditor'
import { CalendarSettingsSection } from '../calendar/SettingsSection'
import {
  addDays,
  eventColor,
  isSameLocalDay,
  periodDays,
  periodStart,
  periodTitle,
  timeLabel,
  weekdayLabels,
  weekStartOf,
} from '../calendar/util'
import '../../styles/calendar.css'

type ViewMode = 'month' | 'week' | 'day' | 'agenda'

/** 小时行高（px）——周/日视图的定位基数 */
const HOUR_PX = 48

export function CalendarView() {
  const locale = useUI((state) => state.locale)
  const [mode, setMode] = useState<ViewMode>('month')
  const [anchor, setAnchor] = useState(() => Date.now())
  const [calendars, setCalendars] = useState<CalCalendar[]>([])
  const [events, setEvents] = useState<CalEvent[]>([])
  const [loading, setLoading] = useState(true)
  const [syncing, setSyncing] = useState(false)
  const [showSettings, setShowSettings] = useState(false)
  /** null = 显示全部启用日历；否则按用户勾选 */
  const [enabledIds, setEnabledIds] = useState<Set<number> | null>(null)
  const [editor, setEditor] = useState<{ initial: CalEvent | null; draftStart: number; draftAllDay?: boolean } | null>(null)

  const weekStart = weekStartOf(locale)

  const range = useMemo(() => {
    const start = periodStart(mode === 'agenda' ? 'day' : mode, anchor, weekStart)
    const days = mode === 'agenda' ? 30 : periodDays(mode)
    return { from: start, to: addDays(start, days) }
  }, [mode, anchor, weekStart])

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const [calResult, eventResult] = await Promise.all([
        listCalendars().catch(() => ({ items: [] as CalCalendar[] })),
        listEvents({
          from: range.from,
          to: range.to,
          calendarIds: enabledIds ? [...enabledIds] : undefined,
        }).catch(() => ({ items: [] as CalEvent[] })),
      ])
      setCalendars(calResult.items)
      setEvents(eventResult.items)
    } finally {
      setLoading(false)
    }
  }, [range.from, range.to, enabledIds])

  useEffect(() => {
    void load()
  }, [load])

  const shift = (direction: 1 | -1) => {
    const step = mode === 'month' ? 28 : mode === 'week' ? 7 : mode === 'day' ? 1 : 7
    setAnchor((current) => addDays(current, direction * step))
  }

  const goToday = () => setAnchor(Date.now())

  const sync = async () => {
    setSyncing(true)
    try {
      await syncCalendars()
      await load()
    } finally {
      setSyncing(false)
    }
  }

  const visibleCalendars = calendars.filter((item) => item.enabled && (enabledIds === null || enabledIds.has(item.id)))

  /** 事件按本地日分组（key 为当天 0 点）；事件与日有交集即归属当天 */
  const eventsByDay = useMemo(() => {
    const map = new Map<number, CalEvent[]>()
    const push = (dayStart: number, event: CalEvent) => {
      const list = map.get(dayStart) ?? []
      list.push(event)
      map.set(dayStart, list)
    }
    for (const event of events) {
      const end = event.endsAt ?? event.startsAt
      let cursor = periodStart('day', Math.max(event.startsAt, range.from), weekStart)
      const last = Math.min(end - 1, range.to - 1)
      while (cursor <= last) {
        push(cursor, event)
        cursor = addDays(cursor, 1)
      }
    }
    return map
  }, [events, range.from, range.to, weekStart])

  const renderChip = (event: CalEvent, withTime: boolean) => {
    const color = eventColor(event, calendars)
    const label = event.summary ?? '—'
    const badge = event.invited && !event.rsvpStatus
      ? <span className="cal-badge is-rsvp">{t(locale, 'calendar.invitedBadge')}</span>
      : (event.rrule || event.recurrence)
        ? <span className="cal-badge">{t(locale, 'calendar.repeats')}</span>
        : null
    return (
      <button
        type="button"
        key={`${event.id}-${event.recurrenceId ?? 'm'}-${event.startsAt}`}
        className={`cal-chip${event.allDay ? ' is-allday' : ''}`}
        style={{ color, borderLeft: `3px solid ${color}` }}
        data-testid="cal-event-chip"
        data-event-id={event.id}
        onClick={(click) => {
          click.stopPropagation()
          setEditor({ initial: event, draftStart: event.startsAt })
        }}
      >
        {withTime && !event.allDay && <span className="cal-chip-time">{timeLabel(locale, event.startsAt)}</span>}
        <span className="cal-chip-title">{label}</span>
        {badge}
      </button>
    )
  }

  /* ---------- 月视图 ---------- */
  const monthCells = useMemo(() => {
    const start = periodStart('month', anchor, weekStart)
    return Array.from({ length: 42 }, (_, index) => addDays(start, index))
  }, [anchor, weekStart])

  /* ---------- 周/日视图 ---------- */
  const gridStart = periodStart(mode === 'agenda' ? 'day' : mode, anchor, weekStart)
  const gridDayCount = mode === 'agenda' ? 0 : periodDays(mode)
  const gridDays = Array.from({ length: gridDayCount }, (_, index) => addDays(gridStart, index))
  const hours = Array.from({ length: 24 }, (_, index) => index)

  const allDayRow = gridDays.filter((day) =>
    (eventsByDay.get(day) ?? []).some((event) => event.allDay),
  )

  const positionEvent = (event: CalEvent, day: number) => {
    const dayEnd = addDays(day, 1)
    const startsAt = Math.max(event.startsAt, day)
    const endsAt = Math.min(event.endsAt ?? dayEnd, dayEnd)
    const top = ((startsAt - day) / 60_000 / 60) * HOUR_PX
    const height = Math.max(((endsAt - startsAt) / 60_000 / 60) * HOUR_PX, 18)
    return { top, height }
  }

  /* ---------- 议程 ---------- */
  const agendaDays = useMemo(() => {
    if (mode !== 'agenda') return []
    return Array.from({ length: 30 }, (_, index) => addDays(periodStart('day', anchor, weekStart), index))
  }, [mode, anchor, weekStart])

  return (
    <div className="cal-root" data-testid="calendar-view">
      <aside className="cal-side">
        <div className="cal-side-label">{t(locale, 'calendar.calendars')}</div>
        {calendars.length === 0 && (
          <div className="cal-empty">{loading ? t(locale, 'calendar.loading') : t(locale, 'calendar.settings.noConnections')}</div>
        )}
        {calendars.map((calendar) => {
          const checked = enabledIds === null ? calendar.enabled : enabledIds.has(calendar.id)
          return (
            <label key={calendar.id} className="cal-cal-row">
              <input
                type="checkbox"
                checked={checked}
                onChange={(event) => {
                  const next = new Set(enabledIds ?? new Set(calendars.filter((item) => item.enabled).map((item) => item.id)))
                  if (event.target.checked) next.add(calendar.id)
                  else next.delete(calendar.id)
                  setEnabledIds(next)
                }}
              />
              <span className="cal-cal-dot" style={{ background: calendar.color ?? 'var(--primary)' }} />
              <span className="cal-cal-name" aria-disabled={!calendar.enabled}>
                {calendar.displayName ?? calendar.url}
              </span>
              {calendar.isDefault && <span className="cal-cal-default">★</span>}
              {calendar.readOnly && <span className="cal-cal-ro">{t(locale, 'calendar.settings.readOnlyCalendar')}</span>}
            </label>
          )
        })}
        <button type="button" className="cal-btn" onClick={() => setEditor({ initial: null, draftStart: anchor })}>
          + {t(locale, 'calendar.newEvent')}
        </button>
        <button type="button" className="cal-btn" onClick={() => setShowSettings((current) => !current)}>
          {t(locale, 'calendar.settings')}
        </button>
        {showSettings && <CalendarSettingsSection />}
      </aside>

      <div className="cal-main">
        <div className="cal-toolbar">
          <span className="cal-toolbar-title" data-testid="cal-period-title">
            {periodTitle(locale, mode === 'agenda' ? 'day' : mode, mode === 'agenda' ? anchor : gridStart)}
          </span>
          <div className="cal-seg" role="tablist" aria-label={t(locale, 'calendar.title')}>
            {(['month', 'week', 'day', 'agenda'] as ViewMode[]).map((value) => (
              <button key={value} type="button" role="tab" aria-pressed={mode === value} data-testid={`cal-view-${value}`}
                onClick={() => setMode(value)}>
                {t(locale, `calendar.view.${value}`)}
              </button>
            ))}
          </div>
          <button type="button" className="cal-iconbtn" aria-label={t(locale, 'calendar.prev')} onClick={() => shift(-1)}>‹</button>
          <button type="button" className="cal-btn" onClick={goToday}>{t(locale, 'calendar.today')}</button>
          <button type="button" className="cal-iconbtn" aria-label={t(locale, 'calendar.next')} onClick={() => shift(1)}>›</button>
          <span className="cal-toolbar-spacer" />
          <span className="cal-tz">
            {t(locale, 'calendar.timezone', { zone: Intl.DateTimeFormat().resolvedOptions().timeZone })}
          </span>
          <button type="button" className="cal-btn" disabled={syncing} onClick={() => void sync()}>
            {syncing ? t(locale, 'calendar.syncing') : t(locale, 'calendar.sync')}
          </button>
        </div>

        {mode === 'month' && (
          <div className="cal-grid" data-testid="cal-month-grid">
            <div className="cal-week-head">
              {weekdayLabels(locale, weekStart).map((label) => <div key={label}>{label}</div>)}
            </div>
            <div className="cal-month">
              {monthCells.map((day) => {
                const dayEvents = (eventsByDay.get(day) ?? []).filter((event) =>
                  visibleCalendars.some((calendar) => calendar.id === event.calendarId) || event.calendarId === null,
                )
                const isToday = isSameLocalDay(day, Date.now())
                return (
                  <div
                    key={day}
                    className={`cal-day${isToday ? ' is-today' : ''}`}
                    data-testid="cal-day-cell"
                    data-date={new Date(day).toISOString().slice(0, 10)}
                    onClick={() => setEditor({ initial: null, draftStart: day + 9 * 60 * 60_000 })}
                  >
                    <span className="cal-day-num">{new Date(day).getDate()}</span>
                    {dayEvents.slice(0, 3).map((event) => renderChip(event, true))}
                    {dayEvents.length > 3 && <span className="cal-more">{t(locale, 'calendar.moreEvents', { count: dayEvents.length - 3 })}</span>}
                  </div>
                )
              })}
            </div>
          </div>
        )}

        {(mode === 'week' || mode === 'day') && (
          <div className="cal-grid" data-testid={`cal-${mode}-grid`}>
            <div className="cal-times">
              <div className="cal-times-head">
                <div className="cal-hour-gutter" />
                {gridDays.map((day) => (
                  <div key={day} className={isSameLocalDay(day, Date.now()) ? 'is-today' : undefined}>
                    {new Intl.DateTimeFormat(locale, { weekday: 'short', day: 'numeric' }).format(new Date(day))}
                  </div>
                ))}
              </div>
              {allDayRow.length > 0 && (
                <div className="cal-week-head" style={{ maxHeight: 90, overflow: 'hidden' }}>
                  {gridDays.map((day) => (
                    <div key={day}>
                      {(eventsByDay.get(day) ?? []).filter((event) => event.allDay).map((event) => renderChip(event, false))}
                    </div>
                  ))}
                </div>
              )}
              <div className="cal-hour-gutter" style={{ position: 'relative', height: 24 * HOUR_PX }}>
                {hours.map((hour) => (
                  <span key={hour} className="cal-hour-label" style={{ top: hour * HOUR_PX + 2 }}>
                    {new Intl.DateTimeFormat(locale, { hour: 'numeric' }).format(new Date(new Date(gridStart).setHours(hour, 0, 0, 0)))}
                  </span>
                ))}
              </div>
              {gridDays.map((day) => {
                const dayEvents = (eventsByDay.get(day) ?? []).filter((event) => !event.allDay)
                const isToday = isSameLocalDay(day, Date.now())
                return (
                  <div
                    key={day}
                    className={`cal-day-col is-clickable${isToday ? ' is-today' : ''}`}
                    style={{ height: 24 * HOUR_PX }}
                    onClick={(click) => {
                      const rect = click.currentTarget.getBoundingClientRect()
                      const minutes = Math.max(0, Math.round(((click.clientY - rect.top) / HOUR_PX) * 60))
                      setEditor({ initial: null, draftStart: day + minutes * 60_000 })
                    }}
                  >
                    {hours.map((hour) => (
                      <div key={hour} className="cal-hour-line" style={{ top: hour * HOUR_PX }} />
                    ))}
                    {dayEvents.map((event) => {
                      const { top, height } = positionEvent(event, day)
                      return (
                        <div key={`${event.id}-${event.recurrenceId ?? 'm'}`} className="cal-abs" style={{ top, height }}>
                          {renderChip(event, true)}
                        </div>
                      )
                    })}
                  </div>
                )
              })}
            </div>
          </div>
        )}

        {mode === 'agenda' && (
          <div className="cal-agenda" data-testid="cal-agenda">
            {agendaDays.map((day) => {
              const dayEvents = (eventsByDay.get(day) ?? []).filter((event) =>
                visibleCalendars.some((calendar) => calendar.id === event.calendarId) || event.calendarId === null,
              )
              if (dayEvents.length === 0) return null
              const isToday = isSameLocalDay(day, Date.now())
              return (
                <div key={day}>
                  <div className={`cal-agenda-head${isToday ? ' is-today' : ''}`}>
                    {new Intl.DateTimeFormat(locale, { weekday: 'long', month: 'long', day: 'numeric' }).format(new Date(day))}
                    {isToday ? ` · ${t(locale, 'calendar.today')}` : ''}
                  </div>
                  {dayEvents.map((event) => (
                    <button
                      type="button"
                      key={`${event.id}-${event.recurrenceId ?? 'm'}`}
                      className="cal-agenda-row"
                      onClick={() => setEditor({ initial: event, draftStart: event.startsAt })}
                    >
                      <span className="cal-agenda-time">
                        {event.allDay
                          ? t(locale, 'calendar.allDay')
                          : `${timeLabel(locale, event.startsAt)} – ${event.endsAt ? timeLabel(locale, event.endsAt) : ''}`}
                      </span>
                      <span className="cal-agenda-title">
                        <span className="cal-cal-dot" style={{ display: 'inline-block', background: eventColor(event, calendars), marginRight: 6 }} />
                        {event.summary ?? '—'}
                        {event.invited && !event.rsvpStatus
                          ? <span className="cal-badge is-rsvp" style={{ marginLeft: 6 }}>{t(locale, 'calendar.invitedBadge')}</span>
                          : null}
                      </span>
                      <span className="cal-agenda-loc">{event.location ?? ''}</span>
                    </button>
                  ))}
                </div>
              )
            })}
            {loading && <div className="cal-agenda-empty">{t(locale, 'calendar.loading')}</div>}
            {!loading && events.length === 0 && <div className="cal-agenda-empty">{t(locale, 'calendar.noEvents')}</div>}
          </div>
        )}
      </div>

      {editor && (
        <EventEditor
          calendars={calendars}
          initial={editor.initial}
          draftStart={editor.draftStart}
          draftAllDay={editor.draftAllDay}
          onClose={() => setEditor(null)}
          onSaved={() => void load()}
          onDeleted={() => void load()}
        />
      )}
    </div>
  )
}

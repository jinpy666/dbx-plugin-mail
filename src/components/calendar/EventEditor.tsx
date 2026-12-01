/**
 * 事件编辑器弹层（B8）。
 *
 * 新建：标题/全天/起止/地点/描述/重复/参与者/提醒/会议链接/目标日历；
 * 编辑：来自服务器或邀请的事件（isLocal=false）只读，仍可删除
 * （core delete_event 不限来源；本地事件带与会者时由 core 发 CANCEL 邮件）。
 *
 * core 映射：重复规则只在应答中回显（core v1 不落库新建规则）；提醒不
 * 持久化（core 事件无 reminder 字段），选择仅保留在组件状态并给出提示；
 * Teams 会议经 calendar/teamsMeeting（需同意时先授权轮询）。
 */

import { useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import type { CalCalendar, CalEvent, CalEventPatch } from '../../lib/rpc/calendar'
import {
  connectStatus,
  createTeamsMeeting,
  deleteEvent,
  saveEvent,
} from '../../lib/rpc/calendar'
import { isAppOnlyAccount } from '../../lib/rpc/account'
import { useMail } from '../../stores/mail'
import { useUI } from '../../stores/ui'
import { t } from '../../lib/i18n'
import { openExternalLink } from '../../lib/workbench'
import { localInputToMs, msToLocalInput, recurrenceChoice } from './util'
import '../../styles/calendar.css'

export interface EventEditorProps {
  calendars: CalCalendar[]
  /** 编辑已有事件；null 表示新建 */
  initial: CalEvent | null
  /** 新建时的默认起始时刻（点击的日期/时段） */
  draftStart: number
  /** 新建时默认的全天标记（双击月视图空白时按住修饰键等场景） */
  draftAllDay?: boolean
  onClose: () => void
  onSaved: () => void
  onDeleted: () => void
}

interface AttendeeDraft {
  email: string
  name: string
}

export function EventEditor({ calendars, initial, draftStart, draftAllDay, onClose, onSaved, onDeleted }: EventEditorProps) {
  const locale = useUI((state) => state.locale)
  const editable = initial ? initial.isLocal : true
  const defaultCalendarId = calendars.find((item) => item.enabled)?.id ?? calendars[0]?.id ?? 0

  const [title, setTitle] = useState(initial?.summary ?? '')
  const [allDay, setAllDay] = useState(initial?.allDay ?? draftAllDay ?? false)
  const [startValue, setStartValue] = useState(() =>
    msToLocalInput(initial?.startsAt ?? roundToHour(draftStart), initial?.allDay ?? draftAllDay ?? false),
  )
  const [endValue, setEndValue] = useState(() => {
    const end = initial?.endsAt ?? roundToHour(draftStart) + 60 * 60_000
    return msToLocalInput(end, initial?.allDay ?? draftAllDay ?? false)
  })
  const [location, setLocation] = useState(initial?.location ?? '')
  const [description, setDescription] = useState(initial?.description ?? '')
  const [calendarId, setCalendarId] = useState(initial?.calendarId ?? defaultCalendarId)
  const mailAccounts = useMail((state) => state.accounts)
  const [recurrence, setRecurrence] = useState(() => (initial ? recurrenceChoice(initial) : 'none'))
  const [customRule, setCustomRule] = useState(() => {
    const choice = initial ? recurrenceChoice(initial) : 'none'
    return ['none', 'daily', 'weekly', 'monthly'].includes(choice) ? '' : choice
  })
  const [attendees, setAttendees] = useState<AttendeeDraft[]>(
    initial?.attendees.map((item) => ({ email: item.email, name: item.name ?? '' })) ?? [],
  )
  const [reminder, setReminder] = useState('none')
  const [joinUrl, setJoinUrl] = useState(initial?.joinUrl ?? '')
  const [busy, setBusy] = useState(false)
  const titleRef = useRef<HTMLInputElement>(null)

  const recurrenceRule = useMemo(() => {
    if (recurrence === 'none') return undefined
    if (recurrence === 'daily') return 'FREQ=DAILY'
    if (recurrence === 'weekly') return 'FREQ=WEEKLY'
    if (recurrence === 'monthly') return 'FREQ=MONTHLY'
    return customRule.trim() || undefined
  }, [recurrence, customRule])

  const serverManaged = Boolean(initial && !initial.isLocal)
  const startsAt = localInputToMs(startValue, allDay)
  const endsAt = localInputToMs(endValue, allDay)
  const canSave = editable && title.trim().length > 0 && startsAt > 0 && endsAt > startsAt

  const save = async () => {
    if (!title.trim()) {
      toast.error(t(locale, 'calendar.editor.titleRequired'))
      titleRef.current?.focus()
      return
    }
    setBusy(true)
    try {
      const event: CalEventPatch = {
        ...(initial ? { id: initial.id } : {}),
        title: title.trim(),
        description: description.trim() || undefined,
        location: location.trim() || undefined,
        joinUrl: joinUrl.trim() || undefined,
        startsAt,
        endsAt,
        allDay,
        attendees: attendees.filter((item) => item.email.trim()).map((item) => ({
          email: item.email.trim(),
          ...(item.name.trim() ? { name: item.name.trim() } : {}),
        })),
        ...(recurrenceRule ? { recurrence: recurrenceRule } : {}),
      }
      await saveEvent({ calendarId: calendarId || undefined, event })
      toast.success(t(locale, 'calendar.saved'))
      onSaved()
      onClose()
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : t(locale, 'calendar.errorGeneric'))
    } finally {
      setBusy(false)
    }
  }

  const remove = async () => {
    if (!initial) return
    setBusy(true)
    try {
      await deleteEvent(initial.id)
      toast.success(t(locale, 'calendar.deleted'))
      onDeleted()
      onClose()
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : t(locale, 'calendar.errorGeneric'))
    } finally {
      setBusy(false)
    }
  }

  /** Teams 会议挂在事件所属账户上；纯后台（应用权限）账户没有用户登录，后端会拒绝 */
  const meetingAccountId = initial?.accountId ?? calendars.find((item) => item.id === calendarId)?.accountId ?? 0
  const teamsBlocked = isAppOnlyAccount(mailAccounts.find((item) => item.id === meetingAccountId))

  const addTeams = async () => {
    const accountId = meetingAccountId
    if (!accountId || teamsBlocked) return
    setBusy(true)
    try {
      let result = await createTeamsMeeting({
        accountId,
        subject: title.trim() || 'Teams Meeting',
        startsAt,
        endsAt,
      })
      // 需要浏览器同意：打开授权页并轮询 connectStatus（与连接日历同一条链路）
      if (result.pending && result.state) {
        if (result.authorizeUrl) void openExternalLink(result.authorizeUrl)
        const deadline = Date.now() + 5 * 60_000
        while (result.pending && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 2000))
          result = await connectStatus(result.state!)
        }
      }
      if (result.joinUrl) {
        setJoinUrl(result.joinUrl)
        toast.success(t(locale, 'calendar.editor.meeting.open'))
      }
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : t(locale, 'calendar.errorGeneric'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="cal-overlay" role="dialog" aria-modal="true" onClick={(event) => { if (event.target === event.currentTarget) onClose() }}>
      <div className="cal-editor">
        <input
          ref={titleRef}
          className="cal-editor-title"
          placeholder={t(locale, 'calendar.editor.titlePlaceholder')}
          value={title}
          disabled={!editable}
          onChange={(event) => setTitle(event.target.value)}
        />

        {serverManaged && <div className="cal-hint is-warn">{t(locale, 'calendar.editor.readonly')}</div>}

        <label className="cal-field">
          <span className="cal-field-label">{t(locale, 'calendar.editor.allDay')}</span>
          <input type="checkbox" checked={allDay} disabled={!editable}
            onChange={(event) => {
              const next = event.target.checked
              setAllDay(next)
              // 输入类型在 date/datetime-local 间切换：换算当前值保持语义
              setStartValue(msToLocalInput(startsAt || Date.now(), next))
              setEndValue(msToLocalInput(endsAt || Date.now() + 60 * 60_000, next))
            }}
          />
        </label>

        <label className="cal-field">
          <span className="cal-field-label">{t(locale, 'calendar.editor.start')}</span>
          <input
            type={allDay ? 'date' : 'datetime-local'}
            value={startValue}
            disabled={!editable}
            onChange={(event) => setStartValue(event.target.value)}
          />
        </label>
        <label className="cal-field">
          <span className="cal-field-label">{t(locale, 'calendar.editor.end')}</span>
          <input
            type={allDay ? 'date' : 'datetime-local'}
            value={endValue}
            disabled={!editable}
            onChange={(event) => setEndValue(event.target.value)}
          />
        </label>

        <label className="cal-field">
          <span className="cal-field-label">{t(locale, 'calendar.editor.recurrence')}</span>
          <select
            value={recurrence}
            disabled={!editable || Boolean(initial?.rrule)}
            onChange={(event) => setRecurrence(event.target.value)}
          >
            <option value="none">{t(locale, 'calendar.editor.recurrence.none')}</option>
            <option value="daily">{t(locale, 'calendar.editor.recurrence.daily')}</option>
            <option value="weekly">{t(locale, 'calendar.editor.recurrence.weekly')}</option>
            <option value="monthly">{t(locale, 'calendar.editor.recurrence.monthly')}</option>
            <option value="custom">{t(locale, 'calendar.editor.recurrence.custom')}</option>
          </select>
        </label>
        {recurrence === 'custom' && editable && (
          <label className="cal-field">
            <span className="cal-field-label">RRULE</span>
            <input
              type="text"
              placeholder="FREQ=WEEKLY;BYDAY=MO"
              value={customRule}
              onChange={(event) => setCustomRule(event.target.value)}
            />
          </label>
        )}
        {initial?.rrule && <div className="cal-hint">{t(locale, 'calendar.editor.recurrence.serverManaged')}</div>}
        {!initial?.rrule && recurrenceRule && <div className="cal-hint">{t(locale, 'calendar.editor.recurrence.customHint')}</div>}

        <label className="cal-field">
          <span className="cal-field-label">{t(locale, 'calendar.editor.location')}</span>
          <input type="text" value={location} disabled={!editable} onChange={(event) => setLocation(event.target.value)} />
        </label>

        <label className="cal-field">
          <span className="cal-field-label">{t(locale, 'calendar.editor.description')}</span>
          <textarea value={description} disabled={!editable} onChange={(event) => setDescription(event.target.value)} />
        </label>

        <label className="cal-field">
          <span className="cal-field-label">{t(locale, 'calendar.editor.calendar')}</span>
          <select value={calendarId} disabled={!editable} onChange={(event) => setCalendarId(Number(event.target.value))}>
            {calendars.filter((item) => !item.readOnly).map((item) => (
              <option key={item.id} value={item.id}>{item.displayName ?? item.url}</option>
            ))}
          </select>
        </label>

        <div className="cal-field" style={{ alignItems: 'flex-start' }}>
          <span className="cal-field-label" style={{ paddingTop: 6 }}>{t(locale, 'calendar.editor.attendees')}</span>
          <div style={{ display: 'grid', gap: 6, flex: 1 }}>
            {attendees.map((item, index) => (
              <div key={`${item.email}-${index}`} className="cal-att-row">
                <input
                  type="email"
                  aria-label={t(locale, 'calendar.editor.attendees.email')}
                  placeholder={t(locale, 'calendar.editor.attendees.email')}
                  value={item.email}
                  disabled={!editable}
                  onChange={(event) => setAttendees(attendees.map((row, rowAt) => (rowAt === index ? { ...row, email: event.target.value } : row)))}
                />
                <input
                  type="text"
                  aria-label={t(locale, 'calendar.editor.attendees.name')}
                  placeholder={t(locale, 'calendar.editor.attendees.name')}
                  value={item.name}
                  disabled={!editable}
                  onChange={(event) => setAttendees(attendees.map((row, rowAt) => (rowAt === index ? { ...row, name: event.target.value } : row)))}
                />
                <button type="button" className="cal-iconbtn" disabled={!editable}
                  aria-label={t(locale, 'calendar.editor.attendees.remove')}
                  onClick={() => setAttendees(attendees.filter((_, rowAt) => rowAt !== index))}>×</button>
              </div>
            ))}
            {editable && (
              <button type="button" className="cal-btn" onClick={() => setAttendees([...attendees, { email: '', name: '' }])}>
                {t(locale, 'calendar.editor.attendees.add')}
              </button>
            )}
          </div>
        </div>

        <label className="cal-field">
          <span className="cal-field-label">{t(locale, 'calendar.editor.reminder')}</span>
          <select value={reminder} disabled={!editable} onChange={(event) => setReminder(event.target.value)}>
            <option value="none">{t(locale, 'calendar.editor.reminder.none')}</option>
            <option value="atStart">{t(locale, 'calendar.editor.reminder.atStart')}</option>
            <option value="5m">{t(locale, 'calendar.editor.reminder.5m')}</option>
            <option value="15m">{t(locale, 'calendar.editor.reminder.15m')}</option>
            <option value="1h">{t(locale, 'calendar.editor.reminder.1h')}</option>
          </select>
        </label>
        <div className="cal-hint">{t(locale, 'calendar.editor.reminder.hint')}</div>

        <div className="cal-field">
          <span className="cal-field-label">{t(locale, 'calendar.editor.meeting')}</span>
          <div style={{ display: 'flex', gap: 8, flex: 1, minWidth: 0, alignItems: 'center' }}>
            {joinUrl ? (
              <a className="cal-card-link cal-line" href={joinUrl} target="_blank" rel="noreferrer">
                {t(locale, 'calendar.editor.meeting.open')}
              </a>
            ) : null}
            {!joinUrl && !teamsBlocked && (
              <button type="button" className="cal-btn" disabled={!editable || busy || startsAt <= 0} onClick={addTeams}>
                {busy ? t(locale, 'calendar.editor.meeting.creating') : t(locale, 'calendar.editor.meeting.teams')}
              </button>
            )}
            {!joinUrl && teamsBlocked && (
              <span className="cal-hint" data-testid="teams-app-only-hint">
                {t(locale, 'calendar.settings.appOnlyHint')}
              </span>
            )}
          </div>
        </div>

        <div className="cal-row-actions">
          {initial ? (
            <button type="button" className="cal-btn is-danger" disabled={busy} onClick={remove}>
              {t(locale, 'calendar.editor.delete')}
            </button>
          ) : <span />}
          <div className="cal-actions">
            <button type="button" className="cal-btn" onClick={onClose}>{t(locale, 'calendar.editor.cancel')}</button>
            <button type="button" className="cal-btn is-primary" disabled={!canSave || busy} onClick={save}>
              {t(locale, 'calendar.editor.save')}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

/** 落到下一个整点（新建默认时间） */
function roundToHour(ms: number): number {
  const date = new Date(ms)
  date.setMinutes(date.getMinutes() < 30 ? 0 : 60, 0, 0)
  return date.getTime()
}

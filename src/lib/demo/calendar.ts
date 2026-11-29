/**
 * 日历域：演示 handler 与 fixture（B8）。
 *
 * 与 demo/ 约定一致（params 为 Record<string, unknown>，返回 Promise），
 * 但不改 demo/index.ts 的 switch：`calendarHandlers` 由 `rpc/calendar.ts`
 * 的 `demoCall` 直连（与 laterHandlers 相同的接线方式）。
 *
 * fixture（模块内存，刷新页面即恢复）：
 * - 2 个日历（工作/家庭）+ 1 个断开的 Google 连接
 * - 跨两周事件：今天的设计评审是「每天重复」系列（主行 + 已展开实例）、
 *   明天的全员会、下周的全天出行、一场带邀请答复状态的事件
 * - 1 封带邀请卡的消息数据（REQUEST，含冲突与 Teams 链接）
 * 演示模式不模拟浏览器授权：connect 直接拒绝并提示。
 */

import type {
  CalCalendar,
  CalConnection,
  CalEvent,
  CalInvitationCard,
  CalendarAuthResult,
  InvitationPolicy,
} from '../rpc/calendar'
import { delay, now, hour, installDemoThread } from './data'

/* ---------------- 时间工具 ---------------- */

const minute = 60_000
/** 本地时区当天的 0 点 */
function startOfDay(ms: number): number {
  const date = new Date(ms)
  date.setHours(0, 0, 0, 0)
  return date.getTime()
}
/** 本地时区 day 偏移后的 hour 点 */
function at(dayOffset: number, hour: number, minuteOfHour = 0): number {
  const date = new Date(startOfDay(now))
  date.setDate(date.getDate() + dayOffset)
  date.setHours(hour, minuteOfHour, 0, 0)
  return date.getTime()
}

/* ---------------- fixture ---------------- */

const calendars: CalCalendar[] = [
  {
    id: 101,
    accountId: 1,
    connectionId: 11,
    kind: 'generic',
    url: 'https://caldav.example/dav/work/',
    displayName: '工作',
    color: '#3584e4',
    readOnly: false,
    enabled: true,
    isDefault: true,
    lastSyncedAt: now - 10 * minute,
  },
  {
    id: 102,
    accountId: 1,
    connectionId: 11,
    kind: 'generic',
    url: 'https://caldav.example/dav/family/',
    displayName: '家庭',
    color: '#9141ac',
    readOnly: false,
    enabled: true,
    isDefault: false,
    lastSyncedAt: now - 10 * minute,
  },
]

const connections: CalConnection[] = [
  {
    id: 11,
    accountId: 1,
    kind: 'generic',
    baseUrl: 'https://caldav.example/dav/',
    username: 'dana@fernwood.example',
    enabled: true,
    lastError: null,
    calendars: ['工作', '家庭'],
  },
]

let eventSeq = 1000
/** 演示邀请所属的消息 id（demo 邮件里第一封的 threadId 无关紧要，用固定值） */
export const demoInvitationMessageId = 4201

/** 「每天重复」系列：主行 + 今天起 7 个已展开实例（core list_events 的形状） */
function dailySeries(): CalEvent[] {
  const masterId = ++eventSeq
  const master: CalEvent = {
    id: masterId,
    accountId: 1,
    messageId: null,
    summary: '设计评审',
    location: 'Room 4B',
    organizer: 'dana@fernwood.example',
    description: '评审当日的设计变更。',
    attendees: [
      { email: 'dana@fernwood.example', name: null, partstat: 'ACCEPTED' },
      { email: 'kai@fernwood.example', name: 'Kai', partstat: 'TENTATIVE' },
    ],
    joinUrl: null,
    rsvpStatus: null,
    isLocal: true,
    calendarId: 101,
    rrule: 'FREQ=DAILY;COUNT=7',
    startsAt: at(0, 10),
    endsAt: at(0, 11),
    allDay: false,
    status: 'CONFIRMED',
    method: 'REQUEST',
    invited: false,
  }
  const instances = Array.from({ length: 7 }, (_, index) => ({
    ...master,
    startsAt: at(index, 10),
    endsAt: at(index, 11),
    recurrenceId: at(index, 10),
  }))
  return [master, ...instances]
}

const events: CalEvent[] = [
  ...dailySeries(),
  {
    id: ++eventSeq,
    accountId: 1,
    messageId: null,
    summary: '全员会',
    location: '礼堂',
    organizer: 'dana@fernwood.example',
    description: null,
    attendees: [{ email: 'dana@fernwood.example', name: null, partstat: 'ACCEPTED' }],
    joinUrl: null,
    rsvpStatus: null,
    isLocal: true,
    calendarId: 101,
    rrule: null,
    startsAt: at(1, 9),
    endsAt: at(1, 10),
    allDay: false,
    status: 'CONFIRMED',
    method: null,
    invited: false,
  },
  {
    id: ++eventSeq,
    accountId: 1,
    messageId: null,
    summary: '家庭出行',
    location: '城郊',
    organizer: 'dana@fernwood.example',
    description: null,
    attendees: [],
    joinUrl: null,
    rsvpStatus: null,
    isLocal: true,
    calendarId: 102,
    rrule: null,
    startsAt: at(6, 0),
    endsAt: at(8, 0),
    allDay: true,
    status: 'CONFIRMED',
    method: null,
    invited: false,
  },
  {
    id: ++eventSeq,
    accountId: 1,
    messageId: demoInvitationMessageId,
    summary: '季度规划工作坊',
    location: 'Room 2A / Teams',
    organizer: 'riley@fernwood.example',
    description: '带 Teams 链接的邀请。',
    attendees: [
      { email: 'dana@fernwood.example', name: null, partstat: 'NEEDS-ACTION' },
      { email: 'riley@fernwood.example', name: 'Riley', partstat: 'ACCEPTED' },
    ],
    joinUrl: 'https://teams.example/q-workshop',
    rsvpStatus: null,
    isLocal: false,
    calendarId: null,
    rrule: null,
    startsAt: at(3, 14),
    endsAt: at(3, 16),
    allDay: false,
    status: 'CONFIRMED',
    method: 'REQUEST',
    invited: true,
  },
  {
    id: ++eventSeq,
    accountId: 1,
    messageId: null,
    summary: '与未来的行程冲突的占位',
    location: null,
    organizer: 'dana@fernwood.example',
    description: null,
    attendees: [],
    joinUrl: null,
    rsvpStatus: null,
    isLocal: true,
    calendarId: 101,
    rrule: null,
    startsAt: at(3, 14),
    endsAt: at(3, 15),
    allDay: false,
    status: 'CONFIRMED',
    method: null,
    invited: false,
  },
]

const invitationCard: CalInvitationCard = {
  kind: 'request',
  uid: 'workshop-2026-q3@fernwood.example',
  title: '季度规划工作坊',
  startsAt: at(3, 14),
  endsAt: at(3, 16),
  allDay: false,
  repeats: false,
  occurrence: false,
  recurrenceId: null,
  location: 'Room 2A',
  joinUrl: 'https://teams.example/q-workshop',
  organizer: { name: 'Riley', email: 'riley@fernwood.example' },
  attendees: events.find((event) => event.messageId === demoInvitationMessageId)!.attendees,
  eventId: null,
  myAnswer: null,
  invitedAs: 'dana@fernwood.example',
  organized: false,
  outOfDate: false,
  cancelled: false,
  answer: null,
  keptOut: false,
  conflicts: ['与未来的行程冲突的占位'],
}

let policy: InvitationPolicy = 'known'
/** connectStatus 的演示状态表（不会真的进入授权，保持形状完整） */
const connectStates = new Map<string, 'pending'>()

/* ---------------- handler ---------------- */

function findEvent(id: number): CalEvent | undefined {
  return events.find((event) => event.id === id)
}

/** 回显演示邀请卡的最新状态（答复后卡片要跟着变） */
function cardSnapshot(): CalInvitationCard {
  const linked = events.find((event) => event.messageId === demoInvitationMessageId)
  return {
    ...invitationCard,
    eventId: linked ? linked.id : invitationCard.eventId,
    myAnswer: linked?.rsvpStatus ?? invitationCard.myAnswer,
    attendees: linked ? linked.attendees : invitationCard.attendees,
  }
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

export const calendarHandlers: Record<string, (params: Record<string, unknown>) => Promise<unknown>> = {
  'calendar/connections': () => delay({ items: clone(connections) }),

  'calendar/connect': () =>
    delay(
      Promise.reject(new Error('演示模式不支持连接真实日历服务')),
    ) as unknown as Promise<CalendarAuthResult>,

  'calendar/connectStatus': (params) => {
    const state = String(params.state ?? '')
    if (connectStates.has(state)) return delay({ pending: true })
    return delay(Promise.reject(new Error('state 已过期，请重新发起连接')))
  },

  'calendar/disconnect': (params) => {
    const id = Number(params.connectionId)
    const index = connections.findIndex((item) => item.id === id)
    if (index >= 0) connections.splice(index, 1)
    return delay({ ok: true })
  },

  'calendar/connectionSet': (params) => {
    const connection = connections.find((item) => item.id === Number(params.connectionId))
    if (connection) connection.enabled = Boolean(params.enabled)
    return delay({ ok: true })
  },

  'calendar/list': () => delay({ items: clone(calendars) }),

  'calendar/save': (params) => {
    const calendar = calendars.find((item) => item.id === Number(params.id))
    if (calendar) {
      if (typeof params.color === 'string') calendar.color = params.color
      if (typeof params.enabled === 'boolean') calendar.enabled = params.enabled
    }
    return delay({ calendar: clone(calendar) })
  },

  'calendar/default': (params) => {
    const id = Number(params.id)
    for (const calendar of calendars) calendar.isDefault = calendar.id === id
    return delay({ ok: true })
  },

  'calendar/events': (params) => {
    const from = Number(params.from ?? 0)
    const to = Number(params.to ?? Number.MAX_SAFE_INTEGER)
    const ids = Array.isArray(params.calendarIds)
      ? (params.calendarIds as Array<unknown>).map(Number)
      : null
    const items = events.filter((event) => {
      const inRange = event.startsAt < to && (event.endsAt ?? event.startsAt) > from
      const inCalendars = !ids || (event.calendarId !== null && ids.includes(event.calendarId))
      return inRange && inCalendars
    })
    return delay({ items: clone(items) })
  },

  'calendar/eventSave': (params) => {
    const patch = (params.event ?? {}) as Partial<CalEvent> & { title?: string; recurrence?: string }
    const calendarId = Number(params.calendarId ?? 0) || 101
    const existing = patch.id ? findEvent(Number(patch.id)) : undefined
    if (existing) {
      existing.summary = patch.title ?? existing.summary
      existing.location = patch.location ?? null
      existing.description = patch.description ?? null
      existing.joinUrl = patch.joinUrl ?? existing.joinUrl
      existing.startsAt = Number(patch.startsAt ?? existing.startsAt)
      existing.endsAt = Number(patch.endsAt ?? existing.startsAt) || existing.endsAt
      existing.allDay = Boolean(patch.allDay)
      if (patch.recurrence) existing.recurrence = patch.recurrence
      return delay({ event: clone(existing) })
    }
    const created: CalEvent = {
      id: ++eventSeq,
      accountId: 1,
      messageId: null,
      summary: patch.title ?? '（未命名）',
      location: patch.location ?? null,
      organizer: 'dana@fernwood.example',
      description: patch.description ?? null,
      attendees: [],
      joinUrl: patch.joinUrl ?? null,
      rsvpStatus: null,
      isLocal: true,
      calendarId,
      rrule: null,
      startsAt: Number(patch.startsAt ?? now),
      endsAt: Number(patch.endsAt ?? now + hour),
      allDay: Boolean(patch.allDay),
      status: 'CONFIRMED',
      method: null,
      invited: false,
      recurrence: patch.recurrence,
    }
    events.push(created)
    return delay({ event: clone(created) })
  },

  'calendar/eventDelete': (params) => {
    const id = Number(params.id)
    const index = events.findIndex((event) => event.id === id)
    if (index >= 0) events.splice(index, 1)
    return delay({ deleted: true })
  },

  'calendar/rsvp': (params) => {
    const linked = events.find((event) => event.messageId === demoInvitationMessageId)
    const answer = String(params.answer)
    if (linked) {
      linked.rsvpStatus =
        answer === 'accept' ? 'ACCEPTED' : answer === 'maybe' ? 'TENTATIVE' : 'DECLINED'
      const mine = linked.attendees.find((item) => item.email === 'dana@fernwood.example')
      if (mine) mine.partstat = linked.rsvpStatus
      return delay({ ok: true, response: clone(linked) })
    }
    return delay(Promise.reject(new Error('演示数据没有这条邀请')))
  },

  'calendar/invitationAdd': () => {
    const linked = events.find((event) => event.messageId === demoInvitationMessageId)
    if (!linked) return delay(Promise.reject(new Error('演示数据没有这条邀请')))
    linked.calendarId = 101
    return delay({ ok: true, eventId: linked.id })
  },

  // UX-7：邀请卡只属于真正是会议的那封邮件——其余 messageId 返回 null，
  // 不再让每封邮件都渲染同一场「季度规划工作坊」。
  'calendar/invitation': (params) =>
    delay({
      card: Number(params.messageId) === demoInvitationMessageId ? cardSnapshot() : null,
    }),

  'calendar/sync': () => delay({ ok: true }),

  'calendar/settings': () => delay({ policy }),

  'calendar/settingsSet': (params) => {
    const value = String(params.policy)
    if (value === 'everyone' || value === 'known' || value === 'answered') policy = value
    return delay({ ok: true, policy })
  },

  'calendar/teamsMeeting': () =>
    delay({ pending: false, joinUrl: 'https://teams.example/demo-meeting' }),
}

/* ---------------- 邀请邮件 fixture ----------------
 * 顶层日历的邀请卡按 messageId 取数据；这里同时注入一封演示邮件，
 * 让「阅读器 → 邀请卡」链路在 demo 模式完整可达（check17）。 */
let invitationMailInstalled = false
function ensureInvitationMail() {
  if (invitationMailInstalled) return
  invitationMailInstalled = true
  installDemoThread({
  accountId: 1,
  mailboxRole: 'inbox',
  subject: '季度规划工作坊',
  fromName: '{{PERSON_qbwggwto}}',
  fromAddr: 'pm@fernwood.example',
  to: ['dana@fernwood.example'],
  date: now - 26 * hour,
  snippet: '请查收季度规划工作坊的会议邀请，含议程与线上链接。',
  body: '你好 Dana，\n\n请查收季度规划工作坊的会议邀请（见日历卡片）。\n\n—— 项目管理',
  unread: false,
    messageId: demoInvitationMessageId,
  })
}
// 模块加载即注入（幂等）；另由 demo/index 侧效引入兜底。
ensureInvitationMail()
export { ensureInvitationMail }

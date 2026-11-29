/**
 * 日历域 API（B8，协议见 docs/IMPL_PLAN_FULL_PARITY.zh-CN.md §B8）。
 *
 * 覆盖：连接（CalDAV/Google/Microsoft）、日历集合、事件 CRUD（重复展开由
 * core 完成）、邀请卡与 RSVP、邀请策略、Teams 会议链接。
 *
 * 时间语义：core 存 UTC 毫秒；事件实例由 core `list_events` 展开并带主行
 * id（编辑/删除作用于整个系列）。core v1 不支持本地事件写入重复规则，
 * `event.recurrence` 只在应答中回显。
 *
 * 浏览器授权：Google/Microsoft 连接与 Teams 会议创建需要同意，首次调用
 * 返回 `{pending, authorizeUrl, state}`，前端 `window.open` 后轮询
 * `calendar/connectStatus` 直到 `pending:false`。
 *
 * legacy 引擎没有日历能力，后端显式返回 -32004。
 */

import { call, NETWORK_TIMEOUT } from './common'
import { demoEnabled } from '../demo'
import { calendarHandlers } from '../demo/calendar'

/**
 * 演示模式直连：日历 handler 在 demo/calendar.ts（不改 demo/index.ts，
 * 接线方式与 laterHandlers 相同）。
 */
function demoCall<T>(method: string, params: object = {}): Promise<T> | null {
  if (!demoEnabled) return null
  const handler = calendarHandlers[method]
  if (!handler) return null
  return handler(params as Record<string, unknown>) as Promise<T>
}

/* ---------------- 类型 ---------------- */

/** 连接类别：协议为 caldav/google/microsoft；core 的通用 CalDAV 叫 generic */
export type CalendarKind = 'caldav' | 'google' | 'microsoft'

/** 日历集合（core `Calendar`） */
export interface CalCalendar {
  id: number
  accountId: number
  connectionId: number
  /** google / generic / microsoft */
  kind: string
  url: string
  displayName: string | null
  color: string | null
  readOnly: boolean
  enabled: boolean
  isDefault: boolean
  lastSyncedAt: number | null
}

/** 日历服务器连接（core `CalendarConnection`） */
export interface CalConnection {
  id: number
  accountId: number
  /** google / generic / microsoft */
  kind: string
  baseUrl: string
  username: string
  enabled: boolean
  lastError: string | null
  /** 该连接下日历的显示名（侧栏顺序） */
  calendars: string[]
}

/** 事件与会者（core `EventAttendee`） */
export interface CalAttendee {
  email: string
  name: string | null
  /** NEEDS-ACTION | ACCEPTED | TENTATIVE | DECLINED */
  partstat: string | null
  answeredAt?: number
}

/** 日程事件（core `CalendarEvent`，camelCase） */
export interface CalEvent {
  id: number
  accountId: number
  messageId: number | null
  summary: string | null
  location: string | null
  organizer: string | null
  description: string | null
  attendees: CalAttendee[]
  joinUrl: string | null
  /** 我们对邀请的答复：ACCEPTED | TENTATIVE | DECLINED */
  rsvpStatus: string | null
  /** 在本插件创建（可编辑）vs 从邀请/服务器同步而来 */
  isLocal: boolean
  calendarId: number | null
  /** 原始 RRULE（如 "FREQ=WEEKLY;BYDAY=MO"）；null = 单次 */
  rrule: string | null
  startsAt: number
  endsAt: number | null
  allDay: boolean
  status: string | null
  method: string | null
  /** 我是宾客且不组织，可答复 */
  invited: boolean
  /** 重复事件实例在其系列中的起始（RECURRENCE-ID） */
  recurrenceId?: number
  /** 请求中回显的重复规则（core 不落库，仅保持 UI 状态） */
  recurrence?: string
}

/** 邮件邀请卡（core `InvitationCard`） */
export interface CalInvitationCard {
  /** request | cancel | reply | counter | declinecounter | refresh | publish */
  kind: string
  uid: string
  title: string | null
  startsAt: number
  endsAt: number | null
  allDay: boolean
  repeats: boolean
  /** 消息谈论的是重复事件的某一个实例 */
  occurrence: boolean
  recurrenceId: number | null
  location: string | null
  joinUrl: string | null
  organizer: { name?: string | null; email: string } | null
  attendees: CalAttendee[]
  /** 事件在用户日历中的行 id */
  eventId: number | null
  /** 我的答复（ACCEPTED/TENTATIVE/DECLINED 或 NEEDS-ACTION） */
  myAnswer: string | null
  /** 邀请名单里我的地址；转发邀请时可能为 null */
  invitedAs: string | null
  organized: boolean
  /** 日历里有比这条消息更新的版本 */
  outOfDate: boolean
  cancelled: boolean
  /** 这是一条答复（answer 说明谁答了什么） */
  answer: CalAttendee | null
  /** 消息在 Spam/Trash 或来自被屏蔽发件人：卡片可见但不可操作 */
  keptOut: boolean
  /** 同一时间段用户其他事件的标题 */
  conflicts: string[]
}

/** 授权型调用的结果：需要浏览器同意时返回 authorizeUrl + state 供轮询 */
export interface CalendarAuthResult {
  pending: boolean
  authorizeUrl?: string
  state?: string
  expiresIn?: number
  connection?: CalConnection
  calendars?: CalCalendar[]
  joinUrl?: string
  eventId?: number
}

/** 事件编辑载荷（协议 camelCase；title/location/attendees 等映射 core） */
export interface CalEventPatch {
  id?: number
  title: string
  description?: string
  location?: string
  joinUrl?: string
  startsAt: number
  endsAt: number
  allDay: boolean
  attendees?: Array<{ email: string; name?: string }>
  /** 单次(none)/每天/每周/每月/自定义 RFC5545 透传；仅回显 */
  recurrence?: string
  notify?: boolean
}

/* ---------------- 连接 ---------------- */

export function listConnections(): Promise<{ items: CalConnection[] }> {
  return demoCall('calendar/connections') ?? call('calendar/connections')
}

export function connectCalendar(
  kind: CalendarKind,
  payload: {
    accountId: number
    url?: string
    connectionId?: number
    username?: string
    password?: string
  },
): Promise<CalendarAuthResult> {
  const params = { kind, ...payload }
  return demoCall('calendar/connect', params) ?? call('calendar/connect', params, NETWORK_TIMEOUT)
}

export function connectStatus(state: string): Promise<CalendarAuthResult> {
  return demoCall('calendar/connectStatus', { state }) ?? call('calendar/connectStatus', { state })
}

export function disconnectCalendar(connectionId: number): Promise<{ ok: boolean }> {
  return demoCall('calendar/disconnect', { connectionId }) ?? call('calendar/disconnect', { connectionId })
}

export function setConnectionEnabled(connectionId: number, enabled: boolean): Promise<{ ok: boolean }> {
  const params = { connectionId, enabled }
  return demoCall('calendar/connectionSet', params) ?? call('calendar/connectionSet', params)
}

/* ---------------- 日历集合 ---------------- */

export function listCalendars(accountId?: number): Promise<{ items: CalCalendar[] }> {
  return demoCall('calendar/list', { accountId }) ?? call('calendar/list', { accountId })
}

/** 颜色/启用；改名与删除集合是服务器资产，引擎显式降级 */
export function saveCalendar(
  id: number,
  patch: { color?: string; enabled?: boolean },
): Promise<{ calendar: CalCalendar }> {
  const params = { id, ...patch }
  return demoCall('calendar/save', params) ?? call('calendar/save', params)
}

export function setDefaultCalendar(id: number): Promise<{ ok: boolean }> {
  return demoCall('calendar/default', { id }) ?? call('calendar/default', { id })
}

/* ---------------- 事件 ---------------- */

export function listEvents(range: {
  calendarIds?: number[]
  from: number
  to: number
  accountId?: number
}): Promise<{ items: CalEvent[] }> {
  return demoCall('calendar/events', range) ?? call('calendar/events', range)
}

export function saveEvent(payload: {
  calendarId?: number
  accountId?: number
  event: CalEventPatch
}): Promise<{ event: CalEvent }> {
  return demoCall('calendar/eventSave', payload) ?? call('calendar/eventSave', payload, NETWORK_TIMEOUT)
}

export function deleteEvent(id: number, notify = true): Promise<{ deleted: boolean }> {
  return demoCall('calendar/eventDelete', { id, notify }) ?? call('calendar/eventDelete', { id, notify })
}

/* ---------------- 邀请与同步 ---------------- */

export function rsvpEvent(
  messageId: number,
  answer: 'accept' | 'maybe' | 'decline',
  occurrence?: number,
): Promise<{ ok: boolean; response: CalEvent }> {
  const params = { messageId, answer, occurrence }
  return demoCall('calendar/rsvp', params) ?? call('calendar/rsvp', params, NETWORK_TIMEOUT)
}

/** 不答复、只把邀请加入日历 */
export function addInvitation(messageId: number): Promise<{ ok: boolean; eventId: number }> {
  return demoCall('calendar/invitationAdd', { messageId }) ?? call('calendar/invitationAdd', { messageId })
}

export function invitationCard(messageId: number): Promise<{ card: CalInvitationCard | null }> {
  return demoCall('calendar/invitation', { messageId }) ?? call('calendar/invitation', { messageId })
}

export function syncCalendars(accountId?: number): Promise<{ ok: boolean }> {
  return demoCall('calendar/sync', { accountId }) ?? call('calendar/sync', { accountId }, NETWORK_TIMEOUT)
}

/* ---------------- 设置与会议 ---------------- */

/** 邀请策略：everyone（全部）/ known（已知发件人）/ answered（答复后） */
export type InvitationPolicy = 'everyone' | 'known' | 'answered'

export function calendarSettings(accountId?: number): Promise<{ policy: InvitationPolicy }> {
  return demoCall('calendar/settings', { accountId }) ?? call('calendar/settings', { accountId })
}

export function setCalendarSettings(policy: InvitationPolicy): Promise<{ ok: boolean; policy: InvitationPolicy }> {
  return demoCall('calendar/settingsSet', { policy }) ?? call('calendar/settingsSet', { policy })
}

export function createTeamsMeeting(payload: {
  accountId: number
  subject: string
  startsAt: number
  endsAt: number
}): Promise<CalendarAuthResult> {
  return demoCall('calendar/teamsMeeting', payload)
    ?? call('calendar/teamsMeeting', payload, NETWORK_TIMEOUT)
}

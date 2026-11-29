/**
 * 稍后处理域 API：Snooze/Unsnooze/已稍后列表、回复提醒、定时发送运维
 * （B2 新增，协议见 docs/IMPL_PLAN_FULL_PARITY.zh-CN.md §B2）。
 *
 * 时间语义：core 存 UTC 毫秒；预设时间与展示换算都在本地时区完成。
 * legacy 引擎没有这些能力，后端显式返回 -32004。
 */

import { call } from './common'
import type { ThreadItem } from './mail'
import { demoEnabled } from '../demo'
import { laterHandlers } from '../demo/later'

/**
 * 演示模式直连：稍后处理 handler 在 nrhnyhjh/later.ts（不改 demo/index.ts）。
 * 有宿主 Sidecar 时仍走 `call()` 正常链路。
 */
function demoCall<T>(method: string, params: object = {}): Promise<T> | null {
  if (!demoEnabled) return null
  const handler = laterHandlers[method]
  if (!handler) return null
  return handler(params as Record<string, unknown>) as Promise<T>
}

/** 已稍后/提醒列表条目：v1 ThreadItem + 稍后处理附加字段 */
export interface LaterThreadItem extends ThreadItem {
  /** 稍后处理到这个时间（UTC 毫秒） */
  snoozedUntil?: number
  /** 回复提醒时间（UTC 毫秒） */
  replyReminderAt?: number
  /** 提醒已到期且没人回复：会话在等一封回复 */
  replyReminderDue?: boolean
}

/** 提醒列表条目 */
export interface ReminderItem extends LaterThreadItem {
  /** 提醒触发时间（UTC 毫秒） */
  remindAt: number
  /** core 的同步标识（设备间跟随） */
  syncId: string
  /** 已到期且还没有人回复 */
  due: boolean
}

/** 定时发送条目（core ScheduledSend + 草稿摘要） */
export interface ScheduledSendItem {
  /** core 待同步动作 id（改期/立即发送用） */
  actionId: number
  /** 草稿消息 id（取消用） */
  draftId: number
  threadId: string
  accountId: number
  /** 计划发送时间（UTC 毫秒） */
  sendAt: number
  /** pending / inflight / failed / uncertain */
  state: string
  error: string
  subject: string
  to: string[]
}

/** 侧栏三个区块的徽标计数 */
export interface LaterCounts {
  snoozed: number
  reminders: number
  scheduled: number
}

/* ---------------- Snooze ---------------- */

export function snoozeThreads(
  threadIds: number[],
  wakeAt: number,
): Promise<{ ok: boolean; actionIds: number[] }> {
  return demoCall('mail/snooze', { threadIds, wakeAt }) ?? call('mail/snooze', { threadIds, wakeAt })
}

export function unsnoozeThreads(
  threadIds: number[],
): Promise<{ ok: boolean; actionIds: number[] }> {
  return demoCall('mail/unsnooze', { threadIds }) ?? call('mail/unsnooze', { threadIds })
}

export function snoozedList(
  params: { accountId?: number; limit?: number; offset?: number } = {},
): Promise<{ items: LaterThreadItem[]; offset: number; limit: number }> {
  return demoCall('mail/snoozed', params) ?? call('mail/snoozed', params)
}

/* ---------------- 回复提醒 ---------------- */

export function reminderSet(payload: {
  threadId: string | number
  /** 提醒时间（UTC 毫秒） */
  at: number
  /** 协议兼容字段：core 当前不持久化备注 */
  note?: string
  /** 缺省时 core 选会话里自己最新的已发送邮件 */
  messageId?: number
}): Promise<{ ok: boolean }> {
  return demoCall('mail/reminderSet', payload) ?? call('mail/reminderSet', payload)
}

export function reminderDismiss(threadId: string | number): Promise<{ ok: boolean }> {
  return demoCall('mail/reminderDismiss', { threadId }) ?? call('mail/reminderDismiss', { threadId })
}

export function remindersList(): Promise<{ items: ReminderItem[] }> {
  return demoCall('mail/reminders') ?? call('mail/reminders')
}

/* ---------------- 定时发送 ---------------- */

export function scheduledList(): Promise<{ items: ScheduledSendItem[] }> {
  return demoCall('outbox/scheduled') ?? call('outbox/scheduled')
}

export function scheduledReschedule(
  id: number,
  sendAt: number,
  draftId?: number,
): Promise<{ ok: boolean }> {
  return demoCall('outbox/reschedule', { id, sendAt, draftId }) ?? call('outbox/reschedule', draftId ? { id, sendAt, draftId } : { id, sendAt })
}

export function scheduledSendNow(
  id: number,
  draftId?: number,
): Promise<{ ok: boolean; started: boolean }> {
  return demoCall('outbox/sendNow', { id, draftId }) ?? call('outbox/sendNow', draftId ? { id, draftId } : { id })
}

/** 取消定时：邮件回到草稿。status 见协议表 */
export function scheduledCancel(
  id: number,
  draftId?: number,
): Promise<{ ok: boolean; status: 'cancelled' | 'mayStillGoOut' | 'notScheduled' }> {
  return demoCall('outbox/cancelScheduled', { id, draftId }) ?? call('outbox/cancelScheduled', draftId ? { id, draftId } : { id })
}

/* ---------------- 计数 ---------------- */

export function laterCounts(): Promise<LaterCounts> {
  return demoCall('mail/laterCounts') ?? call('mail/laterCounts')
}

/* ---------------- 预设时间（本地时区 → UTC 毫秒） ---------------- */

export type SnoozePresetKind = 'laterToday' | 'tomorrow' | 'nextWeek' | 'weekend' | 'custom'

function atLocalTime(base: Date, hour: number, minute = 0): number {
  const date = new Date(base.getFullYear(), base.getMonth(), base.getDate(), hour, minute, 0, 0)
  return date.getTime()
}

/** 今天 18:00（已过则 +3 小时） */
export function presetLaterToday(now = Date.now()): number {
  const base = new Date(now)
  const target = atLocalTime(base, 18)
  return target > now ? target : now + 3 * 3_600_000
}

/** 明天 08:00 */
export function presetTomorrow(now = Date.now()): number {
  return atLocalTime(new Date(now + 86_400_000), 8)
}

/** 下周一 08:00 */
export function presetNextWeek(now = Date.now()): number {
  const base = new Date(now)
  const day = base.getDay() // 0=周日
  const untilMonday = ((8 - day) % 7) || 7
  return atLocalTime(new Date(base.getFullYear(), base.getMonth(), base.getDate() + untilMonday), 8)
}

/** 下个周六 08:00（周六/周日点则再等下周六） */
export function presetWeekend(now = Date.now()): number {
  const base = new Date(now)
  const day = base.getDay()
  const untilSaturday = ((6 - day) % 7) || 7
  return atLocalTime(new Date(base.getFullYear(), base.getMonth(), base.getDate() + untilSaturday), 8)
}

/**
 * nrhnyhjh 域：稍后处理（Snooze / 回复提醒 / 定时发送）handler 与 fixture。
 *
 * 本目录与 `demo/` 的约定一致（params 为 Record<string, unknown>，返回
 * Promise），但不改 `demo/index.ts` 的 switch：`laterHandlers` 由接入方在
 * `demoInvoke` 里统一展开（一行接线，见模块尾部注释）。
 *
 * fixture（刷新页面即恢复）：1 条已稍后（明天 08:00 回来）、1 条回复提醒
 * （+2 小时到期）、1 条定时发送（+26 小时后发出）。
 *
 * 接线方式（不改 demo/index.ts 时由集成批次完成）：
 *   import { laterHandlers } from '../nrhnyhjh/later'
 *   // demoInvoke 开头：
 *   const laterHandler = laterHandlers[method]
 *   if (laterHandler) return laterHandler(params)
 */

import type { ThreadItem } from '../rpc'
import { allMessages, demoThreads, delay, now, day, hour } from '../demo/data'

/* ---------------- 状态（模块内存，刷新即恢复） ---------------- */

/** 会话原 mailboxRole，unsnooze 时恢复 */
const snoozedUntilByThread = new Map<string, number>()
const originalRoleByThread = new Map<string, string>()

interface DemoReminder {
  threadId: string
  remindAt: number
  syncId: string
  due: boolean
  note: string
}
const reminders: DemoReminder[] = []
let reminderSeq = 1

interface DemoScheduledSend {
  actionId: number
  draftId: number
  threadId: string
  accountId: number
  sendAt: number
  state: string
  error: string
  subject: string
  to: string[]
}
const scheduled: DemoScheduledSend[] = []
let scheduledSeq = 1
let draftSeq = 9000

let installed = false

/** 找会话的全部消息（列表形状从 latest 消息推导，与 demo/mail.ts 一致） */
function threadMessages(threadId: string) {
  return demoThreads.find((messages) => messages[0]?.threadId === threadId) ?? []
}

function threadSummary(threadId: string): ThreadItem | null {
  const messages = threadMessages(threadId)
  const latest = messages[messages.length - 1]
  if (!latest) return null
  return {
    threadId: latest.threadId,
    subject: latest.subject,
    snippet: latest.snippet,
    date: latest.date,
    fromName: latest.fromName,
    fromAddr: latest.fromAddr,
    toAddrs: latest.toAddrs,
    accountId: latest.accountId,
    accountEmail: '',
    accountColor: '',
    mailboxId: latest.mailboxId,
    mailboxRole: latest.mailboxRole,
    latestId: latest.id,
    count: messages.length,
    unread: messages.filter((message) => !message.seen).length,
    flagged: messages.some((message) => message.flagged),
    hasAttachments: messages.some((message) => message.hasAttachments),
    answered: messages.some((message) => message.answered),
    participants: messages.map((message) => ({ name: message.fromName, email: message.fromAddr })),
    labelIds: [],
  }
}

function resolveIds(params: Record<string, unknown>): string[] {
  const direct = (params.threadIds as number[] | undefined) ?? []
  const messageIds = (params.ids as number[] | undefined) ?? []
  const ids = direct.length ? direct : messageIds
  return ids.map((id) => String(id))
}

function tomorrowAt8(): number {
  const base = new Date(now + day)
  return new Date(base.getFullYear(), base.getMonth(), base.getDate(), 8, 0, 0, 0).getTime()
}

/** 首次调用时落 fixture：1 已稍后 + 1 提醒 + 1 定时 */
function installOnce(): void {
  if (installed) return
  installed = true
  // 已稍后：最后一个收件箱会话（「Re: 11 月值班表」）
  const snoozeTarget = [...demoThreads]
    .reverse()
    .find((messages) => messages[messages.length - 1]?.mailboxRole === 'inbox'
      // 排除日历邀请卡演示邮件（固定 id，B8 注入）
      && messages[messages.length - 1]?.id !== 4201)
  if (snoozeTarget) {
    const threadId = snoozeTarget[0].threadId
    snoozedUntilByThread.set(threadId, tomorrowAt8())
    originalRoleByThread.set(threadId, snoozeTarget[snoozeTarget.length - 1].mailboxRole)
    for (const message of snoozeTarget) message.mailboxRole = 'snoozed'
  }
  // 提醒：挂在已发送的 Q4 roadmap 会话上（+2 小时）
  const sentThread = demoThreads.find(
    (messages) => messages[messages.length - 1]?.mailboxRole === 'sent',
  )
  if (sentThread) {
    reminders.push({
      threadId: sentThread[0].threadId,
      remindAt: now + 2 * hour,
      syncId: 'demo-reminder-1',
      due: false,
      note: '',
    })
  }
  // 定时发送：一条独立草稿（+26 小时发出）
  scheduled.push({
    actionId: scheduledSeq++,
    draftId: ++draftSeq,
    threadId: '',
    accountId: 1,
    sendAt: now + day + 2 * hour,
    state: 'pending',
    error: '',
    subject: 'Q3 复盘：渠道数据与下一次实验排期',
    to: ['priya@fernwood.example'],
  })
}

/* ---------------- handler ---------------- */

function demoSnooze(params: Record<string, unknown>): Promise<unknown> {
  installOnce()
  const wakeAt = Number(params.wakeAt ?? 0)
  if (!Number.isFinite(wakeAt) || wakeAt <= 0) {
    return Promise.reject(new Error('缺少 wakeAt（UTC 毫秒）'))
  }
  const ids = resolveIds(params)
  for (const threadId of ids) {
    const messages = threadMessages(threadId)
    if (!messages.length) continue
    if (!snoozedUntilByThread.has(threadId)) {
      originalRoleByThread.set(threadId, messages[messages.length - 1].mailboxRole)
    }
    snoozedUntilByThread.set(threadId, wakeAt)
    for (const message of messages) message.mailboxRole = 'snoozed'
  }
  return delay({ ok: true, actionIds: ids.map((_, index) => index + 1) })
}

function demoUnsnooze(params: Record<string, unknown>): Promise<unknown> {
  installOnce()
  for (const threadId of resolveIds(params)) {
    const messages = threadMessages(threadId)
    if (!messages.length) continue
    const role = originalRoleByThread.get(threadId) ?? 'inbox'
    for (const message of messages) message.mailboxRole = role
    snoozedUntilByThread.delete(threadId)
    originalRoleByThread.delete(threadId)
  }
  return delay({ ok: true, actionIds: [] })
}

function demoSnoozedList(params: Record<string, unknown>): Promise<unknown> {
  installOnce()
  const limit = Number(params.limit ?? 60)
  const offset = Number(params.offset ?? 0)
  const items = [...snoozedUntilByThread.entries()]
    .map(([threadId, snoozedUntil]) => {
      const summary = threadSummary(threadId)
      return summary ? { ...summary, snoozedUntil } : null
    })
    .filter((item): item is ThreadItem & { snoozedUntil: number } => item !== null)
    .sort((left, right) => right.date - left.date)
  return delay({ items: items.slice(offset, offset + limit), offset, limit })
}

function demoLaterCounts(): Promise<unknown> {
  installOnce()
  return Promise.resolve({
    snoozed: snoozedUntilByThread.size,
    reminders: reminders.length,
    scheduled: scheduled.length,
  })
}

function demoReminderSet(params: Record<string, unknown>): Promise<unknown> {
  installOnce()
  const threadId = String(params.threadId ?? '')
  const at = Number(params.at ?? 0)
  if (!threadId || !Number.isFinite(at) || at <= 0) {
    return Promise.reject(new Error('缺少 threadId/at'))
  }
  const existing = reminders.find((row) => row.threadId === threadId)
  if (existing) {
    existing.remindAt = at
    existing.due = false
    if (typeof params.note === 'string') existing.note = params.note
  } else {
    reminders.push({
      threadId,
      remindAt: at,
      syncId: `demo-reminder-${reminderSeq++}`,
      due: false,
      note: typeof params.note === 'string' ? params.note : '',
    })
  }
  return delay({ ok: true })
}

function demoReminderDismiss(params: Record<string, unknown>): Promise<unknown> {
  installOnce()
  const threadId = String(params.threadId ?? '')
  const index = reminders.findIndex((row) => row.threadId === threadId)
  if (index >= 0) reminders.splice(index, 1)
  return delay({ ok: true })
}

function demoRemindersList(): Promise<unknown> {
  installOnce()
  const items = reminders
    .map((row) => {
      const summary = threadSummary(row.threadId)
      return summary ? { ...summary, remindAt: row.remindAt, syncId: row.syncId, due: row.due } : null
    })
    .filter((item) => item !== null)
    .sort((left, right) => right.remindAt - left.remindAt)
  return delay({ items })
}

function demoScheduledList(): Promise<unknown> {
  installOnce()
  return delay({ items: [...scheduled].sort((left, right) => right.sendAt - left.sendAt) })
}

function findScheduled(params: Record<string, unknown>): DemoScheduledSend | null {
  const actionId = Number(params.id ?? 0)
  return scheduled.find((send) => send.actionId === actionId) ?? null
}

function demoReschedule(params: Record<string, unknown>): Promise<unknown> {
  installOnce()
  const send = findScheduled(params)
  const sendAt = Number(params.sendAt ?? 0)
  if (!send) return Promise.reject(new Error('定时发送不存在或已结束'))
  if (!Number.isFinite(sendAt) || sendAt <= 0) return Promise.reject(new Error('缺少 sendAt'))
  send.sendAt = sendAt
  send.state = 'pending'
  return delay({ ok: true })
}

function demoSendNow(params: Record<string, unknown>): Promise<unknown> {
  installOnce()
  const send = findScheduled(params)
  if (!send || send.state !== 'pending') {
    return Promise.resolve({ ok: false, started: false })
  }
  scheduled.splice(scheduled.indexOf(send), 1)
  return delay({ ok: true, started: true })
}

function demoCancelScheduled(params: Record<string, unknown>): Promise<unknown> {
  installOnce()
  const send = findScheduled(params)
  if (!send) return Promise.resolve({ ok: false, status: 'notScheduled' })
  scheduled.splice(scheduled.indexOf(send), 1)
  return delay({ ok: true, status: 'cancelled' })
}

export const laterHandlers: Record<string, (params: Record<string, unknown>) => Promise<unknown>> = {
  'mail/snooze': demoSnooze,
  'mail/unsnooze': demoUnsnooze,
  'mail/snoozed': demoSnoozedList,
  'mail/laterCounts': () => demoLaterCounts(),
  'mail/reminderSet': demoReminderSet,
  'mail/reminderDismiss': demoReminderDismiss,
  'mail/reminders': () => demoRemindersList(),
  'outbox/scheduled': () => demoScheduledList(),
  'outbox/reschedule': demoReschedule,
  'outbox/sendNow': demoSendNow,
  'outbox/cancelScheduled': demoCancelScheduled,
}

// 供 Playwright/演示检查确认模块加载（tree-shaking 保险）
export const LATER_DEMO_FIXTURE_THREADS = () => {
  installOnce()
  return { allMessages, snoozed: [...snoozedUntilByThread.keys()], scheduled: scheduled.length }
}

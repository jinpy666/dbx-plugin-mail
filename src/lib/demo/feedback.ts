/**
 * nrhnyhjh 域：反馈（通用撤销 / 通知中心 / 已读回执）handler 与 fixture。
 *
 * 本目录与 `demo/` 的约定一致（params 为 Record<string, unknown>，返回
 * Promise），不改 `demo/index.ts` 的 switch：`feedbackHandlers` 由接入方在
 * `demoInvoke` 里统一展开（一行接线，见模块尾部注释）。
 *
 * fixture（刷新页面即恢复）：2 条未读通知（收件箱未读新邮件快照）+
 * 1 条待回执消息（「Your tickets: Lisbon to Porto」那张票，发件人请求
 * 已读回执）。undo/last 维护一个模块内存栈，动作侧（mail store patch /
 * 集成接线）用 recordDemoUndo 入栈。
 *
 * 接线方式（不改 demo/index.ts 时由集成批次完成）：
 *   import { feedbackHandlers } from '../demo/feedback'
 *   // demoInvoke 开头：
 *   const feedbackHandler = feedbackHandlers[method]
 *   if (feedbackHandler) return feedbackHandler(params)
 */

import { demoMailFlags } from './mail'
import { allMessages, delay } from './data'

/* ---------------- 状态（模块内存，刷新即恢复） ---------------- */

interface DemoNotify {
  id: number
  accountId: number
  messageId: number
  threadId: string
  sender: string
  subject: string
  date: number
  read: boolean
  withdrawn: boolean
  audible: boolean
  createdAt: number
}

interface DemoUndoEntry {
  kind: string
  label: string
  actionIds: number[]
}

let notifySeq = 1

/** 2 条未读通知：从收件箱未读邮件取最新的两封做快照 */
function seedNotifications(): DemoNotify[] {
  const unread = allMessages
    .filter((message) => !message.seen && message.mailboxRole === 'inbox')
    .sort((left, right) => right.date - left.date)
    .slice(0, 2)
  return unread.map((message) => ({
    id: notifySeq++,
    accountId: message.accountId,
    messageId: message.id,
    threadId: message.threadId,
    sender: message.fromName || message.fromAddr,
    subject: message.subject,
    date: message.date,
    read: false,
    withdrawn: false,
    audible: true,
    createdAt: message.date,
  }))
}

const notifications: DemoNotify[] = seedNotifications()
const undoStack: DemoUndoEntry[] = []

/** 演示模式动作侧记录可撤销项（mail store patch / 集成接线调用）。 */
export function recordDemoUndo(entry: { kind: string; label: string; actionIds?: number[] }) {
  undoStack.push({
    kind: entry.kind,
    label: entry.label,
    actionIds: entry.actionIds ?? [notifySeq++ + 10_000],
  })
}

/* ---------------- 已读回执 fixture ---------------- */

/** 待回执消息：票务邮件（收件箱入站邮件，语义上由发件人请求回执） */
function seedReceiptMessageId(): number {
  const target = allMessages.find((message) => message.subject.startsWith('Your tickets: Lisbon'))
  return target?.id ?? allMessages[0]?.id ?? 0
}

const receiptMessageId = seedReceiptMessageId()
const receiptAnswered = new Set<number>()

/* ---------------- handlers ---------------- */

function parseIds(params: Record<string, unknown>): number[] {
  const raw: unknown = params.ids
  return Array.isArray(raw)
    ? raw.map((id) => Number(id)).filter((id) => Number.isFinite(id) && id > 0)
    : []
}

export const feedbackHandlers: Record<string, (params: Record<string, unknown>) => Promise<unknown>> = {
  'undo/last': async () => {
    await delay(null, 60)
    const entry = undoStack.pop()
    return {
      ok: true,
      undone: entry
        ? { kind: entry.kind, label: entry.label, actionIds: [...entry.actionIds] }
        : null,
    }
  },

  'undo/action': async (params) => {
    await delay(null, 60)
    const actionId = Number(params.actionId)
    const index = undoStack.findIndex((entry) => entry.actionIds.includes(actionId))
    if (index < 0) return { ok: true, undone: false }
    undoStack.splice(index, 1)
    return { ok: true, undone: true }
  },

  'notify/list': async () => {
    await delay(null, 60)
    const items = notifications
      .slice()
      .sort((left, right) => right.createdAt - left.createdAt)
      .map((item) => ({ ...item }))
    return {
      ok: true,
      items,
      unread: items.filter((item) => !item.read && !item.withdrawn).length,
    }
  },

  'notify/dismiss': async (params) => {
    await delay(null, 60)
    const ids = parseIds(params)
    let dismissed = 0
    for (const item of notifications) {
      if (ids.includes(item.id)) {
        item.withdrawn = true
        dismissed += 1
      }
    }
    return { ok: true, dismissed }
  },

  'notify/read': async (params) => {
    await delay(null, 60)
    const ids = parseIds(params)
    const messageIds: number[] = []
    for (const item of notifications) {
      if (ids.includes(item.id)) {
        item.read = true
        item.withdrawn = true
        messageIds.push(item.messageId)
      }
    }
    // 与真实引擎一致：消息标已读（列表未读数跟着变）。
    if (messageIds.length) await demoMailFlags({ ids: messageIds, seen: true })
    return { ok: true }
  },

  'mail/receiptStatus': async (params) => {
    await delay(null, 40)
    const messageId = Number(params.messageId)
    const requested = messageId === receiptMessageId && !receiptAnswered.has(messageId)
    return {
      ok: true,
      requested,
      answered: receiptAnswered.has(messageId),
      needsConfirmation: false,
      to: ['tickets@fernwood-travel.example'],
    }
  },

  'mail/readReceipt': async (params) => {
    await delay(null, 80)
    const messageId = Number(params.messageId)
    const answer = params.answer === 'decline' ? 'decline' : 'send'
    if (messageId === receiptMessageId) receiptAnswered.add(messageId)
    return { ok: true, answer }
  },
}

/**
 * 反馈域 API（B5）：通用撤销、应用内通知中心、已读回执。
 *
 * 协议见 docs/IMPL_PLAN_FULL_PARITY.zh-CN.md §B5：
 * - `undo/last` → `{ok, undone: {kind, label, actionIds} | null}`（撤销最近
 *   一次可撤销手势：归档/移动/删除/标签/已读/星标/稍后处理/发送等）
 * - `undo/action {actionId}` → `{ok, undone}`（按 core 动作 id 精确撤销）
 * - `notify/list {since?}` / `notify/dismiss {ids}` / `notify/read {ids}`
 *   （应用内通知中心；插件只取数据，系统通知仍由 core/宿主派发）
 * - `mail/receiptStatus {messageId}` / `mail/readReceipt {messageId, answer}`
 *   （RFC 8098 已读回执，一次性应答）
 *
 * legacy 引擎没有这些能力，后端显式返回 -32004。
 */

import { call } from './common'
import { demoEnabled } from '../demo'
import { feedbackHandlers } from '../demo/feedback'

/**
 * 演示模式直连：反馈 handler 在 demo/feedback.ts（不改 demo/index.ts）。
 * 有宿主 Sidecar 时仍走 `call()` 正常链路。
 */
function demoCall<T>(method: string, params: object = {}): Promise<T> | null {
  if (!demoEnabled) return null
  const handler = feedbackHandlers[method]
  if (!handler) return null
  return handler(params as Record<string, unknown>) as Promise<T>
}

/** 被撤销的一批动作（core pending_actions 手势） */
export interface UndoneAction {
  /** core 动作类型：archive / trash / move / send / star / snooze / … */
  kind: string
  /** 后端中文兜底文案（前端优先按 kind 走 undo.kind.* i18n） */
  label: string
  /** 该手势包含的 core 动作 id（undo/action 可按 id 撤销） */
  actionIds: number[]
}

export interface UndoResult {
  ok: boolean
  /** null = 窗口内没有可撤销项 */
  undone: UndoneAction | null
}

/** 通知中心条目：outbox 通知快照 + 消息已读状态 */
export interface NotifyItem {
  /** outbox 通知 id（dismiss/read 的入参） */
  id: number
  accountId: number
  messageId: number | null
  /** core 会话 id（数字）；demo 模式是字符串（v1 ThreadItem 语义） */
  threadId: number | string | null
  /** 发件人显示名，退回地址 */
  sender: string
  subject: string
  /** 消息日期（UTC 毫秒）；消息被删时回退通知入队时间 */
  date: number
  /** 消息已读 */
  read: boolean
  /** 通知已撤回 */
  withdrawn: boolean
  audible?: boolean
  createdAt?: number
}

export interface NotifyList {
  ok: boolean
  items: NotifyItem[]
  /** 其中未读未撤回的条数 */
  unread: number
}

/** 已读回执请求状态（一次性：answered / requested=false 后不再询问） */
export interface ReceiptStatus {
  ok: boolean
  /** 现在还可以应答（core answerable 判定） */
  requested: boolean
  /** 本地已处理过（receipt_handled） */
  answered: boolean
  needsConfirmation: boolean
  /** 回执去向地址 */
  to: string[]
}

/* ---------------- 通用撤销 ---------------- */

export function undoLast(): Promise<UndoResult> {
  return demoCall<UndoResult>('undo/last') ?? call('undo/last')
}

export function undoAction(actionId: number): Promise<{ ok: boolean; undone: boolean }> {
  return demoCall('undo/action', { actionId }) ?? call('undo/action', { actionId })
}

/* ---------------- 通知中心 ---------------- */

export function notifyList(since?: number): Promise<NotifyList> {
  const params = since === undefined ? {} : { since }
  return demoCall<NotifyList>('notify/list', params) ?? call('notify/list', params)
}

export function notifyDismiss(ids: number[]): Promise<{ ok: boolean; dismissed?: number }> {
  return demoCall('notify/dismiss', { ids }) ?? call('notify/dismiss', { ids })
}

export function notifyRead(ids: number[]): Promise<{ ok: boolean }> {
  return demoCall('notify/read', { ids }) ?? call('notify/read', { ids })
}

/* ---------------- 已读回执 ---------------- */

export function receiptStatus(messageId: number): Promise<ReceiptStatus> {
  return demoCall('mail/receiptStatus', { messageId }) ?? call('mail/receiptStatus', { messageId })
}

export function answerReadReceipt(
  messageId: number,
  answer: 'send' | 'decline',
): Promise<{ ok: boolean }> {
  return demoCall('mail/readReceipt', { messageId, answer }) ?? call('mail/readReceipt', { messageId, answer })
}

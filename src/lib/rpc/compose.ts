/**
 * 撰写域 API：草稿、发件箱与发送（从 lib/rpc.ts 拆出，类型与方法保持不变）。
 */

import { call, SEND_TIMEOUT } from './common'

export interface DraftAttachment {
  name: string
  path: string
  mime: string
  size: number
}

export interface Draft {
  id: number
  accountId: number
  toAddrs: string[]
  ccAddrs: string[]
  bccAddrs: string[]
  subject: string
  bodyHtml: string
  attachments: DraftAttachment[]
  inReplyTo: string
  references: string[]
  updatedAt: number
  createdAt: number
}

export interface OutboxItem {
  id: number
  accountId: number
  accountEmail: string
  toAddrs: string[]
  ccAddrs: string[]
  bccAddrs: string[]
  subject: string
  bodyHtml: string
  attachments: DraftAttachment[]
  scheduledAt: number
  status: string
  error: string
  attempts: number
  createdAt: number
  sentAt: number
  inReplyTo: string
  references: string[]
}

/* ---------------- 撰写 ---------------- */

export function sendMail(payload: {
  accountId: number
  /** 逐封 From 身份地址；缺省用账户默认身份 */
  fromEmail?: string
  to: string[]
  cc: string[]
  bcc: string[]
  subject: string
  html: string
  attachments: DraftAttachment[]
  inReplyTo?: string
  references?: string[]
  draftId?: number
  mode?: 'now' | 'delay' | 'schedule'
  delaySeconds?: number
  scheduledAt?: number
}): Promise<{ outboxId: number; scheduledAt: number; undoSeconds: number }> {
  return call('compose/send', payload, SEND_TIMEOUT)
}

export function listDrafts(): Promise<{ items: Draft[] }> {
  return call('draft/list')
}

export function saveDraft(draft: Draft & { fromEmail?: string }): Promise<{ id: number; updatedAt: number }> {
  return call('draft/save', draft as unknown as Record<string, unknown>)
}

export function deleteDraft(id: number): Promise<{ ok: boolean }> {
  return call('draft/delete', { id })
}

export function listOutbox(): Promise<{ items: OutboxItem[] }> {
  return call('outbox/list')
}

export function cancelOutbox(id: number): Promise<{ canceled: boolean }> {
  return call('outbox/cancel', { id })
}

export function retryOutbox(id: number): Promise<{ ok: boolean }> {
  return call('outbox/retry', { id })
}

export function deleteOutbox(id: number): Promise<{ ok: boolean }> {
  return call('outbox/delete', { id })
}

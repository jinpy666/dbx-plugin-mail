/**
 * 演示模式：撰写/草稿/发件箱与附件文件选择（fs/*）handler
 */

import type { Draft, DraftAttachment, OutboxItem } from '../rpc'
import { accounts, delay, demoDirs, now, settings } from './data'

export const drafts: Draft[] = []
export const outbox: OutboxItem[] = []

let draftId = 0
let outboxId = 0

export function demoComposeSend(params: Record<string, unknown>): Promise<unknown> {
  const id = ++outboxId
  const scheduledAt = Number(params.scheduledAt ?? now + 5000)
  outbox.unshift({
    id,
    accountId: Number(params.accountId ?? 1),
    accountEmail: accounts[0].email,
    toAddrs: (params.to as string[]) ?? [],
    ccAddrs: (params.cc as string[]) ?? [],
    bccAddrs: (params.bcc as string[]) ?? [],
    subject: String(params.subject ?? ''),
    bodyHtml: String(params.html ?? ''),
    attachments: (params.attachments as DraftAttachment[]) ?? [],
    scheduledAt,
    status: 'queued',
    error: '',
    attempts: 0,
    createdAt: Date.now(),
    sentAt: 0,
    inReplyTo: String(params.inReplyTo ?? ''),
    references: (params.references as string[]) ?? [],
  })
  window.setTimeout(() => {
    const item = outbox.find((entry) => entry.id === id)
    if (item && item.status === 'queued') {
      item.status = 'sent'
      item.sentAt = Date.now()
    }
  }, 4000)
  return delay({ outboxId: id, scheduledAt, undoSeconds: settings.undoDelay }, 300)
}

export function demoDraftList(): Promise<unknown> {
  return Promise.resolve({ items: drafts })
}

export function demoDraftSave(params: Record<string, unknown>): Promise<unknown> {
  const incoming = params as unknown as Draft
  const id = incoming.id || ++draftId
  const record: Draft = { ...incoming, id, updatedAt: Date.now(), createdAt: incoming.createdAt || Date.now() }
  const index = drafts.findIndex((item) => item.id === id)
  if (index >= 0) drafts[index] = record
  else drafts.unshift(record)
  return delay({ id, updatedAt: record.updatedAt }, 60)
}

export function demoDraftDelete(params: Record<string, unknown>): Promise<unknown> {
  const index = drafts.findIndex((item) => item.id === Number(params.id))
  if (index >= 0) drafts.splice(index, 1)
  return Promise.resolve({ ok: true })
}

export function demoOutboxList(): Promise<unknown> {
  return Promise.resolve({ items: outbox })
}

export function demoOutboxCancel(params: Record<string, unknown>): Promise<unknown> {
  const item = outbox.find((entry) => entry.id === Number(params.id))
  if (!item) return Promise.reject(new Error('邮件不存在'))
  if (item.status === 'sent') return Promise.reject(new Error('邮件已经发出，无法撤销'))
  item.status = 'canceled'
  return Promise.resolve({ canceled: true })
}

export function demoOutboxRetry(params: Record<string, unknown>): Promise<unknown> {
  const item = outbox.find((entry) => entry.id === Number(params.id))
  if (item) {
    item.status = 'queued'
    item.error = ''
    item.scheduledAt = Date.now()
  }
  return Promise.resolve({ ok: true })
}

export function demoOutboxDelete(params: Record<string, unknown>): Promise<unknown> {
  const index = outbox.findIndex((entry) => entry.id === Number(params.id))
  if (index >= 0) outbox.splice(index, 1)
  return Promise.resolve({ ok: true })
}

export function demoFsDirs(params: Record<string, unknown>): Promise<unknown> {
  return Promise.resolve({
    path: String(params.path ?? 'C:\\Users\\demo'),
    parent: 'C:\\Users',
    entries: demoDirs.slice(0, 3),
    roots: [{ name: 'C:\\', path: 'C:\\' }],
    shortcuts: demoDirs,
    writable: true,
  })
}

export function demoFsFiles(): Promise<unknown> {
  return Promise.resolve({
    items: [
      { name: '报价单.xlsx', path: 'C:\\Users\\demo\\Documents\\报价单.xlsx', size: 240_000, mtime: now },
      { name: 'logo.png', path: 'C:\\Users\\demo\\Documents\\logo.png', size: 84_000, mtime: now },
      { name: '会议纪要.pdf', path: 'C:\\Users\\demo\\Documents\\会议纪要.pdf', size: 520_000, mtime: now },
    ],
  })
}

export function demoFsReadFile(params: Record<string, unknown>): Promise<unknown> {
  return Promise.resolve({
    name: 'logo.png',
    path: String(params.path ?? ''),
    mime: 'image/png',
    size: 84_000,
    dataBase64: '',
  })
}

export function demoFsSaveUpload(params: Record<string, unknown>): Promise<unknown> {
  return Promise.resolve({
    name: String(params.name ?? 'file.bin'),
    path: `C:\\Users\\demo\\AppData\\Roaming\\dbx-mail\\tmp\\${String(params.name ?? 'file.bin')}`,
    mime: 'application/octet-stream',
    size: 1024,
  })
}

export function demoFsDefaultDir(): Promise<unknown> {
  return Promise.resolve({ path: 'C:\\Users\\demo\\Downloads\\DBX 邮件' })
}

export function demoFsSaveAttachment(): Promise<unknown> {
  return Promise.resolve({ path: 'C:\\Users\\demo\\Downloads\\DBX 邮件\\tickets.pdf' })
}

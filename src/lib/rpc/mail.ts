/**
 * 邮件域 API：邮箱/会话/消息/附件、标签、文件夹、搜索与保存搜索、
 * 同步、退订与拉黑（从 lib/rpc.ts 拆出，类型与方法保持不变）。
 */

import { call, NETWORK_TIMEOUT } from './common'
import type { Participant } from './common'
import { demoEnabled } from '../demo'
import { mailExtraHandlers } from '../demo/mail'

export interface Mailbox {
  id: number
  accountId: number
  name: string
  delimiter: string
  role: string
  unread: number
  total: number
  uidValidity: number
  lastUid: number
  selectable: boolean
  /** 该文件夹下还能建子文件夹 */
  canCreateChildren?: boolean
  /** 可重命名（系统文件夹为 false） */
  canRename?: boolean
  /** 可删除（系统文件夹为 false） */
  canDelete?: boolean
  /** 被用户隐藏（邮件仍同步，只是不在侧栏） */
  hidden?: boolean
  /** 参与后台同步（IMAP 可暂停） */
  synced?: boolean
  sortOrder: number
}

/** core 标签（含账户标签与自动分类） */
export interface MailLabel {
  id: number
  name: string
  /** #rrggbb */
  color: string
  /** IMAP keyword（自动分类为空） */
  keyword: string
  position: number
  ownerAccountId: number | null
  /** 上游自动分类（Marketing/News/Social/Pitch），不可删除 */
  isAuto: boolean
  /** Gmail 标签列表可见性（上游 #253；其他标签恒为 show） */
  listVisibility?: 'show' | 'showIfUnread' | 'hide'
}

export interface UnsubscribeOffer {
  kind: 'oneClick' | 'mailto' | 'website'
  host?: string
  from?: string
  to?: string
  subject?: string
  url?: string
}

export type UnsubscribeOutcome =
  | { kind: 'oneClick' }
  | { kind: 'mailtoSent' }
  | { kind: 'needsBrowser'; url: string }

export interface BlockOffer {
  address: string
  inboxCount: number
}

/** 保存的搜索（core Settings.saved_searches） */
export interface SavedSearch {
  id: number
  name: string
  /** 与搜索框同一语法 */
  query: string
  profileId?: string
}

export interface BlockResult {
  address: string
  actionIds: number[]
  moved: number
}

/** Outlook 后续标记三态：未标记 / 待跟进（红旗） / 已完成（绿勾） */
export type FlagStatus = 'notFlagged' | 'flagged' | 'complete'

export interface ThreadItem {
  threadId: string
  subject: string
  snippet: string
  date: number
  fromName: string
  fromAddr: string
  toAddrs: string[]
  accountId: number
  accountEmail: string
  accountColor: string
  mailboxId: number
  mailboxRole: string
  latestId: number
  count: number
  unread: number
  flagged: boolean
  /** Outlook 后续标记状态：notFlagged / flagged / complete */
  flagStatus?: FlagStatus
  /** Outlook 后续标记截止时间（毫秒时间戳） */
  flagDueAt?: number | null
  hasAttachments: boolean
  answered: boolean
  /** 会话里有高重要度邮件（flectar 提供；legacy/demo 无标记时缺省） */
  highImportance?: boolean
  participants: Participant[]
  /** 会话上的 core 标签 id */
  labelIds: number[]
}

export interface MessageSummary {
  id: number
  accountId: number
  mailboxId: number
  mailboxRole: string
  uid: number | null
  messageId: string
  threadId: string
  subject: string
  fromName: string
  fromAddr: string
  toAddrs: string[]
  ccAddrs: string[]
  date: number
  size: number
  snippet: string
  seen: boolean
  flagged: boolean
  /** Outlook 后续标记状态：notFlagged / flagged / complete */
  flagStatus?: FlagStatus
  /** Outlook 后续标记截止时间（毫秒时间戳） */
  flagDueAt?: number | null
  answered: boolean
  draft: boolean
  hasAttachments: boolean
  /** 该邮件以高重要度发送（flectar 提供；legacy/demo 无标记时缺省） */
  highImportance?: boolean
  bodyLoaded: boolean
}

export interface Attachment {
  index: number
  filename: string
  mime: string
  size: number
  contentId: string
  inline: boolean
}

export interface MessageDetail extends MessageSummary {
  textBody: string
  htmlBody: string
  attachments: Attachment[]
  inReplyTo: string
  references: string[]
  accountEmail: string
  accountName: string
  signature: string
}

export interface ThreadPage {
  items: ThreadItem[]
  offset: number
  limit: number
}

/* ---------------- 同步 ---------------- */

export function syncNow(params: { accountId?: number; mailboxId?: number; limit?: number } = {}): Promise<{
  reports: unknown[]
  errors: string[]
}> {
  return call('sync/now', params, NETWORK_TIMEOUT)
}

export function syncStatus(): Promise<{
  running: number[]
  progress: Array<{ accountId: number; mailbox: string; done: number; total: number }>
  log: Array<{ accountId: number; at: number; ok: boolean; message: string }>
}> {
  return call('sync/status')
}

/* ---------------- 邮件列表 ---------------- */

export function listThreads(params: {
  mailboxId?: number
  role?: string
  accountId?: number
  labelId?: number
  query?: string
  kind?: 'all' | 'unread' | 'flagged' | 'files'
  /** W4-A 分栏：important=重点 / other=其他（legacy 与 demo 之外的引擎忽略） */
  tab?: 'important' | 'other'
  /** W5-A Profile：'default' 之外的已建 Profile id → 后端按其账户集合过滤；
   * legacy 引擎与 demo 外的旧实现忽略（降级为不过滤） */
  profileId?: string
  limit?: number
  offset?: number
}): Promise<ThreadPage> {
  return call('mail/list', params)
}

/** W4-A：标记全部已读（默认引擎走 core；legacy 直写本地缓存）。 */
export function markAllRead(
  params: { view?: string; accountId?: number; folderId?: number; profileId?: string } = {},
): Promise<{ updated: number }> {
  if (demoEnabled) {
    const handler = mailExtraHandlers['mail/markAllRead']
    if (handler) return handler(params as Record<string, unknown>) as Promise<{ updated: number }>
  }
  return call('mail/markAllRead', params)
}

/** W4-A：把会话移到重点/其他分栏（仅默认引擎；legacy 返回 -32004）。 */
export function routeTab(
  threadId: string,
  target: 'important' | 'other',
): Promise<Record<string, never>> {
  if (demoEnabled) {
    const handler = mailExtraHandlers['mail/routeTab']
    if (handler) {
      return handler({ threadId, target }) as Promise<Record<string, never>>
    }
  }
  return call('mail/routeTab', { threadId, target })
}

export function mailboxList(params: {
  accountId?: number
  includeHidden?: boolean
} = {}): Promise<{ items: Mailbox[] }> {
  return call('mailbox/list', params)
}

/* ---------------- 标签 ---------------- */

export function labelList(): Promise<{ items: MailLabel[] }> {
  return call('label/list')
}

export function labelSave(payload: {
  id?: number
  name: string
  color?: string
  position?: number
  ownerAccountId?: number
  listVisibility?: 'show' | 'showIfUnread' | 'hide'
}): Promise<{ label: MailLabel }> {
  return call('label/save', payload)
}

export function labelDelete(id: number): Promise<{ deleted: boolean }> {
  return call('label/delete', { id })
}

export function assignLabels(payload: {
  threadIds?: number[]
  messageIds?: number[]
  labelId: number
  assigned: boolean
}): Promise<{ ok: boolean; actionIds?: number[] }> {
  return call('mail/labels', payload, NETWORK_TIMEOUT)
}

/* ---------------- 文件夹 ---------------- */

export function createFolder(payload: {
  accountId: number
  name: string
  parentId?: number
}): Promise<{ ok: boolean }> {
  return call('mailbox/create', payload, NETWORK_TIMEOUT)
}

export function renameFolder(mailboxId: number, name: string): Promise<{ ok: boolean }> {
  return call('mailbox/rename', { mailboxId, name }, NETWORK_TIMEOUT)
}

export function deleteFolder(mailboxId: number): Promise<{ ok: boolean }> {
  return call('mailbox/delete', { mailboxId }, NETWORK_TIMEOUT)
}

export function setFolderHidden(mailboxId: number, hidden: boolean): Promise<{ ok: boolean }> {
  return call('mailbox/hidden', { mailboxId, hidden }, NETWORK_TIMEOUT)
}

export function setFolderSynced(mailboxId: number, synced: boolean): Promise<{ ok: boolean }> {
  return call('mailbox/synced', { mailboxId, synced }, NETWORK_TIMEOUT)
}

/* ---------------- 退订 / 拉黑 ---------------- */

export function unsubscribeOffer(messageId: number): Promise<{ offer: UnsubscribeOffer | null }> {
  return call('unsubscribe/offer', { messageId })
}

export function unsubscribeRun(messageId: number): Promise<{ outcome: UnsubscribeOutcome }> {
  return call('unsubscribe/run', { messageId }, NETWORK_TIMEOUT)
}

export function blockOffer(address: string): Promise<{ offer: BlockOffer | null }> {
  return call('block/offer', { address })
}

export function blockSender(address: string): Promise<{ result: BlockResult }> {
  return call('block/sender', { address }, NETWORK_TIMEOUT)
}

export function unblockSender(address: string): Promise<{ ok: boolean }> {
  return call('block/unblock', { address }, NETWORK_TIMEOUT)
}

/* ---------------- 保存的搜索 ---------------- */

export function savedSearches(): Promise<{ items: SavedSearch[] }> {
  return call('search/saved')
}

export function saveSearch(payload: {
  id?: number
  name: string
  query: string
  profileId?: string
}): Promise<{ search: SavedSearch }> {
  return call('search/save', payload)
}

export function deleteSavedSearch(id: number): Promise<{ deleted: boolean }> {
  return call('search/delete', { id })
}

export function loadThread(accountId: number, threadId: string): Promise<{ items: MessageSummary[] }> {
  return call('mail/thread', { accountId, threadId })
}

export function openMessage(id: number, network = true): Promise<MessageDetail> {
  return call('mail/open', { id, network }, NETWORK_TIMEOUT)
}

export function setFlags(
  ids: number[],
  flags: {
    seen?: boolean
    flagged?: boolean
    answered?: boolean
    flagStatus?: FlagStatus
    flagDueAt?: number | null
    threadId?: string
    threadIds?: number[]
  },
): Promise<{ ok: boolean }> {
  return call('mail/flags', { ids, ...flags }, NETWORK_TIMEOUT)
}

export function moveMessages(
  ids: number[],
  destination: { kind: 'archive' | 'trash' | 'junk' | 'notjunk' | 'mailbox'; mailboxId?: number },
): Promise<{ ok: boolean }> {
  return call('mail/move', { ids, destination }, NETWORK_TIMEOUT)
}

export function readPart(id: number, index: number): Promise<{ name: string; mime: string; size: number; dataBase64: string }> {
  return call('mail/part', { id, index }, NETWORK_TIMEOUT)
}

export function exportEml(ids: number[], dir = ''): Promise<{ paths: string[]; dir: string }> {
  return call('mail/export', { ids, dir }, NETWORK_TIMEOUT)
}

export function importEml(accountId: number, mailboxId: number, path: string): Promise<{ id: number }> {
  return call('mail/import', { accountId, mailboxId, path }, NETWORK_TIMEOUT)
}

export function fetchRemoteImage(url: string): Promise<{ mime: string; dataUrl: string }> {
  return call('mail/fetchImage', { url }, 40_000)
}

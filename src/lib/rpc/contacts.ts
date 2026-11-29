/**
 * 联系人域 API（core 接管面，B9）
 *
 * `contact/*` 走 flectar 引擎（legacy 回退会得到 -32004）；
 * `contacts/list` 是旧只读参与者列表，语义保留。
 * 形状与 backend/src/engine/contacts.rs 的 record_json / connection_json 一一对应。
 */

import { call } from './common'
import type { Participant } from './common'

/* ---------------- 类型（协议 camelCase） ---------------- */

/** 一个邮箱/电话条目；`key` 是 vCard 属性定位，编辑新增时为空 */
export interface ContactValue {
  key: string
  value: string
  label: string
  /** 1 最优先，100 表示未声明 */
  preference: number
}

export type ContactSync =
  | 'local'
  | 'detached'
  | 'synced'
  | 'pending'
  | 'conflict'
  | 'unavailable'
  | `failed:${string}`

/** 完整联系人记录（多邮箱/多电话/组织/头像哈希） */
export interface ContactRecord {
  id: number
  name: string
  email: string
  phone: string
  company: string
  jobTitle: string
  website: string
  birthday: string
  postalAddress: string
  notes: string
  tags: string
  isFavorite: boolean
  interactions: number
  lastInteracted: number | null
  /** 发现过此联系人的账户（邮件往来派生） */
  accountIds: number[]
  /** true = 已保存（本地或 CardDAV），false = 邮件派生建议 */
  isManaged: boolean
  /** 乐观锁版本；保存/删除/合并都要带上 */
  revision: number
  emails: ContactValue[]
  phones: ContactValue[]
  /** 地址簿来源名；本地条目为 null */
  source: string | null
  readOnly: boolean
  sync: ContactSync
  photoHash: string | null
}

export interface ContactListCursor {
  isFavorite: boolean
  sortName: string
  email: string
  id: number
}

export interface ContactListResult {
  items: ContactRecord[]
  total: number
  favoriteCount: number
  suggestionCount: number
  accounts: Array<{ accountId: number; count: number }>
  nextCursor: ContactListCursor | null
}

/** 撰写补全/搜索建议（按互动频率排名） */
export interface ContactSuggestion {
  name: string | null
  email: string
  interactions: number
}

export type ContactConnectionKind = 'carddav' | 'google'
export type ContactConnectionStatus = 'connected' | 'disabled' | 'error'

export interface ContactConnection {
  /** core 按账户键控连接：connectionId === accountId */
  connectionId: number
  accountId: number
  kind: ContactConnectionKind
  status: ContactConnectionStatus
  addressbook: string
  url: string
  username: string
  enabled: boolean
  lastError: string | null
}

export interface ContactAddressBook {
  id: number
  accountId: number
  url: string
  displayName: string | null
  readOnly: boolean
  enabled: boolean
  isDefault: boolean
  lastSyncedAt: number | null
}

export interface ContactImportRow {
  name: string
  email: string
  emails: string[]
  isNew: boolean
  conflict: boolean
}

export interface ContactImportCounts {
  new: number
  duplicates: number
  unreadable: number
}

export type ContactImportProblem = 'tooLarge' | 'tooManyContacts'

export interface ContactImportPreviewResult {
  preview: ContactImportRow[]
  counts: ContactImportCounts
  problem: { code: ContactImportProblem; new: number; duplicates: number; unreadable: number } | null
}

export type ContactImportStrategy = 'merge' | 'new' | 'copy'

export interface ContactImportResult {
  ok: boolean
  imported: number
  merged: number
  copied: number
  skipped: number
  unreadable: number
}

export type ContactResolveStrategy = 'keepLocal' | 'keepServer' | 'local' | 'server' | 'merge'

export interface ContactConnectResult {
  pending: boolean
  connection: ContactConnection | null
  connectionId: number | null
  /** pending=true 时返回授权地址（Google Contacts 两段式） */
  authorizeUrl?: string
  addressbooks?: ContactAddressBook[]
}

export type ContactConnectStatus = 'idle' | 'pending' | 'connected' | 'error'

export interface ContactConnectStatusResult {
  status: ContactConnectStatus
  connection?: ContactConnection
  addressbooks?: ContactAddressBook[]
  authorizeUrl?: string
  error?: string
}

export interface ContactExportResult {
  path: string
  bytes: number
  count: number
}

export interface ContactPhotoResult {
  dataBase64: string | null
  mime: string | null
}

/* ---------------- legacy 只读参与者列表（语义保留） ---------------- */

export function listContacts(): Promise<{ items: Participant[] }> {
  return call('contacts/list')
}

/* ---------------- 列表 / 详情 ---------------- */

export function contactList(params: {
  accountId?: number
  query?: string
  limit?: number
  offset?: number
  favoritesOnly?: boolean
  suggestionsOnly?: boolean
  cursor?: ContactListCursor
} = {}): Promise<ContactListResult> {
  return call('contact/list', params)
}

export function contactSave(contact: Partial<ContactRecord>): Promise<{ contact: ContactRecord }> {
  return call('contact/save', { contact })
}

export function contactDelete(id: number, revision: number): Promise<{ deleted: boolean }> {
  return call('contact/delete', { id, revision })
}

export function contactResolve(
  id: number,
  strategy: ContactResolveStrategy,
  revision?: number,
): Promise<{ contact: ContactRecord }> {
  return call('contact/resolve', { id, strategy, revision: revision ?? 0 })
}

/* ---------------- 补全 / 头像 ---------------- */

export function contactSuggest(text: string, limit = 8): Promise<{ items: ContactSuggestion[] }> {
  return call('contact/suggest', { text, limit })
}

/** 撰写器 To 前缀补全（core `list_contacts`，尊重「所有账户联系人」设置） */
export function contactAutocomplete(
  text: string,
  accountId?: number,
  limit = 8,
): Promise<{ items: ContactSuggestion[] }> {
  return call('contact/autocomplete', { text, accountId, limit })
}

export function contactPhoto(id?: number, hash?: string): Promise<ContactPhotoResult> {
  return call('contact/photo', { id, hash })
}

/* ---------------- vCard 导入导出 ---------------- */

export function contactImportPreview(path: string): Promise<ContactImportPreviewResult> {
  return call('contact/importPreview', { path })
}

export function contactImport(
  path: string,
  strategy: ContactImportStrategy,
  accountId?: number,
): Promise<ContactImportResult> {
  return call('contact/import', { path, strategy, accountId })
}

export function contactExport(dir: string, accountId?: number): Promise<ContactExportResult> {
  return call('contact/export', { dir, accountId })
}

export function contactClearSuggestions(): Promise<{ removed: number }> {
  return call('contact/clearSuggestions')
}

/* ---------------- 连接（CardDAV / Google Contacts） ---------------- */

export function contactConnections(): Promise<{ items: ContactConnection[] }> {
  return call('contact/connections')
}

export function contactConnect(params: {
  accountId: number
  kind: ContactConnectionKind
  url?: string
  username?: string
  password?: string
}): Promise<ContactConnectResult> {
  return call('contact/connect', params, 30_000)
}

/** Google Contacts 授权进度轮询（connectionId = accountId） */
export function contactConnectStatus(connectionId: number): Promise<ContactConnectStatusResult> {
  return call('contact/connectStatus', { connectionId })
}

export function contactDisconnect(connectionId: number): Promise<{ ok: boolean }> {
  return call('contact/disconnect', { connectionId })
}

export function contactSetEnabled(
  connectionId: number,
  enabled: boolean,
): Promise<{ ok: boolean; enabled: boolean }> {
  return call('contact/setEnabled', { connectionId, enabled })
}

export function contactAddressbooks(connectionId: number): Promise<{ items: ContactAddressBook[] }> {
  return call('contact/addressbooks', { connectionId })
}

/**
 * 云端文件域 API（B11，协议见 docs/IMPL_PLAN_FULL_PARITY.zh-CN.md §B11）。
 *
 * 覆盖：JMAP/WebDAV 云存储浏览（`files/list`）、邮件附件搜索（`files/search`，
 * 数据源=本地缓存附件表）、下载/预览（`files/download`，B7 `mail/part`
 * 同一 base64 语义）、离线标记（`files/offlineSet`）、上传（`files/upload`）
 * 与链接服务（`link/list|add|remove|share`，core links 能力）。
 *
 * 能力探测优先：`files/capabilities` 不可用时前端隐藏入口功能（视图显示
 * 说明卡），不假装支持。文件预览不新增协议：前端拿到 base64 后按
 * `classifyPreviewKind`（B7 PreviewLayer 导出）用 data URL/blob 渲染。
 *
 * legacy 引擎没有文件存储能力，后端显式返回 -32004。
 */

import { call, NETWORK_TIMEOUT } from './common'
import { demoEnabled } from '../demo'
import { filesboxHandlers } from '../demo/filesbox'

/**
 * 演示模式直连：files 域 handler 在 demo/filesbox.ts（不改 demo/index.ts，
 * 接线方式与 calendarHandlers 相同）。
 */
function demoCall<T>(method: string, params: object = {}): Promise<T> | null {
  if (!demoEnabled) return null
  const handler = filesboxHandlers[method]
  if (!handler) return null
  return handler(params as Record<string, unknown>) as Promise<T>
}

function invoke<T>(method: string, params: object = {}, timeoutMs?: number): Promise<T> {
  const demo = demoCall<T>(method, params)
  if (demo) return demo
  return timeoutMs ? call<T>(method, params, timeoutMs) : call<T>(method, params)
}

/* ---------------- 类型 ---------------- */

/** 存储类别：JMAP 服务器文件存储或 WebDAV */
export type FilesKind = 'jmap' | 'webdav'

/** 具备文件存储能力的账户 */
export interface FilesAccount {
  accountId: number
  email: string
  displayName?: string | null
  kinds: FilesKind[]
}

/** 链接服务（Nextcloud / 账户级 Google Drive / OneDrive） */
export interface LinkServiceInfo {
  id: number
  kind: 'nextcloud' | 'googleDrive' | 'oneDrive'
  accountId?: number | null
  serverUrl: string
  loginName: string
  displayName: string
}

/** 能力探测结果；不可用时 available=false 且带 reason */
export interface FilesCapabilities {
  available: boolean
  reason?: string | null
  kinds: FilesKind[]
  accounts: FilesAccount[]
  linkServices: LinkServiceInfo[]
}

/** 目录/附件条目（附件条目带 source:"attachment" 与邮件元数据） */
export interface CloudFileItem {
  id: string
  /** storage（目录树节点）或 attachment（附件搜索结果） */
  source?: 'storage' | 'attachment'
  name: string
  kind: 'file' | 'dir'
  size?: number
  mime?: string | null
  /** 存储节点是 ISO 字符串；附件是毫秒时间戳 */
  modifiedAt?: string | number | null
  /** 完整协议路径（目录导航用） */
  path?: string
  /** 离线副本标记（core pin 状态的本层记录） */
  offline?: boolean
  mayWrite?: boolean
  mayShare?: boolean
  /** 附件专属元数据 */
  accountId?: number
  threadId?: number | null
  sender?: string
  subject?: string
  cached?: boolean
}

/** 目录列表（`offlineView` 表示当前是离线缓存视图） */
export interface FilesListing {
  items: CloudFileItem[]
  cursor?: string | null
  path: string
  breadcrumb: string[]
  offlineView: boolean
  quota: string
  canCreate: boolean
}

export interface FileDownload {
  dataBase64: string
  mime: string
  name: string
}

export interface LinkShareResult {
  url: string
  name: string
  size: number
  serviceId: number
}

/* ---------------- 能力探测与目录浏览 ---------------- */

export function filesCapabilities(): Promise<FilesCapabilities> {
  return invoke('files/capabilities')
}

export function filesList(params: { accountId: number; path?: string; cursor?: string }): Promise<FilesListing> {
  return invoke('files/list', params, NETWORK_TIMEOUT)
}

/* ---------------- 附件搜索（本地缓存附件表） ---------------- */

export function filesSearch(params: {
  query: string
  accountId?: number
  mime?: string
  minSize?: number
  maxSize?: number
}): Promise<{ items: CloudFileItem[]; cursor?: string | null }> {
  return invoke('files/search', params)
}

/* ---------------- 下载 / 离线 / 上传 ---------------- */

export function filesDownload(params: {
  id: string
  source?: 'storage' | 'attachment'
  accountId?: number
}): Promise<FileDownload> {
  return invoke('files/download', params, NETWORK_TIMEOUT)
}

export function filesOfflineSet(params: { id: string; offline: boolean; accountId: number }): Promise<{ ok: boolean }> {
  return invoke('files/offlineSet', params)
}

export function filesUpload(params: {
  accountId: number
  path: string
  name: string
  dataBase64: string
}): Promise<{ item: CloudFileItem | null }> {
  return invoke('files/upload', params, NETWORK_TIMEOUT)
}

/* ---------------- 链接服务 ---------------- */

export function linkList(): Promise<{ items: LinkServiceInfo[] }> {
  return invoke('link/list')
}

export function linkAdd(config: { serverUrl: string; loginName: string; appPassword: string }): Promise<{
  ok: boolean
  service: LinkServiceInfo
}> {
  return invoke('link/add', { config })
}

export function linkRemove(id: number): Promise<{ ok: boolean }> {
  return invoke('link/remove', { id })
}

export function linkShare(params: {
  fileId: string
  source?: 'storage' | 'attachment'
  accountId?: number
  serviceId?: number
}): Promise<LinkShareResult> {
  return invoke('link/share', params, NETWORK_TIMEOUT)
}

/**
 * 存储域 API（B6 新建）：统计/快照/清理/导出。
 *
 * 与 lib/rpc/index.ts 的既有域模块并列；组件按本批次约定直接从这里导入
 * （index.ts 不归本批次所有，不做重导出）。
 */

import { call, DEFAULT_TIMEOUT, NETWORK_TIMEOUT } from './common'

/** 每账户占用（口径：数据库里消息原始大小合计，不含索引与缓存） */
export interface AccountStorageStat {
  accountId: number
  email: string
  bytes: number
  messages: number
}

export interface StorageStats {
  /** 引擎数据目录全部文件之和（库、缓存、正文与附件） */
  bytes: number
  byAccount: AccountStorageStat[]
  scope: string
}

export function storageStats(): Promise<StorageStats> {
  return call('storage/stats')
}

export interface SnapshotResult {
  path: string
  bytes: number
  /** core DatabaseSnapshotManifest（camelCase 直传） */
  manifest?: Record<string, unknown>
}

/** 创建数据库快照（三库 + 版本化清单；目标目录由后端生成，必须不存在） */
export function storageSnapshot(dir?: string): Promise<SnapshotResult> {
  return call('storage/snapshot', { ...(dir ? { dir } : {}) }, NETWORK_TIMEOUT)
}

export interface CleanupSettings {
  trashDays: number
  junkDays: number
}

export function storageCleanup(): Promise<CleanupSettings> {
  return call('storage/cleanup')
}

/** 设保留天数（folderRole: trash | spam；days 0 = 不清） */
export function storageCleanupSet(
  folderRole: 'trash' | 'spam',
  days: number,
): Promise<{ ok: boolean; trashDays: number; junkDays: number }> {
  return call('storage/cleanupSet', { folderRole, days }, DEFAULT_TIMEOUT)
}

/** 立刻清一次旧邮件（core 一次处理 Trash 与 Junk，星标邮件保留） */
export function storageCleanupRun(folderRole?: 'trash' | 'spam'): Promise<{
  ok: boolean
  deleted: number
}> {
  return call('storage/cleanupRun', { ...(folderRole ? { folderRole } : {}) }, NETWORK_TIMEOUT)
}

export interface ExportMailResult {
  path: string
  bytes: number
  folders: number
  messages: number
  missing: number
}

/** 导出账户邮件（mbox 布局；core 只允许 POP3 账户与本地邮件） */
export function accountExportMail(accountId: number, dir?: string): Promise<ExportMailResult> {
  return call('account/exportMail', { accountId, ...(dir ? { dir } : {}) }, NETWORK_TIMEOUT)
}

/**
 * 演示模式：存储域 handler（统计/快照/清理/导出）
 *
 * fixture：3 账户的占用统计、假快照/导出路径与清理天数。内存态，刷新即还原。
 * demo/index.ts 的接线映射见本文件尾注释。
 */

import { accounts, delay } from './data'

/** 三个账户的占用（字节）与消息数，第一个约 1.4 GB */
const demoByAccount = [
  { accountId: accounts[0].id, email: accounts[0].email, bytes: 1_412_398_112, messages: 5_298 },
  { accountId: accounts[1]?.id ?? 2, email: accounts[1]?.email ?? 'lin.chen@example.com', bytes: 386_221_090, messages: 1_470 },
  { accountId: accounts[2]?.id ?? 3, email: accounts[2]?.email ?? 'vera@harp.example', bytes: 74_502_336, messages: 312 },
]

export function demoStorageStats(): Promise<unknown> {
  const bytes = demoByAccount.reduce((total, item) => total + item.bytes, 0)
  return delay({ bytes, byAccount: demoByAccount, scope: 'engineDataDir' }, 300)
}

export function demoStorageSnapshot(params: Record<string, unknown>): Promise<unknown> {
  const dir = String(params.dir ?? '')
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
  return delay(
    {
      path: `${dir.replace(/\/$/, '')}/dbx-mail-snapshot-${stamp}`,
      bytes: 1_812_992_240,
      manifest: {
        format: 'flectar-mail-snapshot',
        version: 1,
        createdAt: new Date().toISOString(),
        coreVersion: '0.2.29',
      },
    },
    900,
  )
}

export function demoExportMail(params: Record<string, unknown>): Promise<unknown> {
  const dir = String(params.dir ?? '')
  const accountId = Number(params.accountId ?? 0)
  const account = demoByAccount.find((item) => item.accountId === accountId)
  return delay(
    {
      path: `${dir.replace(/\/$/, '')}/mail-${account?.email ?? 'account'}-export`,
      bytes: account?.bytes ?? 12_345,
      folders: 6,
      messages: account?.messages ?? 12,
      missing: 0,
    },
    900,
  )
}

const demoCleanup = { trashDays: 30, junkDays: 7 }

export function demoStorageCleanup(): Promise<unknown> {
  return delay({ ...demoCleanup }, 150)
}

export function demoStorageCleanupSet(params: Record<string, unknown>): Promise<unknown> {
  const role = String(params.folderRole ?? '')
  const days = Number(params.days ?? 0)
  if (role === 'trash') demoCleanup.trashDays = days
  if (role === 'spam' || role === 'junk') demoCleanup.junkDays = days
  return delay({ ok: true, ...demoCleanup }, 150)
}

export function demoStorageCleanupRun(): Promise<unknown> {
  return delay({ ok: true, deleted: 128 }, 600)
}

/*
 * demo/index.ts 接线映射（集成者按此把 handler 挂进 demoInvoke；本文件
 * 与 index.ts 都不归 B6 所有权，故只提供 fixture 与映射表）：
 *
 * import { demoStorageStats, demoStorageSnapshot, demoStorageCleanup,
 *   demoStorageCleanupSet, demoStorageCleanupRun, demoExportMail } from './storage'
 *
 *   'storage/stats'        → demoStorageStats()
 *   'storage/snapshot'     → demoStorageSnapshot(params)
 *   'storage/cleanup'      → demoStorageCleanup()
 *   'storage/cleanupSet'   → demoStorageCleanupSet(params)
 *   'storage/cleanupRun'   → demoStorageCleanupRun()
 *   'account/exportMail'   → demoExportMail(params)
 *
 * account 域新 handler 已在 ./account 导出：
 *   'account/folderRoles'    → demoAccountFolderRoles(params)
 *   'account/folderRoleSet'  → demoAccountFolderRoleSet(params)
 *   'account/network'        → demoAccountNetwork(params)
 *   'account/networkSet'     → demoAccountNetworkSet(params)
 *   'account/networkCheck'   → demoAccountNetworkCheck(params)
 *   'account/autoReply'      → demoAccountAutoReply(params)
 *   'account/autoReplySet'   → demoAccountAutoReplySet(params)
 *   'account/autoReplyCheck' → demoAccountAutoReplyCheck(params)
 *   'account/importPreview'  → demoAccountImportPreview(params)
 *   'account/import'         → demoAccountImport(params)
 */

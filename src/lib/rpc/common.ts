/**
 * Sidecar 调用层：调用封装与启动接口（域拆分公共部分）
 *
 * 与 Rust 后端（backend/src/main.rs）的方法一一对应；前端只依赖这里的类型，
 * 以后换实现不用动 UI。所有调用都带超时，避免宿主卡死。
 * 按域的类型与 API 见同目录 account/mail/rules/compose/settings/fs/contacts；
 * calendar/ai 为后续里程碑（B8/B10）占位。
 */

import { bridge } from '../bridge'
import { demoInvoke, demoEnabled } from '../demo'
import type { Account } from './account'
import type { Mailbox } from './mail'
import type { Settings } from './settings'

export interface Participant {
  name: string
  email: string
}

export interface Counts {
  inboxUnread: number
  starred: number
  drafts: number
  outbox: number
  /** 每标签未读数（label id → 未读数；无标签未读时缺省） */
  labels?: Record<string, number>
}

export interface Bootstrap {
  version: string
  dataDir: string
  vault: 'keyring' | 'local'
  platform: string
  accounts: Account[]
  mailboxes: Mailbox[]
  settings: Settings
  counts: Counts
}

/* ---------------- 调用封装 ---------------- */

/** 默认超时：普通读写 */
export const DEFAULT_TIMEOUT = 20_000
/** 网络相关（同步、取正文、保存附件） */
export const NETWORK_TIMEOUT = 110_000
/** 发送邮件 */
export const SEND_TIMEOUT = 120_000

export async function call<T>(method: string, params: object = {}, timeoutMs = DEFAULT_TIMEOUT): Promise<T> {
  const host = bridge()
  if (typeof host?.invoke === 'function') {
    try {
      return (await host.invoke(method, params, { timeoutMs })) as T
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw new Error(normalizeError(message) || `后端调用失败：${method}`)
    }
  }
  if (demoEnabled) {
    return demoInvoke(method, params) as Promise<T>
  }
  throw new Error('当前环境没有可用的原生后端（Sidecar），请在 DBX 中运行本插件')
}

function normalizeError(message: string): string {
  if (!message) return ''
  try {
    const parsed = JSON.parse(message)
    if (parsed && typeof parsed === 'object' && typeof parsed.message === 'string') {
      return parsed.message
    }
  } catch {
    /* 不是 JSON，直接用原文 */
  }
  return message
}

/** 探测 Sidecar 是否可用 */
export async function probeSidecar(): Promise<boolean> {
  try {
    const result = await call<{ ok: boolean }>('ping', {}, 4000)
    return result?.ok === true
  } catch {
    return false
  }
}

/* ---------------- 启动 ---------------- */

export function bootstrap(accountId?: number): Promise<Bootstrap> {
  return call('app/bootstrap', accountId ? { accountId } : undefined)
}

export function appInfo(): Promise<{ version: string; dataDir: string; vault: string; platform: string }> {
  return call('app/info')
}

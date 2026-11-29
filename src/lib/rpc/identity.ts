/**
 * 身份域 API：发送身份/别名、命名签名与模板（B1 新增，对应 core
 * sender_identities / signatures / snippets）。
 *
 * 类型与后端 `identity/*`、`signature/*`、`snippet/*` 的 camelCase 返回
 * 一一对应；仅 flectar 引擎支持，legacy 会返回 -32004（调用方自行降级）。
 */

import { call } from './common'

/** core `Address`：显示名可缺省（provider 侧常为 null）。 */
export interface CopyAddress {
  name?: string | null
  email: string
}

/* ---------------- 发送身份（core SenderIdentity） ---------------- */

export interface SenderIdentity {
  accountId: number
  email: string
  displayName: string | null
  /** core 字段名 replyToEmail（Reply-To 地址） */
  replyToEmail: string | null
  isPrimary: boolean
  isProviderDefault: boolean
  /** provider: accepted / pending；本地手动身份为 accepted */
  verificationStatus: string
  lastSyncedAt: number
  /** provider（服务端枚举）| manual（用户声明） */
  source: 'provider' | 'manual'
  /** unknown | confirmed | rejected */
  deliveryStatus: 'unknown' | 'confirmed' | 'rejected'
  deliveryError: string | null
  /** provider 侧保留的密送（JMAP Identity）；本地设置的见 cc/bcc */
  bcc: CopyAddress[]
  /** 该身份的自动抄送（core 逐身份 automatic copies，空 = 未设置） */
  cc: CopyAddress[]
}

export interface IdentityListResult {
  items: SenderIdentity[]
  /** 当前默认 From（无显式设置时为 provider/主身份默认） */
  defaultEmail: string | null
  /** 账户级自动抄送默认（core settings.copies，供身份级未设置时兜底） */
  accountCopies: { cc: CopyAddress[]; bcc: CopyAddress[] }
}

export interface IdentityInput {
  email: string
  displayName?: string
  replyTo?: string
  /** 自动抄送；未传不动既有值，空数组 = 清除 */
  cc?: string[]
  /** 自动密送；语义同 cc */
  bcc?: string[]
}

export function identityList(accountId: number): Promise<IdentityListResult> {
  return call('identity/list', { accountId })
}

export function identitySave(
  accountId: number,
  identity: IdentityInput,
): Promise<{ identity: SenderIdentity }> {
  return call('identity/save', { accountId, identity })
}

export function identityDelete(accountId: number, email: string): Promise<{ deleted: boolean }> {
  return call('identity/delete', { accountId, email })
}

export function identitySetDefault(accountId: number, email: string): Promise<{ ok: boolean }> {
  return call('identity/default', { accountId, email })
}

/* ---------------- 命名签名（core Signature） ---------------- */

export interface NamedSignature {
  id: string
  accountId: number
  name: string
  /** 富文本 HTML（后端已净化：无活动内容、仅内嵌图片） */
  html: string
}

export interface SignatureDefaults {
  /** 新邮件默认签名 id；null 表示不加签名 */
  newId: string | null
  /** 回复/转发默认签名 id；null 表示不加签名 */
  replyId: string | null
}

export interface SignatureListResult {
  items: NamedSignature[]
  defaults: SignatureDefaults
}

export function signatureList(accountId: number): Promise<SignatureListResult> {
  return call('signature/list', { accountId })
}

export function signatureSave(payload: {
  accountId: number
  /** 缺省 = 新建；后端自动生成 sig-* id */
  id?: string
  name: string
  /** 富文本 HTML */
  body: string
  /** 设为/取消「新邮件」默认（未传不动） */
  isDefaultNew?: boolean
  /** 设为/取消「回复/转发」默认（未传不动） */
  isDefaultReply?: boolean
}): Promise<{ signature: NamedSignature; defaults: SignatureDefaults }> {
  return call('signature/save', payload)
}

export function signatureDelete(accountId: number, id: string): Promise<{ deleted: boolean }> {
  return call('signature/delete', { accountId, id })
}

/* ---------------- 模板（core Snippet，全局） ---------------- */

export interface Snippet {
  id: number
  name: string
  shortcut: string | null
  subject: string | null
  bodyText: string
  usageCount: number
}

export function snippetList(): Promise<{ items: Snippet[] }> {
  return call('snippet/list')
}

export function snippetSave(payload: {
  id?: number
  name: string
  body: string
  shortcut?: string
  subject?: string
}): Promise<{ snippet: Snippet }> {
  return call('snippet/save', payload)
}

export function snippetDelete(id: number): Promise<{ deleted: boolean }> {
  return call('snippet/delete', { id })
}

/** 插入模板时调用：core 累加使用计数（影响列表排序） */
export function snippetUse(id: number): Promise<{ ok: boolean }> {
  return call('snippet/use', { id })
}

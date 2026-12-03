/**
 * 账户域 API：账户增删改查、连接作用域、OAuth 授权与账户级设置
 * （从 lib/rpc.ts 拆出，类型与方法保持不变）。
 */

import { call, NETWORK_TIMEOUT, SEND_TIMEOUT } from './common'
import { demoEnabled } from '../demo'
import { accountDemoHandlers } from '../demo/account'
import type { Mailbox } from './mail'

export interface Account {
  id: number
  email: string
  displayName: string
  username: string
  /** imap / graph（graph = Microsoft 365 / Outlook.com，走 Graph API） */
  provider: 'imap' | 'graph'
  /** imap / pop3 / local；flectar 引擎的 mail_protocol，缺省视为 imap */
  protocol?: string
  /** password / oauth2 / AUTH_TYPE_APP_ONLY（Graph 纯后台） */
  authType: string
  tenantId: string
  clientId: string
  /** App-only 接入的目标邮箱（浏览器授权账户为空） */
  userId?: string
  imapHost: string
  imapPort: number
  imapSecurity: string
  smtpHost: string
  smtpPort: number
  smtpSecurity: string
  signature: string
  color: string
  syncEnabled: boolean
  syncInterval: number
  lastSyncAt: number
  lastError: string
  /* 对齐上游 flectar/mail 的连接设置（均可选：legacy 引擎不下发） */
  /** 收信登录：automatic / plain / login（POP3 里 login 展示为 USER-PASS） */
  incomingLogin?: string
  /** 发信登录：automatic / plain / login / none（none = 发信无需登录） */
  smtpLogin?: string
  smtpUsername?: string
  /** 信任的自定义根证书（PEM 文本，如 Proton Bridge） */
  trustedCertificatePem?: string
  /** 仅收信：开启后无需 SMTP 服务器 */
  receiveOnly?: boolean
}

/** 与 backend/src/model.rs 的 AUTH_TYPE_APP_ONLY 同值：Graph 纯后台（client_credentials）账户 */
export const AUTH_TYPE_APP_ONLY = 'oauth2_app'

/**
 * Graph 纯后台（应用权限）账户：没有用户登录，所以没有浏览器重新授权、
 * 微软日历 / Teams 会议，也不能新建/重命名/删除文件夹（后端一律拒绝）。
 * 注意此类账户的 clientId/tenantId 引擎不下发（恒为空串）。
 */
export function isAppOnlyAccount(account: { authType?: string } | null | undefined): boolean {
  return account?.authType === AUTH_TYPE_APP_ONLY
}

/** 账户级同步/存储设置（core AccountSettings 的 v1 视图） */
export interface AccountSettings {
  mailHistory: 'oneMonth' | 'threeMonths' | 'sixMonths' | 'oneYear' | 'all'
  downloadPolicy: 'headers' | 'messages' | 'everything'
  /** app / manual / minutes:<n> */
  checkInterval: string
  push: boolean
  keepOnServer: string
  sentCopyPolicy: 'auto' | 'server' | 'client'
  subscribedFoldersOnly: boolean
  messageFormat: 'formatted' | 'plainText'
  /** 纯文本来信的回复/转发使用纯文本（v1 新增；legacy 引擎无该接口） */
  plainTextReplies: boolean
  /** 回复写在引文之后（对齐上游 reply_below_quote；legacy 引擎无该接口） */
  replyBelowQuote: boolean
  requestReadReceipts: boolean
}

export interface ProviderPreset {
  key: string
  label: string
  domains: string[]
  /** imap / graph；graph 预设不含服务器字段，走 OAuth 授权 */
  provider: 'imap' | 'graph'
  imapHost: string
  imapPort: number
  imapSecurity: string
  smtpHost: string
  smtpPort: number
  smtpSecurity: string
  /** POP3 服务器（可选；空串 / 0 = 该服务商不提供 POP3） */
  pop3Host?: string
  pop3Port?: number
  pop3Security?: string
  /** JMAP 会话端点（可选；空串 = 无预置端点） */
  jmapUrl?: string
  hint: string
}

/* ---------------- 账户 ---------------- */

export function accountPresets(): Promise<{ items: ProviderPreset[] }> {
  return call('account/presets')
}

export function accountAdd(payload: Record<string, unknown>): Promise<{ account: Account; vault: string; warnings: string[] }> {
  return call('account/add', payload, NETWORK_TIMEOUT)
}

export function accountUpdate(payload: Record<string, unknown>): Promise<{ account: Account }> {
  return call('account/update', payload)
}

/**
 * Graph 纯后台账户轮换应用注册：只改给出的字段（与已存注册合并，空串=不改），
 * 后端会联网校验新值，错误给可读文案。clientSecret 只经此调用透传，调用方用完即清。
 */
export function accountUpdateGraphApp(payload: {
  id: number
  clientSecret?: string
  tenantId?: string
  clientId?: string
}): Promise<{ account: Account }> {
  return call('account/update', payload, NETWORK_TIMEOUT)
}

export function accountRemove(id: number): Promise<{ deleted: boolean }> {
  return call('account/remove', { id })
}

export function accountTest(payload: Record<string, unknown>): Promise<{ ok: boolean; lines: string[] }> {
  return call('account/test', payload, NETWORK_TIMEOUT)
}

export function accountDiscover(id: number): Promise<{ mailboxes: Mailbox[] }> {
  return call('account/discover', { id }, NETWORK_TIMEOUT)
}

export interface OauthBegin {
  authorizeUrl: string
  state: string
  expiresIn: number
}

export type OauthStatus =
  | { status: 'pending' }
  | { status: 'done'; refreshToken: string }
  | { status: 'failed'; error: string }
  | { status: 'expired' }

/** 发起 OAuth 授权：返回浏览器授权 URL（回环回调由 sidecar 接收）。
 *  机密客户端传 clientSecret（仅驻内存，用于回调时的 code 交换）。 */
export function oauthBegin(
  tenantId: string,
  clientId: string,
  clientSecret?: string,
  accountId?: number,
): Promise<OauthBegin> {
  return call(
    'account/oauthBegin',
    {
      tenantId,
      clientId,
      ...(clientSecret ? { clientSecret } : {}),
      // 重新授权：带上 accountId 让后端取回存量 secret（机密客户端的 code 交换必需）
      ...(accountId ? { accountId } : {}),
    },
    NETWORK_TIMEOUT,
  )
}

export function oauthStatus(state: string): Promise<OauthStatus> {
  return call('account/oauthStatus', { state })
}

export function oauthCancel(state: string): Promise<{ ok: boolean }> {
  return call('account/oauthCancel', { state })
}

/** 宿主连接作用域：connectionId → 绑定账户（独立邮箱 tab），未绑定返回 null */
export function accountByConnection(connectionId: string): Promise<{ account: Account | null }> {
  return call('account/byConnection', { connectionId })
}

/* ---------------- 账户级设置 ---------------- */

export function accountSettings(id: number): Promise<{ settings: AccountSettings }> {
  return call('account/settings', { id })
}

export function accountSettingsSet(
  id: number,
  patch: Partial<AccountSettings>,
): Promise<{ settings: AccountSettings }> {
  return call('account/settingsSet', { id, settings: patch }, NETWORK_TIMEOUT)
}

/* ---------------- B6：账户深度（文件夹角色/网络/自动回复/导入） ---------------- */

/** 文件夹角色映射里的一行（core FolderRoleChoice 的 v1 视图） */
export interface FolderRoleItem {
  role: string
  /** 手工选中的文件夹；null 表示交给服务器建议 */
  mailboxId: number | null
  suggestedMailboxId: number | null
}

/** 候选文件夹（core FolderChoice） */
export interface FolderRoleOption {
  mailboxId: number
  /** 父子路径名用 / 连接，如 Archive/2026 */
  name: string
}

/** 账户的文件夹角色列表（IMAP 专用；其它协议报错由调用方降级隐藏） */
export function accountFolderRoles(accountId: number): Promise<{
  items: Array<{ mailboxId: number; name: string; role: string | null }>
  roles: FolderRoleItem[]
  options: FolderRoleOption[]
}> {
  return call('account/folderRoles', { accountId })
}

/** 给角色指定文件夹（mailboxId 传 null 恢复服务器建议） */
export function accountFolderRoleSet(
  role: string,
  mailboxId: number | null,
  accountId?: number,
): Promise<{ ok: boolean }> {
  return call('account/folderRoleSet', { role, mailboxId, ...(accountId ? { accountId } : {}) })
}

/** 账户网络设置的 v1 形状（core ProxySettings/AccountProxy 的 serde 直传） */
export interface ManualProxyShape {
  kind: 'socks5' | 'http' | 'socks4a'
  host: string
  port: number
  user: string
  bypass: string
}

export type AccountProxyShape =
  | { use: 'app' | 'direct' }
  | ({ use: 'own' } & ManualProxyShape)

export interface AccountNetworkSettings {
  proxy: AccountProxyShape
  passwordSaved: boolean
  /** core CHOICES：30/60/120/300；null = 标准值 30 */
  serverTimeoutSeconds: number | null
}

export function accountNetwork(accountId: number): Promise<{ settings: AccountNetworkSettings }> {
  return call('account/network', { accountId })
}

export function accountNetworkSet(
  accountId: number,
  patch: Partial<Omit<AccountNetworkSettings, 'proxy'>> & { proxy?: AccountProxyShape | 'app' | 'direct' },
  /** 代理密码：不传=保留已存，''=清除，字符串=改写 */
  password?: string,
): Promise<{ settings: AccountNetworkSettings }> {
  return call(
    'account/networkSet',
    {
      accountId,
      settings: patch,
      ...(password !== undefined ? { password } : {}),
    },
    NETWORK_TIMEOUT,
  )
}

/** 探测一条账户邮件路由 */
export function accountNetworkCheck(accountId?: number): Promise<{
  status: 'answered' | 'noServer' | 'proxy' | 'failed'
  host?: string
  error?: string
}> {
  return call('account/networkCheck', { ...(accountId ? { accountId } : {}) }, NETWORK_TIMEOUT)
}

/** 自动回复（core AutoReply 的 serde camelCase 直传） */
export interface AutoReplySettings {
  enabled: boolean
  subject: string
  text: string
  startsAt: number | null
  endsAt: number | null
  contactsOnly: boolean
  domainOnly: boolean
}

/** 服务端能力标注：server=真服务端；sieve=IMAP 应用自管脚本（可能要确认）；none=无 */
export type AutoReplyCapability = 'server' | 'sieve' | 'none'

export function accountAutoReply(
  accountId: number,
): Promise<{ settings: AutoReplySettings | null; capability: AutoReplyCapability }> {
  return call('account/autoReply', { accountId })
}

/** 保存自动回复；IMAP Sieve 服务器要确认时返回 {ask}，带 allow 重调 */
export function accountAutoReplySet(
  accountId: number,
  settings: Partial<AutoReplySettings>,
  allow?: { kind: 'runBefore'; script: string } | { kind: 'replaceChanges' },
): Promise<{ settings?: AutoReplySettings; ask?: { kind: string; script?: string } }> {
  return call(
    'account/autoReplySet',
    {
      accountId,
      settings,
      ...(allow ? { allow } : {}),
    },
    NETWORK_TIMEOUT,
  )
}

/** 从服务器读回当前自动回复 */
export function accountAutoReplyCheck(
  accountId: number,
): Promise<{ settings: AutoReplySettings | null }> {
  return call('account/autoReplyCheck', { accountId }, NETWORK_TIMEOUT)
}

/* ---------------- 导入向导（两阶段：预览不写库） ---------------- */

export type ImportSource = 'thunderbird' | 'apple' | 'outlook' | 'mbox' | 'backup'

export interface ImportPreviewFolder {
  name: string
  kind: string
  messages: number
  bytes: number
}

export interface ImportPreviewEntry {
  email: string
  kind: string
  folders: ImportPreviewFolder[]
  messages: number
  bytes: number
}

/** 阶段一：扫描来源目录/备份文件（只读） */
export function accountImportPreview(
  source: ImportSource,
  path: string,
): Promise<{ preview: ImportPreviewEntry[]; truncated?: boolean }> {
  return call('account/importPreview', { source, path }, NETWORK_TIMEOUT)
}

/** 阶段二：执行导入。strategy=local 写进「本地邮件」；account + accountId 上传到既有账户 */
export function accountImport(params: {
  source: ImportSource
  path: string
  strategy?: 'local' | 'account'
  accountId?: number
  ownAddresses?: string[]
}): Promise<{
  ok: boolean
  imported: number
  skipped: number
  tooLarge?: number
  refused?: number
  refusal?: string
  stopped?: boolean
  unreadable?: Array<{ path: string; reason: string }>
  accountId?: number
  kind?: string
}> {
  return call('account/import', params, SEND_TIMEOUT)
}

/* ---------------- W4-D：账户深度（自动发现/本地邮件/POP3 建号/Profile/账户颜色） ---------------- */

/** 自动发现推荐的收件/发件服务器 */
export interface AutoconfigServer {
  /** imap / pop3 / smtp */
  protocol: string
  host: string
  port: number
  /** tls / starttls / none */
  security: string
  /** 可能保留 %EMAILADDRESS% / %EMAILLOCALPART% 占位符，由向导替换 */
  username: string
}

/** 本地邮件 Profile（core `MailProfile` 的 v1 视图） */
export interface MailProfileInfo {
  id: string
  name: string
  color: string
  accountIds: number[]
}

/** demo 模式直连：新方法不在 demo/index.ts 的 switch 里（禁改），与 calendarHandlers 接线一致 */
function demoCall<T>(method: string, params: object = {}): Promise<T> | null {
  if (!demoEnabled) return null
  const handler = accountDemoHandlers[method]
  if (!handler) return null
  return handler(params as Record<string, unknown>) as Promise<T>
}

/** Thunderbird autoconfig 自动发现：{email} → {incoming?, outgoing?}，不可达时抛可读错误 */
export function accountAutodiscover(email: string): Promise<{ incoming?: AutoconfigServer; outgoing?: AutoconfigServer }> {
  return demoCall('account/autodiscover', { email }) ?? call('account/autodiscover', { email })
}

/** 本地邮件一键建号（幂等） */
export function accountLocalMail(): Promise<{ accountId: number }> {
  return demoCall('account/localMail') ?? call('account/localMail', {})
}

/** POP3 密码建号 */
export function accountCreatePop3(
  payload: Record<string, unknown>,
): Promise<{ account: Account; vault: string; warnings: string[] }> {
  return demoCall('account/createPop3', payload) ?? call('account/createPop3', payload, SEND_TIMEOUT)
}

/** JMAP 密码建号（W5-B）：{email, jmapUrl, username, password, displayName?} → {accountId} */
export function accountCreateJmap(payload: {
  email: string
  jmapUrl: string
  username: string
  password: string
  displayName?: string
}): Promise<{ accountId: number }> {
  return demoCall('account/createJmap', payload) ?? call('account/createJmap', payload, SEND_TIMEOUT)
}

/** 账户标记色（#RRGGBB；空串恢复生成色） */
export function accountColor(accountId: number, color: string): Promise<{ ok: boolean }> {
  return demoCall('account/color', { accountId, color }) ?? call('account/color', { accountId, color })
}

/** Profile 全集 */
export function profileList(): Promise<{ profiles: MailProfileInfo[] }> {
  return demoCall('profile/list') ?? call('profile/list')
}

/** 新建（无 id）/编辑（带 id）Profile；accountIds 是该 Profile 的完整账户集合 */
export function profileSave(payload: {
  id?: string
  name: string
  color: string
  accountIds?: number[]
}): Promise<{ profile: MailProfileInfo }> {
  return demoCall('profile/save', payload) ?? call('profile/save', payload)
}

/** 删除 Profile（账户与邮件数据保留） */
export function profileDelete(id: string): Promise<{ deleted: boolean }> {
  return demoCall('profile/delete', { id }) ?? call('profile/delete', { id })
}

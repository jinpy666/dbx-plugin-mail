/**
 * 演示模式：账户域 handler（预设/连接/OAuth/账户设置）
 */

import type { Account, AccountSettings } from '../rpc'
import type {
  AccountNetworkSettings,
  AutoReplySettings,
  ImportPreviewEntry,
} from '../rpc/account'
import { accounts, delay, mailboxes } from './data'

const demoAccountSettings: AccountSettings = {
  mailHistory: 'threeMonths',
  downloadPolicy: 'messages',
  checkInterval: 'app',
  push: true,
  keepOnServer: 'always',
  sentCopyPolicy: 'auto',
  subscribedFoldersOnly: false,
  messageFormat: 'formatted',
  requestReadReceipts: false,
}

export function demoAccountPresets(): Promise<unknown> {
  return Promise.resolve({
    items: [
      {
        key: 'gmail',
        label: 'Gmail',
        domains: ['gmail.com'],
        imapHost: 'imap.gmail.com',
        imapPort: 993,
        imapSecurity: 'tls',
        smtpHost: 'smtp.gmail.com',
        smtpPort: 587,
        smtpSecurity: 'starttls',
        hint: '需要在 Google 账号中生成「应用专用密码」',
      },
      {
        key: 'qq',
        label: 'QQ 邮箱',
        domains: ['qq.com'],
        imapHost: 'imap.qq.com',
        imapPort: 993,
        imapSecurity: 'tls',
        smtpHost: 'smtp.qq.com',
        smtpPort: 465,
        smtpSecurity: 'tls',
        hint: '使用 QQ 邮箱授权码',
      },
    ],
  })
}

export function demoAccountTest(): Promise<unknown> {
  return delay({ ok: true, lines: ['IMAP 登录成功', '发现 6 个文件夹', 'SMTP 连接成功'] }, 700)
}

export function demoAccountAdd(params: Record<string, unknown>): Promise<unknown> {
  const email = String(params.email ?? 'new@example.com')
  const account: Account = {
    ...accounts[0],
    id: accounts.length + 1,
    email,
    displayName: String(params.displayName ?? email),
    username: String(params.username ?? email),
    signature: String(params.signature ?? ''),
  }
  accounts.push(account)
  return delay({ account, vault: 'keyring', warnings: [] }, 400)
}

export function demoAccountUpdate(params: Record<string, unknown>): Promise<unknown> {
  const id = Number(params.id)
  const index = accounts.findIndex((item) => item.id === id)
  if (index >= 0) {
    accounts[index] = { ...accounts[index], ...(params as unknown as Account) }
    return Promise.resolve({ account: accounts[index] })
  }
  return Promise.reject(new Error('账户不存在'))
}

export function demoAccountRemove(params: Record<string, unknown>): Promise<unknown> {
  const id = Number(params.id)
  const index = accounts.findIndex((item) => item.id === id)
  if (index >= 0) accounts.splice(index, 1)
  return Promise.resolve({ deleted: true })
}

export function demoAccountSettingsGet(): Promise<unknown> {
  return Promise.resolve({ settings: demoAccountSettings })
}

export function demoAccountSettingsSet(params: Record<string, unknown>): Promise<unknown> {
  Object.assign(demoAccountSettings, params.settings ?? {})
  return Promise.resolve({ settings: demoAccountSettings })
}

export function demoAccountDiscover(): Promise<unknown> {
  return Promise.resolve({ mailboxes })
}

/* ---------------- B6：账户深度（演示模式 fixture） ---------------- */

/** 演示账户的文件夹角色表（内存态，刷新即还原） */
const demoFolderRoles: Record<string, { role: string; mailboxId: number | null }> = {
  sent: { role: 'sent', mailboxId: null },
  drafts: { role: 'drafts', mailboxId: null },
  trash: { role: 'trash', mailboxId: null },
  spam: { role: 'spam', mailboxId: null },
  archive: { role: 'archive', mailboxId: null },
}

/** 候选文件夹：从 mailboxes fixture 里挑非 INBOX 的 */
const demoRoleOptions = mailboxes
  .filter((box) => box.role !== 'inbox')
  .map((box) => ({ mailboxId: box.id, name: box.name }))

export function demoAccountFolderRoles(params: Record<string, unknown>): Promise<unknown> {
  const accountId = Number(params.accountId)
  const own = demoRoleOptions.filter((box) =>
    mailboxes.some((fixture) => fixture.id === box.mailboxId && fixture.accountId === accountId),
  )
  const items = own.map((box) => ({
    mailboxId: box.mailboxId,
    name: box.name,
    role:
      Object.values(demoFolderRoles).find((entry) => entry.mailboxId === box.mailboxId)?.role ??
      null,
  }))
  return delay(
    {
      items,
      roles: Object.values(demoFolderRoles).map((entry) => ({
        ...entry,
        chosenMailboxId: entry.mailboxId,
        suggestedMailboxId: null,
      })),
      options: own,
    },
    150,
  )
}

export function demoAccountFolderRoleSet(params: Record<string, unknown>): Promise<unknown> {
  const role = String(params.role ?? '')
  const mailboxId = params.mailboxId == null ? null : Number(params.mailboxId)
  if (role in demoFolderRoles) {
    demoFolderRoles[role] = { role, mailboxId }
    // 一个文件夹只承担一个角色
    for (const [key, entry] of Object.entries(demoFolderRoles)) {
      if (key !== role && mailboxId !== null && entry.mailboxId === mailboxId) {
        entry.mailboxId = null
      }
    }
  }
  return delay({ ok: true, role, mailboxId }, 150)
}

const demoNetworks: Record<number, AccountNetworkSettings> = {}

export function demoAccountNetwork(params: Record<string, unknown>): Promise<unknown> {
  const id = Number(params.accountId)
  const settings: AccountNetworkSettings =
    demoNetworks[id] ?? {
      proxy: { use: 'app' },
      passwordSaved: false,
      serverTimeoutSeconds: null,
    }
  return delay({ settings }, 150)
}

export function demoAccountNetworkSet(params: Record<string, unknown>): Promise<unknown> {
  const id = Number(params.accountId)
  const patch = (params.settings ?? {}) as Partial<AccountNetworkSettings>
  const current: AccountNetworkSettings = demoNetworks[id] ?? {
    proxy: { use: 'app' },
    passwordSaved: false,
    serverTimeoutSeconds: null,
  }
  const next = { ...current, ...patch }
  if (patch.proxy) next.proxy = patch.proxy
  demoNetworks[id] = next
  return delay({ settings: next }, 200)
}

export function demoAccountNetworkCheck(): Promise<unknown> {
  return delay({ status: 'answered', host: 'imap.fernwood.example' }, 400)
}

const demoAutoReplies: Record<number, AutoReplySettings> = {}

export function demoAccountAutoReply(params: Record<string, unknown>): Promise<unknown> {
  const id = Number(params.accountId)
  // 演示模式给一份默认空设置：设置页折叠区可直接展开与编辑（capability=sieve）。
  return delay(
    {
      settings: demoAutoReplies[id] ?? {
        enabled: false,
        subject: '',
        text: '',
        startsAt: null,
        endsAt: null,
        contactsOnly: false,
        domainOnly: false,
      },
      capability: 'sieve',
    },
    150,
  )
}

export function demoAccountAutoReplySet(params: Record<string, unknown>): Promise<unknown> {
  const id = Number(params.accountId)
  const settings = (params.settings ?? {}) as Partial<AutoReplySettings>
  const current: AutoReplySettings = demoAutoReplies[id] ?? {
    enabled: false,
    subject: '',
    text: '',
    startsAt: null,
    endsAt: null,
    contactsOnly: false,
    domainOnly: false,
  }
  const next = { ...current, ...settings }
  demoAutoReplies[id] = next
  return delay({ settings: next }, 300)
}

export function demoAccountAutoReplyCheck(params: Record<string, unknown>): Promise<unknown> {
  const id = Number(params.accountId)
  return delay({ settings: demoAutoReplies[id] ?? null }, 300)
}

const demoImportPreviewEntries: ImportPreviewEntry[] = [
  {
    email: '',
    kind: 'thunderbird',
    messages: 0,
    bytes: 1_827_364_096,
    folders: [
      { name: 'Inbox', kind: 'inbox', messages: 4_213, bytes: 1_284_520_112 },
      { name: 'Sent', kind: 'sent', messages: 987, bytes: 241_284_918 },
      { name: 'Archive.sbd/2025', kind: 'archive', messages: 1_042, bytes: 301_559_066 },
    ],
  },
]

export function demoAccountImportPreview(params: Record<string, unknown>): Promise<unknown> {
  if (params.source === 'backup') {
    return delay(
      {
        preview: [
          { email: 'old@example.com', kind: 'account', folders: [], messages: 0, bytes: 0 },
        ],
      },
      300,
    )
  }
  return delay({ preview: demoImportPreviewEntries, truncated: false }, 400)
}

export function demoAccountImport(params: Record<string, unknown>): Promise<unknown> {
  if (params.source === 'backup') {
    return delay({ ok: true, imported: 1, skipped: 0, kind: 'accounts' }, 500)
  }
  return delay(
    {
      ok: true,
      imported: 5_398,
      skipped: 41,
      tooLarge: 2,
      refused: 0,
      stopped: false,
      unreadable: [],
      accountId: 3,
      kind: 'mail',
    },
    800,
  )
}

/* ---------------- W4-D：自动发现 / 本地邮件 / POP3 建号 / Profile / 账户颜色 ----------------
 *
 * 与后端的分工一致：autodiscover 只认演示域名 `fernwood.example`（返回预设
 * IMAP/SMTP 推荐值），其它域名按不可达报可读中文错误；localMail 幂等建号；
 * profile/accountColors 是模块内存态，刷新即恢复。case 不在 demo/index.ts
 * 的 switch 里（禁改），由 `rpc/account.ts` 的 demoCall 直连
 * `accountDemoHandlers`（与 calendarHandlers 相同的接线方式）。
 */

/** 演示环境里自动发现唯一可用的域名 */
const DEMO_AUTODISCOVER_DOMAIN = 'fernwood.example'
/** 演示本地邮件账户的固定 id（不与 fixture 账户 1..n 冲突） */
const DEMO_LOCAL_MAIL_ID = 900

interface DemoProfile {
  id: string
  name: string
  color: string
  accountIds: number[]
}

const demoProfiles: DemoProfile[] = []
let demoProfileSeq = 0

function demoFail<T>(ms: number, message: string): Promise<T> {
  return new Promise((_, reject) => setTimeout(() => reject(new Error(message)), ms))
}

function demoColor(value: unknown): string {
  return String(value ?? '').trim().toUpperCase()
}

export function demoAccountAutodiscover(params: Record<string, unknown>): Promise<unknown> {
  const email = String(params.email ?? '').trim()
  const domain = email.split('@')[1]?.toLowerCase().replace(/^\.+|\.+$/g, '') ?? ''
  if (!email.includes('@') || !domain.includes('.')) {
    return demoFail(300, '请填写有效的邮箱地址（自动发现需要域名）')
  }
  if (domain === DEMO_AUTODISCOVER_DOMAIN) {
    return delay(
      {
        incoming: {
          protocol: 'imap',
          host: `imap.${domain}`,
          port: 993,
          security: 'tls',
          username: '%EMAILADDRESS%',
        },
        outgoing: {
          protocol: 'smtp',
          host: `smtp.${domain}`,
          port: 465,
          security: 'tls',
          username: '%EMAILLOCALPART%',
        },
      },
      600,
    )
  }
  return demoFail(
    600,
    `自动发现失败：无法获取 ${domain} 的邮件服务器配置（演示模式仅支持 ${DEMO_AUTODISCOVER_DOMAIN}）。请改用手动填写`,
  )
}

export function demoAccountLocalMail(): Promise<unknown> {
  return delay({ accountId: DEMO_LOCAL_MAIL_ID }, 400)
}

export function demoAccountCreatePop3(params: Record<string, unknown>): Promise<unknown> {
  const email = String(params.email ?? '').trim()
  const pop3Host = String(params.pop3Host ?? '').trim()
  if (!email.includes('@')) return demoFail(300, '请填写完整的邮箱地址')
  if (!pop3Host) return demoFail(300, '请填写 POP3 服务器地址')
  const account: Account = {
    ...accounts[0],
    id: accounts.length + 1,
    email,
    displayName: String(params.displayName ?? email),
    username: String(params.username ?? email),
    imapHost: pop3Host,
    imapPort: Number(params.pop3Port ?? 995),
    imapSecurity: String(params.pop3Security ?? 'tls'),
    smtpHost: String(params.smtpHost ?? ''),
    smtpPort: Number(params.smtpPort ?? 587),
    smtpSecurity: String(params.smtpSecurity ?? 'tls'),
    signature: String(params.signature ?? ''),
  }
  accounts.push(account)
  return delay({ account, vault: 'keyring', warnings: [] }, 500)
}

/** W5-B：JMAP 密码建号。与后端同款校验（email / http(s) URL / 用户名 / 密码），返回 {accountId}。 */
export function demoAccountCreateJmap(params: Record<string, unknown>): Promise<unknown> {
  const email = String(params.email ?? '').trim()
  const jmapUrl = String(params.jmapUrl ?? '').trim()
  const username = String(params.username ?? '').trim()
  const password = String(params.password ?? '')
  if (!email.includes('@')) return demoFail(300, '请填写完整的邮箱地址')
  if (!jmapUrl) return demoFail(300, '请填写 JMAP 服务地址')
  if (!/^https?:\/\//.test(jmapUrl)) return demoFail(300, 'JMAP 服务地址需以 http(s):// 开头')
  if (!username) return demoFail(300, '请填写 JMAP 用户名')
  if (!password.trim()) return demoFail(300, '请填写邮箱密码或授权码')
  const account: Account = {
    ...accounts[0],
    id: accounts.length + 1,
    email,
    displayName: String(params.displayName ?? '').trim() || email,
    username,
    imapHost: jmapUrl,
    imapPort: 443,
    imapSecurity: jmapUrl.startsWith('http://') ? 'none' : 'tls',
    smtpHost: '',
    smtpPort: 0,
    smtpSecurity: 'tls',
    signature: '',
  }
  accounts.push(account)
  return delay({ accountId: account.id }, 500)
}

export function demoAccountColor(params: Record<string, unknown>): Promise<unknown> {
  const id = Number(params.accountId)
  const color = demoColor(params.color)
  const account = accounts.find((item) => item.id === id)
  if (!account) return demoFail(200, `账户 ${id} 不存在`)
  if (color && !/^#[0-9A-F]{6}$/.test(color)) {
    return demoFail(200, '颜色需使用 #RRGGBB 格式')
  }
  if (color) account.color = color
  return delay({ ok: true }, 200)
}

export function demoProfileList(): Promise<unknown> {
  return delay({ profiles: demoProfiles.map((profile) => ({ ...profile })) }, 200)
}

export function demoProfileSave(params: Record<string, unknown>): Promise<unknown> {
  const name = String(params.name ?? '').trim()
  if (!name) return demoFail(200, '请填写 Profile 名称')
  if (name.length > 48) return demoFail(200, 'Profile 名称过长（最多 48 个字符）')
  const color = demoColor(params.color)
  if (!/^#[0-9A-F]{6}$/.test(color)) return demoFail(200, '颜色需使用 #RRGGBB 格式')
  const id = String(params.id ?? '').trim()
  if (demoProfiles.some((profile) => profile.id !== id && profile.name.toLowerCase() === name.toLowerCase())) {
    return demoFail(200, `名为「${name}」的 Profile 已存在`)
  }
  let profile = id ? demoProfiles.find((item) => item.id === id) : undefined
  if (id && !profile) return demoFail(200, `Profile ${id} 不存在`)
  if (!profile) {
    profile = { id: `prof-${++demoProfileSeq}`, name, color, accountIds: [] }
    demoProfiles.push(profile)
  }
  profile.name = name
  profile.color = color
  if (Array.isArray(params.accountIds)) {
    const accountIds = params.accountIds.map(Number).filter((value) => value > 0)
    // 一个账户至多属于一个 Profile（core 语义）：先从其它 Profile 摘除。
    for (const other of demoProfiles) {
      if (other !== profile) {
        other.accountIds = other.accountIds.filter((value) => !accountIds.includes(value))
      }
    }
    profile.accountIds = accountIds
  }
  return delay({ profile: { ...profile } }, 300)
}

export function demoProfileDelete(params: Record<string, unknown>): Promise<unknown> {
  const id = String(params.id ?? '').trim()
  const index = demoProfiles.findIndex((profile) => profile.id === id)
  if (!id || index < 0) return demoFail(200, `Profile ${id || '?'} 不存在`)
  demoProfiles.splice(index, 1)
  return delay({ deleted: true }, 200)
}

/**
 * W4-D demo 直连表：`rpc/account.ts` 的 `demoCall` 按 method 查这张表
 * （demo/index.ts 的 switch 不归本批次所有，与 calendarHandlers 接线一致）。
 */
export const accountDemoHandlers: Record<
  string,
  (params: Record<string, unknown>) => Promise<unknown>
> = {
  'account/autodiscover': demoAccountAutodiscover,
  'account/localMail': () => demoAccountLocalMail(),
  'account/createPop3': demoAccountCreatePop3,
  'account/createJmap': demoAccountCreateJmap,
  'account/color': demoAccountColor,
  'profile/list': () => demoProfileList(),
  'profile/save': demoProfileSave,
  'profile/delete': demoProfileDelete,
}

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
  plainTextReplies: false,
  replyBelowQuote: false,
  requestReadReceipts: false,
}

/**
 * 演示模式的预设库：逐项镜像后端 account/presets（accounts.rs presets()），
 * 含可选 pop3 / jmapUrl 字段（空串 / 0 = 无）。
 */
export function demoAccountPresets(): Promise<unknown> {
  return Promise.resolve({
    items: [
      {
        key: 'gmail',
        label: 'Gmail',
        domains: ['gmail.com', 'googlemail.com'],
        provider: 'imap',
        imapHost: 'imap.gmail.com',
        imapPort: 993,
        imapSecurity: 'tls',
        smtpHost: 'smtp.gmail.com',
        smtpPort: 465,
        smtpSecurity: 'tls',
        pop3Host: 'pop.gmail.com',
        pop3Port: 995,
        pop3Security: 'tls',
        jmapUrl: '',
        hint: '需要在 Google 账号中开启两步验证并生成「应用专用密码」',
      },
      {
        key: 'msgraph',
        label: 'Microsoft 365 / Outlook.com（Graph）',
        domains: ['outlook.com', 'hotmail.com', 'live.com', 'microsoft.com', 'office365.com'],
        provider: 'graph',
        imapHost: '',
        imapPort: 0,
        imapSecurity: '',
        smtpHost: '',
        smtpPort: 0,
        smtpSecurity: '',
        pop3Host: '',
        pop3Port: 0,
        pop3Security: '',
        jmapUrl: '',
        hint: '需要先在 Azure Portal 注册应用并填入 Client ID，然后在浏览器中完成授权（企业租户可能需要管理员同意）',
      },
      {
        key: 'outlook',
        label: 'Outlook / Microsoft 365',
        domains: ['outlook.com', 'hotmail.com', 'live.com', 'office365.com'],
        provider: 'imap',
        imapHost: 'outlook.office365.com',
        imapPort: 993,
        imapSecurity: 'tls',
        smtpHost: 'smtp.office365.com',
        smtpPort: 587,
        smtpSecurity: 'starttls',
        pop3Host: 'pop-mail.outlook.com',
        pop3Port: 995,
        pop3Security: 'tls',
        jmapUrl: '',
        hint: '微软已停用基本认证，此预设仅适用于少数仍开启密码登录的场景；推荐改用 Microsoft 365（Graph）预设',
      },
      {
        key: 'qq',
        label: 'QQ 邮箱',
        domains: ['qq.com', 'foxmail.com'],
        provider: 'imap',
        imapHost: 'imap.qq.com',
        imapPort: 993,
        imapSecurity: 'tls',
        smtpHost: 'smtp.qq.com',
        smtpPort: 465,
        smtpSecurity: 'tls',
        pop3Host: 'pop.qq.com',
        pop3Port: 995,
        pop3Security: 'tls',
        jmapUrl: '',
        hint: '需要在 QQ 邮箱设置中开启 IMAP/SMTP 并使用「授权码」作为密码',
      },
      {
        key: 'exmail',
        label: '腾讯企业邮',
        domains: ['exmail.qq.com'],
        provider: 'imap',
        imapHost: 'imap.exmail.qq.com',
        imapPort: 993,
        imapSecurity: 'tls',
        smtpHost: 'smtp.exmail.qq.com',
        smtpPort: 465,
        smtpSecurity: 'tls',
        pop3Host: 'pop.exmail.qq.com',
        pop3Port: 995,
        pop3Security: 'tls',
        jmapUrl: '',
        hint: '企业邮通常要求使用客户端专用密码',
      },
      {
        key: '163',
        label: '网易 163',
        domains: ['163.com'],
        provider: 'imap',
        imapHost: 'imap.163.com',
        imapPort: 993,
        imapSecurity: 'tls',
        smtpHost: 'smtp.163.com',
        smtpPort: 465,
        smtpSecurity: 'tls',
        pop3Host: 'pop.163.com',
        pop3Port: 995,
        pop3Security: 'tls',
        jmapUrl: '',
        hint: '需要在网页版「POP3/SMTP/IMAP」设置中开启服务，并使用客户端授权码',
      },
      {
        key: '126',
        label: '网易 126',
        domains: ['126.com'],
        provider: 'imap',
        imapHost: 'imap.126.com',
        imapPort: 993,
        imapSecurity: 'tls',
        smtpHost: 'smtp.126.com',
        smtpPort: 465,
        smtpSecurity: 'tls',
        pop3Host: 'pop.126.com',
        pop3Port: 995,
        pop3Security: 'tls',
        jmapUrl: '',
        hint: '需要在网页版「POP3/SMTP/IMAP」设置中开启服务，并使用客户端授权码',
      },
      {
        key: 'yeah',
        label: '网易 yeah.net',
        domains: ['yeah.net'],
        provider: 'imap',
        imapHost: 'imap.yeah.net',
        imapPort: 993,
        imapSecurity: 'tls',
        smtpHost: 'smtp.yeah.net',
        smtpPort: 465,
        smtpSecurity: 'tls',
        pop3Host: 'pop.yeah.net',
        pop3Port: 995,
        pop3Security: 'tls',
        jmapUrl: '',
        hint: '需要在网页版「POP3/SMTP/IMAP」设置中开启服务，并使用客户端授权码',
      },
      {
        key: 'sina',
        label: '新浪邮箱',
        domains: ['sina.com'],
        provider: 'imap',
        imapHost: 'imap.sina.com',
        imapPort: 993,
        imapSecurity: 'tls',
        smtpHost: 'smtp.sina.com',
        smtpPort: 465,
        smtpSecurity: 'tls',
        pop3Host: 'pop.sina.com',
        pop3Port: 995,
        pop3Security: 'tls',
        jmapUrl: '',
        hint: '可能需要先在网页版邮箱设置中开启 IMAP/SMTP 服务',
      },
      {
        key: 'sohu',
        label: '搜狐邮箱',
        domains: ['sohu.com'],
        provider: 'imap',
        imapHost: 'imap.sohu.com',
        imapPort: 993,
        imapSecurity: 'tls',
        smtpHost: 'smtp.sohu.com',
        smtpPort: 465,
        smtpSecurity: 'tls',
        pop3Host: 'pop.sohu.com',
        pop3Port: 995,
        pop3Security: 'tls',
        jmapUrl: '',
        hint: '可能需要先在网页版邮箱设置中开启 IMAP/SMTP 服务',
      },
      {
        key: 'aliyun',
        label: '阿里云邮箱',
        domains: ['aliyun.com', 'aliyun.cn'],
        provider: 'imap',
        imapHost: 'imap.aliyun.com',
        imapPort: 993,
        imapSecurity: 'tls',
        smtpHost: 'smtp.aliyun.com',
        smtpPort: 465,
        smtpSecurity: 'tls',
        pop3Host: 'pop.aliyun.com',
        pop3Port: 995,
        pop3Security: 'tls',
        jmapUrl: '',
        hint: '使用邮箱登录密码或客户端专用密码',
      },
      {
        key: 'aliexmail',
        label: '阿里企业邮箱',
        domains: [],
        provider: 'imap',
        imapHost: 'imap.qiye.aliyun.com',
        imapPort: 993,
        imapSecurity: 'tls',
        smtpHost: 'smtp.qiye.aliyun.com',
        smtpPort: 465,
        smtpSecurity: 'tls',
        pop3Host: 'pop.qiye.aliyun.com',
        pop3Port: 995,
        pop3Security: 'tls',
        jmapUrl: '',
        hint: '企业邮箱使用登录密码；管理员需开启 IMAP/SMTP 服务',
      },
      {
        key: 'icloud',
        label: 'iCloud 邮箱',
        domains: ['icloud.com', 'me.com', 'mac.com'],
        provider: 'imap',
        imapHost: 'imap.mail.me.com',
        imapPort: 993,
        imapSecurity: 'tls',
        smtpHost: 'smtp.mail.me.com',
        smtpPort: 587,
        smtpSecurity: 'starttls',
        pop3Host: '',
        pop3Port: 0,
        pop3Security: '',
        jmapUrl: '',
        hint: '需要 Apple ID 的 App 专用密码',
      },
      {
        key: 'yahoo',
        label: 'Yahoo Mail',
        domains: ['yahoo.com'],
        provider: 'imap',
        imapHost: 'imap.mail.yahoo.com',
        imapPort: 993,
        imapSecurity: 'tls',
        smtpHost: 'smtp.mail.yahoo.com',
        smtpPort: 465,
        smtpSecurity: 'tls',
        pop3Host: '',
        pop3Port: 0,
        pop3Security: '',
        jmapUrl: '',
        hint: '需要生成 App Password',
      },
      {
        key: 'yandex',
        label: 'Yandex Mail',
        domains: ['yandex.com', 'yandex.ru'],
        provider: 'imap',
        imapHost: 'imap.yandex.com',
        imapPort: 993,
        imapSecurity: 'tls',
        smtpHost: 'smtp.yandex.com',
        smtpPort: 465,
        smtpSecurity: 'tls',
        pop3Host: 'pop.mail.yandex.com',
        pop3Port: 995,
        pop3Security: 'tls',
        jmapUrl: '',
        hint: '需要开启 IMAP 并创建应用专用密码',
      },
      {
        key: 'zoho',
        label: 'Zoho Mail',
        domains: ['zoho.com'],
        provider: 'imap',
        imapHost: 'imap.zoho.com',
        imapPort: 993,
        imapSecurity: 'tls',
        smtpHost: 'smtp.zoho.com',
        smtpPort: 465,
        smtpSecurity: 'tls',
        pop3Host: 'pop.zoho.com',
        pop3Port: 995,
        pop3Security: 'tls',
        jmapUrl: '',
        hint: '需要在设置中启用 IMAP 访问并生成应用专用密码',
      },
      {
        key: 'fastmail',
        label: 'Fastmail',
        domains: ['fastmail.com', 'fastmail.fm'],
        provider: 'imap',
        imapHost: 'imap.fastmail.com',
        imapPort: 993,
        imapSecurity: 'tls',
        smtpHost: 'smtp.fastmail.com',
        smtpPort: 465,
        smtpSecurity: 'tls',
        pop3Host: '',
        pop3Port: 0,
        pop3Security: '',
        jmapUrl: 'https://api.fastmail.com/jmap',
        hint: '需要生成应用专用密码；也支持 JMAP（预置了端点，可在类型中选择 JMAP）',
      },
      {
        key: 'gmx',
        label: 'GMX Mail',
        domains: ['gmx.com'],
        provider: 'imap',
        imapHost: 'imap.gmx.com',
        imapPort: 993,
        imapSecurity: 'tls',
        smtpHost: 'mail.gmx.com',
        smtpPort: 587,
        smtpSecurity: 'starttls',
        pop3Host: 'pop.gmx.com',
        pop3Port: 995,
        pop3Security: 'tls',
        jmapUrl: '',
        hint: '需要在网页版启用 POP3/IMAP 访问',
      },
      {
        key: 'proton',
        label: 'Proton Mail',
        domains: ['proton.me', 'protonmail.com'],
        provider: 'imap',
        imapHost: '127.0.0.1',
        imapPort: 1143,
        imapSecurity: 'starttls',
        smtpHost: '127.0.0.1',
        smtpPort: 1025,
        smtpSecurity: 'starttls',
        pop3Host: '',
        pop3Port: 0,
        pop3Security: '',
        jmapUrl: '',
        hint: '需安装并运行 Proton Mail Bridge，密码使用 Bridge 生成的专用密码',
      },
    ],
  })
}

export function demoAccountTest(): Promise<unknown> {
  return delay({ ok: true, lines: ['IMAP 登录成功', '发现 6 个文件夹', 'SMTP 连接成功'] }, 700)
}

export function demoAccountAdd(params: Record<string, unknown>): Promise<unknown> {
  const email = String(params.email ?? 'new@example.com')
  // Graph 纯后台（无 oauthState + clientSecret）：模拟后端的联网探测——
  // 租户不能是 common，密钥填 "invalid" 时给可读错误，同邮箱再加即幂等重登记
  if (params.provider === 'graph' && !params.oauthState && params.clientSecret) {
    const tenant = String(params.tenantId ?? '').trim()
    if (!tenant || tenant.toLowerCase() === 'common') {
      return demoFail(300, '请填写租户 ID（纯后台接入需要具体的租户，不能用 common）')
    }
    if (String(params.clientSecret) === 'invalid') {
      return demoFail(600, '应用令牌换取失败：Client Secret 无效或已过期（AADSTS7000215）')
    }
    const userId = String(params.userId ?? '').trim() || email
    const existing = accounts.find((item) => item.provider === 'graph' && item.email === email)
    if (existing) return delay({ account: existing, vault: 'keyring', warnings: [] }, 400)
    const account: Account = {
      ...accounts[0],
      id: accounts.length + 1,
      email,
      displayName: String(params.displayName ?? '').trim() || email.split('@')[0],
      username: email,
      provider: 'graph',
      protocol: 'graph',
      authType: 'oauth2_app',
      // 引擎不下发 clientId/tenantId；密钥更不会存进账户对象
      tenantId: '',
      clientId: '',
      userId,
      imapHost: '',
      imapPort: 0,
      imapSecurity: '',
      smtpHost: '',
      smtpPort: 0,
      smtpSecurity: '',
      signature: '',
    }
    accounts.push(account)
    return delay({ account, vault: 'keyring', warnings: [] }, 600)
  }
  const account: Account = {
    ...accounts[0],
    id: accounts.length + 1,
    email,
    displayName: String(params.displayName ?? email),
    username: String(params.username ?? email),
    signature: String(params.signature ?? ''),
    // 连接高级项：接受并回显，让演示模式的设置页能渲染这些字段
    incomingLogin: String(params.incomingLogin ?? 'automatic'),
    smtpLogin: String(params.smtpLogin ?? 'automatic'),
    smtpUsername: String(params.smtpUsername ?? ''),
    trustedCertificatePem: params.trustedCertificatePem ? String(params.trustedCertificatePem) : '',
    receiveOnly: Boolean(params.receiveOnly),
  }
  accounts.push(account)
  return delay({ account, vault: 'keyring', warnings: [] }, 400)
}

export function demoAccountUpdate(params: Record<string, unknown>): Promise<unknown> {
  const id = Number(params.id)
  const index = accounts.findIndex((item) => item.id === id)
  if (index >= 0) {
    // 纯后台账户轮换 Client Secret：模拟后端联网校验（"invalid" → 可读错误）；
    // 密钥只在此处读取，不写进账户对象，也不回显
    const { clientSecret, ...rest } = params
    if (typeof clientSecret === 'string' && clientSecret.trim() === 'invalid') {
      return demoFail(600, '应用令牌换取失败：Client Secret 无效或已过期（AADSTS7000215）')
    }
    accounts[index] = { ...accounts[index], ...(rest as unknown as Account) }
    return clientSecret ? delay({ account: accounts[index] }, 500) : Promise.resolve({ account: accounts[index] })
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
  // 对齐真实契约：顶层 password 不传=保留，''=清除，非空=改写（F3）
  if (typeof params.password === 'string' && params.password !== '') next.passwordSaved = true
  else if (params.password === '') next.passwordSaved = false
  demoNetworks[id] = next
  return delay({ settings: next }, 200)
}

export function demoAccountNetworkCheck(): Promise<unknown> {
  return delay({ status: 'answered', host: 'imap.fernwood.example' }, 400)
}

const demoAutoReplies: Record<number, AutoReplySettings> = {}

export function demoAccountAutoReply(params: Record<string, unknown>): Promise<unknown> {
  const id = Number(params.accountId)
  // Graph 纯后台账户：引擎报告 capability=none（无 Sieve / 服务器端自动回复）
  if (accounts.find((item) => item.id === id)?.authType === 'oauth2_app') {
    return delay(
      {
        settings: {
          enabled: false,
          subject: '',
          text: '',
          startsAt: null,
          endsAt: null,
          contactsOnly: false,
          domainOnly: false,
        },
        capability: 'none',
      },
      150,
    )
  }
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
  // W7 演示：首次启用模拟 IMAP Sieve 服务器要确认（{ask}），驱动设置页的
  // 应用内二次确认行（render-check 断言点）；带 allow 重调 / 已管理过脚本后不再询问。
  if (params.allow === undefined && !demoAutoReplies[id] && next.enabled) {
    return delay({ ask: { kind: 'replace', script: '' }, settings: next }, 300)
  }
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
    protocol: 'pop3',
    imapHost: pop3Host,
    imapPort: Number(params.pop3Port ?? 995),
    imapSecurity: String(params.pop3Security ?? 'tls'),
    smtpHost: params.receiveOnly ? '' : String(params.smtpHost ?? ''),
    smtpPort: params.receiveOnly ? 0 : Number(params.smtpPort ?? 587),
    smtpSecurity: String(params.smtpSecurity ?? 'tls'),
    incomingLogin: String(params.incomingLogin ?? 'automatic'),
    smtpLogin: String(params.smtpLogin ?? 'automatic'),
    smtpUsername: String(params.smtpUsername ?? ''),
    trustedCertificatePem: params.trustedCertificatePem ? String(params.trustedCertificatePem) : '',
    receiveOnly: Boolean(params.receiveOnly),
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

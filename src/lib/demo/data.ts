/**
 * 演示数据（仅 `?demo=1` 且没有宿主 Sidecar 时启用）
 *
 * 用途：在没有邮箱账号的环境里预览界面、检查布局与交互。
 * 所有数据都保存在内存里，刷新页面即恢复初始状态；不会发起任何网络请求。
 */

import type {
  Account,
  Attachment,
  Mailbox,
  MessageDetail,
  MessageSummary,
  Settings,
  ThreadItem,
} from '../rpc'

export const now = Date.now()
export const second = 1_000
export const minute = 60_000
export const hour = 60 * minute
export const day = 24 * hour

export const settings: Settings = {
  theme: 'light',
  // W7：演示模式不带显式 locale（undefined）→ ui store 按宿主语言兜底（无桥时 zh-CN）
  locale: 'host',
  density: 'comfortable',
  remoteImages: false,
  markReadOnOpen: true,
  undoDelay: 10,
  syncInterval: 5,
  conversations: true,
  pageSize: 60,
  previewLines: 1,
  showAvatars: true,
  groupMailByDate: true,
  messageView: 'original',
  plainTextFixedWidth: true,
  corners: 'default',
  networkProxy: {
    mode: 'system',
    manual: { kind: 'socks5', host: '', port: 1080, user: '', bypass: '' },
  },
  networkProxyPasswordSaved: false,
}

export const accounts: Account[] = [
  {
    id: 1,
    email: 'dana@fernwood.example',
    displayName: 'Dana Reyes',
    username: 'dana@fernwood.example',
    provider: 'imap',
    authType: 'password',
    tenantId: '',
    clientId: '',
    imapHost: 'imap.fernwood.example',
    imapPort: 993,
    imapSecurity: 'tls',
    smtpHost: 'smtp.fernwood.example',
    smtpPort: 465,
    smtpSecurity: 'tls',
    incomingLogin: 'automatic',
    smtpLogin: 'automatic',
    smtpUsername: '',
    trustedCertificatePem: '',
    receiveOnly: false,
    signature: 'Dana Reyes\nHead of Product, Fernwood',
    color: '#e8660c',
    syncEnabled: true,
    syncInterval: 5,
    lastSyncAt: now - 2 * minute,
    lastError: '',
  },
  {
    id: 2,
    email: 'lin.chen@example.com',
    displayName: '陈琳',
    username: 'lin.chen@example.com',
    provider: 'imap',
    authType: 'password',
    tenantId: '',
    clientId: '',
    imapHost: 'imap.exmail.qq.com',
    imapPort: 993,
    imapSecurity: 'tls',
    smtpHost: 'smtp.exmail.qq.com',
    smtpPort: 465,
    smtpSecurity: 'tls',
    incomingLogin: 'login',
    smtpLogin: 'automatic',
    smtpUsername: '',
    trustedCertificatePem: '',
    receiveOnly: false,
    signature: '陈琳\n数字化中心',
    color: '#3584e4',
    syncEnabled: true,
    syncInterval: 10,
    lastSyncAt: now - 12 * minute,
    lastError: '',
  },
  {
    // Graph OAuth 账户：验证「服务器设置」折叠区对 OAuth 账户隐藏
    id: 3,
    email: 'melissa@contoso.example',
    displayName: 'Melissa',
    username: 'melissa@contoso.example',
    provider: 'graph',
    authType: 'oauth2',
    tenantId: 'common',
    clientId: 'demo-graph-client',
    imapHost: 'outlook.office365.com',
    imapPort: 993,
    imapSecurity: 'tls',
    smtpHost: 'smtp.office365.com',
    smtpPort: 587,
    smtpSecurity: 'starttls',
    signature: '',
    color: '#9141ac',
    syncEnabled: true,
    syncInterval: 15,
    lastSyncAt: now - 30 * minute,
    lastError: '',
  },
  {
    // POP3 账户：验证「服务器副本保留」下拉与 POP3 专属文案
    id: 4,
    email: 'peter@mailbox.example',
    displayName: 'Peter',
    username: 'peter@mailbox.example',
    provider: 'imap',
    protocol: 'pop3',
    authType: 'password',
    tenantId: '',
    clientId: '',
    imapHost: 'pop.mailbox.example',
    imapPort: 995,
    imapSecurity: 'tls',
    smtpHost: 'smtp.mailbox.example',
    smtpPort: 465,
    smtpSecurity: 'tls',
    incomingLogin: 'automatic',
    smtpLogin: 'automatic',
    smtpUsername: '',
    trustedCertificatePem: '',
    receiveOnly: false,
    signature: '',
    color: '#2190a4',
    syncEnabled: true,
    syncInterval: 30,
    lastSyncAt: now - 65 * minute,
    lastError: '',
  },
]

let mailboxId = 100
function mailbox(
  accountId: number,
  name: string,
  role: string,
  unread: number,
  total: number,
  order: number,
  synced = true,
): Mailbox {
  return {
    id: ++mailboxId,
    accountId,
    name,
    delimiter: '/',
    role,
    unread,
    total,
    // synced=false 表示这个文件夹从未同步过（自定义文件夹的初始状态）
    uidValidity: synced ? 1 : 0,
    lastUid: synced ? total : 0,
    selectable: true,
    sortOrder: order,
  }
}

export const mailboxes: Mailbox[] = [
  mailbox(1, 'INBOX', 'inbox', 8, 1284, 0),
  mailbox(1, 'Sent', 'sent', 0, 322, 1),
  mailbox(1, 'Drafts', 'drafts', 1, 4, 2),
  mailbox(1, 'Archive', 'archive', 0, 640, 3),
  mailbox(1, 'Junk', 'junk', 0, 12, 4),
  mailbox(1, 'Trash', 'trash', 0, 0, 5),
  mailbox(2, 'INBOX', 'inbox', 3, 86, 0),
  mailbox(2, 'Sent Messages', 'sent', 0, 40, 1),
  mailbox(2, 'Drafts', 'drafts', 0, 1, 2),
  mailbox(2, 'Archive', 'archive', 0, 15, 3),
  mailbox(2, 'Junk', 'junk', 0, 2, 4),
  // 国内邮箱常见的第二个垃圾类文件夹，用来验证「同角色不重复显示同一个名字」
  mailbox(2, '广告邮件', 'junk', 0, 8, 5),
  mailbox(2, 'Trash', 'trash', 0, 0, 6),
  // 自定义文件夹：从未同步过，首次点开应自动拉一次
  mailbox(2, '订阅邮件', 'custom', 0, 12, 7, false),
]

export const avatar = (initials: string, color: string) =>
  `data:image/svg+xml;utf8,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48"><rect width="48" height="48" rx="24" fill="${color}"/><text x="24" y="30" font-family="Segoe UI,Arial" font-size="17" font-weight="600" fill="#fff" text-anchor="middle">${initials}</text></svg>`,
  )}`

const inlineChart = avatar('图', '#2ec27e')

export interface DemoMessage extends MessageDetail {
  threadKey: string
}

let nextId = 1000

/** 取下一个演示消息 id（拆分前为 mail/import 里的内联 ++nextId） */
export function nextMessageId(): number {
  return ++nextId
}

function makeThread(input: {
  accountId: number
  mailboxRole: string
  subject: string
  fromName: string
  fromAddr: string
  to: string[]
  date: number
  snippet: string
  body: string
  unread?: boolean
  flagged?: boolean
  attachments?: Attachment[]
  html?: string
  highImportance?: boolean
  messages?: Array<{
    fromName: string
    fromAddr: string
    to: string[]
    date: number
    body: string
    html?: string
  }>
}): { thread: ThreadItem; messages: DemoMessage[] } {
  const account = accounts.find((item) => item.id === input.accountId) ?? accounts[0]
  const box = mailboxes.find(
    (item) => item.accountId === input.accountId && item.role === input.mailboxRole,
  ) ?? mailboxes[0]
  // 与 core 一致：threadId 是数字字符串，标签/移动等按 number 传参。
  const threadId = String(nextId)
  const baseMessage = buildMessage({
    threadId,
    mailbox: box,
    account,
    subject: input.subject,
    fromName: input.fromName,
    fromAddr: input.fromAddr,
    to: input.to,
    date: input.date,
    snippet: input.snippet,
    body: input.body,
    html: input.html,
    unread: input.unread,
    flagged: input.flagged,
    attachments: input.attachments,
    highImportance: input.highImportance,
  })

  const messages: DemoMessage[] = [baseMessage as DemoMessage]
  for (const extra of input.messages ?? []) {
    messages.push(
      buildMessage({
        threadId,
        mailbox: box,
        account,
        subject: input.subject,
        fromName: extra.fromName,
        fromAddr: extra.fromAddr,
        to: extra.to,
        date: extra.date,
        snippet: extra.body.slice(0, 120),
        body: extra.body,
        html: extra.html,
        unread: false,
        flagged: false,
        attachments: undefined,
      }) as DemoMessage,
    )
  }

  const latest = messages[messages.length - 1]
  const thread: ThreadItem = {
    threadId,
    subject: input.subject,
    snippet: input.snippet,
    date: latest.date,
    fromName: latest.fromName,
    fromAddr: latest.fromAddr,
    toAddrs: latest.toAddrs,
    accountId: input.accountId,
    accountEmail: account.email,
    accountColor: account.color,
    mailboxId: box.id,
    mailboxRole: box.role,
    latestId: latest.id,
    count: messages.length,
    unread: messages.filter((message) => !message.seen).length,
    flagged: messages.some((message) => message.flagged),
    hasAttachments: messages.some((message) => message.hasAttachments),
    answered: messages.some((message) => message.answered),
    participants: messages.map((message) => ({ name: message.fromName, email: message.fromAddr })),
    labelIds: [],
  }
  return { thread, messages }
}

function buildMessage(input: {
  threadId: string
  mailbox: Mailbox
  account: Account
  subject: string
  fromName: string
  fromAddr: string
  to: string[]
  date: number
  snippet: string
  body: string
  html?: string
  unread?: boolean
  flagged?: boolean
  attachments?: Attachment[]
  highImportance?: boolean
}): DemoMessage {
  const id = ++nextId
  const html =
    input.html ??
    `<div style="font-family:Segoe UI,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.65;color:#1f1f23">
      ${input.body
        .split('\n\n')
        .map((paragraph) => `<p style="margin:0 0 12px">${paragraph.replace(/\n/g, '<br>')}</p>`)
        .join('')}
    </div>`
  const summary: MessageSummary = {
    id,
    accountId: input.account.id,
    mailboxId: input.mailbox.id,
    mailboxRole: input.mailbox.role,
    uid: id,
    messageId: `<${id}@demo>`,
    threadId: input.threadId,
    subject: input.subject,
    fromName: input.fromName,
    fromAddr: input.fromAddr,
    toAddrs: input.to,
    ccAddrs: [],
    date: input.date,
    size: 18_000,
    snippet: input.snippet,
    seen: !input.unread,
    flagged: Boolean(input.flagged),
    answered: false,
    draft: false,
    hasAttachments: (input.attachments ?? []).length > 0,
    bodyLoaded: true,
  }
  return {
    ...summary,
    // R07：消息级重要度（后端契约 highImportance；演示数据直接放在消息上）
    ...(input.highImportance ? { highImportance: true } : {}),
    threadKey: input.threadId,
    textBody: input.body,
    htmlBody: html,
    attachments: input.attachments ?? [],
    inReplyTo: '',
    references: [],
    accountEmail: input.account.email,
    accountName: input.account.displayName,
    signature: input.account.signature,
  }
}

export const demoThreads: DemoMessage[][] = []

/*
 * 正文渲染回归样本：只有带 ?rich=1 时才挂进 demo 列表，日常演示不受影响。
 * scripts/render-check.mjs / render-check-dark.mjs 用它检查标题层级、列表圆点、
 * 表格边框、远程图片拦截与 <style> 作用域。
 * ?rich=2 换成「固定 700px 宽 + body{overflow:hidden}」的传统营销邮件模板，
 * 用来复现窄窗口下正文被裁切、滚不动的问题（scripts/render-check-scroll.mjs）。
 */
const demoSearch = new URLSearchParams(
  typeof window === 'undefined' ? '' : window.location.search,
)
const richParam = demoSearch.get('rich')
const richSample = richParam !== null
const scrollSample = richParam === '2'
/** ?evil=1：挂一封刻意构造的恶意邮件，供 scripts/sanitize-check.mjs 做注入回归 */
const evilSample = demoSearch.get('evil') !== null

/*
 * ?apponly=1：追加一个 Graph 纯后台（应用权限）账户与只读文件夹，用来检查这类账户的
 * UI 门控（无重新授权、更新 Client Secret、日历/Teams 提示、不能新建文件夹……）。
 * 默认演示不含它，免得改变其它回归脚本断言的账户数量。
 */
if (demoSearch.get('apponly') !== null) {
  accounts.push(
    {
      // Graph 纯后台（应用权限）账户：无浏览器重新授权、无日历/Teams、文件夹只读；
      // clientId/tenantId 引擎不下发（恒为空串），目标邮箱在 userId
      id: 5,
      email: 'ops@contoso.example',
      displayName: 'Ops Mailbox',
      username: 'ops@contoso.example',
      provider: 'graph',
      protocol: 'graph',
      authType: 'oauth2_app',
      tenantId: '',
      clientId: '',
      userId: 'ops@contoso.example',
      imapHost: '',
      imapPort: 0,
      imapSecurity: '',
      smtpHost: '',
      smtpPort: 0,
      smtpSecurity: '',
      signature: '',
      color: '#e5a50a',
      syncEnabled: true,
      syncInterval: 15,
      lastSyncAt: now - 8 * minute,
      lastError: '',
    },
  )
  mailboxes.push(
    // Graph 纯后台账户：系统文件夹不可改名/删除，自建文件夹可以（canCreateChildren 等由引擎下发）
    { ...mailbox(5, 'Inbox', 'inbox', 0, 0, 0), canCreateChildren: false, canRename: false, canDelete: false },
    { ...mailbox(5, 'Sent Items', 'sent', 0, 0, 1), canCreateChildren: false, canRename: false, canDelete: false },
    { ...mailbox(5, 'Drafts', 'drafts', 0, 0, 2), canCreateChildren: false, canRename: false, canDelete: false },
    { ...mailbox(5, '项目', 'custom', 0, 0, 3), canCreateChildren: true, canRename: true, canDelete: true },
  )
}

const scrollSampleHtml = `<style>
  html, body { height: 100%; overflow: hidden; margin: 0; padding: 0; }
  body { font-family: -apple-system, "Segoe UI", Helvetica, Arial, sans-serif; font-size: 14px; color: #1f2328; background: #f4f5f7; }
  .wrap { width: 700px; margin: 0 auto; background: #ffffff; }
  .hero { background: #b3122f; color: #ffffff; padding: 28px 32px; }
  .hero h1 { margin: 0 0 8px; font-size: 26px; }
  .stat { display: inline-block; width: 30%; padding: 16px 0; text-align: center; }
  .stat b { display: block; font-size: 22px; color: #b3122f; }
</style>
<div class="wrap">
  <div class="hero">
    <div style="font-size:12px;letter-spacing:2px;opacity:.8">WEEKLY INTELLIGENCE</div>
    <h1>行业情报周报</h1>
    <div>2026-10-22 20:01 完成 · 耗时 4.9 分钟 · 新增 31 条</div>
  </div>
  <div style="padding:20px 32px">
    <div class="stat"><b>31 条</b>新增信息</div>
    <div class="stat"><b>4.9 分钟</b>执行耗时</div>
    <div class="stat"><b>1 条</b>警告</div>
  </div>
  ${Array.from({ length: 6 })
    .map(
      (_, index) => `<div style="margin:0 20px 18px;padding:16px;border:1px solid #e6e8eb">
    <div style="font-weight:700;margin-bottom:6px">${index + 1}. 发布日期：Wed, 21 Oct 2026 0${index}:00:00 GMT</div>
    <div style="color:#4a4a52;line-height:1.6">OpenAI built ChatGPT's ad stack to understand conversational intent and keep ads relevant; this entry exists to make the body tall enough that the reader definitely has to scroll.</div>
  </div>`,
    )
    .join('')}
</div>`

const richSampleHtml = `<style>
  body { font-family: -apple-system, "Segoe UI", Helvetica, Arial, sans-serif; font-size: 15px; color: #1f2328; background: #fffdf5; }
  .card { border: 1px solid #d1d9e0; border-radius: 8px; padding: 16px; }
  h2 { font-size: 18px; margin: 16px 0 8px; }
  @media (min-width: 900px) { h3 { letter-spacing: 0.06em; color: #0a7a44; } }
</style>
<div>
  <img src="https://github.example/assets/logo.png" width="48" height="48" alt="GitHub">
  <img src="https://tracker.example/pixel.gif" width="1" height="1" alt="">
  <h1>Validate catalog workflow run, Attempt #2</h1>
  <h2>Validate catalog, Attempt #2: All jobs have failed</h2>
  <div class="card">
    <img src="https://github.example/assets/hero.png" width="300" alt="hero">
    <p>Status &middot; Job &middot; Annotations</p>
  </div>
  <h3>Steps</h3>
  <ul>
    <li>Checkout repository</li>
    <li>Validate catalog
      <ul>
        <li>schema check failed: <code>catalog.yaml:42</code></li>
        <li>see <a href="https://example.com/log">run log</a></li>
      </ul>
    </li>
  </ul>
  <ol>
    <li>Install dependencies</li>
    <li>Run <code>pnpm validate</code></li>
  </ol>
  <blockquote>Failure in 5 seconds — exit code 1.</blockquote>
  <hr>
  <table border="1">
    <tr><th>Status</th><th>Job</th></tr>
    <tr><td>Failed</td><td>validate</td></tr>
  </table>
  <pre>Error: catalog entry "dbx-store" is missing field "owner"</pre>
  <img src="https://github.example/assets/footer.png" style="width:100%" alt="footer">
</div>`

{
  if (evilSample) {
    // 每条载荷都会往 window.__dbxXss 写标记：只要它出现，就说明注入成功了
    const evilSampleHtml = `<style>
  body { background: url(https://evil.example/track-body.png); }
  .lead { font-size: 15px; color: #1f2328; }
</style>
<div class="lead" style="background-image:url(https://evil.example/track-inline.png)">
  <p>这是一封用于注入回归的样例邮件，正文看起来一切正常。</p>
  <img src="x" onerror="window.__dbxXss = 'img-onerror'" alt="bad-image">
  <img src="https://evil.example/beacon.gif" width="1" height="1" alt="">
  <a href="javascript:window.__dbxXss='js-href'">看起来是普通链接</a>
  <a href="https://example.com/ok">正常链接</a>
  <iframe src="https://evil.example/frame"></iframe>
  <svg onload="window.__dbxXss='svg-onload'"><circle r="10"></circle></svg>
  <script>window.__dbxXss = 'script-tag'</script>
  <form action="https://evil.example/post"><input name="secret" value="1"></form>
  <p>结尾段落，用于确认正文仍然渲染。</p>
</div>`
    const item = makeThread({
      accountId: 1,
      mailboxRole: 'inbox',
      subject: '[安全回归] 含脚本与远程资源的邮件',
      fromName: 'Security Probe',
      fromAddr: 'probe@evil.example',
      to: ['dana@fernwood.example'],
      date: now - 30 * second,
      snippet: '这是一封用于注入回归的样例邮件，正文看起来一切正常。',
      unread: true,
      body: '这是一封用于注入回归的样例邮件，正文看起来一切正常。',
      html: evilSampleHtml,
    })
    demoThreads.push(item.messages)
  }
  if (richSample) {
    const item = makeThread({
      accountId: 1,
      mailboxRole: 'inbox',
      subject: '[t8y2/dbx-store] Validate catalog workflow run, Attempt #2',
      fromName: 'GitHub',
      fromAddr: 'notifications@github.com',
      to: ['dana@fernwood.example'],
      date: now - 2 * minute,
      snippet: 'Validate catalog, Attempt #2: All jobs have failed',
      unread: true,
      body: 'Validate catalog, Attempt #2: All jobs have failed',
      html: richSampleHtml,
    })
    demoThreads.push(item.messages)
  }
  if (scrollSample) {
    const item = makeThread({
      accountId: 1,
      mailboxRole: 'inbox',
      subject: '行业情报周报 · 2026 第 43 周',
      fromName: '情报服务',
      fromAddr: 'digest@intel.example',
      to: ['dana@fernwood.example'],
      date: now - 1 * minute,
      snippet: '2026-10-22 20:01 完成 · 耗时 4.9 分钟 · 新增 31 条',
      unread: true,
      body: '2026-10-22 20:01 完成 · 耗时 4.9 分钟 · 新增 31 条',
      html: scrollSampleHtml,
    })
    demoThreads.push(item.messages)
  }
}
// ==== 临时样例结束 ====

{
  const item = makeThread({
    accountId: 1,
    mailboxRole: 'inbox',
    subject: 'Q4 roadmap review',
    fromName: 'Priya Raman',
    fromAddr: 'priya@fernwood.example',
    to: ['dana@fernwood.example', 'jonas@fernwood.example'],
    date: now - 32 * minute,
    highImportance: true,
    snippet:
      'Hi both, I’ve put the Q4 roadmap draft in the shared folder. The big open question is whether the offline editor ships…',
    unread: true,
    body: `Hi both,

I’ve put the Q4 roadmap draft in the shared folder. The big open question is whether the offline editor ships in October or slips to November. Everything else has room.

Dana, can you sanity-check Jonas’s estimate before Friday? If last-write-wins is acceptable to support, I’m happy to commit to October.

Priya Raman
Head of Product, Fernwood`,
    html: `<div style="font-family:Segoe UI,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.7;color:#1f1f23">
      <p style="margin:0 0 14px">Hi both,</p>
      <p style="margin:0 0 14px">I’ve put the Q4 roadmap draft in the shared folder. The big open question is whether the offline editor ships in October or slips to November. Everything else has room.</p>
      <p style="margin:0 0 14px">Dana, can you sanity-check Jonas’s estimate before Friday? If last-write-wins is acceptable to support, I’m happy to commit to October.</p>
      <p style="margin:0 0 4px">Priya Raman</p>
      <p style="margin:0;color:#6e6e76">Head of Product, Fernwood</p>
      <div style="margin-top:18px;padding:12px 14px;border:1px solid #ececef;border-radius:10px;background:#fafafb">
        <div style="font-size:12px;color:#6e6e76;margin-bottom:8px">离线编辑器 · 交付估算</div>
        <img src="${inlineChart}" alt="chart" style="max-width:100%;border-radius:8px">
      </div>
    </div>`,
    messages: [
      {
        fromName: 'Jonas Weber',
        fromAddr: 'jonas@fernwood.example',
        to: ['priya@fernwood.example', 'dana@fernwood.example'],
        date: now - 26 * minute,
        body: `Left my comments. Short version: October is possible if we cut sync conflict resolution down to last-write-wins for the first release.`,
      },
    ],
  })
  demoThreads.push(item.messages)
}

{
  const item = makeThread({
    accountId: 1,
    mailboxRole: 'inbox',
    subject: 'Your tickets: Lisbon to Porto, Friday an…',
    fromName: 'CP Comboios',
    fromAddr: 'bilhetes@cp.example',
    to: ['dana@fernwood.example'],
    date: now - 3 * hour,
    snippet:
      'Your booking is confirmed. The calendar file attached holds both journeys. Show the QR code at the gate.',
    unread: true,
    flagged: false,
    attachments: [
      {
        index: 2,
        filename: 'lisbon-porto.ics',
        mime: 'text/calendar',
        size: 2048,
        contentId: '',
        inline: false,
      },
      {
        index: 3,
        filename: 'tickets.pdf',
        mime: 'application/pdf',
        size: 128_400,
        contentId: '',
        inline: false,
      },
    ],
    body: `Hello Dana,

Your booking is confirmed: Lisbon Oriente → Porto Campanhã, Friday 18:09, coach 4, seat 12A.

The calendar file attached holds both journeys. Show the QR code at the gate.

CP Comboios`,
  })
  demoThreads.push(item.messages)
}

{
  const item = makeThread({
    accountId: 1,
    mailboxRole: 'inbox',
    subject: 'Saturday hike?',
    fromName: 'Mara Okafor',
    fromAddr: 'mara.okafor@example.com',
    to: ['dana@fernwood.example', 'priya@fernwood.example'],
    date: now - 4 * hour,
    snippet:
      'Theo’s in. Meet at mine at 7:45 and we’ll drive up together. Bring layers, it’ll be cold at the top.',
    unread: true,
    body: `Theo’s in. Meet at mine at 7:45 and we’ll drive up together. Bring layers, it’ll be cold at the top.`,
  })
  demoThreads.push(item.messages)
}

{
  const item = makeThread({
    accountId: 1,
    mailboxRole: 'inbox',
    subject: 'Thesis chapter 3 feedback',
    fromName: 'Prof. Kemi Adeyemi',
    fromAddr: 'k.adeyemi@uni.example',
    to: ['dana@fernwood.example'],
    date: now - 7 * hour,
    snippet:
      'Dear Dana, I’ve read chapter 3. The methodology section is much stronger than in the last draft, but the sample…',
    unread: true,
    body: `Dear Dana,

I’ve read chapter 3. The methodology section is much stronger than in the last draft, but the sample description still needs work. Send me a revised version by the end of the month and we can talk through the analysis.

Kemi`,
  })
  demoThreads.push(item.messages)
}

{
  const item = makeThread({
    accountId: 1,
    mailboxRole: 'inbox',
    subject: 'Updated invitation: Sprint planning',
    fromName: 'Jonas Weber',
    fromAddr: 'jonas@fernwood.example',
    to: ['dana@fernwood.example'],
    date: now - 1 * day,
    snippet: 'Moved this so the whole team can make it. Same room, Jonas',
    body: `Moved this so the whole team can make it.

Same room, Jonas`,
  })
  demoThreads.push(item.messages)
}

{
  const item = makeThread({
    accountId: 1,
    mailboxRole: 'inbox',
    subject: 'Invitation: Offline editor design review',
    fromName: 'Priya Raman',
    fromAddr: 'priya@fernwood.example',
    to: ['dana@fernwood.example'],
    date: now - 1 * day - 2 * hour,
    snippet:
      'Walking through the offline editor design before we commit to a date. Agenda in the description.',
    unread: true,
    flagged: true,
    body: `Walking through the offline editor design before we commit to a date.

Agenda in the description.`,
  })
  demoThreads.push(item.messages)
}

{
  const item = makeThread({
    accountId: 1,
    mailboxRole: 'inbox',
    subject: 'Your September statement is ready',
    fromName: 'Juniper Bank',
    fromAddr: 'statements@juniper.example',
    to: ['dana@fernwood.example'],
    date: now - 1 * day - 6 * hour,
    snippet: 'Your September statement is ready to view.',
    body: `Your September statement is ready to view.

This message was sent from an unmonitored address.`,
  })
  demoThreads.push(item.messages)
}

{
  const item = makeThread({
    accountId: 1,
    mailboxRole: 'inbox',
    subject: 'Allotment rota for October',
    fromName: 'Tomas Silva',
    fromAddr: 'tomas@allotment.example',
    to: ['dana@fernwood.example'],
    date: now - 2 * day,
    snippet: 'Hi all, rota attached. Two slots still open on the 18th and 25th.',
    unread: true,
    // UX-7：正文说「Rota attached」就得有附件——补一条真实附件条目
    attachments: [
      {
        index: 2,
        filename: 'allotment-rota-october.csv',
        mime: 'text/csv',
        size: 3_600,
        contentId: '',
        inline: false,
      },
    ],
    body: `Hi all,

Rota attached. Two slots still open on the 18th and 25th — reply here if you can take one.

Tomas`,
  })
  demoThreads.push(item.messages)
}

{
  const item = makeThread({
    accountId: 2,
    mailboxRole: 'inbox',
    subject: '数据中台二期验收材料',
    fromName: '王磊',
    fromAddr: 'wang.lei@example.com',
    to: ['lin.chen@example.com'],
    date: now - 55 * minute,
    snippet: '陈琳，二期验收材料已按模板整理完毕，请确认数据质量报告的口径是否一致。',
    unread: true,
    flagged: true,
    attachments: [
      {
        index: 2,
        filename: '二期验收材料.xlsx',
        mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        size: 3_240_000,
        contentId: '',
        inline: false,
      },
    ],
    body: `陈琳，

二期验收材料已按模板整理完毕，请确认数据质量报告的口径是否一致。如果没问题，我约周四下午评审。

王磊`,
  })
  demoThreads.push(item.messages)
}

{
  const item = makeThread({
    accountId: 2,
    mailboxRole: 'inbox',
    subject: 'Re: 11 月值班表',
    fromName: '赵敏',
    fromAddr: 'zhao.min@example.com',
    to: ['lin.chen@example.com'],
    date: now - 5 * hour,
    snippet: '11 月 8 日我出差，能否和 15 日对调一下？谢谢。',
    unread: true,
    body: `陈琳，

11 月 8 日我出差，能否和 15 日对调一下？谢谢。

赵敏`,
    messages: [
      {
        fromName: '陈琳',
        fromAddr: 'lin.chen@example.com',
        to: ['zhao.min@example.com'],
        date: now - 6 * hour,
        body: `各位，11 月值班表初稿已发，请在本周内确认。`,
      },
    ],
  })
  demoThreads.push(item.messages)
}

{
  const item = makeThread({
    accountId: 1,
    mailboxRole: 'sent',
    subject: 'Re: Q4 roadmap review',
    fromName: 'Dana Reyes',
    fromAddr: 'dana@fernwood.example',
    to: ['priya@fernwood.example'],
    date: now - 20 * minute,
    snippet: 'Thanks, Priya. I checked Jonas’s estimate: last-write-wins is fine for October.',
    body: `Thanks, Priya. I checked Jonas’s estimate: last-write-wins is fine for October, and I can support it.`,
  })
  demoThreads.push(item.messages)
}

export const allMessages = demoThreads.flat()

/** 注入一条演示线程（可指定固定 messageId，如日历邀请卡），并登记进索引。 */
export function installDemoThread(
  input: Parameters<typeof makeThread>[0] & { messageId?: number },
): { threadId: string; messageId: number } {
  const before = nextId
  const item = makeThread(input)
  demoThreads.push(item.messages)
  allMessages.push(...item.messages)
  let messageId = item.messages[item.messages.length - 1].id
  if (input.messageId !== undefined) {
    messageId = input.messageId
    item.messages[0].id = messageId
  }
  for (const message of item.messages) messageById.set(message.id, message)
  nextId = before
  return { threadId: item.thread.threadId, messageId }
}
export const messageById = new Map<number, DemoMessage>()
for (const message of allMessages) messageById.set(message.id, message)

export const contacts = Array.from(
  new Map(
    allMessages
      .map((message) => ({ name: message.fromName, email: message.fromAddr }))
      .concat([
        { name: 'Priya Raman', email: 'priya@fernwood.example' },
        { name: 'Jonas Weber', email: 'jonas@fernwood.example' },
        { name: '王磊', email: 'wang.lei@example.com' },
      ])
      .map((item) => [item.email, item]),
  ).values(),
)

export function delay<T>(value: T, ms = 120): Promise<T> {
  return new Promise((resolve) => setTimeout(() => resolve(value), ms))
}

export const demoDirs = [
  { name: 'Desktop', path: 'C:\\Users\\demo\\Desktop' },
  { name: 'Documents', path: 'C:\\Users\\demo\\Documents' },
  { name: 'Downloads', path: 'C:\\Users\\demo\\Downloads' },
  { name: 'Pictures', path: 'C:\\Users\\demo\\Pictures' },
]

export const pdfPart = btoa('%PDF-1.4 demo attachment')

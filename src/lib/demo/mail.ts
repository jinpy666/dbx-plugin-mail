/**
 * 演示模式：邮件域 handler（搜索/文件夹/标签/退订拉黑/同步/列表/会话/消息/联系人）
 */

import type { MailLabel, Mailbox, SavedSearch, ThreadItem } from '../rpc'
import {
  accounts,
  allMessages,
  avatar,
  contacts,
  delay,
  mailboxes,
  messageById,
  nextMessageId,
  pdfPart,
  settings,
  demoThreads,
} from './data'
import { DEFAULT_PROFILE_ID, useUI } from '../../stores/ui'
import type { Profile } from '../../stores/ui'

const demoSavedSearches: SavedSearch[] = [
  { id: 1, name: '账单', query: '账单' },
  { id: 2, name: 'GitHub 通知', query: 'GitHub' },
]
let demoSavedSearchSeq = 3

const demoLabels: MailLabel[] = [
  // 演示 Gmail 账户标签：ownerAccountId 用于展示「在标签列表中显示」菜单
  { id: 1, name: '工作', color: '#3584e4', keyword: 'Work', position: 0, ownerAccountId: 1, isAuto: false },
  { id: 2, name: '账单', color: '#f5b301', keyword: 'Receipts', position: 1, ownerAccountId: null, isAuto: false },
  { id: 3, name: '旅行', color: '#22a06b', keyword: 'Travel', position: 2, ownerAccountId: 1, isAuto: false },
  { id: 4, name: '通知', color: '#64748b', keyword: '', position: 3, ownerAccountId: null, isAuto: true },
]
let demoLabelSeq = 5
const demoThreadLabels = new Map<string, number[]>()

/** W4-A：演示会话的分栏归属（routeTab 写入；无记录 = 未手动归栏） */
const demoTabPins = new Map<string, string>()

/* ---------------- W5-A：Profile 切换（演示） ---------------- */

/** 与 demo/index.ts 的 demoEnabled 同口径的 URL 判断（避免反向 import 成环）。 */
function demoUrlActive(): boolean {
  return typeof window !== 'undefined' && new URLSearchParams(window.location.search).has('demo')
}

/** 演示 Profile 种子：各覆盖一个账户子集，侧栏切换器在 ?demo=1 下开箱可用。
 * 按 id 幂等（用户在设置里删过就不再补），仅演示模式写 ui store。 */
function seedDemoProfiles(): void {
  if (!demoUrlActive()) return
  const { profiles } = useUI.getState()
  const seeds: Profile[] = [
    { id: 'demo-work', name: '工作', color: '#3584e4', accountIds: [accounts[0]?.id ?? 1] },
    { id: 'demo-life', name: '生活', color: '#2ec27e', accountIds: accounts.slice(1).map((account) => account.id) },
  ]
  let added = false
  for (const seed of seeds) {
    if (profiles.some((profile) => profile.id === seed.id)) continue
    profiles.push(seed)
    added = true
  }
  if (!added) return
  // 排到默认 Profile 之后，写入持久化（ui store 的快照形状）
  const ordered = [
    ...profiles.filter((profile) => profile.id === DEFAULT_PROFILE_ID),
    ...profiles.filter((profile) => profile.id !== DEFAULT_PROFILE_ID),
  ]
  useUI.setState({ profiles: ordered })
  const persistKey = 'dbx-mail:ui'
  try {
    const raw = window.localStorage.getItem(persistKey)
    const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
    window.localStorage.setItem(
      persistKey,
      JSON.stringify({ ...parsed, profiles: ordered }),
    )
  } catch {
    /* localStorage 不可用（宿主 opaque origin）：内存态够演示用 */
  }
}
seedDemoProfiles()

/** profileId 参数 → 演示账户集合。'default'/空/未知 → null（不过滤，与
 * 引擎的降级语义一致）；已建 Profile → accountIds（可能为空集合 = 全过滤）。 */
function demoProfileAccountIds(params: Record<string, unknown>): number[] | null {
  const profileId = String(params.profileId ?? '').trim()
  if (!profileId || profileId === DEFAULT_PROFILE_ID) return null
  const profile = useUI.getState().profiles.find((item) => item.id === profileId)
  if (!profile) return null
  return profile.accountIds
}

// W4-A：演示数据补一封高重要度邮件（改演示数据本身，不动 data.ts 的结构）。
// 取第一封未读的收件箱邮件；一封都没有时退化为第一条消息。
const importanceTarget =
  allMessages.find((message) => message.mailboxRole === 'inbox' && !message.seen) ?? allMessages[0]
if (importanceTarget) importanceTarget.highImportance = true

// Outlook 后续标记（演示）：给第一封带 flagged 的收件箱邮件挂跟进截止时间，并给一封已读邮件挂 complete 状态
const flaggedDemoTarget = allMessages.find((message) => message.mailboxRole === 'inbox' && message.flagged)
if (flaggedDemoTarget) {
  flaggedDemoTarget.flagStatus = 'flagged'
  const due = new Date()
  due.setHours(18, 0, 0, 0)
  if (due.getTime() <= Date.now()) due.setDate(due.getDate() + 1)
  flaggedDemoTarget.flagDueAt = due.getTime()
}
const completedDemoTarget = allMessages.find(
  (message) =>
    message.mailboxRole === 'inbox' &&
    message.seen &&
    !message.flagged &&
    allMessages.filter((item) => item.threadId === message.threadId).length === 1,
)
if (completedDemoTarget) {
  completedDemoTarget.flagStatus = 'complete'
}

function matchesThread(thread: ThreadItem, params: Record<string, unknown>): boolean {
  const mailboxIdFilter = params.mailboxId as number | undefined
  const role = params.role as string | undefined
  const accountId = params.accountId as number | undefined
  const query = String(params.query ?? '').trim().toLowerCase()
  const kind = String(params.kind ?? 'all')
  const labelId = params.labelId as number | undefined
  const tab = params.tab as string | undefined
  const profileIds = demoProfileAccountIds(params)

  // W5-A Profile：集合为空 = 该 Profile 无账户，什么都不显示
  if (profileIds && !profileIds.includes(thread.accountId)) return false
  if (mailboxIdFilter && thread.mailboxId !== mailboxIdFilter) return false
  if (labelId && !thread.labelIds.includes(labelId)) return false
  if (role === 'starred' && !thread.flagged) return false
  if (role === 'inbox' && thread.mailboxRole !== 'inbox') return false
  if (role && !['starred', 'all', 'inbox'].includes(role) && thread.mailboxRole !== role) return false
  if (accountId && thread.accountId !== accountId) return false
  if (query) {
    const haystack = `${thread.subject} ${thread.snippet} ${thread.fromName} ${thread.fromAddr}`.toLowerCase()
    if (!haystack.includes(query)) return false
  }
  if (kind === 'unread' && thread.unread === 0) return false
  if (kind === 'flagged' && !thread.flagged) return false
  if (kind === 'files' && !thread.hasAttachments) return false
  // W4-A 分栏：手动归栏优先，未归栏的按重要度归类（与 core 的 Important/Other 语义对齐）
  if (tab === 'important') {
    const pin = demoTabPins.get(thread.threadId)
    if (pin ? pin !== 'important' : !thread.highImportance) return false
  } else if (tab === 'other') {
    const pin = demoTabPins.get(thread.threadId)
    if (pin ? pin !== 'other' : thread.highImportance) return false
  }
  return true
}

export function demoSearchSaved(): Promise<unknown> {
  return Promise.resolve({ items: demoSavedSearches })
}

export function demoSearchSave(params: Record<string, unknown>): Promise<unknown> {
  const id = Number(params.id ?? 0)
  const existing = demoSavedSearches.find((item) => item.id === id)
  const query = String(params.query ?? '')
  if (existing) {
    existing.name = String(params.name ?? existing.name)
    existing.query = query
    return Promise.resolve({ search: existing })
  }
  const search: SavedSearch = { id: demoSavedSearchSeq++, name: String(params.name ?? ''), query }
  demoSavedSearches.push(search)
  return Promise.resolve({ search })
}

export function demoSearchDelete(params: Record<string, unknown>): Promise<unknown> {
  const index = demoSavedSearches.findIndex((item) => item.id === Number(params.id))
  if (index >= 0) demoSavedSearches.splice(index, 1)
  return Promise.resolve({ deleted: true })
}

export function demoMailboxList(params: Record<string, unknown>): Promise<unknown> {
  return Promise.resolve({
    items: params.includeHidden ? mailboxes : mailboxes.filter((box) => !box.hidden),
  })
}

export function demoMailboxCreate(params: Record<string, unknown>): Promise<unknown> {
  const accountId = Number(params.accountId)
  const box: Mailbox = {
    id: Math.max(...mailboxes.map((item) => item.id)) + 1,
    accountId,
    name: String(params.name ?? ''),
    delimiter: '/',
    role: 'custom',
    unread: 0,
    total: 0,
    uidValidity: 0,
    lastUid: 0,
    selectable: true,
    canCreateChildren: true,
    canRename: true,
    canDelete: true,
    sortOrder: mailboxes.filter((item) => item.accountId === accountId).length,
  }
  mailboxes.push(box)
  return Promise.resolve({ ok: true })
}

export function demoMailboxRename(params: Record<string, unknown>): Promise<unknown> {
  const box = mailboxes.find((item) => item.id === Number(params.mailboxId))
  if (box) box.name = String(params.name ?? box.name)
  return Promise.resolve({ ok: true })
}

export function demoMailboxDelete(params: Record<string, unknown>): Promise<unknown> {
  const index = mailboxes.findIndex((item) => item.id === Number(params.mailboxId))
  if (index >= 0) mailboxes.splice(index, 1)
  return Promise.resolve({ ok: true })
}

export function demoMailboxHidden(params: Record<string, unknown>): Promise<unknown> {
  const box = mailboxes.find((item) => item.id === Number(params.mailboxId))
  if (box) box.hidden = params.hidden !== false
  return Promise.resolve({ ok: true })
}

export function demoMailboxSynced(params: Record<string, unknown>): Promise<unknown> {
  const box = mailboxes.find((item) => item.id === Number(params.mailboxId))
  if (box) box.synced = params.synced !== false
  return Promise.resolve({ ok: true })
}

export function demoLabelList(): Promise<unknown> {
  return Promise.resolve({ items: demoLabels })
}

export function demoLabelSave(params: Record<string, unknown>): Promise<unknown> {
  const id = Number(params.id ?? 0)
  const existing = demoLabels.find((item) => item.id === id)
  if (existing) {
    existing.name = String(params.name ?? existing.name)
    existing.color = String(params.color ?? existing.color)
    if (params.listVisibility !== undefined) {
      existing.listVisibility = params.listVisibility as MailLabel['listVisibility']
    }
    return Promise.resolve({ label: existing })
  }
  const label: MailLabel = {
    id: demoLabelSeq++,
    name: String(params.name ?? ''),
    color: String(params.color ?? '#6b7280'),
    keyword: '',
    position: demoLabels.length,
    ownerAccountId: null,
    isAuto: false,
    listVisibility: (params.listVisibility as MailLabel['listVisibility']) ?? 'show',
  }
  demoLabels.push(label)
  return Promise.resolve({ label })
}

export function demoLabelDelete(params: Record<string, unknown>): Promise<unknown> {
  const index = demoLabels.findIndex((item) => item.id === Number(params.id))
  if (index >= 0) demoLabels.splice(index, 1)
  return Promise.resolve({ deleted: true })
}

export function demoAssignLabels(params: Record<string, unknown>): Promise<unknown> {
  const labelId = Number(params.labelId)
  const assigned = params.assigned !== false
  for (const raw of (params.threadIds as number[] | undefined) ?? []) {
    const key = String(raw)
    const current = demoThreadLabels.get(key) ?? []
    demoThreadLabels.set(
      key,
      assigned ? Array.from(new Set([...current, labelId])) : current.filter((id) => id !== labelId),
    )
  }
  return Promise.resolve({ ok: true })
}

export function demoUnsubscribeOffer(): Promise<unknown> {
  return Promise.resolve({ offer: { kind: 'oneClick', host: 'example.com' } })
}

export function demoUnsubscribeRun(): Promise<unknown> {
  return Promise.resolve({ outcome: { kind: 'oneClick' } })
}

export function demoBlockOffer(params: Record<string, unknown>): Promise<unknown> {
  return Promise.resolve({ offer: { address: String(params.address ?? ''), inboxCount: 2 } })
}

export function demoBlockSender(params: Record<string, unknown>): Promise<unknown> {
  return Promise.resolve({ result: { address: String(params.address ?? ''), actionIds: [], moved: 2 } })
}

export function demoUnblock(): Promise<unknown> {
  return Promise.resolve({ ok: true })
}

export function demoSyncNow(): Promise<unknown> {
  return delay({ reports: [{ accountId: 1, newMessages: 0 }], errors: [] }, 900)
}

export function demoSyncStatus(): Promise<unknown> {
  return Promise.resolve({ running: [], log: [] })
}

export function demoMailList(params: Record<string, unknown>): Promise<unknown> {
  const limit = Number(params.limit ?? settings.pageSize)
  const offset = Number(params.offset ?? 0)
  const items = demoThreads
    .map((messages) => {
      const latest = messages[messages.length - 1]
      const flaggedMsg = messages
        .slice()
        .reverse()
        .find(
          (message) =>
            message.flagStatus === 'flagged' ||
            message.flagStatus === 'complete' ||
            message.flagged,
        )
      const flagStatus =
        flaggedMsg?.flagStatus ??
        (messages.some((message) => message.flagged) ? 'flagged' : undefined)
      const flagDueAt = flaggedMsg?.flagDueAt ?? undefined
      const thread = {
        threadId: latest.threadId,
        subject: latest.subject,
        snippet: latest.snippet,
        date: latest.date,
        fromName: latest.fromName,
        fromAddr: latest.fromAddr,
        toAddrs: latest.toAddrs,
        accountId: latest.accountId,
        accountEmail: accounts.find((item) => item.id === latest.accountId)?.email ?? '',
        accountColor: accounts.find((item) => item.id === latest.accountId)?.color ?? '#e8660c',
        mailboxId: latest.mailboxId,
        mailboxRole: latest.mailboxRole,
        latestId: latest.id,
        count: messages.length,
        unread: messages.filter((message) => !message.seen).length,
        flagged: messages.some((message) => message.flagged),
        flagStatus,
        flagDueAt,
        hasAttachments: messages.some((message) => message.hasAttachments),
        answered: messages.some((message) => message.answered),
        highImportance: messages.some((message) => message.highImportance),
        participants: messages.map((message) => ({ name: message.fromName, email: message.fromAddr })),
        labelIds: demoThreadLabels.get(latest.threadId) ?? [],
      }
      return thread
    })
    .filter((thread) => matchesThread(thread, params))
    .sort((left, right) => right.date - left.date)
  return delay({ items: items.slice(offset, offset + limit), offset, limit }, 150)
}

export function demoMailThread(params: Record<string, unknown>): Promise<unknown> {
  const threadId = String(params.threadId)
  const items = allMessages
    .filter((message) => message.threadId === threadId)
    .sort((left, right) => left.date - right.date)
  return Promise.resolve({ items })
}

export function demoMailOpen(params: Record<string, unknown>): Promise<unknown> {
  const id = Number(params.id)
  const message = messageById.get(id)
  if (!message) return Promise.reject(new Error('邮件不存在'))
  message.seen = true
  return delay(message, 180)
}

export function demoMailFlags(params: Record<string, unknown>): Promise<unknown> {
  const ids = (params.ids as number[]) ?? []
  const threadId = typeof params.threadId === 'string' ? params.threadId : ''
  const threadIds = Array.isArray(params.threadIds)
    ? (params.threadIds as unknown[]).map((item) => String(item))
    : []
  const flagStatus =
    typeof params.flagStatus === 'string'
      ? (params.flagStatus as 'notFlagged' | 'flagged' | 'complete')
      : undefined
  const hasDueAt = 'flagDueAt' in params
  const flagDueAt = typeof params.flagDueAt === 'number' ? params.flagDueAt : null
  const targetIds = new Set<number>(ids)
  const matchedThreadKeys = new Set<string>()
  if (threadId) matchedThreadKeys.add(threadId)
  for (const tid of threadIds) {
    if (tid) matchedThreadKeys.add(tid)
  }
  if (matchedThreadKeys.size > 0) {
    for (const id of ids) {
      const msg = messageById.get(id)
      if (msg?.threadId) matchedThreadKeys.add(msg.threadId)
    }
    for (const msg of allMessages) {
      if (matchedThreadKeys.has(msg.threadId)) targetIds.add(msg.id)
    }
  }
  for (const id of targetIds) {
    const message = messageById.get(id)
    if (!message) continue
    if (
      typeof params.seen === 'boolean' &&
      (ids.includes(id) || matchedThreadKeys.has(message.threadId))
    ) {
      message.seen = params.seen
    }
    if (flagStatus) {
      message.flagStatus = flagStatus
      message.flagged = flagStatus === 'flagged'
      if (flagStatus === 'notFlagged' || flagStatus === 'complete') {
        message.flagDueAt = null
      } else if (hasDueAt) {
        message.flagDueAt = flagDueAt
      }
    } else if (typeof params.flagged === 'boolean') {
      message.flagged = params.flagged
      message.flagStatus = params.flagged ? 'flagged' : 'notFlagged'
      if (!params.flagged) {
        message.flagDueAt = null
      } else if (hasDueAt) {
        message.flagDueAt = flagDueAt
      }
    }
    if (typeof params.answered === 'boolean') message.answered = params.answered
  }
  return Promise.resolve({ ok: true })
}

/** W4-A：标记全部已读（演示）。scope 与后端一致：view 默认 inbox，
 * accountId/folderId 可选收窄；返回被清零 unread 的邮件数。 */
export function demoMailMarkAllRead(params: Record<string, unknown>): Promise<unknown> {
  const role = String(params.view ?? 'inbox').trim()
  const accountId = params.accountId as number | undefined
  const folderId = params.folderId as number | undefined
  // W5-A Profile：与列表同口径（同一条 matchesThread 的过滤链）
  const profileIds = demoProfileAccountIds(params)
  let candidates = allMessages.filter((message) => !message.seen)
  if (profileIds) candidates = candidates.filter((message) => profileIds.includes(message.accountId))
  if (accountId) candidates = candidates.filter((message) => message.accountId === accountId)
  if (folderId) candidates = candidates.filter((message) => message.mailboxId === folderId)
  if (role === 'starred') candidates = candidates.filter((message) => message.flagged)
  else if (role && role !== 'all') {
    candidates = candidates.filter((message) => message.mailboxRole === role)
  }
  for (const message of candidates) message.seen = true
  return delay({ updated: candidates.length }, 80)
}

/** W4-A：移到重点/其他分栏（演示）。写入 demoTabPins，demoMailList 按它过滤。 */
export function demoMailRouteTab(params: Record<string, unknown>): Promise<unknown> {
  const threadId = String(params.threadId ?? '')
  const target = String(params.target ?? '')
  if (!['important', 'other'].includes(target)) {
    return Promise.reject(new Error('target 仅支持 important / other'))
  }
  if (threadId) demoTabPins.set(threadId, target)
  return delay({}, 80)
}

/** W4-A：markAllRead/routeTab 的演示 handler。rpc/mail.ts 直连（与
 * laterHandlers 同款），不经 demo/index.ts 的 switch。 */
export const mailExtraHandlers: Record<
  string,
  (params: Record<string, unknown>) => Promise<unknown>
> = {
  'mail/markAllRead': demoMailMarkAllRead,
  'mail/routeTab': demoMailRouteTab,
}

export function demoMailMove(params: Record<string, unknown>): Promise<unknown> {
  const ids = (params.ids as number[]) ?? []
  const destination = params.destination as { kind: string; mailboxId?: number }
  for (const id of ids) {
    const message = messageById.get(id)
    if (!message) continue
    const accountBoxes = mailboxes.filter((item) => item.accountId === message.accountId)
    // notjunk 在演示数据里没有独立角色：放回收件箱，与后端 NotSpam 语义一致
    const role = destination.kind === 'notjunk' ? 'inbox' : destination.kind
    const target =
      destination.kind === 'mailbox'
        ? accountBoxes.find((item) => item.id === destination.mailboxId)
        : accountBoxes.find((item) => item.role === role)
    if (target) {
      message.mailboxId = target.id
      message.mailboxRole = target.role
    }
    if (destination.kind === 'trash' && message.mailboxRole === 'trash') {
      messageById.delete(id)
    }
  }
  return delay({ ok: true }, 240)
}

const icsPart = btoa(
  [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VEVENT',
    'SUMMARY:Lisbon - Porto',
    'DTSTART:20260102T170900Z',
    'DTEND:20260102T200900Z',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n'),
)

export function demoMailPart(params: Record<string, unknown>): Promise<unknown> {
  const index = Number(params.index)
  if (index === 2) {
    return delay({
      name: 'lisbon-porto.ics',
      mime: 'text/calendar',
      size: icsPart.length,
      dataBase64: icsPart,
    })
  }
  if (index === 3) {
    return delay({
      name: 'tickets.pdf',
      mime: 'application/pdf',
      size: pdfPart.length,
      dataBase64: pdfPart,
    })
  }
  return delay({
    name: 'attachment.bin',
    mime: 'application/octet-stream',
    size: pdfPart.length,
    dataBase64: pdfPart,
  })
}

export function demoMailExport(): Promise<unknown> {
  return delay({ paths: ['C:\\Users\\demo\\Downloads\\DBX 邮件\\message.eml'], dir: 'C:\\Users\\demo\\Downloads\\DBX 邮件' })
}

export function demoMailImport(): Promise<unknown> {
  return Promise.resolve({ id: nextMessageId() })
}

export function demoFetchImage(): Promise<unknown> {
  return Promise.resolve({ mime: 'image/svg+xml', dataUrl: avatar('图', '#3584e4') })
}

export function demoContactsList(): Promise<unknown> {
  return Promise.resolve({ items: contacts })
}

/**
 * 演示模式：搜索域 handler（B3）
 *
 * - `mail/search`：对演示 fixture 做**子集**过滤（text/from/to/subject/body/
 *   is/has/in/filename/date/age；size 无数据视为恒过；OR/括号/取反按结构走），
 *   返回与真实后端同形的 `{items, offset, limit, nextOffset?, applied:'local'}`。
 * - `mail/searchServer`：演示没有服务器层，直接返回过滤结果一页
 *   （`done: true`），行形状与真实协议一致。
 * - `search/savedCounts`：保存搜索的未读会话计数（同一匹配器）。
 * - `search/moveSaved`：演示的保存搜索列表住在 demo/mail.ts 模块内，这里
 *   维护一份位置覆盖并返回 `{ok: true}`；侧栏顺序的持久化在真实引擎上由
 *   core settings 承担，演示模式刷新后恢复原序（演示态预期行为）。
 */

import type { SavedSearch, ThreadItem } from '../rpc'
import { parseSearchQuery, type SearchPart } from '../searchQuery'
import { accounts, demoThreads, delay, day, settings } from './data'

/** 与 demo/mail.ts 的 demoMailList 同款 ThreadItem 组装 */
function demoThreadItems(): ThreadItem[] {
  return demoThreads.map((messages) => {
    const latest = messages[messages.length - 1]
    return {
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
      hasAttachments: messages.some((message) => message.hasAttachments),
      answered: messages.some((message) => message.answered),
      participants: messages.map((message) => ({ name: message.fromName, email: message.fromAddr })),
      labelIds: [],
    }
  })
}

/** 会话命中检查：任一条件不满足即排除（顶层隐式 AND） */
function matchesQuery(thread: ThreadItem, parts: SearchPart[]): boolean {
  return parts.every((part) => matchesPart(thread, part))
}

function matchesPart(thread: ThreadItem, part: SearchPart): boolean {
  switch (part.kind) {
    case 'text': {
      const needle = part.text.toLowerCase()
      if (!needle) return true
      if (part.column === 'subject') return thread.subject.toLowerCase().includes(needle)
      if (part.column === 'body') return threadBodies(thread).some((body) => body.includes(needle))
      return (
        thread.subject.toLowerCase().includes(needle) ||
        thread.snippet.toLowerCase().includes(needle) ||
        threadBodies(thread).some((body) => body.includes(needle))
      )
    }
    case 'from':
      return (
        thread.fromAddr.toLowerCase().includes(part.value.toLowerCase()) ||
        thread.fromName.toLowerCase().includes(part.value.toLowerCase())
      )
    case 'to':
      return thread.toAddrs.some((addr) => addr.toLowerCase().includes(part.value.toLowerCase()))
    case 'in':
      if (part.mailbox === 'anywhere') return true
      return thread.mailboxRole === part.mailbox
    case 'is':
      return part.value === 'unread' ? thread.unread > 0 : thread.flagged
    case 'has':
      return thread.hasAttachments
    case 'filename': {
      // ThreadItem 没有附件名，退化为「有附件」级的最弱判断
      return thread.hasAttachments && threadHasAttachmentName(thread, part.value.toLowerCase())
    }
    case 'date': {
      const timestamp = parseDemoDate(part.value)
      if (!timestamp) return true
      return part.op === 'after' ? thread.date >= timestamp : thread.date <= timestamp + day - 1
    }
    case 'age': {
      const days = parseDemoAgeDays(part.value)
      if (!days) return true
      const bound = Date.now() - days * day
      return part.op === 'newer_than' ? thread.date >= bound : thread.date <= Date.now() - days * day
    }
    case 'size':
      // 演示数据没有大小字段：条件恒过（与服务器语义「宽化」一致）
      return true
    case 'not':
      return !matchesPart(thread, part.part)
    case 'or':
      return part.parts.some((inner) => matchesPart(thread, inner))
    case 'group':
      return matchesQuery(thread, part.parts)
  }
}

/** 会话内所有消息正文（演示消息在 demoThreads 里按 threadId 聚合） */
const bodyCache = new Map<string, string[]>()
function threadBodies(thread: ThreadItem): string[] {
  let bodies = bodyCache.get(thread.threadId)
  if (!bodies) {
    bodies = demoThreads
      .find((messages) => messages[0]?.threadId === thread.threadId)
      ?.map((message) => String((message as unknown as { body?: string }).body ?? '').toLowerCase()) ?? []
    bodyCache.set(thread.threadId, bodies)
  }
  return bodies
}

function threadHasAttachmentName(thread: ThreadItem, needle: string): boolean {
  const messages = demoThreads.find((items) => items[0]?.threadId === thread.threadId)
  if (!messages) return false
  return messages.some((message) => {
    const attachments = (message as unknown as { attachments?: Array<{ name?: string }> }).attachments ?? []
    return attachments.some((attachment) => String(attachment.name ?? '').toLowerCase().includes(needle))
  })
}

function parseDemoDate(value: string): number | null {
  if (/^\d{9,}$/.test(value)) return Number(value) * 1000
  const match = /^(\d{4})[/.-](\d{1,2})[/.-](\d{1,2})$/.exec(value)
  if (!match) return null
  return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])).getTime()
}

function parseDemoAgeDays(value: string): number | null {
  const match = /^(\d+)([dmy])$/.exec(value)
  if (!match) return null
  const count = Number(match[1])
  if (match[2] === 'd') return count
  if (match[2] === 'm') return count * 30
  return count * 365
}

function orderOf(params: Record<string, unknown>): 'newest' | 'oldest' {
  return params.order === 'oldest' ? 'oldest' : 'newest'
}

function structQuery(params: Record<string, unknown>): SearchPart[] {
  const raw = params.query
  if (typeof raw === 'string') return parseSearchQuery(raw).query.parts
  if (raw && typeof raw === 'object' && Array.isArray((raw as { parts?: SearchPart[] }).parts)) {
    return (raw as { parts: SearchPart[] }).parts
  }
  return []
}

/** `mail/search`：结构化/字符串条件 → fixture 子集过滤 */
export function demoMailSearch(params: Record<string, unknown>): Promise<unknown> {
  const parts = structQuery(params)
  const limit = Number(params.limit ?? settings.pageSize)
  const offset = Number(params.offset ?? 0)
  const accountIds = params.accountIds as number[] | undefined
  let items = demoThreadItems().filter((thread) => matchesQuery(thread, parts))
  if (accountIds && accountIds.length > 0) {
    const wanted = new Set(accountIds)
    items = items.filter((thread) => wanted.has(thread.accountId))
  }
  items = items.sort((left, right) => right.date - left.date)
  const window = items.slice(offset, offset + limit)
  if (orderOf(params) === 'oldest') window.reverse()
  return delay(
    {
      items: window,
      offset,
      limit,
      nextOffset: offset + limit < items.length ? offset + limit : undefined,
      applied: 'local',
    },
    120,
  )
}

/** `mail/searchServer`：演示没有远端，一页即完 */
export function demoMailSearchServer(params: Record<string, unknown>): Promise<unknown> {
  const parts = structQuery(params)
  const accountIds = (params.accountIds as number[] | undefined) ?? []
  const wanted = new Set(accountIds)
  const items = demoThreadItems()
    .filter((thread) => matchesQuery(thread, parts))
    .filter((thread) => wanted.size === 0 || wanted.has(thread.accountId))
    .sort((left, right) => right.date - left.date)
    .slice(0, 25)
  return delay(
    {
      items,
      cursor: {},
      unsearchable: [],
      failed: [],
      done: true,
    },
    300,
  )
}

/** 保存搜索未读计数：与 demo/mail.ts 的保存搜索列表同一批 fixture 查询串 */
export async function demoSearchSavedCounts(): Promise<unknown> {
  const threads = demoThreadItems()
  const counts: Record<string, number> = {}
  for (const saved of await savedOrderSnapshot()) {
    const parts = parseSearchQuery(saved.query).query.parts
    counts[String(saved.id)] = threads.filter(
      (thread) => matchesQuery(thread, parts) && thread.unread > 0,
    ).length
  }
  return { counts }
}

/* ---- 保存搜索顺序覆盖（真实列表住在 demo/mail.ts） ---- */

let savedOverlay: { id: number; to: number }[] = []

async function savedOrderSnapshot(): Promise<SavedSearch[]> {
  // 动态取 demo/mail.ts 的保存搜索列表（该模块不归属本批次，改动走集成补丁）
  const { demoSearchSaved } = await import('./mail')
  const result = (await demoSearchSaved()) as { items: SavedSearch[] }
  const list = result.items.slice()
  for (const { id, to } of savedOverlay) {
    const from = list.findIndex((item) => item.id === id)
    if (from < 0) continue
    const [moved] = list.splice(from, 1)
    list.splice(Math.min(to, list.length), 0, moved)
  }
  return list
}

export function demoSearchMoveSaved(params: Record<string, unknown>): Promise<unknown> {
  const id = Number(params.id ?? 0)
  const position = Number(params.position ?? 0)
  savedOverlay = savedOverlay.filter((entry) => entry.id !== id)
  savedOverlay.push({ id, to: position })
  return Promise.resolve({ ok: true })
}

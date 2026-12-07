/**
 * 收件规则域 API：规则类型与规则 CRUD/匹配/执行
 * （从 lib/rpc.ts 拆出，类型与方法保持不变）。
 */

import { call, NETWORK_TIMEOUT } from './common'
import { createPluginKvStore } from '../../../shared/frontend/pluginStorage'

/* ---------------- 收件规则（core MailRule） ---------------- */

export type RuleField =
  | 'from'
  | 'to'
  | 'cc'
  | 'toOrCc'
  | 'subject'
  | 'mailingList'
  | 'size'
  | 'header'
  | 'body'
  | 'attachments'

export type RuleOp =
  | 'contains'
  | 'is'
  | 'startsWith'
  | 'endsWith'
  | 'matches'
  | 'exists'
  | 'over'
  | 'under'

export interface RuleCondition {
  field: RuleField
  /** 仅 field=header 时使用，如 X-Spam-Flag */
  header?: string
  op: RuleOp
  /** 查找文本 / 正则 / 大小（KB） */
  value: string
  /** 取反，如「不包含」 */
  negate?: boolean
}

export type RuleAction =
  | { kind: 'move'; folder: number }
  | { kind: 'copy'; folder: number }
  | { kind: 'label'; label: number }
  | { kind: 'markRead' }
  | { kind: 'star' }
  | { kind: 'archive' }
  | { kind: 'trash' }
  | { kind: 'junk' }
  /** tab: important / other / label:<id> */
  | { kind: 'showIn'; tab: string }

export type RuleActionKind = RuleAction['kind']

export interface MailRule {
  /** 0 表示尚未保存 */
  id: number
  /** null 表示对所有账户生效 */
  accountId: number | null
  name: string
  enabled: boolean
  /** true：满足全部条件；false：满足任一条件 */
  matchAll: boolean
  conditions: RuleCondition[]
  actions: RuleAction[]
  /** 命中后不再执行后续规则 */
  stop: boolean
}

/* ---------------- 收件规则 ---------------- */

export function rulesList(): Promise<{ items: MailRule[] }> {
  return call('rules/list')
}

export function ruleSave(rule: MailRule): Promise<{ rule: MailRule }> {
  return call('rules/save', { rule })
}

export function deleteRule(id: number): Promise<{ deleted: boolean }> {
  return call('rules/delete', { id })
}

export function setRuleEnabled(id: number, enabled: boolean): Promise<{ ok: boolean; enabled: boolean }> {
  return call('rules/enabled', { id, enabled })
}

export function reorderRules(ids: number[]): Promise<{ ok: boolean }> {
  return call('rules/reorder', { ids })
}

export function ruleMatches(rule: MailRule): Promise<{ count: number; messageIds: number[]; unknown: number }> {
  return call('rules/matches', { rule }, NETWORK_TIMEOUT)
}

export function runRule(rule: MailRule): Promise<{ matched: number; actionIds: number[] }> {
  return call('rules/run', { rule }, NETWORK_TIMEOUT)
}

/* ---------------- 服务器规则（Sieve，core ServerRules） ---------------- */

/** 规则为什么只能在应用内跑（core RuleHereWhy，camelCase） */
export type RuleHereWhy =
  | 'pattern'
  | 'attachments'
  | 'case'
  | 'name'
  | 'folder'
  | 'label'
  | 'unsupported'
  | 'after'
  | 'text'
  | 'address'
  | 'combined'
  | 'size'
  | 'order'

/** 一条只能在应用内跑的规则及原因（core RuleHere） */
export interface RuleHere {
  ruleId: number
  why: RuleHereWhy
}

/** 账户的服务器对规则做什么（core ServerRulesState，tag = kind / content = detail） */
export type ServerRulesState =
  | { kind: 'unavailable' }
  | { kind: 'runs' }
  | { kind: 'others' }
  | { kind: 'runBefore'; detail: string }
  | { kind: 'edited' }
  /** Gmail/Outlook：允许应用改邮件设置后才在服务器上跑 */
  | { kind: 'allow' }
  /** Gmail/Outlook：应用放上去的过滤器在别处被改过 */
  | { kind: 'changed' }
  /** Gmail/Outlook：用户自有过滤器会归档邮件，规则可与它们并行 */
  | { kind: 'alongside' }
  | { kind: 'failed'; detail: string }

/** 一个账户服务器规则的上次检查状态（core ServerRules） */
export interface ServerRulesStatus {
  accountId: number
  state: ServerRulesState
  /** 服务器在跑的规则，按顺序 */
  onServer: number[]
  /** 只在应用内跑的规则及原因 */
  here: RuleHere[]
  /** 毫秒时间戳；null 表示刚被拒（服务器不支持） */
  checkedAt: number | null
}

/** 对服务器脚本问题的回答（core ServerRulesAnswer：RunBefore(String)/ReplaceChanges/ReplaceOthers/RunAlongside） */
export type ServerRulesAnswer =
  | { kind: 'runBefore'; name: string }
  | { kind: 'replaceChanges' }
  | { kind: 'replaceOthers' }
  | { kind: 'runAlongside' }

/** `rules/serverStatus` `{accountId?}`：不传 accountId 时返回全部已检查账户 */
export function serverRulesStatus(params: { accountId?: number } = {}): Promise<{ items: ServerRulesStatus[] }> {
  return call('rules/serverStatus', params)
}

/** `rules/putOnServer` `{accountId, answer?}`：立即把账户规则放到服务器上 */
export function putRulesOnServer(params: {
  accountId: number
  answer?: ServerRulesAnswer
}): Promise<ServerRulesStatus> {
  return call('rules/putOnServer', params, NETWORK_TIMEOUT)
}

/** `rules/fromMessage` `{messageId}`：据一封邮件拟一条新规则（未保存） */
export function ruleFromMessage(messageId: number): Promise<{ rule: MailRule }> {
  return call('rules/fromMessage', { messageId })
}

/** `rules/fromThread` `{threadId}`：据会话最新的外人来信拟一条新规则 */
export function ruleFromThread(threadId: number | string): Promise<{ rule: MailRule }> {
  return call('rules/fromThread', { threadId })
}

/* ---------------- 规则草稿交接（「据此建规则」→ 设置页编辑器） ---------------- */

/**
 * 阅读器/列表动作不能直接改 stores，预填规则经这里转交：
 * - KV 持久草稿位（设置页稍后才挂载时也能取到，60 秒过期）；
 * - 自定义事件是即时通知（设置页已开着时免轮询、立即消费）。
 *
 * HARM-2：草稿位从直写 localStorage 迁到 createPluginKvStore
 * （host.storage → localStorage → 内存；工作台 opaque origin 里
 * localStorage 访问直接抛 SecurityError，与 interactionPrefs 同因同解）。
 * 键名归一为 `dbx-mail:ruleDraft`（旧键 `dbx-mail.ruleDraft` 在模块加载时
 * 惰性迁移一次——KV 层的自动搬家按同名 key 生效，改名键需手工搬）。
 */

const RULE_DRAFT_KEY = 'dbx-mail:ruleDraft'
/** 旧 localStorage 键（改名前）；读到即搬进 KV 并移除 */
const LEGACY_RULE_DRAFT_KEY = 'dbx-mail.ruleDraft'
const RULE_DRAFT_TTL_MS = 60_000
export const RULE_DRAFT_EVENT = 'dbx-mail:rule-draft'

export const ruleDraftStore = createPluginKvStore([RULE_DRAFT_KEY])

/** 旧键一次性惰性迁移：KV 新键已有时不覆盖；localStorage 不可用（宿主沙箱）时无旧值可迁 */
function migrateLegacyRuleDraft(): void {
  try {
    const legacy = window.localStorage.getItem(LEGACY_RULE_DRAFT_KEY)
    if (legacy === null) return
    if (ruleDraftStore.getItem(RULE_DRAFT_KEY) === null) {
      ruleDraftStore.setItem(RULE_DRAFT_KEY, legacy)
    }
    window.localStorage.removeItem(LEGACY_RULE_DRAFT_KEY)
  } catch {
    /* localStorage 不可用（opaque origin / 隐私模式）：跳过 */
  }
}
migrateLegacyRuleDraft()

/** 存入草稿规则并广播事件（阅读器/列表动作调用） */
export function offerRuleDraft(rule: MailRule): void {
  try {
    ruleDraftStore.setItem(RULE_DRAFT_KEY, JSON.stringify({ rule, at: Date.now() }))
  } catch {
    /* KV 也不可用（全内存降级之上再失败）时事件仍可能送达已打开的设置页 */
  }
  window.dispatchEvent(new CustomEvent(RULE_DRAFT_EVENT))
}

/** 取走草稿规则（RulesPanel 挂载与收到事件时调用）；过期或损坏返回 null */
export function takeRuleDraft(): MailRule | null {
  try {
    const raw = ruleDraftStore.getItem(RULE_DRAFT_KEY)
    if (!raw) return null
    ruleDraftStore.removeItem(RULE_DRAFT_KEY)
    const parsed = JSON.parse(raw) as { rule?: MailRule; at?: number }
    if (!parsed?.rule || typeof parsed.at !== 'number') return null
    if (Date.now() - parsed.at > RULE_DRAFT_TTL_MS) return null
    return parsed.rule
  } catch {
    return null
  }
}

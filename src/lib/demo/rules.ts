/**
 * 演示模式：收件规则 fixture 与 handler（含 demoRuleMatched）
 */

import type { MailRule, MessageSummary, RuleCondition } from '../rpc'
import { allMessages } from './data'

const demoRules: MailRule[] = [
  {
    id: 1,
    accountId: null,
    name: '账单归档',
    enabled: true,
    matchAll: true,
    conditions: [{ field: 'subject', op: 'contains', value: '账单', negate: false }],
    actions: [{ kind: 'label', label: 2 }, { kind: 'archive' }],
    stop: true,
  },
  {
    id: 2,
    accountId: 1,
    name: 'GitHub 通知标已读',
    enabled: false,
    matchAll: false,
    conditions: [
      { field: 'from', op: 'contains', value: 'github', negate: false },
      { field: 'subject', op: 'contains', value: 'notification', negate: false },
    ],
    actions: [{ kind: 'markRead' }],
    stop: false,
  },
]
let demoRuleSeq = 3

export function demoRuleMatched(rule: MailRule): number {
  const test = (message: MessageSummary) => {
    if (rule.conditions.length === 0) return false
    const hit = (condition: RuleCondition) => {
      const text =
        condition.field === 'from'
          ? `${message.fromName} ${message.fromAddr}`
          : condition.field === 'subject'
            ? message.subject
            : ''
      if (condition.field === 'attachments' || condition.field === 'mailingList') {
        return Boolean(condition.negate)
      }
      if (condition.op === 'exists') return condition.negate ? !text : Boolean(text)
      const haystack = text.toLowerCase()
      const needle = condition.value.toLowerCase()
      const found =
        condition.op === 'is'
          ? haystack === needle
          : condition.op === 'startsWith'
            ? haystack.startsWith(needle)
            : condition.op === 'endsWith'
              ? haystack.endsWith(needle)
              : haystack.includes(needle)
      return condition.negate ? !found : found
    }
    return rule.matchAll ? rule.conditions.every(hit) : rule.conditions.some(hit)
  }
  return allMessages.filter(test).length
}

export function demoRulesList(): Promise<unknown> {
  return Promise.resolve({ items: demoRules })
}

export function demoRuleSave(params: Record<string, unknown>): Promise<unknown> {
  const incoming = (params.rule ?? params) as MailRule
  const existing = demoRules.find((item) => item.id === incoming.id)
  if (existing) {
    Object.assign(existing, incoming)
    return Promise.resolve({ rule: existing })
  }
  const rule: MailRule = { ...incoming, id: demoRuleSeq++ }
  demoRules.push(rule)
  return Promise.resolve({ rule })
}

export function demoRuleDelete(params: Record<string, unknown>): Promise<unknown> {
  const index = demoRules.findIndex((item) => item.id === Number(params.id))
  if (index >= 0) demoRules.splice(index, 1)
  return Promise.resolve({ deleted: true })
}

export function demoRuleEnabled(params: Record<string, unknown>): Promise<unknown> {
  const rule = demoRules.find((item) => item.id === Number(params.id))
  if (rule) rule.enabled = params.enabled !== false
  return Promise.resolve({ ok: true, enabled: rule?.enabled ?? false })
}

export function demoRuleReorder(params: Record<string, unknown>): Promise<unknown> {
  const ids = (params.ids as number[]) ?? []
  demoRules.sort((left, right) => ids.indexOf(left.id) - ids.indexOf(right.id))
  return Promise.resolve({ ok: true })
}

export function demoRuleMatches(params: Record<string, unknown>): Promise<unknown> {
  const rule = (params.rule ?? params) as MailRule
  const count = demoRuleMatched(rule)
  return Promise.resolve({ count, messageIds: [], unknown: 0 })
}

export function demoRuleRun(params: Record<string, unknown>): Promise<unknown> {
  const rule = (params.rule ?? params) as MailRule
  return Promise.resolve({ matched: demoRuleMatched(rule), actionIds: [] })
}

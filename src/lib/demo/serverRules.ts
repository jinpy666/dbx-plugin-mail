/**
 * 演示模式：服务器规则（Sieve）fixture 与 handler（B4）
 *
 * 演示两个账户样例：账户 1 服务器在跑规则（Runs，规则 1 在服务器上，
 * 规则 2 因原因留在应用内），账户 2 服务器不支持（Unavailable）。
 * 「据邮件/会话建规则」与 core `draft_for` 同形：列表邮件按列表、
 * 其余按发件人，动作为「移到文件夹」待选择（folder: 0）。
 */

import type { MailRule, MessageSummary, RuleCondition, ServerRulesStatus } from '../rpc'
import { accounts, allMessages, messageById } from './data'

/** 各账户的上次检查状态（demo 固定样例：1 = Runs，2 = Unavailable） */
const demoServerRules: Record<number, ServerRulesStatus> = {
  1: {
    accountId: 1,
    state: { kind: 'runs' },
    onServer: [1],
    here: [{ ruleId: 2, why: 'case' }],
    checkedAt: Date.now() - 4 * 60_000,
  },
  2: {
    accountId: 2,
    state: { kind: 'unavailable' },
    onServer: [],
    here: [],
    checkedAt: Date.now() - 40 * 60_000,
  },
}

export function demoServerRulesStatus(params: Record<string, unknown> = {}): Promise<unknown> {
  const accountId = Number(params.accountId) || 0
  const items = accounts
    .filter((account) => accountId <= 0 || account.id === accountId)
    .map((account) => demoServerRules[account.id])
    .filter(Boolean)
  return Promise.resolve({ items })
}

export function demoPutRulesOnServer(params: Record<string, unknown>): Promise<unknown> {
  const accountId = Number(params.accountId) || 0
  // 服务器不支持的账户返回 unavailable 占位（与后端 None 回退一致）；
  // 其余账户镜像现状（Runs），answer 视为已确认。
  const status = demoServerRules[accountId]
  return Promise.resolve(
    status?.state.kind === 'runs'
      ? { ...status, checkedAt: Date.now() }
      : {
          accountId,
          state: { kind: 'unavailable' },
          onServer: [],
          here: [],
          checkedAt: null,
        },
  )
}

function draftRuleFor(message: MessageSummary): MailRule {
  const value = message.fromAddr
  const condition: RuleCondition = { field: 'from', op: 'is', value, negate: false }
  return {
    id: 0,
    accountId: message.accountId,
    name: message.fromName || value,
    enabled: true,
    matchAll: true,
    conditions: [condition],
    actions: [{ kind: 'move', folder: 0 }],
    stop: false,
  }
}

export function demoRuleFromMessage(params: Record<string, unknown>): Promise<unknown> {
  const message = messageById.get(Number(params.messageId))
  return Promise.resolve({ rule: draftRuleFor(message ?? allMessages[0]) })
}

export function demoRuleFromThread(params: Record<string, unknown>): Promise<unknown> {
  const threadId = String(params.threadId ?? '')
  // 与 core 一致：取会话里最新的外人来信；演示数据按时间升序，取最后一封。
  const messages = allMessages.filter((message) => message.threadId === threadId)
  const accountEmail = messages[0]?.accountEmail
  const latest = [...messages].reverse().find((message) => message.fromAddr !== accountEmail) ?? messages[0]
  return Promise.resolve({ rule: draftRuleFor(latest ?? allMessages[0]) })
}

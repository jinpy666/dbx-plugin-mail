/**
 * 演示模式：Agent 访问域 handler（访问开关 / 工具目录 / 逐工具权限 / 活动日志/撤销/清空）
 *
 * fixture：三开关默认值 + 20 个工具的权限目录（W4-E 逐工具 enabled /
 * requiresApproval，内存态、刷新即还原）+ 5 条活动（2 条可撤销）。
 *
 * demo/index.ts（禁改）没有 agent/config 的 case，W4-E 的逐工具权限折进
 * 已注册的 agent/access 与 agent/accessSet 入口：access 载荷带 `config`
 * 包裹，accessSet 额外接受 {reset} / {tools:[...]} / {tool,...} 补丁。
 * 接线映射见本文件尾注释。
 */

import { delay } from './data'

/** 工具权限目录条目：静态注记 + W4-E 逐工具可变配置 */
interface DemoTool {
  name: string
  kind: 'read' | 'write'
  gated: boolean
  dryRun: boolean
  enabled: boolean
  requiresApproval: boolean
}

/** 审批默认开启的工具（与后端 DEFAULT_APPROVAL_TOOLS 一致） */
const DEFAULT_APPROVAL: string[] = ['draft_send', 'calendar_delete']

function tool(
  name: string,
  kind: 'read' | 'write',
  gated: boolean,
  dryRun: boolean,
): DemoTool {
  return {
    name,
    kind,
    gated,
    dryRun,
    enabled: true,
    requiresApproval: DEFAULT_APPROVAL.includes(name),
  }
}

/** 工具权限目录（与后端 engine::agent::tool_catalog 一致的静态形状） */
const demoTools: DemoTool[] = [
  // 既有六工具（B12 前上线，免门卫）
  tool('folder_list', 'read', false, false),
  tool('mail_list', 'read', false, false),
  tool('mail_read', 'read', false, false),
  tool('mail_flag', 'write', false, false),
  tool('mail_move', 'write', false, false),
  tool('mail_send', 'write', false, true),
  // B12 只读组
  tool('mail_search', 'read', true, false),
  tool('mail_thread', 'read', true, false),
  tool('calendar_list', 'read', true, false),
  tool('calendar_events', 'read', true, false),
  tool('contacts_search', 'read', true, false),
  // B12 写组（默认 dryRun）
  tool('mail_draft', 'write', true, true),
  tool('mail_snooze', 'write', true, true),
  tool('rules_create', 'write', true, true),
  tool('calendar_event_create', 'write', true, true),
  tool('contact_save', 'write', true, true),
  // W4-E 只读组
  tool('mailbox_folders', 'read', true, false),
  tool('contact_lookup', 'read', true, false),
  // W4-E 写组（一次性生效，默认需审批）
  tool('draft_send', 'write', true, false),
  tool('calendar_delete', 'write', true, false),
]

const demoAccess = { readable: true, writable: false, draftsOnly: true }

/** 从未配置时 updatedAt 为 null；任意权限补丁刷新为当前时间 */
let demoConfigUpdatedAt: number | null = null

function configPayload() {
  return {
    updatedAt: demoConfigUpdatedAt,
    tools: demoTools.map((item) => ({
      tool: item.name,
      enabled: item.enabled,
      requiresApproval: item.requiresApproval,
    })),
  }
}

function accessPayload() {
  return {
    ...demoAccess,
    access: { ...demoAccess },
    tools: demoTools.map(({ name, kind, gated, dryRun }) => ({ name, kind, gated, dryRun })),
    config: configPayload(),
  }
}

/** 应用逐工具权限补丁（单项 / 批量 / reset），与后端 config_apply 同语义 */
function applyConfigPatch(params: Record<string, unknown>) {
  const patches: Array<Record<string, unknown>> = []
  if (Array.isArray(params.tools)) {
    for (const item of params.tools) {
      if (item && typeof item === 'object') patches.push(item as Record<string, unknown>)
    }
  }
  if (typeof params.tool === 'string') patches.push(params)

  if (params.reset === true) {
    for (const item of demoTools) {
      item.enabled = true
      item.requiresApproval = DEFAULT_APPROVAL.includes(item.name)
    }
    demoConfigUpdatedAt = Date.now()
    return
  }
  for (const patch of patches) {
    const name = typeof patch.tool === 'string' ? patch.tool : ''
    const entry = demoTools.find((item) => item.name === name)
    if (!entry) continue
    if (typeof patch.enabled === 'boolean') entry.enabled = patch.enabled
    if (typeof patch.requiresApproval === 'boolean') entry.requiresApproval = patch.requiresApproval
    demoConfigUpdatedAt = Date.now()
  }
}

export function demoAgentAccess(): Promise<unknown> {
  return delay(accessPayload(), 120)
}

export function demoAgentAccessSet(params: Record<string, unknown>): Promise<unknown> {
  if ('readable' in params) demoAccess.readable = Boolean(params.readable)
  if ('writable' in params) demoAccess.writable = Boolean(params.writable)
  if ('draftsOnly' in params) demoAccess.draftsOnly = Boolean(params.draftsOnly)
  // W4-E：逐工具权限补丁折进同一入口
  applyConfigPatch(params)
  return delay(accessPayload(), 120)
}

/** 5 条活动：3 条 done（2 条 undoable）+ 1 条 refused + 1 条已撤销 */
const demoActivity: Array<{
  id: number
  time: number
  tool: string
  agent: string
  items: number
  outcome: 'done' | 'refused' | 'failed'
  summary: string
  undoable: boolean
  undone: boolean
}> = [
  {
    id: 5,
    time: Date.now() - 12 * 60_000,
    tool: 'mail_snooze',
    agent: 'dbx-mcp',
    items: 2,
    outcome: 'done',
    summary: '稍后处理 2 会话',
    undoable: true,
    undone: false,
  },
  {
    id: 4,
    time: Date.now() - 48 * 60_000,
    tool: 'mail_draft',
    agent: 'dbx-mcp',
    items: 1,
    outcome: 'done',
    summary: 'mail_draft：1 草稿',
    undoable: true,
    undone: false,
  },
  {
    id: 3,
    time: Date.now() - 3 * 3_600_000,
    tool: 'rules_create',
    agent: 'dbx-mcp',
    items: 0,
    outcome: 'refused',
    summary: 'permission denied：写权限已关闭',
    undoable: false,
    undone: false,
  },
  {
    id: 2,
    time: Date.now() - 26 * 3_600_000,
    tool: 'mail_send',
    agent: 'dbx-mcp',
    items: 1,
    outcome: 'done',
    summary: 'mail_send：1 草稿',
    undoable: false,
    undone: true,
  },
  {
    id: 1,
    time: Date.now() - 2 * 86_400_000,
    tool: 'contacts_search',
    agent: 'dbx-mcp',
    items: 0,
    outcome: 'done',
    summary: 'contacts_search：0 联系人',
    undoable: false,
    undone: false,
  },
]

export function demoAgentActivity(params: Record<string, unknown>): Promise<unknown> {
  const limit = Number(params.limit ?? 50)
  const items = [...demoActivity].sort((a, b) => b.id - a.id).slice(0, Math.max(1, Math.min(limit, 500)))
  return delay({ items, count: items.length }, 150)
}

export function demoAgentUndo(params: Record<string, unknown>): Promise<unknown> {
  const id = Number(params.activityId ?? 0)
  const entry = demoActivity.find((item) => item.id === id)
  const ok = Boolean(entry && entry.undoable && !entry.undone)
  if (entry && ok) entry.undone = true
  return delay({ ok, undone: ok }, 300)
}

export function demoAgentActivityClear(): Promise<unknown> {
  demoActivity.length = 0
  return delay({ ok: true }, 150)
}

/*
 * demo/index.ts 接线映射（集成者把本文件加入 import 与 switch）：
 *
 *   import {
 *     demoAgentAccess, demoAgentAccessSet, demoAgentActivity,
 *     demoAgentUndo, demoAgentActivityClear,
 *   } from './agent'
 *
 *   case 'agent/access':
 *     return demoAgentAccess()
 *   case 'agent/accessSet':
 *     return demoAgentAccessSet(params)
 *   case 'agent/activity':
 *     return demoAgentActivity(params)
 *   case 'agent/undo':
 *     return demoAgentUndo(params)
 *   case 'agent/activityClear':
 *     return demoAgentActivityClear()
 *
 * （以上 case 已在 demo/index.ts 注册；agent/config 的逐工具权限折叠进
 * agent/access / agent/accessSet 的 `config` 字段，无需新增 case。）
 */
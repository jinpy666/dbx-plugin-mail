/**
 * Agent 访问域 API（B12 新建）：访问开关 / 工具权限目录 / 活动日志。
 *
 * 与 lib/rpc/index.ts 的既有域模块并列；组件按本批次约定直接从这里导入
 * （index.ts 不归本批次所有，不做重导出）。协议方法见
 * backend/src/dispatch/agent.rs 的模块注释。
 */

import { call, DEFAULT_TIMEOUT } from './common'
import { demoEnabled } from '../demo'

/** 三开关快照（默认 readable=true / writable=false / draftsOnly=true） */
export interface AgentAccess {
  readable: boolean
  writable: boolean
  draftsOnly: boolean
}

/** 工具权限条目（只读展示） */
export interface AgentToolInfo {
  name: string
  /** read = 只读工具；write = 写工具 */
  kind: 'read' | 'write'
  /** 是否受 Agent 访问权限门卫（既有六工具为 false） */
  gated: boolean
  /** 是否两阶段（默认只预览） */
  dryRun: boolean
}

export interface AgentAccessInfo extends AgentAccess {
  /** 兼容规格的 {access} 包裹形状 */
  access?: AgentAccess
  tools: AgentToolInfo[]
}

export function agentAccess(): Promise<AgentAccessInfo> {
  return call('agent/access', {}, DEFAULT_TIMEOUT)
}

export function agentAccessSet(patch: Partial<AgentAccess>): Promise<AgentAccessInfo> {
  return call('agent/accessSet', patch, DEFAULT_TIMEOUT)
}

/** 活动条目（summary 是后端中文兜底文案；前端按工具名走 agent.activity.* i18n） */
export interface AgentActivityItem {
  id: number
  /** UTC 毫秒 */
  time: number
  tool: string
  /** 调方标识（dbx-mcp） */
  agent: string
  /** 触及的邮件/会话/对象条数 */
  items: number
  outcome: 'done' | 'refused' | 'failed'
  summary: string
  undoable: boolean
  undone: boolean
}

export function agentActivity(limit?: number): Promise<{ items: AgentActivityItem[]; count: number }> {
  return call('agent/activity', { ...(limit ? { limit } : {}) }, DEFAULT_TIMEOUT)
}

/** 撤销一条活动（无可撤返回 ok:false，不报错） */
export function agentUndo(activityId: number): Promise<{ ok: boolean }> {
  return call('agent/undo', { activityId }, DEFAULT_TIMEOUT)
}

export function agentActivityClear(): Promise<{ ok: boolean }> {
  return call('agent/activityClear', {}, DEFAULT_TIMEOUT)
}

/* ---------------- W4-E：逐工具权限模型（agent/config） ---------------- */

/** 单个工具的逐项配置（协议 camelCase） */
export interface AgentToolConfig {
  tool: string
  /** false 时 mcp/call 直接报 -32602「工具已被禁用」 */
  enabled: boolean
  /** true 时生效调用需带 approve:true，否则报 -32000「approval required」 */
  requiresApproval: boolean
}

/** 逐工具权限快照（updatedAt 为 null 表示从未配置过） */
export interface AgentConfigInfo {
  updatedAt: number | null
  tools: AgentToolConfig[]
}

/** 兼容 demo 折叠入口的 payload：access 载荷带 config 包裹 */
interface AccessLikePayload {
  config?: AgentConfigInfo
  updatedAt?: number | null
  tools?: AgentToolConfig[]
}

function normalizeConfig(raw: unknown): AgentConfigInfo {
  const node = (raw ?? {}) as AccessLikePayload
  if (node.config) return node.config
  return { updatedAt: node.updatedAt ?? null, tools: Array.isArray(node.tools) ? node.tools : [] }
}

/** configSet 的三种补丁形态：恢复默认 / 批量逐项 / 单项 */
export type AgentConfigPatch =
  | { reset: boolean }
  | { tools: Array<Partial<AgentToolConfig> & { tool: string }> }
  | ({ tool: string } & Partial<Omit<AgentToolConfig, 'tool'>>)

const CONFIG_GET: string = demoEnabled ? 'agent/access' : 'agent/config'
const CONFIG_SET: string = demoEnabled ? 'agent/accessSet' : 'agent/configSet'

/**
 * W4-E 逐工具权限快照。
 *
 * demo/index.ts（禁改）没有 agent/config 的 case，演示模式折进已注册的
 * agent/access 入口：demo 载荷带 `config` 包裹，normalizeConfig 取一处。
 */
export function agentConfig(): Promise<AgentConfigInfo> {
  return call(CONFIG_GET, {}, DEFAULT_TIMEOUT).then(normalizeConfig)
}

/** 保存逐工具权限（单项 / 批量 / reset），返回保存后的快照 */
export function agentConfigSet(patch: AgentConfigPatch): Promise<AgentConfigInfo> {
  return call(CONFIG_SET, patch, DEFAULT_TIMEOUT).then(normalizeConfig)
}

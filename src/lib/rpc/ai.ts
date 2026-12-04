/**
 * AI 域 API（B10）：生成走 DBX 内置 AI，sidecar 只负责 prompt 与解析。
 *
 * 调用链（非 demo）：
 *   1. `ai/prepare {kind, ...}` —— sidecar 做隐私闸门、读会话上下文，用 core 的
 *      prompt builders 拼出完整 prompt，返回 `{prompt, state}`；
 *   2. `host.ai.generateText` —— 宿主按次询问用户确认后调用 DBX 里配置的模型；
 *   3. `ai/complete {kind, raw, state}` —— sidecar 按 core 同一套规则解析并落库。
 *
 * 错误约定（message 前缀匹配，[`isAiUnavailable`] 识别）：
 * - `AI_NOT_CONFIGURED`：DBX 里没有可用模型（或当前宿主不支持插件 AI）；
 * - `AI_PRIVACY_DISABLED`：隐私开关「允许把邮件内容发送给 AI 服务」关闭。
 *
 * 旧版本的 `ai/settings` / `ai/key` / `ai/models` / `ai/usage` 已移除：
 * 模型由 DBX 统一管理，插件不再保存地址/密钥，也不统计 token。
 */

import { call, DEFAULT_TIMEOUT, NETWORK_TIMEOUT } from './common'
import { demoEnabled } from '../demo'
import { generateHostAiText, hostAiState } from '../hostAi'
import { useUI } from '../../stores/ui'

/* ---------------- 错误识别 ---------------- */

/** 未配置（AI_NOT_CONFIGURED）或隐私关闭（AI_PRIVACY_DISABLED）时为 true。 */
export function isAiUnavailable(error: unknown): 'notConfigured' | 'privacyOff' | null {
  const message = error instanceof Error ? error.message : String(error)
  if (message.startsWith('AI_NOT_CONFIGURED')) return 'notConfigured'
  if (message.startsWith('AI_PRIVACY_DISABLED')) return 'privacyOff'
  return null
}

/* ---------------- 状态 / 隐私 ---------------- */

export interface AiStatus {
  /** 引擎在跑（flectar 模式恒为 true，仅作防御） */
  available: boolean
  /** DBX 里已配置模型（或 demo fixture） */
  configured: boolean
  /** 固定 `dbx`；未配置时为空 */
  provider: string
  /** 隐私开关：允许把邮件内容发送给 AI 服务（默认 false） */
  privacy: boolean
  /** 兼容旧 UI 形状；不再有自定义地址 */
  url: string
  /** 当前选中的 DBX 模型 id */
  model: string
  keySaved: boolean
}

export async function aiStatus(): Promise<AiStatus> {
  if (demoEnabled) return call<AiStatus>('ai/status', {}, DEFAULT_TIMEOUT)
  const base = await call<{ available: boolean; privacy: boolean }>('ai/status', {}, DEFAULT_TIMEOUT)
  const state = await hostAiState()
  return {
    available: base.available,
    configured: state.configured,
    provider: state.configured ? 'dbx' : '',
    privacy: base.privacy,
    url: '',
    model: state.model?.model ?? '',
    keySaved: false,
  }
}

/** 隐私开关：允许把邮件内容发送给 AI 服务。 */
export function aiSetPrivacy(allow: boolean): Promise<{ privacy: boolean }> {
  return call('ai/privacySet', { allow }, DEFAULT_TIMEOUT)
}

/* ---------------- 生成编排 ---------------- */

/**
 * prepare → DBX AI → complete。
 *
 * demo 模式直接走 `demo/ai.ts` 的固定 fixture（没有宿主桥可用）；宿主模式下
 * prompt 为空表示 sidecar 已判定无需调用模型（如空计划），直接把空 raw 交给
 * complete。
 */
async function runAi<T>(
  kind: string,
  params: Record<string, unknown>,
  demoMethod: string,
): Promise<T> {
  if (demoEnabled) return call<T>(demoMethod, params, NETWORK_TIMEOUT)
  const prepared = await call<{ prompt: string; state: unknown }>(
    'ai/prepare',
    // 解析后的 UI 语言随 prepare 下发：sidecar 据此决定 AI 输出语言。
    // 只在 prepare 上带（complete 只解析 raw，不需要语言）。
    { kind, ...params, locale: useUI.getState().locale },
    NETWORK_TIMEOUT,
  )
  const raw = prepared.prompt ? await generateHostAiText(prepared.prompt) : ''
  return call<T>('ai/complete', { kind, raw, state: prepared.state }, NETWORK_TIMEOUT)
}

/* ---------------- 摘要 ---------------- */

export interface TimelineEntry {
  actor: string
  event: string
}

export interface AiCalendarSuggestion {
  title: string
  start: string
  end?: string | null
  allDay: boolean
  location?: string | null
  description?: string | null
}

/** core AiThreadSummary：会话的结构化摘要。 */
export interface AiSummary {
  timeline: TimelineEntry[]
  keyPoints: string[]
  nextAction: string | null
  proposedReply: string | null
  calendarSuggestion: AiCalendarSuggestion | null
  /** 模型提示：某封邮件试图指示它（prompt injection） */
  warning: string | null
  /** 更早的邮件因上下文预算未纳入 */
  omitted: number
  /** 摘要里新出现的链接/号码，原邮件没有，不应轻信 */
  unverified: string[]
}

/** 会话/消息 id：v1 前端 threadId 是数字字符串，引擎侧两者都收。 */
export type DomainId = number | string

export async function aiSummarize(threadId: DomainId): Promise<{ summary: AiSummary; model: string }> {
  const result = await runAi<{ summary: AiSummary }>('summarize', { threadId }, 'ai/summarize')
  const model = demoEnabled ? '' : ((await hostAiState()).model?.model ?? '')
  return { summary: result.summary, model }
}

/* ---------------- 撰写辅助 ---------------- */

export interface QuickReply {
  label: string
  text: string
}

export function aiQuickReplies(threadId: DomainId): Promise<{ items: QuickReply[] }> {
  return runAi('quickReplies', { threadId }, 'ai/quickReplies')
}

/** ai/prepare kind=draft 的结构化结果（后端已做白名单校验）。 */
export interface AiDraftResult {
  text: string
  subject: string
  to: string[]
  cc: string[]
  bcc: string[]
}

export function aiDraft(input: {
  prompt: string
  threadId?: DomainId
  replyToMessageId?: DomainId
  accountId?: number
  selfEmail?: string
  senderName?: string
  hasSignature?: boolean
  voice?: boolean
}): Promise<AiDraftResult> {
  return runAi('draft', { ...input }, 'ai/draft')
}

/** 改写预设：mode 优先；或直接给 instruction。 */
export type RewriteMode = 'shorten' | 'expand' | 'formal' | 'casual' | 'proofread' | 'bullets'

export const REWRITE_MODES: RewriteMode[] = ['shorten', 'expand', 'formal', 'casual', 'proofread', 'bullets']

export function aiRewrite(input: {
  text: string
  mode?: RewriteMode
  instruction?: string
}): Promise<{ text: string }> {
  return runAi('rewrite', { ...input }, 'ai/rewrite')
}

export function aiAnswer(text: string, instruction?: string): Promise<{ text: string; unverified: string[] }> {
  return runAi('answer', { text, instruction }, 'ai/answer')
}

export function aiSignature(name: string, email: string): Promise<{ text: string }> {
  return runAi('signature', { name, email }, 'ai/signature')
}

/** 从已发邮件提炼写作语气，返回 profile 文本（sidecar 持久化）。 */
export function aiLearnVoice(): Promise<{ voice: string }> {
  return runAi('learnVoice', {}, 'ai/learnVoice')
}

/* ---------------- 指令 / 问答 / 自动化 ---------------- */

export interface AiIntent {
  /** create_event | compose | search | go_to | none */
  kind: string
  summary?: string | null
  location?: string | null
  startsAt?: number | null
  endsAt?: number | null
  allDay?: boolean | null
  to?: string[] | null
  subject?: string | null
  body?: string | null
  query?: string | null
  view?: string | null
}

/** 自然语言指令 → 结构化意图（预览，不执行）。 */
export function aiCommand(query: string): Promise<{ intent: AiIntent }> {
  return runAi('command', { query }, 'ai/command')
}

export interface AiCitation {
  messageId: number
  threadId: number
  subject: string
  from: string
  date: number
  snippet: string
}

/** 单轮 RAG：sidecar 先用混合检索取种子邮件，再由 DBX AI 作答。 */
export function aiAsk(question: string, requestId?: string): Promise<{ answer: string; citations: AiCitation[] }> {
  return runAi('ask', requestId ? { question, requestId } : { question }, 'ai/ask')
}

export interface AiAutomationAction {
  [key: string]: unknown
}

/** 自然语言自动化计划（core 校验过的安全形状，预览不执行）。 */
export interface AiAutomationPlan {
  supported: boolean
  name: string
  instruction: string
  actions: AiAutomationAction[]
  summary: string
  issues: string[]
}

export function aiPlanAutomation(prompt: string): Promise<{ plan: AiAutomationPlan }> {
  return runAi('planAutomation', { prompt }, 'ai/planAutomation')
}

/* ---------------- 翻译域（独立服务：DeepL / LibreTranslate） ---------------- */

export interface TranslationSettings {
  /** deepl | libretranslate | ""（未设置） */
  service: string
  /** 翻译目标语言；"" 跟随界面语言 */
  target: string
  /** 对不读的语言提供翻译 */
  offer: boolean
  /** 打开即翻的语言（primary subtag） */
  always: string[]
  /** 永不翻译的语言 */
  never: string[]
  libretranslateUrl: string
  composeTarget: string
}

export function translationGetSettings(): Promise<{ settings: TranslationSettings }> {
  return call('translation/settings', {}, DEFAULT_TIMEOUT)
}

export function translationSetSettings(
  settings: Partial<TranslationSettings>,
): Promise<{ settings: TranslationSettings }> {
  return call('translation/settingsSet', { settings }, DEFAULT_TIMEOUT)
}

/** 写入/清除某服务的密钥（deepl | libretranslate）。 */
export function translationSetKey(service: string, key: string): Promise<{ saved: boolean }> {
  return call('translation/key', { service, key }, DEFAULT_TIMEOUT)
}

export interface TranslationTarget {
  code: string
  name: string
}

export function translationTargets(): Promise<{ items: TranslationTarget[] }> {
  return call('translation/targets', {}, DEFAULT_TIMEOUT)
}

export interface TranslationOffer {
  /** 检测到的语言（primary subtag），检测不出为 null */
  language: string | null
  offer: boolean
  automatic: boolean
}

/** 本地语言检测（不发送任何内容）；locales 为界面/系统语言偏好列表。 */
export function translationOffer(messageId: DomainId, locales?: string[]): Promise<TranslationOffer> {
  return call('translation/offer', locales?.length ? { messageId, locales } : { messageId }, DEFAULT_TIMEOUT)
}

export interface MessageTranslation {
  html: string | null
  text: string | null
  /** 译出语言（服务或检测器认定的） */
  source: string | null
  target: string
  rightToLeft: boolean
}

/** 翻译一封邮件（正文优先取设备上的既有翻译）；target 缺省跟随设置。 */
export function translationTranslate(
  messageId: DomainId,
  options?: { target?: string; locales?: string[] },
): Promise<MessageTranslation> {
  const params: Record<string, unknown> = { messageId }
  if (options?.target) params.target = options.target
  if (options?.locales?.length) params.locales = options.locales
  return call('translation/translate', params, NETWORK_TIMEOUT)
}

/**
 * AI 域 API（B10，对应 core 的 ai_* 与 translate/*）
 *
 * 类型与后端 `ai/*`、`translation/*` 的 camelCase 返回一一对应；仅 flectar
 * 引擎支持，legacy 返回 -32004（调用方自行降级）。
 *
 * 错误约定（与 engine/ai.rs 一致，message 前缀匹配）：
 * - `AI_NOT_CONFIGURED`：还没有配置 AI 服务（地址/模型为空）；
 * - `AI_PRIVACY_DISABLED`：隐私开关「允许把邮件内容发送给 AI 服务」关闭。
 * 两者都可用 [`isAiUnavailable`] 识别，UI 引导去 设置 → AI 而不是弹裸错误。
 *
 * 密钥只写不读：`ai/key`/`translation/key` 传 key 为写、空/缺省为清除，
 * 返回 `{saved}` 布尔；真实密钥走宿主 secret binding，协议永不回显。
 */

import { call, DEFAULT_TIMEOUT, NETWORK_TIMEOUT } from './common'

/* ---------------- 错误识别 ---------------- */

/** 未配置（AI_NOT_CONFIGURED）或隐私关闭（AI_PRIVACY_DISABLED）时为 true。 */
export function isAiUnavailable(error: unknown): 'notConfigured' | 'privacyOff' | null {
  const message = error instanceof Error ? error.message : String(error)
  if (message.startsWith('AI_NOT_CONFIGURED')) return 'notConfigured'
  if (message.startsWith('AI_PRIVACY_DISABLED')) return 'privacyOff'
  return null
}

/* ---------------- 状态 / 设置 / 密钥 / 模型 ---------------- */

export interface AiPrompt {
  name: string
  instruction: string
}

/** core AiSettings：OpenAI 兼容服务地址 + 模型 + 用户保存的指令。 */
export interface AiSettings {
  url: string
  model: string
  prompts: AiPrompt[]
}

export interface AiStatus {
  /** 引擎在跑（flectar 模式恒为 true，仅作防御） */
  available: boolean
  /** 地址与模型都已设置 */
  configured: boolean
  /** "" | local | hosted（本机 Ollama/LM Studio 或托管服务） */
  provider: string
  /** 隐私开关：允许把邮件内容发送给 AI 服务（默认 false） */
  privacy: boolean
  url: string
  model: string
  keySaved: boolean
}

export function aiStatus(): Promise<AiStatus> {
  return call('ai/status', {}, DEFAULT_TIMEOUT)
}

export function aiGetSettings(): Promise<{ settings: AiSettings }> {
  return call('ai/settings', {}, DEFAULT_TIMEOUT)
}

export function aiSetSettings(settings: Partial<AiSettings>): Promise<{ settings: AiSettings }> {
  return call('ai/settingsSet', { settings }, DEFAULT_TIMEOUT)
}

/** 写入（key 非空）或清除（key 空/缺省）AI 服务密钥；返回是否已保存。 */
export function aiSetKey(key: string): Promise<{ saved: boolean }> {
  return call('ai/key', { key }, DEFAULT_TIMEOUT)
}

/** 隐私开关：允许把邮件内容发送给 AI 服务。 */
export function aiSetPrivacy(allow: boolean): Promise<{ privacy: boolean }> {
  return call('ai/privacySet', { allow }, DEFAULT_TIMEOUT)
}

/** 列出服务端可用模型；url 缺省取当前设置。 */
export function aiListModels(url?: string): Promise<{ items: string[] }> {
  return call('ai/models', url ? { url } : {}, DEFAULT_TIMEOUT)
}

/* ---------------- 生成类（需要配置 + 隐私允许） ---------------- */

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

export function aiSummarize(threadId: DomainId): Promise<{ summary: AiSummary; model: string }> {
  return call('ai/summarize', { threadId }, NETWORK_TIMEOUT)
}

export interface QuickReply {
  label: string
  text: string
}

export function aiQuickReplies(threadId: DomainId): Promise<{ items: QuickReply[] }> {
  return call('ai/quickReplies', { threadId }, NETWORK_TIMEOUT)
}

export function aiDraft(input: {
  prompt: string
  threadId?: DomainId
  replyToMessageId?: DomainId
  senderName?: string
  voice?: boolean
  hasSignature?: boolean
}): Promise<{ text: string }> {
  return call('ai/draft', input, NETWORK_TIMEOUT)
}

/** 改写预设：mode 优先；或直接给 instruction。 */
export type RewriteMode = 'shorten' | 'expand' | 'formal' | 'casual' | 'proofread' | 'bullets'

export const REWRITE_MODES: RewriteMode[] = ['shorten', 'expand', 'formal', 'casual', 'proofread', 'bullets']

export function aiRewrite(input: {
  text: string
  mode?: RewriteMode
  instruction?: string
}): Promise<{ text: string }> {
  return call('ai/rewrite', input, NETWORK_TIMEOUT)
}

export function aiAnswer(text: string, instruction?: string): Promise<{ text: string; unverified: string[] }> {
  return call('ai/answer', { text, instruction }, NETWORK_TIMEOUT)
}

export function aiSignature(name: string, email: string): Promise<{ text: string }> {
  return call('ai/signature', { name, email }, NETWORK_TIMEOUT)
}

/** 从已发邮件提炼写作语气，返回 profile 文本（core 持久化）。 */
export function aiLearnVoice(): Promise<{ voice: string }> {
  return call('ai/learnVoice', {}, NETWORK_TIMEOUT)
}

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
  return call('ai/command', { query }, NETWORK_TIMEOUT)
}

export interface AiCitation {
  messageId: number
  threadId: number
  subject: string
  from: string
  date: number
  snippet: string
}

export function aiAsk(question: string, requestId?: string): Promise<{ answer: string; citations: AiCitation[] }> {
  return call('ai/ask', requestId ? { question, requestId } : { question }, NETWORK_TIMEOUT)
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
  return call('ai/planAutomation', { prompt }, NETWORK_TIMEOUT)
}

export interface AiUsageDay {
  date: string
  totalTokens: number
  requests: number
}

/** 按日统计（core 无按场景聚合，scenario 只进库不出）。 */
export interface AiUsage {
  items: AiUsageDay[]
  totalTokens: number
  totalRequests: number
  todayTokens: number
  yesterdayTokens: number
  last7DaysTokens: number
  last30DaysTokens: number
}

export function aiUsage(): Promise<AiUsage> {
  return call('ai/usage', {}, DEFAULT_TIMEOUT)
}

/* ---------------- 翻译域（独立服务：DeepL / LibreTranslate / 模型） ---------------- */

export interface TranslationSettings {
  /** deepl | libretranslate | model | ""（未设置） */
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

/** 写入/清除某服务的密钥（deepl | libretranslate）；model 用 AI 的 key。 */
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

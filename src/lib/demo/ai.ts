/**
 * demo 域：AI 助手 handler 与 fixture（B10）。
 *
 * 本目录约定与 `demo/feedback.ts` 一致（params 为 Record<string, unknown>，
 * 返回 Promise），不改 `demo/index.ts` 的 switch：`aiHandlers` 由接入方在
 * `demoInvoke` 里统一展开（两行接线，见模块尾部注释与批次报告 patch 4）。
 *
 * fixture（configured=true，刷新页面即恢复）：
 * - 服务 = 本机 Ollama（http://localhost:11434/v1 / llama3.1），keySaved=true，
 *   隐私开关默认开（演示要能看到生成入口；仍可用 ai/privacySet 切）；
 * - 摘要/快速回复/改写/起草返回固定中文文案；翻译返回固定中英对照；
 * - 用量 3 行（近三天 tokens/请求数）。
 */

import { delay } from './data'

const MODEL = 'llama3.1'

/** 演示人物：评审邀请的发件人（纯 fixture 文案，不指向任何真实账户）。 */
const REVIEWER = '安娜'

const aiState = {
  status: {
    available: true,
    configured: true,
    provider: 'local',
    privacy: true,
    url: 'http://localhost:11434/v1',
    model: MODEL,
    keySaved: true,
  },
  settings: {
    url: 'http://localhost:11434/v1',
    model: MODEL,
    prompts: [
      { name: '更简短', instruction: 'Make it shorter while keeping the facts' },
    ],
  },
  translation: {
    service: 'deepl',
    target: 'zh-CN',
    offer: true,
    always: [] as string[],
    never: [] as string[],
    libretranslateUrl: '',
    composeTarget: '',
  },
  usage: {
    totalTokens: 18_420,
    totalRequests: 27,
    todayTokens: 1_260,
    yesterdayTokens: 2_310,
    last7DaysTokens: 9_870,
    last30DaysTokens: 18_420,
    items: [
      { date: '2026-11-27', totalTokens: 4_050, requests: 6 },
      { date: '2026-11-28', totalTokens: 2_310, requests: 4 },
      { date: '2026-11-29', totalTokens: 1_260, requests: 3 },
    ],
  },
}

const summary = {
  timeline: [
    { actor: REVIEWER, event: '发来评审邀请，附上议程初稿，希望周五前定稿。' },
    { actor: '你', event: '回复同意参加，问是否需要提前传阅意见。' },
    { actor: REVIEWER, event: '确认周四 16:00 开始，材料今天下班前发出。' },
  ],
  keyPoints: [
    '评审会定在周四 16:00，会前需要通读议程初稿',
    `意见要在周三之前反馈给 ${REVIEWER}`,
    '材料今天下班前发到与会者邮箱',
  ],
  nextAction: `周三之前把对议程初稿的意见发给 ${REVIEWER}`,
  proposedReply: '收到，材料我今天就看。周三下班前把意见汇总发给你，周四 16:00 见。',
  calendarSuggestion: null,
  warning: null,
  omitted: 0,
  unverified: [],
}

const quickReplies = [
  { label: '好的，我周三前反馈', text: '好的，我周三下班前把意见反馈给你。' },
  { label: '材料收到，谢谢！', text: '材料收到，谢谢！我会提前看完。' },
  { label: '周四时间没问题', text: '周四 16:00 我这边没问题，准时参加。' },
]

export const aiHandlers: Record<string, (params: Record<string, unknown>) => Promise<unknown>> = {
  'ai/status': () => delay(Promise.resolve({ ...aiState.status }), 60),
  'ai/settings': () => delay(Promise.resolve({ settings: { ...aiState.settings } }), 60),
  'ai/settingsSet': (params) => {
    const patch = (params.settings ?? {}) as Record<string, unknown>
    Object.assign(aiState.settings, patch)
    aiState.status = { ...aiState.status, ...pickStatusPatch(aiState.settings) }
    return delay(Promise.resolve({ settings: { ...aiState.settings } }), 80)
  },
  'ai/key': (params) => {
    const key = typeof params.key === 'string' ? params.key.trim() : ''
    aiState.status = { ...aiState.status, keySaved: key !== '' }
    return delay(Promise.resolve({ saved: key !== '' }), 80)
  },
  'ai/privacySet': (params) => {
    const allow = params.allow === true
    aiState.status = { ...aiState.status, privacy: allow }
    return delay(Promise.resolve({ privacy: allow }), 60)
  },
  'ai/models': () => delay(Promise.resolve({ items: [MODEL, 'qwen2.5:14b', 'mistral-nemo'] }), 200),
  'ai/summarize': () =>
    delay(
      Promise.resolve({
        summary: { ...summary, timeline: summary.timeline.map((entry) => ({ ...entry })) },
        model: MODEL,
      }),
      500,
    ),
  'ai/quickReplies': () => delay(Promise.resolve({ items: quickReplies }), 400),
  'ai/draft': (params) => {
    const prompt = typeof params.prompt === 'string' ? params.prompt : ''
    return delay(
      Promise.resolve({
        text: `您好，\n\n关于「${prompt || '此事'}」，我的想法如下：\n\n1. 本周四 16:00 可以参加；\n2. 意见会在周三前反馈；\n\n如有其他安排请随时告知。\n\n祝好`,
        subject: prompt ? `Re: ${prompt}` : '评审安排确认',
        to: ['安娜 <anna@example.com>'],
        cc: ['评审组 <review@example.com>'],
        bcc: [],
      }),
      600,
    )
  },
  'ai/rewrite': (params) => {
    const mode = typeof params.mode === 'string' ? params.mode : ''
    const text = typeof params.text === 'string' ? params.text : ''
    const rewritten: Record<string, string> = {
      shorten: `${text.slice(0, 40)}……（已压缩到要点）`,
      expand: `${text}\n\n补充说明：以上安排如与您的时间冲突，请随时告知，我们可以另约。`,
      formal: '兹确认相关安排：评审会定于本周四 16:00 举行，意见将于周三前反馈。',
      casual: '没问题！周四 16:00 我在线，意见周三前给你～',
      proofread: text,
      bullets: '• 评审会：周四 16:00\n• 意见反馈：周三前\n• 材料：今日发出',
    }
    return delay(Promise.resolve({ text: rewritten[mode] ?? text }), 500)
  },
  'ai/answer': () =>
    delay(Promise.resolve({ text: '根据选中的内容，对方希望你在周三前给出意见，会议时间是周四 16:00。', unverified: [] }), 500),
  'ai/signature': () => delay(Promise.resolve({ text: '此致\n\n李明\n产品部 · 示例科技' }), 400),
  'ai/learnVoice': () =>
    delay(Promise.resolve({ voice: '语气直接友好，多用短句；开头常致谢，结尾给明确的下一步时间。' }), 700),
  'ai/command': () => delay(Promise.resolve({ intent: { kind: 'search', query: `${REVIEWER} 的评审邀请` } }), 400),
  'ai/ask': () =>
    delay(
      Promise.resolve({
        answer: `你邮箱里最近共有 2 封 ${REVIEWER} 的来信，评审会定在周四 16:00。`,
        citations: [
          {
            messageId: 1,
            threadId: 1,
            subject: '评审邀请：周四 16:00',
            from: REVIEWER,
            date: Date.parse('2026-11-29'),
            snippet: '希望周五前定稿……',
          },
        ],
      }),
      600,
    ),
  'ai/planAutomation': () =>
    delay(
      Promise.resolve({
        plan: {
          supported: true,
          name: '评审来信标记',
          instruction: '把 reviewer@example.com 的邮件标为重要并移入「评审」标签',
          actions: [{ kind: 'label', target: '评审', from: 'reviewer@example.com' }],
          summary: '对 reviewer@example.com 的新邮件加「评审」标签',
          issues: [],
        },
      }),
      600,
    ),
  'ai/usage': () => delay(Promise.resolve({ ...aiState.usage }), 80),
  'translation/settings': () => delay(Promise.resolve({ settings: { ...aiState.translation } }), 60),
  'translation/settingsSet': (params) => {
    const patch = (params.settings ?? {}) as Record<string, unknown>
    Object.assign(aiState.translation, patch)
    return delay(Promise.resolve({ settings: { ...aiState.translation } }), 80)
  },
  'translation/key': (params) => {
    const key = typeof params.key === 'string' ? params.key.trim() : ''
    return delay(Promise.resolve({ saved: key !== '' }), 80)
  },
  'translation/targets': () =>
    delay(
      Promise.resolve({
        items: [
          { code: 'zh', name: 'Chinese' },
          { code: 'en-US', name: 'English (American)' },
          { code: 'de', name: 'German' },
          { code: 'ja', name: 'Japanese' },
          { code: 'pt-BR', name: 'Portuguese (Brazilian)' },
        ],
      }),
      100,
    ),
  'translation/offer': () => delay(Promise.resolve({ language: 'en', offer: true, automatic: false }), 120),
  'translation/translate': () =>
    delay(
      Promise.resolve({
        html: '<p>您好，</p><p>感谢邀请。我会通读议程初稿，并在周三之前把意见发给你。周四 16:00 见。</p>',
        text: null,
        source: 'en',
        target: 'zh-CN',
        rightToLeft: false,
      }),
      600,
    ),
}

function pickStatusPatch(settings: typeof aiState.settings): Partial<typeof aiState.status> {
  const configured = settings.url.trim() !== '' && settings.model.trim() !== ''
  return {
    configured,
    provider: settings.url.includes('localhost') || settings.url.includes('127.0.0.1') ? 'local' : 'hosted',
    model: settings.model,
  }
}

/*
 * 接线方式（不改 demo/index.ts 时由集成批次完成，两行）：
 *   import { aiHandlers } from '../demo/ai'
 *   // demoInvoke 开头（feedbackHandlers 旁）：
 *   const aiHandler = aiHandlers[method]
 *   if (aiHandler) return aiHandler(params)
 */

/** B4：「据此建规则」——据阅读器当前消息/会话拟一条规则并送入设置页编辑器（经 extraActions 注册表接入）。 */
import { createElement } from 'react'
import { Filter } from 'lucide-react'
import { toast } from 'sonner'
import { t } from '../../lib/i18n'
import { offerRuleDraft, ruleFromMessage, ruleFromThread } from '../../lib/rpc/rules'
import { useUI } from '../../stores/ui'
import type { ReaderAction } from './extraActions'

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function openRuleEditor(rule: Awaited<ReturnType<typeof ruleFromMessage>>['rule']) {
  offerRuleDraft(rule)
  // stores 只读使用：沿用 openDialog 既有 API，在设置页 → 规则里打开编辑器
  useUI.getState().openDialog('settings', 'rules')
}

export const extraReaderRuleActions: ReaderAction[] = [
  {
    id: 'rules.createFromReader',
    placement: 'more',
    // title 经 getter 在每次渲染时取当前语言（注册表是模块级单例）
    get title() {
      return t(useUI.getState().locale, 'rules.createFrom')
    },
    icon: createElement(Filter, { size: 14 }),
    run: (ctx) => {
      // 有激活消息/多选时据消息建规则，否则据会话最新来信
      const target = ctx.messageIds[0] ?? ctx.message?.id
      void (async () => {
        const { rule } = target
          ? await ruleFromMessage(target)
          : await ruleFromThread(ctx.thread.threadId)
        openRuleEditor(rule)
      })().catch((error) => {
        toast.error(t(useUI.getState().locale, 'rules.createFailed', { error: messageOf(error) }))
      })
    },
  },
]

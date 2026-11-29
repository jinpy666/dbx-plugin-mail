/** B4：列表侧「据此建规则」——对勾选的会话拟一条规则并送入设置页编辑器（经 extraActions 注册表接入）。 */
import { createElement } from 'react'
import { Filter } from 'lucide-react'
import { toast } from 'sonner'
import { t } from '../../lib/i18n'
import { offerRuleDraft, ruleFromThread } from '../../lib/rpc/rules'
import { useMail } from '../../stores/mail'
import { useUI } from '../../stores/ui'
import type { ListAction } from './extraActions'

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export const extraListRuleActions: ListAction[] = [
  {
    id: 'rules.createFromList',
    // title 经 getter 在每次渲染时取当前语言（注册表是模块级单例）
    get title() {
      return t(useUI.getState().locale, 'rules.createFrom')
    },
    icon: createElement(Filter, { size: 15 }),
    run: (ctx) => {
      // checked 里是 thread.latestId；建会话规则需要 threadId，经当前列表换算。
      const latestId = ctx.threadIds[0]
      const thread = useMail.getState().threads.find((item) => item.latestId === latestId)
      if (!thread) return
      void (async () => {
        const { rule } = await ruleFromThread(thread.threadId)
        offerRuleDraft(rule)
        // stores 只读使用：沿用 openDialog 既有 API，在设置页 → 规则里打开编辑器
        useUI.getState().openDialog('settings', 'rules')
      })().catch((error) => {
        toast.error(t(useUI.getState().locale, 'rules.createFailed', { error: messageOf(error) }))
      })
    },
  },
]

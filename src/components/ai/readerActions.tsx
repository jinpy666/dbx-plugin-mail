/**
 * Reader AI 动作注册（B10）：往 `components/reader/extraActions.tsx` 的
 * 注册表里加「AI 摘要」「翻译」两个 more 菜单项，弹自治面板（panel.tsx）。
 *
 * 不改 Reader.tsx / extraActions.tsx：注册表机制本来就支持外部 push；
 * 唯一需要集成者做的接线是在 Reader.tsx（或 extraActions.tsx）加一行
 * `import './ai/readerActions'`，让本模块的副作用执行（见批次报告 patch 1）。
 *
 * 标题按既有约定用简体兜底（extraActions 的 later 两项同样处理）。
 */
import type { ReactNode } from 'react'
import { Languages, Sparkles } from 'lucide-react'
import { extraReaderActions } from '../reader/extraActions'
import { openAiPanel } from './panel'
import { SummaryCard } from './SummaryCard'
import { TranslateCard } from './TranslateCard'

function panelFor(locale: string, title: string, content: (close: () => void) => ReactNode) {
  openAiPanel({ title, locale, content })
}

extraReaderActions.push(
  {
    id: 'ai.summary',
    placement: 'more',
    title: 'AI 摘要',
    icon: <Sparkles size={15} />,
    run: (ctx) => {
      panelFor(ctx.locale, 'AI 摘要', (close) => (
        <SummaryCard
          threadId={ctx.thread.threadId}
          locale={ctx.locale}
          message={ctx.message}
          messageId={ctx.messageIds[0]}
          onClose={close}
        />
      ))
    },
  },
  {
    id: 'ai.translate',
    placement: 'more',
    title: '翻译',
    icon: <Languages size={15} />,
    run: (ctx) => {
      const messageId = ctx.messageIds[0]
      if (!messageId) return
      panelFor(ctx.locale, '翻译', () => (
        <TranslateCard messageId={messageId} locale={ctx.locale} locales={[ctx.locale]} />
      ))
    },
  },
)

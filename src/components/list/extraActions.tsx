/**
 * ThreadList 批量动作插槽（B0 并发脚手架；B2 注册「稍后处理/取消稍后处理」）
 *
 * B2：批量 Snooze 走 later/host 的弹层（预设 + 自定义时间）；批量取消稍后
 * 处理直接调用 store。标题随 locale 由 LaterHost 同步。
 * 不直接改 ThreadList.tsx：多选操作条（selection-bar）按注册顺序渲染。
 */
import type { ReactNode } from 'react'
import { Clock3, Undo2 } from 'lucide-react'
import { t } from '../../lib/i18n'
import { useMail } from '../../stores/mail'
import { useLaterUI } from '../later/host'

/** run 收到的上下文：勾选集合与清空勾选回调 */
export interface ListActionContext {
  /** 勾选中的线程/消息 id 集合 */
  threadIds: number[]
  /** 清空勾选 */
  clearSelection: () => void
}

export interface ListAction {
  id: string
  title: string
  icon?: ReactNode
  run: (ctx: ListActionContext) => void
}

/** 后续批次在此注册（不直接改 ThreadList.tsx）；注册表为空时不渲染任何新 DOM */
export const extraListActions: ListAction[] = []

// B2：批量稍后处理与批量取消（已稍后视图里把会话放回收件箱）。
extraListActions.push(
  {
    id: 'later.snooze',
    title: t('zh-CN', 'later.snooze'),
    icon: <Clock3 size={15} />,
    run: (ctx) => {
      useLaterUI.getState().openSnooze(ctx.threadIds)
    },
  },
  {
    id: 'later.unsnooze',
    title: t('zh-CN', 'later.unsnooze'),
    icon: <Undo2 size={15} />,
    run: (ctx) => {
      void useMail.getState().unsnoozeThreads(ctx.threadIds)
      ctx.clearSelection()
    },
  },
)

/**
 * Reader 动作插槽（B0 并发脚手架；B2 注册「稍后处理」「提醒我」）
 *
 * B2：SnoozePicker 与提醒弹层经 later/host 的命令式入口打开（居中 overlay，
 * 因为 run(ctx) 拿不到按钮锚点）；标题随 locale 由 LaterHost 同步。
 * 不直接改 Reader.tsx：placement 决定动作落在工具栏还是「更多」菜单末尾。
 */
import type { ReactNode } from 'react'
import { AlarmClock, Clock3 } from 'lucide-react'
import type { MessageDetail, ThreadItem } from '../../lib/rpc'
import { t } from '../../lib/i18n'
import { useLaterUI } from '../later/host'

/** run 收到的上下文：全部来自 Reader 当前已持有的对象，不做额外请求 */
export interface ReaderActionContext {
  /** 当前界面语言 */
  locale: string
  /** 当前打开的会话 */
  thread: ThreadItem
  /** 当前激活的消息详情；可能尚未加载完成（此时为 null） */
  message: MessageDetail | null
  /** 动作作用的消息 id 集合：多选优先，其次激活消息，最后会话最新消息 */
  messageIds: number[]
  /** 关闭当前会话并清空激活标签 */
  close: () => void
}

export interface ReaderAction {
  id: string
  /** toolbar：reader 工具栏末尾图标位；more：「更多」菜单末尾 */
  placement: 'toolbar' | 'more'
  title: string
  icon?: ReactNode
  run: (ctx: ReaderActionContext) => void | Promise<void>
}

/** 后续批次在此注册（不直接改 Reader.tsx）；注册表为空时不渲染任何新 DOM */
export const extraReaderActions: ReaderAction[] = []

// B2：稍后处理（弹层选预设/自定义时间）与回复提醒（弹层选时间+备注）。
// 注册期的 title 用简体兜底，LaterHost 随 locale 同步为当前语言。
extraReaderActions.push(
  {
    id: 'later.snooze',
    placement: 'more',
    title: t('zh-CN', 'later.snooze'),
    icon: <Clock3 size={15} />,
    run: (ctx) => {
      useLaterUI.getState().openSnooze([], ctx.thread.threadId)
    },
  },
  {
    id: 'later.remindMe',
    placement: 'more',
    title: t('zh-CN', 'later.remindMe'),
    icon: <AlarmClock size={15} />,
    run: (ctx) => {
      useLaterUI.getState().openReminder(ctx.thread.threadId)
    },
  },
)

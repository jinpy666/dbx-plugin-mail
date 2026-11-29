/**
 * 稍后处理域宿主：弹层挂载点、插槽动作标题的 i18n 同步、命令式打开入口。
 *
 * 由侧栏区块（sections.tsx）挂载，因此常驻；reader/list 插槽通过
 * `useLaterUI.getState().open*` 打开弹层（插槽 run 拿不到锚点，用居中 overlay）。
 */
import { useEffect } from 'react'
import { create } from 'zustand'
import { t } from '../../lib/i18n'
import { useUI } from '../../stores/ui'
import { extraReaderActions } from '../reader/extraActions'
import { extraListActions } from '../list/extraActions'
import { SnoozeDialog } from './snooze'
import { ReminderDialog } from './remind'
import { RescheduleDialog } from './schedule'
import '../../styles/later.css'

interface LaterUIState {
  /** 待稍后处理的 id 集合（列表勾选的 latestId；reader 场景为空） */
  snoozeIds: number[] | null
  /** reader 直传的会话 id（v1 字符串） */
  snoozeThreadId: string | null
  /** 回复提醒的目标会话 id */
  reminderThreadId: string | null
  /** 改期目标（actionId + draftId + 当前 sendAt） */
  reschedule: { id: number; draftId: number; sendAt: number } | null
  openSnooze: (ids: number[], threadId?: string) => void
  openReminder: (threadId: string) => void
  openReschedule: (id: number, draftId: number, sendAt: number) => void
  close: () => void
}

export const useLaterUI = create<LaterUIState>((set) => ({
  snoozeIds: null,
  snoozeThreadId: null,
  reminderThreadId: null,
  reschedule: null,
  openSnooze: (ids, threadId) =>
    set({ snoozeIds: ids.length ? ids : null, snoozeThreadId: threadId ?? null, reminderThreadId: null, reschedule: null }),
  openReminder: (threadId) =>
    set({ reminderThreadId: threadId, snoozeIds: null, snoozeThreadId: null, reschedule: null }),
  openReschedule: (id, draftId, sendAt) =>
    set({ reschedule: { id, draftId, sendAt }, snoozeIds: null, snoozeThreadId: null, reminderThreadId: null }),
  close: () => set({ snoozeIds: null, snoozeThreadId: null, reminderThreadId: null, reschedule: null }),
}))

/** 本域注册进插槽的动作 id（标题用同名 i18n 键，locale 变化时由 LaterHost 同步） */
const LATER_ACTION_IDS = new Set(['later.snooze', 'later.unsnooze', 'later.remindMe'])

export function LaterHost() {
  const locale = useUI((state) => state.locale)

  // 插槽动作的 title 在注册时固定，这里随 locale 同步（数组引用不变，只改字段）
  useEffect(() => {
    for (const action of extraReaderActions) {
      if (LATER_ACTION_IDS.has(action.id)) action.title = t(locale, action.id)
    }
    for (const action of extraListActions) {
      if (LATER_ACTION_IDS.has(action.id)) action.title = t(locale, action.id)
    }
  }, [locale])

  return (
    <>
      <SnoozeDialog />
      <ReminderDialog />
      <RescheduleDialog />
    </>
  )
}

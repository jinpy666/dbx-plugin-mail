/**
 * 通用撤销状态（B5）
 *
 * 后端 core 保留 30 秒撤销窗口（`undo_last`）；前端撤销条展示 10 秒（与
 * features.md 的 Undo 交互一致），多动作堆叠时只保留最近一条。
 *
 * `stores/mail.ts` 本批次禁改：动作侧接入由集成者把「动作成功后
 * `useUndo.getState().recordUndo(label, promise)`」加进 mail store 的
 * archive / trash / moveTo / assignLabel / flags（见任务报告的 patch）。
 * 本批先接入 Composer 发送撤销（recordUndo 附带 cancelOutbox 动作）。
 *
 * 点「撤销」的语义：entry.run 有值走它（发送撤销是 cancelOutbox），否则调
 * `undo/last` 撤销 core 最近一次手势。列表刷新由后端 `mail/updated` 事件
 * 驱动；没有事件能力的环境（demo 等）手动 loadList 兜底。
 */
import { create } from 'zustand'
import { toast } from 'sonner'
import { undoLast } from '../lib/rpc/feedback'
import type { UndoneAction } from '../lib/rpc/feedback'
import { t } from '../lib/i18n'
import { useUI } from './ui'
import { useMail } from './mail'

export interface UndoEntry {
  /** 展示文案（「已归档」等，recordUndo 时按当前 locale 取好） */
  label: string
  /** 记录时间（ms）；10 秒后过期自动消失 */
  at: number
  /** 撤销动作；缺省走 undo/last */
  run?: () => Promise<unknown>
}

interface UndoStore {
  entry: UndoEntry | null
  /**
   * 动作成功后记录可撤销项：promise 完成才展示（失败静默，动作本身已
   * 报错）；同一时间只有最近一条。
   */
  recordUndo: (label: string, promise: Promise<unknown>, run?: () => Promise<unknown>) => void
  /** 点撤销：entry.run ?? undo/last；成功后清条并刷新列表。 */
  undo: () => Promise<void>
  dismiss: () => void
}

/** 撤销条展示窗口（毫秒）；core 侧窗口是 30 秒，这里按交互规范收短。 */
export const UNDO_TTL_MS = 10_000

let timer: number | undefined

/** core 可撤销动作 kind（与 backend undo_label 对齐）；未知 kind 用后端 label。 */
const KIND_KEYS = [
  'archive',
  'trash',
  'spam',
  'not_spam',
  'mark_read',
  'mark_unread',
  'star',
  'unstar',
  'snooze',
  'send',
  'move',
  'add_label',
  'remove_label',
] as const

type UndoKind = (typeof KIND_KEYS)[number]

/** kind → undo.kind.* 文案；键集之外的 kind 回退后端 label。 */
export function undoKindLabel(kind: string, backendLabel: string, locale: string): string {
  if (!(KIND_KEYS as readonly string[]).includes(kind)) return backendLabel
  return t(locale, `undo.kind.${kind as UndoKind}`)
}

function scheduleExpiry(set: (patch: Partial<UndoStore>) => void) {
  window.clearTimeout(timer)
  timer = window.setTimeout(() => set({ entry: null }), UNDO_TTL_MS)
}

async function refreshList() {
  try {
    await useMail.getState().loadList(true)
  } catch {
    /* 事件在位时后端 mail/updated 也会驱动刷新，这里失败不打扰 */
  }
}

export const useUndo = create<UndoStore>((set, get) => ({
  entry: null,

  recordUndo: (label, promise, run) => {
    void promise
      .then(() => {
        // 多动作堆叠：永远只保留最近一条（前一条的撤销窗口随之失效）
        set({ entry: { label, at: Date.now(), run } })
        scheduleExpiry(set)
      })
      .catch(() => {
        /* 原动作失败：没有可撤销的东西 */
      })
  },

  undo: async () => {
    const entry = get().entry
    if (!entry) return
    const locale = useUI.getState().locale
    const expired = Date.now() - entry.at > UNDO_TTL_MS
    dismiss()
    if (expired) return
    try {
      if (entry.run) {
        await entry.run()
      } else {
        const result = await undoLast()
        const undone: UndoneAction | null = result.undone ?? null
        if (!undone) {
          // UX-4：栈里已无可撤销项（被后续手势替换/窗口已过）——pill 在点击时
          // 已同步撤掉，这里保持静默，不再弹「没有可撤销的操作」矛盾提示。
          return
        }
        toast.success(
          t(locale, 'undo.done', { label: undoKindLabel(undone.kind, undone.label, locale) }),
        )
      }
      void refreshList()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t(locale, 'undo.failed'))
    }
  },

  dismiss: () => dismiss(),
}))

function dismiss() {
  window.clearTimeout(timer)
  useUndo.setState({ entry: null })
}

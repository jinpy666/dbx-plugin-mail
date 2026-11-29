/**
 * 通用撤销条（B5）：归档/移动/删除/标签/稍后处理/发送等动作后展示 10 秒，
 * 点「撤销」走 undo store（entry.run ?? undo/last）。多动作堆叠只保留
 * 最近一条（stores/undo.ts）。
 */
import { Undo2, X } from 'lucide-react'
import { t } from '../../lib/i18n'
import { useUI } from '../../stores/ui'
import { useUndo } from '../../stores/undo'
import '../../styles/feedback.css'

export function UndoBar() {
  const locale = useUI((state) => state.locale)
  const entry = useUndo((state) => state.entry)
  const undo = useUndo((state) => state.undo)
  const dismiss = useUndo((state) => state.dismiss)
  if (!entry) return null
  return (
    <div className="undo-bar" data-testid="undo-bar" role="status">
      <Undo2 size={14} className="undo-bar-icon" />
      <span className="undo-bar-label" data-testid="undo-bar-label">
        {entry.label}
      </span>
      <button
        className="undo-bar-action"
        data-testid="undo-button"
        onClick={() => void undo()}
      >
        {t(locale, 'action.undo')}
      </button>
      <button
        className="undo-bar-close"
        aria-label={t(locale, 'action.close')}
        data-testid="undo-close"
        onClick={dismiss}
      >
        <X size={13} />
      </button>
    </div>
  )
}

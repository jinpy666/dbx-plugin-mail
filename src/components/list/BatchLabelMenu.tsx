/**
 * 列表多选：批量加/去标签。
 *
 * 标签可能属于某个账户（Gmail 账户标签）：这类标签只应用到同账户的勾选
 * 会话，全局标签应用到全部勾选会话，避免把 A 账户标签打到 B 账户邮件上。
 */
import { useMemo, useState } from 'react'
import { Check, Tag } from 'lucide-react'
import { toast } from 'sonner'
import { t } from '../../lib/i18n'
import type { ThreadItem } from '../../lib/rpc'
import { useMail } from '../../stores/mail'
import { useUI } from '../../stores/ui'

export function BatchLabelMenu({ ids, threads }: { ids: number[]; threads: ThreadItem[] }) {
  const locale = useUI((state) => state.locale)
  const labels = useMail((state) => state.labels)
  const [open, setOpen] = useState(false)

  /** 勾选行对应的会话；不在列表快照里的 id（刚刷新掉）无法按会话打标签 */
  const selected = useMemo(
    () => threads.filter((thread) => ids.includes(thread.latestId)),
    [ids, threads],
  )
  const accountIds = useMemo(
    () => new Set(selected.map((thread) => thread.accountId)),
    [selected],
  )
  const visible = labels.filter(
    (label) => label.ownerAccountId == null || accountIds.has(label.ownerAccountId),
  )

  /** 标签实际能作用的会话：账户标签只作用于所属账户 */
  const targetsFor = (ownerAccountId: number | null): ThreadItem[] =>
    selected.filter(
      (thread) => ownerAccountId == null || thread.accountId === ownerAccountId,
    )

  const assignedTo = (labelId: number, ownerAccountId: number | null): boolean => {
    const targets = targetsFor(ownerAccountId)
    return targets.length > 0 && targets.every((thread) => (thread.labelIds ?? []).includes(labelId))
  }

  const toggle = async (labelId: number, ownerAccountId: number | null) => {
    const targets = targetsFor(ownerAccountId)
    if (!targets.length) return
    setOpen(false)
    const threadIds = targets.map((thread) => Number(thread.threadId)).filter(Number.isFinite)
    try {
      await useMail.getState().assignLabel(threadIds, labelId, !assignedTo(labelId, ownerAccountId))
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    }
  }

  return (
    <div style={{ position: 'relative' }}>
      <button
        className="icon-btn"
        title={t(locale, 'nav.labels')}
        style={{ color: 'inherit' }}
        data-testid="sel-label"
        disabled={!visible.length}
        onClick={() => setOpen(!open)}
      >
        <Tag size={15} />
      </button>
      {open && (
        <>
          <div style={{ position: 'fixed', inset: 0, zIndex: 30 }} onClick={() => setOpen(false)} />
          <div className="menu" style={{ right: 0, top: 32, maxHeight: 340, overflowY: 'auto' }}>
            {visible.length === 0 && <div className="menu-empty">{t(locale, 'nav.labels')}</div>}
            {visible.map((label) => {
              const assigned = assignedTo(label.id, label.ownerAccountId)
              return (
                <button key={label.id} onClick={() => void toggle(label.id, label.ownerAccountId)}>
                  <span className="reader-label-dot" style={{ background: label.color }} />
                  <span className="grow">{label.name}</span>
                  {assigned && <Check size={14} />}
                </button>
              )
            })}
          </div>
        </>
      )}
    </div>
  )
}

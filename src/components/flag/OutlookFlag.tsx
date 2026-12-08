import { useState } from 'react'
import { Calendar, Check, CheckCircle2, ChevronDown, Flag, FlagOff } from 'lucide-react'
import { toast } from 'sonner'
import type { FlagStatus } from '../../lib/rpc'
import { t } from '../../lib/i18n'

export type FlagPresetKey = 'today' | 'tomorrow' | 'thisWeek' | 'nextWeek' | 'noDate'

/** 归一邮件或会话的 Outlook Flag 三态（兼容旧布尔 flagged） */
export function resolveFlagStatus(item?: {
  flagged?: boolean
  flagStatus?: FlagStatus | null
} | null): FlagStatus {
  if (!item) return 'notFlagged'
  if (item.flagStatus === 'complete') return 'complete'
  if (item.flagStatus === 'flagged' || item.flagged) return 'flagged'
  return 'notFlagged'
}

/** 计算 Outlook 后续标记预设截止时间（毫秒时间戳） */
export function computeFlagDuePreset(preset: FlagPresetKey, baseMs = Date.now()): number | null {
  if (preset === 'noDate') return null
  const base = new Date(baseMs)
  const result = new Date(base.getFullYear(), base.getMonth(), base.getDate(), 18, 0, 0, 0)

  switch (preset) {
    case 'today': {
      if (result.getTime() <= baseMs) {
        result.setHours(23, 59, 0, 0)
      }
      return result.getTime()
    }
    case 'tomorrow': {
      result.setDate(result.getDate() + 1)
      return result.getTime()
    }
    case 'thisWeek': {
      // 本周五 18:00；若已过周五则取本周日 18:00
      const day = result.getDay() // 0=Sun .. 6=Sat
      const daysToFri = 5 - day
      if (daysToFri > 0 || (daysToFri === 0 && result.getTime() > baseMs)) {
        result.setDate(result.getDate() + daysToFri)
      } else {
        const daysToSun = day === 0 ? 0 : 7 - day
        result.setDate(result.getDate() + daysToSun)
        if (result.getTime() <= baseMs) result.setHours(23, 59, 0, 0)
      }
      return result.getTime()
    }
    case 'nextWeek': {
      // 下周一 18:00
      const day = result.getDay()
      const daysToNextMon = day === 0 ? 1 : 8 - day
      result.setDate(result.getDate() + daysToNextMon)
      return result.getTime()
    }
  }
}

/** 判断截止时间是否已逾期 */
export function isFlagOverdue(
  status: FlagStatus,
  dueAt?: number | null,
  nowMs = Date.now(),
): boolean {
  return status === 'flagged' && typeof dueAt === 'number' && dueAt > 0 && dueAt < nowMs
}

/** 格式化截止日期短标签（今天 / 明天 / M月D日） */
export function formatFlagDueShort(dueAt: number, locale: string, nowMs = Date.now()): string {
  const target = new Date(dueAt)
  const now = new Date(nowMs)
  const startOf = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  const dayDiff = Math.round((startOf(target) - startOf(now)) / 86_400_000)
  if (dayDiff === 0) return t(locale, 'flag.today')
  if (dayDiff === 1) return t(locale, 'flag.tomorrow')
  if (dayDiff === -1) return t(locale, 'date.yesterday')
  try {
    return new Intl.DateTimeFormat(locale, {
      month: 'short',
      day: 'numeric',
    }).format(target)
  } catch {
    return `${target.getMonth() + 1}/${target.getDate()}`
  }
}

/** Outlook 旗标图标：未标记=空心旗、待跟进=实心红旗、已完成=绿色完成勾 */
export function OutlookFlagIcon({
  status,
  size = 14,
}: {
  status: FlagStatus
  size?: number
}) {
  if (status === 'complete') {
    return <CheckCircle2 size={size} className="outlook-flag-icon complete" />
  }
  if (status === 'flagged') {
    return <Flag size={size} fill="currentColor" className="outlook-flag-icon flagged" />
  }
  return <Flag size={size} className="outlook-flag-icon unflagged" />
}

/** 列表行 / 消息头内的后续标记截止时间徽标 */
export function FlagDueBadge({
  status,
  dueAt,
  locale,
}: {
  status: FlagStatus
  dueAt?: number | null
  locale: string
}) {
  if (status === 'notFlagged') return null
  if (status === 'complete') {
    return (
      <span className="row-flag-badge complete" title={t(locale, 'flag.status.complete')}>
        <Check size={10} />
        <span>{t(locale, 'flag.status.complete')}</span>
      </span>
    )
  }
  if (!dueAt) return null
  const overdue = isFlagOverdue(status, dueAt)
  const shortDate = formatFlagDueShort(dueAt, locale)
  return (
    <span
      className={`row-flag-badge ${overdue ? 'overdue' : 'due'}`}
      title={t(locale, overdue ? 'flag.overdue' : 'flag.due', { date: shortDate })}
    >
      <Flag size={9} fill="currentColor" />
      <span>{shortDate}</span>
    </span>
  )
}

/** 执行后续标记更新并弹出对应 Toast */
export async function applyOutlookFlag(
  setMessageFlag: (
    ids: number[],
    patch: {
      flagged?: boolean
      flagStatus?: FlagStatus
      flagDueAt?: number | null
      threadId?: string
    },
  ) => Promise<void>,
  ids: number[],
  locale: string,
  options: {
    flagStatus: FlagStatus
    preset?: FlagPresetKey
    threadId?: string
  },
): Promise<void> {
  if (!ids.length) return
  const { flagStatus, preset, threadId } = options
  const flagDueAt =
    flagStatus === 'flagged' ? (preset ? computeFlagDuePreset(preset) : null) : null
  try {
    await setMessageFlag(ids, {
      flagged: flagStatus === 'flagged',
      flagStatus,
      flagDueAt,
      threadId,
    })
    if (flagStatus === 'flagged') {
      toast.success(t(locale, 'toast.flagSet'))
    } else if (flagStatus === 'complete') {
      toast.success(t(locale, 'toast.flagCompleted'))
    } else {
      toast.success(t(locale, 'toast.flagCleared'))
    }
  } catch (error) {
    toast.error(
      t(locale, 'toast.flagFailed', {
        message: error instanceof Error ? error.message : String(error),
      }),
    )
  }
}

/** Outlook 后续标记菜单项列表（可嵌入右键子菜单或独立下拉框） */
export function OutlookFlagMenuItems({
  status,
  dueAt,
  locale,
  onSelectPreset,
  onMarkComplete,
  onClearFlag,
}: {
  status: FlagStatus
  dueAt?: number | null
  locale: string
  onSelectPreset: (preset: FlagPresetKey) => void
  onMarkComplete: () => void
  onClearFlag: () => void
}) {
  const presets: Array<{ key: FlagPresetKey; labelKey: string }> = [
    { key: 'today', labelKey: 'flag.today' },
    { key: 'tomorrow', labelKey: 'flag.tomorrow' },
    { key: 'thisWeek', labelKey: 'flag.thisWeek' },
    { key: 'nextWeek', labelKey: 'flag.nextWeek' },
    { key: 'noDate', labelKey: 'flag.noDate' },
  ]

  return (
    <>
      <div className="ctx-section-title">{t(locale, 'flag.followUp')}</div>
      {presets.map((preset) => {
        const targetMs = computeFlagDuePreset(preset.key)
        const dateHint =
          targetMs !== null
            ? new Intl.DateTimeFormat(locale, { weekday: 'short', month: 'numeric', day: 'numeric' }).format(
                new Date(targetMs),
              )
            : ''
        const active =
          status === 'flagged' &&
          ((preset.key === 'noDate' && !dueAt) ||
            (targetMs !== null &&
              typeof dueAt === 'number' &&
              Math.abs(dueAt - targetMs) < 12 * 3600 * 1000))
        return (
          <button
            key={preset.key}
            type="button"
            className={`ctx-item ${active ? 'active' : ''}`}
            data-testid={`flag-preset-${preset.key}`}
            onClick={() => onSelectPreset(preset.key)}
          >
            <Flag size={14} className="outlook-flag-icon flagged" fill="currentColor" />
            <span className="grow">{t(locale, preset.labelKey)}</span>
            {dateHint && <span className="ctx-hint">{dateHint}</span>}
            {active && <Check size={13} />}
          </button>
        )
      })}
      <div className="sep" />
      <button
        type="button"
        className={`ctx-item ${status === 'complete' ? 'active' : ''}`}
        data-testid="flag-mark-complete"
        onClick={onMarkComplete}
      >
        <CheckCircle2 size={14} className="outlook-flag-icon complete" />
        <span className="grow">{t(locale, 'flag.markComplete')}</span>
        {status === 'complete' && <Check size={13} />}
      </button>
      {status !== 'notFlagged' && (
        <button
          type="button"
          className="ctx-item"
          data-testid="flag-clear"
          onClick={onClearFlag}
        >
          <FlagOff size={14} />
          <span className="grow">{t(locale, 'flag.clearFlag')}</span>
        </button>
      )}
    </>
  )
}

/** 工具栏中的 Outlook Flag 组合按钮（左侧一键切换旗标，右侧展开跟进日期菜单） */
export function ToolbarFlagButton({
  status,
  dueAt,
  locale,
  buttonTestId,
  onQuickToggle,
  onSelectPreset,
  onMarkComplete,
  onClearFlag,
}: {
  status: FlagStatus
  dueAt?: number | null
  locale: string
  buttonTestId?: string
  onQuickToggle: () => void
  onSelectPreset: (preset: FlagPresetKey) => void
  onMarkComplete: () => void
  onClearFlag: () => void
}) {
  const [open, setOpen] = useState(false)
  const isFlagged = status === 'flagged'
  const isComplete = status === 'complete'

  return (
    <div className="outlook-flag-combo" style={{ position: 'relative', display: 'inline-flex', alignItems: 'center' }}>
      <button
        type="button"
        className={`icon-btn ${isFlagged ? 'on flag-active' : ''} ${isComplete ? 'flag-complete' : ''}`}
        title={t(locale, isFlagged ? 'flag.clearFlag' : 'flag.followUp')}
        data-testid={buttonTestId}
        onClick={onQuickToggle}
        onContextMenu={(event) => {
          event.preventDefault()
          setOpen((v) => !v)
        }}
      >
        <OutlookFlagIcon status={status} size={15} />
      </button>
      <button
        type="button"
        className={`icon-btn flag-caret-btn ${open ? 'on' : ''}`}
        title={t(locale, 'flag.title')}
        aria-label={t(locale, 'flag.title')}
        data-testid={buttonTestId ? `${buttonTestId}-menu` : 'reader-flag-menu'}
        onClick={() => setOpen((v) => !v)}
      >
        <ChevronDown size={11} />
      </button>
      {open && (
        <>
          <div
            style={{ position: 'fixed', inset: 0, zIndex: 45 }}
            onClick={() => setOpen(false)}
          />
          <div className="menu ctx-menu" style={{ right: 0, top: 34, minWidth: 220, zIndex: 46 }}>
            <OutlookFlagMenuItems
              status={status}
              dueAt={dueAt}
              locale={locale}
              onSelectPreset={(preset) => {
                setOpen(false)
                onSelectPreset(preset)
              }}
              onMarkComplete={() => {
                setOpen(false)
                onMarkComplete()
              }}
              onClearFlag={() => {
                setOpen(false)
                onClearFlag()
              }}
            />
          </div>
        </>
      )}
    </div>
  )
}

/** 阅读器顶部的 Outlook 后续标记状态横幅（展示截止时间与一键完成/清除） */
export function ReaderFlagBanner({
  status,
  dueAt,
  locale,
  onMarkComplete,
  onClearFlag,
}: {
  status: FlagStatus
  dueAt?: number | null
  locale: string
  onMarkComplete: () => void
  onClearFlag: () => void
}) {
  if (status === 'notFlagged') return null
  const overdue = isFlagOverdue(status, dueAt)
  const dueText =
    dueAt && status === 'flagged'
      ? t(locale, overdue ? 'flag.overdue' : 'flag.due', {
          date: new Intl.DateTimeFormat(locale, {
            month: 'short',
            day: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
          }).format(new Date(dueAt)),
        })
      : null

  return (
    <div
      className={`reader-flag-banner ${status === 'complete' ? 'complete' : overdue ? 'overdue' : 'flagged'}`}
      data-testid="reader-flag-banner"
    >
      <OutlookFlagIcon status={status} size={15} />
      <span className="reader-flag-banner-text">
        <strong>
          {t(locale, status === 'complete' ? 'flag.status.complete' : 'flag.status.flagged')}
        </strong>
        {dueText && (
          <span className="reader-flag-banner-due">
            <Calendar size={12} />
            {dueText}
          </span>
        )}
      </span>
      <span className="reader-flag-banner-actions">
        {status === 'flagged' && (
          <button type="button" className="btn btn-sm" onClick={onMarkComplete}>
            <Check size={12} />
            {t(locale, 'flag.markComplete')}
          </button>
        )}
        <button type="button" className="btn btn-ghost btn-sm" onClick={onClearFlag}>
          <FlagOff size={12} />
          {t(locale, 'flag.clearFlag')}
        </button>
      </span>
    </div>
  )
}

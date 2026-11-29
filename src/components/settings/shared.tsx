/**
 * 设置页各 tab 共用的最小构件。
 *
 * `useSaveSettings` 保持原 SettingsDialog 顶层 `save` 的语义：
 * 失败时仅弹错误 toast，成功时不额外提示（各控件自管乐观更新）。
 */
import { toast } from 'sonner'
import { t } from '../../lib/i18n'
import type { Settings } from '../../lib/rpc'
import { useMail } from '../../stores/mail'
import { useUI } from '../../stores/ui'

export function Toggle({
  label,
  hint,
  value,
  onChange,
}: {
  label: string
  hint?: string
  value: boolean
  onChange: (value: boolean) => void
}) {
  return (
    <div className="setting-row">
      <div className="setting-main">
        <div className="setting-name">{label}</div>
        {hint && <div className="setting-desc">{hint}</div>}
      </div>
      <div className="setting-control">
        <button className={`switch ${value ? 'on' : ''}`} onClick={() => onChange(!value)} aria-pressed={value} />
      </div>
    </div>
  )
}

export function useSaveSettings() {
  const mail = useMail()
  const locale = useUI((state) => state.locale)

  return async (patch: Partial<Settings>) => {
    try {
      await mail.saveSettings(patch)
    } catch (error) {
      toast.error(t(locale, 'settings.saveFailed', { message: error instanceof Error ? error.message : String(error) }))
    }
  }
}

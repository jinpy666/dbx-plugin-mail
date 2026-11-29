/**
 * 设置页各 tab 共用的最小构件。
 *
 * `useSaveSettings` 保持原 SettingsDialog 顶层 `save` 的语义：
 * 失败时仅弹错误 toast，成功时不额外提示（各控件自管乐观更新）。
 */
import { toast } from 'sonner'
import { CheckCircle2, X, XCircle } from 'lucide-react'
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

/**
 * UX-2/3：测试类动作的内联结果条——成功=绿对勾一行、失败=红错误一行，
 * 可关闭；原始错误细节放可展开的「详情」折叠（errorHint 映射后的主文案
 * 不再透出英文原文与重复 URL）。固定渲染在触发按钮下方，不依赖 toast。
 */
export function InlineResultBar({
  kind,
  text,
  details,
  onClose,
  testid,
}: {
  kind: 'ok' | 'error'
  text: string
  /** 可展开的原始细节（UX-3 映射命中时传原文；未命中不传） */
  details?: string
  onClose: () => void
  /** e2e 定位锚（如 wizard-result / acct-network-result） */
  testid?: string
}) {
  const locale = useUI((state) => state.locale)
  return (
    <div className={`inline-result ${kind}`} data-test={testid} role={kind === 'error' ? 'alert' : 'status'}>
      {kind === 'ok' ? <CheckCircle2 size={13} /> : <XCircle size={13} />}
      <span className="inline-result-text">{text}</span>
      {details && (
        <details className="inline-result-details">
          <summary>{t(locale, 'settings.connHint.details')}</summary>
          <pre>{details}</pre>
        </details>
      )}
      <button
        type="button"
        className="icon-btn inline-result-close"
        aria-label={t(locale, 'action.close')}
        onClick={onClose}
      >
        <X size={12} />
      </button>
    </div>
  )
}

export function useSaveSettings() {
  const mail = useMail()
  const locale = useUI((state) => state.locale)

  return async (
    patch: Partial<Settings>,
    /** 代理密码：不传=保留已存，''=清除，非空=改写（仅 settings/set 代理区使用） */
    options?: { proxyPassword?: string },
  ): Promise<boolean> => {
    try {
      await mail.saveSettings(patch, options)
      return true
    } catch (error) {
      toast.error(t(locale, 'settings.saveFailed', { message: error instanceof Error ? error.message : String(error) }))
      return false
    }
  }
}

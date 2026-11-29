/**
 * W5-C：设置 → 通用 tab 里的 OpenPGP（GnuPG 桥）状态区。
 * 展示 `pgp/status` 探测结果：可用 → 版本 + 二进制路径；不可用 →
 * optional 降级说明 + 安装提示。由 registry.tsx 以包装组件形式接在
 * GeneralTab 之后（stores/ui 的 SettingsTab 枚举不动）。
 */
import { useEffect, useState } from 'react'
import { KeyRound } from 'lucide-react'
import { t } from '../../lib/i18n'
import { pgpStatus } from '../../lib/rpc/pgp'
import type { PgpStatus } from '../../lib/rpc/pgp'
import { useUI } from '../../stores/ui'

export function PgpSection() {
  const locale = useUI((state) => state.locale)
  const [status, setStatus] = useState<PgpStatus | null>(null)

  useEffect(() => {
    let alive = true
    pgpStatus()
      .then((result) => {
        if (alive) setStatus(result)
      })
      .catch(() => {
        // legacy 引擎无该域：按不可用降级展示。
        if (alive) setStatus({ available: false, error: t(locale, 'pgp.statusError') })
      })
    return () => {
      alive = false
    }
  }, [locale])

  // 探测中不渲染，避免「未检测到」先闪一下。
  if (!status) return null

  return (
    <div className="setting-row" data-role="pgp-section">
      <div className="setting-main">
        <div className="setting-name" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <KeyRound size={13} />
          {t(locale, 'pgp.statusTitle')}
        </div>
        {status.available ? (
          <div data-role="pgp-status-available">
            <div className="hint">{t(locale, 'pgp.statusAvailable')}</div>
            <div className="hint">
              {t(locale, 'pgp.version')}: {status.version}
            </div>
            <div className="hint">
              {t(locale, 'pgp.binary')}: {status.binary}
            </div>
          </div>
        ) : (
          <div data-role="pgp-status-unavailable">
            <div className="hint">{t(locale, 'pgp.statusUnavailable')}</div>
            <div className="hint">{t(locale, 'pgp.installHint')}</div>
          </div>
        )}
      </div>
    </div>
  )
}

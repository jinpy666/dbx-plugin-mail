/**
 * 设置 → 关于：版本、数据目录、凭据库、平台与开源信息。
 */
import { t } from '../../lib/i18n'
import { useMail } from '../../stores/mail'
import { useUI } from '../../stores/ui'

function Row({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div style={{ display: 'flex', gap: 12, alignItems: 'baseline' }}>
      <span style={{ width: 110, flex: 'none', color: 'var(--ink-faint)', fontSize: 12 }}>{label}</span>
      <span
        style={{
          flex: 1,
          minWidth: 0,
          overflowWrap: 'anywhere',
          fontFamily: mono ? 'var(--mono)' : undefined,
          fontSize: mono ? 12 : 13,
        }}
      >
        {value || '—'}
      </span>
    </div>
  )
}

export function AboutTab() {
  const locale = useUI((state) => state.locale)
  const mail = useMail()

  return (
    <div style={{ display: 'grid', gap: 10, fontSize: 13 }}>
      <Row label={t(locale, 'settings.version')} value={mail.version || '0.1.4'} />
      <Row label={t(locale, 'settings.dataDir')} value={mail.dataDir} mono />
      <Row
        label={t(locale, 'settings.vault')}
        value={
          mail.vault === 'local'
            ? t(locale, 'settings.vault.local')
            : t(locale, 'settings.vault.keyring')
        }
      />
      <Row label="Platform" value={mail.platform} />
      <div className="hint" style={{ marginTop: 8, lineHeight: 1.7 }}>
        邮件副本、草稿与附件缓存都保存在本机数据目录；密码保存在系统凭据库（不可用时退化为本地加密文件）。
        附件、.eml 导出与目录浏览全部由本地 Rust 进程完成，页面本身没有文件系统权限。
      </div>
      <div className="setting-row">
        <div className="setting-main">
          <div className="setting-name">{t(locale, 'settings.license')}</div>
          <div className="setting-desc">{t(locale, 'settings.sourceHint')}</div>
        </div>
        <div className="setting-control">
          <span className="license-tag">{t(locale, 'settings.licenseName')}</span>
          <a
            className="btn btn-sm"
            href="https://github.com/jinpy666/dbx-plugin-mail"
            target="_blank"
            rel="noreferrer noopener"
          >
            {t(locale, 'settings.sourceCode')}
          </a>
        </div>
      </div>
    </div>
  )
}

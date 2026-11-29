/**
 * 设置 → 同步与存储：全局同步间隔、撤销发送延迟、「立即同步」，
 * 加上 B6 的自动清理（废纸篓/垃圾邮件保留天数）与存储区
 * （占用统计、数据库快照、导出账户邮件）。
 */
import { useEffect, useState } from 'react'
import { Loader2, RefreshCw } from 'lucide-react'
import { toast } from 'sonner'
import { t } from '../../lib/i18n'
import { useMail } from '../../stores/mail'
import { useUI } from '../../stores/ui'
import { storageCleanup, storageCleanupRun, storageCleanupSet } from '../../lib/rpc/storage'
import { useSaveSettings } from './shared'
import { StorageSection } from './StorageSection'

/** 保留天数候选：0 = 不清，与 core 的 cleanup 语义一致。 */
const RETENTION_CHOICES = [0, 7, 30, 90, 365]

function CleanupSection() {
  const locale = useUI((state) => state.locale)
  const [cleanup, setCleanup] = useState<{ trashDays: number; junkDays: number } | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let alive = true
    storageCleanup()
      .then((settings) => {
        if (alive) setCleanup(settings)
      })
      .catch(() => {
        if (alive) setCleanup(null)
      })
    return () => {
      alive = false
    }
  }, [])

  const save = async (role: 'trash' | 'spam', days: number) => {
    if (!cleanup) return
    const previous = cleanup
    setCleanup({ ...cleanup, [role === 'trash' ? 'trashDays' : 'junkDays']: days })
    setBusy(true)
    try {
      const saved = await storageCleanupSet(role, days)
      setCleanup({ trashDays: saved.trashDays, junkDays: saved.junkDays })
    } catch (error) {
      setCleanup(previous)
      toast.error(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const run = async () => {
    setBusy(true)
    try {
      const { deleted } = await storageCleanupRun()
      toast.success(t(locale, 'settings.cleanupRunDone', { count: deleted }))
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  if (!cleanup) return null // legacy 引擎没有该接口：整块隐藏

  return (
    <section data-test="cleanup-section">
      <div className="setting-row">
        <div className="setting-main">
          <div className="setting-name">{t(locale, 'settings.cleanup')}</div>
          <div className="setting-desc">{t(locale, 'settings.cleanupHint')}</div>
        </div>
        <div className="setting-control">
          <button className="btn" disabled={busy} onClick={() => void run()}>
            {busy ? <Loader2 size={13} className="spin" /> : null}
            {t(locale, 'settings.cleanupRun')}
          </button>
        </div>
      </div>
      <div className="setting-row">
        <div className="setting-main">
          <div className="setting-name">{t(locale, 'settings.cleanupTrashDays')}</div>
        </div>
        <div className="setting-control">
          <select
            className="select"
            value={String(cleanup.trashDays)}
            onChange={(event) => void save('trash', Number(event.target.value))}
          >
            {RETENTION_CHOICES.map((days) => (
              <option key={days} value={String(days)}>
                {days === 0 ? '—' : days}
              </option>
            ))}
          </select>
        </div>
      </div>
      <div className="setting-row">
        <div className="setting-main">
          <div className="setting-name">{t(locale, 'settings.cleanupJunkDays')}</div>
        </div>
        <div className="setting-control">
          <select
            className="select"
            value={String(cleanup.junkDays)}
            onChange={(event) => void save('spam', Number(event.target.value))}
          >
            {RETENTION_CHOICES.map((days) => (
              <option key={days} value={String(days)}>
                {days === 0 ? '—' : days}
              </option>
            ))}
          </select>
        </div>
      </div>
    </section>
  )
}

export function SyncTab() {
  const locale = useUI((state) => state.locale)
  const mail = useMail()
  const settings = mail.settings
  const save = useSaveSettings()

  return (
    <>
      <div className="setting-row">
        <div className="setting-main">
          <div className="setting-name">{t(locale, 'settings.syncInterval')}</div>
          <div className="setting-desc">{t(locale, 'settings.syncIntervalHint')}</div>
        </div>
        <div className="setting-control">
          <input
            className="input"
            type="number"
            min={0}
            max={240}
            value={settings.syncInterval}
            onChange={(event) => void save({ syncInterval: Number(event.target.value) || 0 })}
          />
        </div>
      </div>

      <div className="setting-row">
        <div className="setting-main">
          <div className="setting-name">{t(locale, 'settings.undoDelay')}</div>
          <div className="setting-desc">{t(locale, 'settings.undoHint')}</div>
        </div>
        <div className="setting-control">
          <input
            className="input"
            type="number"
            min={0}
            max={60}
            value={settings.undoDelay}
            onChange={(event) => void save({ undoDelay: Number(event.target.value) || 0 })}
          />
        </div>
      </div>

      <div style={{ marginTop: 14, display: 'flex', gap: 8 }}>
        <button className="btn" onClick={() => void mail.sync()} disabled={mail.syncing}>
          {mail.syncing ? <Loader2 size={13} className="spin" /> : <RefreshCw
            size={13}
          />}
          {t(locale, 'settings.syncNow')}
        </button>
      </div>

      <div className="storage-divider" />
      <CleanupSection />
      <StorageSection accounts={mail.accounts} />
    </>
  )
}

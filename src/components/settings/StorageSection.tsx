/**
 * 设置 → 同步与存储：存储占用 / 数据库快照 / 导出账户邮件（B6）。
 *
 * 占用口径：总量是引擎数据目录全部文件（core 库、缓存、正文与附件）；
 * 每账户是数据库里消息原始大小合计。快照与导出的目标目录用宿主自绘
 * 目录选择器挑选，后端会生成带时间戳的子目录。
 */
import { useCallback, useEffect, useState } from 'react'
import { Database, Download, HardDrive, Loader2 } from 'lucide-react'
import { toast } from 'sonner'
// 样式直接挂在本组件（style.css 的 @import 表不归本批次所有）
import '../../styles/storage.css'
import { t } from '../../lib/i18n'
import { formatBytes } from '../../lib/format'
import { pickDirectory } from '../../stores/ui'
import type { Account } from '../../lib/rpc/account'
import {
  accountExportMail,
  storageSnapshot,
  storageStats,
  type StorageStats,
} from '../../lib/rpc/storage'
import { useUI } from '../../stores/ui'

export function StorageSection({ accounts }: { accounts: Account[] }) {
  const locale = useUI((state) => state.locale)
  const [stats, setStats] = useState<StorageStats | null>(null)
  const [loading, setLoading] = useState(false)
  const [snapshotBusy, setSnapshotBusy] = useState(false)
  const [exportBusy, setExportBusy] = useState<number | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      setStats(await storageStats())
    } catch {
      // legacy 引擎或读取失败：保持空态。
      setStats(null)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const takeSnapshot = async () => {
    setSnapshotBusy(true)
    try {
      const dir = await pickDirectory('', t(locale, 'settings.storageSnapshotRun'))
      if (!dir) return
      const result = await storageSnapshot(dir)
      toast.success(t(locale, 'settings.storageSnapshotDone', { path: result.path }))
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    } finally {
      setSnapshotBusy(false)
    }
  }

  const exportAccount = async (account: Account) => {
    setExportBusy(account.id)
    try {
      const dir = await pickDirectory('', t(locale, 'settings.exportMailRun'))
      if (!dir) return
      const result = await accountExportMail(account.id, dir)
      toast.success(
        t(locale, 'settings.exportMailDone', {
          messages: result.messages,
          path: result.path,
        }),
      )
    } catch (error) {
      // POP3/本地之外 core 明确拒绝——转成提示而不是红字。
      toast(t(locale, 'settings.exportMailUnsupported'), {
        description: error instanceof Error ? error.message : String(error),
      })
    } finally {
      setExportBusy(null)
    }
  }

  return (
    <section className="storage-section" data-test="storage-section">
      <div className="setting-row">
        <div className="setting-main">
          <div className="setting-name">
            <HardDrive size={13} /> {t(locale, 'settings.storageStats')}
          </div>
          <div className="setting-desc">{t(locale, 'settings.storageStatsHint')}</div>
        </div>
        <div className="setting-control">
          {loading ? <Loader2 size={13} className="spin" /> : null}
        </div>
      </div>
      {stats && (
        <div className="storage-stats" data-test="storage-stats">
          <div className="storage-total">
            {formatBytes(stats.bytes)}
          </div>
          <ul className="storage-list">
            {stats.byAccount.map((item) => (
              <li key={item.accountId}>
                <span className="storage-acct">{item.email}</span>
                <span className="storage-usage">
                  {formatBytes(item.bytes)} · {item.messages}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="setting-row">
        <div className="setting-main">
          <div className="setting-name">
            <Database size={13} /> {t(locale, 'settings.storageSnapshot')}
          </div>
          <div className="setting-desc">{t(locale, 'settings.storageSnapshotHint')}</div>
        </div>
        <div className="setting-control">
          <button
            className="btn"
            data-test="snapshot-run"
            disabled={snapshotBusy}
            onClick={() => void takeSnapshot()}
          >
            {snapshotBusy ? <Loader2 size={13} className="spin" /> : null}
            {t(locale, 'settings.storageSnapshotRun')}
          </button>
        </div>
      </div>

      <div className="setting-row">
        <div className="setting-main">
          <div className="setting-name">
            <Download size={13} /> {t(locale, 'settings.exportMail')}
          </div>
          <div className="setting-desc">{t(locale, 'settings.exportMailHint')}</div>
        </div>
        <div className="setting-control storage-export-list">
          {accounts.map((account) => (
            <button
              key={account.id}
              className="btn"
              disabled={exportBusy !== null}
              onClick={() => void exportAccount(account)}
            >
              {exportBusy === account.id ? <Loader2 size={13} className="spin" /> : null}
              {account.email}
            </button>
          ))}
        </div>
      </div>
    </section>
  )
}

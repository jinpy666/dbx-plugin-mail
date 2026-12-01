/**
 * 导入向导（B6）：从 Thunderbird / Apple Mail / Outlook / 通用 mbox 目录
 * 导入邮件，或从便携备份恢复账户信息。
 *
 * 两阶段（协议 `account/importPreview` → `account/import`）：预览只扫描
 * 来源、不写任何库；确认后才导入。目录/备份文件用宿主自绘选择器挑选。
 * 由设置 → 账户的入口按钮挂载，自带遮罩层，不进全局 dialog 注册表。
 */
import { useState } from 'react'
import { FolderOpen, Loader2, X } from 'lucide-react'
import { toast } from 'sonner'
// 样式直接挂在本组件（style.css 的 @import 表不归本批次所有）
import '../../styles/storage.css'
import { t } from '../../lib/i18n'
import { formatBytes } from '../../lib/format'
import { pickDirectory, pickFile } from '../../stores/ui'
import type { Account } from '../../lib/rpc/account'
import {
  accountImport,
  accountImportPreview,
  isAppOnlyAccount,
  type ImportPreviewEntry,
  type ImportSource,
} from '../../lib/rpc/account'
import { useUI } from '../../stores/ui'

const SOURCES: ImportSource[] = ['thunderbird', 'apple', 'outlook', 'mbox', 'backup']

type Step = 'select' | 'preview' | 'done'

export function ImportWizard({
  accounts,
  onClose,
}: {
  accounts: Account[]
  onClose: () => void
}) {
  const locale = useUI((state) => state.locale)
  // 导入进已有账户：Graph 纯后台账户后端不接收导入，不列为目标
  const importTargets = accounts.filter((account) => !isAppOnlyAccount(account))
  const [source, setSource] = useState<ImportSource>('thunderbird')
  const [path, setPath] = useState('')
  const [step, setStep] = useState<Step>('select')
  const [preview, setPreview] = useState<ImportPreviewEntry[] | null>(null)
  const [truncated, setTruncated] = useState(false)
  const [destination, setDestination] = useState<'local' | 'account'>('local')
  const [accountId, setAccountId] = useState<number>(importTargets[0]?.id ?? 0)
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<{
    imported: number
    skipped: number
    tooLarge?: number
    kind?: string
  } | null>(null)

  const isBackup = source === 'backup'

  const choosePath = async () => {
    const picked = isBackup
      ? await pickFile('', t(locale, 'import.pickFile'))
      : await pickDirectory('', t(locale, 'import.pickDir'))
    if (picked) setPath(picked)
  }

  const runPreview = async () => {
    if (!path) return
    setBusy(true)
    try {
      const { preview: entries, truncated: cut } = await accountImportPreview(source, path)
      setPreview(entries)
      setTruncated(Boolean(cut))
      setStep('preview')
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const runImport = async () => {
    if (!path) return
    setBusy(true)
    try {
      const outcome = await accountImport({
        source,
        path,
        strategy: destination,
        ...(destination === 'account' && accountId ? { accountId } : {}),
      })
      setResult({
        imported: outcome.imported,
        skipped: outcome.skipped,
        tooLarge: outcome.tooLarge,
        kind: outcome.kind,
      })
      setStep('done')
    } catch (error) {
      toast.error(
        t(locale, 'import.failed', {
          message: error instanceof Error ? error.message : String(error),
        }),
      )
    } finally {
      setBusy(false)
    }
  }

  const sourceLabel = (value: ImportSource) => t(locale, `import.source.${value}`)

  return (
    <div className="import-overlay" role="dialog" aria-modal="true">
      <div className="import-wizard" data-test="import-wizard">
        <div className="import-head">
          <div className="import-title">{t(locale, 'settings.importTitle')}</div>
          <button className="icon-btn" aria-label={t(locale, 'action.close')} onClick={onClose}>
            <X size={15} />
          </button>
        </div>
        <div className="import-hint">{t(locale, 'settings.importHint')}</div>

        {step === 'select' && (
          <>
            <div className="import-row">
              <span className="import-label">{t(locale, 'import.source')}</span>
              <select
                className="select"
                data-test="import-source"
                value={source}
                onChange={(event) => setSource(event.target.value as ImportSource)}
              >
                {SOURCES.map((value) => (
                  <option key={value} value={value}>
                    {sourceLabel(value)}
                  </option>
                ))}
              </select>
            </div>
            <div className="import-row">
              <span className="import-label">{isBackup ? t(locale, 'import.pickFile') : t(locale, 'import.pickDir')}</span>
              <button className="btn" data-test="import-pick" onClick={() => void choosePath()}>
                <FolderOpen size={13} /> {path || '…'}
              </button>
            </div>
            <div className="import-actions">
              <button className="btn" onClick={onClose}>
                {t(locale, 'import.back')}
              </button>
              <button
                className="btn btn-primary"
                data-test="import-preview"
                disabled={!path || busy}
                onClick={() => void runPreview()}
              >
                {busy ? <Loader2 size={13} className="spin" /> : null}
                {t(locale, 'import.preview')}
              </button>
            </div>
          </>
        )}

        {step === 'preview' && preview && (
          <>
            <div className="hint">{t(locale, 'import.previewHint')}</div>
            {preview.every((entry) => entry.folders.length === 0 && !entry.email) ? (
              <div className="import-empty">{t(locale, 'import.emptyPreview')}</div>
            ) : (
              <div className="import-preview" data-test="import-preview-table">
                {preview.map((entry, index) => (
                  <div key={`${entry.email}-${index}`} className="import-preview-group">
                    {entry.email && <div className="import-acct">{entry.email}</div>}
                    <table className="import-table">
                      <thead>
                        <tr>
                          <th>{t(locale, 'import.folders')}</th>
                          <th>{t(locale, 'import.messages')}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {entry.folders.map((folder) => (
                          <tr key={folder.name}>
                            <td>{folder.name}</td>
                            <td data-test="import-count">
                              {formatBytes(folder.bytes)}
                              {' · '}
                              {folder.messages}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ))}
                {truncated && <div className="hint">{t(locale, 'import.truncated')}</div>}
              </div>
            )}
            {!isBackup && (
              <>
                <div className="import-row">
                  <span className="import-label">{t(locale, 'import.destination')}</span>
                  <select
                    className="select"
                    data-test="import-destination"
                    value={destination}
                    onChange={(event) =>
                      setDestination(event.target.value as 'local' | 'account')
                    }
                  >
                    <option value="local">{t(locale, 'import.destinationLocal')}</option>
                    <option value="account" disabled={importTargets.length === 0}>
                      {t(locale, 'import.destinationAccount')}
                    </option>
                  </select>
                </div>
                {destination === 'account' && (
                  <div className="import-row">
                    <span className="import-label" />
                    <select
                      className="select"
                      value={String(accountId)}
                      onChange={(event) => setAccountId(Number(event.target.value))}
                    >
                      {importTargets.map((account) => (
                        <option key={account.id} value={String(account.id)}>
                          {account.email}
                        </option>
                      ))}
                    </select>
                  </div>
                )}
              </>
            )}
            <div className="import-actions">
              <button className="btn" onClick={() => setStep('select')}>
                {t(locale, 'import.back')}
              </button>
              <button
                className="btn btn-primary"
                data-test="import-run"
                disabled={busy}
                onClick={() => void runImport()}
              >
                {busy ? <Loader2 size={13} className="spin" /> : null}
                {busy ? t(locale, 'import.importing') : t(locale, 'import.importBtn')}
              </button>
            </div>
          </>
        )}

        {step === 'done' && result && (
          <>
            <div className="import-result" data-test="import-result">
              {result.kind === 'accounts'
                ? t(locale, 'import.resultAccounts', {
                    imported: result.imported,
                    skipped: result.skipped,
                  })
                : t(locale, 'import.resultMail', {
                    imported: result.imported,
                    skipped: result.skipped,
                  })}
            </div>
            {result.tooLarge ? (
              <div className="hint">
                {t(locale, 'import.tooLarge', { count: result.tooLarge })}
              </div>
            ) : null}
            <div className="import-actions">
              <button className="btn btn-primary" onClick={onClose}>
                {t(locale, 'import.next')}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  )
}

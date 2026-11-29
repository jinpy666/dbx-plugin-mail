/**
 * vCard 导入向导（两阶段）：选择文件 → 预览表（新/重复标记 + 计数）→
 * 重复处理策略（合并/跳过/副本）→ 执行导入并展示结果。
 * 目录选择复用 stores/ui 的 pickFile / pickDirectory（自绘 DirPicker）。
 */
import { useState } from 'react'
import { FileUp, Loader2 } from 'lucide-react'
import { toast } from 'sonner'
import { t } from '../../lib/i18n'
import { pickFile } from '../../stores/ui'
import {
  contactImport,
  contactImportPreview,
  type ContactImportPreviewResult,
  type ContactImportStrategy,
} from '../../lib/rpc/contacts'

interface Props {
  locale: string
  accounts: Array<{ id: number; email: string }>
  onClose: () => void
  onImported: () => void
}

type Step = 'file' | 'preview' | 'strategy' | 'result'

const STEP_KEYS: Array<'contacts.import.stepFile' | 'contacts.import.stepPreview' | 'contacts.import.stepStrategy' | 'contacts.import.stepResult'> = [
  'contacts.import.stepFile',
  'contacts.import.stepPreview',
  'contacts.import.stepStrategy',
  'contacts.import.stepResult',
]

export function ImportWizard({ locale, accounts, onClose, onImported }: Props) {
  const [step, setStep] = useState<Step>('file')
  const [path, setPath] = useState('')
  const [preview, setPreview] = useState<ContactImportPreviewResult | null>(null)
  const [strategy, setStrategy] = useState<ContactImportStrategy>('merge')
  const [accountId, setAccountId] = useState(0)
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<{ imported: number; merged: number; copied: number; skipped: number; unreadable: number } | null>(null)

  const chooseFile = async () => {
    const picked = await pickFile('', t(locale, 'contacts.import.pickFile'))
    if (!picked) return
    setBusy(true)
    try {
      const result = await contactImportPreview(picked)
      setPath(picked)
      setPreview(result)
      setStep(result.problem ? 'file' : 'preview')
      if (result.problem) {
        toast.error(t(locale, result.problem.code === 'tooLarge'
          ? 'contacts.import.problem.tooLarge'
          : 'contacts.import.problem.tooManyContacts'))
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const run = async () => {
    setBusy(true)
    try {
      const outcome = await contactImport(path, strategy, accountId > 0 ? accountId : undefined)
      setResult({
        imported: outcome.imported,
        merged: outcome.merged,
        copied: outcome.copied,
        skipped: outcome.skipped,
        unreadable: outcome.unreadable,
      })
      setStep('result')
      toast.success(t(locale, 'contacts.toast.imported'))
      onImported()
    } catch (error) {
      toast.error(t(locale, 'contacts.toast.importFailed', {
        message: error instanceof Error ? error.message : String(error),
      }))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="cnt-modal-mask" data-testid="contacts-import-wizard">
      <div className="cnt-modal">
        <div className="cnt-modal-head">
          <FileUp size={16} />
          {t(locale, 'contacts.import.title')}
          <button type="button" className="btn btn-ghost btn-sm cnt-modal-close" onClick={onClose}>
            {t(locale, 'action.close')}
          </button>
        </div>
        <div className="cnt-modal-body">
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            {STEP_KEYS.map((key, index) => {
              const active = STEP_KEYS[STEP_KEYS.indexOf(step as typeof STEP_KEYS[number])] === key
              return (
                <span
                  key={key}
                  className={`cnt-filter-chip${active ? ' on' : ''}`}
                >
                  {index + 1}. {t(locale, key)}
                </span>
              )
            })}
          </div>

          {step === 'file' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10, alignItems: 'flex-start' }}>
              <button
                type="button"
                className="btn btn-primary"
                data-testid="contacts-import-pick"
                disabled={busy}
                onClick={() => void chooseFile()}
              >
                {busy && <Loader2 size={14} className="cnt-spin" />}
                {t(locale, 'contacts.import.pickFile')}
              </button>
              {path && <span className="cnt-conn-meta">{path}</span>}
            </div>
          )}

          {(step === 'preview' || step === 'strategy') && preview && (
            <>
              <div className="cnt-result-line" data-testid="contacts-import-counts">
                {t(locale, 'contacts.import.counts', {
                  new: preview.counts.new,
                  duplicates: preview.counts.duplicates,
                  unreadable: preview.counts.unreadable,
                })}
              </div>
              <div className="cnt-import-table" data-testid="contacts-import-table">
                <div className="cnt-import-row header">
                  <span>{t(locale, 'contacts.form.name')}</span>
                  <span>{t(locale, 'contacts.emails')}</span>
                  <span />
                </div>
                {preview.preview.map((row, index) => (
                  <div className="cnt-import-row" key={`${row.email}-${index}`}>
                    <span className="cnt-import-name">{row.name || row.email}</span>
                    <span className="cnt-import-emails">{row.emails.join('、')}</span>
                    <span>
                      {row.conflict ? (
                        <span className="cnt-badge conflict">{t(locale, 'contacts.import.markConflict')}</span>
                      ) : (
                        <span className="cnt-badge suggestion">{t(locale, 'contacts.import.markNew')}</span>
                      )}
                    </span>
                  </div>
                ))}
              </div>
              {step === 'strategy' && (
                <>
                  <div className="cnt-strategy" data-testid="contacts-import-strategies">
                    {(['merge', 'new', 'copy'] as const).map((value) => (
                      <label
                        key={value}
                        className={`cnt-strategy-option${strategy === value ? ' on' : ''}`}
                      >
                        <input
                          type="radio"
                          name="cnt-import-strategy"
                          checked={strategy === value}
                          onChange={() => setStrategy(value)}
                        />
                        <span>{t(locale, `contacts.import.strategy.${value}`)}</span>
                      </label>
                    ))}
                  </div>
                  {accounts.length > 1 && (
                    <label className="cnt-conn-label" style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                      {t(locale, 'contacts.import.account')}
                      <select value={accountId} onChange={(event) => setAccountId(Number(event.target.value))}>
                        <option value={0}>—</option>
                        {accounts.map((account) => (
                          <option key={account.id} value={account.id}>{account.email}</option>
                        ))}
                      </select>
                    </label>
                  )}
                </>
              )}
            </>
          )}

          {step === 'result' && result && (
            <div className="cnt-result-line" data-testid="contacts-import-result">
              {t(locale, 'contacts.import.result', {
                imported: result.imported,
                merged: result.merged,
                copied: result.copied,
                skipped: result.skipped,
                unreadable: result.unreadable,
              })}
            </div>
          )}
        </div>
        <div className="cnt-modal-foot">
          {step === 'preview' && (
            <>
              <button type="button" className="btn btn-ghost" onClick={() => setStep('file')}>
                {t(locale, 'action.back')}
              </button>
              <button type="button" className="btn btn-primary" onClick={() => setStep('strategy')}>
                {t(locale, 'action.next')}
              </button>
            </>
          )}
          {step === 'strategy' && (
            <>
              <button type="button" className="btn btn-ghost" onClick={() => setStep('preview')}>
                {t(locale, 'action.back')}
              </button>
              <button type="button" className="btn btn-primary" data-testid="contacts-import-run" disabled={busy} onClick={() => void run()}>
                {busy && <Loader2 size={14} className="cnt-spin" />}
                {t(locale, 'contacts.import.run')}
              </button>
            </>
          )}
          {(step === 'file' || step === 'result') && (
            <button type="button" className="btn btn-primary" onClick={onClose}>
              {step === 'result' ? t(locale, 'action.close') : t(locale, 'action.cancel')}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

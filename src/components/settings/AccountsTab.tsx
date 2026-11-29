/**
 * 设置 → 账户：账户卡片列表、「添加账户」、「从其他邮件应用导入…」（B6）
 * 与 W4-D 的 Profile 管理区（列表/新建/编辑/删除，走 profile/*）。
 */
import { useCallback, useEffect, useState } from 'react'
import { FolderInput, Pencil, Plus, Tag, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { t } from '../../lib/i18n'
import * as api from '../../lib/rpc'
import { useMail } from '../../stores/mail'
import { useUI } from '../../stores/ui'
import { ACCOUNT_COLOR_PALETTE } from './AccountCard'
import { AccountCard } from './AccountCard'
import { SnippetsSection } from './SnippetsSection'
import { ImportWizard } from '../import/ImportWizard'
import type { MailProfileInfo } from '../../lib/rpc'

/** Profile 编辑草稿（id 缺省 = 新建） */
interface ProfileDraft {
  id?: string
  name: string
  color: string
  accountIds: number[]
}

function ProfilesSection() {
  const locale = useUI((state) => state.locale)
  const mail = useMail()
  const [profiles, setProfiles] = useState<MailProfileInfo[] | null>(null)
  const [draft, setDraft] = useState<ProfileDraft | null>(null)
  const [busy, setBusy] = useState(false)

  const reload = useCallback(() => {
    // legacy 引擎没有 profile/*（-32004）：整个管理区隐藏。
    api
      .profileList()
      .then((result) => setProfiles(result.profiles))
      .catch(() => setProfiles(null))
  }, [])

  useEffect(() => {
    reload()
  }, [reload])

  if (profiles === null) return null

  const saveDraft = async () => {
    if (!draft) return
    const name = draft.name.trim()
    if (!name) {
      toast.error(t(locale, 'acct.profileName'))
      return
    }
    setBusy(true)
    try {
      await api.profileSave({
        id: draft.id,
        name,
        color: draft.color,
        accountIds: draft.accountIds,
      })
      toast.success(t(locale, 'acct.profileSaved'))
      setDraft(null)
      reload()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const removeProfile = async (id: string) => {
    try {
      await api.profileDelete(id)
      toast.success(t(locale, 'acct.profileDeleted'))
      reload()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    }
  }

  return (
    <div className="account-card" style={{ display: 'block' }} data-test="profile-section">
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
        <Tag size={15} style={{ color: 'var(--accent)' }} />
        <span className="acct-title">{t(locale, 'acct.profileTitle')}</span>
        <span className="grow" />
        <button
          className="btn btn-sm"
          data-test="profile-new"
          onClick={() => setDraft({ name: '', color: ACCOUNT_COLOR_PALETTE[0], accountIds: [] })}
        >
          <Plus size={13} /> {t(locale, 'acct.profileNew')}
        </button>
      </div>

      {draft && (
        <div style={{ padding: '10px 12px', borderRadius: 10, border: '1px solid var(--border)', marginBottom: 10 }}>
          <div className="field" style={{ marginTop: 0 }}>
            <span className="field-label">{t(locale, 'acct.profileName')}</span>
            <input
              className="input"
              data-test="profile-name"
              value={draft.name}
              maxLength={48}
              placeholder="Work / Home"
              onChange={(event) => setDraft({ ...draft, name: event.target.value })}
            />
          </div>
          <div className="field">
            <span className="field-label">{t(locale, 'acct.profileColor')}</span>
            <div className="swatches" data-test="profile-colors">
              {ACCOUNT_COLOR_PALETTE.map((color) => (
                <button
                  key={color}
                  type="button"
                  className={`swatch${draft.color === color ? ' active' : ''}`}
                  data-test={`profile-color-${color}`}
                  title={color}
                  style={{ background: color }}
                  onClick={() => setDraft({ ...draft, color })}
                />
              ))}
            </div>
          </div>
          <div className="field">
            <span className="field-label">{t(locale, 'acct.profileAccounts')}</span>
            {mail.accounts.length === 0 ? (
              <span className="hint">{t(locale, 'app.noAccountDesc')}</span>
            ) : (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
                {mail.accounts.map((account) => (
                  <label key={account.id} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5 }}>
                    <input
                      type="checkbox"
                      data-test={`profile-acct-${account.id}`}
                      checked={draft.accountIds.includes(account.id)}
                      onChange={(event) =>
                        setDraft({
                          ...draft,
                          accountIds: event.target.checked
                            ? [...draft.accountIds, account.id]
                            : draft.accountIds.filter((id) => id !== account.id),
                        })
                      }
                    />
                    {account.displayName || account.email}
                  </label>
                ))}
              </div>
            )}
            {/* core 语义：一个账户至多属于一个 Profile，勾选会把账户从其它 Profile 挪过来 */}
            <span className="hint">{t(locale, 'acct.profileAssign')}</span>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button className="btn btn-primary btn-sm" data-test="profile-save" disabled={busy} onClick={() => void saveDraft()}>
              {t(locale, 'action.save')}
            </button>
            <button className="btn btn-sm" data-test="profile-cancel" onClick={() => setDraft(null)}>
              {t(locale, 'action.cancel')}
            </button>
          </div>
        </div>
      )}

      {profiles.length === 0 && !draft && (
        <div className="hint" data-test="profile-empty">
          {t(locale, 'acct.profileEmpty')}
        </div>
      )}
      {profiles.map((profile) => (
        <div
          key={profile.id}
          className="field-row"
          data-test={`profile-row-${profile.id}`}
          style={{ alignItems: 'center', gap: 10, padding: '6px 2px' }}
        >
          <span
            style={{ width: 12, height: 12, borderRadius: '50%', background: profile.color, flex: 'none' }}
            title={profile.color}
          />
          <span style={{ fontWeight: 600, fontSize: 13 }}>{profile.name}</span>
          <span className="hint">{profile.accountIds.length}</span>
          <span className="grow" />
          <button
            className="icon-btn"
            data-test={`profile-edit-${profile.id}`}
            title={t(locale, 'acct.profileEdit')}
            onClick={() =>
              setDraft({
                id: profile.id,
                name: profile.name,
                color: profile.color,
                accountIds: [...profile.accountIds],
              })
            }
          >
            <Pencil size={14} />
          </button>
          <button
            className="icon-btn"
            data-test={`profile-delete-${profile.id}`}
            title={t(locale, 'acct.profileDelete')}
            style={{ color: 'var(--red)' }}
            onClick={() => void removeProfile(profile.id)}
          >
            <Trash2 size={14} />
          </button>
        </div>
      ))}
    </div>
  )
}

export function AccountsTab() {
  const locale = useUI((state) => state.locale)
  const openDialog = useUI((state) => state.openDialog)
  const mail = useMail()
  const [importOpen, setImportOpen] = useState(false)

  return (
    <>
      {mail.accounts.length === 0 && (
        <div className="hint" style={{ marginBottom: 12 }}>
          {t(locale, 'app.noAccountDesc')}
        </div>
      )}
      {mail.accounts.map((account) => (
        <AccountCard key={account.id} account={account} />
      ))}
      <button className="btn btn-primary" style={{ marginTop: 6 }} onClick={() => openDialog('wizard')}>
        <Plus size={14} /> {t(locale, 'settings.addAccount')}
      </button>
      <button
        className="btn"
        style={{ marginTop: 6, marginLeft: 8 }}
        data-test="import-entry"
        onClick={() => setImportOpen(true)}
      >
        <FolderInput size={14} /> {t(locale, 'settings.importTitle')}
      </button>
      {importOpen && <ImportWizard accounts={mail.accounts} onClose={() => setImportOpen(false)} />}
      <ProfilesSection />
      <SnippetsSection />
    </>
  )
}

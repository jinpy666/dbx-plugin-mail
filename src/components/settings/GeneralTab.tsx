/**
 * 设置 → 通用：外观、语言、密度、工作区、Profile 与阅读行为开关。
 */
import { Plus, Trash2 } from 'lucide-react'
import { t } from '../../lib/i18n'
import { LOCALES } from '../../lib/i18n'
import type { Settings } from '../../lib/rpc'
import { useMail } from '../../stores/mail'
import { useUI } from '../../stores/ui'
import { Toggle, useSaveSettings } from './shared'

export function GeneralTab() {
  const locale = useUI((state) => state.locale)
  const workspaceMode = useUI((state) => state.workspaceMode)
  const setWorkspaceMode = useUI((state) => state.setWorkspaceMode)
  const profiles = useUI((state) => state.profiles)
  const activeProfileId = useUI((state) => state.activeProfileId)
  const setActiveProfile = useUI((state) => state.setActiveProfile)
  const addProfile = useUI((state) => state.addProfile)
  const updateProfile = useUI((state) => state.updateProfile)
  const removeProfile = useUI((state) => state.removeProfile)
  const mail = useMail()
  const settings = mail.settings
  const save = useSaveSettings()
  const currentProfile = profiles.find((item) => item.id === activeProfileId)

  return (
    <>
      <div className="setting-row">
        <div className="setting-main">
          <div className="setting-name">{t(locale, 'settings.theme')}</div>
        </div>
        <div className="setting-control">
          <div className="seg">
            {(['system', 'light', 'dark'] as const).map((value) => (
              <button
                key={value}
                className={`seg-btn ${settings.theme === value ? 'active' : ''}`}
                onClick={() => void save({ theme: value })}
              >
                {t(locale, `settings.theme.${value}`)}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="setting-row">
        <div className="setting-main">
          <div className="setting-name">{t(locale, 'settings.language')}</div>
        </div>
        <div className="setting-control">
          <select
            className="select"
            value={settings.locale}
            onChange={(event) => void save({ locale: event.target.value as Settings['locale'] })}
          >
            {LOCALES.map((item) => (
              <option key={item.key} value={item.key}>
                {item.label}
              </option>
            ))}
          </select>
        </div>
      </div>

      <div className="setting-row">
        <div className="setting-main">
          <div className="setting-name">{t(locale, 'settings.density')}</div>
        </div>
        <div className="setting-control">
          <div className="seg">
            {(['comfortable', 'compact'] as const).map((value) => (
              <button
                key={value}
                className={`seg-btn ${settings.density === value ? 'active' : ''}`}
                onClick={() => void save({ density: value })}
              >
                {t(locale, `settings.density.${value}`)}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="setting-row">
        <div className="setting-main">
          <div className="setting-name">{t(locale, 'settings.workspace')}</div>
          <div className="setting-desc">{t(locale, 'settings.workspaceHint')}</div>
        </div>
        <div className="setting-control">
          <div className="seg">
            {(['full', 'minimal'] as const).map((mode) => (
              <button
                key={mode}
                className={`seg-btn ${workspaceMode === mode ? 'active' : ''}`}
                onClick={() => setWorkspaceMode(mode)}
              >
                {t(locale, `workspace.${mode}`)}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="setting-block">
        <div className="setting-block-head">
          <div>
            <div className="setting-name">{t(locale, 'settings.profile')}</div>
            <div className="setting-desc">{t(locale, 'settings.profileHint')}</div>
          </div>
          <button
            className="btn btn-sm"
            onClick={() => addProfile(mail.accounts.map((account) => account.id))}
          >
            <Plus size={12} /> {t(locale, 'profile.add')}
          </button>
        </div>
        <div className="profile-list">
          {profiles.map((profile, index) => {
            const active = profile.id === activeProfileId
            const label =
              profile.name ||
              t(
                locale,
                profile.id === 'default' ? 'profile.default' : 'profile.defaultName',
                { index: index + 1 },
              )
            return (
              <div className={`profile-item ${active ? 'active' : ''}`} key={profile.id}>
                <button
                  className="profile-pick"
                  onClick={() => setActiveProfile(profile.id)}
                  aria-pressed={active}
                >
                  <span className="profile-dot" style={{ background: profile.color }} />
                  <span className="grow">{label}</span>
                  <span className="profile-count">
                    {profile.accountIds.length
                      ? t(locale, 'profile.count', { count: profile.accountIds.length })
                      : t(locale, 'profile.allAccounts')}
                  </span>
                </button>
                {profile.id !== 'default' && (
                  <button
                    className="icon-btn"
                    title={t(locale, 'profile.delete')}
                    onClick={() => removeProfile(profile.id)}
                  >
                    <Trash2 size={13} />
                  </button>
                )}
              </div>
            )
          })}
        </div>
        {currentProfile && mail.accounts.length > 0 && (
          <div className="profile-accounts">
            <div className="setting-desc">{t(locale, 'profile.accountsLabel')}</div>
            {mail.accounts.map((account) => {
              const all = mail.accounts.map((item) => item.id)
              const selected =
                currentProfile.accountIds.length === 0
                  ? all
                  : currentProfile.accountIds
              const checked = selected.includes(account.id)
              return (
                <label className="profile-account" key={account.id}>
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={(event) => {
                      const next = event.target.checked
                        ? Array.from(new Set([...selected, account.id]))
                        : selected.filter((id) => id !== account.id)
                      // accountIds 为空表示「全部账户」，所以不允许把最后一个也取消
                      if (next.length === 0) return
                      updateProfile(currentProfile.id, {
                        accountIds: next.length === all.length ? [] : next,
                      })
                    }}
                  />
                  <span className="acct-dot" style={{ background: account.color }} />
                  <span>{account.email}</span>
                </label>
              )
            })}
          </div>
        )}
      </div>

      <Toggle
        label={t(locale, 'settings.remoteImages')}
        hint={t(locale, 'settings.remoteImagesHint')}
        value={settings.remoteImages}
        onChange={(value) => void save({ remoteImages: value })}
      />
      <Toggle
        label={t(locale, 'settings.markRead')}
        hint={t(locale, 'settings.markReadHint')}
        value={settings.markReadOnOpen}
        onChange={(value) => void save({ markReadOnOpen: value })}
      />

      <div className="setting-row">
        <div className="setting-main">
          <div className="setting-name">{t(locale, 'settings.pageSize')}</div>
        </div>
        <div className="setting-control">
          <input
            className="input"
            type="number"
            min={20}
            max={300}
            value={settings.pageSize}
            onChange={(event) => void save({ pageSize: Number(event.target.value) || 60 })}
          />
        </div>
      </div>

      <div className="setting-row">
        <div className="setting-main">
          <div className="setting-name">{t(locale, 'settings.previewLines')}</div>
          <div className="setting-desc">{t(locale, 'settings.previewLinesHint')}</div>
        </div>
        <div className="setting-control">
          <select
            className="select"
            value={settings.previewLines}
            onChange={(event) => void save({ previewLines: Number(event.target.value) })}
          >
            {[0, 1, 2, 3].map((count) => (
              <option key={count} value={count}>
                {count}
              </option>
            ))}
          </select>
        </div>
      </div>

      <Toggle
        label={t(locale, 'settings.showAvatars')}
        hint={t(locale, 'settings.showAvatarsHint')}
        value={settings.showAvatars}
        onChange={(value) => void save({ showAvatars: value })}
      />

      <Toggle
        label={t(locale, 'settings.groupByDate')}
        hint={t(locale, 'settings.groupByDateHint')}
        value={settings.groupMailByDate}
        onChange={(value) => void save({ groupMailByDate: value })}
      />
    </>
  )
}

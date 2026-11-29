/**
 * 设置 → 账户：单个账户卡片。
 *
 * 展示账户身份与错误，编辑签名（失焦保存），Graph 账户可重新授权；
 * 折叠面板含账户级同步/存储设置（legacy 引擎无接口时整块隐藏）与
 * 文件夹的显示/同步勾选（乐观更新，失败回滚）。
 */
import { useEffect, useState } from 'react'
import { Check, ChevronRight, Folder, Loader2, RefreshCw, ShieldCheck, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { t } from '../../lib/i18n'
import { displayName } from '../../lib/format'
import * as api from '../../lib/rpc'
import {
  accountNetwork,
  accountNetworkCheck,
  accountNetworkSet,
  type AccountNetworkSettings,
  type AccountProxyShape,
} from '../../lib/rpc/account'
import type { Account, AccountSettings, Mailbox } from '../../lib/rpc'
import { useMail } from '../../stores/mail'
import { useUI } from '../../stores/ui'
import { AutoReplySection } from './AutoReplySection'
import { FolderRolesSection } from './FolderRolesSection'
import { IdentitySection } from './IdentitySection'
import { Toggle } from './shared'

/** W4-D：账户/Profile 色板（与 stores/ui.ts 的 PROFILE_COLORS 同源；ui.ts 不归本批次）。 */
export const ACCOUNT_COLOR_PALETTE = [
  '#3584e4',
  '#2ec27e',
  '#9141ac',
  '#e01b24',
  '#e5a50a',
  '#2190a4',
  '#c061cb',
  '#e8660c',
]

export function AccountCard({ account }: { account: Account }) {
  const locale = useUI((state) => state.locale)
  const updateAccount = useMail((state) => state.updateAccount)
  const removeAccount = useMail((state) => state.removeAccount)
  const sync = useMail((state) => state.sync)
  const [signature, setSignature] = useState(account.signature)
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [reauthBusy, setReauthBusy] = useState(false)
  const [syncSettings, setSyncSettings] = useState<AccountSettings | null>(null)
  const [syncOpen, setSyncOpen] = useState(false)
  const [syncBusy, setSyncBusy] = useState(false)
  const [accountFolders, setAccountFolders] = useState<Mailbox[] | null>(null)
  const [foldersOpen, setFoldersOpen] = useState(false)
  const [foldersBusy, setFoldersBusy] = useState(false)
  const isGraph = account.provider === 'graph'

  const loadFolders = async () => {
    const { items } = await api.mailboxList({ accountId: account.id, includeHidden: true })
    setAccountFolders(items.filter((box) => box.accountId === account.id))
  }

  const mailboxLabel = (box: Mailbox) => {
    const keys: Record<string, string> = {
      inbox: 'nav.inbox',
      sent: 'nav.sent',
      drafts: 'nav.drafts',
      archive: 'nav.archive',
      junk: 'nav.junk',
      trash: 'nav.trash',
    }
    return keys[box.role] ? t(locale, keys[box.role]) : box.name
  }

  const toggleFolderState = async (box: Mailbox, kind: 'hidden' | 'synced') => {
    if (foldersBusy) return
    setFoldersBusy(true)
    // 未设置过的文件夹按默认值理解：hidden=false、synced=true。
    const current = kind === 'hidden' ? Boolean(box.hidden) : box.synced !== false
    const next = !current
    // 先乐观更新，避免受控复选框在 RPC 往返期间被用户/自动化再点一次。
    setAccountFolders((items) =>
      items
        ? items.map((item) =>
            item.id === box.id ? { ...item, [kind]: next } : item,
          )
        : items,
    )
    try {
      if (kind === 'hidden') {
        await api.setFolderHidden(box.id, next)
      } else {
        await api.setFolderSynced(box.id, next)
      }
      await loadFolders()
      await useMail.getState().reloadMeta()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
      await loadFolders().catch(() => undefined)
    } finally {
      setFoldersBusy(false)
    }
  }

  const alwaysShown = (box: Mailbox) =>
    ['inbox', 'sent', 'drafts', 'archive', 'junk', 'trash'].includes(box.role)
  const alwaysSynced = (box: Mailbox) => ['inbox', 'sent', 'drafts'].includes(box.role)

  // 账户级同步/存储设置：legacy 引擎没有该接口，加载失败就整块隐藏。
  useEffect(() => {
    let alive = true
    api
      .accountSettings(account.id)
      .then(({ settings }) => {
        if (alive) setSyncSettings(settings)
      })
      .catch(() => {
        if (alive) setSyncSettings(null)
      })
    return () => {
      alive = false
    }
  }, [account.id])

  const saveSync = async (patch: Partial<AccountSettings>) => {
    if (!syncSettings) return
    const previous = syncSettings
    setSyncSettings({ ...syncSettings, ...patch })
    setSyncBusy(true)
    try {
      const { settings } = await api.accountSettingsSet(account.id, patch)
      setSyncSettings(settings)
    } catch (error) {
      setSyncSettings(previous)
      toast.error(
        t(locale, 'settings.saveFailed', {
          message: error instanceof Error ? error.message : String(error),
        }),
      )
    } finally {
      setSyncBusy(false)
    }
  }

  useEffect(() => {
    setSignature(account.signature)
  }, [account.signature])

  const persist = async () => {
    if (signature === account.signature) return
    setBusy(true)
    try {
      const base = {
        id: account.id,
        email: account.email,
        displayName: account.displayName,
        username: account.username,
        signature,
        syncEnabled: account.syncEnabled,
        syncInterval: account.syncInterval,
      }
      await updateAccount(
        isGraph
          ? {
              ...base,
              provider: 'graph',
              tenantId: account.tenantId,
              clientId: account.clientId,
              // App-only 账户：漏传会被后端清空 user_id，令牌从此打到 /me 而失败
              userId: account.userId,
            }
          : {
              ...base,
              imapHost: account.imapHost,
              imapPort: account.imapPort,
              imapSecurity: account.imapSecurity,
              smtpHost: account.smtpHost,
              smtpPort: account.smtpPort,
              smtpSecurity: account.smtpSecurity,
            },
      )
      toast.success(t(locale, 'settings.accountSaved'))
    } catch (error) {
      toast.error(t(locale, 'settings.saveFailed', { message: error instanceof Error ? error.message : String(error) }))
    } finally {
      setBusy(false)
    }
  }

  /** W4-D：账户标记色（account/color；成功后重载元数据让侧栏徽标同步）。 */
  const applyColor = async (color: string) => {
    if (account.color.toUpperCase() === color) return
    try {
      await api.accountColor(account.id, color)
      await useMail.getState().reloadMeta()
      toast.success(t(locale, 'acct.colorSaved'))
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    }
  }

  /** Graph 重新授权：重走浏览器授权 → 认领新 refresh_token */
  const reauthorize = async () => {
    if (reauthBusy) return
    setReauthBusy(true)
    try {
      const begin = await api.oauthBegin(account.tenantId || 'common', account.clientId, undefined, account.id)
      window.open(begin.authorizeUrl, '_blank', 'noopener')
      toast.info(t(locale, 'settings.reauthOpened'))
      const deadline = Date.now() + 5 * 60 * 1000
      let status = await api.oauthStatus(begin.state)
      while (status.status === 'pending' && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 2000))
        status = await api.oauthStatus(begin.state)
      }
      if (status.status !== 'done') {
        toast.error(
          status.status === 'failed'
            ? `${t(locale, 'wizard.authFailed')}：${status.error}`
            : t(locale, 'wizard.authExpired'),
        )
        return
      }
      await updateAccount({
        id: account.id,
        email: account.email,
        displayName: account.displayName,
        username: account.username,
        provider: 'graph',
        tenantId: account.tenantId,
        clientId: account.clientId,
        signature,
        syncEnabled: account.syncEnabled,
        syncInterval: account.syncInterval,
        oauthState: begin.state,
      })
      toast.success(t(locale, 'settings.reauthOk'))
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    } finally {
      setReauthBusy(false)
    }
  }

  return (
    <div className="account-card" style={{ display: 'block' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
        <span className="addr-avatar" style={{ background: account.color }}>
          {displayName(account.displayName, account.email).slice(0, 2).toUpperCase()}
        </span>
        <div className="grow">
          <div className="acct-title">{displayName(account.displayName, account.email)}</div>
          <div className="acct-sub">
            {account.email} ·{' '}
            {isGraph
              ? `Graph OAuth2 · ${account.tenantId || 'common'}`
              : `${account.imapHost}:${account.imapPort} · ${account.smtpHost}:${account.smtpPort}`}
          </div>
          {account.lastError && (
            <div className="acct-sub" style={{ color: 'var(--red)' }}>
              {t(locale, 'settings.lastError')}: {account.lastError}
            </div>
          )}
        </div>
        {isGraph && (
          <button
            className="icon-btn"
            title={t(locale, 'settings.reauth')}
            disabled={reauthBusy}
            onClick={() => void reauthorize()}
          >
            {reauthBusy ? <Loader2 size={15} className="spin" /> : <ShieldCheck size={15} />}
          </button>
        )}
        <button className="icon-btn" title={t(locale, 'settings.syncNow')} onClick={() => void sync()}>
          <RefreshCw size={15} />
        </button>
        <button
          className="icon-btn"
          title={t(locale, 'settings.removeAccount')}
          style={{ color: confirming ? 'var(--red)' : undefined }}
          onClick={async () => {
            if (!confirming) {
              setConfirming(true)
              window.setTimeout(() => setConfirming(false), 4000)
              return
            }
            await removeAccount(account.id)
            toast.success(t(locale, 'toast.deleted'))
          }}
        >
          {confirming ? <Check size={15} /> : <Trash2 size={15} />}
        </button>
      </div>

      {confirming && (
        <div className="hint" style={{ color: 'var(--red)', marginTop: 8 }}>
          {t(locale, 'settings.removeDesc')}
        </div>
      )}

      {/* W4-D：账户标记颜色（预设色板 → account/color） */}
      <div className="field" style={{ marginTop: 10, marginBottom: 0 }}>
        <span className="field-label">{t(locale, 'acct.colorTitle')}</span>
        <div className="swatches" data-test={`acct-colors-${account.id}`}>
          {ACCOUNT_COLOR_PALETTE.map((color) => (
            <button
              key={color}
              type="button"
              className={`swatch${account.color.toUpperCase() === color ? ' active' : ''}`}
              data-test={`acct-color-${color}`}
              title={color}
              style={{ background: color }}
              onClick={() => void applyColor(color)}
            />
          ))}
        </div>
      </div>

      <div className="field" style={{ marginTop: 12, marginBottom: 0 }}>
        <span className="field-label">{t(locale, 'settings.signature')}</span>
        <textarea
          className="input"
          value={signature}
          placeholder={t(locale, 'settings.signatureHint')}
          onChange={(event) => setSignature(event.target.value)}
          onBlur={() => void persist()}
        />
      </div>
      {syncSettings && (
        <div className="acct-sync">
          <button className="acct-sync-head" onClick={() => setSyncOpen(!syncOpen)}>
            <ChevronRight size={13} className={syncOpen ? 'rot' : ''} />
            <span>{t(locale, 'settings.accountSync')}</span>
            {syncBusy && <Loader2 size={11} className="spin" />}
          </button>
          {syncOpen && (
            <div className="acct-sync-body">
              <label className="acct-set-row">
                <span>{t(locale, 'settings.mailHistory')}</span>
                <select
                  className="select"
                  value={syncSettings.mailHistory}
                  onChange={(event) =>
                    void saveSync({ mailHistory: event.target.value as AccountSettings['mailHistory'] })
                  }
                >
                  {(['oneMonth', 'threeMonths', 'sixMonths', 'oneYear', 'all'] as const).map((value) => (
                    <option key={value} value={value}>
                      {t(locale, `settings.history.${value}`)}
                    </option>
                  ))}
                </select>
              </label>

              <label className="acct-set-row">
                <span>{t(locale, 'settings.downloadPolicy')}</span>
                <select
                  className="select"
                  value={syncSettings.downloadPolicy}
                  onChange={(event) =>
                    void saveSync({
                      downloadPolicy: event.target.value as AccountSettings['downloadPolicy'],
                    })
                  }
                >
                  {(['headers', 'messages', 'everything'] as const).map((value) => (
                    <option key={value} value={value}>
                      {t(locale, `settings.download.${value}`)}
                    </option>
                  ))}
                </select>
              </label>

              <label className="acct-set-row">
                <span>{t(locale, 'settings.checkInterval')}</span>
                <select
                  className="select"
                  value={syncSettings.checkInterval}
                  onChange={(event) => void saveSync({ checkInterval: event.target.value })}
                >
                  <option value="app">{t(locale, 'settings.interval.app')}</option>
                  <option value="manual">{t(locale, 'settings.interval.manual')}</option>
                  {[5, 15, 30, 60].map((minutes) => (
                    <option key={minutes} value={`minutes:${minutes}`}>
                      {t(locale, 'settings.interval.minutes', { count: minutes })}
                    </option>
                  ))}
                </select>
              </label>

              <Toggle
                label={t(locale, 'settings.push')}
                value={syncSettings.push}
                onChange={(value) => void saveSync({ push: value })}
              />

              <label className="acct-set-row">
                <span>{t(locale, 'settings.sentCopy')}</span>
                <select
                  className="select"
                  value={syncSettings.sentCopyPolicy}
                  onChange={(event) =>
                    void saveSync({
                      sentCopyPolicy: event.target.value as AccountSettings['sentCopyPolicy'],
                    })
                  }
                >
                  {(['auto', 'server', 'client'] as const).map((value) => (
                    <option key={value} value={value}>
                      {t(locale, `settings.sentCopy.${value}`)}
                    </option>
                  ))}
                </select>
              </label>

              <label className="acct-set-row">
                <span>{t(locale, 'settings.messageFormat')}</span>
                <select
                  className="select"
                  value={syncSettings.messageFormat}
                  onChange={(event) =>
                    void saveSync({
                      messageFormat: event.target.value as AccountSettings['messageFormat'],
                    })
                  }
                >
                  {(['formatted', 'plainText'] as const).map((value) => (
                    <option key={value} value={value}>
                      {t(locale, `settings.format.${value}`)}
                    </option>
                  ))}
                </select>
              </label>

              {!isGraph && (
                <Toggle
                  label={t(locale, 'settings.subscribedOnly')}
                  value={syncSettings.subscribedFoldersOnly}
                  onChange={(value) => void saveSync({ subscribedFoldersOnly: value })}
                />
              )}

              <Toggle
                label={t(locale, 'settings.readReceipts')}
                value={syncSettings.requestReadReceipts}
                onChange={(value) => void saveSync({ requestReadReceipts: value })}
              />
            </div>
          )}
        </div>
      )}

      <NetworkSection accountId={account.id} />
      <FolderRolesSection accountId={account.id} />
      <AutoReplySection accountId={account.id} />

      <div className="acct-sync">
        <button
          className="acct-sync-head"
          onClick={() => {
            if (!foldersOpen) void loadFolders()
            setFoldersOpen(!foldersOpen)
          }}
        >
          <ChevronRight size={13} className={foldersOpen ? 'rot' : ''} />
          <Folder size={13} />
          <span>{t(locale, 'settings.folders')}</span>
          {foldersBusy && <Loader2 size={11} className="spin" />}
        </button>
        {foldersOpen && accountFolders && (
          <div className="acct-folder-list">
            <div className="acct-folder-head">
              <span />
              <span>{t(locale, 'settings.folderShow')}</span>
              {!isGraph && <span>{t(locale, 'settings.folderSync')}</span>}
            </div>
            {accountFolders.map((box) => (
              <div className="acct-folder-row" key={box.id}>
                <span className="acct-folder-name" title={box.name}>
                  {mailboxLabel(box)}
                </span>
                <label className="acct-folder-check">
                  <input
                    type="checkbox"
                    checked={!box.hidden}
                    disabled={foldersBusy || alwaysShown(box)}
                    onChange={() => void toggleFolderState(box, 'hidden')}
                  />
                </label>
                {!isGraph && (
                  <label className="acct-folder-check">
                    <input
                      type="checkbox"
                      checked={box.synced !== false}
                      disabled={foldersBusy || alwaysSynced(box)}
                      onChange={() => void toggleFolderState(box, 'synced')}
                    />
                  </label>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {busy && (
        <div className="hint" style={{ marginTop: 4 }}>
          <Loader2 size={11} className="spin" /> {t(locale, 'composer.saving')}
        </div>
      )}

      <IdentitySection account={account} />
    </div>
  )
}

/** 账户的「网络」折叠区：服务器超时与代理（B6，core account_network）。 */
function NetworkSection({ accountId }: { accountId: number }) {
  const locale = useUI((state) => state.locale)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [network, setNetwork] = useState<AccountNetworkSettings | null>(null)
  const [password, setPassword] = useState('')
  const [checkText, setCheckText] = useState('')

  const load = async () => {
    try {
      const { settings } = await accountNetwork(accountId)
      setNetwork(settings)
    } catch {
      setNetwork(null)
    }
  }

  const save = async (patch: Partial<AccountNetworkSettings>) => {
    if (!network) return
    const previous = network
    setNetwork({ ...network, ...patch })
    setBusy(true)
    try {
      // 密码只在填写时发送；清空输入框不改动已存密码。
      const { settings } = await accountNetworkSet(
        accountId,
        patch,
        password || undefined,
      )
      setNetwork(settings)
      setPassword('')
    } catch (error) {
      setNetwork(previous)
      toast.error(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const test = async () => {
    setBusy(true)
    try {
      const result = await accountNetworkCheck(accountId)
      setCheckText(
        result.status === 'answered'
          ? `${t(locale, 'settings.networkCheckAnswered')} · ${result.host ?? ''}`
          : `${t(locale, 'settings.networkCheckFailed')}${result.error ? ` · ${result.error}` : ''}`,
      )
    } catch (error) {
      setCheckText(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const proxyUse: 'app' | 'direct' | 'own' = network?.proxy.use ?? 'app'
  const own = network?.proxy.use === 'own' ? network.proxy : null

  return (
    <div className="acct-sync">
      <button
        className="acct-sync-head"
        onClick={() => {
          if (!open) void load()
          setOpen(!open)
        }}
        data-test="network-fold"
      >
        <ChevronRight size={13} className={open ? 'rot' : ''} />
        <span>{t(locale, 'settings.accountNetwork')}</span>
        {busy && <Loader2 size={11} className="spin" />}
      </button>
      {open && network && (
        <div className="acct-sync-body">
          <div className="hint">{t(locale, 'settings.accountNetworkHint')}</div>
          <label className="acct-set-row">
            <span>{t(locale, 'settings.serverTimeout')}</span>
            <select
              className="select"
              data-test="network-timeout"
              value={String(network.serverTimeoutSeconds ?? '')}
              onChange={(event) =>
                void save({
                  serverTimeoutSeconds: event.target.value
                    ? Number(event.target.value)
                    : null,
                })
              }
            >
              <option value="">{t(locale, 'settings.serverTimeoutHint')}</option>
              {[30, 60, 120, 300].map((seconds) => (
                <option key={seconds} value={String(seconds)}>
                  {seconds}
                </option>
              ))}
            </select>
          </label>
          <label className="acct-set-row">
            <span>{t(locale, 'settings.proxyUse')}</span>
            <select
              className="select"
              data-test="network-proxy-use"
              value={proxyUse}
              onChange={(event) => {
                const use = event.target.value as AccountProxyShape['use']
                void save({
                  proxy:
                    use === 'own'
                      ? { use: 'own', kind: 'socks5', host: '', port: 1080, user: '', bypass: '' }
                      : ({ use } as AccountProxyShape),
                })
              }}
            >
              <option value="app">{t(locale, 'settings.proxyApp')}</option>
              <option value="direct">{t(locale, 'settings.proxyDirect')}</option>
              <option value="own">{t(locale, 'settings.proxyOwn')}</option>
            </select>
          </label>
          {own && (
            <>
              <label className="acct-set-row">
                <span>{t(locale, 'settings.proxyKind')}</span>
                <select
                  className="select"
                  value={own.kind}
                  onChange={(event) =>
                    void save({
                      proxy: { ...own, kind: event.target.value as 'socks5' | 'http' | 'socks4a' },
                    })
                  }
                >
                  {(['socks5', 'http', 'socks4a'] as const).map((kind) => (
                    <option key={kind} value={kind}>
                      {kind.toUpperCase()}
                    </option>
                  ))}
                </select>
              </label>
              <label className="acct-set-row">
                <span>{t(locale, 'settings.proxyHost')}</span>
                <input
                  className="input"
                  style={{ maxWidth: 200 }}
                  value={own.host}
                  onBlur={(event) =>
                    event.target.value !== own.host &&
                    void save({ proxy: { ...own, host: event.target.value } })
                  }
                />
              </label>
              <label className="acct-set-row">
                <span>{t(locale, 'settings.proxyPort')}</span>
                <input
                  className="input"
                  type="number"
                  style={{ maxWidth: 110 }}
                  value={own.port || ''}
                  onBlur={(event) =>
                    Number(event.target.value) !== own.port &&
                    void save({ proxy: { ...own, port: Number(event.target.value) || 0 } })
                  }
                />
              </label>
              <label className="acct-set-row">
                <span>{t(locale, 'settings.proxyUser')}</span>
                <input
                  className="input"
                  style={{ maxWidth: 200 }}
                  value={own.user}
                  onBlur={(event) =>
                    event.target.value !== own.user &&
                    void save({ proxy: { ...own, user: event.target.value } })
                  }
                />
              </label>
              <label className="acct-set-row">
                <span>{t(locale, 'settings.proxyPassword')}</span>
                <input
                  className="input"
                  type="password"
                  style={{ maxWidth: 200 }}
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  onBlur={() => password && void save({})}
                />
              </label>
              <label className="acct-set-row">
                <span>{t(locale, 'settings.proxyBypass')}</span>
                <input
                  className="input"
                  style={{ maxWidth: 200 }}
                  value={own.bypass}
                  onBlur={(event) =>
                    event.target.value !== own.bypass &&
                    void save({ proxy: { ...own, bypass: event.target.value } })
                  }
                />
              </label>
            </>
          )}
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <button className="btn" disabled={busy} onClick={() => void test()}>
              {t(locale, 'settings.networkCheck')}
            </button>
            {checkText && <span className="hint">{checkText}</span>}
          </div>
        </div>
      )}
    </div>
  )
}

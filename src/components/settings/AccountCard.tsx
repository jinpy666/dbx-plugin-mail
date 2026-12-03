/**
 * 设置 → 账户：单个账户卡片。
 *
 * 展示账户身份与错误，编辑签名（失焦保存），Graph 浏览器授权账户可重新授权
 * （纯后台账户改为「更新 Client Secret」）；
 * 折叠面板含账户级同步/存储设置（legacy 引擎无接口时整块隐藏）、
 * 服务器连接参数（密码账户）、账户网络设置与文件夹的显示/同步勾选
 * （乐观更新，失败回滚）。
 */
import { useEffect, useRef, useState } from 'react'
import { Check, ChevronRight, Folder, KeyRound, Loader2, RefreshCw, ShieldCheck, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { t } from '../../lib/i18n'
import { openExternalLink } from '../../lib/workbench'
import { displayName } from '../../lib/format'
import { errorHint } from '../../lib/errorHint'
import * as api from '../../lib/rpc'
import {
  accountNetwork,
  accountNetworkCheck,
  accountNetworkSet,
  accountUpdateGraphApp,
  isAppOnlyAccount,
  type AccountNetworkSettings,
  type AccountProxyShape,
} from '../../lib/rpc/account'
import type { Account, AccountSettings, Mailbox } from '../../lib/rpc'
import { useMail } from '../../stores/mail'
import { useUI } from '../../stores/ui'
import { AutoReplySection } from './AutoReplySection'
import { FolderRolesSection } from './FolderRolesSection'
import { IdentitySection } from './IdentitySection'
import { reportSettingsDirty } from './dirtyGuard'
import { InlineResultBar, Toggle } from './shared'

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
  /** Graph 纯后台（应用权限）账户：无用户登录，不能浏览器重新授权；密钥轮换走「更新 Client Secret」 */
  const isAppOnly = isAppOnlyAccount(account)
  /** POP3 账户（protocol 由引擎下发；缺省视为 imap）：仅这类账户有「服务器副本保留」 */
  const isPop3 = account.protocol === 'pop3'
  /** 服务器设置区只给密码/基本认证账户看；Graph OAuth 账户的服务器参数由授权决定 */
  const showServerSection = !isGraph && account.authType !== 'oauth2'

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
    // 纯后台账户没有用户登录，后端也会拒绝；入口已隐藏，这里再兜一层
    if (reauthBusy || isAppOnly) return
    setReauthBusy(true)
    try {
      const begin = await api.oauthBegin(account.tenantId || 'common', account.clientId, undefined, account.id)
      void openExternalLink(begin.authorizeUrl)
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
            {isAppOnly
              ? `${t(locale, 'settings.appOnlyKind')}${account.userId ? ` · ${account.userId}` : ''}`
              : isGraph
                ? `Graph OAuth2 · ${account.tenantId || 'common'}`
                : `${account.imapHost}:${account.imapPort} · ${account.smtpHost}:${account.smtpPort}`}
          </div>
          {account.lastError && (
            <div className="acct-sub" style={{ color: 'var(--red)' }}>
              {t(locale, 'settings.lastError')}: {account.lastError}
            </div>
          )}
        </div>
        {isGraph && !isAppOnly && (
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
        {/* UX-9：移除是图标按钮但危险动作要可感知——aria-label 常在，确认态补文字 */}
        <button
          className="icon-btn"
          aria-label={t(locale, 'settings.removeAccount')}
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
          {confirming && <span className="acct-remove-text">{t(locale, 'settings.removeAgain')}</span>}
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

              {isPop3 && (
                <label className="acct-set-row">
                  <span>{t(locale, 'settings.keepOnServer')}</span>
                  <select
                    className="select"
                    data-test={`acct-keep-on-server-${account.id}`}
                    value={syncSettings.keepOnServer}
                    onChange={(event) => void saveSync({ keepOnServer: event.target.value })}
                  >
                    {(['always', 'untilDeleted', '7days', '14days', '30days', 'untilDownloaded'] as const).map(
                      (value) => (
                        <option key={value} value={value}>
                          {t(locale, `settings.keep.${value}`)}
                        </option>
                      ),
                    )}
                  </select>
                </label>
              )}

              <label className="acct-set-row">
                <span>{t(locale, 'settings.checkInterval')}</span>
                <select
                  className="select"
                  value={syncSettings.checkInterval}
                  onChange={(event) => void saveSync({ checkInterval: event.target.value })}
                >
                  <option value="app">{t(locale, 'settings.interval.app')}</option>
                  <option value="manual">{t(locale, 'settings.interval.manual')}</option>
                  {[1, 5, 15, 30, 60].map((minutes) => (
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
                label={t(locale, 'settings.plainTextReplies')}
                hint={t(locale, 'settings.plainTextRepliesHint')}
                value={syncSettings.plainTextReplies}
                onChange={(value) => void saveSync({ plainTextReplies: value })}
              />

              <Toggle
                label={t(locale, 'settings.replyBelowQuote')}
                hint={t(locale, 'settings.replyBelowQuoteHint')}
                value={syncSettings.replyBelowQuote}
                onChange={(value) => void saveSync({ replyBelowQuote: value })}
              />

              <Toggle
                label={t(locale, 'settings.readReceipts')}
                value={syncSettings.requestReadReceipts}
                onChange={(value) => void saveSync({ requestReadReceipts: value })}
              />
            </div>
          )}
        </div>
      )}

      {showServerSection && <ServerSection account={account} />}
      {isAppOnly && <AppSecretSection account={account} />}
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

/** 服务器设置折叠区的表单形状；端口留字符串便于受控输入，保存时转数字。 */
interface ServerFormState {
  username: string
  incomingHost: string
  incomingPort: string
  incomingSecurity: string
  incomingLogin: string
  smtpHost: string
  smtpPort: string
  smtpSecurity: string
  smtpLogin: string
  smtpUsername: string
  smtpPassword: string
  trustedCertificatePem: string
  receiveOnly: boolean
  newPassword: string
}

const serverFormOf = (account: Account): ServerFormState => ({
  username: account.username,
  incomingHost: account.imapHost,
  incomingPort: String(account.imapPort),
  incomingSecurity: account.imapSecurity,
  incomingLogin: account.incomingLogin ?? 'automatic',
  smtpHost: account.smtpHost,
  smtpPort: String(account.smtpPort),
  smtpSecurity: account.smtpSecurity,
  smtpLogin: account.smtpLogin ?? 'automatic',
  smtpUsername: account.smtpUsername ?? '',
  smtpPassword: '',
  trustedCertificatePem: account.trustedCertificatePem ?? '',
  receiveOnly: Boolean(account.receiveOnly),
  newPassword: '',
})

/**
 * 服务器相关字段的原始签名：store 刷新（后台邮件事件 → applyBootstrap）会整体
 * 替换 account 对象，但只要这些字段的值没变就不该重置表单——否则用户编辑到一半
 * 的服务器参数会被静默清掉。色标/签名等非服务器字段同样不参与。
 */
const SERVER_SIGNATURE_FIELDS = [
  'id',
  'protocol',
  'imapHost',
  'imapPort',
  'imapSecurity',
  'incomingLogin',
  'smtpHost',
  'smtpPort',
  'smtpSecurity',
  'smtpLogin',
  'smtpUsername',
  'trustedCertificatePem',
  'receiveOnly',
  'username',
] as const

const serverSignatureOf = (account: Account): string =>
  JSON.stringify(SERVER_SIGNATURE_FIELDS.map((key) => account[key]))

/**
 * 账户的「服务器设置」折叠区：对齐上游 flectar/mail 的连接参数
 * （登录用户名、收/发服务器与登录方式、专用 SMTP 凭据、自签根证书、
 * 仅收信开关、改密码）。只挂 password/基本认证账户；Graph OAuth 账户
 * 的服务器参数由授权决定，不展示。
 * 脏字段逐项跟踪：smtpPassword/证书留空不发送，只有用户改过才按空串语义清除。
 */
function ServerSection({ account }: { account: Account }) {
  const locale = useUI((state) => state.locale)
  const updateAccount = useMail((state) => state.updateAccount)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [form, setForm] = useState<ServerFormState>(() => serverFormOf(account))
  const [dirty, setDirty] = useState<Record<string, boolean>>({})
  const [receiveOnlyError, setReceiveOnlyError] = useState('')
  const isPop3 = account.protocol === 'pop3'
  const serverSignature = serverSignatureOf(account)

  // 保存/重授权后账户对象从 store 刷新：未在编辑中的字段跟随服务端值。
  // 只在服务器相关字段签名实际变化时重置；后台刷新换对象但值相同（以及
  // 色标等无关编辑）时保留表单与脏标记，不丢弃用户正在进行的编辑（F2）。
  useEffect(() => {
    setForm(serverFormOf(account))
    setDirty({})
    setReceiveOnlyError('')
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 以签名为准，account 身份变化不重置
  }, [serverSignature])

  // UX-1：脏字段登记到设置对话框哨兵——关闭/Esc 前确认，避免静默丢弃
  const serverDirtyCount = Object.keys(dirty).length
  useEffect(() => {
    const id = `server:${account.id}`
    reportSettingsDirty(id, serverDirtyCount > 0)
    return () => reportSettingsDirty(id, false)
  }, [account.id, serverDirtyCount])

  const setField = (key: keyof ServerFormState, value: string | boolean) => {
    setForm((state) => ({ ...state, [key]: value }))
    setDirty((state) => ({ ...state, [key]: true }))
    if (key === 'smtpHost' || key === 'smtpPort' || key === 'receiveOnly') setReceiveOnlyError('')
  }

  const save = async () => {
    // F13：关闭「仅收信」必须有 SMTP 服务器与端口——否则发信无路由，阻止保存并给行内错误
    if (
      dirty.receiveOnly &&
      !form.receiveOnly &&
      Boolean(account.receiveOnly) &&
      (!form.smtpHost.trim() || !form.smtpPort.trim())
    ) {
      setReceiveOnlyError(t(locale, 'acct.receiveOnlyNeedsSmtp'))
      return
    }
    setBusy(true)
    try {
      const payload: Record<string, unknown> = { id: account.id }
      if (dirty.username) payload.username = form.username.trim()
      if (dirty.incomingHost) payload.incomingHost = form.incomingHost.trim()
      if (dirty.incomingPort) payload.incomingPort = Number(form.incomingPort) || account.imapPort
      if (dirty.incomingSecurity) payload.incomingSecurity = form.incomingSecurity
      if (dirty.incomingLogin) payload.incomingLogin = form.incomingLogin
      if (dirty.smtpHost) payload.smtpHost = form.smtpHost.trim()
      if (dirty.smtpPort) payload.smtpPort = Number(form.smtpPort) || account.smtpPort
      if (dirty.smtpSecurity) payload.smtpSecurity = form.smtpSecurity
      if (dirty.smtpLogin) payload.smtpLogin = form.smtpLogin
      if (dirty.smtpUsername) payload.smtpUsername = form.smtpUsername.trim()
      // 密码/证书只在用户改动后发送：空串 = 清除已存值
      if (dirty.smtpPassword) payload.smtpPassword = form.smtpPassword
      if (dirty.trustedCertificatePem) {
        payload.trustedCertificatePem = form.trustedCertificatePem.trim()
      }
      if (dirty.receiveOnly) payload.receiveOnly = form.receiveOnly
      if (form.newPassword) payload.password = form.newPassword
      await updateAccount(payload)
      setForm((state) => ({ ...state, smtpPassword: '', newPassword: '' }))
      setDirty({})
      toast.success(t(locale, 'acct.serverSaved'))
    } catch (error) {
      toast.error(
        t(locale, 'settings.saveFailed', {
          message: error instanceof Error ? error.message : String(error),
        }),
      )
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="acct-sync" data-test={`acct-server-${account.id}`}>
      <button className="acct-sync-head" onClick={() => setOpen(!open)}>
        <ChevronRight size={13} className={open ? 'rot' : ''} />
        <span>{t(locale, 'acct.serverTitle')}</span>
      </button>
      {open && (
        <div className="acct-sync-body">
          <label className="acct-set-row">
            <span>{t(locale, 'acct.serverUsername')}</span>
            <input
              className="input"
              data-test="acct-server-username"
              value={form.username}
              onChange={(event) => setField('username', event.target.value)}
            />
          </label>

          <label className="acct-set-row">
            <span>{isPop3 ? t(locale, 'acct.serverPop3Host') : t(locale, 'acct.serverIncomingHost')}</span>
            <input
              className="input"
              data-test="acct-server-incoming-host"
              placeholder={isPop3 ? 'pop.example.com' : 'imap.example.com'}
              value={form.incomingHost}
              onChange={(event) => setField('incomingHost', event.target.value)}
            />
          </label>
          <label className="acct-set-row">
            <span>{t(locale, 'wizard.port')}</span>
            <input
              className="input"
              type="number"
              data-test="acct-server-incoming-port"
              value={form.incomingPort}
              onChange={(event) => setField('incomingPort', event.target.value)}
            />
          </label>
          <label className="acct-set-row">
            <span>{t(locale, 'wizard.security')}</span>
            <select
              className="select"
              data-test="acct-server-incoming-security"
              value={form.incomingSecurity}
              onChange={(event) => setField('incomingSecurity', event.target.value)}
            >
              <option value="tls">{t(locale, 'wizard.security.tls')}</option>
              <option value="starttls">{t(locale, 'wizard.security.starttls')}</option>
              <option value="none">{t(locale, 'wizard.security.none')}</option>
            </select>
          </label>
          <label className="acct-set-row">
            <span>{t(locale, 'wizard.incomingLogin')}</span>
            <select
              className="select"
              data-test="acct-server-incoming-login"
              value={form.incomingLogin}
              onChange={(event) => setField('incomingLogin', event.target.value)}
            >
              <option value="automatic">{t(locale, 'wizard.login.automatic')}</option>
              <option value="plain">{t(locale, 'wizard.login.plain')}</option>
              <option value="login">
                {t(locale, isPop3 ? 'wizard.login.userpass' : 'wizard.login.login')}
              </option>
            </select>
          </label>

          <label className="acct-set-row" style={{ alignItems: 'center', gap: 8 }}>
            <input
              type="checkbox"
              data-test="acct-server-receive-only"
              checked={form.receiveOnly}
              onChange={(event) => setField('receiveOnly', event.target.checked)}
            />
            <span>{t(locale, 'wizard.receiveOnly')}</span>
          </label>
          {receiveOnlyError && (
            <div className="hint" style={{ color: 'var(--red)' }} data-test="acct-server-receive-only-error">
              {receiveOnlyError}
            </div>
          )}

          {!form.receiveOnly && (
            <>
              <label className="acct-set-row">
                <span>{t(locale, 'wizard.smtp')}</span>
                <input
                  className="input"
                  data-test="acct-server-smtp-host"
                  placeholder="smtp.example.com"
                  value={form.smtpHost}
                  onChange={(event) => setField('smtpHost', event.target.value)}
                />
              </label>
              <label className="acct-set-row">
                <span>{t(locale, 'wizard.port')}</span>
                <input
                  className="input"
                  type="number"
                  data-test="acct-server-smtp-port"
                  value={form.smtpPort}
                  onChange={(event) => setField('smtpPort', event.target.value)}
                />
              </label>
              <label className="acct-set-row">
                <span>{t(locale, 'wizard.security')}</span>
                <select
                  className="select"
                  data-test="acct-server-smtp-security"
                  value={form.smtpSecurity}
                  onChange={(event) => setField('smtpSecurity', event.target.value)}
                >
                  <option value="tls">{t(locale, 'wizard.security.tls')}</option>
                  <option value="starttls">{t(locale, 'wizard.security.starttls')}</option>
                  <option value="none">{t(locale, 'wizard.security.none')}</option>
                </select>
              </label>
              <label className="acct-set-row">
                <span>{t(locale, 'wizard.smtpLogin')}</span>
                <select
                  className="select"
                  data-test="acct-server-smtp-login"
                  value={form.smtpLogin}
                  onChange={(event) => setField('smtpLogin', event.target.value)}
                >
                  <option value="automatic">{t(locale, 'wizard.login.automatic')}</option>
                  <option value="plain">{t(locale, 'wizard.login.plain')}</option>
                  <option value="login">{t(locale, 'wizard.login.login')}</option>
                  <option value="none">{t(locale, 'wizard.login.none')}</option>
                </select>
              </label>
              <label className="acct-set-row">
                <span>{t(locale, 'wizard.smtpUsername')}</span>
                <input
                  className="input"
                  data-test="acct-server-smtp-username"
                  value={form.smtpUsername}
                  onChange={(event) => setField('smtpUsername', event.target.value)}
                />
              </label>
              <label className="acct-set-row">
                <span>{t(locale, 'wizard.smtpPassword')}</span>
                <input
                  className="input"
                  type="password"
                  data-test="acct-server-smtp-password"
                  autoComplete="new-password"
                  placeholder={t(locale, 'acct.serverSmtpPasswordHint')}
                  value={form.smtpPassword}
                  onChange={(event) => setField('smtpPassword', event.target.value)}
                />
              </label>
            </>
          )}

          <label className="acct-set-row">
            <span>{t(locale, 'wizard.trustedCert')}</span>
            <textarea
              className="input"
              data-test="acct-server-cert"
              rows={3}
              placeholder="-----BEGIN CERTIFICATE-----"
              style={{ fontFamily: 'monospace', fontSize: 12 }}
              value={form.trustedCertificatePem}
              onChange={(event) => setField('trustedCertificatePem', event.target.value)}
            />
          </label>

          <label className="acct-set-row">
            <span>{t(locale, 'acct.serverPassword')}</span>
            <input
              className="input"
              type="password"
              data-test="acct-server-password"
              autoComplete="new-password"
              placeholder={t(locale, 'acct.serverPasswordHint')}
              value={form.newPassword}
              onChange={(event) => setField('newPassword', event.target.value)}
            />
          </label>

          {/* UX-1：保存按钮 sticky 在折叠区可视底部——长表单滚动时保持可点 */}
          {serverDirtyCount > 0 && (
            <div className="acct-server-actions">
              <button
                className="btn btn-primary btn-sm"
                data-test="acct-server-save"
                disabled={busy}
                onClick={() => void save()}
              >
                {busy ? <Loader2 size={12} className="spin" /> : <Check size={12} />}
                {t(locale, 'action.save')}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

/**
 * Graph 纯后台账户的「更新 Client Secret」折叠区：account/update { id, clientSecret }。
 * 后端联网校验新密钥，错误给可读文案；密钥输入框非受控，提交后（成败）立即清空，
 * 不进状态、不写日志、不回显。clientId/tenantId 引擎不下发，所以这里只轮换密钥。
 */
function AppSecretSection({ account }: { account: Account }) {
  const locale = useUI((state) => state.locale)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  /** 只记「有没有填」来控制保存按钮，不保存密钥本身 */
  const [filled, setFilled] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)

  const save = async () => {
    const input = inputRef.current
    const clientSecret = input?.value.trim() ?? ''
    if (!clientSecret || busy) return
    setBusy(true)
    try {
      await accountUpdateGraphApp({ id: account.id, clientSecret })
      toast.success(t(locale, 'settings.appSecretUpdated'))
      void useMail.getState().reloadMeta()
    } catch (error) {
      toast.error(
        t(locale, 'settings.saveFailed', { message: error instanceof Error ? error.message : String(error) }),
      )
    } finally {
      if (input) input.value = ''
      setFilled(false)
      setBusy(false)
    }
  }

  return (
    <div className="acct-sync">
      <button className="acct-sync-head" data-test="app-secret-fold" onClick={() => setOpen(!open)}>
        <ChevronRight size={13} className={open ? 'rot' : ''} />
        <KeyRound size={13} />
        <span>{t(locale, 'settings.appSecretUpdate')}</span>
        {busy && <Loader2 size={11} className="spin" />}
      </button>
      {open && (
        <div className="acct-sync-body">
          <div className="hint">{t(locale, 'settings.appSecretHint')}</div>
          <label className="acct-set-row">
            <span>{t(locale, 'wizard.clientSecret')}</span>
            <input
              className="input"
              type="password"
              data-test="app-secret-input"
              ref={inputRef}
              autoComplete="off"
              spellCheck={false}
              style={{ maxWidth: 240 }}
              onChange={(event) => setFilled(event.target.value.trim() !== '')}
              onKeyDown={(event) => {
                if (event.key === 'Enter') void save()
              }}
            />
          </label>
          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <button
              className="btn btn-sm btn-primary"
              data-test="app-secret-save"
              disabled={busy || !filled}
              onClick={() => void save()}
            >
              {busy ? <Loader2 size={13} className="spin" /> : <Check size={13} />}
              {t(locale, 'action.save')}
            </button>
          </div>
        </div>
      )}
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
  /** UX-2/3：网络测试的内联结果条（替代裸 hint 文本） */
  const [check, setCheck] = useState<{ kind: 'ok' | 'error'; text: string; detail?: string } | null>(null)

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

  /** F3：代理密码失焦保存。只发顶层 password（空 patch），后端处理密码本身；
   *  空串失焦不动（清空语义只代表「不改」），成功才清输入框并提示。 */
  const savePassword = async () => {
    if (!password) return
    setBusy(true)
    try {
      const { settings } = await accountNetworkSet(accountId, {}, password)
      setNetwork(settings)
      setPassword('')
      toast.success(t(locale, 'acct.proxyPasswordSaved'))
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const test = async () => {
    setBusy(true)
    setCheck(null)
    try {
      const result = await accountNetworkCheck(accountId)
      setCheck(
        result.status === 'answered'
          ? { kind: 'ok' as const, text: `${t(locale, 'settings.networkCheckAnswered')} · ${result.host ?? ''}`, detail: undefined }
          : {
              kind: 'error' as const,
              text: t(locale, 'settings.networkCheckFailed'),
              detail: result.error ?? undefined,
            },
      )
    } catch (error) {
      const raw = error instanceof Error ? error.message : String(error)
      const hint = errorHint(raw)
      setCheck({
        kind: 'error',
        // UX-3：连接类错误映射可行动文案，原始细节进「详情」折叠
        text: hint.key ? t(locale, hint.key) : raw,
        detail: hint.key ? (hint.detail ?? undefined) : undefined,
      })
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
                  data-test="acct-net-password"
                  style={{ maxWidth: 200 }}
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  onBlur={() => void savePassword()}
                />
              </label>
              {network?.passwordSaved && (
                <div className="hint" data-test="acct-net-password-saved">
                  {t(locale, 'acct.proxyPasswordSaved')}
                </div>
              )}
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
              {busy ? <Loader2 size={13} className="spin" /> : null}
              {busy ? t(locale, 'wizard.testing') : t(locale, 'settings.networkCheck')}
            </button>
          </div>
          {check && (
            <InlineResultBar
              kind={check.kind}
              testid="acct-network-result"
              text={check.text}
              details={check.detail}
              onClose={() => setCheck(null)}
            />
          )}
        </div>
      )}
    </div>
  )
}

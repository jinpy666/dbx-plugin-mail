/**
 * 联系人同步连接管理弹层：CardDAV / Google Contacts 的连接、暂停/恢复、
 * 断开，以及地址簿列表。Google 授权是两段式：connect 返回 pending +
 * 授权 URL，这里轮询 connectStatus（同时提供「打开授权页面」按钮兜底）。
 * 放在 contacts 视图内（settings/ 归属其它批次，不入）。
 */
import { useEffect, useRef, useState } from 'react'
import { Cloud, Loader2, Plus } from 'lucide-react'
import { toast } from 'sonner'
import { t } from '../../lib/i18n'
import { openExternalLink } from '../../lib/workbench'
import {
  contactAddressbooks,
  contactConnect,
  contactConnectStatus,
  contactConnections,
  contactDisconnect,
  contactSetEnabled,
  type ContactAddressBook,
  type ContactConnection,
} from '../../lib/rpc/contacts'

interface Props {
  locale: string
  accounts: Array<{ id: number; email: string }>
  onClose: () => void
}

const GOOGLE_POLL_MS = 2000
const GOOGLE_POLL_MAX = 150

export function ConnectionsPanel({ locale, accounts, onClose }: Props) {
  const [connections, setConnections] = useState<ContactConnection[]>([])
  const [books, setBooks] = useState<Record<number, ContactAddressBook[]>>({})
  const [loading, setLoading] = useState(true)
  const [showCarddavForm, setShowCarddavForm] = useState(false)
  const [accountId, setAccountId] = useState(accounts[0]?.id ?? 0)
  const [url, setUrl] = useState('')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  /** Google 授权进行中的账户（轮询 connectStatus） */
  const [pendingGoogle, setPendingGoogle] = useState<number | null>(null)
  const pollTimer = useRef<number | null>(null)
  const pollCount = useRef(0)

  const reload = async () => {
    try {
      const result = await contactConnections()
      setConnections(result.items)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void reload()
    return () => {
      if (pollTimer.current !== null) window.clearInterval(pollTimer.current)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const loadBooks = async (connectionId: number) => {
    try {
      const result = await contactAddressbooks(connectionId)
      setBooks((current) => ({ ...current, [connectionId]: result.items }))
    } catch {
      // 地址簿读取失败不打断面板
    }
  }

  const stopPolling = () => {
    if (pollTimer.current !== null) {
      window.clearInterval(pollTimer.current)
      pollTimer.current = null
    }
    setPendingGoogle(null)
  }

  const startGoogle = async () => {
    if (!accountId) return
    setBusy(true)
    try {
      const result = await contactConnect({ accountId, kind: 'google' })
      if (result.pending && result.authorizeUrl) {
        setPendingGoogle(accountId)
        pollCount.current = 0
        toast.info(t(locale, 'contacts.connections.authorizing'))
        void openExternalLink(result.authorizeUrl)
        pollTimer.current = window.setInterval(() => {
          pollCount.current += 1
          if (pollCount.current > GOOGLE_POLL_MAX) {
            stopPolling()
            return
          }
          void (async () => {
            try {
              const status = await contactConnectStatus(accountId)
              if (status.status === 'connected') {
                stopPolling()
                toast.success(t(locale, 'contacts.connections.status.connected'))
                await reload()
                if (status.addressbooks?.length) {
                  setBooks((current) => ({ ...current, [accountId]: status.addressbooks! }))
                }
              } else if (status.status === 'error') {
                stopPolling()
                toast.error(status.error ?? t(locale, 'contacts.connections.status.error'))
              }
            } catch {
              // 轮询失败继续等下一轮
            }
          })()
        }, GOOGLE_POLL_MS)
      } else if (!result.pending) {
        toast.success(t(locale, 'contacts.connections.status.connected'))
        await reload()
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const connectCarddav = async () => {
    if (!accountId) return
    setBusy(true)
    try {
      await contactConnect({ accountId, kind: 'carddav', url, username, password })
      toast.success(t(locale, 'contacts.connections.status.connected'))
      setShowCarddavForm(false)
      setUrl('')
      setUsername('')
      setPassword('')
      await reload()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const toggle = async (connection: ContactConnection) => {
    try {
      await contactSetEnabled(connection.connectionId, !connection.enabled)
      await reload()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    }
  }

  const disconnect = async (connection: ContactConnection) => {
    try {
      await contactDisconnect(connection.connectionId)
      await reload()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    }
  }

  const gmailAccounts = accounts.filter((account) => account.email.toLowerCase().endsWith('@gmail.com'))

  return (
    <div className="cnt-modal-mask" data-testid="contacts-connections-panel">
      <div className="cnt-modal">
        <div className="cnt-modal-head">
          <Cloud size={16} />
          {t(locale, 'contacts.connections.title')}
          <button type="button" className="btn btn-ghost btn-sm cnt-modal-close" onClick={onClose}>
            {t(locale, 'action.close')}
          </button>
        </div>
        <div className="cnt-modal-body">
          {loading && <span>{t(locale, 'contacts.loading')}</span>}
          {!loading && !connections.length && (
            <div className="cnt-list-status">{t(locale, 'contacts.connections.empty')}</div>
          )}
          <div className="cnt-conn-list">
            {connections.map((connection) => (
              <div className="cnt-conn-card" key={connection.connectionId} data-testid="contacts-connection-card">
                <div className="cnt-conn-head">
                  <span className="cnt-conn-kind">{connection.kind === 'google' ? 'Google' : 'CardDAV'}</span>
                  <span className="cnt-conn-name">
                    {t(locale, `contacts.connections.status.${connection.status}`)}
                  </span>
                  <span className="cnt-conn-actions">
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => void toggle(connection)}
                    >
                      {connection.enabled
                        ? t(locale, 'contacts.connections.disable')
                        : t(locale, 'contacts.connections.enable')}
                    </button>
                    <button
                      type="button"
                      className="btn btn-danger btn-sm"
                      onClick={() => void disconnect(connection)}
                    >
                      {t(locale, 'contacts.connections.disconnect')}
                    </button>
                  </span>
                </div>
                <div className="cnt-conn-meta">{connection.url}</div>
                {connection.username && <div className="cnt-conn-meta">{connection.username}</div>}
                {connection.lastError && (
                  <div className="cnt-conn-meta error" data-testid="contacts-connection-error">
                    {connection.lastError}
                  </div>
                )}
                {books[connection.connectionId]?.length ? (
                  <div className="cnt-conn-books">
                    <span className="cnt-conn-label">{t(locale, 'contacts.connections.addressbooks')}:</span>
                    {books[connection.connectionId].map((book) => (
                      <span className="cnt-conn-book" key={book.id}>
                        {book.displayName || book.url}
                        {book.readOnly ? ` · ${t(locale, 'contacts.connections.readOnly')}` : ''}
                        {book.isDefault ? ` · ${t(locale, 'contacts.connections.default')}` : ''}
                      </span>
                    ))}
                  </div>
                ) : (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => void loadBooks(connection.connectionId)}
                  >
                    {t(locale, 'contacts.connections.addressbooks')}
                  </button>
                )}
              </div>
            ))}
            {pendingGoogle !== null && (
              <div className="cnt-conn-card" data-testid="contacts-google-pending">
                <div className="cnt-conn-head">
                  <Loader2 size={14} className="cnt-spin" />
                  {t(locale, 'contacts.connections.authorizing')}
                </div>
                <button type="button" className="btn btn-ghost btn-sm" onClick={stopPolling}>
                  {t(locale, 'action.cancel')}
                </button>
              </div>
            )}
          </div>

          <label className="cnt-conn-label" style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            {accounts.length > 0 ? t(locale, 'contacts.import.account') : ''}
            <select value={accountId} onChange={(event) => setAccountId(Number(event.target.value))}>
              {accounts.map((account) => (
                <option key={account.id} value={account.id}>{account.email}</option>
              ))}
            </select>
          </label>

          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {!showCarddavForm && (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                data-testid="contacts-connect-carddav"
                onClick={() => setShowCarddavForm(true)}
              >
                <Plus size={14} />
                {t(locale, 'contacts.connections.connectCarddav')}
              </button>
            )}
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              data-testid="contacts-connect-google"
              disabled={busy || pendingGoogle !== null}
              onClick={() => void startGoogle()}
              title={gmailAccounts.length ? '' : t(locale, 'contacts.connections.googleNeedsGmail')}
            >
              {busy && pendingGoogle === null && <Loader2 size={14} className="cnt-spin" />}
              {t(locale, 'contacts.connections.connectGoogle')}
            </button>
          </div>

          {showCarddavForm && (
            <div className="cnt-conn-form" data-testid="contacts-carddav-form">
              <label className="cnt-conn-label">{t(locale, 'contacts.connections.url')}</label>
              <input value={url} placeholder="https://card.example.com/dav/" onChange={(event) => setUrl(event.target.value)} />
              <label className="cnt-conn-label">{t(locale, 'contacts.connections.username')}</label>
              <input value={username} onChange={(event) => setUsername(event.target.value)} />
              <label className="cnt-conn-label">{t(locale, 'contacts.connections.password')}</label>
              <input type="password" value={password} onChange={(event) => setPassword(event.target.value)} />
              <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => setShowCarddavForm(false)}>
                  {t(locale, 'action.cancel')}
                </button>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  data-testid="contacts-carddav-submit"
                  disabled={busy || !url.trim() || !username.trim() || !password.trim()}
                  onClick={() => void connectCarddav()}
                >
                  {busy && <Loader2 size={14} className="cnt-spin" />}
                  {t(locale, 'contacts.connections.connecting')}
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

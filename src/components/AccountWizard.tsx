import { useEffect, useMemo, useRef, useState } from 'react'
import { CheckCircle2, ChevronDown, ExternalLink, Loader2, Mailbox as MailboxIcon, Plus, Search, Server, X } from 'lucide-react'
import { toast } from 'sonner'
import { t } from '../lib/i18n'
import * as api from '../lib/rpc'
import type { ProviderPreset } from '../lib/rpc'
import { useMail } from '../stores/mail'
import { useUI } from '../stores/ui'

interface FormState {
  email: string
  password: string
  displayName: string
  imapHost: string
  imapPort: number
  imapSecurity: string
  pop3Host: string
  pop3Port: number
  pop3Security: string
  smtpHost: string
  smtpPort: number
  smtpSecurity: string
  jmapUrl: string
  jmapUsername: string
  signature: string
  tenantId: string
  clientId: string
}

const EMPTY: FormState = {
  email: '',
  password: '',
  displayName: '',
  imapHost: '',
  imapPort: 993,
  imapSecurity: 'tls',
  pop3Host: '',
  pop3Port: 995,
  pop3Security: 'tls',
  smtpHost: '',
  smtpPort: 465,
  smtpSecurity: 'tls',
  jmapUrl: '',
  jmapUsername: '',
  signature: '',
  tenantId: 'common',
  clientId: '',
}

/**
 * W5-B：按邮箱域名猜的 JMAP 会话地址形状。命中说明当前值是自动预填的
 * （而非用户手改），换域名时允许覆盖；用户自定义值永不覆盖。
 */
const JMAP_URL_GUESS_RE = /^https:\/\/jmap\.[^/]+\/\.well-known\/jmap$/

/** W4-D：账户类型五选（IMAP/JMAP/Graph/POP3/本地邮件）。 */
type ProviderChoice = 'imap' | 'jmap' | 'graph' | 'pop3' | 'local'
type AuthPhase = 'idle' | 'auth' | 'done' | 'failed'

const TYPE_CHOICES: ProviderChoice[] = ['imap', 'jmap', 'graph', 'pop3', 'local']

export function AccountWizard() {
  const locale = useUI((state) => state.locale)
  const closeDialog = useUI((state) => state.closeDialog)
  const addAccount = useMail((state) => state.addAccount)
  const reloadMeta = useMail((state) => state.reloadMeta)
  const [form, setForm] = useState<FormState>(EMPTY)
  const [presets, setPresets] = useState<ProviderPreset[]>([])
  const [providerChoice, setProviderChoice] = useState<ProviderChoice>('imap')
  const [advanced, setAdvanced] = useState(false)
  const [testing, setTesting] = useState(false)
  const [busy, setBusy] = useState(false)
  const [discovering, setDiscovering] = useState(false)
  const [lines, setLines] = useState<string[]>([])
  const [error, setError] = useState('')
  const [authPhase, setAuthPhase] = useState<AuthPhase>('idle')
  const [authUrl, setAuthUrl] = useState('')
  const authStateRef = useRef('')
  const cancelledRef = useRef(false)

  useEffect(() => {
    void api
      .accountPresets()
      .then((result) => setPresets(result.items))
      .catch(() => setPresets([]))
    return () => {
      // 离开向导时取消还在等待的授权回调
      cancelledRef.current = true
      if (authStateRef.current) void api.oauthCancel(authStateRef.current)
    }
  }, [])

  const domain = form.email.split('@')[1]?.toLowerCase() ?? ''
  const matched = useMemo(
    () =>
      presets.find((preset) =>
        preset.domains.some((item) => domain === item || domain.endsWith(`.${item}`)),
      ),
    [presets, domain],
  )
  const isGraph = providerChoice === 'graph'
  const isLocal = providerChoice === 'local'
  const isPop3 = providerChoice === 'pop3'
  const isJmap = providerChoice === 'jmap'

  useEffect(() => {
    if (!matched || providerChoice !== 'imap' || matched.provider === 'graph') return
    setForm((state) => ({
      ...state,
      imapHost: matched.imapHost,
      imapPort: matched.imapPort,
      imapSecurity: matched.imapSecurity,
      smtpHost: matched.smtpHost,
      smtpPort: matched.smtpPort,
      smtpSecurity: matched.smtpSecurity,
    }))
  }, [matched, providerChoice])

  /** W5-B：JMAP 建号。按邮箱域名预填 well-known 会话地址与用户名（手改值不覆盖）。 */
  useEffect(() => {
    if (providerChoice !== 'jmap' || !domain.includes('.')) return
    const guess = `https://jmap.${domain}/.well-known/jmap`
    setForm((state) => ({
      ...state,
      jmapUrl: !state.jmapUrl || JMAP_URL_GUESS_RE.test(state.jmapUrl) ? guess : state.jmapUrl,
      jmapUsername:
        !state.jmapUsername || state.jmapUsername === state.email ? state.email : state.jmapUsername,
    }))
  }, [providerChoice, domain])

  const update = (patch: Partial<FormState>) => setForm((state) => ({ ...state, ...patch }))

  const basePayload = () => ({
    email: form.email.trim(),
    displayName: form.displayName.trim(),
    username: form.email.trim(),
    signature: form.signature,
    verify: false,
  })

  const imapPayload = () => ({
    ...basePayload(),
    password: form.password,
    imapHost: form.imapHost.trim(),
    imapPort: form.imapPort,
    imapSecurity: form.imapSecurity,
    smtpHost: form.smtpHost.trim(),
    smtpPort: form.smtpPort,
    smtpSecurity: form.smtpSecurity,
  })

  const pop3Payload = () => ({
    ...basePayload(),
    password: form.password,
    pop3Host: form.pop3Host.trim(),
    pop3Port: form.pop3Port,
    pop3Security: form.pop3Security,
    smtpHost: form.smtpHost.trim(),
    smtpPort: form.smtpPort,
    smtpSecurity: form.smtpSecurity,
  })

  /** W5-B：JMAP 建号载荷。用户名留空时回退邮箱地址（与后端语义一致）。 */
  const jmapPayload = () => ({
    email: form.email.trim(),
    displayName: form.displayName.trim(),
    jmapUrl: form.jmapUrl.trim(),
    username: form.jmapUsername.trim() || form.email.trim(),
    password: form.password,
  })

  const graphPayload = (oauthState: string) => ({
    ...basePayload(),
    provider: 'graph',
    tenantId: form.tenantId.trim() || 'common',
    clientId: form.clientId.trim(),
    oauthState,
  })

  /** W4-D：自动发现（Thunderbird autoconfig）。成功按协议回填入站/出站字段。 */
  const runAutodiscover = async () => {
    const email = form.email.trim()
    if (!email.includes('@') || !(email.split('@')[1] ?? '').includes('.')) return
    setDiscovering(true)
    setError('')
    try {
      const result = await api.accountAutodiscover(email)
      const incoming = result.incoming
      if (incoming) {
        if (incoming.protocol === 'pop3') {
          setProviderChoice('pop3')
          update({
            pop3Host: incoming.host,
            pop3Port: incoming.port,
            pop3Security: incoming.security,
          })
        } else {
          setProviderChoice('imap')
          update({
            imapHost: incoming.host,
            imapPort: incoming.port,
            imapSecurity: incoming.security,
          })
        }
      }
      const outgoing = result.outgoing
      if (outgoing) {
        update({
          smtpHost: outgoing.host,
          smtpPort: outgoing.port,
          smtpSecurity: outgoing.security,
        })
      }
      toast.success(t(locale, 'acct.autodiscoverOk'))
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setDiscovering(false)
    }
  }

  /** W4-D：本地邮件一键建号（幂等）。 */
  const createLocalMail = async () => {
    setBusy(true)
    setError('')
    try {
      const result = await api.accountLocalMail()
      await reloadMeta()
      toast.success(`${t(locale, 'acct.localMailOk')} (#${result.accountId})`)
      closeDialog()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  const test = async () => {
    if (!form.email.includes('@') || !form.password) {
      setError(t(locale, 'wizard.required'))
      return
    }
    setTesting(true)
    setError('')
    setLines([])
    try {
      const result = await api.accountTest({ ...imapPayload(), verify: true })
      setLines([t(locale, 'wizard.testOk'), ...result.lines])
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setTesting(false)
    }
  }

  /** Graph 授权：起回调监听 → 打开授权页 → 轮询 → 认领 token 添加账户 */
  const authorizeAndAdd = async () => {
    if (!form.email.includes('@')) {
      setError(t(locale, 'wizard.required'))
      return
    }
    if (!form.clientId.trim()) {
      setError(t(locale, 'wizard.clientIdRequired'))
      return
    }
    setBusy(true)
    setError('')
    setAuthPhase('auth')
    try {
      const begin = await api.oauthBegin(form.tenantId.trim() || 'common', form.clientId.trim())
      authStateRef.current = begin.state
      setAuthUrl(begin.authorizeUrl)
      window.open(begin.authorizeUrl, '_blank', 'noopener')
      // 轮询授权结果（最长 5 分钟，与 sidecar 回调超时一致）
      const deadline = Date.now() + 5 * 60 * 1000
      let status = await api.oauthStatus(begin.state)
      while (status.status === 'pending' && Date.now() < deadline && !cancelledRef.current) {
        await new Promise((resolve) => setTimeout(resolve, 2000))
        status = await api.oauthStatus(begin.state)
      }
      if (status.status !== 'done') {
        setAuthPhase('failed')
        setError(
          status.status === 'failed'
            ? `${t(locale, 'wizard.authFailed')}：${status.error}`
            : t(locale, 'wizard.authExpired'),
        )
        return
      }
      await addAccount(graphPayload(begin.state))
      setAuthPhase('done')
      toast.success(t(locale, 'wizard.added'))
      closeDialog()
    } catch (cause) {
      setAuthPhase('failed')
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  const addPop3 = async () => {
    if (!form.pop3Host.trim()) {
      setError(t(locale, 'acct.pop3Required'))
      setAdvanced(true)
      return
    }
    setBusy(true)
    setError('')
    try {
      await api.accountCreatePop3(pop3Payload())
      await reloadMeta()
      void useMail.getState().sync()
      toast.success(t(locale, 'wizard.added'))
      closeDialog()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  /** W5-B：JMAP 密码建号。URL/用户名前端预校验，后端同款校验兜底。 */
  const addJmap = async () => {
    const jmapUrl = form.jmapUrl.trim()
    if (!jmapUrl) {
      setError(t(locale, 'acct.jmapUrlRequired'))
      return
    }
    if (!/^https?:\/\//i.test(jmapUrl)) {
      setError(t(locale, 'acct.jmapUrlInvalid'))
      return
    }
    setBusy(true)
    setError('')
    try {
      const result = await api.accountCreateJmap(jmapPayload())
      await reloadMeta()
      void useMail.getState().sync()
      toast.success(`${t(locale, 'acct.jmapCreated')} (#${result.accountId})`)
      closeDialog()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  const submit = async () => {
    if (isGraph) {
      // 上游只支持浏览器授权（公共客户端 + PKCE）；纯后台 client_credentials
      // 不再是选项，避免用户建出一个新引擎不会同步的账户。
      await authorizeAndAdd()
      return
    }
    if (isLocal) {
      await createLocalMail()
      return
    }
    if (isJmap) {
      if (!form.email.includes('@') || !form.password) {
        setError(t(locale, 'wizard.required'))
        return
      }
      await addJmap()
      return
    }
    if (isPop3) {
      if (!form.email.includes('@') || !form.password) {
        setError(t(locale, 'wizard.required'))
        return
      }
      await addPop3()
      return
    }
    if (!form.email.includes('@') || !form.password) {
      setError(t(locale, 'wizard.required'))
      return
    }
    setBusy(true)
    setError('')
    try {
      await addAccount(imapPayload())
      toast.success(t(locale, 'wizard.added'))
      closeDialog()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  const copyAuthUrl = async () => {
    if (!authUrl) return
    try {
      await navigator.clipboard.writeText(authUrl)
      toast.success(t(locale, 'action.copied'))
    } catch {
      toast.error(t(locale, 'action.copyFailed'))
    }
  }

  const typeLabel = (choice: ProviderChoice): string => {
    if (choice === 'imap') return t(locale, 'wizard.provider.imap')
    if (choice === 'graph') return t(locale, 'wizard.provider.graph')
    if (choice === 'jmap') return t(locale, 'acct.typeJmap')
    if (choice === 'pop3') return t(locale, 'acct.typePop3')
    return t(locale, 'acct.localMail')
  }

  return (
    <div className="overlay" style={{ zIndex: 45 }}>
      <div className="dialog md">
        <div className="dialog-head">
          <Plus size={16} style={{ color: 'var(--accent)' }} />
          <span className="dialog-title">{t(locale, 'wizard.title')}</span>
          <button className="icon-btn" onClick={closeDialog}>
            <X size={16} />
          </button>
        </div>

        <div className="dialog-body">
          <div className="field">
            <span className="field-label">{t(locale, 'wizard.provider')}</span>
            <div className="field-row" data-test="wizard-types" style={{ flexWrap: 'wrap', marginBottom: 4 }}>
              {TYPE_CHOICES.map((choice) => (
                <button
                  key={choice}
                  type="button"
                  className={`btn btn-sm${providerChoice === choice ? ' btn-primary' : ''}`}
                  data-test={`wizard-type-${choice}`}
                  onClick={() => {
                    setProviderChoice(choice)
                    setAuthPhase('idle')
                    setError('')
                  }}
                >
                  {choice === 'local' && <MailboxIcon size={13} />}
                  {typeLabel(choice)}
                </button>
              ))}
            </div>
            <span className="hint">
              {isLocal
                ? t(locale, 'acct.localMailDesc')
                : isJmap
                  ? t(locale, 'acct.jmapHint')
                  : isPop3
                    ? t(locale, 'acct.pop3Hint')
                    : t(locale, 'wizard.providerHint')}
            </span>
          </div>

          {!isLocal && (
            <div className="field">
              <span className="field-label">{t(locale, 'wizard.email')}</span>
              <div className="field-row">
                <input
                  className="input"
                  autoFocus
                  value={form.email}
                  placeholder="name@example.com"
                  onChange={(event) => update({ email: event.target.value })}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && !isGraph) void submit()
                  }}
                />
                {(providerChoice === 'imap' || providerChoice === 'pop3') && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    data-test="wizard-autodiscover"
                    disabled={discovering || !form.email.includes('@')}
                    title={t(locale, 'acct.autodiscover')}
                    onClick={() => void runAutodiscover()}
                  >
                    {discovering ? <Loader2 size={13} className="spin" /> : <Search size={13} />}
                    {discovering ? t(locale, 'acct.autodiscovering') : t(locale, 'acct.autodiscover')}
                  </button>
                )}
              </div>
            </div>
          )}

          {isJmap && (
            <>
              <div className="field">
                <span className="field-label">{t(locale, 'acct.jmapUrl')}</span>
                <input
                  className="input"
                  data-test="wizard-jmap-url"
                  value={form.jmapUrl}
                  placeholder="https://jmap.example.com/.well-known/jmap"
                  onChange={(event) => update({ jmapUrl: event.target.value })}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') void submit()
                  }}
                />
                <span className="hint">{t(locale, 'acct.jmapUrlHint')}</span>
              </div>
              <div className="field">
                <span className="field-label">{t(locale, 'acct.jmapUsername')}</span>
                <input
                  className="input"
                  data-test="wizard-jmap-username"
                  value={form.jmapUsername}
                  placeholder={form.email || 'name@example.com'}
                  onChange={(event) => update({ jmapUsername: event.target.value })}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') void submit()
                  }}
                />
              </div>
            </>
          )}

          {isGraph ? (
            <>
              <div className="field">
                <span className="field-label">{t(locale, 'wizard.tenant')}</span>
                <input
                  className="input"
                  value={form.tenantId}
                  placeholder="common"
                  onChange={(event) => update({ tenantId: event.target.value })}
                />
                <span className="hint">{t(locale, 'wizard.tenantHint')}</span>
              </div>
              <div className="field">
                <span className="field-label">{t(locale, 'wizard.clientId')}</span>
                <input
                  className="input"
                  value={form.clientId}
                  placeholder="00000000-0000-0000-0000-000000000000"
                  onChange={(event) => update({ clientId: event.target.value })}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') void submit()
                  }}
                />
                <span className="hint">{t(locale, 'wizard.clientIdHint')}</span>
              </div>
              <div
                style={{
                  display: 'flex',
                  gap: 8,
                  padding: '9px 11px',
                  borderRadius: 10,
                  background: 'var(--accent-tint)',
                  color: 'var(--accent)',
                  fontSize: 12.5,
                  marginBottom: 12,
                  lineHeight: 1.55,
                }}
              >
                <ShieldHint />
                <span>{t(locale, 'wizard.azureGuide')}</span>
              </div>
              {authUrl && (
                <div className="field">
                  <span className="field-label">{t(locale, 'wizard.authWaiting')}</span>
                  <div className="field-row">
                    <button className="btn btn-ghost btn-sm" onClick={() => void copyAuthUrl()}>
                      {t(locale, 'action.copyLink')}
                    </button>
                    <button className="btn btn-ghost btn-sm" onClick={() => window.open(authUrl, '_blank', 'noopener')}>
                      <ExternalLink size={13} />
                      {t(locale, 'action.openLink')}
                    </button>
                  </div>
                  <span className="hint" style={{ overflowWrap: 'anywhere' }}>
                    {authUrl}
                  </span>
                </div>
              )}
            </>
          ) : isLocal ? (
            <div
              style={{
                display: 'flex',
                gap: 8,
                padding: '9px 11px',
                borderRadius: 10,
                background: 'var(--accent-tint)',
                color: 'var(--accent)',
                fontSize: 12.5,
                marginBottom: 12,
              }}
            >
              <MailboxIcon size={14} style={{ marginTop: 1, flex: 'none' }} />
              <span>{t(locale, 'acct.localMailDesc')}</span>
            </div>
          ) : (
            <div className="field">
              <span className="field-label">{t(locale, 'wizard.password')}</span>
              <input
                className="input"
                type="password"
                value={form.password}
                onChange={(event) => update({ password: event.target.value })}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') void submit()
                }}
              />
              <span className="hint">{t(locale, 'wizard.passwordHint')}</span>
            </div>
          )}

          <div className="field">
            <span className="field-label">{t(locale, 'wizard.displayName')}</span>
            <input
              className="input"
              value={form.displayName}
              onChange={(event) => update({ displayName: event.target.value })}
            />
          </div>

          {matched && providerChoice === 'imap' && (
            <div
              style={{
                display: 'flex',
                gap: 8,
                padding: '9px 11px',
                borderRadius: 10,
                background: 'var(--accent-tint)',
                color: 'var(--accent)',
                fontSize: 12.5,
                marginBottom: 12,
              }}
            >
              <CheckCircle2 size={14} style={{ marginTop: 1, flex: 'none' }} />
              <span>
                <b>{t(locale, 'wizard.autoConfig')}</b> · {matched.label}
                {matched.hint ? ` · ${matched.hint}` : ''}
              </span>
            </div>
          )}

          {!isLocal && !isGraph && !isJmap && (
            <>
              <button
                className="btn btn-ghost btn-sm"
                style={{ marginBottom: advanced ? 10 : 4 }}
                onClick={() => setAdvanced(!advanced)}
              >
                <Server size={13} />
                {advanced ? t(locale, 'action.hideDetails') : t(locale, 'wizard.advanced')}
                <ChevronDown size={13} style={{ transform: advanced ? 'rotate(180deg)' : 'none' }} />
              </button>

              {advanced && (
                <div className="fade-in">
                  <div className="field-label" style={{ marginBottom: 6 }}>
                    {isPop3 ? t(locale, 'acct.pop3Host') : t(locale, 'wizard.imap')}
                  </div>
                  <div className="field-row" style={{ marginBottom: 12 }}>
                    <input
                      className="input"
                      data-test={isPop3 ? 'wizard-pop3-host' : undefined}
                      placeholder={isPop3 ? 'pop.example.com' : 'imap.example.com'}
                      value={isPop3 ? form.pop3Host : form.imapHost}
                      onChange={(event) =>
                        update(isPop3 ? { pop3Host: event.target.value } : { imapHost: event.target.value })
                      }
                    />
                    <input
                      className="input"
                      type="number"
                      value={isPop3 ? form.pop3Port : form.imapPort}
                      onChange={(event) =>
                        update(
                          isPop3
                            ? { pop3Port: Number(event.target.value) || 995 }
                            : { imapPort: Number(event.target.value) || 993 },
                        )
                      }
                    />
                    <select
                      className="select"
                      value={isPop3 ? form.pop3Security : form.imapSecurity}
                      onChange={(event) =>
                        update(
                          isPop3
                            ? { pop3Security: event.target.value }
                            : { imapSecurity: event.target.value },
                        )
                      }
                    >
                      <option value="tls">{t(locale, 'wizard.security.tls')}</option>
                      <option value="starttls">{t(locale, 'wizard.security.starttls')}</option>
                      <option value="none">{t(locale, 'wizard.security.none')}</option>
                    </select>
                  </div>

                  <div className="field-label" style={{ marginBottom: 6 }}>
                    {t(locale, 'wizard.smtp')}
                  </div>
                  <div className="field-row" style={{ marginBottom: 12 }}>
                    <input
                      className="input"
                      placeholder="smtp.example.com"
                      value={form.smtpHost}
                      onChange={(event) => update({ smtpHost: event.target.value })}
                    />
                    <input
                      className="input"
                      type="number"
                      value={form.smtpPort}
                      onChange={(event) => update({ smtpPort: Number(event.target.value) || 465 })}
                    />
                    <select
                      className="select"
                      value={form.smtpSecurity}
                      onChange={(event) => update({ smtpSecurity: event.target.value })}
                    >
                      <option value="tls">{t(locale, 'wizard.security.tls')}</option>
                      <option value="starttls">{t(locale, 'wizard.security.starttls')}</option>
                      <option value="none">{t(locale, 'wizard.security.none')}</option>
                    </select>
                  </div>

                  <div className="field">
                    <span className="field-label">{t(locale, 'settings.signature')}</span>
                    <textarea
                      className="input"
                      value={form.signature}
                      onChange={(event) => update({ signature: event.target.value })}
                    />
                  </div>
                </div>
              )}
            </>
          )}

          {error && (
            <div style={{ color: 'var(--red)', fontSize: 12.5, lineHeight: 1.5, marginTop: 4 }}>{error}</div>
          )}
          {lines.length > 0 && (
            <div style={{ marginTop: 8, fontSize: 12.5, color: 'var(--green)' }}>
              {lines.map((line) => (
                <div key={line}>· {line}</div>
              ))}
            </div>
          )}
        </div>

        <div className="dialog-foot">
          {providerChoice === 'imap' && (
            <button className="btn btn-ghost" onClick={() => void test()} disabled={testing}>
              {testing ? <Loader2 size={13} className="spin" /> : <Server size={13} />}
              {testing ? t(locale, 'wizard.testing') : t(locale, 'wizard.test')}
            </button>
          )}
          <span className="grow" />
          <button className="btn" onClick={closeDialog}>
            {t(locale, 'action.cancel')}
          </button>
          <button
            className="btn btn-primary"
            data-test={isLocal ? 'wizard-local-create' : 'wizard-add'}
            onClick={() => void submit()}
            disabled={busy || authPhase === 'auth'}
          >
            {busy ? <Loader2 size={13} className="spin" /> : <Plus size={13} />}
            {isLocal
              ? busy
                ? t(locale, 'acct.localMailCreating')
                : t(locale, 'acct.localMailCreate')
              : isGraph
                ? busy
                  ? t(locale, 'wizard.authorizing')
                  : t(locale, 'wizard.authAdd')
                : busy
                  ? t(locale, 'wizard.adding')
                  : t(locale, 'wizard.add')}
          </button>
        </div>
      </div>
    </div>
  )
}

/** Graph 授权提示（独立小组件，避免与上面的提示块重复内联样式） */
function ShieldHint() {
  return <CheckCircle2 size={14} style={{ marginTop: 1, flex: 'none' }} />
}

import { useEffect, useMemo, useRef, useState } from 'react'
import { CheckCircle2, ChevronDown, ExternalLink, Info, Loader2, Mailbox as MailboxIcon, Plus, Search, Server, X } from 'lucide-react'
import { toast } from 'sonner'
import { t } from '../lib/i18n'
import { openExternalLink } from '../lib/workbench'
import { errorHint } from '../lib/errorHint'
import { zhAcct, type AcctKey } from '../lib/i18n/acct'
import * as api from '../lib/rpc'
import type { ProviderPreset } from '../lib/rpc'
import { useMail } from '../stores/mail'
import { useUI } from '../stores/ui'
import { InlineResultBar } from './settings/shared'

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
  /** 收信登录：automatic / plain / login */
  incomingLogin: string
  /** 发信登录：automatic / plain / login / none */
  smtpLogin: string
  smtpUsername: string
  smtpPassword: string
  trustedCertPem: string
  receiveOnly: boolean
  jmapUrl: string
  jmapUsername: string
  signature: string
  tenantId: string
  clientId: string
  /** Graph 纯后台的目标邮箱（留空 = 上方邮箱）；Client Secret 不进表单状态，见 clientSecretRef */
  userId: string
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
  incomingLogin: 'automatic',
  smtpLogin: 'automatic',
  smtpUsername: '',
  smtpPassword: '',
  trustedCertPem: '',
  receiveOnly: false,
  jmapUrl: '',
  jmapUsername: '',
  signature: '',
  tenantId: 'common',
  clientId: '',
  userId: '',
}

/**
 * W5-B：按邮箱域名猜的 JMAP 会话地址形状。命中说明当前值是自动预填的
 * （而非用户手改），换域名时允许覆盖；用户自定义值永不覆盖。
 * F9：预设官方端点同样算「自动预填」，否则从 Fastmail 换域名后
 * api.fastmail.com/jmap 会被当成手改值残留。
 */
const JMAP_URL_GUESS_RE = /^https:\/\/jmap\.[^/]+\/\.well-known\/jmap$/

const isJmapGuessUrl = (url: string, presets: ProviderPreset[]): boolean =>
  JMAP_URL_GUESS_RE.test(url) ||
  presets.some((preset) => preset.jmapUrl !== undefined && preset.jmapUrl === url)

/** W4-D：账户类型五选（IMAP/JMAP/Graph/POP3/本地邮件）。 */
type ProviderChoice = 'imap' | 'jmap' | 'graph' | 'pop3' | 'local'
type AuthPhase = 'idle' | 'auth' | 'done' | 'failed'
/** Graph 接入方式：浏览器授权（默认）/ 纯后台（应用权限，client_credentials） */
type GraphMode = 'browser' | 'app'

const TYPE_CHOICES: ProviderChoice[] = ['imap', 'jmap', 'graph', 'pop3', 'local']

/** W6+：常用服务商快捷条（chips）展示的预设 key（msgraph 展示为 Outlook / M365）。 */
const CHIP_KEYS = ['gmail', 'msgraph', 'qq', '163', 'icloud', 'yahoo'] as const

export function AccountWizard() {
  const locale = useUI((state) => state.locale)
  const closeDialog = useUI((state) => state.closeDialog)
  const addAccount = useMail((state) => state.addAccount)
  const reloadMeta = useMail((state) => state.reloadMeta)
  const [form, setForm] = useState<FormState>(EMPTY)
  const [presets, setPresets] = useState<ProviderPreset[]>([])
  const [providerChoice, setProviderChoice] = useState<ProviderChoice>('imap')
  const [graphMode, setGraphMode] = useState<GraphMode>('browser')
  const [advanced, setAdvanced] = useState(false)
  const [testing, setTesting] = useState(false)
  const [busy, setBusy] = useState(false)
  const [discovering, setDiscovering] = useState(false)
  const [lines, setLines] = useState<string[]>([])
  const [error, setError] = useState('')
  const [authPhase, setAuthPhase] = useState<AuthPhase>('idle')
  const [authUrl, setAuthUrl] = useState('')
  const emailRef = useRef<HTMLInputElement>(null)
  /** Client Secret 输入框（非受控）：值只留在 DOM 里，提交时读取并立即清空，不进 React/zustand 状态 */
  const clientSecretRef = useRef<HTMLInputElement>(null)
  /** 用户手改过服务器字段（host/port/security）：预设不再静默覆盖；换域名 / 快捷条 / 一键填入时重置 */
  const [serversDirty, setServersDirty] = useState(false)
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
  /** Graph 纯后台接入（应用权限）：无浏览器授权，凭 Client ID + Secret 直接读目标邮箱 */
  const isAppOnly = isGraph && graphMode === 'app'
  const isLocal = providerChoice === 'local'
  const isPop3 = providerChoice === 'pop3'
  const isJmap = providerChoice === 'jmap'
  /** F13：POP3 模式且命中预设没有 POP3 服务器 → 识别卡「一键填入」禁用并改标签 */
  const presetNoPop3 = isPop3 && matched != null && matched.provider !== 'graph' && !matched.pop3Host

  /** W6+：快捷条预设（按 CHIP_KEYS 顺序，缺失的忽略）。 */
  const chipPresets = useMemo(
    () =>
      CHIP_KEYS.map((key) => presets.find((preset) => preset.key === key)).filter(
        (preset): preset is ProviderPreset => Boolean(preset),
      ),
    [presets],
  )

  /** UX-9：当前选中的快捷条 chip——收信服务器与某预设一致（或处于 Graph 模式）即高亮。 */
  const activeChipKey = useMemo(() => {
    if (isGraph) return 'msgraph'
    const incoming = isPop3 ? form.pop3Host : form.imapHost
    if (!incoming) return ''
    return chipPresets.find((preset) => preset.provider !== 'graph' && preset.imapHost === incoming)?.key ?? ''
  }, [chipPresets, isGraph, isPop3, form.imapHost, form.pop3Host])

  /** W6+：IMAP/POP3 + 有邮箱 + 无匹配预设 + 服务器字段全空 → 引导自动发现。 */
  const showNoMatchHint =
    (providerChoice === 'imap' || providerChoice === 'pop3') &&
    form.email.trim() !== '' &&
    !matched &&
    !form.imapHost &&
    !form.pop3Host &&
    !form.smtpHost

  /** 换邮箱域名即视为重新识别：重置手改标记，允许预设再次静默回填。 */
  useEffect(() => {
    setServersDirty(false)
  }, [domain])

  /** 域名识别静默回填：按当前类型填入预设服务器；用户手改过（serversDirty）不覆盖。 */
  useEffect(() => {
    if (!matched || isLocal || isGraph || isJmap || serversDirty) return
    if (matched.provider === 'graph') return
    const smtp = {
      smtpHost: matched.smtpHost,
      smtpPort: matched.smtpPort,
      smtpSecurity: matched.smtpSecurity,
    }
    if (isPop3) {
      setForm((state) => ({
        ...state,
        ...(matched.pop3Host
          ? {
              pop3Host: matched.pop3Host,
              pop3Port: matched.pop3Port || 995,
              pop3Security: matched.pop3Security || 'tls',
              ...smtp,
            }
          : smtp),
      }))
    } else {
      setForm((state) => ({
        ...state,
        imapHost: matched.imapHost,
        imapPort: matched.imapPort,
        imapSecurity: matched.imapSecurity,
        ...smtp,
      }))
    }
  }, [matched, isPop3, isGraph, isJmap, isLocal, serversDirty])

  /** W5-B：JMAP 建号。按邮箱域名预填会话地址与用户名（手改值不覆盖）。
   *  F9：预设带官方端点时优先用之（如 Fastmail 用 api.fastmail.com/jmap，
   *  而不是拼一个不存在的 jmap.<域名> well-known 地址）。 */
  useEffect(() => {
    if (providerChoice !== 'jmap' || !domain.includes('.')) return
    const guess = matched?.jmapUrl ?? `https://jmap.${domain}/.well-known/jmap`
    setForm((state) => ({
      ...state,
      jmapUrl: !state.jmapUrl || isJmapGuessUrl(state.jmapUrl, presets) ? guess : state.jmapUrl,
      jmapUsername:
        !state.jmapUsername || state.jmapUsername === state.email ? state.email : state.jmapUsername,
    }))
  }, [providerChoice, domain, matched, presets])

  const update = (patch: Partial<FormState>) => setForm((state) => ({ ...state, ...patch }))

  /** 预设指引文案：i18n 有该预设译文时用译文，否则回退后端提示（zh）。 */
  const presetHintText = (preset: ProviderPreset): string => {
    const hintKey = `acct.presetHint.${preset.key}`
    return hintKey in zhAcct ? t(locale, hintKey as AcctKey) : preset.hint
  }

  /** F8：预设名称文案。后端 label 是硬编码中文，i18n 有 acct.presetLabel.<key> 时用译文。 */
  const presetLabelText = (preset: ProviderPreset): string => {
    const labelKey = `acct.presetLabel.${preset.key}`
    return labelKey in zhAcct ? t(locale, labelKey as AcctKey) : preset.label
  }

  /** 按当前类型生成预设服务器组补丁（POP3 预设缺 pop3 时只回填 SMTP）。 */
  const presetServerPatch = (preset: ProviderPreset): Partial<FormState> => {
    const smtp = { smtpHost: preset.smtpHost, smtpPort: preset.smtpPort, smtpSecurity: preset.smtpSecurity }
    if (providerChoice === 'pop3') {
      return preset.pop3Host
        ? {
            pop3Host: preset.pop3Host,
            pop3Port: preset.pop3Port || 995,
            pop3Security: preset.pop3Security || 'tls',
            ...smtp,
          }
        : smtp
    }
    return {
      imapHost: preset.imapHost,
      imapPort: preset.imapPort,
      imapSecurity: preset.imapSecurity,
      ...smtp,
    }
  }

  /** W6+ 快捷条点击：Graph 预设切 Graph；其余切 IMAP（POP3 保持），回填服务器并聚焦邮箱。 */
  const pickChip = (preset: ProviderPreset) => {
    setAuthPhase('idle')
    setError('')
    if (preset.provider === 'graph') {
      setProviderChoice('graph')
      // F4：芯片点击是显式填充——标记手改，避免自动回填 effect 再用域名匹配
      // 的旧预设覆盖芯片值（如 gmail 域名点 163 芯片会被 gmail 预设改回去）。
      setServersDirty(true)
      emailRef.current?.focus()
      return
    }
    setProviderChoice(providerChoice === 'pop3' ? 'pop3' : 'imap')
    update(presetServerPatch(preset))
    setServersDirty(true)
    emailRef.current?.focus()
  }

  /** W6+ 识别卡「一键填入」：按当前类型回填；Graph 预设改为切换授权；JMAP 回填预置端点。
   *  F4：显式填充后标记手改，自动回填 effect 让位（域名匹配预设不得覆盖刚填入的值）。 */
  const applyPreset = (preset: ProviderPreset) => {
    setAuthPhase('idle')
    setError('')
    if (preset.provider === 'graph') {
      setProviderChoice('graph')
      setServersDirty(true)
      return
    }
    if (providerChoice === 'jmap') {
      if (!preset.jmapUrl) return
      update({ jmapUrl: preset.jmapUrl })
      setServersDirty(true)
      return
    }
    update(presetServerPatch(preset))
    setServersDirty(true)
  }

  const basePayload = () => ({
    email: form.email.trim(),
    displayName: form.displayName.trim(),
    username: form.email.trim(),
    signature: form.signature,
    verify: false,
  })

  /** 对齐上游的连接高级项：登录方式/专用 SMTP 凭据/自签证书/仅收信。
   *  密码与证书只在填写时发送，避免空串误清后端已存值。 */
  const connectionFields = () => ({
    incomingLogin: form.incomingLogin,
    smtpLogin: form.smtpLogin,
    smtpUsername: form.smtpUsername.trim(),
    receiveOnly: form.receiveOnly,
    ...(form.smtpPassword ? { smtpPassword: form.smtpPassword } : {}),
    ...(form.trustedCertPem.trim() ? { trustedCertificatePem: form.trustedCertPem.trim() } : {}),
  })

  const imapPayload = () => ({
    ...basePayload(),
    password: form.password,
    imapHost: form.imapHost.trim(),
    imapPort: form.imapPort,
    imapSecurity: form.imapSecurity,
    smtpHost: form.receiveOnly ? '' : form.smtpHost.trim(),
    smtpPort: form.receiveOnly ? 0 : form.smtpPort,
    smtpSecurity: form.smtpSecurity,
    ...connectionFields(),
  })

  const pop3Payload = () => ({
    ...basePayload(),
    password: form.password,
    pop3Host: form.pop3Host.trim(),
    pop3Port: form.pop3Port,
    pop3Security: form.pop3Security,
    smtpHost: form.receiveOnly ? '' : form.smtpHost.trim(),
    smtpPort: form.receiveOnly ? 0 : form.smtpPort,
    smtpSecurity: form.smtpSecurity,
    ...connectionFields(),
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
      // F4：发现结果也是显式填充——标记手改，IMAP↔POP3 类型切换时不得用
      // 域名匹配预设把发现结果覆盖回去（换域名时 [domain] effect 会重新武装）。
      setServersDirty(true)
      toast.success(t(locale, 'acct.autodiscoverOk'))
    } catch (cause) {
      // UX-2：自动发现失败走内联结果条（toast 会被滚动区吞掉）
      setError(cause instanceof Error ? cause.message : String(cause))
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
      // W7：宿主 openUrl（白名单放行 OAuth 域）→ 弹窗 → 复制，逐级降级
      void openExternalLink(begin.authorizeUrl)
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

  /** Graph 纯后台（应用权限，client_credentials）：无浏览器，account/add 先联网探测租户/应用/邮箱，
   *  通过才建号（密钥错误/缺权限 → 可读错误）。Client Secret 只在这里读取并立即清空输入框。 */
  const addGraphApp = async () => {
    const secretInput = clientSecretRef.current
    const email = form.email.trim()
    const tenantId = form.tenantId.trim()
    const clientId = form.clientId.trim()
    if (!email.includes('@')) {
      setError(t(locale, 'wizard.required'))
      return
    }
    if (!clientId) {
      setError(t(locale, 'wizard.clientIdRequired'))
      return
    }
    if (!tenantId || tenantId.toLowerCase() === 'common') {
      setError(t(locale, 'wizard.tenantRequiredApp'))
      return
    }
    if (!secretInput?.value.trim()) {
      setError(t(locale, 'wizard.clientSecretRequired'))
      return
    }
    setBusy(true)
    setError('')
    try {
      await addAccount({
        provider: 'graph',
        email,
        displayName: form.displayName.trim(),
        tenantId,
        clientId,
        clientSecret: secretInput.value.trim(),
        userId: form.userId.trim() || email,
      })
      toast.success(t(locale, 'wizard.added'))
      closeDialog()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      // 成败都不留着密钥：失败时用户需重新粘贴（后端错误文案会指出是哪一项不对）
      if (secretInput) secretInput.value = ''
      setBusy(false)
    }
  }

  /** 切换 Graph 接入方式；纯后台必须是具体租户，默认的 common 清空让用户显式填写。 */
  const pickGraphMode = (mode: GraphMode) => {
    setGraphMode(mode)
    setAuthPhase('idle')
    setError('')
    if (mode === 'app' && form.tenantId.trim().toLowerCase() === 'common') update({ tenantId: '' })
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
      // 浏览器授权（公共客户端 + PKCE）与纯后台（应用权限）两种接入；
      // 纯后台由默认引擎的 core 直接支持，account/add 带 clientSecret 即可。
      if (isAppOnly) await addGraphApp()
      else await authorizeAndAdd()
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

  // UX-3：连接类错误映射成可行动文案；原始细节（含重复 URL）进「详情」折叠
  const hint = useMemo(() => (error ? errorHint(error) : null), [error])
  const errorText = hint?.key ? t(locale, hint.key) : (error ?? '')
  const errorDetail = hint?.key ? (hint.detail ?? undefined) : undefined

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

          {chipPresets.length > 0 && (
            <div className="field-row" data-test="wizard-chips" style={{ flexWrap: 'wrap', gap: 6, marginBottom: 12 }}>
              {chipPresets.map((preset) => (
                <button
                  key={preset.key}
                  type="button"
                  className={`btn btn-sm ${activeChipKey === preset.key ? 'btn-primary' : ''}`}
                  data-test={`wizard-chip-${preset.key}`}
                  aria-pressed={activeChipKey === preset.key}
                  onClick={() => pickChip(preset)}
                >
                  {preset.key === 'msgraph' ? t(locale, 'acct.chipMsgraph') : presetLabelText(preset)}
                </button>
              ))}
            </div>
          )}

          {!isLocal && (
            <div className="field">
              <span className="field-label">{t(locale, 'wizard.email')}</span>
              <div className="field-row">
                <input
                  className="input"
                  ref={emailRef}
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
                    className={showNoMatchHint ? 'btn btn-sm btn-primary' : 'btn btn-sm'}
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
              {showNoMatchHint && (
                <span
                  className="hint"
                  data-test="wizard-nomatch-hint"
                  style={{ display: 'flex', gap: 6, alignItems: 'flex-start' }}
                >
                  <Info size={13} style={{ marginTop: 1, flex: 'none' }} />
                  <span>{t(locale, 'acct.noMatchHint')}</span>
                </span>
              )}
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
                <span className="field-label">{t(locale, 'wizard.graphMode')}</span>
                <div className="field-row" data-test="wizard-graph-modes" style={{ flexWrap: 'wrap', marginBottom: 4 }}>
                  {(['browser', 'app'] as const).map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      className={`btn btn-sm${graphMode === mode ? ' btn-primary' : ''}`}
                      data-test={`wizard-graph-mode-${mode}`}
                      aria-pressed={graphMode === mode}
                      disabled={busy}
                      onClick={() => pickGraphMode(mode)}
                    >
                      {t(locale, mode === 'app' ? 'wizard.graphMode.app' : 'wizard.graphMode.browser')}
                    </button>
                  ))}
                </div>
              </div>
              <div className="field">
                <span className="field-label">{t(locale, 'wizard.tenant')}</span>
                <input
                  className="input"
                  data-test="wizard-tenant"
                  value={form.tenantId}
                  placeholder={isAppOnly ? 'contoso.onmicrosoft.com' : 'common'}
                  onChange={(event) => update({ tenantId: event.target.value })}
                />
                <span className="hint">{t(locale, isAppOnly ? 'wizard.tenantHint.app' : 'wizard.tenantHint')}</span>
              </div>
              <div className="field">
                <span className="field-label">{t(locale, 'wizard.clientId')}</span>
                <input
                  className="input"
                  data-test="wizard-client-id"
                  value={form.clientId}
                  placeholder="00000000-0000-0000-0000-000000000000"
                  onChange={(event) => update({ clientId: event.target.value })}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') void submit()
                  }}
                />
                <span className="hint">{t(locale, 'wizard.clientIdHint')}</span>
              </div>
              {isAppOnly && (
                <>
                  <div className="field">
                    <span className="field-label">{t(locale, 'wizard.clientSecret')}</span>
                    {/* 非受控 + autoComplete=off：密钥不进状态、不被浏览器记住，提交后立即清空 */}
                    <input
                      className="input"
                      type="password"
                      data-test="wizard-client-secret"
                      ref={clientSecretRef}
                      autoComplete="off"
                      spellCheck={false}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') void submit()
                      }}
                    />
                    <span className="hint">{t(locale, 'wizard.clientSecretHint.app')}</span>
                  </div>
                  <div className="field">
                    <span className="field-label">{t(locale, 'wizard.userId')}</span>
                    <input
                      className="input"
                      data-test="wizard-user-id"
                      value={form.userId}
                      placeholder={form.email.trim() || 'name@example.com'}
                      autoComplete="off"
                      onChange={(event) => update({ userId: event.target.value })}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') void submit()
                      }}
                    />
                    <span className="hint">{t(locale, 'wizard.userIdHint')}</span>
                  </div>
                </>
              )}
              <div
                data-test="wizard-graph-guide"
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
                <span>{t(locale, isAppOnly ? 'wizard.appGuide' : 'wizard.azureGuide')}</span>
              </div>
              {authUrl && !isAppOnly && (
                <div className="field">
                  <span className="field-label">{t(locale, 'wizard.authWaiting')}</span>
                  <div className="field-row">
                    <button className="btn btn-ghost btn-sm" onClick={() => void copyAuthUrl()}>
                      {t(locale, 'action.copyLink')}
                    </button>
                    <button className="btn btn-ghost btn-sm" onClick={() => void openExternalLink(authUrl)}>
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
            <>
              {matched && (
                <div
                  data-test="wizard-preset-card"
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
                  <CheckCircle2 size={14} style={{ marginTop: 1, flex: 'none' }} />
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <b data-test="wizard-preset-label">「{presetLabelText(matched)}」</b>
                    <div>{presetHintText(matched)}</div>
                    {(matched.provider === 'graph' || !isJmap || matched.jmapUrl) && (
                      <button
                        type="button"
                        className="btn btn-sm btn-primary"
                        data-test="wizard-preset-fill"
                        style={{ marginTop: 6 }}
                        /* F13：POP3 模式且该服务商无 POP3 时禁用——只填 SMTP 会误导 */
                        disabled={presetNoPop3}
                        onClick={() => applyPreset(matched)}
                      >
                        {matched.provider === 'graph'
                          ? t(locale, 'acct.presetToGraph')
                          : presetNoPop3
                            ? t(locale, 'acct.presetNoPop3')
                            : t(locale, 'acct.presetFill')}
                      </button>
                    )}
                  </div>
                </div>
              )}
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
                <span
                  className="hint"
                  data-test="wizard-password-hint"
                  style={{ display: 'flex', gap: 6, alignItems: 'flex-start' }}
                >
                  <Info size={13} style={{ marginTop: 1, flex: 'none' }} />
                  <span>{matched ? presetHintText(matched) : t(locale, 'acct.passwordHintGeneric')}</span>
                </span>
              </div>
            </>
          )}

          <div className="field">
            <span className="field-label">{t(locale, 'wizard.displayName')}</span>
            <input
              className="input"
              value={form.displayName}
              onChange={(event) => update({ displayName: event.target.value })}
            />
          </div>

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
                      onChange={(event) => {
                        setServersDirty(true)
                        update(isPop3 ? { pop3Host: event.target.value } : { imapHost: event.target.value })
                      }}
                    />
                    <input
                      className="input"
                      type="number"
                      value={isPop3 ? form.pop3Port : form.imapPort}
                      onChange={(event) => {
                        setServersDirty(true)
                        update(
                          isPop3
                            ? { pop3Port: Number(event.target.value) || 995 }
                            : { imapPort: Number(event.target.value) || 993 },
                        )
                      }}
                    />
                    <select
                      className="select"
                      value={isPop3 ? form.pop3Security : form.imapSecurity}
                      onChange={(event) => {
                        setServersDirty(true)
                        update(
                          isPop3
                            ? { pop3Security: event.target.value }
                            : { imapSecurity: event.target.value },
                        )
                      }}
                    >
                      <option value="tls">{t(locale, 'wizard.security.tls')}</option>
                      <option value="starttls">{t(locale, 'wizard.security.starttls')}</option>
                      <option value="none">{t(locale, 'wizard.security.none')}</option>
                    </select>
                  </div>

                  <div className="field-label" style={{ marginBottom: 6 }}>
                    {t(locale, 'wizard.incomingLogin')}
                  </div>
                  <div className="field-row" style={{ marginBottom: 12 }}>
                    <select
                      className="select"
                      data-test="wizard-incoming-login"
                      value={form.incomingLogin}
                      onChange={(event) => update({ incomingLogin: event.target.value })}
                    >
                      <option value="automatic">{t(locale, 'wizard.login.automatic')}</option>
                      <option value="plain">{t(locale, 'wizard.login.plain')}</option>
                      <option value="login">
                        {t(locale, isPop3 ? 'wizard.login.userpass' : 'wizard.login.login')}
                      </option>
                    </select>
                  </div>

                  <label className="field-row" style={{ marginBottom: 4, alignItems: 'center', gap: 8 }}>
                    <input
                      type="checkbox"
                      data-test="wizard-receive-only"
                      checked={form.receiveOnly}
                      onChange={(event) => update({ receiveOnly: event.target.checked })}
                    />
                    <span style={{ fontSize: 12.5 }}>{t(locale, 'wizard.receiveOnly')}</span>
                  </label>
                  <div className="hint" style={{ marginBottom: 12 }}>
                    {t(locale, 'wizard.receiveOnlyHint')}
                  </div>

                  {!form.receiveOnly && (
                    <>
                      <div className="field-label" style={{ marginBottom: 6 }}>
                        {t(locale, 'wizard.smtp')}
                      </div>
                      <div className="field-row" style={{ marginBottom: 12 }}>
                        <input
                          className="input"
                          data-test="wizard-smtp-host"
                          placeholder="smtp.example.com"
                          value={form.smtpHost}
                          onChange={(event) => {
                            setServersDirty(true)
                            update({ smtpHost: event.target.value })
                          }}
                        />
                        <input
                          className="input"
                          type="number"
                          data-test="wizard-smtp-port"
                          value={form.smtpPort}
                          onChange={(event) => {
                            setServersDirty(true)
                            update({ smtpPort: Number(event.target.value) || 465 })
                          }}
                        />
                        <select
                          className="select"
                          data-test="wizard-smtp-security"
                          value={form.smtpSecurity}
                          onChange={(event) => {
                            setServersDirty(true)
                            update({ smtpSecurity: event.target.value })
                          }}
                        >
                          <option value="tls">{t(locale, 'wizard.security.tls')}</option>
                          <option value="starttls">{t(locale, 'wizard.security.starttls')}</option>
                          <option value="none">{t(locale, 'wizard.security.none')}</option>
                        </select>
                      </div>
                      <div className="field-row" style={{ marginBottom: 12 }}>
                        <select
                          className="select"
                          data-test="wizard-smtp-login"
                          value={form.smtpLogin}
                          onChange={(event) => update({ smtpLogin: event.target.value })}
                        >
                          <option value="automatic">{t(locale, 'wizard.login.automatic')}</option>
                          <option value="plain">{t(locale, 'wizard.login.plain')}</option>
                          <option value="login">{t(locale, 'wizard.login.login')}</option>
                          <option value="none">{t(locale, 'wizard.login.none')}</option>
                        </select>
                        <input
                          className="input"
                          data-test="wizard-smtp-username"
                          placeholder={t(locale, 'wizard.smtpUsername')}
                          value={form.smtpUsername}
                          onChange={(event) => update({ smtpUsername: event.target.value })}
                        />
                      </div>
                      <div className="field-row" style={{ marginBottom: 4 }}>
                        <input
                          className="input"
                          type="password"
                          data-test="wizard-smtp-password"
                          placeholder={t(locale, 'wizard.smtpPassword')}
                          autoComplete="new-password"
                          value={form.smtpPassword}
                          onChange={(event) => update({ smtpPassword: event.target.value })}
                        />
                      </div>
                      <span className="hint" style={{ display: 'block', marginBottom: 12 }}>
                        {t(locale, 'acct.serverSmtpPasswordHint')}
                      </span>
                    </>
                  )}

                  <div className="field">
                    <span className="field-label">{t(locale, 'wizard.trustedCert')}</span>
                    <textarea
                      className="input"
                      data-test="wizard-trusted-cert"
                      rows={3}
                      placeholder="-----BEGIN CERTIFICATE-----"
                      style={{ fontFamily: 'monospace', fontSize: 12 }}
                      value={form.trustedCertPem}
                      onChange={(event) => update({ trustedCertPem: event.target.value })}
                    />
                    <span className="hint">{t(locale, 'wizard.trustedCertHint')}</span>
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
            <InlineResultBar
              kind="error"
              testid="wizard-result"
              text={errorText}
              details={errorDetail}
              onClose={() => setError('')}
            />
          )}
          {lines.length > 0 && (
            <InlineResultBar
              kind="ok"
              testid="wizard-result-ok"
              text={lines[0] ?? ''}
              details={lines.length > 1 ? lines.slice(1).join('\n') : undefined}
              onClose={() => setLines([])}
            />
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
              : isGraph && !isAppOnly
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

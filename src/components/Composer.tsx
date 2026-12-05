import { useEffect, useRef, useState } from 'react'
import {
  Bold,
  ChevronDown,
  Code2,
  Italic,
  KeyRound,
  Link2,
  List,
  ListOrdered,
  Loader2,
  Paperclip,
  Quote,
  RemoveFormatting,
  ScrollText,
  Send,
  Strikethrough,
  Underline,
  X,
} from 'lucide-react'
import { toast } from 'sonner'
import { sanitizeComposerHtml } from '../lib/html'
import { t } from '../lib/i18n'
import { COMPOSER_SEND_CHECK_KEY, interactionPrefs } from '../lib/interactionPrefs'
import { displayName, emailOf, escapeHtml, formatBytes, htmlToText, splitAddresses } from '../lib/format'
import { pgpEncrypt as pgpEncryptRpc, pgpKeys as pgpKeysRpc, pgpSign as pgpSignRpc, pgpStatus } from '../lib/rpc/pgp'
import type { PgpKeyInfo } from '../lib/rpc/pgp'
import { useComposer } from '../stores/composer'
import type { Composer } from '../stores/composer'
import { useMail } from '../stores/mail'
import { useUI } from '../stores/ui'
import { accountSettings, cancelOutbox } from '../lib/rpc'
import { identityList, signatureList, snippetList, snippetUse } from '../lib/rpc/identity'
import { ComposerAi } from './ai/ComposerAi'
import { useContactSuggest, insertSuggestion } from './composer/useContactSuggest'
import { ComposerContactMenu } from './composer/ComposerContactMenu'
import type { NamedSignature, SenderIdentity, SignatureDefaults, Snippet } from '../lib/rpc/identity'
import { useUndo } from '../stores/undo'

export function ComposerLayer() {
  const items = useComposer((state) => state.items)
  if (!items.length) return null
  return (
    <>
      {items.map((item, index) => (
        <ComposerWindow key={item.key} composer={item} stacked={index > 0} />
      ))}
    </>
  )
}

/* ---------------- B5：发送前检查 ---------------- */

/**
 * 检查开关（插件 KV；W7 迁自裸 localStorage——工作台沙箱里 localStorage 抛
 * SecurityError，键名沿用旧键以命中宿主档的一次性惰性搬家）。
 * 设置页后续接入点：settings 波次把这个键搬进 useUI/settings。
 */
export function beforeSendChecksEnabled(): boolean {
  try {
    return interactionPrefs.getItem(COMPOSER_SEND_CHECK_KEY) !== '0'
  } catch {
    return true
  }
}

/** 正文/主题提到附件的关键词（中英，覆盖 attach/attached/enclosed/附件/随附） */
const ATTACHMENT_HINT_RE = /\battach|\benclos|附件|随附/i

/**
 * 引用块之后、签名之前的落笔空段落（回复置于引文下方时用）。
 * 引用块后面若还是签名块，先在二者之间补一个空段落，避免光标落进签名里。
 */
function replySlotAfterQuote(element: HTMLElement): HTMLElement | null {
  const quote = element.querySelector('blockquote')
  if (!quote) return null
  const next = quote.nextElementSibling
  if (
    next instanceof HTMLElement &&
    next.tagName === 'P' &&
    !next.hasAttribute('data-signature')
  ) {
    return next
  }
  const slot = document.createElement('p')
  slot.appendChild(document.createElement('br'))
  element.insertBefore(slot, next)
  return slot
}

/**
 * 打开回复后首次点击正文时的光标落点：
 * - below=true：引用块之后（回复写在引文下方）；
 * - below=false：正文最前（回复写在引文上方）。
 */
function placeReplyCaret(element: HTMLElement, below: boolean): void {
  const range = document.createRange()
  if (below) {
    const slot = replySlotAfterQuote(element)
    if (!slot) return
    range.setStart(slot, 0)
  } else {
    const first = element.firstElementChild
    if (
      first instanceof HTMLElement &&
      first.tagName === 'P' &&
      !first.hasAttribute('data-signature') &&
      !first.textContent?.trim()
    ) {
      range.setStart(first, 0)
    } else {
      // 正文最前没有可落笔的空段落时，退到容器起点
      range.setStart(element, 0)
    }
  }
  range.collapse(true)
  const selection = window.getSelection()
  selection?.removeAllRanges()
  selection?.addRange(range)
}

function ComposerWindow({ composer, stacked }: { composer: Composer; stacked: boolean }) {
  const locale = useUI((state) => state.locale)
  // C02 等价：撰写器拼写检查走浏览器/系统词典（ui store 外观偏好）。
  const spellcheck = useUI((state) => state.spellcheck)
  const accounts = useMail((state) => state.accounts)
  const patch = useComposer((state) => state.patch)
  const close = useComposer((state) => state.close)
  const discard = useComposer((state) => state.discard)
  const send = useComposer((state) => state.send)
  const attach = useComposer((state) => state.attach)
  const detach = useComposer((state) => state.detach)
  const saveDraft = useComposer((state) => state.saveDraft)

  const bodyRef = useRef<HTMLDivElement | null>(null)
  const fileRef = useRef<HTMLInputElement | null>(null)
  const caretPlaced = useRef(false)
  // 账户级「回复置于引文之后」：null = 尚未取到（按 false 顶部回复处理）
  const [replyBelowQuote, setReplyBelowQuote] = useState<boolean | null>(null)
  const [menuOpen, setMenuOpen] = useState(false)
  const [askDiscard, setAskDiscard] = useState(false)
  const [dragOver, setDragOver] = useState(false)

  /* ---------- B5：发送前检查（空主题 / 提到附件没有附件） ---------- */
  const [askSendNoSubject, setAskSendNoSubject] = useState(false)
  const [askSendNoAttachment, setAskSendNoAttachment] = useState(false)
  // 「仍要发送」后同一窗口内跳过对应检查；换窗口/取消时重置
  const sendBypass = useRef({ subject: false, attachment: false })
  const pendingSend = useRef<{ mode: 'now' | 'delay' | 'schedule'; seconds?: number } | null>(null)

  /* ---------- B1：身份/签名/模板 ---------- */
  // From 菜单当前选中的身份邮箱（空 = 账户主地址）。
  const [selectedIdentity, setSelectedIdentity] = useState('')
  const [identities, setIdentities] = useState<SenderIdentity[]>([])
  const [signatureItems, setSignatureItems] = useState<NamedSignature[]>([])
  const [signatureDefaults, setSignatureDefaults] = useState<SignatureDefaults>({
    newId: null,
    replyId: null,
  })
  const [snippets, setSnippets] = useState<Snippet[]>([])
  const [snippetsOpen, setSnippetsOpen] = useState(false)
  // AI 起草上下文：当前发件身份与账户信息（账号 / 签名）。
  const activeAccount = accounts.find((item) => item.id === composer.accountId)
  const activeIdentity = identities.find(
    (item) => item.email.toLowerCase() === (selectedIdentity || composer.fromEmail || '').toLowerCase(),
  )
  const aiSelfEmail = activeIdentity?.email || composer.fromEmail || activeAccount?.email || ''
  const aiSenderName = displayName(activeIdentity?.displayName || activeAccount?.displayName || '', aiSelfEmail)
  const aiHasSignature = (activeAccount?.signature ?? '').trim() !== ''
  // 回复/转发的默认签名只注入一次（签名列表加载完成后再尝试）。
  const replySignatureDone = useRef(false)
  const sigListFailed = useRef(false)

  /* ---------- W5-C：OpenPGP（签名/加密，GnuPG 桥） ---------- */
  // null = 探测中；探测失败（无引擎/无 gpg）一律按不可用降级隐藏。
  const [pgpAvailable, setPgpAvailable] = useState<boolean | null>(null)
  const [pgpKeyList, setPgpKeyList] = useState<PgpKeyInfo[]>([])
  const [pgpMenuOpen, setPgpMenuOpen] = useState(false)
  const [pgpSignOn, setPgpSignOn] = useState(false)
  const [pgpSignKey, setPgpSignKey] = useState('')
  const [pgpEncryptOn, setPgpEncryptOn] = useState(false)
  // 收件人公钥选择：null = 未初始化（默认全选），之后以用户操作为准。
  const [pgpRecipientKeys, setPgpRecipientKeys] = useState<Set<string> | null>(null)
  // 口令只在发送弹窗里短暂存在于内存，确认后传入本次调用，不持久化。
  const [pgpPassDialog, setPgpPassDialog] = useState<{ mode: 'now' | 'delay' | 'schedule'; seconds?: number } | null>(null)
  const [pgpPassInput, setPgpPassInput] = useState('')

  useEffect(() => {
    let alive = true
    pgpStatus()
      .then((result) => {
        if (alive) setPgpAvailable(Boolean(result.available))
      })
      .catch(() => {
        if (alive) setPgpAvailable(false)
      })
    pgpKeysRpc()
      .then((result) => {
        if (!alive) return
        setPgpKeyList(result.keys)
        const secret = result.keys.find((key) => key.hasSecret)
        if (secret) setPgpSignKey(secret.fingerprint)
      })
      .catch(() => {
        if (alive) setPgpKeyList([])
      })
    return () => {
      alive = false
    }
  }, [])

  useEffect(() => {
    let alive = true
    identityList(composer.accountId)
      .then((result) => {
        if (!alive) return
        setIdentities(result.items)
        setSelectedIdentity('')
      })
      .catch(() => {
        // legacy 引擎没有该接口：From 菜单退回纯账户列表。
        if (alive) setIdentities([])
      })
    signatureList(composer.accountId)
      .then((result) => {
        if (!alive) return
        setSignatureItems(result.items)
        setSignatureDefaults(result.defaults)
      })
      .catch(() => {
        if (alive) {
          sigListFailed.current = true
          setSignatureItems([])
        }
      })
    return () => {
      alive = false
    }
  }, [composer.accountId])

  // 打开回复时异步读一次账户级「回复置于引文之后」；不阻塞撰写器打开，
  // 也避免每次输入都发请求。读不到时按 false（顶部回复）处理。
  useEffect(() => {
    if (composer.mode !== 'reply' && composer.mode !== 'replyAll') {
      setReplyBelowQuote(null)
      return
    }
    let alive = true
    setReplyBelowQuote(null)
    accountSettings(composer.accountId)
      .then(({ settings }) => {
        if (alive) setReplyBelowQuote(Boolean(settings.replyBelowQuote))
      })
      .catch(() => {
        if (alive) setReplyBelowQuote(false)
      })
    return () => {
      alive = false
    }
  }, [composer.key, composer.accountId, composer.mode])

  // 回复/转发：把账户的「回复默认签名」插到引用块之前（core 同款插入点）。
  useEffect(() => {
    if (composer.mode === 'new' || replySignatureDone.current) return
    // 回复模式要等设置取回，才知道签名该放引用块前还是后。
    if (
      (composer.mode === 'reply' || composer.mode === 'replyAll') &&
      replyBelowQuote === null
    ) {
      return
    }
    if (!signatureItems.length && !sigListFailed.current) return
    replySignatureDone.current = true
    const element = bodyRef.current
    if (!element || element.querySelector('[data-signature]')) return
    const html = signatureBlockHtml(
      signatureItems.find((item) => item.id === signatureDefaults.replyId)?.html ?? '',
    )
    if (!html) return
    const block = document.createElement('div')
    block.innerHTML = html
    const node = block.firstElementChild
    if (!node) return
    const quote = element.querySelector('blockquote')
    if (quote) {
      if (replyBelowQuote === true) {
        // 引用下方回复：签名留在引用之后（正文末尾），并保证引用后有空段落落笔。
        // 撰写器初始的空段落留在引用上方会多出一条空行；无内容时移除。
        const first = element.firstElementChild
        if (
          first instanceof HTMLElement &&
          first.tagName === 'P' &&
          first !== quote &&
          !first.textContent?.trim() &&
          !first.querySelector('img, table')
        ) {
          first.remove()
        }
        replySlotAfterQuote(element)
        element.appendChild(node)
      } else {
        quote.parentNode?.insertBefore(node, quote)
      }
    } else {
      element.appendChild(node)
    }
    patch(composer.key, { html: element.innerHTML })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signatureItems, signatureDefaults, composer.mode, composer.key, replyBelowQuote])

  useEffect(() => {
    const element = bodyRef.current
    if (!element) return
    // 最后一道收口：不管内容来自回复引用、草稿还是将来的新路径，赋值前统一净化
    const safe = sanitizeComposerHtml(composer.html)
    if (element.innerHTML !== safe) element.innerHTML = safe
    // 仅在切换草稿/新建时灌入初始内容，避免每次输入重设光标
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [composer.key])

  // 预填正文（AI 建议回复）打开时，把光标落到首段末尾：用户直接接着改、改完就发。
  const focusTopDone = useRef('')
  useEffect(() => {
    if (!composer.focusTop || focusTopDone.current === composer.key) return
    const element = bodyRef.current
    if (!element) return
    focusTopDone.current = composer.key
    // 已经主动定位过，首次点击正文时不再被 placeReplyCaret 抢走
    caretPlaced.current = true
    element.focus()
    const first = element.firstElementChild
    if (!first) return
    const range = document.createRange()
    range.selectNodeContents(first)
    range.collapse(false)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
  }, [composer.key, composer.focusTop])

  useEffect(() => {
    if (!composer.touched) return
    const timer = window.setTimeout(() => {
      void saveDraft(composer.key, true).catch(() => undefined)
    }, 4500)
    return () => window.clearTimeout(timer)
  }, [composer.html, composer.to, composer.cc, composer.subject, composer.touched, composer.key, saveDraft])

  const title = () => {
    switch (composer.mode) {
      case 'reply':
        return t(locale, 'composer.reply')
      case 'replyAll':
        return t(locale, 'action.replyAll')
      case 'forward':
        return t(locale, 'composer.forward')
      case 'draft':
        return t(locale, 'composer.draft')
      default:
        return t(locale, 'composer.new')
    }
  }

  const syncBody = () => {
    const element = bodyRef.current
    if (element) patch(composer.key, { html: element.innerHTML })
  }

  const exec = (command: string, value?: string) => {
    bodyRef.current?.focus()
    document.execCommand(command, false, value)
    syncBody()
  }

  const insertLink = () => {
    const url = window.prompt(t(locale, 'composer.link'), 'https://')
    if (!url) return
    exec('createLink', url)
  }

  /* ---------- B1：身份切换与模板插入 ---------- */

  // 命名签名的正文块（与 store 的纯文本签名同款 data-signature 约定）。
  const signatureBlockHtml = (html: string): string =>
    html.trim()
      ? `<div data-signature="1" style="color:#6e6e76">--<br>${sanitizeComposerHtml(html)}</div>`
      : ''

  // 保留用户已输入的地址，把身份的自动 Cc/Bcc 追加进去。
  const mergeAddresses = (current: string, additions: { email: string }[]): [string, number] => {
    const existing = current
      .split(/[,;，；]/)
      .map((item) => emailOf(item.trim()).toLowerCase())
      .filter(Boolean)
    const parts = current
      .split(/[,;，；]/)
      .map((item) => item.trim())
      .filter(Boolean)
    let added = 0
    for (const entry of additions) {
      if (!entry.email || existing.includes(entry.email.toLowerCase())) continue
      parts.push(entry.email)
      existing.push(entry.email.toLowerCase())
      added += 1
    }
    return [parts.join(', '), added]
  }

  // 切换身份：带出该身份的自动 Cc/Bcc（用户已输入的地址保留）并刷新签名块。
  const changeFrom = (key: string) => {
    const separator = key.indexOf(':')
    const accountId = Number(key.slice(0, separator))
    const email = key.slice(separator + 1)
    if (accountId !== composer.accountId) {
      // 换账户：身份列表由 effect 重新加载，选中项回落主地址。
      patch(composer.key, { accountId, fromEmail: '' })
      setSelectedIdentity('')
      return
    }
    setSelectedIdentity(email)
    const identity = identities.find((item) => item.email.toLowerCase() === email.toLowerCase())
    if (!identity) return
    const [cc, ccAdded] = mergeAddresses(composer.cc, identity.cc ?? [])
    const [bcc, bccAdded] = mergeAddresses(composer.bcc, identity.bcc ?? [])
    if (ccAdded || bccAdded) {
      patch(composer.key, { cc, bcc, showCc: true, fromEmail: email })
    } else {
      patch(composer.key, { fromEmail: email })
    }
    // 账户级默认签名（core 的签名默认是账户粒度）：正文里已有签名块就替换。
    const element = bodyRef.current
    const nextHtml = signatureItems.find((item) => item.id === signatureDefaults.newId)?.html ?? ''
    if (element && nextHtml) {
      const block = element.querySelector('[data-signature]')
      if (block) {
        block.innerHTML = `--<br>${sanitizeComposerHtml(nextHtml)}`
        patch(composer.key, { html: element.innerHTML })
      } else if (!element.textContent?.trim()) {
        blockEndInsert(element, signatureBlockHtml(nextHtml))
        patch(composer.key, { html: element.innerHTML })
      }
    }
  }

  const blockEndInsert = (element: HTMLElement, html: string) => {
    const block = document.createElement('div')
    block.innerHTML = html
    const node = block.firstElementChild
    if (node) element.appendChild(node)
  }

  const loadSnippets = () => {
    if (snippets.length) {
      setSnippetsOpen(!snippetsOpen)
      return
    }
    snippetList()
      .then((result) => {
        setSnippets(result.items)
        setSnippetsOpen(true)
      })
      .catch(() => {
        setSnippets([])
        setSnippetsOpen(true)
      })
  }

  // 插入模板：正文写进光标处（保留换行），主题留空时带出，core 计一次使用。
  const insertSnippet = (snippet: Snippet) => {
    setSnippetsOpen(false)
    const html = escapeHtml(snippet.bodyText).replace(/\n/g, '<br>')
    bodyRef.current?.focus()
    document.execCommand('insertHTML', false, html)
    syncBody()
    if (!composer.subject.trim() && snippet.subject) {
      patch(composer.key, { subject: snippet.subject })
    }
    void snippetUse(snippet.id).catch(() => undefined)
  }

  const doSend = async (mode: 'now' | 'delay' | 'schedule', seconds?: number) => {
    setMenuOpen(false)
    if (!composer.to.trim()) {
      toast.error(t(locale, 'composer.emptyWarn'))
      return
    }
    if (!composer.accountId) {
      toast.error(t(locale, 'wizard.required'))
      return
    }
    syncBody()
    // B5 发送前检查（开关：localStorage `dbx-mail:beforeSendChecks`，默认开；
    // 设置页接入点见本模块 beforeSendChecksEnabled）。收件人为空的校验在上面，
    // 不受开关影响。
    if (beforeSendChecksEnabled()) {
      const bypassed = sendBypass.current
      if (!composer.subject.trim() && !bypassed.subject) {
        pendingSend.current = { mode, seconds }
        setAskSendNoSubject(true)
        return
      }
      if (!composer.attachments.length && !bypassed.attachment) {
        const bodyText = htmlToText(composer.html)
        if (ATTACHMENT_HINT_RE.test(composer.subject) || ATTACHMENT_HINT_RE.test(bodyText)) {
          pendingSend.current = { mode, seconds }
          setAskSendNoAttachment(true)
          return
        }
      }
    }
    sendBypass.current = { subject: false, attachment: false }
    setAskSendNoSubject(false)
    setAskSendNoAttachment(false)
    // W5-C：签名启用时每次发送前弹口令输入（内存内，不持久化）；纯加密
    // （公钥）无需口令，直接发。
    if (pgpAvailable && pgpSignOn) {
      setPgpPassInput('')
      setPgpPassDialog({ mode, seconds })
      return
    }
    await performSend(mode, seconds, '')
  }

  /** 发送前检查的「仍要发送」：跳过当前检查并续跑原发送参数。 */
  const confirmPendingSend = () => {
    if (askSendNoSubject) sendBypass.current.subject = true
    if (askSendNoAttachment) sendBypass.current.attachment = true
    const pending = pendingSend.current
    pendingSend.current = null
    setAskSendNoSubject(false)
    setAskSendNoAttachment(false)
    if (pending) void doSend(pending.mode, pending.seconds)
  }

  /** 取消发送前检查（回去补主题/附件）。 */
  const cancelPendingSend = () => {
    pendingSend.current = null
    sendBypass.current = { subject: false, attachment: false }
    setAskSendNoSubject(false)
    setAskSendNoAttachment(false)
  }

  /* ---------- W5-C：OpenPGP 发送前变换（inline PGP，主题不动） ---------- */

  // 收件人 email → uid 含该邮箱的密钥（含私钥持有者自己，回复自身也能选）。
  const pgpRecipientOptions = (() => {
    const emails = [composer.to, composer.cc, composer.bcc]
      .flatMap((value) => splitAddresses(value))
      .map((value) => emailOf(value).toLowerCase())
      .filter(Boolean)
    if (!emails.length) return []
    return pgpKeyList.filter((key) =>
      key.uids.some((uid) => emails.some((email) => uid.toLowerCase().includes(email))),
    )
  })()
  // 默认全选：未初始化（null）时选全部匹配项，之后以用户操作为准。
  const pgpSelectedKeys = pgpRecipientKeys ?? new Set(pgpRecipientOptions.map((key) => key.fingerprint))
  const pgpSecretKeys = pgpKeyList.filter((key) => key.hasSecret)

  /** 正文 → 签名/加密产物（inline PGP 口径：正文整体替换为 armor 文本）。 */
  const buildPgpBody = async (passphrase: string): Promise<string> => {
    const text = htmlToText(composer.html).trim()
    if (!text) throw new Error(t(locale, 'pgp.emptyBody'))
    if (pgpEncryptOn) {
      const toFingerprints = Array.from(pgpSelectedKeys)
      if (!toFingerprints.length) throw new Error(t(locale, 'pgp.noRecipientKeys'))
      const result = await pgpEncryptRpc({
        text,
        toFingerprints,
        sign: pgpSignOn,
        signFingerprint: pgpSignOn && pgpSignKey ? pgpSignKey : undefined,
        passphrase: passphrase || undefined,
      })
      return result.encrypted
    }
    if (!pgpSignKey) throw new Error(t(locale, 'pgp.noSecretKeys'))
    const result = await pgpSignRpc({
      text,
      keyFingerprint: pgpSignKey || undefined,
      passphrase: passphrase || undefined,
    })
    return result.signed
  }

  const pgpArmorHtml = (body: string) =>
    `<pre data-pgp="1" style="white-space:pre-wrap;font-family:inherit">${escapeHtml(body)}</pre>`

  /** 实际发送（PGP 口令已就绪；B5 检查已在 doSend 里跑过）。 */
  const performSend = async (mode: 'now' | 'delay' | 'schedule', seconds: number | undefined, passphrase: string) => {
    const pgpActive = pgpAvailable && (pgpSignOn || pgpEncryptOn)
    try {
      const requestedAt = mode === 'schedule' ? tomorrowMorning() : undefined
      const originalHtml = composer.html
      if (pgpActive) {
        const pgpBody = await buildPgpBody(passphrase)
        patch(composer.key, { html: pgpArmorHtml(pgpBody) })
      }
      let result: { outboxId: number; undoSeconds: number; scheduledAt: number }
      try {
        result = await send(composer.key, {
          mode,
          delaySeconds: seconds,
          scheduledAt: requestedAt,
        })
      } catch (error) {
        // 发送失败：还原明文正文，让用户可以直接改了再发。
        if (pgpActive) patch(composer.key, { html: originalHtml })
        throw error
      }
      // B5：发送撤销同时进通用撤销条（toast 上的撤销按钮保留，两条入口等价）
      if (result.undoSeconds > 0) {
        useUndo.getState().recordUndo(
          t(locale, 'undo.sendLabel'),
          Promise.resolve(result),
          async () => {
            await cancelOutbox(result.outboxId)
            toast.success(t(locale, 'outbox.canceledToast'))
          },
        )
      }
      toast.success(t(locale, 'composer.undoSend', { seconds: Math.max(1, result.undoSeconds) }), {
        action: {
          label: t(locale, 'action.undo'),
          onClick: () => {
            void cancelOutbox(result.outboxId)
            toast.success(t(locale, 'outbox.canceledToast'))
          },
        },
      })
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    }
  }

  /** PGP 口令弹窗：确认后把口令传入本次发送，随即从内存清掉（不持久化）。 */
  const confirmPgpPass = () => {
    const pending = pgpPassDialog
    const passphrase = pgpPassInput
    setPgpPassDialog(null)
    setPgpPassInput('')
    if (!pending) return
    void performSend(pending.mode, pending.seconds, passphrase)
  }

  const cancelPgpPass = () => {
    setPgpPassDialog(null)
    setPgpPassInput('')
  }

  const requestClose = () => {
    if (!composer.touched && !composer.attachments.length) {
      close(composer.key)
      return
    }
    setAskDiscard(true)
  }

  // UX-9：收件人输入不再拿自身邮箱当占位（会被误读成已自动填入），
  // `account` 随之不再在此查询——发件人身份由下方 from 选择器承载。
  const [toInputNode, setToInputNode] = useState<HTMLInputElement | null>(null)
  const suggest = useContactSuggest(composer.to, composer.accountId)
  const toHint = recipientHint(composer.to)

  return (
    <div className="composer-layer" style={stacked ? { zIndex: 41 } : undefined}>
      <div
        className="composer"
        onDragOver={(event) => {
          event.preventDefault()
          setDragOver(true)
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(event) => {
          event.preventDefault()
          setDragOver(false)
          const files = Array.from(event.dataTransfer.files)
          if (files.length) void attach(composer.key, files)
        }}
        style={dragOver ? { outline: '2px dashed var(--accent)', outlineOffset: -6 } : undefined}
      >
        <div className="cmp-head">
          <span className="cmp-title">{title()}</span>
          <button className="icon-btn" onClick={requestClose} title={t(locale, 'action.close')}>
            <X size={16} />
          </button>
        </div>

        {(accounts.length > 1 || identities.length > 0) && (
          <label className="cmp-field">
            <span className="cmp-field-label">{t(locale, 'composer.from')}</span>
            <select
              className="select"
              data-role="composer-from"
              style={{ border: 0, background: 'transparent', height: 32, paddingLeft: 0 }}
              value={`${composer.accountId}:${selectedIdentity.toLowerCase()}`}
              onChange={(event) => changeFrom(event.target.value)}
            >
              {accounts.map((item) => (
                <optgroup
                  key={item.id}
                  label={displayName(item.displayName, item.email)}
                  style={{ display: accounts.length > 1 ? 'block' : 'none' }}
                >
                  <option value={`${item.id}:${item.email.toLowerCase()}`}>
                    {displayName(item.displayName, item.email)} &lt;{item.email}&gt;
                  </option>
                  {item.id === composer.accountId &&
                    identities
                      .filter(
                        (identity) =>
                          identity.email.toLowerCase() !== item.email.toLowerCase(),
                      )
                      .map((identity) => (
                        <option key={identity.email} value={`${item.id}:${identity.email.toLowerCase()}`}>
                          {identity.displayName ? `${identity.displayName} ` : ''}
                          &lt;{identity.email}&gt;
                        </option>
                      ))}
                </optgroup>
              ))}
            </select>
          </label>
        )}

        <div className="cmp-field">
          <span className="cmp-field-label">{t(locale, 'composer.to')}</span>
          <input
            ref={setToInputNode}
            value={composer.to}
            placeholder={t(locale, 'composer.toPlaceholder')}
            onChange={(event) => patch(composer.key, { to: event.target.value })}
            onKeyDown={(event) => {
              suggest.onKeyDown(event, (email) => patch(composer.key, { to: insertSuggestion(composer.to, email) }))
            }}
            onBlur={() => {
              if (composer.to) patch(composer.key, { to: composer.to })
            }}
          />
          {suggest.open && (
            <ComposerContactMenu
              locale={locale}
              items={suggest.items}
              activeIndex={suggest.activeIndex}
              anchor={toInputNode}
              onHover={suggest.setActiveIndex}
              onSelect={(item) => {
                suggest.close()
                patch(composer.key, { to: insertSuggestion(composer.to, item.email) })
              }}
            />
          )}
          <button
            className="btn btn-ghost btn-sm"
            onClick={() => patch(composer.key, { showCc: !composer.showCc })}
          >
            {composer.showCc ? t(locale, 'composer.hideCc') : t(locale, 'composer.addCc')}
          </button>
        </div>

        {composer.showCc && (
          <>
            <div className="cmp-field">
              <span className="cmp-field-label">{t(locale, 'composer.cc')}</span>
              <input
                value={composer.cc}
                onChange={(event) => patch(composer.key, { cc: event.target.value })}
              />
            </div>
            <div className="cmp-field">
              <span className="cmp-field-label">{t(locale, 'composer.bcc')}</span>
              <input
                value={composer.bcc}
                onChange={(event) => patch(composer.key, { bcc: event.target.value })}
              />
            </div>
          </>
        )}

        <div className="cmp-field">
          <input
            className="subject"
            placeholder={t(locale, 'composer.subject')}
            value={composer.subject}
            onChange={(event) => patch(composer.key, { subject: event.target.value })}
            onKeyDown={(event) => {
              if (event.key === 'Enter') bodyRef.current?.focus()
            }}
          />
        </div>

        <div className="cmp-tools">
          <button className="tool-btn" title={t(locale, 'composer.bold')} onClick={() => exec('bold')}>
            <Bold size={14} />
          </button>
          <button className="tool-btn" title={t(locale, 'composer.italic')} onClick={() => exec('italic')}>
            <Italic size={14} />
          </button>
          <button
            className="tool-btn"
            title={t(locale, 'composer.underline')}
            onClick={() => exec('underline')}
          >
            <Underline size={14} />
          </button>
          <button
            className="tool-btn"
            title={t(locale, 'composer.strike')}
            onClick={() => exec('strikeThrough')}
          >
            <Strikethrough size={14} />
          </button>
          <button
            className="tool-btn"
            title={t(locale, 'composer.code')}
            onClick={() => exec('fontName', 'monospace')}
          >
            <Code2 size={14} />
          </button>
          <span className="cap-sep" />
          <button className="tool-btn" title={t(locale, 'composer.link')} onClick={insertLink}>
            <Link2 size={14} />
          </button>
          <button className="tool-btn" title={t(locale, 'composer.quote')} onClick={() => exec('formatBlock', 'blockquote')}>
            <Quote size={14} />
          </button>
          <button
            className="tool-btn"
            title={t(locale, 'composer.bullets')}
            onClick={() => exec('insertUnorderedList')}
          >
            <List size={14} />
          </button>
          <button
            className="tool-btn"
            title={t(locale, 'composer.numbered')}
            onClick={() => exec('insertOrderedList')}
          >
            <ListOrdered size={14} />
          </button>
          <button
            className="tool-btn"
            title={t(locale, 'composer.clear')}
            onClick={() => exec('removeFormat')}
          >
            <RemoveFormatting size={14} />
          </button>
          <span className="cap-sep" />
          <div style={{ position: 'relative' }}>
            <button
              className="tool-btn"
              title={t(locale, 'snippet.insert')}
              data-role="snippet-insert"
              onClick={loadSnippets}
            >
              <ScrollText size={14} />
            </button>
            {snippetsOpen && (
              <>
                <div
                  style={{ position: 'fixed', inset: 0, zIndex: 45 }}
                  onClick={() => setSnippetsOpen(false)}
                />
                <div
                  className="menu"
                  data-role="snippet-menu"
                  style={{ position: 'absolute', left: 0, top: 32, zIndex: 46, maxHeight: 280, overflow: 'auto', minWidth: 200 }}
                >
                  {snippets.map((snippet) => (
                    <button
                      key={snippet.id}
                      data-role="snippet-menu-item"
                      onClick={() => insertSnippet(snippet)}
                      style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%', whiteSpace: 'nowrap' }}
                    >
                      <ScrollText size={13} />
                      <span style={{ flex: 1, textAlign: 'left', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                        {snippet.name}
                      </span>
                      {snippet.shortcut && <span className="hint">{snippet.shortcut}</span>}
                    </button>
                  ))}
                  {snippets.length === 0 && (
                    <div className="hint" style={{ padding: '6px 10px' }}>
                      {t(locale, 'snippet.empty')}
                    </div>
                  )}
                </div>
              </>
            )}
          </div>

          {/* W5-C：OpenPGP 菜单（签名/加密开关、密钥选择）。GnuPG 未检测到时
              菜单显示降级说明且开关禁用（optional 降级口径）。 */}
          <div style={{ position: 'relative' }}>
            <button
              className="tool-btn"
              title={pgpAvailable === false ? t(locale, 'pgp.unavailable') : t(locale, 'pgp.menu')}
              data-role="pgp-menu-btn"
              onClick={() => setPgpMenuOpen(!pgpMenuOpen)}
            >
              <KeyRound size={14} />
            </button>
            {pgpMenuOpen && (
              <>
                <div style={{ position: 'fixed', inset: 0, zIndex: 45 }} onClick={() => setPgpMenuOpen(false)} />
                <div
                  className="menu"
                  data-role="pgp-menu"
                  style={{ position: 'absolute', left: 0, top: 32, zIndex: 46, maxHeight: 320, overflow: 'auto', minWidth: 240, padding: '8px 12px', display: 'grid', gap: 8 }}
                >
                  {pgpAvailable === false && (
                    <div data-role="pgp-unavailable" style={{ display: 'grid', gap: 4 }}>
                      <div style={{ color: '#b45454' }}>{t(locale, 'pgp.unavailable')}</div>
                      <div className="hint">{t(locale, 'pgp.unavailableHint')}</div>
                    </div>
                  )}
                  {pgpAvailable && (
                    <>
                      <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <input
                          type="checkbox"
                          data-role="pgp-sign-toggle"
                          checked={pgpSignOn}
                          disabled={!pgpSecretKeys.length}
                          onChange={(event) => setPgpSignOn(event.target.checked)}
                        />
                        <span>{t(locale, 'pgp.signToggle')}</span>
                      </label>
                      {pgpSignOn && (
                        <label style={{ display: 'grid', gap: 4 }}>
                          <span className="hint">{t(locale, 'pgp.signKey')}</span>
                          {pgpSecretKeys.length ? (
                            <select
                              className="select"
                              data-role="pgp-sign-key"
                              value={pgpSignKey}
                              onChange={(event) => setPgpSignKey(event.target.value)}
                            >
                              {pgpSecretKeys.map((key) => (
                                <option key={key.fingerprint} value={key.fingerprint}>
                                  {key.uids[0] ?? key.fingerprint.slice(-8)}
                                </option>
                              ))}
                            </select>
                          ) : (
                            <span className="hint">{t(locale, 'pgp.noSecretKeys')}</span>
                          )}
                        </label>
                      )}
                      <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <input
                          type="checkbox"
                          data-role="pgp-encrypt-toggle"
                          checked={pgpEncryptOn}
                          disabled={pgpRecipientOptions.length === 0}
                          onChange={(event) => setPgpEncryptOn(event.target.checked)}
                        />
                        <span>{t(locale, 'pgp.encryptToggle')}</span>
                      </label>
                      {pgpEncryptOn && (
                        <div style={{ display: 'grid', gap: 4 }} data-role="pgp-recipient-keys">
                          <span className="hint">{t(locale, 'pgp.recipients')}</span>
                          {pgpRecipientOptions.length ? (
                            pgpRecipientOptions.map((key) => (
                              <label key={key.fingerprint} style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                                <input
                                  type="checkbox"
                                  data-role="pgp-recipient-key"
                                  checked={pgpSelectedKeys.has(key.fingerprint)}
                                  onChange={(event) => {
                                    const next = new Set(pgpSelectedKeys)
                                    if (event.target.checked) next.add(key.fingerprint)
                                    else next.delete(key.fingerprint)
                                    setPgpRecipientKeys(next)
                                  }}
                                />
                                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                                  {key.uids[0] ?? key.fingerprint.slice(-8)}
                                </span>
                              </label>
                            ))
                          ) : (
                            <span className="hint">{t(locale, 'pgp.noRecipientKeys')}</span>
                          )}
                        </div>
                      )}
                    </>
                  )}
                </div>
              </>
            )}
          </div>
        </div>

        <div
          className="cmp-body"
          ref={bodyRef}
          contentEditable
          suppressContentEditableWarning
          spellCheck={spellcheck}
          data-placeholder={t(locale, 'composer.body')}
          onInput={syncBody}
          onMouseUp={() => {
            // 第一次点击正文时决定落笔处：回复按账户设置放在引文上方或下方；
            // 其他模式仍放到签名之前，别让用户写在签名下面。
            // 必须在 mouseup 里做：点击的默认行为会在 focus 之后重新定位光标。
            if (caretPlaced.current) return
            caretPlaced.current = true
            const element = bodyRef.current
            if (!element) return
            if (composer.mode === 'reply' || composer.mode === 'replyAll') {
              placeReplyCaret(element, replyBelowQuote === true)
              return
            }
            const signature = element.querySelector('[data-signature]')
            if (!signature) return
            const range = document.createRange()
            const anchor = signature.previousElementSibling
            if (anchor) {
              range.setStart(anchor, 0)
            } else {
              range.setStartBefore(signature)
            }
            range.collapse(true)
            const selection = window.getSelection()
            selection?.removeAllRanges()
            selection?.addRange(range)
          }}
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') void doSend('now')
          }}
        />

        {composer.attachments.length > 0 && (
          <div className="cmp-attachments">
            {composer.attachments.map((file) => (
              <span className="attach-chip" key={file.path}>
                <Paperclip size={11} />
                <span className="name" title={file.name}>
                  {file.name}
                </span>
                <span className="hint">{formatBytes(file.size)}</span>
                <button className="x" onClick={() => detach(composer.key, file.path)}>
                  <X size={11} />
                </button>
              </span>
            ))}
          </div>
        )}

        {composer.error && (
          <div style={{ padding: '0 16px 8px', color: 'var(--red)', fontSize: 12 }}>{composer.error}</div>
        )}

        <div className="cmp-foot">
          <button
            className="icon-btn"
            title={t(locale, 'action.addAttachment')}
            onClick={() => fileRef.current?.click()}
          >
            <Paperclip size={16} />
          </button>
          <input
            ref={fileRef}
            type="file"
            multiple
            hidden
            onChange={(event) => {
              const files = Array.from(event.target.files ?? [])
              if (files.length) void attach(composer.key, files)
              event.target.value = ''
            }}
          />

          {pgpPassDialog ? (
            <div
              style={{ display: 'flex', alignItems: 'center', gap: 8, flex: 1 }}
              data-role="pgp-pass-dialog"
            >
              <span style={{ fontSize: 12.5, color: 'var(--ink-dim)' }}>
                {t(locale, 'pgp.passphrasePrompt')}
              </span>
              <input
                type="password"
                data-role="pgp-pass-input"
                autoFocus
                value={pgpPassInput}
                onChange={(event) => setPgpPassInput(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') confirmPgpPass()
                  if (event.key === 'Escape') cancelPgpPass()
                }}
                style={{ maxWidth: 180 }}
              />
              <button className="btn btn-sm btn-primary" data-role="pgp-pass-confirm" onClick={confirmPgpPass}>
                {t(locale, 'action.confirm')}
              </button>
              <button className="btn btn-sm btn-ghost" data-role="pgp-pass-cancel" onClick={cancelPgpPass}>
                {t(locale, 'action.cancel')}
              </button>
            </div>
          ) : askSendNoSubject || askSendNoAttachment ? (
            <div
              style={{ display: 'flex', alignItems: 'center', gap: 8, flex: 1 }}
              data-testid="before-send-check"
            >
              <span style={{ fontSize: 12.5, color: 'var(--ink-dim)' }}>
                {askSendNoSubject ? t(locale, 'composer.noSubjectWarn') : t(locale, 'composer.noAttachmentWarn')}
              </span>
              <button
                className="btn btn-sm btn-primary"
                data-testid="before-send-proceed"
                onClick={confirmPendingSend}
              >
                {t(locale, 'composer.sendAnyway')}
              </button>
              <button
                className="btn btn-sm btn-ghost"
                data-testid="before-send-cancel"
                onClick={cancelPendingSend}
              >
                {askSendNoAttachment ? t(locale, 'composer.addAttachment') : t(locale, 'action.cancel')}
              </button>
            </div>
          ) : askDiscard ? (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flex: 1 }}>
              <span style={{ fontSize: 12.5, color: 'var(--ink-dim)' }}>{t(locale, 'composer.discardDesc')}</span>
              <button
                className="btn btn-sm"
                onClick={async () => {
                  await saveDraft(composer.key)
                  close(composer.key)
                }}
              >
                {t(locale, 'composer.keepDraft')}
              </button>
              <button
                className="btn btn-sm btn-danger"
                onClick={() => {
                  void discard(composer.key)
                  void useMail.getState().loadDrafts()
                }}
              >
                {t(locale, 'action.discard')}
              </button>
              <button className="btn btn-sm btn-ghost" onClick={() => setAskDiscard(false)}>
                {t(locale, 'action.cancel')}
              </button>
            </div>
          ) : (
            <>
              <span className="grow">
                {composer.savedAt ? t(locale, 'composer.saved') : toHint || t(locale, 'composer.attachHint')}
              </span>
              <ComposerAi
                locale={locale}
                threadId={composer.threadId}
                accountId={composer.accountId}
                selfEmail={aiSelfEmail}
                senderName={aiSenderName}
                hasSignature={aiHasSignature}
                current={{
                  subject: composer.subject,
                  to: composer.to,
                  cc: composer.cc,
                  bcc: composer.bcc,
                }}
                getSelection={() => {
                  const sel = window.getSelection()
                  return sel && bodyRef.current?.contains(sel.anchorNode) ? String(sel) : ''
                }}
                onInsert={(text) => {
                  const element = bodyRef.current
                  if (element) {
                    element.insertAdjacentHTML('beforeend', `<p>${text.replaceAll('\n', '<br>')}</p>`)
                    patch(composer.key, { html: element.innerHTML })
                  }
                }}
                onApplyDraft={(fields) => {
                  const next: Partial<Composer> = {}
                  if (fields.subject !== undefined) next.subject = fields.subject
                  if (fields.to !== undefined) next.to = fields.to.join(', ')
                  if (fields.cc !== undefined) next.cc = fields.cc.join(', ')
                  if (fields.bcc !== undefined) next.bcc = fields.bcc.join(', ')
                  if (fields.cc !== undefined || fields.bcc !== undefined) next.showCc = true
                  if (fields.body) {
                    const element = bodyRef.current
                    if (element) {
                      // 插到正文最前：落在引文与签名之前，符合草稿从上往下写的阅读顺序。
                      const html = fields.body
                        .split(/\n{2,}/)
                        .map((paragraph) => `<p>${escapeHtml(paragraph).replaceAll('\n', '<br>')}</p>`)
                        .join('')
                      element.insertAdjacentHTML('afterbegin', html)
                      next.html = element.innerHTML
                    }
                  }
                  patch(composer.key, next)
                }}
                onReplaceSelection={(text) => {
                  const element = bodyRef.current
                  const selection = window.getSelection()
                  if (element && selection && selection.rangeCount > 0 && element.contains(selection.anchorNode)) {
                    const range = selection.getRangeAt(0)
                    range.deleteContents()
                    const node = document.createTextNode(text)
                    range.insertNode(node)
                    patch(composer.key, { html: element.innerHTML })
                  } else if (element) {
                    element.insertAdjacentHTML('beforeend', `<p>${text.replaceAll('\n', '<br>')}</p>`)
                    patch(composer.key, { html: element.innerHTML })
                  }
                }}
              />
              <div style={{ position: 'relative' }}>
                <div className="split">
                  <button
                    className="btn btn-primary"
                    onClick={() => void doSend('now')}
                    disabled={composer.sending}
                  >
                    {composer.sending ? <Loader2 size={14} className="spin" /> : <Send size={14} />}
                    {composer.sending ? t(locale, 'composer.sending') : t(locale, 'action.send')}
                  </button>
                  {/* UX-9：定时入口带文字标签，不只靠折叠箭头 */}
                  <button
                    className="split-more"
                    onClick={() => setMenuOpen(!menuOpen)}
                    aria-label={t(locale, 'action.sendLater')}
                    title={t(locale, 'action.sendLater')}
                  >
                    {t(locale, 'composer.scheduleShort')}
                    <ChevronDown size={14} />
                  </button>
                </div>
                {menuOpen && (
                  <>
                    <div style={{ position: 'fixed', inset: 0, zIndex: 45 }} onClick={() => setMenuOpen(false)} />
                    <div className="menu" style={{ right: 0, bottom: 42 }}>
                      <button onClick={() => void doSend('now')}>
                        <Send size={14} /> {t(locale, 'composer.sendNow')}
                      </button>
                      <button onClick={() => void doSend('delay', 600)}>
                        <Send size={14} /> {t(locale, 'composer.sendIn10')}
                      </button>
                      <button onClick={() => void doSend('delay', 3600)}>
                        <Send size={14} /> {t(locale, 'composer.sendIn1h')}
                      </button>
                      <button onClick={() => void doSend('schedule')}>
                        <Send size={14} /> {t(locale, 'composer.sendTomorrow')}
                      </button>
                    </div>
                  </>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  )
}

function tomorrowMorning(): number {
  const date = new Date()
  date.setDate(date.getDate() + 1)
  date.setHours(9, 0, 0, 0)
  return date.getTime()
}

function recipientHint(value: string): string {
  const parts = value
    .split(/[,;]/)
    .map((part) => emailOf(part.trim()))
    .filter(Boolean)
  if (!parts.length) return ''
  return parts.length === 1 ? parts[0] : `${parts[0]} +${parts.length - 1}`
}

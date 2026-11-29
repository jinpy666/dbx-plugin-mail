/**
 * 设置 → 账户：账户卡内的「身份与签名」折叠区。
 *
 * 身份：列表 + 新增/编辑（地址、显示名、Reply-To、自动抄送 Cc/Bcc）、
 * 设默认 From、删除（仅手动身份；provider 身份的编辑/删除由服务端管理，
 * 后端会拒绝并 toast）。签名：命名签名列表 + 富文本编辑（净化后的 HTML，
 * 仅内嵌图片）+「新邮件默认」「回复默认」两个开关。
 *
 * legacy 引擎没有对应接口：加载失败时整个折叠区隐藏（与 accountSync 同策略）。
 */
import { useEffect, useRef, useState } from 'react'
import { Bold, ChevronRight, Italic, Loader2, Pencil, Plus, Star, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { t } from '../../lib/i18n'
import { sanitizeComposerHtml } from '../../lib/html'
import {
  identityDelete,
  identityList,
  identitySave,
  identitySetDefault,
  signatureDelete,
  signatureList,
  signatureSave,
} from '../../lib/rpc/identity'
import type { CopyAddress, NamedSignature, SenderIdentity, SignatureDefaults } from '../../lib/rpc/identity'
import type { Account } from '../../lib/rpc'
import { useUI } from '../../stores/ui'
import '../../styles/identity.css'

const errText = (error: unknown) => (error instanceof Error ? error.message : String(error))

interface IdentityDraft {
  email: string
  displayName: string
  replyTo: string
  cc: string
  bcc: string
}

const emptyDraft: IdentityDraft = { email: '', displayName: '', replyTo: '', cc: '', bcc: '' }

const joinAddresses = (items: CopyAddress[]) =>
  items.map((item) => item.email).join(', ')

export function IdentitySection({ account }: { account: Account }) {
  const locale = useUI((state) => state.locale)
  const [open, setOpen] = useState(false)
  const [available, setAvailable] = useState<boolean | null>(null)
  const [identities, setIdentities] = useState<SenderIdentity[]>([])
  const [defaultEmail, setDefaultEmail] = useState<string | null>(null)
  const [accountCopies, setAccountCopies] = useState<{ cc: CopyAddress[]; bcc: CopyAddress[] }>({
    cc: [],
    bcc: [],
  })
  const [signatures, setSignatures] = useState<NamedSignature[]>([])
  const [defaults, setDefaults] = useState<SignatureDefaults>({ newId: null, replyId: null })
  const [draft, setDraft] = useState<IdentityDraft | null>(null)
  const [editingEmail, setEditingEmail] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [sigBusy, setSigBusy] = useState(false)

  const reload = async () => {
    const [identityResult, signatureResult] = await Promise.all([
      identityList(account.id),
      signatureList(account.id),
    ])
    setIdentities(identityResult.items)
    setDefaultEmail(identityResult.defaultEmail)
    setAccountCopies(identityResult.accountCopies ?? { cc: [], bcc: [] })
    setSignatures(signatureResult.items)
    setDefaults(signatureResult.defaults)
  }

  useEffect(() => {
    if (!open || available !== null) return
    let alive = true
    reload()
      .then(() => alive && setAvailable(true))
      .catch(() => {
        if (alive) setAvailable(false)
      })
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, account.id])

  const run = async (action: () => Promise<unknown>) => {
    setBusy(true)
    try {
      await action()
      await reload()
    } catch (error) {
      toast.error(errText(error))
    } finally {
      setBusy(false)
    }
  }

  const startEdit = (identity: SenderIdentity) => {
    setEditingEmail(identity.email)
    setDraft({
      email: identity.email,
      displayName: identity.displayName ?? '',
      replyTo: identity.replyToEmail ?? '',
      cc: joinAddresses(identity.cc ?? []),
      bcc: joinAddresses(identity.bcc ?? []),
    })
  }

  const submitIdentity = () => {
    if (!draft) return
    const split = (value: string) =>
      value
        .split(/[,;，；\s]+/)
        .map((item) => item.trim())
        .filter(Boolean)
    const payload = {
      email: draft.email.trim(),
      displayName: draft.displayName.trim() || undefined,
      replyTo: draft.replyTo.trim() || undefined,
      cc: split(draft.cc),
      bcc: split(draft.bcc),
    }
    if (!payload.email) {
      toast.error(t(locale, 'identity.emailRequired'))
      return
    }
    void run(async () => {
      await identitySave(account.id, payload)
      setDraft(null)
      setEditingEmail(null)
    })
  }

  const saveSignature = (
    target: Pick<NamedSignature, 'id' | 'name' | 'html'>,
    flags?: { isDefaultNew?: boolean; isDefaultReply?: boolean },
  ) => {
    if (!target.name.trim()) {
      toast.error(t(locale, 'signature.nameRequired'))
      return
    }
    setSigBusy(true)
    void signatureSave({
      accountId: account.id,
      id: target.id || undefined,
      name: target.name.trim(),
      body: target.html,
      ...flags,
    })
      .then((result) => {
        setDefaults(result.defaults)
        return reload()
      })
      .catch((error) => toast.error(errText(error)))
      .finally(() => setSigBusy(false))
  }

  const providerManaged = (identity: SenderIdentity) => identity.source === 'provider'

  return (
    <div className="acct-sync idn-section" data-role="identity-section">
      <button
        className="acct-sync-head"
        data-role="identity-section-head"
        onClick={() => {
          setOpen(!open)
        }}
      >
        <ChevronRight size={13} className={open ? 'rot' : ''} />
        <span>{t(locale, 'identity.section')}</span>
        {busy && <Loader2 size={11} className="spin" />}
      </button>
      {open && available !== false && (
        <div className="acct-sync-body">
          {/* ---------- 身份 ---------- */}
          <div className="idn-block-title">{t(locale, 'identity.title')}</div>
          {available === null ? (
            <div className="hint">{t(locale, 'identity.loading')}</div>
          ) : (
            <div className="idn-list">
              {identities.map((identity) => (
                <div className="idn-row" key={identity.email} data-role="identity-row">
                  <div className="idn-main">
                    <div className="idn-addr" data-role="identity-addr">
                      {identity.email}
                      {identity.email.toLowerCase() === (defaultEmail ?? '').toLowerCase() && (
                        <span className="idn-badge">{t(locale, 'identity.default')}</span>
                      )}
                      {identity.isPrimary && (
                        <span className="idn-badge muted">{t(locale, 'identity.primary')}</span>
                      )}
                    </div>
                    <div className="idn-sub">
                      {identity.displayName || '—'}
                      {identity.replyToEmail ? ` · ${t(locale, 'identity.replyTo')}: ${identity.replyToEmail}` : ''}
                    </div>
                    {(identity.cc?.length ?? 0) > 0 || (identity.bcc?.length ?? 0) > 0 ? (
                      <div className="idn-sub">
                        {identity.cc?.length ? `${t(locale, 'composer.cc')}: ${joinAddresses(identity.cc)}` : ''}
                        {identity.cc?.length && identity.bcc?.length ? ' · ' : ''}
                        {identity.bcc?.length ? `${t(locale, 'composer.bcc')}: ${joinAddresses(identity.bcc)}` : ''}
                      </div>
                    ) : null}
                  </div>
                  <button
                    className="icon-btn"
                    title={t(locale, 'identity.setDefault')}
                    data-role="identity-default"
                    disabled={busy || identity.email.toLowerCase() === (defaultEmail ?? '').toLowerCase()}
                    onClick={() => void run(() => identitySetDefault(account.id, identity.email))}
                  >
                    <Star size={14} />
                  </button>
                  <button
                    className="icon-btn"
                    title={t(locale, 'action.edit')}
                    onClick={() => startEdit(identity)}
                  >
                    <Pencil size={14} />
                  </button>
                  <button
                    className="icon-btn"
                    title={
                      providerManaged(identity)
                        ? t(locale, 'identity.providerManaged')
                        : t(locale, 'action.delete')
                    }
                    style={{ color: providerManaged(identity) ? undefined : 'var(--red)' }}
                    disabled={busy}
                    onClick={() => {
                      if (providerManaged(identity)) {
                        toast.info(t(locale, 'identity.providerManaged'))
                        return
                      }
                      void run(() => identityDelete(account.id, identity.email))
                    }}
                    data-role="identity-delete"
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              ))}
              {identities.length === 0 && <div className="hint">{t(locale, 'identity.empty')}</div>}
              {accountCopies.cc.length > 0 && (
                <div className="idn-sub">
                  {t(locale, 'identity.accountCopies')}: {joinAddresses(accountCopies.cc)}
                </div>
              )}
            </div>
          )}

          {/* 新增/编辑表单 */}
          {draft ? (
            <div className="idn-form" data-role="identity-form">
              <label className="idn-field">
                <span>{t(locale, 'identity.email')}</span>
                <input
                  className="input"
                  data-role="identity-email"
                  value={draft.email}
                  disabled={editingEmail !== null}
                  onChange={(event) => setDraft({ ...draft, email: event.target.value })}
                  placeholder="name@example.com"
                />
              </label>
              <label className="idn-field">
                <span>{t(locale, 'identity.displayName')}</span>
                <input
                  className="input"
                  data-role="identity-display"
                  value={draft.displayName}
                  onChange={(event) => setDraft({ ...draft, displayName: event.target.value })}
                />
              </label>
              <label className="idn-field">
                <span>{t(locale, 'identity.replyTo')}</span>
                <input
                  className="input"
                  data-role="identity-replyto"
                  value={draft.replyTo}
                  onChange={(event) => setDraft({ ...draft, replyTo: event.target.value })}
                />
              </label>
              <label className="idn-field">
                <span>{t(locale, 'identity.autoCc')}</span>
                <input
                  className="input"
                  data-role="identity-cc"
                  value={draft.cc}
                  onChange={(event) => setDraft({ ...draft, cc: event.target.value })}
                  placeholder={t(locale, 'identity.autoCcHint')}
                />
              </label>
              <label className="idn-field">
                <span>{t(locale, 'identity.autoBcc')}</span>
                <input
                  className="input"
                  data-role="identity-bcc"
                  value={draft.bcc}
                  onChange={(event) => setDraft({ ...draft, bcc: event.target.value })}
                  placeholder={t(locale, 'identity.autoBccHint')}
                />
              </label>
              <div className="idn-form-actions">
                <button className="btn btn-primary" data-role="identity-save" disabled={busy} onClick={() => submitIdentity()}>
                  {t(locale, 'action.save')}
                </button>
                <button className="btn" onClick={() => setDraft(null)}>
                  {t(locale, 'action.cancel')}
                </button>
              </div>
            </div>
          ) : (
            <button
              className="btn"
              style={{ marginTop: 8 }}
              data-role="identity-add"
              onClick={() => {
                setEditingEmail(null)
                setDraft({ ...emptyDraft })
              }}
            >
              <Plus size={13} /> {t(locale, 'identity.add')}
            </button>
          )}

          {/* ---------- 签名 ---------- */}
          <div className="idn-block-title" style={{ marginTop: 16 }}>
            {t(locale, 'signature.title')}
          </div>
          <div className="idn-list">
            {signatures.map((signature) => (
              <SignatureRow
                key={signature.id}
                signature={signature}
                defaults={defaults}
                busy={sigBusy}
                locale={locale}
                onSave={(name, html, flags) => saveSignature({ id: signature.id, name, html }, flags)}
                onDelete={() => {
                  setSigBusy(true)
                  void signatureDelete(account.id, signature.id)
                    .then(() => reload())
                    .catch((error) => toast.error(errText(error)))
                    .finally(() => setSigBusy(false))
                }}
                rowRole="signature-row"
              />
            ))}
            {available !== null && signatures.length === 0 && (
              <div className="hint">{t(locale, 'signature.empty')}</div>
            )}
          </div>
          <button
            className="btn"
            style={{ marginTop: 8 }}
            data-role="signature-add"
            onClick={() => saveSignature({ id: '', name: `${t(locale, 'signature.title')} ${signatures.length + 1}`, html: '' }, { isDefaultNew: signatures.length === 0 })}
          >
            <Plus size={13} /> {t(locale, 'signature.add')}
          </button>
          <div className="hint" style={{ marginTop: 6 }}>
            {t(locale, 'signature.defaultsHint', {
              new: signatures.find((signature) => signature.id === defaults.newId)?.name ?? t(locale, 'signature.none'),
              reply: signatures.find((signature) => signature.id === defaults.replyId)?.name ?? t(locale, 'signature.none'),
            })}
          </div>
        </div>
      )}
    </div>
  )
}

function SignatureRow({
  signature,
  defaults,
  busy,
  locale,
  onSave,
  onDelete,
  rowRole,
}: {
  signature: NamedSignature
  defaults: SignatureDefaults
  busy: boolean
  locale: string
  onSave: (
    name: string,
    html: string,
    flags?: { isDefaultNew?: boolean; isDefaultReply?: boolean },
  ) => void
  onDelete: () => void
  rowRole?: string
}) {
  const [editing, setEditing] = useState(false)
  const [name, setName] = useState(signature.name)
  const bodyRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    setName(signature.name)
  }, [signature.name])

  useEffect(() => {
    if (!editing) return
    const element = bodyRef.current
    if (element && element.innerHTML !== sanitizeComposerHtml(signature.html)) {
      element.innerHTML = sanitizeComposerHtml(signature.html)
    }
    // 仅进入编辑时灌入内容
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing])

  const exec = (command: string) => {
    bodyRef.current?.focus()
    document.execCommand(command, false)
  }

  if (!editing) {
    return (
      <div className="idn-row" data-role={rowRole}>
        <div className="idn-main">
          <div className="idn-addr" data-role="signature-name-label">
            {signature.name}
            {defaults.newId === signature.id && (
              <span className="idn-badge">{t(locale, 'signature.defaultNew')}</span>
            )}
            {defaults.replyId === signature.id && (
              <span className="idn-badge muted">{t(locale, 'signature.defaultReply')}</span>
            )}
          </div>
          <div className="idn-sub sig-preview" dangerouslySetInnerHTML={{ __html: sanitizeComposerHtml(signature.html) }} />
        </div>
        <button className="icon-btn" title={t(locale, 'action.edit')} data-role="signature-edit" onClick={() => setEditing(true)}>
          <Pencil size={14} />
        </button>
        <button
          className="icon-btn"
          title={t(locale, 'action.delete')}
          style={{ color: 'var(--red)' }}
          disabled={busy}
          onClick={onDelete}
          data-role="signature-delete"
        >
          <Trash2 size={14} />
        </button>
      </div>
    )
  }

  return (
    <div className="idn-row editing">
      <div className="idn-form" style={{ width: '100%' }}>
        <label className="idn-field">
          <span>{t(locale, 'signature.name')}</span>
          <input className="input" data-role="signature-name" value={name} onChange={(event) => setName(event.target.value)} />
        </label>
        <div className="sig-editor">
          <div className="sig-toolbar">
            <button className="icon-btn" title={t(locale, 'composer.bold')} onClick={() => exec('bold')}>
              <Bold size={13} />
            </button>
            <button className="icon-btn" title={t(locale, 'composer.italic')} onClick={() => exec('italic')}>
              <Italic size={13} />
            </button>
          </div>
          <div
            className="sig-body input"
            contentEditable
            suppressContentEditableWarning
            ref={bodyRef}
            data-role="signature-body"
            onInput={() => undefined}
          />
        </div>
        <div className="idn-form-actions">
          <button
            className="btn btn-primary"
            disabled={busy}
            data-role="signature-save"
            onClick={() => {
              const html = bodyRef.current?.innerHTML ?? ''
              setEditing(false)
              onSave(name, html)
            }}
          >
            {t(locale, 'action.save')}
          </button>
          <button
            className="btn"
            disabled={busy}
            data-role="signature-default-new"
            onClick={() => onSave(name, bodyRef.current?.innerHTML ?? '', { isDefaultNew: true })}
          >
            {t(locale, 'signature.setNewDefault')}
          </button>
          <button
            className="btn"
            disabled={busy}
            data-role="signature-default-reply"
            onClick={() => onSave(name, bodyRef.current?.innerHTML ?? '', { isDefaultReply: true })}
          >
            {t(locale, 'signature.setReplyDefault')}
          </button>
          <button className="btn" onClick={() => setEditing(false)}>
            {t(locale, 'action.cancel')}
          </button>
        </div>
      </div>
    </div>
  )
}

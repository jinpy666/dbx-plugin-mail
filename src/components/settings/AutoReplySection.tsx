/**
 * 设置 → 账户：单个账户的「自动回复」折叠区（B6）。
 *
 * 对标 core `auto_reply` / `set_auto_reply`（#239）：启用、起止时间、主题、
 * 正文、联系人/同域限定。服务端能力标注按 core 能力（Gmail/Microsoft/JMAP
 * 直接保存在服务器；IMAP 走应用自管 Sieve 脚本，可能要确认；POP3/本地
 * 不支持）。服务器要确认时返回 {ask}，用户确认后带 allow 重调。
 */
import { useEffect, useState } from 'react'
import { ChevronRight, Loader2 } from 'lucide-react'
import { toast } from 'sonner'
import { t } from '../../lib/i18n'
import {
  accountAutoReply,
  accountAutoReplySet,
  type AutoReplyCapability,
  type AutoReplySettings,
} from '../../lib/rpc/account'
import { useUI } from '../../stores/ui'

/** RFC 时间（yyyy-MM-ddTHH:mm）与毫秒的换算；空串表示不限。 */
function toDateTimeInput(ms: number | null): string {
  if (!ms) return ''
  const date = new Date(ms)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function fromDateTimeInput(value: string): number | null {
  if (!value) return null
  const ms = new Date(value).getTime()
  return Number.isFinite(ms) ? ms : null
}

export function AutoReplySection({ accountId }: { accountId: number }) {
  const locale = useUI((state) => state.locale)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [settings, setSettings] = useState<AutoReplySettings | null>(null)
  const [capability, setCapability] = useState<AutoReplyCapability | null>(null)
  /** W7：服务器 Sieve 确认的应用内二次确认（window.confirm 在沙箱 iframe 里被静默拦掉） */
  const [pendingAsk, setPendingAsk] = useState<{ ask: { kind: string; script?: string }; question: string } | null>(null)

  useEffect(() => {
    let alive = true
    accountAutoReply(accountId)
      .then(({ settings: loaded, capability: cap }) => {
        if (!alive) return
        setSettings(loaded)
        setCapability(cap)
      })
      .catch(() => {
        if (alive) setCapability(null)
      })
    return () => {
      alive = false
    }
  }, [accountId])

  const patch = (next: Partial<AutoReplySettings>) => {
    setSettings((current) => ({
      enabled: false,
      subject: '',
      text: '',
      startsAt: null,
      endsAt: null,
      contactsOnly: false,
      domainOnly: false,
      ...current,
      ...next,
    }))
  }

  const save = async (allow?: { kind: string; script?: string }) => {
    if (!settings) return
    setBusy(true)
    try {
      const result = await accountAutoReplySet(accountId, settings, allow as never)
      if (result.ask) {
        // IMAP Sieve 服务器要确认：应用内二次确认行（不用 window.confirm——
        // 沙箱 iframe 无 allow-modals 时它静默失效），明确问过再带 allow 重调。
        const question = result.ask.kind === 'runBefore'
          ? t(locale, 'settings.autoReplyConfirmRunBefore', { script: result.ask.script ?? '' })
          : t(locale, 'settings.autoReplyConfirmReplace')
        setPendingAsk({ ask: result.ask as { kind: string; script?: string }, question })
        return
      }
      setPendingAsk(null)
      setSettings((current) => (result.settings ? { ...current, ...result.settings } : current))
      toast.success(t(locale, 'settings.autoReplySaved'))
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  /** 二次确认行：确认 → 带 allow 重调；取消 → 回编辑态 */
  const confirmAsk = async () => {
    if (!pendingAsk) return
    const ask = pendingAsk.ask
    setPendingAsk(null)
    await save(ask)
  }

  const capabilityText = (cap: AutoReplyCapability | null): string =>
    cap === 'server'
      ? t(locale, 'settings.autoReplyServer')
      : cap === 'sieve'
        ? t(locale, 'settings.autoReplySieve')
        : t(locale, 'settings.autoReplyUnsupported')

  return (
    <div className="acct-sync">
      <button
        className="acct-sync-head"
        onClick={() => {
          setOpen(!open)
          if (open) setPendingAsk(null)
        }}
        data-test="auto-reply-fold"
      >
        <ChevronRight size={13} className={open ? 'rot' : ''} />
        <span>{t(locale, 'settings.autoReply')}</span>
        {busy && <Loader2 size={11} className="spin" />}
      </button>
      {open && settings && capability && (
        <div className="acct-sync-body">
          <div className="hint">{capabilityText(capability)}</div>          {capability !== 'none' && (
            <>
              <div className="setting-row">
                <div className="setting-main">
                  <div className="setting-name">{t(locale, 'settings.autoReplyEnable')}</div>
                </div>
                <div className="setting-control">
                  <button
                    className={`switch ${settings.enabled ? 'on' : ''}`}
                    data-test="auto-reply-enable"
                    aria-pressed={settings.enabled}
                    onClick={() => patch({ enabled: !settings.enabled })}
                  />
                </div>
              </div>
              <label className="acct-set-row">
                <span>{t(locale, 'settings.autoReplySubject')}</span>
                <input
                  className="input"
                  style={{ maxWidth: 220 }}
                  data-test="auto-reply-subject"
                  value={settings.subject}
                  onChange={(event) => patch({ subject: event.target.value })}
                />
              </label>
              <label className="acct-set-row">
                <span>{t(locale, 'settings.autoReplyText')}</span>
                <textarea
                  className="input"
                  style={{ maxWidth: 220, minHeight: 56 }}
                  data-test="auto-reply-text"
                  value={settings.text}
                  onChange={(event) => patch({ text: event.target.value })}
                />
              </label>
              <label className="acct-set-row">
                <span>{t(locale, 'settings.autoReplyStarts')}</span>
                <input
                  className="input"
                  type="datetime-local"
                  style={{ maxWidth: 200 }}
                  value={toDateTimeInput(settings.startsAt)}
                  onChange={(event) => patch({ startsAt: fromDateTimeInput(event.target.value) })}
                />
              </label>
              <label className="acct-set-row">
                <span>{t(locale, 'settings.autoReplyEnds')}</span>
                <input
                  className="input"
                  type="datetime-local"
                  style={{ maxWidth: 200 }}
                  value={toDateTimeInput(settings.endsAt)}
                  onChange={(event) => patch({ endsAt: fromDateTimeInput(event.target.value) })}
                />
              </label>
              <label className="acct-set-row">
                <span>{t(locale, 'settings.autoReplyContactsOnly')}</span>
                <input
                  type="checkbox"
                  checked={settings.contactsOnly}
                  onChange={(event) => patch({ contactsOnly: event.target.checked })}
                />
              </label>
              <label className="acct-set-row">
                <span>{t(locale, 'settings.autoReplyDomainOnly')}</span>
                <input
                  type="checkbox"
                  checked={settings.domainOnly}
                  onChange={(event) => patch({ domainOnly: event.target.checked })}
                />
              </label>
              {pendingAsk && (
                <div
                  className="acct-set-row"
                  data-test="auto-reply-confirm"
                  role="alertdialog"
                  aria-label={t(locale, 'settings.autoReplyConfirmTitle')}
                  aria-live="assertive"
                  style={{ flexDirection: 'column', alignItems: 'stretch', gap: 6 }}
                >
                  <span style={{ color: 'var(--ink-dim)' }}>{pendingAsk.question}</span>
                  <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
                    <button
                      type="button"
                      className="btn btn-danger btn-sm"
                      data-test="auto-reply-confirm-continue"
                      onClick={() => void confirmAsk()}
                    >
                      {t(locale, 'settings.autoReplyConfirmContinue')}
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      data-test="auto-reply-confirm-cancel"
                      onClick={() => setPendingAsk(null)}
                    >
                      {t(locale, 'action.cancel')}
                    </button>
                  </div>
                </div>
              )}
              <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                <button
                  className="btn btn-primary"
                  data-test="auto-reply-save"
                  disabled={busy}
                  onClick={() => void save()}
                >
                  {busy ? <Loader2 size={13} className="spin" /> : null}
                  {t(locale, 'action.save')}
                </button>
              </div>
            </>
          )}
        </div>
      )}
      {/* F14：能力探测失败（legacy 引擎等 capability=null）时不再渲染空白折叠体 */}
      {open && !capability && (
        <div className="acct-sync-body" data-test="auto-reply-unavailable">
          <div className="hint">{t(locale, 'acct.autoReplyUnavailable')}</div>
        </div>
      )}
    </div>
  )
}

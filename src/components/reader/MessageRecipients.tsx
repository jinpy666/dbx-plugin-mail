import { useEffect, useMemo, useRef, useState } from 'react'
import { Check, ChevronDown, ChevronUp, Copy } from 'lucide-react'
import { emailOf, nameOf } from '../../lib/format'
import { t } from '../../lib/i18n'
import { readerT } from '../../lib/i18n/reader'

export interface MessageRecipientsProps {
  toAddrs: string[]
  ccAddrs: string[]
  locale: string
  onCopy: (text: string, successMessage: string) => Promise<boolean>
}

interface RecipientGroup {
  key: 'to' | 'cc'
  label: string
  addrs: string[]
}

function cleanAddr(raw: string): string {
  return emailOf(raw) || raw.trim()
}

export function MessageRecipients({ toAddrs, ccAddrs, locale, onCopy }: MessageRecipientsProps) {
  const to = useMemo(() => toAddrs.map((item) => item.trim()).filter(Boolean), [toAddrs])
  const cc = useMemo(() => ccAddrs.map((item) => item.trim()).filter(Boolean), [ccAddrs])
  const all = useMemo(() => [...to, ...cc], [to, cc])
  const total = all.length

  const [expanded, setExpanded] = useState(false)
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const [singleOverflow, setSingleOverflow] = useState(false)
  const singleRef = useRef<HTMLSpanElement | null>(null)
  const timerRef = useRef<number | null>(null)

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current)
    }
  }, [])

  // 只有一个收件人时监测文本是否溢出：窄屏/超长地址也能展开查看完整内容。
  useEffect(() => {
    if (expanded || total !== 1 || cc.length > 0) {
      setSingleOverflow(false)
      return
    }
    const el = singleRef.current
    if (!el) return
    const check = () => setSingleOverflow(el.scrollWidth > el.clientWidth + 1)
    check()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(check)
    observer.observe(el)
    return () => observer.disconnect()
  }, [expanded, total, cc.length, to])

  const markCopied = (key: string) => {
    setCopiedKey(key)
    if (timerRef.current !== null) window.clearTimeout(timerRef.current)
    timerRef.current = window.setTimeout(() => {
      setCopiedKey((current) => (current === key ? null : current))
      timerRef.current = null
    }, 1500)
  }

  const copyOne = async (key: string, raw: string) => {
    const email = cleanAddr(raw)
    if (!email) return
    const ok = await onCopy(email, readerT(locale, 'reader.recipients.copiedOne', { address: email }))
    if (ok) markCopied(key)
  }

  const copyList = async (key: string, list: string[]) => {
    const emails = list.map(cleanAddr).filter(Boolean)
    if (!emails.length) return
    const message =
      emails.length === 1
        ? readerT(locale, 'reader.recipients.copiedOne', { address: emails[0] })
        : readerT(locale, 'reader.recipients.copiedAll', { count: emails.length })
    const ok = await onCopy(emails.join(', '), message)
    if (ok) markCopied(key)
  }

  if (total === 0) {
    return <div className="msg-to">{t(locale, 'reader.to')}: —</div>
  }

  if (!expanded) {
    if (total === 1 && cc.length === 0) {
      const raw = to[0]
      const email = cleanAddr(raw)
      const isCopied = copiedKey === 'single'
      return (
        <div className="msg-to-row" data-role="recipients-compact">
          <span className="msg-to-label">{t(locale, 'reader.to')}:</span>
          <span
            ref={singleRef}
            role="button"
            tabIndex={0}
            className={`msg-rcpt-inline${isCopied ? ' copied' : ''}`}
            title={readerT(locale, 'reader.recipients.copyOne', { address: email })}
            data-role="recipient-chip"
            onClick={() => {
              if (window.getSelection()?.toString()) return
              void copyOne('single', raw)
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault()
                void copyOne('single', raw)
              }
            }}
          >
            <span className="msg-rcpt-inline-text">{raw}</span>
            <span className="msg-rcpt-icon" aria-hidden="true">
              {isCopied ? <Check size={11} /> : <Copy size={11} />}
            </span>
          </span>
          {singleOverflow && (
            <button
              type="button"
              className="msg-to-pill"
              aria-expanded={false}
              title={readerT(locale, 'reader.recipients.expand')}
              data-role="recipients-toggle"
              onClick={() => setExpanded(true)}
            >
              <ChevronDown size={12} />
            </button>
          )}
        </div>
      )
    }

    const summaryText =
      `${t(locale, 'reader.to')}: ${to.join(', ') || '—'}` +
      (cc.length > 0 ? ` · ${t(locale, 'reader.cc')}: ${cc.join(', ')}` : '')

    return (
      <div className="msg-to-row" data-role="recipients-compact">
        <button
          type="button"
          className="msg-to-summary"
          title={readerT(locale, 'reader.recipients.expand')}
          aria-expanded={false}
          onClick={() => setExpanded(true)}
        >
          {summaryText}
        </button>
        <button
          type="button"
          className="msg-to-pill"
          aria-expanded={false}
          title={readerT(locale, 'reader.recipients.expand')}
          data-role="recipients-toggle"
          onClick={() => setExpanded(true)}
        >
          <span>{readerT(locale, 'reader.recipients.count', { count: total })}</span>
          <ChevronDown size={12} />
        </button>
        <button
          type="button"
          className={`msg-to-copy${copiedKey === '__all__' ? ' copied' : ''}`}
          title={readerT(locale, 'reader.recipients.copyAll')}
          aria-label={readerT(locale, 'reader.recipients.copyAll')}
          data-role="recipients-copy-all"
          onClick={() => void copyList('__all__', all)}
        >
          {copiedKey === '__all__' ? <Check size={12} /> : <Copy size={12} />}
        </button>
      </div>
    )
  }

  const groups: RecipientGroup[] = []
  if (to.length > 0) groups.push({ key: 'to', label: t(locale, 'reader.to'), addrs: to })
  if (cc.length > 0) groups.push({ key: 'cc', label: t(locale, 'reader.cc'), addrs: cc })
  const hasMultipleGroups = groups.length > 1

  return (
    <div className="msg-rcpt-panel" data-role="recipients-expanded">
      {groups.map((group, groupIndex) => {
        const groupKey = `__group_${group.key}__`
        const isFirst = groupIndex === 0
        return (
          <div className="msg-rcpt-group" key={group.key}>
            <div className="msg-rcpt-group-head">
              <span className="msg-rcpt-group-label">
                {group.label} ({group.addrs.length})
              </span>
              <span className="msg-rcpt-spacer" />
              <button
                type="button"
                className={`msg-rcpt-action${copiedKey === groupKey ? ' copied' : ''}`}
                data-role={`recipients-copy-${group.key}`}
                onClick={() => void copyList(groupKey, group.addrs)}
              >
                {copiedKey === groupKey ? <Check size={11} /> : <Copy size={11} />}
                <span>
                  {hasMultipleGroups
                    ? readerT(locale, 'reader.recipients.copy')
                    : readerT(locale, 'reader.recipients.copyAll')}
                </span>
              </button>
              {isFirst && hasMultipleGroups && (
                <button
                  type="button"
                  className={`msg-rcpt-action${copiedKey === '__all__' ? ' copied' : ''}`}
                  data-role="recipients-copy-all"
                  onClick={() => void copyList('__all__', all)}
                >
                  {copiedKey === '__all__' ? <Check size={11} /> : <Copy size={11} />}
                  <span>{readerT(locale, 'reader.recipients.copyAll')}</span>
                </button>
              )}
              {isFirst && (
                <button
                  type="button"
                  className="msg-rcpt-action"
                  aria-expanded={true}
                  data-role="recipients-collapse"
                  onClick={() => setExpanded(false)}
                >
                  <span>{readerT(locale, 'reader.recipients.collapse')}</span>
                  <ChevronUp size={12} />
                </button>
              )}
            </div>
            <div className="msg-rcpt-chips">
              {group.addrs.map((raw, index) => {
                const email = cleanAddr(raw)
                const name = nameOf(raw)
                const showName = Boolean(name && name.toLowerCase() !== email.toLowerCase())
                const chipKey = `${group.key}:${index}:${raw}`
                const isCopied = copiedKey === chipKey
                return (
                  <span
                    key={chipKey}
                    role="button"
                    tabIndex={0}
                    className={`msg-rcpt-chip${isCopied ? ' copied' : ''}`}
                    title={readerT(locale, 'reader.recipients.copyOne', { address: email })}
                    data-role="recipient-chip"
                    onClick={() => {
                      if (window.getSelection()?.toString()) return
                      void copyOne(chipKey, raw)
                    }}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault()
                        void copyOne(chipKey, raw)
                      }
                    }}
                  >
                    {showName ? (
                      <>
                        <span className="msg-rcpt-name">{name}</span>
                        <span className="msg-rcpt-email">&lt;{email}&gt;</span>
                      </>
                    ) : (
                      <span className="msg-rcpt-email">{email}</span>
                    )}
                    <span className="msg-rcpt-icon" aria-hidden="true">
                      {isCopied ? <Check size={11} /> : <Copy size={11} />}
                    </span>
                  </span>
                )
              })}
            </div>
          </div>
        )
      })}
    </div>
  )
}

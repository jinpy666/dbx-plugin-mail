/**
 * 消息源码查看器（B7）：等宽只读展示 `mail/source` 的 RFC822 原文，
 * 可复制全文；超过 2 MB 截断时显示提示。数据来自本地 sidecar / fixture，
 * 不发起任何额外网络请求。
 */
import { useEffect, useState } from 'react'
import { Check, Copy, Loader2, X } from 'lucide-react'
import { toast } from 'sonner'
import { t } from '../../lib/i18n'
import { formatBytes } from '../../lib/format'
import { mailSource } from '../../lib/rpc/render'
import type { MailSourceResult } from '../../lib/rpc/render'
import { copyText } from '../../lib/bridge'
import { useUI } from '../../stores/ui'

export function SourceModal({
  messageId,
  subject,
  onClose,
}: {
  messageId: number
  subject?: string
  onClose: () => void
}) {
  const locale = useUI((state) => state.locale)
  const [loading, setLoading] = useState(true)
  const [source, setSource] = useState<MailSourceResult | null>(null)
  const [error, setError] = useState('')
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    let alive = true
    setLoading(true)
    setError('')
    setSource(null)
    mailSource(messageId)
      .then((result) => {
        if (alive) setSource(result)
      })
      .catch((cause) => {
        if (alive) setError(cause instanceof Error ? cause.message : String(cause))
      })
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [messageId])

  // Esc 关闭
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        // 捕获阶段拦截：全局 Esc（document 冒泡）会关闭整个会话，这里只关源码视图。
        event.stopPropagation()
        onClose()
      }
    }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [onClose])

  const copyAll = async () => {
    if (!source) return
    const ok = await copyText(source.raw)
    if (!ok) {
      toast.error(t(locale, 'reader.sourceCopyFailed'))
      return
    }
    setCopied(true)
    toast.success(t(locale, 'toast.copied'))
    window.setTimeout(() => setCopied(false), 1600)
  }

  return (
    <div
      className="overlay"
      style={{ zIndex: 46 }}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div className="dialog source-dialog">
        <div className="dialog-head">
          <span className="dialog-title">{t(locale, 'reader.messageSource')}</span>
          {subject && <span className="source-subject">{subject}</span>}
          <button className="icon-btn" onClick={onClose} title={t(locale, 'action.close')}>
            <X size={16} />
          </button>
        </div>
        <div className="dialog-body source-body">
          {loading ? (
            <div className="source-loading">
              <Loader2 size={16} className="spin" />
            </div>
          ) : error ? (
            <div className="source-error">
              {t(locale, 'reader.sourceFailed', { message: error })}
            </div>
          ) : (
            <>
              {source?.truncated && (
                <div className="source-truncated">
                  {t(locale, 'reader.sourceTruncated', { size: formatBytes(source.size) })}
                </div>
              )}
              <pre className="source-raw">
                {source?.raw}
              </pre>
            </>
          )}
        </div>
        <div className="dialog-foot">
          <span className="source-meta">{source ? formatBytes(source.size) : ''}</span>
          <span className="grow" />
          <button
            className="btn btn-ghost btn-sm"
            onClick={() => void copyAll()}
            disabled={!source || loading}
            title={t(locale, 'reader.sourceCopy')}
          >
            {copied ? <Check size={14} /> : <Copy size={14} />} {t(locale, 'reader.sourceCopy')}
          </button>
          <button className="btn btn-sm" onClick={onClose}>
            {t(locale, 'action.close')}
          </button>
        </div>
      </div>
    </div>
  )
}

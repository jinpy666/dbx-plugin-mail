/**
 * 附件预览层（B7）：图片 lightbox / PDF 内嵌 / 文本展开，其余类型不进预览
 * （由调用方保持直接下载）。
 *
 * 远程内容红线：这里只消费 `mail/part`（readPart）取回的本地字节——图片转
 * data URL，PDF 走 blob object URL，文本直接解码；不发起任何未授权网络请求。
 */
import { useEffect, useState } from 'react'
import { Loader2, X } from 'lucide-react'
import { t } from '../../lib/i18n'
import { formatBytes } from '../../lib/format'
import { readPart } from '../../lib/rpc/mail'
import type { Attachment } from '../../lib/rpc'
import { useUI } from '../../stores/ui'

export type PreviewKind = 'image' | 'pdf' | 'text' | 'none'

/** 文本类扩展名兜底（mime 缺失/是 application/octet-stream 时） */
const TEXT_EXTENSIONS = /\.(txt|md|log|csv|json|xml|html?|eml)$/i

/** 依据 mime 与文件名判断可预览类型；'none' 表示保持直接下载。 */
export function classifyPreviewKind(mime: string, filename: string): PreviewKind {
  const type = (mime || '').toLowerCase()
  if (type.startsWith('image/')) return 'image'
  if (type === 'application/pdf' || /\.pdf$/i.test(filename)) return 'pdf'
  if (type.startsWith('text/')) return 'text'
  if (type === 'application/json' || type === 'application/xml') return 'text'
  if (!type || type === 'application/octet-stream') {
    if (TEXT_EXTENSIONS.test(filename)) return 'text'
  }
  return 'none'
}

function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64)
  const bytes = new Uint8Array(new ArrayBuffer(binary.length))
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index)
  }
  return bytes
}

interface PreviewState {
  kind: PreviewKind
  /** 图片 data URL / PDF blob object URL */
  src?: string
  /** 文本内容 */
  text?: string
}

export function PreviewLayer({
  messageId,
  file,
  onClose,
}: {
  messageId: number
  file: Attachment
  onClose: () => void
}) {
  const locale = useUI((state) => state.locale)
  const [state, setState] = useState<PreviewState | null>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    let alive = true
    let objectUrl: string | null = null
    setState(null)
    setError('')
    readPart(messageId, file.index)
      .then((part) => {
        if (!alive) return
        const kind = classifyPreviewKind(part.mime, file.filename)
        if (kind === 'image') {
          setState({ kind, src: `data:${part.mime};base64,${part.dataBase64}` })
          return
        }
        if (kind === 'pdf') {
          const blob = new Blob([base64ToBytes(part.dataBase64)], { type: 'application/pdf' })
          objectUrl = URL.createObjectURL(blob)
          setState({ kind, src: objectUrl })
          return
        }
        setState({ kind: 'text', text: new TextDecoder().decode(base64ToBytes(part.dataBase64)) })
      })
      .catch((cause) => {
        if (alive) setError(cause instanceof Error ? cause.message : String(cause))
      })
    return () => {
      alive = false
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [messageId, file.index, file.filename])

  // Esc 关闭
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        // 捕获阶段拦截：全局 Esc（document 冒泡）会关闭整个会话，这里只关预览。
        event.stopPropagation()
        onClose()
      }
    }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [onClose])

  return (
    <div
      className="overlay preview-overlay"
      style={{ zIndex: 47 }}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div className="preview-layer">
        <div className="preview-head">
          <span className="preview-title">{file.filename}</span>
          <span className="preview-meta">{formatBytes(file.size)}</span>
          <button className="icon-btn" onClick={onClose} title={t(locale, 'action.close')}>
            <X size={16} />
          </button>
        </div>
        <div className="preview-body">
          {error ? (
            <div className="preview-error">
              {t(locale, 'reader.previewFailed', { message: error })}
            </div>
          ) : !state ? (
            <div className="preview-loading">
              <Loader2 size={16} className="spin" />
            </div>
          ) : state.kind === 'image' ? (
            <img className="preview-image" src={state.src} alt={file.filename} />
          ) : state.kind === 'pdf' ? (
            <object className="preview-frame" type="application/pdf" data={state.src}>
              <div className="preview-fallback">{t(locale, 'reader.pdfFallback')}</div>
            </object>
          ) : (
            <pre className="preview-text">{state.text}</pre>
          )}
        </div>
      </div>
    </div>
  )
}

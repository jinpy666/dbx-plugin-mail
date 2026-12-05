/**
 * 邮件附件多格式预览层（参考 ssh/files 插件 SFTP 预览技术栈）：
 * - PDF / Office（Word/Excel/PPTX/RTF/ODT/ODS/ODP）/ CSV / TSV / OFD / XMind / 音视频 / HEIC / TIFF → @file-viewer/react
 * - 代码 / 日志 / 配置 / JSON / XML / HTML / EML / Markdown → CodeMirror 6（Markdown 支持渲染/源码切换）
 * - 常规图片 → 浏览器原生 <img>（Object URL）
 * - 未知二进制 → 前 512B 十六进制转储
 *
 * 远程内容红线：只消费 `mail/part`（readPart）取回的本地字节，不发起任何未授权网络请求。
 */
import { useCallback, useEffect, useState } from 'react'
import { Download, Maximize2, Minimize2, X } from 'lucide-react'
import { t } from '../../lib/i18n'
import { readerT } from '../../lib/i18n/reader'
import { formatBytes } from '../../lib/format'
import { base64ToBytes } from '../../lib/fileSave'
import { readPart } from '../../lib/rpc/mail'
import type { Attachment } from '../../lib/rpc'
import {
  isPreviewableAttachment,
  PREVIEW_CONFIRM_BYTES,
  PREVIEW_MAX_BYTES,
  resolveAttachmentPreview,
} from '../../lib/previewResolver'
import { useUI } from '../../stores/ui'
import {
  getSessionMarkdownView,
  isMarkdownAttachment,
  MultiFormatPreview,
  setSessionMarkdownView,
  type MarkdownViewMode,
} from '../preview/MultiFormatPreview'
import '../../styles/preview.css'

export type PreviewKind = 'image' | 'pdf' | 'office' | 'media' | 'text' | 'none'

/** 依据 mime 与文件名判断可预览类型；'none' 表示未知/压缩包/可执行文件，点击保持直接下载。 */
export function classifyPreviewKind(mime: string, filename: string): PreviewKind {
  if (!isPreviewableAttachment(mime, filename)) return 'none'
  const resolution = resolveAttachmentPreview(mime, filename)
  if (resolution.kind === 'unknown') return 'none'
  return resolution.kind
}

export function PreviewLayer({
  messageId,
  file,
  onClose,
  onDownload,
}: {
  messageId: number
  file: Attachment
  onClose: () => void
  onDownload?: (file: Attachment) => void
}) {
  const locale = useUI((state) => state.locale)
  const appearance = useUI((state) => state.appearance)
  const theme: 'light' | 'dark' = appearance === 'dark' ? 'dark' : 'light'

  const [bytes, setBytes] = useState<Uint8Array<ArrayBuffer> | null>(null)
  const [resolvedMime, setResolvedMime] = useState(file.mime || '')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [largeConfirmed, setLargeConfirmed] = useState(false)
  const [maximized, setMaximized] = useState(false)
  const [mdView, setMdView] = useState<MarkdownViewMode>(() => getSessionMarkdownView())

  const overCap = file.size > PREVIEW_MAX_BYTES
  const needsLargeConfirm = !overCap && file.size > PREVIEW_CONFIRM_BYTES && !largeConfirmed

  // 切换附件时重置大文件确认态与 Markdown 视图记忆
  useEffect(() => {
    setLargeConfirmed(false)
    setMdView(getSessionMarkdownView())
  }, [messageId, file.index])

  useEffect(() => {
    if (overCap || needsLargeConfirm) {
      setBytes(null)
      setLoading(false)
      setError('')
      return
    }
    let alive = true
    setBytes(null)
    setError('')
    setLoading(true)
    readPart(messageId, file.index)
      .then((part) => {
        if (!alive) return
        setResolvedMime(part.mime || file.mime || '')
        setBytes(base64ToBytes(part.dataBase64))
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
  }, [messageId, file.index, file.mime, overCap, needsLargeConfirm])

  // Esc 关闭（捕获阶段拦截，避免触发会话关闭快捷键）
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        onClose()
      }
    }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [onClose])

  const updateMdView = useCallback((next: MarkdownViewMode) => {
    setSessionMarkdownView(next)
    setMdView(next)
  }, [])

  const showMdToggle =
    !loading &&
    !error &&
    !overCap &&
    !needsLargeConfirm &&
    bytes !== null &&
    isMarkdownAttachment(resolvedMime, file.filename)

  return (
    <div
      className="overlay preview-overlay"
      style={{ zIndex: 47 }}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div className={`preview-layer${maximized ? ' maximized' : ''}`} data-test="attachment-preview">
        <div className="preview-head">
          <span className="preview-title" title={file.filename}>
            {file.filename || t(locale, 'misc.attachment')}
          </span>
          <span className="preview-meta">{formatBytes(file.size)}</span>
          {showMdToggle && (
            <div className="preview-md-toggle" role="group" data-test="md-toggle">
              <button
                type="button"
                className={mdView === 'render' ? 'active' : undefined}
                aria-pressed={mdView === 'render'}
                data-test="md-render"
                onClick={() => updateMdView('render')}
              >
                {readerT(locale, 'reader.preview.mdRender')}
              </button>
              <button
                type="button"
                className={mdView === 'source' ? 'active' : undefined}
                aria-pressed={mdView === 'source'}
                data-test="md-source"
                onClick={() => updateMdView('source')}
              >
                {readerT(locale, 'reader.preview.mdSource')}
              </button>
            </div>
          )}
          <div className="preview-head-actions">
            {onDownload && (
              <button
                type="button"
                className="icon-btn"
                title={t(locale, 'action.download')}
                aria-label={t(locale, 'action.download')}
                data-test="preview-download"
                onClick={() => onDownload(file)}
              >
                <Download size={15} />
              </button>
            )}
            <button
              type="button"
              className="icon-btn"
              title={readerT(locale, maximized ? 'reader.preview.restore' : 'reader.preview.maximize')}
              aria-label={readerT(locale, maximized ? 'reader.preview.restore' : 'reader.preview.maximize')}
              data-test="preview-maximize"
              onClick={() => setMaximized((value) => !value)}
            >
              {maximized ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
            </button>
            <button
              type="button"
              className="icon-btn"
              onClick={onClose}
              title={t(locale, 'action.close')}
              aria-label={t(locale, 'action.close')}
              data-test="preview-close"
            >
              <X size={16} />
            </button>
          </div>
        </div>
        <div className="preview-body">
          <MultiFormatPreview
            filename={file.filename}
            mime={resolvedMime}
            size={file.size}
            bytes={bytes}
            loading={loading}
            error={error}
            largeFile={needsLargeConfirm}
            overCap={overCap}
            theme={theme}
            locale={locale}
            mdView={mdView}
            onMdViewChange={updateMdView}
            onPreviewAnyway={() => setLargeConfirmed(true)}
            onDownload={onDownload ? () => onDownload(file) : undefined}
          />
        </div>
      </div>
    </div>
  )
}

/**
 * 通用多格式预览主体（参考 ssh/frontend/src/components/PreviewPane.vue）：
 * 被 Reader 的附件预览（PreviewLayer）与云盘/附件视图（FilesPreview）共用。
 *
 * 渲染车道：
 * - image：浏览器原生 <img>（object URL，卸载回收）
 * - codemirror：Markdown 渲染/源码切换 + CodeMirror 6 语法高亮（UTF-8 失败回退 GB18030）
 * - file-viewer：@file-viewer/react（PDF / Office Word / Excel / PPTX / CSV / TSV / OFD / XMind / RTF / 音视频 / HEIC / TIFF）
 * - hex：未知扩展启发式（可读文本 → CodeMirror；二进制 → 前 512B 十六进制转储）
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Download } from 'lucide-react'
import { formatBytes } from '../../lib/format'
import { t } from '../../lib/i18n'
import { readerT } from '../../lib/i18n/reader'
import {
  decodeTextBytes,
  hexDump,
  looksBinaryText,
  PREVIEW_MAX_BYTES,
  resolveAttachmentPreview,
  type PreviewResolution,
} from '../../lib/previewResolver'
import { CodeMirrorPreview } from './CodeMirrorPreview'
import { FileViewerPreview } from './FileViewerPreview'
import { MarkdownPreview } from './MarkdownPreview'

export type MarkdownViewMode = 'render' | 'source'

/** 会话级记忆：同会话多次打开 Markdown 附件沿用上次选择（与 ssh PreviewPane 一致）。 */
let sessionMarkdownView: MarkdownViewMode = 'render'

export function getSessionMarkdownView(): MarkdownViewMode {
  return sessionMarkdownView
}

export function setSessionMarkdownView(mode: MarkdownViewMode): void {
  sessionMarkdownView = mode
}

export interface MultiFormatPreviewProps {
  filename: string
  mime: string
  size?: number
  /** 已加载的原始字节（loading / largeFile / overCap / error 时可为 null） */
  bytes: Uint8Array<ArrayBuffer> | null
  loading: boolean
  error: string
  /** 超 32 MiB 二次确认态 */
  largeFile?: boolean
  /** 超 256 MiB 硬上限态 */
  overCap?: boolean
  theme: 'light' | 'dark'
  locale: string
  mdView: MarkdownViewMode
  onMdViewChange?: (view: MarkdownViewMode) => void
  onPreviewAnyway?: () => void
  onDownload?: () => void
  onViewerError?: (message: string) => void
}

export function isMarkdownAttachment(mime: string, filename: string): boolean {
  const resolution = resolveAttachmentPreview(mime, filename)
  return resolution.mime === 'text/markdown'
}

export function MultiFormatPreview({
  filename,
  mime,
  size,
  bytes,
  loading,
  error,
  largeFile = false,
  overCap = false,
  theme,
  locale,
  mdView,
  onMdViewChange,
  onPreviewAnyway,
  onDownload,
  onViewerError,
}: MultiFormatPreviewProps) {
  const [viewerError, setViewerError] = useState('')
  const resolution: PreviewResolution = useMemo(
    () => resolveAttachmentPreview(mime, filename),
    [mime, filename],
  )

  useEffect(() => {
    setViewerError('')
  }, [filename, mime, bytes])

  const effectiveMime = resolution.mime || mime || 'application/octet-stream'

  const decoded = useMemo(() => {
    if (!bytes) return null
    if (resolution.previewStrategy === 'image') {
      const blob = new Blob([bytes], { type: effectiveMime })
      return { mode: 'image' as const, blob }
    }
    if (resolution.previewStrategy === 'file-viewer') {
      const blob = new Blob([bytes], { type: effectiveMime })
      return { mode: 'viewer' as const, blob }
    }
    const { text, nonUtf8 } = decodeTextBytes(bytes)
    if (resolution.previewStrategy === 'hex' && looksBinaryText(text)) {
      return { mode: 'hex' as const, hex: hexDump(bytes.subarray(0, 512)) }
    }
    return { mode: 'text' as const, text, nonUtf8 }
  }, [bytes, resolution.previewStrategy, effectiveMime])

  const imageUrl = useMemo(() => {
    if (decoded?.mode !== 'image') return null
    return URL.createObjectURL(decoded.blob)
  }, [decoded])

  useEffect(() => {
    return () => {
      if (imageUrl) URL.revokeObjectURL(imageUrl)
    }
  }, [imageUrl])

  const handleViewerError = useCallback(
    (cause: unknown) => {
      const msg = cause instanceof Error ? cause.message : String(cause || '')
      const display = msg || readerT(locale, 'reader.preview.unsupported')
      setViewerError(display)
      onViewerError?.(display)
    },
    [locale, onViewerError],
  )

  const handleMarkdownError = useCallback(() => {
    setSessionMarkdownView('source')
    onMdViewChange?.('source')
  }, [onMdViewChange])

  const activeError = error || viewerError
  const isMarkdown = resolution.mime === 'text/markdown'

  if (loading) {
    return (
      <div className="preview-skeleton" aria-busy="true" data-test="preview-loading">
        {[0, 1, 2, 3, 4, 5, 6, 7].map((row) => (
          <span
            key={row}
            className="preview-skeleton-row"
            aria-hidden="true"
            style={{ width: `${100 - (row % 3) * 14}%` }}
          />
        ))}
      </div>
    )
  }

  if (overCap) {
    return (
      <div className="preview-notice" data-test="preview-overcap">
        <div className="preview-notice-title">
          {readerT(locale, 'reader.preview.overCap', { size: formatBytes(PREVIEW_MAX_BYTES) })}
        </div>
        <div className="preview-notice-hint">{readerT(locale, 'reader.preview.largeHint')}</div>
        {onDownload && (
          <div className="preview-notice-actions">
            <button type="button" className="btn btn-primary btn-sm" onClick={onDownload}>
              <Download size={13} />
              {t(locale, 'action.download')}
            </button>
          </div>
        )}
      </div>
    )
  }

  if (largeFile) {
    return (
      <div className="preview-notice" data-test="preview-large">
        <div className="preview-notice-title">
          {readerT(locale, 'reader.preview.largeNotice', { size: formatBytes(size ?? 0) })}
        </div>
        <div className="preview-notice-hint">{readerT(locale, 'reader.preview.largeHint')}</div>
        <div className="preview-notice-actions">
          {onDownload && (
            <button type="button" className="btn btn-primary btn-sm" onClick={onDownload}>
              <Download size={13} />
              {t(locale, 'action.download')}
            </button>
          )}
          {onPreviewAnyway && (
            <button
              type="button"
              className="btn btn-sm"
              data-test="preview-large-anyway"
              onClick={onPreviewAnyway}
            >
              {readerT(locale, 'reader.preview.previewAnyway')}
            </button>
          )}
        </div>
      </div>
    )
  }

  if (activeError) {
    return (
      <div className="preview-notice" data-test="preview-error">
        <div className="preview-notice-title preview-notice-error">
          {t(locale, 'reader.previewFailed', { message: activeError })}
        </div>
        {onDownload && (
          <div className="preview-notice-actions">
            <button type="button" className="btn btn-primary btn-sm" onClick={onDownload}>
              <Download size={13} />
              {t(locale, 'action.download')}
            </button>
          </div>
        )}
      </div>
    )
  }

  if (!decoded) {
    return (
      <div className="preview-notice" data-test="preview-empty">
        <div className="preview-notice-title">{readerT(locale, 'reader.preview.unsupported')}</div>
        {onDownload && (
          <div className="preview-notice-actions">
            <button type="button" className="btn btn-primary btn-sm" onClick={onDownload}>
              <Download size={13} />
              {t(locale, 'action.download')}
            </button>
          </div>
        )}
      </div>
    )
  }

  if (decoded.mode === 'image') {
    if (!imageUrl) return null
    return (
      <div className="preview-image-wrap" data-test="preview-image">
        <img className="preview-image" src={imageUrl} alt={filename} />
      </div>
    )
  }

  if (decoded.mode === 'viewer') {
    return (
      <div className="preview-viewer-wrap" data-test="preview-file-viewer">
        <FileViewerPreview
          source={decoded.blob}
          fileName={filename}
          mime={effectiveMime}
          theme={theme}
          locale={locale}
          className="preview-file-viewer"
          onError={handleViewerError}
        />
      </div>
    )
  }

  if (decoded.mode === 'hex') {
    return (
      <div className="preview-hex-wrap" data-test="preview-hex">
        <div className="preview-subbar">{readerT(locale, 'reader.preview.hexHint')}</div>
        <pre className="preview-hex">{decoded.hex}</pre>
      </div>
    )
  }

  return (
    <div className="preview-text-wrap">
      {decoded.nonUtf8 && (
        <div className="preview-subbar" data-test="preview-nonutf8">
          {readerT(locale, 'reader.preview.nonUtf8')}
        </div>
      )}
      {isMarkdown && mdView === 'render' ? (
        <MarkdownPreview text={decoded.text} onRenderError={handleMarkdownError} />
      ) : (
        <CodeMirrorPreview text={decoded.text} fileName={filename} theme={theme} />
      )}
    </div>
  )
}

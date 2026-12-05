/**
 * 云端文件预览层（B11 + 多格式增强）：
 * 与 Reader 附件预览共用 MultiFormatPreview（@file-viewer/react + CodeMirror 6 + Markdown + 图片 + Hex）。
 *
 * W7：下载走宿主 saveFile 优先（沙箱 iframe 里 <a download> 被静默拦截）；
 * 宿主失败时明确报错（F6：程序化锚点下载在沙箱里是死路，不再回退）。
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import type { MouseEvent } from 'react'
import { Download, Loader2, Maximize2, Minimize2, X } from 'lucide-react'
import { toast } from 'sonner'
import { t } from '../../lib/i18n'
import { readerT } from '../../lib/i18n/reader'
import { formatBytes } from '../../lib/format'
import { base64ToBytes, hasHostFileSave, saveBytesToHostPath } from '../../lib/fileSave'
import type { CloudFileItem, FileDownload } from '../../lib/rpc/filesbox'
import { useUI } from '../../stores/ui'
import {
  getSessionMarkdownView,
  isMarkdownAttachment,
  MultiFormatPreview,
  setSessionMarkdownView,
  type MarkdownViewMode,
} from '../preview/MultiFormatPreview'
import '../../styles/preview.css'

export function FilesPreview({
  file,
  data,
  onClose,
}: {
  file: CloudFileItem
  data: FileDownload
  onClose: () => void
}) {
  const locale = useUI((state) => state.locale)
  const appearance = useUI((state) => state.appearance)
  const theme: 'light' | 'dark' = appearance === 'dark' ? 'dark' : 'light'

  const filename = data.name || file.name
  const mime = data.mime || file.mime || ''
  const bytes = useMemo(() => base64ToBytes(data.dataBase64), [data.dataBase64])
  const [maximized, setMaximized] = useState(false)
  const [mdView, setMdView] = useState<MarkdownViewMode>(() => getSessionMarkdownView())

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

  const downloadHref = `data:${mime || 'application/octet-stream'};base64,${data.dataBase64}`
  const sizeLabel = file.size ? formatBytes(file.size) : formatBytes(bytes.byteLength)

  const triggerDownload = useCallback(async () => {
    if (hasHostFileSave()) {
      const saved = await saveBytesToHostPath(filename, bytes, mime || undefined)
      if (saved.status === 'host') {
        toast.success(t(locale, 'toast.savedTo', { path: saved.path ?? filename }))
      } else if (saved.status === null) {
        toast.info(t(locale, 'toast.saveCancelled'))
      } else {
        toast.error(t(locale, 'files.preview.saveFailed', { name: filename }))
      }
      return
    }
    const link = document.createElement('a')
    link.href = downloadHref
    link.download = filename
    link.click()
  }, [bytes, downloadHref, filename, locale, mime])

  const handleDownloadLink = async (event: MouseEvent<HTMLAnchorElement>) => {
    if (!hasHostFileSave()) return
    event.preventDefault()
    await triggerDownload()
  }

  const showMdToggle = isMarkdownAttachment(mime, filename)

  return (
    <div className="fls-preview-backdrop" data-testid="files-preview" onClick={onClose}>
      <div
        className={`fls-preview${maximized ? ' maximized' : ''}`}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="fls-preview-head">
          <span className="fls-preview-name" title={filename}>
            {filename}
          </span>
          {sizeLabel ? <span style={{ color: 'var(--ink-dim)' }}>{sizeLabel}</span> : null}
          {showMdToggle && (
            <div className="preview-md-toggle" role="group" data-test="md-toggle">
              <button
                type="button"
                className={mdView === 'render' ? 'active' : undefined}
                aria-pressed={mdView === 'render'}
                onClick={() => updateMdView('render')}
              >
                {readerT(locale, 'reader.preview.mdRender')}
              </button>
              <button
                type="button"
                className={mdView === 'source' ? 'active' : undefined}
                aria-pressed={mdView === 'source'}
                onClick={() => updateMdView('source')}
              >
                {readerT(locale, 'reader.preview.mdSource')}
              </button>
            </div>
          )}
          <a
            className="fls-btn"
            href={downloadHref}
            download={filename}
            title={t(locale, 'files.preview.downloadHint')}
            onClick={(event) => void handleDownloadLink(event)}
          >
            <Download size={14} />
            {t(locale, 'files.download')}
          </a>
          <button
            type="button"
            className="fls-icon-btn"
            onClick={() => setMaximized((value) => !value)}
            title={readerT(locale, maximized ? 'reader.preview.restore' : 'reader.preview.maximize')}
          >
            {maximized ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
          </button>
          <button
            type="button"
            className="fls-icon-btn"
            onClick={onClose}
            title={t(locale, 'files.preview.close')}
            data-testid="files-preview-close"
          >
            <X size={16} />
          </button>
        </div>
        <div className="fls-preview-body">
          <MultiFormatPreview
            filename={filename}
            mime={mime}
            size={file.size || bytes.byteLength}
            bytes={bytes}
            loading={false}
            error=""
            theme={theme}
            locale={locale}
            mdView={mdView}
            onMdViewChange={updateMdView}
            onDownload={() => void triggerDownload()}
          />
        </div>
      </div>
    </div>
  )
}

/** 下载中的轻量指示（视图内复用） */
export function FilesSpinner() {
  return <Loader2 size={14} className="fls-spin" style={{ animation: 'spin 1s linear infinite' }} />
}

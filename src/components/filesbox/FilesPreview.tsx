/**
 * 云端文件预览层（B11）：图片 data URL / PDF blob object URL / 文本解码。
 *
 * 复用 B7 PreviewLayer 的 `classifyPreviewKind`（不改该组件——它绑定
 * `mail/part` 的 messageId+index 取数，云端文件在 files/download 拿到
 * base64 后在本层渲染；语义与 B7 一致：不发起任何未授权网络请求）。
 *
 * W7：下载走宿主 saveFile 优先（沙箱 iframe 里 <a download> 被静默拦截）；
 * 宿主失败时明确报错（F6：程序化锚点下载在沙箱里是死路，不再回退）。
 */
import { useEffect, useMemo, useState } from 'react'
import type { MouseEvent } from 'react'
import { Download, Loader2, X } from 'lucide-react'
import { toast } from 'sonner'
import { t } from '../../lib/i18n'
import { formatBytes } from '../../lib/format'
import { classifyPreviewKind } from '../reader/PreviewLayer'
import { base64ToBytes, hasHostFileSave, saveBytesToHostPath } from '../../lib/fileSave'
import type { CloudFileItem, FileDownload } from '../../lib/rpc/filesbox'
import { useUI } from '../../stores/ui'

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
  const mime = data.mime || file.mime || ''
  const kind = classifyPreviewKind(mime, data.name || file.name)
  const [text, setText] = useState('')

  useEffect(() => {
    if (kind === 'text') {
      setText(new TextDecoder().decode(base64ToBytes(data.dataBase64)))
    }
  }, [kind, data.dataBase64])

  /** PDF 走 blob object URL（与 B7 相同），关闭/重渲染时回收 */
  const blobUrl = useMemo(() => {
    if (kind !== 'pdf') return null
    const blob = new Blob([base64ToBytes(data.dataBase64)], { type: mime || 'application/pdf' })
    const url = URL.createObjectURL(blob)
    return url
  }, [kind, mime, data.dataBase64])

  useEffect(() => () => {
    if (blobUrl) URL.revokeObjectURL(blobUrl)
  }, [blobUrl])

  const downloadHref = `data:${mime || 'application/octet-stream'};base64,${data.dataBase64}`
  const sizeLabel = file.size ? formatBytes(file.size) : ''

  /** W7：宿主 saveFile 优先的下载；取消不提示路径。F6：宿主失败时不再程序化
   *  触发 <a download>——沙箱 iframe 里它被静默拦掉（死路），改为明确报错；
   *  云盘文件字节只在插件侧（files/download），没有附件那样的后端落盘 RPC。 */
  const handleDownload = async (event: MouseEvent<HTMLAnchorElement>, name: string) => {
    if (!hasHostFileSave()) return /* 无能力：保持 <a download> 原行为 */
    event.preventDefault()
    const saved = await saveBytesToHostPath(name, base64ToBytes(data.dataBase64), mime || undefined)
    if (saved.status === 'host') {
      toast.success(t(locale, 'toast.savedTo', { path: saved.path ?? name }))
    } else if (saved.status === null) {
      toast.info(t(locale, 'toast.saveCancelled'))
    } else {
      toast.error(t(locale, 'files.preview.saveFailed', { name }))
    }
  }

  return (
    <div className="fls-preview-backdrop" data-testid="files-preview" onClick={onClose}>
      <div className="fls-preview" onClick={(event) => event.stopPropagation()}>
        <div className="fls-preview-head">
          <span className="fls-preview-name" title={file.name}>
            {data.name || file.name}
          </span>
          {sizeLabel ? <span style={{ color: 'var(--ink-dim)' }}>{sizeLabel}</span> : null}
          <a
            className="fls-btn"
            href={downloadHref}
            download={data.name || file.name}
            title={t(locale, 'files.preview.downloadHint')}
            onClick={(event) => void handleDownload(event, data.name || file.name)}
          >
            <Download size={14} />
            {t(locale, 'files.download')}
          </a>
          <button className="fls-icon-btn" onClick={onClose} title={t(locale, 'files.preview.close')} data-testid="files-preview-close">
            <X size={16} />
          </button>
        </div>
        <div className="fls-preview-body">
          {kind === 'image' ? (
            <img src={`data:${mime};base64,${data.dataBase64}`} alt={file.name} />
          ) : kind === 'pdf' && blobUrl ? (
            <iframe src={blobUrl} title={file.name} />
          ) : kind === 'text' ? (
            <div className="fls-preview-text">{text}</div>
          ) : (
            <div className="fls-empty">
              <p>{t(locale, 'files.preview.tooLarge')}</p>
              <a
                className="fls-btn"
                href={downloadHref}
                download={data.name || file.name}
                onClick={(event) => void handleDownload(event, data.name || file.name)}
              >
                <Download size={14} />
                {t(locale, 'files.preview.downloadHint')}
              </a>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

/** 下载中的轻量指示（视图内复用） */
export function FilesSpinner() {
  return <Loader2 size={14} className="fls-spin" style={{ animation: 'spin 1s linear infinite' }} />
}

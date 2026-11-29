/**
 * B11 填充：文件顶层视图（JMAP/WebDAV 存储浏览、邮件附件搜索、离线、
 * 预览、链接服务）。
 *
 * 布局：顶部工具行（账户选择 / 搜索 / 上传 / 链接服务 / 刷新 / 配额）+
 * 面包屑 + 目录列表；搜索提交后分「邮件附件 / 当前目录」两个分区展示。
 * 点击文件 → files/download 取字节 → FilesPreview 预览层（B7 分类语义）。
 * 能力探测不可用时显示说明卡，不渲染任何入口功能（不假装支持）。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  ChevronRight,
  File as FileIcon,
  FileDown,
  FileText,
  Folder,
  Image as ImageIcon,
  Link2,
  Loader2,
  RefreshCw,
  Share2,
  Upload,
  WifiOff,
} from 'lucide-react'
import { toast } from 'sonner'
import { t } from '../../lib/i18n'
import { formatBytes } from '../../lib/format'
import { useUI } from '../../stores/ui'
import {
  filesCapabilities,
  filesDownload,
  filesList,
  filesOfflineSet,
  filesSearch,
  filesUpload,
  linkShare,
  type CloudFileItem,
  type FilesCapabilities,
  type FilesListing,
} from '../../lib/rpc/filesbox'
import { FilesPreview } from '../filesbox/FilesPreview'
import { LinkServicesPanel } from '../filesbox/LinkServicesPanel'
import '../../styles/files.css'

const MIN = 60_000

function modifiedLabel(value: CloudFileItem['modifiedAt'], locale: string): string {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  const sameDay = Date.now() - date.getTime() < 24 * 60 * MIN
  return new Intl.DateTimeFormat(locale, sameDay
    ? { hour: '2-digit', minute: '2-digit' }
    : { month: 'short', day: 'numeric' }).format(date)
}

function rowIcon(item: CloudFileItem) {
  const mime = (item.mime ?? '').toLowerCase()
  if (item.kind === 'dir') return <Folder size={16} className="is-dir" />
  if (mime.startsWith('image/')) return <ImageIcon size={16} />
  if (mime.startsWith('text/') || /\.md$|\.csv$|\.txt$|\.log$/i.test(item.name)) return <FileText size={16} />
  return <FileIcon size={16} />
}

export function FilesView() {
  const locale = useUI((state) => state.locale)
  const [caps, setCaps] = useState<FilesCapabilities | null>(null)
  const [probeFailed, setProbeFailed] = useState(false)
  const [accountId, setAccountId] = useState<number | null>(null)
  const [path, setPath] = useState('/')
  const [listing, setListing] = useState<FilesListing | null>(null)
  const [loading, setLoading] = useState(true)
  const [searchText, setSearchText] = useState('')
  const [attachmentHits, setAttachmentHits] = useState<CloudFileItem[] | null>(null)
  const [preview, setPreview] = useState<{ file: CloudFileItem; data: Awaited<ReturnType<typeof filesDownload>> } | null>(null)
  const [opening, setOpening] = useState<string | null>(null)
  const [showLinks, setShowLinks] = useState(false)
  const [busyIds, setBusyIds] = useState<Set<string>>(new Set())
  const uploadRef = useRef<HTMLInputElement>(null)

  /* 能力探测 */
  useEffect(() => {
    let alive = true
    filesCapabilities()
      .then((result) => {
        if (!alive) return
        setCaps(result)
        if (result.available && result.accounts.length > 0) setAccountId(result.accounts[0].accountId)
      })
      .catch(() => alive && setProbeFailed(true))
    return () => {
      alive = false
    }
  }, [])

  const openDir = useCallback(async (target: string) => {
    if (accountId == null) return
    setLoading(true)
    try {
      const result = await filesList({ accountId, path: target })
      setListing(result)
      setPath(result.path || target)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t(locale, 'files.errorGeneric'))
    } finally {
      setLoading(false)
    }
  }, [accountId, locale])

  /* 账户变化 → 回根目录 */
  useEffect(() => {
    if (accountId != null) void openDir('/')
  }, [accountId, openDir])

  const loadMore = async () => {
    if (accountId == null || !listing?.cursor) return
    setLoading(true)
    try {
      const result = await filesList({ accountId, path, cursor: listing.cursor })
      setListing({
        ...result,
        items: [...listing.items, ...result.items.filter((item) => !listing.items.some((prev) => prev.id === item.id))],
      })
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t(locale, 'files.errorGeneric'))
    } finally {
      setLoading(false)
    }
  }

  const submitSearch = async () => {
    const query = searchText.trim()
    if (!query) {
      setAttachmentHits(null)
      return
    }
    setLoading(true)
    try {
      const result = await filesSearch({ query, ...(accountId != null ? { accountId } : {}) })
      setAttachmentHits(result.items)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t(locale, 'files.errorGeneric'))
    } finally {
      setLoading(false)
    }
  }

  const clearSearch = () => {
    setSearchText('')
    setAttachmentHits(null)
  }

  const openFile = async (item: CloudFileItem) => {
    if (opening) return
    setOpening(item.id)
    try {
      const data = await filesDownload({
        id: item.id,
        source: item.source ?? 'storage',
        ...(item.accountId != null ? { accountId: item.accountId } : accountId != null ? { accountId } : {}),
      })
      setPreview({ file: item, data })
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t(locale, 'files.errorGeneric'))
    } finally {
      setOpening(null)
    }
  }

  const toggleOffline = async (item: CloudFileItem) => {
    const account = item.accountId ?? accountId
    if (account == null || busyIds.has(item.id)) return
    setBusyIds((prev) => new Set(prev).add(item.id))
    try {
      await filesOfflineSet({ id: item.id, offline: !item.offline, accountId: account })
      const apply = (entry: CloudFileItem) =>
        entry.id === item.id ? { ...entry, offline: !entry.offline } : entry
      setListing((prev) => prev ? { ...prev, items: prev.items.map(apply) } : prev)
      setAttachmentHits((prev) => prev ? prev.map(apply) : prev)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t(locale, 'files.errorGeneric'))
    } finally {
      setBusyIds((prev) => {
        const next = new Set(prev)
        next.delete(item.id)
        return next
      })
    }
  }

  const shareFile = async (item: CloudFileItem) => {
    const account = item.accountId ?? accountId
    if (account == null) return
    try {
      const result = await linkShare({
        fileId: item.id,
        source: item.source ?? 'storage',
        accountId: account,
      })
      try {
        void navigator.clipboard?.writeText(result.url)
      } catch {
        /* 剪贴板不可用只影响复制 */
      }
      toast.success(`${t(locale, 'files.shareDone', { name: result.name })} ${result.url}`)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t(locale, 'files.errorGeneric'))
    }
  }

  const uploadFile = async (file: globalThis.File) => {
    if (accountId == null) return
    try {
      const bytes = new Uint8Array(await file.arrayBuffer())
      let binary = ''
      const chunk = 0x8000
      for (let offset = 0; offset < bytes.length; offset += chunk) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk))
      }
      const dataBase64 = btoa(binary)
      const result = await filesUpload({ accountId, path, name: file.name, dataBase64 })
      toast.success(t(locale, 'files.uploadDone', { name: result.item?.name ?? file.name }))
      await openDir(path)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t(locale, 'files.errorGeneric'))
    }
  }

  /* ---- 渲染：能力探测 ---- */
  if (probeFailed || (caps && !caps.available)) {
    return (
      <div className="fls-root">
        <div className="fls-unavailable" data-testid="files-unavailable">
          <WifiOff size={22} />
          <h2>{t(locale, 'files.unavailable.title')}</h2>
          <p>{t(locale, 'files.unavailable.reason', { reason: caps?.reason ?? '' })}</p>
          <p>{t(locale, 'files.unavailable.hint')}</p>
        </div>
      </div>
    )
  }

  if (!caps || accountId == null) {
    return (
      <div className="fls-root">
        <div className="fls-empty" data-testid="files-loading">
          <Loader2 size={18} />
          {t(locale, 'files.loading')}
        </div>
      </div>
    )
  }

  const dirHits =
    attachmentHits !== null && listing
      ? listing.items.filter((item) => item.name.toLowerCase().includes(searchText.trim().toLowerCase()))
      : null
  const showSearch = attachmentHits !== null
  const accounts = caps.accounts

  return (
    <div className="fls-root" data-testid="files-view">
      <div className="fls-toolbar">
        <span className="fls-title">{t(locale, 'files.title')}</span>
        <select
          className="fls-account-select"
          value={accountId ?? 0}
          onChange={(event) => {
            clearSearch()
            setListing(null)
            setPath('/')
            setAccountId(Number(event.target.value))
          }}
          data-testid="files-account"
        >
          {accounts.map((account) => (
            <option key={account.accountId} value={account.accountId}>
              {account.displayName || account.email}
            </option>
          ))}
        </select>
        <span className="fls-badge" title={caps.kinds.map((kind) => t(locale, `files.kind.${kind}`)).join(' · ')}>
          {caps.kinds.map((kind) => t(locale, `files.kind.${kind}`)).join(' · ')}
        </span>
        <input
          className="fls-search"
          value={searchText}
          placeholder={t(locale, 'files.search.placeholder')}
          onChange={(event) => setSearchText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') void submitSearch()
            if (event.key === 'Escape') clearSearch()
          }}
          data-testid="files-search"
        />
        {showSearch ? (
          <button className="fls-btn" onClick={clearSearch} title={t(locale, 'files.search.attachments')} data-testid="files-search-clear">
            ✕
          </button>
        ) : null}
        <input
          ref={uploadRef}
          type="file"
          style={{ display: 'none' }}
          onChange={(event) => {
            const file = event.target.files?.[0]
            if (file) void uploadFile(file)
            event.target.value = ''
          }}
        />
        <button className="fls-btn" onClick={() => uploadRef.current?.click()} data-testid="files-upload" disabled={!listing?.canCreate}>
          <Upload size={14} />
          {t(locale, 'files.upload')}
        </button>
        <button className="fls-btn" onClick={() => setShowLinks(true)} data-testid="files-links-open">
          <Link2 size={14} />
          {t(locale, 'files.links.title')}
        </button>
        <button
          className="fls-btn"
          onClick={() => void openDir(path)}
          title={t(locale, 'files.refresh')}
          data-testid="files-refresh"
        >
          <RefreshCw size={14} />
        </button>
        {listing?.quota ? <span className="fls-quota">{t(locale, 'files.quota', { quota: listing.quota })}</span> : null}
      </div>

      <div className="fls-main">
        <div className="fls-breadcrumb" data-testid="files-breadcrumb">
          <button className="fls-crumb" onClick={() => void openDir('/')}>
            {t(locale, 'files.breadcrumb.root')}
          </button>
          {listing?.breadcrumb.map((segment, index) => (
            <span key={`${segment}-${index}`} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <ChevronRight size={12} />
              {index === listing.breadcrumb.length - 1 ? (
                <span className="fls-crumb-current">{segment}</span>
              ) : (
                <button className="fls-crumb" onClick={() => void openDir(`/${listing.breadcrumb.slice(0, index + 1).join('/')}`)}>
                  {segment}
                </button>
              )}
            </span>
          ))}
          {listing?.offlineView ? (
            <span className="fls-badge" style={{ marginLeft: 'auto' }}>
              <WifiOff size={11} />
              {t(locale, 'files.list.offlineView')}
            </span>
          ) : null}
        </div>

        <div className="fls-scroll" data-testid="files-list">
          {showSearch ? (
            <>
              <div className="fls-section-title">{t(locale, 'files.search.attachments')}</div>
              {attachmentHits.length === 0 ? (
                <div className="fls-empty">{t(locale, 'files.search.empty')}</div>
              ) : (
                attachmentHits.map((item) => (
                  <div key={`att-${item.id}`} className="fls-row" data-testid="files-attachment-row">
                    <button className="fls-row-main" onClick={() => void openFile(item)} data-testid="files-attachment-open">
                      <span className="fls-row-icon">{rowIcon(item)}</span>
                      <span className="fls-row-name">
                        {item.name}
                        <span className="fls-row-sub">
                          {t(locale, 'files.search.sender')}: {item.sender} · {item.subject}
                          {item.cached ? ` · ${t(locale, 'files.search.cached')}` : ''}
                        </span>
                      </span>
                    </button>
                    <span className="fls-row-meta">
                      <span>{item.size ? formatBytes(item.size) : ''}</span>
                      <span>{modifiedLabel(item.modifiedAt, locale)}</span>
                      <span className="fls-actions">
                        <button className="fls-switch" onClick={() => void toggleOffline(item)} data-testid="files-offline">
                          {item.offline ? t(locale, 'files.list.offline') : t(locale, 'files.offline.keep')}
                        </button>
                        <button className="fls-icon-btn" onClick={() => void shareFile(item)} title={t(locale, 'files.share')} data-testid="files-share">
                          <Share2 size={14} />
                        </button>
                        <button className="fls-icon-btn" onClick={() => void openFile(item)} title={t(locale, 'files.download')} data-testid="files-download">
                          <FileDown size={14} />
                        </button>
                      </span>
                    </span>
                  </div>
                ))
              )}
              {dirHits && dirHits.length > 0 ? (
                <>
                  <div className="fls-section-title">{t(locale, 'files.search.storage')}</div>
                  {dirHits.map((item) => (
                    <button key={`dir-${item.id}`} className="fls-row" onClick={() => void openDir(item.path ?? '/')} data-testid="files-dir-hit">
                      <span className="fls-row-icon">{rowIcon(item)}</span>
                      <span className="fls-row-name">{item.name}</span>
                      <span className="fls-row-meta">
                        <span>{item.size ? formatBytes(item.size) : ''}</span>
                      </span>
                    </button>
                  ))}
                </>
              ) : null}
            </>
          ) : (
            <>
              {!loading && listing && listing.items.length === 0 ? (
                <div className="fls-empty">{t(locale, 'files.list.empty')}</div>
              ) : null}
              {(listing?.items ?? []).map((item) => (
                <div
                  key={item.id}
                  className="fls-row"
                  data-testid="files-row"
                  data-name={item.name}
                  data-kind={item.kind}
                >
                  <button
                    className="fls-row-main"
                    onClick={() => (item.kind === 'dir' ? void openDir(item.path ?? '/') : void openFile(item))}
                  >
                    <span className="fls-row-icon">{rowIcon(item)}</span>
                    <span className="fls-row-name">
                      {item.name}
                      {item.offline ? (
                        <span className="fls-row-sub">
                          <WifiOff size={10} style={{ verticalAlign: -1 }} /> {t(locale, 'files.list.offline')}
                        </span>
                      ) : null}
                    </span>
                  </button>
                  <span className="fls-row-meta">
                    <span>{item.kind === 'file' && item.size ? formatBytes(item.size) : ''}</span>
                    <span>{modifiedLabel(item.modifiedAt, locale)}</span>
                    <span className="fls-actions">
                      <button
                        className={`fls-switch${item.offline ? ' is-on' : ''}`}
                        onClick={() => void toggleOffline(item)}
                        title={item.offline ? t(locale, 'files.offline.release') : t(locale, 'files.offline.keep')}
                        data-testid="files-offline"
                      >
                        {busyIds.has(item.id) ? <Loader2 size={12} /> : null}
                        {item.offline ? t(locale, 'files.list.offline') : t(locale, 'files.offline.keep')}
                      </button>
                      <button className="fls-icon-btn" onClick={() => void shareFile(item)} title={t(locale, 'files.share')} data-testid="files-share">
                        <Share2 size={14} />
                      </button>
                      {item.kind === 'file' ? (
                        <button className="fls-icon-btn" onClick={() => void openFile(item)} title={t(locale, 'files.download')} data-testid="files-download">
                          <FileDown size={14} />
                        </button>
                      ) : null}
                    </span>
                  </span>
                </div>
              ))}
              {listing?.cursor ? (
                <div className="fls-empty">
                  <button className="fls-btn" onClick={() => void loadMore()} data-testid="files-more">
                    {t(locale, 'files.loadMore')}
                  </button>
                </div>
              ) : null}
            </>
          )}
          {loading && !listing ? (
            <div className="fls-empty">
              <Loader2 size={18} />
              {t(locale, 'files.loading')}
            </div>
          ) : null}
        </div>
      </div>

      {preview ? <FilesPreview file={preview.file} data={preview.data} onClose={() => setPreview(null)} /> : null}
      {showLinks ? <LinkServicesPanel onClose={() => setShowLinks(false)} /> : null}
    </div>
  )
}

/**
 * 链接服务面板（B11）：列出 core links 服务（Nextcloud / Google Drive /
 * OneDrive），添加走应用密码直连（`link/add`），移除走 `link/remove`。
 * 分享入口在文件行上（`link/share`），本面板只管服务本身。
 */
import { useEffect, useState } from 'react'
import { Link2, Loader2, Plus, Trash2, X } from 'lucide-react'
import { toast } from 'sonner'
import { t } from '../../lib/i18n'
import { linkAdd, linkList, linkRemove, type LinkServiceInfo } from '../../lib/rpc/filesbox'
import { useUI } from '../../stores/ui'

export function LinkServicesPanel({
  onClose,
  onChanged,
}: {
  onClose: () => void
  onChanged?: (services: LinkServiceInfo[]) => void
}) {
  const locale = useUI((state) => state.locale)
  const [services, setServices] = useState<LinkServiceInfo[]>([])
  const [loading, setLoading] = useState(true)
  const [adding, setAdding] = useState(false)
  const [serverUrl, setServerUrl] = useState('')
  const [loginName, setLoginName] = useState('')
  const [appPassword, setAppPassword] = useState('')
  const [busy, setBusy] = useState(false)

  const kindLabel = (kind: LinkServiceInfo['kind']) => t(locale, `files.links.kind.${kind}`)

  const refresh = async () => {
    setLoading(true)
    try {
      const result = await linkList()
      setServices(result.items)
      onChanged?.(result.items)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t(locale, 'files.errorGeneric'))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void refresh()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const submit = async () => {
    if (!serverUrl.trim() || !loginName.trim() || !appPassword.trim()) return
    setBusy(true)
    try {
      const result = await linkAdd({
        serverUrl: serverUrl.trim(),
        loginName: loginName.trim(),
        appPassword: appPassword.trim(),
      })
      toast.success(t(locale, 'files.links.added', { name: result.service.displayName }))
      setServerUrl('')
      setLoginName('')
      setAppPassword('')
      setAdding(false)
      await refresh()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t(locale, 'files.errorGeneric'))
    } finally {
      setBusy(false)
    }
  }

  const remove = async (id: number) => {
    try {
      await linkRemove(id)
      toast.success(t(locale, 'files.links.removed'))
      await refresh()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t(locale, 'files.errorGeneric'))
    }
  }

  return (
    <div className="fls-links-backdrop" data-testid="files-links" onClick={onClose}>
      <div className="fls-links-panel" onClick={(event) => event.stopPropagation()}>
        <div style={{ display: 'flex', alignItems: 'center' }}>
          <h2>
            <Link2 size={15} style={{ verticalAlign: -2, marginRight: 6 }} />
            {t(locale, 'files.links.title')}
          </h2>
          <button className="fls-icon-btn" style={{ marginLeft: 'auto' }} onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        {loading ? (
          <div className="fls-empty">
            <Loader2 size={16} />
          </div>
        ) : services.length === 0 && !adding ? (
          <p style={{ margin: 0, fontSize: 13, color: 'var(--ink-dim)', lineHeight: 1.6 }}>
            {t(locale, 'files.links.empty')}
          </p>
        ) : (
          services.map((service) => (
            <div className="fls-service" key={service.id} data-testid="files-link-service">
              <span className="fls-service-name">{service.displayName}</span>
              <span className="fls-service-kind">
                {kindLabel(service.kind)} · {service.loginName}
              </span>
              <button
                className="fls-icon-btn"
                onClick={() => void remove(service.id)}
                title={t(locale, 'files.links.remove')}
              >
                <Trash2 size={14} />
              </button>
            </div>
          ))
        )}

        {adding ? (
          <div className="fls-form" data-testid="files-links-form">
            <input
              value={serverUrl}
              onChange={(event) => setServerUrl(event.target.value)}
              placeholder={t(locale, 'files.links.serverUrl')}
            />
            <input
              value={loginName}
              onChange={(event) => setLoginName(event.target.value)}
              placeholder={t(locale, 'files.links.loginName')}
            />
            <input
              type="password"
              value={appPassword}
              onChange={(event) => setAppPassword(event.target.value)}
              placeholder={t(locale, 'files.links.appPassword')}
            />
            <div className="fls-form-actions">
              <button className="fls-btn" onClick={() => setAdding(false)}>
                {t(locale, 'files.links.cancel')}
              </button>
              <button className="fls-btn fls-btn-primary" disabled={busy} onClick={() => void submit()}>
                {busy ? <Loader2 size={13} /> : <Plus size={13} />}
                {t(locale, 'files.links.save')}
              </button>
            </div>
          </div>
        ) : (
          <div className="fls-form-actions">
            <button className="fls-btn" onClick={() => setAdding(true)} data-testid="files-links-add">
              <Plus size={13} />
              {t(locale, 'files.links.add')}
            </button>
          </div>
        )}
      </div>
    </div>
  )
}

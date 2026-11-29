/**
 * 设置 → 同步与存储：全局同步间隔、撤销发送延迟、「立即同步」，
 * 加上 B6 的自动清理（废纸篓/垃圾邮件保留天数）与存储区
 * （占用统计、数据库快照、导出账户邮件），以及全局网络代理
 * （对齐上游 flectar/mail 的 settings.networkProxy）。
 */
import { useEffect, useRef, useState } from 'react'
import { Loader2, RefreshCw } from 'lucide-react'
import { toast } from 'sonner'
import { t } from '../../lib/i18n'
import { useMail } from '../../stores/mail'
import { useUI } from '../../stores/ui'
import type { NetworkProxyManual, NetworkProxySetting } from '../../lib/rpc'
import { storageCleanup, storageCleanupRun, storageCleanupSet } from '../../lib/rpc/storage'
import { useSaveSettings } from './shared'
import { StorageSection } from './StorageSection'

/** 保留天数候选：0 = 不清，与 core 的 cleanup 语义一致。 */
const RETENTION_CHOICES = [0, 7, 30, 90, 365]

function CleanupSection() {
  const locale = useUI((state) => state.locale)
  const [cleanup, setCleanup] = useState<{ trashDays: number; junkDays: number } | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let alive = true
    storageCleanup()
      .then((settings) => {
        if (alive) setCleanup(settings)
      })
      .catch(() => {
        if (alive) setCleanup(null)
      })
    return () => {
      alive = false
    }
  }, [])

  const save = async (role: 'trash' | 'spam', days: number) => {
    if (!cleanup) return
    const previous = cleanup
    setCleanup({ ...cleanup, [role === 'trash' ? 'trashDays' : 'junkDays']: days })
    setBusy(true)
    try {
      const saved = await storageCleanupSet(role, days)
      setCleanup({ trashDays: saved.trashDays, junkDays: saved.junkDays })
    } catch (error) {
      setCleanup(previous)
      toast.error(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const run = async () => {
    setBusy(true)
    try {
      const { deleted } = await storageCleanupRun()
      toast.success(t(locale, 'settings.cleanupRunDone', { count: deleted }))
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  if (!cleanup) return null // legacy 引擎没有该接口：整块隐藏

  return (
    <section data-test="cleanup-section">
      <div className="setting-row">
        <div className="setting-main">
          <div className="setting-name">{t(locale, 'settings.cleanup')}</div>
          <div className="setting-desc">{t(locale, 'settings.cleanupHint')}</div>
        </div>
        <div className="setting-control">
          <button className="btn" disabled={busy} onClick={() => void run()}>
            {busy ? <Loader2 size={13} className="spin" /> : null}
            {t(locale, 'settings.cleanupRun')}
          </button>
        </div>
      </div>
      <div className="setting-row">
        <div className="setting-main">
          <div className="setting-name">{t(locale, 'settings.cleanupTrashDays')}</div>
        </div>
        <div className="setting-control">
          <select
            className="select"
            value={String(cleanup.trashDays)}
            onChange={(event) => void save('trash', Number(event.target.value))}
          >
            {RETENTION_CHOICES.map((days) => (
              <option key={days} value={String(days)}>
                {days === 0 ? '—' : days}
              </option>
            ))}
          </select>
        </div>
      </div>
      <div className="setting-row">
        <div className="setting-main">
          <div className="setting-name">{t(locale, 'settings.cleanupJunkDays')}</div>
        </div>
        <div className="setting-control">
          <select
            className="select"
            value={String(cleanup.junkDays)}
            onChange={(event) => void save('spam', Number(event.target.value))}
          >
            {RETENTION_CHOICES.map((days) => (
              <option key={days} value={String(days)}>
                {days === 0 ? '—' : days}
              </option>
            ))}
          </select>
        </div>
      </div>
    </section>
  )
}

/** 全局代理手动项的兜底形状（store 里还没下发 networkProxy 时用）。 */
const DEFAULT_PROXY_MANUAL: NetworkProxyManual = {
  kind: 'socks5',
  host: '',
  port: 1080,
  user: '',
  bypass: '',
}

const PROXY_KINDS = ['socks5', 'http', 'socks4a'] as const

/**
 * 全局「网络」区：收发信代理（settings.networkProxy + 顶层 proxyPassword 参数）。
 * 「跟随系统」覆盖 DBX 应用代理（与宿主代理的同步是后续步骤，这里只建设置面）；
 * 密码走独立参数：不传=保留已存，空串=清除，非空=改写。
 */
function NetworkProxySection() {
  const locale = useUI((state) => state.locale)
  const settings = useMail((state) => state.settings)
  const save = useSaveSettings()
  const [mode, setMode] = useState<NetworkProxySetting['mode']>(settings.networkProxy?.mode ?? 'system')
  const [manual, setManual] = useState<NetworkProxyManual>(settings.networkProxy?.manual ?? DEFAULT_PROXY_MANUAL)
  const [password, setPassword] = useState('')
  const [passwordDirty, setPasswordDirty] = useState(false)
  const [busy, setBusy] = useState(false)
  const passwordSaved = Boolean(settings.networkProxyPasswordSaved)

  // F5：只在代理保存成功后的 store 刷新里同步本地表单。任何其它保存（同步间隔、
  // 清理天数等）也会整体替换 settings.networkProxy 对象，按对象身份同步会把
  // 用户未保存的代理编辑静默清掉。
  const syncAfterSaveRef = useRef(false)
  useEffect(() => {
    if (!syncAfterSaveRef.current || !settings.networkProxy) return
    syncAfterSaveRef.current = false
    setMode(settings.networkProxy.mode)
    setManual(settings.networkProxy.manual)
  }, [settings.networkProxy])

  const saveProxy = async () => {
    setBusy(true)
    syncAfterSaveRef.current = true
    try {
      const ok = await save(
        {
          networkProxy: {
            mode,
            manual: { ...manual, port: Number(manual.port) || 0 },
          },
        },
        passwordDirty ? { proxyPassword: password } : undefined,
      )
      if (ok) {
        setPassword('')
        setPasswordDirty(false)
        toast.success(t(locale, 'settings.netProxySaved'))
      } else {
        // 保存失败：store 未刷新，撤回同步标记，避免后续无关刷新误清编辑
        syncAfterSaveRef.current = false
      }
    } catch {
      syncAfterSaveRef.current = false
    } finally {
      setBusy(false)
    }
  }

  const setManualField = (patch: Partial<NetworkProxyManual>) =>
    setManual((state) => ({ ...state, ...patch }))

  return (
    <section data-test="net-proxy-section">
      <div className="setting-row">
        <div className="setting-main">
          <div className="setting-name">{t(locale, 'settings.netProxy')}</div>
          <div className="setting-desc">{t(locale, 'settings.netProxyHint')}</div>
        </div>
        <div className="setting-control">
          <select
            className="select"
            data-test="net-proxy-mode"
            value={mode}
            onChange={(event) => setMode(event.target.value as NetworkProxySetting['mode'])}
          >
            <option value="system">{t(locale, 'settings.netProxy.system')}</option>
            <option value="direct">{t(locale, 'settings.netProxy.direct')}</option>
            <option value="manual">{t(locale, 'settings.netProxy.manual')}</option>
          </select>
        </div>
      </div>

      {mode === 'manual' && (
        <>
          <div className="setting-row">
            <div className="setting-main">
              <div className="setting-name">{t(locale, 'settings.netProxy.kind')}</div>
            </div>
            <div className="setting-control">
              <select
                className="select"
                data-test="net-proxy-kind"
                value={manual.kind}
                onChange={(event) => setManualField({ kind: event.target.value as NetworkProxyManual['kind'] })}
              >
                {PROXY_KINDS.map((kind) => (
                  <option key={kind} value={kind}>
                    {t(locale, `settings.netProxyKind.${kind}`)}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <div className="setting-row">
            <div className="setting-main">
              <div className="setting-name">{t(locale, 'settings.netProxy.host')}</div>
            </div>
            <div className="setting-control">
              <input
                className="input"
                data-test="net-proxy-host"
                placeholder="proxy.example.com"
                value={manual.host}
                onChange={(event) => setManualField({ host: event.target.value })}
              />
            </div>
          </div>
          <div className="setting-row">
            <div className="setting-main">
              <div className="setting-name">{t(locale, 'settings.netProxy.port')}</div>
            </div>
            <div className="setting-control">
              <input
                className="input"
                type="number"
                min={0}
                max={65535}
                data-test="net-proxy-port"
                value={manual.port}
                onChange={(event) => setManualField({ port: Number(event.target.value) || 0 })}
              />
            </div>
          </div>
          <div className="setting-row">
            <div className="setting-main">
              <div className="setting-name">{t(locale, 'settings.netProxy.user')}</div>
            </div>
            <div className="setting-control">
              <input
                className="input"
                data-test="net-proxy-user"
                autoComplete="off"
                value={manual.user}
                onChange={(event) => setManualField({ user: event.target.value })}
              />
            </div>
          </div>
          <div className="setting-row">
            <div className="setting-main">
              <div className="setting-name">{t(locale, 'settings.netProxy.bypass')}</div>
            </div>
            <div className="setting-control">
              <input
                className="input"
                data-test="net-proxy-bypass"
                placeholder="localhost, 127.0.0.0/8, .corp.example"
                value={manual.bypass}
                onChange={(event) => setManualField({ bypass: event.target.value })}
              />
            </div>
          </div>
          <div className="setting-row">
            <div className="setting-main">
              <div className="setting-name">{t(locale, 'settings.netProxy.password')}</div>
            </div>
            <div className="setting-control">
              <input
                className="input"
                type="password"
                data-test="net-proxy-password"
                autoComplete="new-password"
                placeholder={passwordSaved ? t(locale, 'settings.netProxy.passwordSaved') : undefined}
                value={password}
                onChange={(event) => {
                  setPassword(event.target.value)
                  setPasswordDirty(true)
                }}
              />
            </div>
          </div>
        </>
      )}

      <div className="setting-row" style={{ justifyContent: 'flex-end' }}>
        <button className="btn btn-primary" data-test="net-proxy-save" disabled={busy} onClick={() => void saveProxy()}>
          {busy ? <Loader2 size={13} className="spin" /> : null}
          {t(locale, 'action.save')}
        </button>
      </div>
    </section>
  )
}

export function SyncTab() {
  const locale = useUI((state) => state.locale)
  const mail = useMail()
  const settings = mail.settings
  const save = useSaveSettings()

  return (
    <>
      <div className="setting-row">
        <div className="setting-main">
          <div className="setting-name">{t(locale, 'settings.syncInterval')}</div>
          <div className="setting-desc">{t(locale, 'settings.syncIntervalHint')}</div>
        </div>
        <div className="setting-control">
          <input
            className="input"
            type="number"
            min={0}
            max={240}
            value={settings.syncInterval}
            onChange={(event) => void save({ syncInterval: Number(event.target.value) || 0 })}
          />
        </div>
      </div>

      <div className="setting-row">
        <div className="setting-main">
          <div className="setting-name">{t(locale, 'settings.undoDelay')}</div>
          <div className="setting-desc">{t(locale, 'settings.undoHint')}</div>
        </div>
        <div className="setting-control">
          <input
            className="input"
            type="number"
            min={0}
            max={60}
            value={settings.undoDelay}
            onChange={(event) => void save({ undoDelay: Number(event.target.value) || 0 })}
          />
        </div>
      </div>

      <div style={{ marginTop: 14, display: 'flex', gap: 8 }}>
        <button className="btn" onClick={() => void mail.sync()} disabled={mail.syncing}>
          {mail.syncing ? <Loader2 size={13} className="spin" /> : <RefreshCw
            size={13}
          />}
          {t(locale, 'settings.syncNow')}
        </button>
      </div>

      <div className="storage-divider" />
      <NetworkProxySection />
      <CleanupSection />
      <StorageSection accounts={mail.accounts} />
    </>
  )
}

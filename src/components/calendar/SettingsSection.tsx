/**
 * 设置 → 日历区块（B8）。
 *
 * 独立组件：settings/* 文件由其他批次持有，本组件由集成者按
 * settings/registry.tsx 的 tab 体接线（见批次报告的接线 patch）；日历
 * 视图的「设置」入口也直接渲染它。
 *
 * 连接管理：CalDAV 表单直连（url/username/password）；Google/Microsoft
 * 用当前已有账户发起 OAuth（begin/poll connectStatus，浏览器同意）。
 * 集合管理：启用/颜色/默认（改名/删除是服务器资产，引擎显式降级）。
 * 邀请策略：everyone/known/answered（core add_invitations）。
 */

import { useCallback, useEffect, useState } from 'react'
import { toast } from 'sonner'
import type { CalCalendar, CalConnection, CalendarKind, InvitationPolicy } from '../../lib/rpc/calendar'
import {
  calendarSettings,
  connectCalendar,
  connectStatus,
  disconnectCalendar,
  listCalendars,
  listConnections,
  saveCalendar,
  setCalendarSettings,
  setConnectionEnabled,
  setDefaultCalendar,
  syncCalendars,
} from '../../lib/rpc/calendar'
import { useUI } from '../../stores/ui'
import { t } from '../../lib/i18n'
import { openExternalLink } from '../../lib/workbench'
import '../../styles/calendar.css'

const COLORS = ['#3584e4', '#2ec27e', '#9141ac', '#e01b24', '#e5a50a', '#2190a4']

/** 账户选项的最小形状（避免依赖 stores/mail 的完整账户流） */
export interface CalendarAccountOption {
  id: number
  email: string
  /** graph 账户才能发起 Microsoft/Google 的浏览器授权 */
  provider: 'imap' | 'graph'
}

export function CalendarSettingsSection({ accounts }: { accounts?: CalendarAccountOption[] }) {
  const locale = useUI((state) => state.locale)
  const [connections, setConnections] = useState<CalConnection[]>([])
  const [calendars, setCalendars] = useState<CalCalendar[]>([])
  const [policy, setPolicy] = useState<InvitationPolicy>('known')
  const [kind, setKind] = useState<CalendarKind>('caldav')
  const [accountId, setAccountId] = useState(accounts?.[0]?.id ?? 0)
  const [url, setUrl] = useState('')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [pendingState, setPendingState] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    const [connResult, calResult, settingsResult] = await Promise.all([
      listConnections().catch(() => ({ items: [] as CalConnection[] })),
      listCalendars().catch(() => ({ items: [] as CalCalendar[] })),
      calendarSettings().catch(() => ({ policy: 'known' as InvitationPolicy })),
    ])
    setConnections(connResult.items)
    setCalendars(calResult.items)
    setPolicy(settingsResult.policy)
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  // 授权轮询（Google/Microsoft）：与 AccountWizard 同节奏，2s 一次
  useEffect(() => {
    if (!pendingState) return
    const timer = setInterval(async () => {
      try {
        const result = await connectStatus(pendingState)
        if (!result.pending) {
          setPendingState(null)
          toast.success(t(locale, 'calendar.settings.saved'))
          await refresh()
        }
      } catch {
        setPendingState(null)
        toast.error(t(locale, 'calendar.settings.authFailed'))
        await refresh()
      }
    }, 2000)
    return () => clearInterval(timer)
  }, [pendingState, locale, refresh])

  const connect = async () => {
    setBusy(true)
    try {
      if (kind === 'caldav') {
        if (!url.trim()) throw new Error(t(locale, 'calendar.settings.url'))
        await connectCalendar('caldav', {
          accountId: accountId || accounts?.[0]?.id || 0,
          url: url.trim(),
          username: username.trim(),
          ...(password ? { password } : {}),
        })
      } else {
        // Google/Microsoft：浏览器授权。imap 账户没有 OAuth，选第一个
        // graph 账户；没有则报错。
        const oauthAccount = accounts?.find((item) => item.provider === 'graph')
        if (!oauthAccount) throw new Error(t(locale, 'calendar.settings.authFailed'))
        const result = await connectCalendar(kind, { accountId: oauthAccount.id })
        if (result.pending && result.state) {
          if (result.authorizeUrl) void openExternalLink(result.authorizeUrl)
          setPendingState(result.state)
          return
        }
      }
      toast.success(t(locale, 'calendar.settings.saved'))
      setUrl('')
      setPassword('')
      await refresh()
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : t(locale, 'calendar.settings.authFailed'))
    } finally {
      setBusy(false)
    }
  }

  const removeConnection = async (id: number) => {
    try {
      await disconnectCalendar(id)
      await refresh()
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : t(locale, 'calendar.errorGeneric'))
    }
  }

  const toggleConnection = async (id: number, enabled: boolean) => {
    try {
      await setConnectionEnabled(id, enabled)
      await refresh()
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : t(locale, 'calendar.errorGeneric'))
    }
  }

  const patchCalendar = async (id: number, patch: { color?: string; enabled?: boolean }) => {
    try {
      await saveCalendar(id, patch)
      await refresh()
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : t(locale, 'calendar.errorGeneric'))
    }
  }

  const makeDefault = async (id: number) => {
    try {
      await setDefaultCalendar(id)
      await refresh()
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : t(locale, 'calendar.errorGeneric'))
    }
  }

  const changePolicy = async (value: InvitationPolicy) => {
    setPolicy(value)
    try {
      await setCalendarSettings(value)
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : t(locale, 'calendar.errorGeneric'))
    }
  }

  const sync = async () => {
    try {
      await syncCalendars()
      toast.success(t(locale, 'calendar.settings.saved'))
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : t(locale, 'calendar.errorGeneric'))
    }
  }

  return (
    <div className="cal-settings" data-testid="calendar-settings">
      <h3>{t(locale, 'calendar.settings.heading')}</h3>

      <div>
        <div className="cal-form-title">{t(locale, 'calendar.settings.connections')}</div>
        {connections.length === 0 && <div className="cal-empty">{t(locale, 'calendar.settings.noConnections')}</div>}
        {connections.map((connection) => (
          <div key={connection.id} className="cal-conn">
            <div className="cal-conn-head">
              <span className="cal-conn-kind">{kindLabel(connection.kind, locale)}</span>
              <span className="cal-conn-meta">{connection.baseUrl}</span>
            </div>
            <div className="cal-conn-meta">{connection.username}</div>
            {connection.lastError && <div className="cal-conn-error">{connection.lastError}</div>}
            <div className="cal-conn-actions">
              <label className="cal-radio-row">
                <input
                  type="checkbox"
                  checked={connection.enabled}
                  onChange={(event) => void toggleConnection(connection.id, event.target.checked)}
                />
                <span>{t(locale, 'calendar.settings.enabled')}</span>
              </label>
              <button type="button" className="cal-btn is-danger" onClick={() => void removeConnection(connection.id)}>
                {t(locale, 'calendar.settings.disconnect')}
              </button>
            </div>
          </div>
        ))}
      </div>

      <div className="cal-form">
        <div className="cal-form-title">{t(locale, 'calendar.settings.connect')}</div>
        <div className="cal-radio-row" role="radiogroup" aria-label={t(locale, 'calendar.settings.connect')}>
          {(['caldav', 'google', 'microsoft'] as CalendarKind[]).map((value) => (
            <label key={value}>
              <input type="radio" name="cal-connect-kind" checked={kind === value} onChange={() => setKind(value)} />
              <span>{t(locale, `calendar.settings.kind.${value}`)}</span>
            </label>
          ))}
        </div>
        {accounts && accounts.length > 0 && (
          <label className="cal-field">
            <span className="cal-field-label">{t(locale, 'calendar.settings.account')}</span>
            <select value={accountId} onChange={(event) => setAccountId(Number(event.target.value))}>
              {accounts.map((item) => (
                <option key={item.id} value={item.id}>{item.email}</option>
              ))}
            </select>
          </label>
        )}
        {kind === 'caldav' && (
          <>
            <label className="cal-field">
              <span className="cal-field-label">{t(locale, 'calendar.settings.url')}</span>
              <input type="url" value={url} placeholder="https://dav.example.com/" onChange={(event) => setUrl(event.target.value)} />
            </label>
            <label className="cal-field">
              <span className="cal-field-label">{t(locale, 'calendar.settings.username')}</span>
              <input type="text" value={username} autoComplete="off" onChange={(event) => setUsername(event.target.value)} />
            </label>
            <label className="cal-field">
              <span className="cal-field-label">{t(locale, 'calendar.settings.password')}</span>
              <input type="password" value={password} autoComplete="new-password" onChange={(event) => setPassword(event.target.value)} />
            </label>
          </>
        )}
        {kind !== 'caldav' && pendingState && <div className="cal-hint">{t(locale, 'calendar.settings.waitingConsent')}</div>}
        <div>
          <button type="button" className="cal-btn is-primary" disabled={busy} onClick={() => void connect()}>
            {t(locale, 'calendar.settings.connect')}
          </button>
          <button type="button" className="cal-btn" disabled={busy} onClick={() => void sync()} style={{ marginLeft: 8 }}>
            {t(locale, 'calendar.settings.syncNow')}
          </button>
        </div>
      </div>

      <div>
        <div className="cal-form-title">{t(locale, 'calendar.settings.calendarsSection')}</div>
        {calendars.map((calendar) => (
          <div key={calendar.id} className="cal-cal-item">
            <input
              type="checkbox"
              checked={calendar.enabled}
              aria-label={t(locale, 'calendar.settings.enabled')}
              onChange={(event) => void patchCalendar(calendar.id, { enabled: event.target.checked })}
            />
            <span className="cal-cal-dot" style={{ background: calendar.color ?? 'var(--primary)' }} />
            <span className="cal-cal-name">{calendar.displayName ?? calendar.url}</span>
            {calendar.readOnly && <span className="cal-badge">{t(locale, 'calendar.settings.readOnlyCalendar')}</span>}
            <button
              type="button"
              className="cal-iconbtn"
              title={t(locale, 'calendar.settings.default')}
              aria-pressed={calendar.isDefault}
              onClick={() => void makeDefault(calendar.id)}
            >
              {calendar.isDefault ? '★' : '☆'}
            </button>
            <input
              type="color"
              value={calendar.color ?? COLORS[0]}
              aria-label={t(locale, 'calendar.settings.color')}
              onChange={(event) => void patchCalendar(calendar.id, { color: event.target.value })}
            />
          </div>
        ))}
      </div>

      <div>
        <div className="cal-form-title">{t(locale, 'calendar.settings.policy')}</div>
        <div className="cal-radio-row">
          {(['everyone', 'known', 'answered'] as InvitationPolicy[]).map((value) => (
            <label key={value}>
              <input type="radio" name="cal-invite-policy" checked={policy === value} onChange={() => void changePolicy(value)} />
              <span>{t(locale, `calendar.settings.policy.${value}`)}</span>
            </label>
          ))}
        </div>
        <div className="cal-hint">{t(locale, 'calendar.settings.policy.hint')}</div>
      </div>
    </div>
  )
}

function kindLabel(kind: string, locale: string): string {
  if (kind === 'google') return t(locale, 'calendar.settings.kind.google')
  if (kind === 'microsoft') return t(locale, 'calendar.settings.kind.microsoft')
  return t(locale, 'calendar.settings.kind.caldav')
}

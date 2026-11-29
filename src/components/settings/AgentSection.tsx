/**
 * 设置 → Agent 访问（B12，独立组件，经 settings/registry patch 挂载）：
 *
 * - 三开关（可读 / 可写 / 仅草稿）：即时经 `agent/accessSet` 持久化到
 *   引擎设置（core `Settings.agent_access`）；
 * - 工具权限矩阵（W4-E）：逐工具 启用 / 需审批 开关，经 `agent/config`
 *   保存（demo 折进已注册的 agent/access 入口），顶部「恢复默认」；
 * - 活动日志：时间 / 工具 / 摘要 + 单条撤销与一键清空（core
 *   `undo_agent_activity`，可撤条目取回 pending 动作与标签变更）。
 *
 * 仅默认引擎支持；legacy（-32004）显示降级说明。摘要优先用后端兜底文案，
 * 键存在时走 `agent.activity.*` i18n。
 */
import { useCallback, useEffect, useState } from 'react'
import { Bot, Loader2, RotateCcw, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { t } from '../../lib/i18n'
import { formatFullTime } from '../../lib/format'
import {
  agentAccess,
  agentAccessSet,
  agentActivity,
  agentActivityClear,
  agentConfig,
  agentConfigSet,
  agentUndo,
  type AgentAccessInfo,
  type AgentActivityItem,
  type AgentConfigInfo,
  type AgentToolConfig,
} from '../../lib/rpc/agent'
import { useUI } from '../../stores/ui'
import { Toggle } from './shared'

/** 工具名 → 摘要键；缺省时用后端 summary 兜底 */
function activitySummary(locale: string, item: AgentActivityItem): string {
  const key = `agent.activity.${item.tool}`
  const translated = t(locale, key as never, { count: item.items })
  if (translated !== key) return translated
  return item.summary
}

export function AgentSection() {
  const locale = useUI((state) => state.locale)
  const [access, setAccess] = useState<AgentAccessInfo | null>(null)
  const [config, setConfig] = useState<AgentConfigInfo | null>(null)
  const [activity, setActivity] = useState<AgentActivityItem[]>([])
  const [loading, setLoading] = useState(true)
  const [unsupported, setUnsupported] = useState(false)
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const info = await agentAccess()
      setAccess(info)
      setUnsupported(false)
      try {
        const snapshot = await agentConfig()
        setConfig(snapshot)
      } catch {
        setConfig(null)
      }
      try {
        const log = await agentActivity(50)
        setActivity(log.items)
      } catch {
        setActivity([])
      }
    } catch {
      // legacy 引擎或读取失败：显示降级说明
      setAccess(null)
      setUnsupported(true)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const apply = async (patch: { readable?: boolean; writable?: boolean; draftsOnly?: boolean }) => {
    setBusy(true)
    try {
      setAccess(await agentAccessSet(patch))
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  /** W4-E：保存单个工具的权限补丁（启用 / 需审批） */
  const setTool = async (tool: string, patch: { enabled?: boolean; requiresApproval?: boolean }) => {
    try {
      setConfig(await agentConfigSet({ tool, ...patch }))
      toast.success(t(locale, 'agent.configSaved'))
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    }
  }

  /** W4-E：恢复默认逐工具权限 */
  const resetConfig = async () => {
    setBusy(true)
    try {
      setConfig(await agentConfigSet({ reset: true }))
      toast.success(t(locale, 'agent.configResetDone'))
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const undo = async (id: number) => {
    setBusy(true)
    try {
      const result = await agentUndo(id)
      if (!result.ok) {
        toast.info(t(locale, 'agent.undoNothing'))
      }
      const log = await agentActivity(50)
      setActivity(log.items)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const clear = async () => {
    setBusy(true)
    try {
      await agentActivityClear()
      setActivity([])
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  if (loading) {
    return (
      <div className="setting-row">
        <div className="setting-main">
          <div className="setting-name">
            <Loader2 size={14} className="spin" /> {t(locale, 'agent.loading')}
          </div>
        </div>
      </div>
    )
  }

  if (unsupported || !access) {
    return (
      <div className="setting-row">
        <div className="setting-main">
          <div className="setting-name">{t(locale, 'agent.title')}</div>
          <div className="setting-desc">{t(locale, 'agent.unsupported')}</div>
        </div>
      </div>
    )
  }

  return (
    <div data-testid="agent-section">
      <div className="setting-row">
        <div className="setting-main">
          <div className="setting-name">
            <Bot size={14} /> {t(locale, 'agent.title')}
          </div>
          <div className="setting-desc">{t(locale, 'agent.hint')}</div>
        </div>
      </div>

      <div data-testid="agent-toggle-readable">
        <Toggle
          label={t(locale, 'agent.readable')}
          hint={t(locale, 'agent.readableHint')}
          value={access.readable}
          onChange={(value) => void apply({ readable: value })}
        />
      </div>
      <div data-testid="agent-toggle-writable">
        <Toggle
          label={t(locale, 'agent.writable')}
          hint={t(locale, 'agent.writableHint')}
          value={access.writable}
          onChange={(value) => void apply({ writable: value })}
        />
      </div>
      <div data-testid="agent-toggle-drafts-only">
        <Toggle
          label={t(locale, 'agent.draftsOnly')}
          hint={t(locale, 'agent.draftsOnlyHint')}
          value={access.draftsOnly}
          onChange={(value) => void apply({ draftsOnly: value })}
        />
      </div>

      <div className="setting-row">
        <div className="setting-main">
          <div className="setting-name">{t(locale, 'agent.permissions')}</div>
          <div className="setting-desc">{t(locale, 'agent.permissionsHint')}</div>
        </div>
        <div className="setting-control">
          <button
            className="btn ghost"
            disabled={busy}
            data-testid="agent-config-reset"
            onClick={() => void resetConfig()}
          >
            <RotateCcw size={14} /> {t(locale, 'agent.permissionsReset')}
          </button>
        </div>
      </div>
      <div className="setting-row" data-testid="agent-matrix">
        <div className="setting-main">
          <div className="setting-desc" style={{ display: 'flex', gap: 8, fontWeight: 600 }}>
            <span style={{ flex: 1 }}>{t(locale, 'agent.permissionTool')}</span>
            <span style={{ width: 64, textAlign: 'center' }}>{t(locale, 'agent.permissionEnabled')}</span>
            <span style={{ width: 64, textAlign: 'center' }}>{t(locale, 'agent.permissionApproval')}</span>
          </div>
          {access.tools.map((tool) => {
            const entry: AgentToolConfig | undefined = config?.tools.find((item) => item.tool === tool.name)
            const enabled = entry?.enabled ?? true
            const approval = entry?.requiresApproval ?? false
            const meta = [
              t(locale, tool.kind === 'read' ? 'agent.kindRead' : 'agent.kindWrite'),
              tool.dryRun ? t(locale, 'agent.twoPhase') : '',
            ]
              .filter(Boolean)
              .join(' · ')
            return (
              <div
                key={tool.name}
                className="setting-desc"
                style={{ display: 'flex', gap: 8, alignItems: 'center' }}
                data-testid={`agent-tool-row-${tool.name}`}
              >
                <span style={{ flex: 1, display: 'flex', gap: 8, alignItems: 'center' }}>
                  <code>{tool.name}</code>
                  <span>{meta}</span>
                </span>
                <span style={{ width: 64, display: 'flex', justifyContent: 'center' }}>
                  <button
                    className={`switch ${enabled ? 'on' : ''}`}
                    aria-pressed={enabled}
                    aria-label={`${tool.name} ${t(locale, 'agent.permissionEnabled')}`}
                    data-testid={`agent-tool-enabled-${tool.name}`}
                    onClick={() => void setTool(tool.name, { enabled: !enabled })}
                  />
                </span>
                <span style={{ width: 64, display: 'flex', justifyContent: 'center' }}>
                  <button
                    className={`switch ${approval ? 'on' : ''}`}
                    aria-pressed={approval}
                    aria-label={`${tool.name} ${t(locale, 'agent.permissionApproval')}`}
                    data-testid={`agent-tool-approval-${tool.name}`}
                    onClick={() => void setTool(tool.name, { requiresApproval: !approval })}
                  />
                </span>
              </div>
            )
          })}
        </div>
      </div>

      <div className="setting-row">
        <div className="setting-main">
          <div className="setting-name">{t(locale, 'agent.activity')}</div>
          <div className="setting-desc">{t(locale, 'agent.activityHint')}</div>
        </div>
        <div className="setting-control">
          <button
            className="btn ghost"
            disabled={busy || activity.length === 0}
            data-testid="agent-activity-clear"
            onClick={() => void clear()}
          >
            <Trash2 size={14} /> {t(locale, 'agent.activityClear')}
          </button>
        </div>
      </div>

      {activity.length === 0 ? (
        <div className="setting-row">
          <div className="setting-main">
            <div className="setting-desc">{t(locale, 'agent.activityEmpty')}</div>
          </div>
        </div>
      ) : (
        activity.map((item) => (
          <div className="setting-row" key={item.id} data-testid={`agent-activity-${item.id}`}>
            <div className="setting-main">
              <div className="setting-name">
                <code>{item.tool}</code>
                {item.outcome !== 'done' && (
                  <span>
                    {' '}
                    · {t(locale, item.outcome === 'refused' ? 'agent.outcomeRefused' : 'agent.outcomeFailed')}
                  </span>
                )}
                {item.undone && (
                  <span> · {t(locale, 'agent.outcomeUndone')}</span>
                )}
              </div>
              <div className="setting-desc">
                {formatFullTime(item.time, locale)} · {activitySummary(locale, item)}
              </div>
            </div>
            <div className="setting-control">
              {item.undoable && !item.undone && (
                <button
                  className="btn ghost"
                  disabled={busy}
                  data-testid="agent-undo"
                  onClick={() => void undo(item.id)}
                >
                  <RotateCcw size={14} /> {t(locale, 'agent.undo')}
                </button>
              )}
            </div>
          </div>
        ))
      )}
    </div>
  )
}

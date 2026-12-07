/**
 * 设置 → 规则：core 收件规则的列表与编辑器。
 *
 * 规则模型与 core 的 `MailRule` 一致：条件（字段/比较/值）与动作
 * （移动、标签、标已读、归档…）由 core 校验并执行，界面只做编辑与预览。
 * 「立即运行」先由 core 统计当前命中的收件箱邮件，再执行并回报数量。
 *
 * B4：顶部「服务器规则」区（core ServerRules——每账户状态徽标、放到服务器）
 * 与「据此建规则」草稿消费（经 localStorage 草稿位 + 自定义事件交接）。
 */
import { useEffect, useMemo, useState } from 'react'
import { ChevronDown, ChevronUp, Loader2, Pencil, Play, Plus, Trash2, X } from 'lucide-react'
import { toast } from 'sonner'
import { t } from '../../lib/i18n'
import * as api from '../../lib/rpc'
import {
  RULE_DRAFT_EVENT,
  putRulesOnServer,
  serverRulesStatus,
  takeRuleDraft,
} from '../../lib/rpc/rules'
import type { Mailbox } from '../../lib/rpc'
import type {
  MailRule,
  RuleAction,
  RuleActionKind,
  RuleCondition,
  RuleField,
  RuleHereWhy,
  RuleOp,
  ServerRulesAnswer,
  ServerRulesStatus,
} from '../../lib/rpc/rules'
import '../../styles/rules-server.css'
import { useMail } from '../../stores/mail'
import { useUI } from '../../stores/ui'

const FIELD_ORDER: RuleField[] = [
  'from',
  'to',
  'cc',
  'toOrCc',
  'subject',
  'mailingList',
  'size',
  'header',
  'body',
  'attachments',
]

const TEXT_OPS: RuleOp[] = ['contains', 'is', 'startsWith', 'endsWith', 'matches']

/** core `op_fits` 的界面投影：只给出每个字段真正支持的比较。 */
const OPS_BY_FIELD: Record<RuleField, RuleOp[]> = {
  from: TEXT_OPS,
  to: TEXT_OPS,
  cc: TEXT_OPS,
  toOrCc: TEXT_OPS,
  subject: TEXT_OPS,
  mailingList: [...TEXT_OPS, 'exists'],
  header: [...TEXT_OPS, 'exists'],
  size: ['over', 'under'],
  body: ['contains', 'matches'],
  attachments: ['exists'],
}

/** 与上游编辑器一致的动作顺序；copy 仅 JMAP 账户可用，这里不展示。 */
const ACTION_KINDS: RuleActionKind[] = [
  'move',
  'label',
  'markRead',
  'star',
  'archive',
  'trash',
  'junk',
  'showIn',
]

type TargetKind = 'folder' | 'label' | 'category' | null

function targetKind(action: RuleAction): TargetKind {
  if (action.kind === 'move' || action.kind === 'copy') return 'folder'
  if (action.kind === 'label') return 'label'
  if (action.kind === 'showIn') return 'category'
  return null
}

function defaultCondition(): RuleCondition {
  return { field: 'from', op: 'contains', value: '', negate: false }
}

function defaultDraft(accountId: number | null): MailRule {
  return {
    id: 0,
    accountId,
    name: '',
    enabled: true,
    matchAll: true,
    conditions: [defaultCondition()],
    actions: [{ kind: 'markRead' }],
    stop: false,
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/* ---------------- B4 服务器规则 ---------------- */

type ServerBadgeTone = 'ok' | 'warn' | 'bad' | 'off'

/** 状态徽标：core ServerRulesState 的界面投影；无条目（未检查/不支持）按 unavailable。 */
function badgeFor(locale: string, status: ServerRulesStatus | null): { label: string; tone: ServerBadgeTone } {
  const state = status?.state
  switch (state?.kind) {
    case 'runs':
      return { label: t(locale, 'rules.server.state.runs'), tone: 'ok' }
    case 'others':
      return { label: t(locale, 'rules.server.state.others'), tone: 'warn' }
    case 'runBefore':
      return { label: t(locale, 'rules.server.state.runBefore', { name: state.detail }), tone: 'warn' }
    case 'edited':
      return { label: t(locale, 'rules.server.state.edited'), tone: 'warn' }
    case 'allow':
      return { label: t(locale, 'rules.server.state.allow'), tone: 'warn' }
    case 'changed':
      return { label: t(locale, 'rules.server.state.changed'), tone: 'warn' }
    case 'alongside':
      return { label: t(locale, 'rules.server.state.alongside'), tone: 'warn' }
    case 'failed':
      return { label: t(locale, 'rules.server.state.failed'), tone: 'bad' }
    default:
      return { label: t(locale, 'rules.server.state.unavailable'), tone: 'off' }
  }
}

function hereWhyLabel(locale: string, why: RuleHereWhy): string {
  return t(locale, `rules.server.here.why.${why}`)
}

/** 确认文案与要发送的回答（core ServerRulesAnswer）：仅等待回答的状态需要。 */
function confirmFor(
  locale: string,
  status: ServerRulesStatus,
): { text: string; answer?: ServerRulesAnswer } {
  switch (status.state.kind) {
    case 'runBefore':
      return {
        text: t(locale, 'rules.server.runBeforeConfirm', { name: status.state.detail }),
        answer: { kind: 'runBefore', name: status.state.detail },
      }
    case 'edited':
      return { text: t(locale, 'rules.server.editedConfirm'), answer: { kind: 'replaceChanges' } }
    case 'others':
      return { text: t(locale, 'rules.server.othersConfirm'), answer: { kind: 'replaceOthers' } }
    case 'allow':
      return { text: t(locale, 'rules.server.allowConfirm'), answer: { kind: 'runAlongside' } }
    case 'changed':
      return { text: t(locale, 'rules.server.changedConfirm'), answer: { kind: 'replaceChanges' } }
    case 'alongside':
      return { text: t(locale, 'rules.server.alongsideConfirm'), answer: { kind: 'runAlongside' } }
    default:
      return { text: t(locale, 'rules.server.putConfirm') }
  }
}

export function RulesPanel() {
  const locale = useUI((state) => state.locale)
  const accounts = useMail((state) => state.accounts)
  const labels = useMail((state) => state.labels)
  const loadLabels = useMail((state) => state.loadLabels)

  const [rules, setRules] = useState<MailRule[]>([])
  const [mailboxes, setMailboxes] = useState<Mailbox[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [draft, setDraft] = useState<MailRule | null>(null)
  const [saving, setSaving] = useState(false)
  const [busyId, setBusyId] = useState<number | null>(null)
  const [confirmId, setConfirmId] = useState<number | null>(null)
  const [preview, setPreview] = useState<number | null>(null)
  const [previewing, setPreviewing] = useState(false)
  const [editorError, setEditorError] = useState('')
  // B4 服务器规则状态与「放到服务器」流程
  const [serverStatus, setServerStatus] = useState<ServerRulesStatus[]>([])
  const [serverError, setServerError] = useState('')
  const [puttingId, setPuttingId] = useState<number | null>(null)
  const [confirmAccountId, setConfirmAccountId] = useState<number | null>(null)

  const load = async () => {
    setLoading(true)
    try {
      const result = await api.rulesList()
      setRules(result.items)
      setLoadError('')
    } catch (error) {
      setLoadError(t(locale, 'rules.loadFailed', { error: messageOf(error) }))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void load()
    // 规则可以移动到隐藏文件夹，设置页需要完整文件夹列表。
    void api
      .mailboxList({ includeHidden: true })
      .then((result) => setMailboxes(result.items))
      .catch(() => setMailboxes([]))
    if (labels.length === 0) void loadLabels()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // B4：服务器规则状态拉取 + 「据此建规则」草稿消费。
  // 草稿走 localStorage 槽位（设置页晚于动作挂载也能取到，60 秒过期），
  // 自定义事件让已打开的设置页免轮询立即消费。
  useEffect(() => {
    const loadServer = async () => {
      try {
        const result = await serverRulesStatus()
        setServerStatus(result.items)
        setServerError('')
      } catch (error) {
        setServerError(t(locale, 'rules.server.loadFailed', { error: messageOf(error) }))
      }
    }
    void loadServer()
    const consumeDraft = () => {
      const offered = takeRuleDraft()
      if (offered) {
        setDraft(offered)
        setPreview(null)
        setEditorError('')
      }
    }
    consumeDraft()
    window.addEventListener(RULE_DRAFT_EVENT, consumeDraft)
    return () => window.removeEventListener(RULE_DRAFT_EVENT, consumeDraft)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const folders = useMemo(
    () =>
      draft?.accountId
        ? mailboxes.filter((box) => box.accountId === draft.accountId)
        : [],
    [mailboxes, draft?.accountId],
  )

  // B4：账户 → 服务器规则状态；只在应用内跑的规则 id 集合（规则行「问题」标记）。
  const statusFor = (accountId: number): ServerRulesStatus | null =>
    serverStatus.find((item) => item.accountId === accountId) ?? null
  const hereRuleIds = useMemo(
    () => new Set(serverStatus.flatMap((item) => item.here.map((entry) => entry.ruleId))),
    [serverStatus],
  )
  const hereReasonFor = (ruleId: number): string => {
    const entry = serverStatus.flatMap((item) => item.here).find((item) => item.ruleId === ruleId)
    return entry ? hereWhyLabel(locale, entry.why) : ''
  }

  const putOnServer = async (accountId: number) => {
    const status = statusFor(accountId)
    const answer = status ? confirmFor(locale, status).answer : undefined
    setPuttingId(accountId)
    try {
      const result = await putRulesOnServer({ accountId, answer })
      setServerStatus((items) => [
        ...items.filter((item) => item.accountId !== accountId),
        result,
      ])
      setConfirmAccountId(null)
      toast.success(t(locale, 'rules.server.putDone'))
    } catch (error) {
      toast.error(t(locale, 'rules.server.putFailed', { error: messageOf(error) }))
    } finally {
      setPuttingId(null)
    }
  }

  const labelsForRule = useMemo(() => labels.filter((label) => !label.isAuto), [labels])
  const categories = useMemo(() => labels.filter((label) => label.isAuto), [labels])

  const accountLabel = (id: number | null) => {
    if (id === null) return t(locale, 'rules.allAccounts')
    const account = accounts.find((item) => item.id === id)
    return account?.email || t(locale, 'rules.allAccounts')
  }

  const actionForKind = (kind: RuleActionKind): RuleAction => {
    switch (kind) {
      case 'move':
        return { kind, folder: folders[0]?.id ?? 0 }
      case 'copy':
        return { kind, folder: folders[0]?.id ?? 0 }
      case 'label':
        return { kind, label: labelsForRule[0]?.id ?? 0 }
      case 'showIn':
        return { kind, tab: 'important' }
      default:
        return { kind } as RuleAction
    }
  }

  const openNew = () => {
    setDraft(defaultDraft(accounts[0]?.id ?? null))
    setPreview(null)
    setEditorError('')
  }

  const openEdit = (rule: MailRule) => {
    setDraft({ ...rule, conditions: rule.conditions.map((item) => ({ ...item })), actions: rule.actions.map((item) => ({ ...item })) })
    setPreview(null)
    setEditorError('')
  }

  const closeEditor = () => {
    setDraft(null)
    setEditorError('')
    setPreview(null)
  }

  const setAccount = (accountId: number | null) => {
    if (!draft) return
    const nextFolders = accountId
      ? mailboxes.filter((box) => box.accountId === accountId)
      : []
    setDraft({
      ...draft,
      accountId,
      actions: draft.actions.map((action) =>
        targetKind(action) === 'folder'
          ? ({ ...action, folder: nextFolders[0]?.id ?? 0 } as RuleAction)
          : action,
      ),
    })
    setPreview(null)
  }

  const setCondition = (index: number, patch: Partial<RuleCondition>) => {
    if (!draft) return
    const conditions = draft.conditions.map((item, at) => {
      if (at !== index) return item
      const next = { ...item, ...patch }
      if (patch.field && patch.field !== item.field) {
        const ops = OPS_BY_FIELD[patch.field]
        if (!ops.includes(next.op)) next.op = ops[0]
        if (patch.field !== 'header') next.header = ''
        if (patch.field === 'size' && !next.value) next.value = '100'
      }
      return next
    })
    setDraft({ ...draft, conditions })
    setPreview(null)
  }

  const setAction = (index: number, next: RuleAction) => {
    if (!draft) return
    setDraft({
      ...draft,
      actions: draft.actions.map((item, at) => (at === index ? next : item)),
    })
    setPreview(null)
  }

  const setActionKind = (index: number, kind: RuleActionKind) => {
    if (!draft) return
    setDraft({
      ...draft,
      actions: draft.actions.map((item, at) => (at === index ? actionForKind(kind) : item)),
    })
    setPreview(null)
  }

  const validate = (rule: MailRule): string | null => {
    if (!rule.name.trim()) return t(locale, 'rules.nameRequired')
    if (rule.conditions.length === 0) return t(locale, 'rules.conditionRequired')
    for (const condition of rule.conditions) {
      if (condition.field === 'header' && !condition.header?.trim()) {
        return t(locale, 'rules.headerRequired')
      }
      if (condition.op !== 'exists') {
        if (!condition.value.trim()) return t(locale, 'rules.valueRequired')
        if ((condition.op === 'over' || condition.op === 'under') && !(Number(condition.value) > 0)) {
          return t(locale, 'rules.valueRequired')
        }
      }
    }
    if (rule.actions.length === 0) return t(locale, 'rules.actionRequired')
    for (const action of rule.actions) {
      const kind = targetKind(action)
      if (kind === 'folder' && !rule.accountId) {
        return t(locale, 'rules.chooseAccountForFolders')
      }
      if (kind === 'folder' && (!('folder' in action) || !action.folder)) {
        return t(locale, 'rules.targetRequired')
      }
      if (kind === 'label' && (!('label' in action) || !action.label)) {
        return t(locale, 'rules.targetRequired')
      }
      if (kind === 'category' && (!('tab' in action) || !action.tab)) {
        return t(locale, 'rules.targetRequired')
      }
    }
    return null
  }

  const saveDraft = async () => {
    if (!draft) return
    const problem = validate(draft)
    if (problem) {
      setEditorError(problem)
      return
    }
    setSaving(true)
    setEditorError('')
    try {
      const result = await api.ruleSave({ ...draft, name: draft.name.trim() })
      setRules((items) => {
        const found = items.findIndex((item) => item.id === result.rule.id)
        if (found < 0) return [...items, result.rule]
        return items.map((item) => (item.id === result.rule.id ? result.rule : item))
      })
      setDraft(null)
      setPreview(null)
      toast.success(t(locale, 'rules.saved'))
    } catch (error) {
      setEditorError(t(locale, 'rules.saveFailed', { error: messageOf(error) }))
    } finally {
      setSaving(false)
    }
  }

  const toggleRule = async (rule: MailRule) => {
    setBusyId(rule.id)
    const next = !rule.enabled
    setRules((items) => items.map((item) => (item.id === rule.id ? { ...item, enabled: next } : item)))
    try {
      await api.setRuleEnabled(rule.id, next)
    } catch (error) {
      setRules((items) => items.map((item) => (item.id === rule.id ? { ...item, enabled: rule.enabled } : item)))
      toast.error(t(locale, 'rules.saveFailed', { error: messageOf(error) }))
    } finally {
      setBusyId(null)
    }
  }

  const removeRule = async (rule: MailRule) => {
    setBusyId(rule.id)
    try {
      await api.deleteRule(rule.id)
      setRules((items) => items.filter((item) => item.id !== rule.id))
      setConfirmId(null)
      toast.success(t(locale, 'toast.deleted'))
    } catch (error) {
      toast.error(t(locale, 'rules.deleteFailed', { error: messageOf(error) }))
    } finally {
      setBusyId(null)
    }
  }

  const moveRule = async (index: number, delta: number) => {
    const target = index + delta
    if (target < 0 || target >= rules.length) return
    const next = [...rules]
    const [item] = next.splice(index, 1)
    next.splice(target, 0, item)
    setRules(next)
    try {
      await api.reorderRules(next.map((rule) => rule.id))
    } catch (error) {
      toast.error(t(locale, 'rules.saveFailed', { error: messageOf(error) }))
      void load()
    }
  }

  const runNow = async (rule: MailRule) => {
    setBusyId(rule.id)
    try {
      const result = await api.runRule(rule)
      if (result.matched > 0) {
        toast.success(t(locale, 'rules.ran', { count: result.matched }))
      } else {
        toast.info(t(locale, 'rules.ranNone'))
      }
    } catch (error) {
      toast.error(t(locale, 'rules.runFailed', { error: messageOf(error) }))
    } finally {
      setBusyId(null)
    }
  }

  const previewDraft = async () => {
    if (!draft) return
    const problem = validate(draft)
    if (problem) {
      setEditorError(problem)
      return
    }
    setPreviewing(true)
    setEditorError('')
    try {
      const result = await api.ruleMatches(draft)
      setPreview(result.count)
    } catch (error) {
      setEditorError(t(locale, 'rules.runFailed', { error: messageOf(error) }))
    } finally {
      setPreviewing(false)
    }
  }

  return (
    <div className="rules-panel" data-role="rules-panel">
      <div className="setting-block-head">
        <div>
          <div className="setting-name">{t(locale, 'settings.rules')}</div>
          <div className="setting-desc">{t(locale, 'rules.hint')}</div>
        </div>
        <button className="btn btn-sm" onClick={openNew} data-role="rule-new">
          <Plus size={12} /> {t(locale, 'rules.new')}
        </button>
      </div>

      {loadError && <div className="rule-error">{loadError}</div>}

      {/* B4 服务器规则（Sieve）：每账户一行；未在列表里的账户/不支持的服务器
          按「仅在应用内运行」渲染，「放到服务器」按钮禁用。 */}
      <div className="server-rules" data-role="server-rules">
        <div className="setting-name">{t(locale, 'rules.server.title')}</div>
        <div className="server-rules-hint">{t(locale, 'rules.server.hint')}</div>
        {serverError && <div className="rule-error">{serverError}</div>}
        <div className="server-rules-list">
          {accounts.map((account) => {
            const status = statusFor(account.id)
            const badge = badgeFor(locale, status)
            const canPut = status !== null && status.state.kind !== 'unavailable'
            const confirm = status ? confirmFor(locale, status) : null
            return (
              <div className="server-rules-item" key={account.id} data-server-row={account.id}>
                <div className="server-rules-row">
                  <div className="server-rules-main">
                    <div className="server-rules-account">{account.email}</div>
                    <div className="server-rules-meta">
                      {status && status.onServer.length > 0
                        ? t(locale, 'rules.server.onServerCount', { count: status.onServer.length })
                        : t(locale, 'rules.server.noneOnServer')}
                    </div>
                    {status && status.here.length > 0 && (
                      <div className="server-herelist">
                        {status.here.map((entry) => (
                          <span
                            className="server-here-chip"
                            key={entry.ruleId}
                            title={hereWhyLabel(locale, entry.why)}
                          >
                            {t(locale, 'rules.server.hereOnly')} · {hereWhyLabel(locale, entry.why)}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                  <div className="server-rules-side">
                    <span
                      className={`server-badge ${badge.tone}`}
                      data-server-badge={status?.state.kind ?? 'unavailable'}
                    >
                      {badge.label}
                    </span>
                    <button
                      className="btn btn-sm"
                      disabled={!canPut || puttingId === account.id}
                      onClick={() => setConfirmAccountId(account.id)}
                      data-role="rule-put-server"
                    >
                      {t(locale, 'rules.server.put')}
                    </button>
                  </div>
                </div>
                {confirmAccountId === account.id && confirm && (
                  <div className="server-rules-confirm" data-role="rule-put-confirm">
                    <div className="server-rules-confirm-text">{confirm.text}</div>
                    <div className="server-rules-confirm-actions">
                      <button className="btn btn-sm" onClick={() => setConfirmAccountId(null)}>
                        {t(locale, 'action.cancel')}
                      </button>
                      <button
                        className="btn btn-sm btn-primary"
                        disabled={puttingId === account.id}
                        onClick={() => void putOnServer(account.id)}
                        data-role="rule-put-go"
                      >
                        {puttingId === account.id && <Loader2 size={12} className="spin" />}
                        {t(locale, 'rules.server.put')}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )
          })}
        </div>
      </div>

      {loading ? (
        <div className="rules-empty">
          <Loader2 size={16} className="spin" />
        </div>
      ) : rules.length === 0 ? (
        <div className="rules-empty" data-role="rules-empty">
          <div className="setting-name">{t(locale, 'rules.empty')}</div>
          <div className="setting-desc">{t(locale, 'rules.emptyHint')}</div>
        </div>
      ) : (
        <div className="rules-list">
          {rules.map((rule, index) => (
            <div
              className={`rule-row ${rule.enabled ? '' : 'off'}`}
              key={rule.id}
              data-rule-row={rule.id}
            >
              <button
                className={`switch ${rule.enabled ? 'on' : ''}`}
                role="switch"
                aria-checked={rule.enabled}
                aria-label={t(locale, 'rules.toggle')}
                disabled={busyId === rule.id}
                onClick={() => void toggleRule(rule)}
              />
              <div className="rule-main">
                <div className="rule-name">
                  {rule.name}
                  {/* core 无「问题」字段：由 serverStatus.here 推断——该规则只能在应用内跑 */}
                  {hereRuleIds.has(rule.id) && (
                    <span
                      className="rule-here-badge"
                      title={hereReasonFor(rule.id)}
                      data-role="rule-here"
                    >
                      {t(locale, 'rules.server.hereOnly')}
                    </span>
                  )}
                </div>
                <div className="rule-meta">
                  {accountLabel(rule.accountId)} ·{' '}
                  {t(locale, 'rules.summary', {
                    conditions: rule.conditions.length,
                    actions: rule.actions.length,
                  })}
                </div>
              </div>
              {confirmId === rule.id ? (
                <div className="rule-confirm">
                  <span>{t(locale, 'rules.deleteConfirm')}</span>
                  <button className="btn btn-sm danger" disabled={busyId === rule.id} onClick={() => void removeRule(rule)}>
                    {t(locale, 'action.delete')}
                  </button>
                  <button className="btn btn-sm" onClick={() => setConfirmId(null)}>
                    {t(locale, 'action.cancel')}
                  </button>
                </div>
              ) : (
                <div className="rule-actions">
                  <button
                    className="icon-btn"
                    title={t(locale, 'rules.run')}
                    disabled={busyId === rule.id}
                    onClick={() => void runNow(rule)}
                    data-role="rule-run"
                  >
                    {busyId === rule.id ? <Loader2 size={14} className="spin" /> : <Play size={14} />}
                  </button>
                  <button
                    className="icon-btn"
                    title={t(locale, 'rules.moveUp')}
                    disabled={index === 0}
                    onClick={() => void moveRule(index, -1)}
                  >
                    <ChevronUp size={14} />
                  </button>
                  <button
                    className="icon-btn"
                    title={t(locale, 'rules.moveDown')}
                    disabled={index === rules.length - 1}
                    onClick={() => void moveRule(index, 1)}
                  >
                    <ChevronDown size={14} />
                  </button>
                  <button className="icon-btn" title={t(locale, 'rules.edit')} onClick={() => openEdit(rule)} data-role="rule-edit">
                    <Pencil size={14} />
                  </button>
                  <button className="icon-btn" title={t(locale, 'action.delete')} onClick={() => setConfirmId(rule.id)} data-role="rule-delete">
                    <Trash2 size={14} />
                  </button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {draft && (
        <div className="rule-editor" data-role="rule-editor">
          <div className="rule-editor-head">
            <span className="setting-name">{draft.id ? draft.name || t(locale, 'settings.rules') : t(locale, 'rules.new')}</span>
            <button className="icon-btn" onClick={closeEditor} aria-label={t(locale, 'action.close')}>
              <X size={15} />
            </button>
          </div>

          <div className="field-row">
            <label className="field">
              <span className="field-label">{t(locale, 'rules.name')}</span>
              <input
                className="input"
                value={draft.name}
                placeholder={t(locale, 'rules.namePlaceholder')}
                onChange={(event) => setDraft({ ...draft, name: event.target.value })}
                data-role="rule-name"
              />
            </label>
            <label className="field">
              <span className="field-label">{t(locale, 'rules.account')}</span>
              <select
                className="select"
                value={draft.accountId ?? ''}
                onChange={(event) => setAccount(event.target.value ? Number(event.target.value) : null)}
              >
                <option value="">{t(locale, 'rules.allAccounts')}</option>
                {accounts.map((account) => (
                  <option key={account.id} value={account.id}>
                    {account.email}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span className="field-label">{t(locale, 'rules.matchAll')}</span>
              <select
                className="select"
                value={draft.matchAll ? 'all' : 'any'}
                onChange={(event) => setDraft({ ...draft, matchAll: event.target.value === 'all' })}
              >
                <option value="all">{t(locale, 'rules.matchAll')}</option>
                <option value="any">{t(locale, 'rules.matchAny')}</option>
              </select>
            </label>
          </div>

          <div className="rule-section">
            <div className="rule-section-head">
              <span>{t(locale, 'rules.conditions')}</span>
              <button
                className="btn btn-sm"
                onClick={() => setDraft({ ...draft, conditions: [...draft.conditions, defaultCondition()] })}
              >
                <Plus size={12} /> {t(locale, 'rules.addCondition')}
              </button>
            </div>
            {draft.conditions.map((condition, index) => {
              const ops = OPS_BY_FIELD[condition.field]
              const needsValue = condition.op !== 'exists'
              return (
                <div className="rule-condition" key={index}>
                  <select
                    className="select"
                    value={condition.field}
                    aria-label={t(locale, 'rules.field.from')}
                    onChange={(event) => setCondition(index, { field: event.target.value as RuleField })}
                  >
                    {FIELD_ORDER.map((field) => (
                      <option key={field} value={field}>
                        {t(locale, `rules.field.${field}`)}
                      </option>
                    ))}
                  </select>
                  {condition.field === 'header' && (
                    <input
                      className="input"
                      value={condition.header ?? ''}
                      placeholder={t(locale, 'rules.headerPlaceholder')}
                      aria-label={t(locale, 'rules.field.header')}
                      onChange={(event) => setCondition(index, { header: event.target.value })}
                    />
                  )}
                  <select
                    className="select"
                    value={condition.op}
                    aria-label={t(locale, 'rules.op.contains')}
                    onChange={(event) => setCondition(index, { op: event.target.value as RuleOp })}
                  >
                    {ops.map((op) => (
                      <option key={op} value={op}>
                        {t(locale, `rules.op.${op}`)}
                      </option>
                    ))}
                  </select>
                  {needsValue && (
                    <input
                      className="input"
                      value={condition.value}
                      inputMode={condition.field === 'size' ? 'numeric' : 'text'}
                      placeholder={
                        condition.field === 'size'
                          ? t(locale, 'rules.sizeKb')
                          : t(locale, 'rules.valuePlaceholder')
                      }
                      aria-label={t(locale, 'rules.valuePlaceholder')}
                      onChange={(event) => setCondition(index, { value: event.target.value })}
                    />
                  )}
                  <label className="rule-negate" title={t(locale, 'rules.negate')}>
                    <input
                      type="checkbox"
                      checked={Boolean(condition.negate)}
                      onChange={(event) => setCondition(index, { negate: event.target.checked })}
                    />
                    {t(locale, 'rules.negate')}
                  </label>
                  <button
                    className="icon-btn"
                    title={t(locale, 'rules.remove')}
                    disabled={draft.conditions.length === 1}
                    onClick={() =>
                      setDraft({ ...draft, conditions: draft.conditions.filter((_, at) => at !== index) })
                    }
                  >
                    <X size={14} />
                  </button>
                </div>
              )
            })}
          </div>

          <div className="rule-section">
            <div className="rule-section-head">
              <span>{t(locale, 'rules.actions')}</span>
              <button
                className="btn btn-sm"
                onClick={() => setDraft({ ...draft, actions: [...draft.actions, actionForKind('markRead')] })}
              >
                <Plus size={12} /> {t(locale, 'rules.addAction')}
              </button>
            </div>
            {draft.actions.map((action, index) => {
              const kind = targetKind(action)
              return (
                <div className="rule-condition" key={index}>
                  <select
                    className="select"
                    value={action.kind}
                    aria-label={t(locale, 'rules.actions')}
                    onChange={(event) => setActionKind(index, event.target.value as RuleActionKind)}
                  >
                    {ACTION_KINDS.map((item) => (
                      <option key={item} value={item}>
                        {actionKindLabel(locale, item)}
                      </option>
                    ))}
                  </select>
                  {kind === 'folder' && (
                    <select
                      className="select"
                      value={'folder' in action ? action.folder : 0}
                      aria-label={t(locale, 'rules.target.folder')}
                      disabled={!draft.accountId}
                      onChange={(event) => setAction(index, { ...action, folder: Number(event.target.value) } as RuleAction)}
                    >
                      {folders.length === 0 && <option value={0}>{t(locale, 'rules.target.folder')}</option>}
                      {folders.map((box) => (
                        <option key={box.id} value={box.id}>
                          {box.name}
                        </option>
                      ))}
                    </select>
                  )}
                  {kind === 'label' && (
                    <select
                      className="select"
                      value={'label' in action ? action.label : 0}
                      aria-label={t(locale, 'rules.target.label')}
                      onChange={(event) => setAction(index, { ...action, label: Number(event.target.value) } as RuleAction)}
                    >
                      {labelsForRule.length === 0 && <option value={0}>{t(locale, 'rules.noLabels')}</option>}
                      {labelsForRule.map((label) => (
                        <option key={label.id} value={label.id}>
                          {label.name}
                        </option>
                      ))}
                    </select>
                  )}
                  {kind === 'category' && (
                    <select
                      className="select"
                      value={'tab' in action ? action.tab : 'important'}
                      aria-label={t(locale, 'rules.target.category')}
                      onChange={(event) => setAction(index, { ...action, tab: event.target.value } as RuleAction)}
                    >
                      <option value="important">{t(locale, 'rules.tab.important')}</option>
                      <option value="other">{t(locale, 'rules.tab.other')}</option>
                      {categories.map((label) => (
                        <option key={label.id} value={`label:${label.id}`}>
                          {label.name}
                        </option>
                      ))}
                    </select>
                  )}
                  {kind === 'folder' && !draft.accountId && (
                    <span className="hint grow">{t(locale, 'rules.chooseAccountForFolders')}</span>
                  )}
                  <button
                    className="icon-btn"
                    title={t(locale, 'rules.remove')}
                    disabled={draft.actions.length === 1}
                    onClick={() =>
                      setDraft({ ...draft, actions: draft.actions.filter((_, at) => at !== index) })
                    }
                  >
                    <X size={14} />
                  </button>
                </div>
              )
            })}
          </div>

          <div className="setting-row">
            <div className="setting-main">
              <div className="setting-name">{t(locale, 'rules.stop')}</div>
              <div className="setting-desc">{t(locale, 'rules.stopHint')}</div>
            </div>
            <div className="setting-control">
              <button
                className={`switch ${draft.stop ? 'on' : ''}`}
                role="switch"
                aria-checked={draft.stop}
                onClick={() => setDraft({ ...draft, stop: !draft.stop })}
              />
            </div>
          </div>

          {preview !== null && (
            <div className="hint" data-role="rule-preview-count">
              {t(locale, 'rules.previewCount', { count: preview })}
            </div>
          )}
          {editorError && <div className="rule-error" data-role="rule-error">{editorError}</div>}

          <div className="rule-editor-foot">
            <button className="btn" onClick={() => void previewDraft()} disabled={previewing}>
              {previewing ? <Loader2 size={13} className="spin" /> : null} {t(locale, 'rules.preview')}
            </button>
            <span className="grow" />
            <button className="btn" onClick={closeEditor}>
              {t(locale, 'action.cancel')}
            </button>
            <button className="btn btn-primary" onClick={() => void saveDraft()} disabled={saving} data-role="rule-save">
              {saving ? <Loader2 size={13} className="spin" /> : null} {t(locale, 'action.save')}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

function actionKindLabel(locale: string, kind: RuleActionKind): string {
  switch (kind) {
    case 'move':
    case 'copy':
    case 'label':
    case 'trash':
    case 'showIn':
      return t(locale, `rules.action.${kind}`)
    case 'markRead':
      return t(locale, 'action.markRead')
    case 'star':
      return t(locale, 'action.flag')
    case 'archive':
      return t(locale, 'action.archive')
    case 'junk':
      return t(locale, 'action.spam')
    default:
      return kind
  }
}

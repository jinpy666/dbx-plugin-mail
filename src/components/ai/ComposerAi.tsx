/**
 * 撰写器 AI 动作菜单（B10）：AI 起草 / AI 改写（6 预设）/ 快速回复。
 *
 * 自治菜单组件：集成者在 Composer.tsx 挂一个入口按钮 + 本组件（patch 3，
 * 见批次报告）。本组件不直接碰撰写器 DOM——文本的插入/替换全部通过回调：
 *   <ComposerAi
 *     locale={locale}
 *     threadId={threadId ?? undefined}
 *     getSelection={() => window.getSelection()?.toString() ?? ''}
 *     onInsert={(text) => { bodyRef.current 追加 }}
 *     onReplaceSelection={(text) => { 选中区间替换 }}
 *   />
 * 未配置 AI 或隐私关时菜单项禁用并提示（AI_NOT_CONFIGURED / AI_PRIVACY_DISABLED
 * 识别走 isAiUnavailable）。
 */
import { useEffect, useRef, useState } from 'react'
import { ChevronDown, ChevronLeft, Loader2, Sparkles, Wand2 } from 'lucide-react'
import { toast } from 'sonner'
import '../../styles/ai.css'
import { t } from '../../lib/i18n'
import {
  aiDraft,
  aiQuickReplies,
  aiRewrite,
  aiStatus,
  isAiUnavailable,
  REWRITE_MODES,
  type AiDraftResult,
  type QuickReply,
} from '../../lib/rpc/ai'

/** 审查面板可回填到撰写器的字段（由 Composer 负责实际写入）。 */
export interface ComposerDraftFields {
  subject?: string
  to?: string[]
  cc?: string[]
  bcc?: string[]
  body?: string
}

export interface ComposerAiProps {
  locale: string
  /** 回复场景传会话 id：启用「快速回复」与草稿上下文 */
  threadId?: string
  /** 回复具体哪封消息（快速回复框/回复场景传 detail.id） */
  replyToMessageId?: number | string
  /** 草稿上下文：账户 / 发件身份 / 是否已有签名 */
  accountId?: number
  selfEmail?: string
  senderName?: string
  hasSignature?: boolean
  /** 仅正文场景（如阅读器底部快速回复框）：AI 起草直接填入回复正文，不展示主题/收件人勾选 */
  bodyOnly?: boolean
  /** 按钮尺寸：'sm' 对齐阅读器底部快速回复工具条 */
  size?: 'sm' | 'md'
  /** 是否有可改写文本；传入 false 时禁用改写入口并给出提示 */
  canRewrite?: boolean
  /** 撰写器当前字段（用于判断草稿是否会覆盖已有内容） */
  current: { subject: string; to: string; cc: string; bcc: string }
  /** 当前选中的正文文本（改写对象）；无选中时改写整段由集成者兜底 */
  getSelection: () => string
  /** 把生成的文本插入正文末尾（快速回复） */
  onInsert: (text: string) => void
  /** 用生成的文本替换选中文本（改写） */
  onReplaceSelection: (text: string) => void
  /** 用户确认后把选中字段写回撰写器（正文由 Composer 插到顶部） */
  onApplyDraft: (fields: ComposerDraftFields) => void
}

type Panel = 'none' | 'draft' | 'review' | 'rewrite' | 'quick'
type DraftField = 'subject' | 'to' | 'cc' | 'bcc' | 'body'

export function ComposerAi({
  locale,
  threadId,
  replyToMessageId,
  accountId,
  selfEmail,
  senderName,
  hasSignature,
  bodyOnly = false,
  size = 'md',
  canRewrite,
  current,
  getSelection,
  onInsert,
  onReplaceSelection,
  onApplyDraft,
}: ComposerAiProps) {
  const [open, setOpen] = useState(false)
  const [panel, setPanel] = useState<Panel>('none')
  const [prompt, setPrompt] = useState('')
  const [busy, setBusy] = useState(false)
  const [enabled, setEnabled] = useState<boolean | null>(null)
  const [disabledReason, setDisabledReason] = useState<'notConfigured' | 'privacyOff'>('notConfigured')
  const [replies, setReplies] = useState<QuickReply[]>([])
  const [review, setReview] = useState<AiDraftResult | null>(null)
  const [selected, setSelected] = useState<Record<DraftField, boolean>>({
    subject: false,
    to: false,
    cc: false,
    bcc: false,
    body: false,
  })
  const rootRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    let alive = true
    void aiStatus()
      .then((status) => {
        if (!alive) return
        setEnabled(status.configured && status.privacy)
        if (!status.configured) setDisabledReason('notConfigured')
        else if (!status.privacy) setDisabledReason('privacyOff')
      })
      .catch(() => {
        if (!alive) return
        setEnabled(false)
        setDisabledReason('notConfigured')
      })
    return () => {
      alive = false
    }
  }, [threadId])

  useEffect(() => {
    if (!open) return
    const onOutside = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setOpen(false)
        setPanel('none')
      }
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false)
        setPanel('none')
      }
    }
    window.addEventListener('mousedown', onOutside)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', onOutside)
      window.removeEventListener('keydown', onKey)
    }
  }, [open])

  const guard = (error: unknown): string => {
    const unavailable = isAiUnavailable(error)
    if (unavailable === 'notConfigured') {
      setEnabled(false)
      setDisabledReason('notConfigured')
      return t(locale, 'ai.notConfigured')
    }
    if (unavailable === 'privacyOff') {
      setEnabled(false)
      setDisabledReason('privacyOff')
      return t(locale, 'ai.privacyOff')
    }
    return error instanceof Error ? error.message : String(error)
  }

  const run = async (action: () => Promise<void>) => {
    setBusy(true)
    try {
      await action()
    } catch (error) {
      toast.error(guard(error))
    } finally {
      setBusy(false)
    }
  }

  const draft = () =>
    run(async () => {
      const wanted = prompt.trim()
      if (!wanted) return
      const result = await aiDraft({
        prompt: wanted,
        threadId,
        replyToMessageId,
        accountId,
        selfEmail,
        senderName,
        hasSignature,
      })
      if (bodyOnly) {
        if (result.text.trim()) {
          onApplyDraft({ body: result.text })
          toast.success(t(locale, 'ai.quickReply.applied'))
        }
        setPrompt('')
        setOpen(false)
        setPanel('none')
        return
      }
      // 生成后先给用户确认：不直接插入，默认勾选撰写器里还空着的字段。
      setReview(result)
      setSelected({
        subject: result.subject.trim() !== '' && !current.subject.trim(),
        to: result.to.length > 0 && !current.to.trim(),
        cc: result.cc.length > 0 && !current.cc.trim(),
        bcc: result.bcc.length > 0 && !current.bcc.trim(),
        body: result.text.trim() !== '',
      })
      setPanel('review')
    })

  const rewrite = (mode: (typeof REWRITE_MODES)[number]) =>
    run(async () => {
      const selection = getSelection()
      if (!selection.trim()) {
        toast.info(t(locale, 'ai.rewriteEmpty'))
        return
      }
      const result = await aiRewrite({ text: selection, mode })
      if (selection) onReplaceSelection(result.text)
      else onInsert(result.text)
      setOpen(false)
      setPanel('none')
    })

  const loadQuickReplies = () =>
    run(async () => {
      if (!threadId) return
      const result = await aiQuickReplies(threadId)
      setReplies(result.items)
      setPanel('quick')
    })

  // 审查行：空字段显示为禁用行；已有内容的字段默认不勾选并提示会被覆盖。
  const previewValue = (value: string): string => {
    const flat = value.replace(/\s+/g, ' ').trim()
    return flat.length > 90 ? `${flat.slice(0, 90)}…` : flat
  }
  const rows: Array<{ field: DraftField; label: string; value: string; empty: boolean; overwrite: boolean }> = review
    ? [
        {
          field: 'subject',
          label: t(locale, 'ai.draft.fieldSubject'),
          value: review.subject,
          empty: !review.subject.trim(),
          overwrite: current.subject.trim() !== '',
        },
        {
          field: 'to',
          label: t(locale, 'ai.draft.fieldTo'),
          value: review.to.join(', '),
          empty: review.to.length === 0,
          overwrite: current.to.trim() !== '',
        },
        {
          field: 'cc',
          label: t(locale, 'ai.draft.ccLabel'),
          value: review.cc.join(', '),
          empty: review.cc.length === 0,
          overwrite: current.cc.trim() !== '',
        },
        {
          field: 'bcc',
          label: t(locale, 'ai.draft.bccLabel'),
          value: review.bcc.join(', '),
          empty: review.bcc.length === 0,
          overwrite: current.bcc.trim() !== '',
        },
        {
          field: 'body',
          label: t(locale, 'ai.draft.bodyLabel'),
          value: review.text,
          empty: !review.text.trim(),
          overwrite: false,
        },
      ]
    : []
  const anySelected = rows.some((row) => !row.empty && selected[row.field])

  const applyReview = () => {
    if (!review) return
    const fields: ComposerDraftFields = {}
    if (selected.subject && review.subject.trim()) fields.subject = review.subject.trim()
    if (selected.to && review.to.length > 0) fields.to = review.to
    if (selected.cc && review.cc.length > 0) fields.cc = review.cc
    if (selected.bcc && review.bcc.length > 0) fields.bcc = review.bcc
    if (selected.body && review.text.trim()) fields.body = review.text
    if (Object.keys(fields).length === 0) {
      toast.error(t(locale, 'ai.draft.nothingSelected'))
      return
    }
    onApplyDraft(fields)
    toast.success(t(locale, 'ai.draft.applied'))
    setReview(null)
    setPrompt('')
    setOpen(false)
    setPanel('none')
  }

  const cancelReview = () => {
    setReview(null)
    setPanel('none')
  }

  const disabled = enabled === false
  const disabledTitle = disabledReason === 'privacyOff' ? t(locale, 'ai.privacyOff') : t(locale, 'ai.notConfigured')
  const rewriteDisabled = canRewrite === false

  return (
    <div className="ai-composer" ref={rootRef} data-test="ai-composer">
      <button
        type="button"
        className={`btn${size === 'sm' ? ' btn-sm' : ''} ai-composer-btn`}
        data-test="ai-composer-toggle"
        disabled={disabled || busy}
        title={disabled ? disabledTitle : t(locale, 'ai.menu')}
        onClick={() => {
          setOpen((value) => {
            const next = !value
            if (!next) setPanel('none')
            return next
          })
        }}
      >
        {busy ? <Loader2 size={13} className="ai-spin" /> : <Wand2 size={13} />}
        {t(locale, 'ai.menu')}
        <ChevronDown size={12} />
      </button>

      {open ? (
        <div className="ai-composer-menu" role="menu" data-test="ai-composer-menu">
          {panel === 'none' ? (
            <>
              <button
                type="button"
                className="ai-menu-item"
                role="menuitem"
                data-test="ai-draft"
                onClick={() => setPanel('draft')}
              >
                <Sparkles size={13} /> {t(locale, 'ai.draft')}
              </button>
              <button
                type="button"
                className="ai-menu-item"
                role="menuitem"
                data-test="ai-rewrite"
                disabled={rewriteDisabled}
                title={rewriteDisabled ? t(locale, 'ai.rewriteEmpty') : undefined}
                onClick={() => setPanel('rewrite')}
              >
                <Wand2 size={13} /> {t(locale, 'ai.rewrite')}
              </button>
              {threadId ? (
                <button
                  type="button"
                  className="ai-menu-item"
                  role="menuitem"
                  data-test="ai-quick"
                  onClick={() => void loadQuickReplies()}
                >
                  <Sparkles size={13} /> {t(locale, 'ai.quickReplies')}
                </button>
              ) : null}
            </>
          ) : null}

          {panel === 'draft' ? (
            <div className="ai-draft-form">
              <div className="ai-subpanel-head">
                <button
                  type="button"
                  className="ai-subpanel-back"
                  aria-label={t(locale, 'ai.back')}
                  onClick={() => setPanel('none')}
                >
                  <ChevronLeft size={13} />
                </button>
                <span>{t(locale, 'ai.draft')}</span>
              </div>
              <textarea
                className="input"
                data-test="ai-draft-prompt"
                placeholder={t(locale, 'ai.draftPrompt')}
                value={prompt}
                autoFocus
                onChange={(event) => setPrompt(event.target.value)}
                onKeyDown={(event) => {
                  if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && prompt.trim() && !busy) {
                    event.preventDefault()
                    void draft()
                  }
                }}
              />
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={!prompt.trim() || busy}
                onClick={() => void draft()}
              >
                {busy ? <Loader2 size={13} className="ai-spin" /> : <Sparkles size={13} />}
                {t(locale, 'ai.draft')}
              </button>
            </div>
          ) : null}

          {panel === 'review' && review ? (
            <div className="ai-draft-review" data-test="ai-draft-review">
              <div className="ai-draft-review-title">{t(locale, 'ai.draft.review')}</div>
              <div className="ai-draft-review-list">
                {rows.map((row) => (
                  <label
                    key={row.field}
                    className={`ai-draft-review-row${row.empty ? ' is-empty' : ''}`}
                    title={row.value}
                  >
                    <input
                      type="checkbox"
                      checked={!row.empty && selected[row.field]}
                      disabled={row.empty || busy}
                      onChange={(event) =>
                        setSelected((prev) => ({ ...prev, [row.field]: event.target.checked }))
                      }
                    />
                    <span className="ai-draft-review-label">{row.label}</span>
                    <span className="ai-draft-review-value">{row.empty ? '—' : previewValue(row.value)}</span>
                    {!row.empty && row.overwrite ? (
                      <span className="ai-draft-review-warn">{t(locale, 'ai.draft.overwrite')}</span>
                    ) : null}
                  </label>
                ))}
              </div>
              <div className="ai-draft-review-actions">
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  disabled={!anySelected || busy}
                  onClick={applyReview}
                >
                  {t(locale, 'ai.draft.applySelected')}
                </button>
                <button type="button" className="btn btn-sm btn-ghost" disabled={busy} onClick={cancelReview}>
                  {t(locale, 'ai.draft.cancel')}
                </button>
              </div>
            </div>
          ) : null}

          {panel === 'rewrite' ? (
            <div className="ai-rewrite-modes">
              <div className="ai-subpanel-head">
                <button
                  type="button"
                  className="ai-subpanel-back"
                  aria-label={t(locale, 'ai.back')}
                  onClick={() => setPanel('none')}
                >
                  <ChevronLeft size={13} />
                </button>
                <span>{t(locale, 'ai.rewrite')}</span>
              </div>
              {REWRITE_MODES.map((mode) => (
                <button
                  key={mode}
                  type="button"
                  className="ai-menu-item"
                  role="menuitem"
                  data-test={`ai-rewrite-${mode}`}
                  disabled={busy}
                  onClick={() => void rewrite(mode)}
                >
                  {t(locale, `ai.mode.${mode}`)}
                </button>
              ))}
            </div>
          ) : null}

          {panel === 'quick' ? (
            <div className="ai-quick-list" data-test="ai-quick-list">
              <div className="ai-subpanel-head">
                <button
                  type="button"
                  className="ai-subpanel-back"
                  aria-label={t(locale, 'ai.back')}
                  onClick={() => setPanel('none')}
                >
                  <ChevronLeft size={13} />
                </button>
                <span>{t(locale, 'ai.quickReplies')}</span>
              </div>
              {replies.length ? (
                replies.map((reply, index) => (
                  <button
                    key={index}
                    type="button"
                    className="ai-menu-item"
                    role="menuitem"
                    onClick={() => {
                      onInsert(reply.text)
                      setOpen(false)
                      setPanel('none')
                    }}
                  >
                    {reply.label}
                  </button>
                ))
              ) : (
                <div className="ai-card-note">{t(locale, 'ai.loading')}</div>
              )}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

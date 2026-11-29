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
import { ChevronDown, Loader2, Sparkles, Wand2 } from 'lucide-react'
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
  type QuickReply,
} from '../../lib/rpc/ai'

export interface ComposerAiProps {
  locale: string
  /** 回复场景传会话 id：启用「快速回复」与草稿上下文 */
  threadId?: number
  /** 当前选中的正文文本（改写对象）；无选中时改写整段由集成者兜底 */
  getSelection: () => string
  /** 把生成的文本插入正文末尾（起草/快速回复） */
  onInsert: (text: string) => void
  /** 用生成的文本替换选中文本（改写） */
  onReplaceSelection: (text: string) => void
}

type Panel = 'none' | 'draft' | 'rewrite' | 'quick'

export function ComposerAi({ locale, threadId, getSelection, onInsert, onReplaceSelection }: ComposerAiProps) {
  const [open, setOpen] = useState(false)
  const [panel, setPanel] = useState<Panel>('none')
  const [prompt, setPrompt] = useState('')
  const [busy, setBusy] = useState(false)
  const [enabled, setEnabled] = useState<boolean | null>(null)
  const [replies, setReplies] = useState<QuickReply[]>([])
  const rootRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    void aiStatus()
      .then((status) => setEnabled(status.configured && status.privacy))
      .catch(() => setEnabled(false))
  }, [])

  useEffect(() => {
    if (!open) return
    const onOutside = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false)
    }
    window.addEventListener('mousedown', onOutside)
    return () => window.removeEventListener('mousedown', onOutside)
  }, [open])

  const guard = (error: unknown): string => {
    const unavailable = isAiUnavailable(error)
    if (unavailable === 'notConfigured') {
      setEnabled(false)
      return t(locale, 'ai.notConfigured')
    }
    if (unavailable === 'privacyOff') {
      setEnabled(false)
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
      const result = await aiDraft({ prompt: wanted, threadId })
      onInsert(result.text)
      setPrompt('')
      setOpen(false)
      setPanel('none')
    })

  const rewrite = (mode: (typeof REWRITE_MODES)[number]) =>
    run(async () => {
      const selection = getSelection()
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

  const disabled = enabled === false

  return (
    <div className="ai-composer" ref={rootRef} data-test="ai-composer">
      <button
        className="btn ai-composer-btn"
        data-test="ai-composer-toggle"
        disabled={disabled || busy}
        title={disabled ? t(locale, 'ai.notConfigured') : t(locale, 'ai.menu')}
        onClick={() => setOpen((value) => !value)}
      >
        {busy ? <Loader2 size={13} className="ai-spin" /> : <Wand2 size={13} />}
        {t(locale, 'ai.menu')}
        <ChevronDown size={12} />
      </button>

      {open ? (
        <div className="ai-composer-menu" role="menu" data-test="ai-composer-menu">
          {panel === 'none' ? (
            <>
              <button className="ai-menu-item" role="menuitem" data-test="ai-draft" onClick={() => setPanel('draft')}>
                <Sparkles size={13} /> {t(locale, 'ai.draft')}
              </button>
              <button className="ai-menu-item" role="menuitem" data-test="ai-rewrite" onClick={() => setPanel('rewrite')}>
                <Wand2 size={13} /> {t(locale, 'ai.rewrite')}
              </button>
              {threadId ? (
                <button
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
              <textarea
                className="input"
                data-test="ai-draft-prompt"
                placeholder={t(locale, 'ai.draftPrompt')}
                value={prompt}
                onChange={(event) => setPrompt(event.target.value)}
              />
              <button className="btn btn-primary" disabled={!prompt.trim() || busy} onClick={() => void draft()}>
                {t(locale, 'ai.draft')}
              </button>
            </div>
          ) : null}

          {panel === 'rewrite' ? (
            <div className="ai-rewrite-modes">
              {REWRITE_MODES.map((mode) => (
                <button
                  key={mode}
                  className="ai-menu-item"
                  role="menuitem"
                  data-test={`ai-rewrite-${mode}`}
                  onClick={() => void rewrite(mode)}
                >
                  {t(locale, `ai.mode.${mode}`)}
                </button>
              ))}
            </div>
          ) : null}

          {panel === 'quick' ? (
            <div className="ai-quick-list" data-test="ai-quick-list">
              {replies.length ? (
                replies.map((reply, index) => (
                  <button
                    key={index}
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

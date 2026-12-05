/**
 * 会话 AI 摘要卡（B10）
 *
 * 自治卡片：给 threadId，走 `ai/prepare` → DBX 内置 AI → `ai/complete`
 * 渲染时间线/要点/下一步/
 * 建议回复/日历建议；未配置或隐私关时给出引导而不是裸错误。
 * Reader 的「AI 摘要」入口（readerActions.tsx）在面板里挂它；集成者也可在
 * 阅读器正文下方直接挂 <SummaryCard threadId={...} locale={...} />。
 *
 * 建议回复是完整链路：点「用它回复」→ openReply 打开撰写器并预填正文（光标
 * 落在建议文字末尾）→ 用户就地编辑 → 发送；缺少消息上下文时只保留「复制」退路。
 */
import { useCallback, useEffect, useState } from 'react'
import { CalendarPlus, Copy, Loader2, RefreshCw, Reply, Sparkles, TriangleAlert } from 'lucide-react'
import { toast } from 'sonner'
import '../../styles/ai.css'
import { t } from '../../lib/i18n'
import { openMessage, type MessageDetail } from '../../lib/rpc'
import { openReply } from '../../stores/composer'
import {
  aiSummarize,
  isAiUnavailable,
  type AiSummary,
} from '../../lib/rpc/ai'

export interface SummaryCardProps {
  threadId: number | string
  locale: string
  /** 当前激活的消息详情；有它才能「用它回复」（决定收件人与引用内容） */
  message?: MessageDetail | null
  /** message 尚未加载时按 id 兜底取详情 */
  messageId?: number
  /** 挂在面板里时传入：点「用它回复」后关闭面板，把视线交给撰写器 */
  onClose?: () => void
}

export function SummaryCard({ threadId, locale, message, messageId, onClose }: SummaryCardProps) {
  const [summary, setSummary] = useState<AiSummary | null>(null)
  const [model, setModel] = useState('')
  const [loading, setLoading] = useState(false)
  const [replying, setReplying] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const result = await aiSummarize(threadId)
      setSummary(result.summary)
      setModel(result.model)
    } catch (caught) {
      const unavailable = isAiUnavailable(caught)
      setError(
        unavailable === 'notConfigured'
          ? t(locale, 'ai.notConfigured')
          : unavailable === 'privacyOff'
            ? t(locale, 'ai.privacyOff')
            : caught instanceof Error
              ? caught.message
              : String(caught),
      )
    } finally {
      setLoading(false)
    }
  }, [threadId, locale])

  useEffect(() => {
    void load()
  }, [load])

  const addToCalendar = () => {
    const suggestion = summary?.calendarSuggestion
    if (!suggestion) return
    toast.success(t(locale, 'ai.summary.calendar'))
    // 落日历走 calendar 域的 create 入口，由集成分支按需接线（B8 域所有权），
    // 这里只做预览复制，不擅自写库。
    void navigator.clipboard
      ?.writeText(`${suggestion.title} @ ${suggestion.start}${suggestion.end ? ` → ${suggestion.end}` : ''}`)
      .catch(() => undefined)
  }

  const replyText = summary?.proposedReply?.trim() ?? ''
  // 有 message 或 messageId 才可能拿到收件人与引用内容；否则只能复制
  const canReply = Boolean(replyText) && (Boolean(message) || messageId != null)

  const useReply = async () => {
    if (!replyText || replying) return
    let detail = message ?? null
    if (!detail) {
      if (messageId == null) return
      setReplying(true)
      try {
        detail = await openMessage(messageId)
      } catch (caught) {
        toast.error(caught instanceof Error ? caught.message : String(caught))
        return
      } finally {
        setReplying(false)
      }
    }
    // 正文的转义与插入位置由 openReply 负责（模型输出不走 HTML 透传）
    openReply(detail, false, replyText)
    onClose?.()
  }

  const copyReply = () => {
    if (!replyText) return
    void navigator.clipboard?.writeText(replyText).then(
      () => toast.success(t(locale, 'ai.summary.replyCopied')),
      () => toast.error(t(locale, 'ai.summary.copyFailed')),
    )
  }

  return (
    <div className="ai-card" data-test="ai-summary-card">
      <div className="ai-card-head">
        <Sparkles size={14} />
        <strong>{t(locale, 'ai.summary.title')}</strong>
        {model ? <span className="ai-card-model">{model}</span> : null}
        <span className="ai-card-spacer" />
        <button className="icon-btn" aria-label={t(locale, 'ai.summary.retry')} data-test="ai-summary-retry" onClick={() => void load()}>
          <RefreshCw size={13} />
        </button>
      </div>

      {loading ? (
        <div className="ai-card-loading">
          <Loader2 size={14} className="ai-spin" /> {t(locale, 'ai.loading')}
        </div>
      ) : null}

      {!loading && error ? (
        <div className="ai-card-error" data-test="ai-summary-error">
          {error}
        </div>
      ) : null}

      {!loading && summary ? (
        <div className="ai-card-body">
          {summary.warning ? (
            <div className="ai-card-warning">
              <TriangleAlert size={13} /> {t(locale, 'ai.summary.warning')}
            </div>
          ) : null}

          {summary.timeline.length ? (
            <div className="ai-summary-section">
              <div className="ai-summary-label">{t(locale, 'ai.summary.timeline')}</div>
              <ol className="ai-summary-timeline">
                {summary.timeline.map((entry, index) => (
                  <li key={index}>
                    <b>{entry.actor}</b> {entry.event}
                  </li>
                ))}
              </ol>
            </div>
          ) : null}

          {summary.keyPoints.length ? (
            <div className="ai-summary-section">
              <div className="ai-summary-label">{t(locale, 'ai.summary.keyPoints')}</div>
              <ul className="ai-summary-points">
                {summary.keyPoints.map((point, index) => (
                  <li key={index}>{point}</li>
                ))}
              </ul>
            </div>
          ) : null}

          {summary.nextAction ? (
            <div className="ai-summary-section">
              <div className="ai-summary-label">{t(locale, 'ai.summary.nextAction')}</div>
              <div className="ai-summary-next">{summary.nextAction}</div>
            </div>
          ) : null}

          {summary.proposedReply ? (
            <div className="ai-summary-section">
              <div className="ai-summary-label">{t(locale, 'ai.summary.proposedReply')}</div>
              <div className="ai-summary-quote">{summary.proposedReply}</div>
              <div className="ai-summary-actions">
                <button
                  className="btn btn-primary btn-sm"
                  data-test="ai-summary-use-reply"
                  disabled={!canReply || replying}
                  title={canReply ? undefined : t(locale, 'ai.summary.replyUnavailable')}
                  onClick={() => void useReply()}
                >
                  {replying ? <Loader2 size={13} className="ai-spin" /> : <Reply size={13} />}
                  {t(locale, 'ai.summary.useReply')}
                </button>
                <button
                  className="btn btn-ghost btn-sm"
                  data-test="ai-summary-copy-reply"
                  onClick={copyReply}
                >
                  <Copy size={13} /> {t(locale, 'ai.summary.copyReply')}
                </button>
              </div>
            </div>
          ) : null}

          {summary.calendarSuggestion ? (
            <button className="btn ai-calendar-btn" onClick={addToCalendar}>
              <CalendarPlus size={13} /> {t(locale, 'ai.summary.calendar')}
            </button>
          ) : null}

          {summary.omitted > 0 ? (
            <div className="ai-card-note">{t(locale, 'ai.summary.omitted', { count: summary.omitted })}</div>
          ) : null}

          {summary.unverified.length ? (
            <div className="ai-card-note ai-card-unverified">
              {t(locale, 'ai.summary.unverified')}
              <ul>
                {summary.unverified.map((item, index) => (
                  <li key={index}>{item}</li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

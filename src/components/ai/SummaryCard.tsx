/**
 * 会话 AI 摘要卡（B10）
 *
 * 自治卡片：给 threadId，走 `ai/prepare` → DBX 内置 AI → `ai/complete`
 * 渲染时间线/要点/下一步/
 * 建议回复/日历建议；未配置或隐私关时给出引导而不是裸错误。
 * Reader 的「AI 摘要」入口（readerActions.tsx）在面板里挂它；集成者也可在
 * 阅读器正文下方直接挂 <SummaryCard threadId={...} locale={...} />。
 */
import { useCallback, useEffect, useState } from 'react'
import { CalendarPlus, Loader2, RefreshCw, Sparkles, TriangleAlert } from 'lucide-react'
import { toast } from 'sonner'
import '../../styles/ai.css'
import { t } from '../../lib/i18n'
import {
  aiSummarize,
  isAiUnavailable,
  type AiSummary,
} from '../../lib/rpc/ai'

export function SummaryCard({ threadId, locale }: { threadId: number | string; locale: string }) {
  const [summary, setSummary] = useState<AiSummary | null>(null)
  const [model, setModel] = useState('')
  const [loading, setLoading] = useState(false)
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

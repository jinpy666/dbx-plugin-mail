/**
 * 邮件翻译卡（B10）
 *
 * 自治卡片：给 messageId（和界面语言偏好列表），先探测语言/既有翻译，
 * 用户选目标语言后调 `translation/translate` 渲染译文；显示原文可切换。
 * Reader 的「翻译」入口（readerActions.tsx）在面板里挂它；也可直接嵌正文下。
 */
import { useCallback, useEffect, useState } from 'react'
import { Languages, Loader2 } from 'lucide-react'
import '../../styles/ai.css'
import { t } from '../../lib/i18n'
import {
  isAiUnavailable,
  translationTargets,
  translationTranslate,
  type MessageTranslation,
  type TranslationTarget,
} from '../../lib/rpc/ai'

export function TranslateCard({
  messageId,
  locale,
  locales,
}: {
  messageId: number | string
  locale: string
  /** 界面/系统语言偏好（first 优先），传给后端做目标语言回退 */
  locales?: string[]
}) {
  const [targets, setTargets] = useState<TranslationTarget[]>([])
  const [target, setTarget] = useState('')
  const [translation, setTranslation] = useState<MessageTranslation | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [showOriginal, setShowOriginal] = useState(false)

  useEffect(() => {
    let cancelled = false
    void translationTargets()
      .then((result) => {
        if (cancelled) return
        setTargets(result.items)
        // 目标语言默认跟随后端设置；这里不做额外请求，把选择留给用户/后端。
      })
      .catch(() => {
        if (!cancelled) setTargets([])
      })
    return () => {
      cancelled = true
    }
  }, [])

  const translate = useCallback(
    async (wanted?: string) => {
      setLoading(true)
      setError(null)
      try {
        const result = await translationTranslate(messageId, {
          target: wanted || undefined,
          locales: locales?.length ? locales : [locale],
        })
        setTranslation(result)
        setTarget(result.target)
      } catch (caught) {
        const unavailable = isAiUnavailable(caught)
        setError(
          unavailable === 'notConfigured'
            ? t(locale, 'translation.notConfigured')
            : unavailable === 'privacyOff'
              ? t(locale, 'ai.privacyOff')
              : caught instanceof Error
                ? caught.message
                : String(caught),
        )
      } finally {
        setLoading(false)
      }
    },
    [messageId, locales, locale],
  )

  const body = translation ? (translation.html ?? (translation.text ? `<p>${escapeHtml(translation.text)}</p>` : null)) : null

  return (
    <div className="ai-card ai-translate-card" data-test="ai-translate-card">
      <div className="ai-card-head">
        <Languages size={14} />
        <strong>{t(locale, 'translation.title')}</strong>
        {translation?.source ? (
          <span className="ai-card-model">{t(locale, 'translation.from', { language: translation.source })}</span>
        ) : null}
        <span className="ai-card-spacer" />
        <select
          className="input ai-target-select"
          data-test="translation-target-select"
          value={target}
          onChange={(event) => void translate(event.target.value)}
        >
          <option value="">{t(locale, 'translation.target')}</option>
          {targets.map((item) => (
            <option key={item.code} value={item.code}>
              {item.name}
            </option>
          ))}
        </select>
        <button className="btn" data-test="translation-run" disabled={loading || !targets.length} onClick={() => void translate(target || undefined)}>
          {loading ? <Loader2 size={13} className="ai-spin" /> : null}
          {t(locale, 'translation.action')}
        </button>
      </div>

      {!loading && error ? (
        <div className="ai-card-error" data-test="ai-translate-error">
          {error}
        </div>
      ) : null}

      {translation ? (
        <div className="ai-card-body" data-test="ai-translate-body">
          <div className="ai-translate-actions">
            <button className="btn" data-test="translation-toggle-original" onClick={() => setShowOriginal(!showOriginal)}>
              {showOriginal ? t(locale, 'translation.title') : t(locale, 'translation.showOriginal')}
            </button>
            {translation.rightToLeft ? <span className="ai-card-note">RTL</span> : null}
          </div>
          {showOriginal ? null : (
            <div
              className="ai-translate-body reader-body"
              dir={translation.rightToLeft ? 'rtl' : undefined}
              // 译文 HTML 由 core 的 document 管线净化（去活动内容/外链图片）。
              dangerouslySetInnerHTML={{ __html: body ?? '' }}
            />
          )}
        </div>
      ) : null}
    </div>
  )
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

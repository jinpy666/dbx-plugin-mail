/**
 * 设置 → AI（B10）
 *
 * 一个 tab 体自治区块，包含：
 * - AI 服务（OpenAI 兼容）：地址、模型（可拉取服务端列表）、密钥（只写，
 *   宿主凭据库保管）、隐私开关（允许把邮件内容发送给 AI 服务，默认关）；
 * - 自定义指令（core AiSettings.prompts，改写菜单里可选）；
 * - 翻译服务：DeepL / LibreTranslate / 复用 AI 模型，密钥同样只写；
 * - 用量统计（按日 tokens/请求数）。
 *
 * 集成方式（二选一，见批次报告）：
 * 1) stores/ui 的 SettingsTab 联合加 'ai' + settings/registry.tsx 加一行；
 * 2) 现有 tab（如 GeneralTab）里 <AiSection /> 一行。
 * 组件不依赖外部 props，也不写任何 store。
 */
import { useCallback, useEffect, useState } from 'react'
import { Loader2, Sparkles } from 'lucide-react'
import { toast } from 'sonner'
import '../../styles/ai.css'
import { t } from '../../lib/i18n'
import { useUI } from '../../stores/ui'
import {
  aiGetSettings,
  aiListModels,
  aiSetKey,
  aiSetPrivacy,
  aiSetSettings,
  aiStatus,
  aiUsage,
  isAiUnavailable,
  translationGetSettings,
  translationSetKey,
  translationSetSettings,
  translationTargets,
  type AiSettings,
  type AiStatus,
  type AiUsage,
  type TranslationSettings,
  type TranslationTarget,
} from '../../lib/rpc/ai'

const TRANSLATION_SERVICES = ['', 'deepl', 'libretranslate', 'model'] as const

export function AiSection() {
  const locale = useUI((state) => state.locale)
  const [status, setStatus] = useState<AiStatus | null>(null)
  const [settings, setSettings] = useState<AiSettings>({ url: '', model: '', prompts: [] })
  const [models, setModels] = useState<string[]>([])
  const [keyInput, setKeyInput] = useState('')
  const [usage, setUsage] = useState<AiUsage | null>(null)
  const [translation, setTranslation] = useState<TranslationSettings | null>(null)
  const [targets, setTargets] = useState<TranslationTarget[]>([])
  const [transKeyInput, setTransKeyInput] = useState('')
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    try {
      const [statusResult, settingsResult] = await Promise.all([aiStatus(), aiGetSettings()])
      setStatus(statusResult)
      setSettings(settingsResult.settings)
      if (statusResult.privacy) {
        // 用量/翻译设置并行加载；隐私关或未配置时允许进页面，但生成入口禁用。
        void aiUsage().then(setUsage).catch(() => setUsage(null))
      }
      try {
        const translationResult = await translationGetSettings()
        setTranslation(translationResult.settings)
        if (translationResult.settings.service) {
          void translationTargets().then((result) => setTargets(result.items)).catch(() => setTargets([]))
        }
      } catch {
        setTranslation(null)
      }
    } catch (error) {
      // legacy 引擎（-32004）：整块不可用，保持空态由上方状态行提示。
      setStatus(null)
      toast.error(error instanceof Error ? error.message : String(error))
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const errorMessage = (error: unknown) =>
    error instanceof Error ? error.message : String(error)

  const withBusy = async (action: () => Promise<void>) => {
    setBusy(true)
    try {
      await action()
    } catch (error) {
      const unavailable = isAiUnavailable(error)
      toast.error(
        unavailable === 'notConfigured'
          ? t(locale, 'ai.notConfigured')
          : unavailable === 'privacyOff'
            ? t(locale, 'ai.privacyOff')
            : errorMessage(error),
      )
    } finally {
      setBusy(false)
    }
  }

  const saveSettings = () =>
    withBusy(async () => {
      const result = await aiSetSettings(settings)
      setSettings(result.settings)
      const refreshed = await aiStatus()
      setStatus(refreshed)
      toast.success(t(locale, 'ai.saved'))
    })

  const savePrivacy = (allow: boolean) =>
    withBusy(async () => {
      const result = await aiSetPrivacy(allow)
      setStatus((previous) => (previous ? { ...previous, privacy: result.privacy } : previous))
      if (!allow) setUsage(null)
    })

  const saveKey = (key: string) =>
    withBusy(async () => {
      const result = await aiSetKey(key)
      setKeyInput('')
      setStatus((previous) => (previous ? { ...previous, keySaved: result.saved } : previous))
      toast.success(t(locale, result.saved ? 'ai.key.saved' : 'ai.key.cleared'))
    })

  const refreshModels = () =>
    withBusy(async () => {
      const url = settings.url.trim()
      if (!url) {
        toast.error(t(locale, 'ai.model.refreshFailed', { message: t(locale, 'ai.url.placeholder') }))
        return
      }
      const result = await aiListModels(url)
      setModels(result.items)
      if (result.items.length && !result.items.includes(settings.model.trim())) {
        setSettings((previous) => ({ ...previous, model: result.items[0] }))
      }
    })

  const patchTranslation = (patch: Partial<TranslationSettings>) =>
    withBusy(async () => {
      const merged = { ...(translation ?? ({} as TranslationSettings)), ...patch }
      const result = await translationSetSettings(merged)
      setTranslation(result.settings)
      if (result.settings.service) {
        void translationTargets().then((targetsResult) => setTargets(targetsResult.items)).catch(() => setTargets([]))
      }
    })

  const saveTranslationKey = (service: string) =>
    withBusy(async () => {
      const result = await translationSetKey(service, transKeyInput)
      setTransKeyInput('')
      toast.success(t(locale, result.saved ? 'ai.key.saved' : 'ai.key.cleared'))
    })

  const configured = status?.configured ?? false
  const generationEnabled = configured && (status?.privacy ?? false)

  if (!status) {
    return (
      <div className="setting-row" data-test="ai-section">
        <div className="setting-main">
          <div className="setting-name">
            <Sparkles size={14} /> {t(locale, 'ai.title')}
          </div>
          <div className="setting-desc">{t(locale, 'ai.status.unconfigured')}</div>
        </div>
      </div>
    )
  }

  return (
    <div className="ai-section" data-test="ai-section">
      <div className="setting-row">
        <div className="setting-main">
          <div className="setting-name">
            <Sparkles size={14} /> {t(locale, 'ai.title')} ·{' '}
            {configured ? t(locale, 'ai.status.configured') : t(locale, 'ai.status.unconfigured')}
            {status.provider ? (
              <span className="ai-provider-tag">
                {t(locale, status.provider === 'local' ? 'ai.provider.local' : 'ai.provider.hosted')}
              </span>
            ) : null}
          </div>
          <div className="setting-desc">{t(locale, 'ai.desc')}</div>
        </div>
      </div>

      {/* 服务地址 / 模型 */}
      <label className="setting-row">
        <div className="setting-main">
          <div className="setting-name">{t(locale, 'ai.url')}</div>
        </div>
        <div className="setting-control">
          <input
            className="input"
            style={{ maxWidth: 280 }}
            data-test="ai-url"
            placeholder={t(locale, 'ai.url.placeholder')}
            value={settings.url}
            onChange={(event) => setSettings((previous) => ({ ...previous, url: event.target.value }))}
          />
        </div>
      </label>
      <div className="setting-row">
        <div className="setting-main">
          <div className="setting-name">{t(locale, 'ai.model')}</div>
        </div>
        <div className="setting-control ai-model-control">
          <input
            className="input"
            style={{ maxWidth: 200 }}
            data-test="ai-model"
            list="ai-model-options"
            placeholder={t(locale, 'ai.model.placeholder')}
            value={settings.model}
            onChange={(event) => setSettings((previous) => ({ ...previous, model: event.target.value }))}
          />
          <datalist id="ai-model-options">
            {models.map((model) => (
              <option key={model} value={model} />
            ))}
          </datalist>
          <button className="btn" data-test="ai-model-refresh" onClick={() => void refreshModels()}>
            {t(locale, 'ai.model.refresh')}
          </button>
        </div>
      </div>

      {/* 密钥（只写不读） */}
      <div className="setting-row">
        <div className="setting-main">
          <div className="setting-name">{t(locale, 'ai.key')}</div>
          <div className="setting-desc">{status.keySaved ? t(locale, 'ai.key.saved') : ''}</div>
        </div>
        <div className="setting-control ai-model-control">
          <input
            className="input"
            style={{ maxWidth: 200 }}
            type="password"
            data-test="ai-key"
            placeholder={t(locale, 'ai.key.placeholder')}
            value={keyInput}
            onChange={(event) => setKeyInput(event.target.value)}
            autoComplete="off"
          />
          <button
            className="btn btn-primary"
            data-test="ai-key-save"
            disabled={!keyInput.trim()}
            onClick={() => void saveKey(keyInput.trim())}
          >
            {t(locale, 'ai.key.save')}
          </button>
          {status.keySaved ? (
            <button className="btn" data-test="ai-key-clear" onClick={() => void saveKey('')}>
              {t(locale, 'ai.key.clear')}
            </button>
          ) : null}
        </div>
      </div>

      {/* 隐私开关 */}
      <div className="setting-row">
        <div className="setting-main">
          <div className="setting-name">{t(locale, 'ai.privacy')}</div>
          <div className="setting-desc">{t(locale, 'ai.privacy.hint')}</div>
        </div>
        <div className="setting-control">
          <button
            className={`switch ${status.privacy ? 'on' : ''}`}
            data-test="ai-privacy"
            aria-pressed={status.privacy}
            onClick={() => void savePrivacy(!status.privacy)}
          />
        </div>
      </div>

      {/* 自定义指令 */}
      <div className="setting-row ai-prompts-block">
        <div className="setting-main">
          <div className="setting-name">{t(locale, 'ai.prompts')}</div>
        </div>
        <div className="setting-control ai-prompts">
          {settings.prompts.map((prompt, index) => (
            <div className="ai-prompt-row" key={`${prompt.name}-${index}`}>
              <input
                className="input"
                style={{ width: 110 }}
                aria-label={t(locale, 'ai.prompts.name')}
                value={prompt.name}
                onChange={(event) =>
                  setSettings((previous) => {
                    const prompts = [...previous.prompts]
                    prompts[index] = { ...prompts[index], name: event.target.value }
                    return { ...previous, prompts }
                  })
                }
              />
              <input
                className="input"
                style={{ flex: 1 }}
                aria-label={t(locale, 'ai.prompts.instruction')}
                placeholder={t(locale, 'ai.prompts.instruction')}
                value={prompt.instruction}
                onChange={(event) =>
                  setSettings((previous) => {
                    const prompts = [...previous.prompts]
                    prompts[index] = { ...prompts[index], instruction: event.target.value }
                    return { ...previous, prompts }
                  })
                }
              />
              <button
                className="icon-btn"
                aria-label={t(locale, 'ai.prompts.remove')}
                onClick={() =>
                  setSettings((previous) => ({
                    ...previous,
                    prompts: previous.prompts.filter((_, at) => at !== index),
                  }))
                }
              >
                ×
              </button>
            </div>
          ))}
          <button
            className="btn"
            data-test="ai-prompt-add"
            onClick={() =>
              setSettings((previous) => ({
                ...previous,
                prompts: [...previous.prompts, { name: '', instruction: '' }],
              }))
            }
          >
            {t(locale, 'ai.prompts.add')}
          </button>
        </div>
      </div>

      <div className="ai-actions-row">
        <button className="btn btn-primary" data-test="ai-save" disabled={busy} onClick={() => void saveSettings()}>
          {busy ? <Loader2 size={13} className="ai-spin" /> : null}
          {t(locale, 'ai.save')}
        </button>
      </div>

      {/* 翻译服务 */}
      <div className="setting-row ai-translation-block" data-test="translation-block">
        <div className="setting-main">
          <div className="setting-name">{t(locale, 'translation.service')}</div>
        </div>
        <div className="setting-control ai-translation">
          <select
            className="input"
            data-test="translation-service"
            value={translation?.service ?? ''}
            onChange={(event) => void patchTranslation({ service: event.target.value })}
          >
            {TRANSLATION_SERVICES.map((service) => (
              <option key={service || 'none'} value={service}>
                {service === ''
                  ? t(locale, 'translation.notConfigured')
                  : t(locale, `translation.service.${service}`)}
              </option>
            ))}
          </select>
          {translation?.service === 'libretranslate' ? (
            <input
              className="input"
              style={{ maxWidth: 240 }}
              data-test="translation-service-url"
              placeholder={t(locale, 'translation.serviceUrl')}
              value={translation.libretranslateUrl}
              onChange={(event) => setTranslation({ ...translation, libretranslateUrl: event.target.value })}
              onBlur={() => void patchTranslation({ libretranslateUrl: translation.libretranslateUrl })}
            />
          ) : null}
          {translation?.service === 'deepl' || translation?.service === 'libretranslate' ? (
            <div className="ai-model-control">
              <input
                className="input"
                style={{ maxWidth: 200 }}
                type="password"
                data-test="translation-key"
                placeholder={t(locale, 'translation.key')}
                value={transKeyInput}
                onChange={(event) => setTransKeyInput(event.target.value)}
                autoComplete="off"
              />
              <button
                className="btn"
                data-test="translation-key-save"
                disabled={!transKeyInput.trim()}
                onClick={() => void saveTranslationKey(translation.service)}
              >
                {t(locale, 'translation.key.save')}
              </button>
            </div>
          ) : null}
          <select
            className="input"
            data-test="translation-target"
            value={translation?.target ?? ''}
            onChange={(event) => void patchTranslation({ target: event.target.value })}
          >
            <option value="">{t(locale, 'translation.targetFollowApp')}</option>
            {targets.map((target) => (
              <option key={target.code} value={target.code}>
                {target.name}
              </option>
            ))}
          </select>
          <div className="setting-row ai-inline-toggle">
            <div className="setting-main">
              <div className="setting-desc">{t(locale, 'translation.offer')}</div>
            </div>
            <div className="setting-control">
              <button
                className={`switch ${translation?.offer ? 'on' : ''}`}
                data-test="translation-offer"
                aria-pressed={Boolean(translation?.offer)}
                onClick={() => void patchTranslation({ offer: !translation?.offer })}
              />
            </div>
          </div>
        </div>
      </div>

      {/* 用量统计 */}
      <div className="setting-row" data-test="ai-usage">
        <div className="setting-main">
          <div className="setting-name">{t(locale, 'ai.usage')}</div>
          {usage ? (
            <div className="setting-desc">
              {t(locale, 'ai.usage.totalTokens')} {usage.totalTokens} ·{' '}
              {t(locale, 'ai.usage.totalRequests')} {usage.totalRequests} · {t(locale, 'ai.usage.last7')}{' '}
              {usage.last7DaysTokens} · {t(locale, 'ai.usage.last30')} {usage.last30DaysTokens}
            </div>
          ) : (
            <div className="setting-desc">{t(locale, 'ai.usage.empty')}</div>
          )}
        </div>
        <div className="setting-control ai-usage-table">
          {generationEnabled && usage?.items.length
            ? usage.items.slice(-14).map((day) => (
                <div className="ai-usage-row" key={day.date}>
                  <span>{t(locale, 'ai.usage.day', { date: day.date, tokens: day.totalTokens, count: day.requests })}</span>
                </div>
              ))
            : null}
        </div>
      </div>
    </div>
  )
}

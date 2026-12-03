/**
 * 设置 → AI
 *
 * AI 生成由 DBX 内置 AI 提供（`host.ai.*`）：
 * - 模型列表来自 DBX，本插件只保存“用哪个模型”的偏好；
 * - 不再有地址/密钥/自定义指令/用量统计；
 * - 保留插件侧隐私开关（允许把邮件内容发送给 AI 服务，默认关）。
 *
 * 翻译服务独立：DeepL / LibreTranslate 的密钥仍由宿主凭据库保管。
 */
import { useCallback, useEffect, useState } from 'react'
import { Loader2, Sparkles } from 'lucide-react'
import { toast } from 'sonner'
import '../../styles/ai.css'
import { t } from '../../lib/i18n'
import { useUI } from '../../stores/ui'
import {
  aiSetPrivacy,
  aiStatus,
  translationGetSettings,
  translationSetKey,
  translationSetSettings,
  translationTargets,
  type AiStatus,
  type TranslationSettings,
  type TranslationTarget,
} from '../../lib/rpc/ai'
import { hostAiState, setHostAiSelection, type HostAiModel } from '../../lib/hostAi'

const TRANSLATION_SERVICES = ['', 'deepl', 'libretranslate'] as const

export function AiSection() {
  const locale = useUI((state) => state.locale)
  const [status, setStatus] = useState<AiStatus | null>(null)
  const [models, setModels] = useState<HostAiModel[]>([])
  const [selected, setSelected] = useState<string>('')
  const [hostAvailable, setHostAvailable] = useState(false)
  const [translation, setTranslation] = useState<TranslationSettings | null>(null)
  const [targets, setTargets] = useState<TranslationTarget[]>([])
  const [transKeyInput, setTransKeyInput] = useState('')
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    try {
      const [statusResult, host] = await Promise.all([aiStatus(), hostAiState()])
      setStatus(statusResult)
      setHostAvailable(host.available)
      setModels(host.models)
      setSelected(host.model ? `${host.model.configId}::${host.model.model}` : '')
      try {
        const translationResult = await translationGetSettings()
        setTranslation(translationResult.settings)
        if (translationResult.settings.service) {
          void translationTargets()
            .then((result) => setTargets(result.items))
            .catch(() => setTargets([]))
        }
      } catch {
        setTranslation(null)
      }
    } catch (error) {
      // legacy 引擎（-32004）：整块不可用，保持空态由状态行提示。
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
      toast.error(errorMessage(error))
    } finally {
      setBusy(false)
    }
  }

  const chooseModel = (value: string) =>
    withBusy(async () => {
      const model = models.find((item) => `${item.configId}::${item.model}` === value)
      if (!model) return
      setHostAiSelection({ configId: model.configId, model: model.model })
      setSelected(value)
      setStatus((previous) =>
        previous ? { ...previous, configured: true, provider: 'dbx', model: model.model } : previous,
      )
      toast.success(t(locale, 'ai.saved'))
    })

  const savePrivacy = (allow: boolean) =>
    withBusy(async () => {
      const result = await aiSetPrivacy(allow)
      setStatus((previous) => (previous ? { ...previous, privacy: result.privacy } : previous))
    })

  const saveTranslationKey = (service: string) =>
    withBusy(async () => {
      const result = await translationSetKey(service, transKeyInput.trim())
      setTransKeyInput('')
      toast.success(t(locale, result.saved ? 'translation.key.save' : 'translation.key.clear'))
    })

  const patchTranslation = (patch: Partial<TranslationSettings>) =>
    withBusy(async () => {
      const merged = { ...(translation ?? ({} as TranslationSettings)), ...patch }
      const result = await translationSetSettings(merged)
      setTranslation(result.settings)
      if (result.settings.service) {
        void translationTargets()
          .then((targetsResult) => setTargets(targetsResult.items))
          .catch(() => setTargets([]))
      } else {
        setTargets([])
      }
    })

  const configured = status?.configured ?? false
  const generationEnabled = configured && Boolean(status?.privacy)

  return (
    <div className="setting-block" data-test="ai-section">
      <div className="setting-row">
        <div className="setting-main">
          <div className="setting-name">
            <Sparkles size={14} /> {t(locale, 'ai.title')} ·{' '}
            {configured ? t(locale, 'ai.status.configured') : t(locale, 'ai.status.unconfigured')}
            {configured ? <span className="ai-provider-tag">{t(locale, 'ai.provider.dbx')}</span> : null}
          </div>
          <div className="setting-desc">{t(locale, 'ai.desc')}</div>
        </div>
      </div>

      {/* DBX 模型 */}
      <div className="setting-row">
        <div className="setting-main">
          <div className="setting-name">{t(locale, 'ai.model')}</div>
          <div className="setting-desc">{t(locale, 'ai.model.hint')}</div>
        </div>
        <div className="setting-control ai-model-control">
          {!hostAvailable ? (
            <div className="setting-desc" data-test="ai-host-unavailable">
              {t(locale, 'ai.hostUnavailable')}
            </div>
          ) : models.length === 0 ? (
            <div className="setting-desc" data-test="ai-model-none">
              {t(locale, 'ai.model.none')}
            </div>
          ) : (
            <select
              className="input"
              style={{ maxWidth: 280 }}
              data-test="ai-model"
              value={selected}
              onChange={(event) => void chooseModel(event.target.value)}
            >
              {models.map((model) => {
                const value = `${model.configId}::${model.model}`
                return (
                  <option key={value} value={value}>
                    {model.name} · {model.model}
                  </option>
                )
              })}
            </select>
          )}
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
            className={`switch ${status?.privacy ? 'on' : ''}`}
            data-test="ai-privacy"
            aria-pressed={Boolean(status?.privacy)}
            disabled={busy}
            onClick={() => void savePrivacy(!status?.privacy)}
          />
        </div>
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
                  ? t(locale, 'translation.service.none')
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

      {busy ? (
        <div className="ai-actions-row">
          <Loader2 size={13} className="ai-spin" />
        </div>
      ) : null}
      {/* generationEnabled 保留给无模型/隐私关时的状态提示 */}
      {!generationEnabled && configured ? (
        <div className="setting-desc" data-test="ai-privacy-off-hint">
          {t(locale, 'ai.privacyOff')}
        </div>
      ) : null}
    </div>
  )
}

/**
 * 设置 → 外观：主题预设、自定义色板、界面字号、列表开关、拼写检查与消息颜色。
 * W4-C 对标 flectar V01 theme-editor / message-colors + C02 拼写检查等价。
 *
 * 持久化策略：有后端等价键的偏好（themePreset/customTheme/interfaceTextSize/
 * showAvatars/groupMailByDate）走 mail.saveSettings（engine/legacy/demo 通吃），
 * 同时镜像进 ui store（消费端只读 ui store）；messageColors/spellcheck 没有
 * 后端等价键，只在 ui store 本地持久化。
 */
import { useState } from 'react'
import { Plus, Trash2 } from 'lucide-react'
import { t } from '../../lib/i18n'
import { ACCENT_PRESETS, CORNERS, INTERFACE_TEXT_SIZES } from '../../lib/appearance'
import type { Corners, CustomThemeColors, CustomThemeSetting, InterfaceTextSize, ThemePreset } from '../../lib/rpc'
import { useMail } from '../../stores/mail'
import { useUI } from '../../stores/ui'
import { Toggle, useSaveSettings } from './shared'
import '../../styles/appearance-settings.css'

const MESSAGE_COLOR_PALETTE = ['#3584e4', '#2ec27e', '#9141ac', '#e01b24', '#e5a50a', '#14b8a6', '#c061cb', '#e8660c']

const COLOR_SLOTS: { slot: keyof CustomThemeColors; labelKey: string }[] = [
  { slot: 'primary', labelKey: 'appearance.slot.primary' },
  { slot: 'pageBackground', labelKey: 'appearance.slot.pageBackground' },
  { slot: 'surface', labelKey: 'appearance.slot.surface' },
  { slot: 'text', labelKey: 'appearance.slot.text' },
  { slot: 'border', labelKey: 'appearance.slot.border' },
]

export function AppearanceSection() {
  const locale = useUI((state) => state.locale)
  const accentPreset = useUI((state) => state.accentPreset)
  const customTheme = useUI((state) => state.customTheme)
  const interfaceTextSize = useUI((state) => state.interfaceTextSize)
  const corners = useUI((state) => state.corners)
  const showAvatars = useUI((state) => state.showAvatars)
  const messageColors = useUI((state) => state.messageColors)
  const spellcheck = useUI((state) => state.spellcheck)
  const setAccentPreset = useUI((state) => state.setAccentPreset)
  const setCustomTheme = useUI((state) => state.setCustomTheme)
  const setInterfaceTextSize = useUI((state) => state.setInterfaceTextSize)
  const setCorners = useUI((state) => state.setCorners)
  const setShowAvatars = useUI((state) => state.setShowAvatars)
  const setMessageColors = useUI((state) => state.setMessageColors)
  const setSpellcheck = useUI((state) => state.setSpellcheck)
  const groupMailByDate = useMail((state) => state.settings.groupMailByDate)
  // UX-8：主题三态开关跟着 settings 走（与原 GeneralTab 同一持久化路径）
  const theme = useMail((state) => state.settings.theme)
  const save = useSaveSettings()

  const choosePreset = (preset: ThemePreset) => {
    setAccentPreset(preset)
    void save({ themePreset: preset })
  }

  const updateCustomColor = (scheme: 'light' | 'dark', slot: keyof CustomThemeColors, color: string) => {
    const next: CustomThemeSetting = { ...customTheme, [scheme]: { ...customTheme[scheme], [slot]: color } }
    setCustomTheme(next)
    // 改动即以 custom 预设生效；保存失败仅弹 toast（useSaveSettings 语义）。
    if (accentPreset !== 'custom') setAccentPreset('custom')
    void save({ themePreset: 'custom', customTheme: next })
  }

  const chooseTextSize = (size: InterfaceTextSize) => {
    setInterfaceTextSize(size)
    void save({ interfaceTextSize: size })
  }

  const chooseCorners = (value: Corners) => {
    setCorners(value)
    void save({ corners: value })
  }

  /* 消息颜色：行是本地草稿，提交时过滤空邮箱写入 store 的 Record */
  const [rows, setRows] = useState<{ email: string; color: string }[]>(() =>
    Object.entries(messageColors).map(([email, color]) => ({ email, color })),
  )
  const commitRows = (next: { email: string; color: string }[]) => {
    setRows(next)
    const record: Record<string, string> = {}
    for (const row of next) {
      const email = row.email.trim()
      if (email) record[email] = row.color
    }
    setMessageColors(record)
  }
  const updateRow = (index: number, patch: Partial<{ email: string; color: string }>) => {
    commitRows(rows.map((row, i) => (i === index ? { ...row, ...patch } : row)))
  }
  const addRow = () => {
    const used = new Set(rows.map((row) => row.color))
    const color = MESSAGE_COLOR_PALETTE.find((item) => !used.has(item)) ?? MESSAGE_COLOR_PALETTE[rows.length % MESSAGE_COLOR_PALETTE.length]
    commitRows([...rows, { email: '', color }])
  }
  const removeRow = (index: number) => {
    commitRows(rows.filter((_, i) => i !== index))
  }

  return (
    <div className="appearance-section" data-role="appearance-panel">
      {/* UX-8：主题（跟随系统/浅色/深色）从「通用」移到「外观」顶部 */}
      <div className="setting-row" data-role="appearance-theme">
        <div className="setting-main">
          <div className="setting-name">{t(locale, 'settings.theme')}</div>
        </div>
        <div className="setting-control">
          <div className="seg" data-test="appearance-theme-seg">
            {(['system', 'light', 'dark'] as const).map((value) => (
              <button
                key={value}
                className={`seg-btn ${theme === value ? 'active' : ''}`}
                onClick={() => void save({ theme: value })}
              >
                {t(locale, `settings.theme.${value}`)}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="setting-row">
        <div className="setting-main">
          <div className="setting-name">{t(locale, 'appearance.themePreset')}</div>
          <div className="setting-desc">{t(locale, 'appearance.themePresetHint')}</div>
        </div>
        <div className="setting-control">
          <div className="seg" data-role="preset-seg">
            {ACCENT_PRESETS.map((preset) => (
              <button
                key={preset}
                data-preset={preset}
                className={`seg-btn ${accentPreset === preset ? 'active' : ''}`}
                onClick={() => choosePreset(preset)}
              >
                {t(locale, `appearance.preset.${preset}`)}
              </button>
            ))}
          </div>
        </div>
      </div>

      {accentPreset === 'custom' && (
        <div className="appearance-palette" data-role="custom-palette">
          <div className="setting-name">{t(locale, 'appearance.customPalette')}</div>
          <div className="setting-desc">{t(locale, 'appearance.customPaletteHint')}</div>
          {(['light', 'dark'] as const).map((scheme) => (
            <div className="appearance-palette-scheme" key={scheme} data-scheme={scheme}>
              <div className="appearance-palette-title">{t(locale, `appearance.mode.${scheme}`)}</div>
              <div className="appearance-palette-slots">
                {COLOR_SLOTS.map(({ slot, labelKey }) => (
                  <label className="appearance-slot" key={slot}>
                    <input
                      type="color"
                      className="appearance-color"
                      data-color-input={`${scheme}-${slot}`}
                      value={customTheme[scheme][slot]}
                      onChange={(event) => updateCustomColor(scheme, slot, event.target.value)}
                    />
                    <span className="appearance-slot-label">{t(locale, labelKey)}</span>
                  </label>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="setting-row">
        <div className="setting-main">
          <div className="setting-name">{t(locale, 'appearance.textSize')}</div>
          <div className="setting-desc">{t(locale, 'appearance.textSizeHint')}</div>
        </div>
        <div className="setting-control">
          <div className="seg" data-role="text-size-seg">
            {INTERFACE_TEXT_SIZES.map((size) => (
              <button
                key={size}
                data-size={size}
                className={`seg-btn ${interfaceTextSize === size ? 'active' : ''}`}
                onClick={() => chooseTextSize(size)}
              >
                {t(locale, `appearance.textSize.${size}`)}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="setting-row">
        <div className="setting-main">
          <div className="setting-name">{t(locale, 'appearance.corners')}</div>
          <div className="setting-desc">{t(locale, 'appearance.cornersHint')}</div>
        </div>
        <div className="setting-control">
          <div className="seg" data-role="corners-seg">
            {CORNERS.map((option) => (
              <button
                key={option}
                data-corners={option}
                className={`seg-btn ${corners === option ? 'active' : ''}`}
                onClick={() => chooseCorners(option)}
              >
                {t(locale, `appearance.corners.${option}`)}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div data-role="toggle-avatars">
        <Toggle
          label={t(locale, 'appearance.showAvatars')}
          hint={t(locale, 'appearance.showAvatarsHint')}
          value={showAvatars}
          onChange={(value) => {
            setShowAvatars(value)
            void save({ showAvatars: value })
          }}
        />
      </div>

      <div data-role="toggle-group-date">
        <Toggle
          label={t(locale, 'appearance.groupByDate')}
          hint={t(locale, 'appearance.groupByDateHint')}
          value={groupMailByDate}
          onChange={(value) => void save({ groupMailByDate: value })}
        />
      </div>

      <div data-role="toggle-spellcheck">
        <Toggle
          label={t(locale, 'appearance.spellcheck')}
          hint={t(locale, 'appearance.spellcheckHint')}
          value={spellcheck}
          onChange={setSpellcheck}
        />
      </div>

      <div className="appearance-message-colors" data-role="message-colors">
        <div className="setting-main">
          <div className="setting-name">{t(locale, 'appearance.messageColors')}</div>
          <div className="setting-desc">{t(locale, 'appearance.messageColorsHint')}</div>
        </div>
        <div className="mc-list" data-role="mc-list">
          {rows.map((row, index) => (
            <div className="mc-row" data-role="mc-row" key={index}>
              <input
                className="input mc-email"
                data-role="mc-email"
                type="email"
                placeholder={t(locale, 'appearance.messageColorsEmail')}
                value={row.email}
                onChange={(event) => updateRow(index, { email: event.target.value })}
              />
              <input
                type="color"
                className="appearance-color mc-color"
                data-role="mc-color"
                value={row.color}
                aria-label={t(locale, 'appearance.messageColors')}
                onChange={(event) => updateRow(index, { color: event.target.value })}
              />
              <button
                className="icon-btn"
                data-role="mc-remove"
                aria-label={t(locale, 'appearance.messageColorsRemove')}
                onClick={() => removeRow(index)}
              >
                <Trash2 size={14} />
              </button>
            </div>
          ))}
          {rows.length === 0 && <div className="mc-empty">{t(locale, 'appearance.messageColorsEmpty')}</div>}
          <button className="btn btn-sm" data-role="mc-add" onClick={addRow}>
            <Plus size={14} />
            {t(locale, 'appearance.messageColorsAdd')}
          </button>
        </div>
      </div>
    </div>
  )
}

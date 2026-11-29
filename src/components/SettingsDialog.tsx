/**
 * 设置对话框外壳：overlay/dialog 结构、头部、tab 条与底部按钮。
 * tab 体由 `settings/registry.tsx` 的 SETTINGS_TABS 注册表渲染，
 * 各 tab 自行取 store 数据，外壳不持有任何设置状态。
 */
import { X } from 'lucide-react'
import { t } from '../lib/i18n'
import { useUI } from '../stores/ui'
import { SETTINGS_TABS } from './settings/registry'

export function SettingsDialog() {
  const locale = useUI((state) => state.locale)
  const tab = useUI((state) => state.settingsTab)
  const openDialog = useUI((state) => state.openDialog)
  const closeDialog = useUI((state) => state.closeDialog)
  const ActiveTab = SETTINGS_TABS.find((item) => item.key === tab)?.Component

  return (
    <div className="overlay" style={{ zIndex: 45 }}>
      <div className="dialog">
        <div className="dialog-head">
          <span className="dialog-title">{t(locale, 'settings.title')}</span>
          <button className="icon-btn" onClick={closeDialog}>
            <X size={16} />
          </button>
        </div>
        <div className="tabs">
          {SETTINGS_TABS.map((item) => (
            <button
              key={item.key}
              className={`tab ${tab === item.key ? 'active' : ''}`}
              onClick={() => openDialog('settings', item.key)}
            >
              {t(locale, item.labelKey)}
            </button>
          ))}
        </div>

        <div className="dialog-body">{ActiveTab ? <ActiveTab /> : null}</div>

        <div className="dialog-foot">
          <span className="grow" />
          <button className="btn btn-primary" onClick={closeDialog}>
            {t(locale, 'action.close')}
          </button>
        </div>
      </div>
    </div>
  )
}

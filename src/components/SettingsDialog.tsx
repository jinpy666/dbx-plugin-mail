/**
 * 设置对话框外壳：overlay/dialog 结构、头部、tab 条与底部按钮。
 * tab 体由 `settings/registry.tsx` 的 SETTINGS_TABS 注册表渲染，
 * 各 tab 自行取 store 数据，外壳不持有任何设置状态。
 *
 * UX-1：关闭前检查未保存的编辑（ServerSection 等经 dirtyGuard 登记）——
 * 关闭按钮与 Esc 都先过应用内确认（关闭=放弃，取消=留在编辑）。
 */
import { useEffect, useState } from 'react'
import { X } from 'lucide-react'
import { t } from '../lib/i18n'
import { useUI } from '../stores/ui'
import { SETTINGS_TABS } from './settings/registry'
import { hasUnsavedSettingsEdits } from './settings/dirtyGuard'

export function SettingsDialog() {
  const locale = useUI((state) => state.locale)
  const tab = useUI((state) => state.settingsTab)
  const openDialog = useUI((state) => state.openDialog)
  const closeDialog = useUI((state) => state.closeDialog)
  const ActiveTab = SETTINGS_TABS.find((item) => item.key === tab)?.Component
  /** UX-1：未保存确认行（沿用 AutoReply pendingAsk 的应用内二次确认模式） */
  const [confirmDiscard, setConfirmDiscard] = useState(false)

  const attemptClose = () => {
    if (hasUnsavedSettingsEdits()) {
      setConfirmDiscard(true)
      return
    }
    closeDialog()
  }

  // Esc 也要过确认：capture 阶段拦截，App.tsx 的全局 Esc（关闭任意对话框）不感知
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      if (event.repeat) return
      if (confirmDiscard) {
        setConfirmDiscard(false)
        event.preventDefault()
        event.stopImmediatePropagation()
        return
      }
      if (hasUnsavedSettingsEdits()) {
        setConfirmDiscard(true)
        event.preventDefault()
        event.stopImmediatePropagation()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [confirmDiscard])

  return (
    <div className="overlay" style={{ zIndex: 45 }}>
      <div className="dialog">
        <div className="dialog-head">
          <span className="dialog-title">{t(locale, 'settings.title')}</span>
          <button className="icon-btn" aria-label={t(locale, 'action.close')} onClick={attemptClose}>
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
          {confirmDiscard && (
            <span className="settings-unsaved" data-test="settings-unsaved-confirm" role="alertdialog">
              <span className="settings-unsaved-text">{t(locale, 'settings.unsavedTitle')}</span>
              <button
                className="btn btn-sm"
                data-test="settings-unsaved-stay"
                onClick={() => setConfirmDiscard(false)}
              >
                {t(locale, 'settings.unsavedStay')}
              </button>
              <button
                className="btn btn-sm btn-danger"
                data-test="settings-unsaved-discard"
                onClick={() => {
                  setConfirmDiscard(false)
                  closeDialog()
                }}
              >
                {t(locale, 'settings.unsavedDiscard')}
              </button>
            </span>
          )}
          <span className="grow" />
          <button className="btn btn-primary" onClick={attemptClose}>
            {t(locale, 'action.close')}
          </button>
        </div>
      </div>
    </div>
  )
}

/**
 * 设置对话框 tab 注册表：key/labelKey 与原 TABS 数组一致，顺序即渲染顺序。
 * SettingsDialog 只渲染外壳，tab 体由各 Component 自治。
 */
import type * as React from 'react'
import type { SettingsTab } from '../../stores/ui'
import { syncAppearanceFromSettings } from '../../stores/ui'
import { useMail } from '../../stores/mail'
import { AboutTab } from './AboutTab'
import { AccountsTab } from './AccountsTab'
import { AppearanceSection } from './AppearanceSection'
import { GeneralTab } from './GeneralTab'
import { RulesTab } from './RulesTab'
import { CalendarSettingsSection } from '../calendar/SettingsSection'
import { AiSection } from '../ai/AiSection'
import { AgentSection } from '../settings/AgentSection'
import { SyncTab } from './SyncTab'
import { PgpSection } from './PgpSection'

export type SettingsTabEntry = {
  key: SettingsTab
  labelKey: string
  Component: React.FC
}

/**
 * W5-C：OpenPGP 状态区挂在「通用」tab 尾部。stores/ui 的 SettingsTab 枚举
 * 不动（不加新 tab），这里用包装组件把 GeneralTab 与 PgpSection 组合，
 * 对 SettingsDialog 完全透明。
 */
function GeneralTabWithPgp() {
  return (
    <>
      <GeneralTab />
      <PgpSection />
    </>
  )
}

export const SETTINGS_TABS: SettingsTabEntry[] = [
  { key: 'general', labelKey: 'settings.general', Component: GeneralTabWithPgp },
  { key: 'appearance', labelKey: 'appearance.title', Component: AppearanceSection },
  { key: 'accounts', labelKey: 'settings.accounts', Component: AccountsTab },
  { key: 'rules', labelKey: 'settings.rules', Component: RulesTab },
  { key: 'sync', labelKey: 'settings.sync', Component: SyncTab },
  { key: 'calendar', labelKey: 'calendar.title', Component: CalendarSettingsSection },
  { key: 'ai', labelKey: 'ai.title', Component: AiSection },
  { key: 'agent', labelKey: 'agent.title', Component: AgentSection },
  { key: 'about', labelKey: 'settings.about', Component: AboutTab },
]

/*
 * W4-C：后端 settings → ui store 的外观镜像。App 静态 import SettingsDialog
 * → registry，模块求值即绑定（只绑一次）；bootstrap / saveSettings 返回后
 * ThreadList/Reader 等消费端能立刻从 ui store 读到 showAvatars 等镜像值，
 * 与设置页是否打开无关。
 */
let appearanceMirrorBound = false
function bindAppearanceMirror(): void {
  if (appearanceMirrorBound) return
  appearanceMirrorBound = true
  const mirror = (state: { settings: unknown }): void => {
    syncAppearanceFromSettings(state.settings as Parameters<typeof syncAppearanceFromSettings>[0])
  }
  mirror(useMail.getState())
  useMail.subscribe(mirror)
}
bindAppearanceMirror()

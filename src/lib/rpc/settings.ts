/**
 * 设置域 API：全局界面偏好 Settings 的读写
 * （从 lib/rpc.ts 拆出，类型与方法保持不变）。
 */

import { call } from './common'
import type { Locale } from '../i18n'

/** 命名主题预设；custom 时使用 customTheme 色板 */
export type ThemePreset = 'default' | 'teal' | 'green' | 'purple' | 'custom'

/** 界面字号（根字号缩放）；core 五档收敛为三档 */
export type InterfaceTextSize = 'small' | 'medium' | 'large'

/** 一组色板（浅色或深色）：主色 / 页面底色 / 内容面 / 正文 / 边框 */
export interface CustomThemeColors {
  primary: string
  pageBackground: string
  surface: string
  text: string
  border: string
}

/** 自定义色板：浅深各一组 */
export interface CustomThemeSetting {
  light: CustomThemeColors
  dark: CustomThemeColors
}

export interface Settings {
  theme: 'system' | 'light' | 'dark'
  locale: Locale
  density: 'comfortable' | 'compact'
  remoteImages: boolean
  markReadOnOpen: boolean
  undoDelay: number
  syncInterval: number
  conversations: boolean
  /** 列表每页条数（插件侧界面偏好，默认引擎下同样持久化） */
  pageSize: number
  /** 列表摘要行数（0 = 不显示） */
  previewLines: number
  /** 列表/阅读器显示发件人头像 */
  showAvatars: boolean
  /** 列表按本地日期分组 */
  groupMailByDate: boolean
  /** 命名主题预设（W4-C 外观扩容；legacy 引擎不认识，由 ui store 兜底） */
  themePreset?: ThemePreset
  /** 自定义色板（themePreset=custom 时生效；浅深各 5 色） */
  customTheme?: CustomThemeSetting
  /** 界面字号：小/中/大 */
  interfaceTextSize?: InterfaceTextSize
}

/* ---------------- 设置 ---------------- */

export function getSettings(): Promise<{ settings: Settings }> {
  return call('settings/get')
}

export function saveSettings(settings: Settings): Promise<{ settings: Settings }> {
  return call('settings/set', { settings })
}

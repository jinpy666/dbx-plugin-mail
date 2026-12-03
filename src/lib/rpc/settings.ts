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

/** 打开邮件时的默认显示方式（上游 #544） */
export type MessageView = 'original' | 'reader' | 'plainText'

/** 界面圆角五档（上游 #570） */
export type Corners = 'square' | 'small' | 'default' | 'large' | 'larger'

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

/** 手动代理：kind + 地址 + 例外列表（settings/networkProxy.manual） */
export interface NetworkProxyManual {
  kind: 'socks5' | 'http' | 'socks4a'
  host: string
  port: number
  user: string
  bypass: string
}

/** 全局代理：跟随系统（含 DBX 应用代理）/ 直连 / 手动 */
export interface NetworkProxySetting {
  mode: 'system' | 'direct' | 'manual'
  manual: NetworkProxyManual
}

export interface Settings {
  theme: 'system' | 'light' | 'dark'
  /** 'host' 哨兵 = 跟随 DBX 宿主语言（W7 默认）；后端按不透明字符串存取 */
  locale: Locale | 'host'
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
  /** 打开邮件时的默认显示方式（original / reader / plainText） */
  messageView?: MessageView
  /** 纯文本是否等宽显示（上游 plain_text_fixed_width） */
  plainTextFixedWidth?: boolean
  /** 界面圆角（square / small / default / large / larger） */
  corners?: Corners
  /** 全局代理（flectar 引擎 v1 新增；legacy 引擎不认识，读不到就按跟随系统理解） */
  networkProxy?: NetworkProxySetting
  /** 只读：代理密码是否已在后端保存（true 时密码框提示「已保存」） */
  networkProxyPasswordSaved?: boolean
}

/* ---------------- 设置 ---------------- */

export function getSettings(): Promise<{ settings: Settings }> {
  return call('settings/get')
}

export function saveSettings(
  settings: Settings,
  /** 代理密码：不传=保留已存，''=清除，非空=改写 */
  options?: { proxyPassword?: string },
): Promise<{ settings: Settings }> {
  return call('settings/set', {
    settings,
    ...(options?.proxyPassword !== undefined ? { proxyPassword: options.proxyPassword } : {}),
  })
}

/**
 * W4-C 外观引擎：主题预设色板、自定义色板与根字号的 CSS 变量应用。
 *
 * 职责（对标 flectar V01 theme-editor/message-colors 的桌面端等价）：
 * - 命名预设（default/teal/green/purple）与自定义色板（浅深各 5 色）统一
 *   映射到 document root 的 CSS 变量，浅色 `:root` + 深色
 *   `html[data-theme="dark"]` 各一组，运行时注入 <style>，主题翻转无需重算；
 * - 界面字号做根字号缩放（小/中/大 → 0.9/1.0/1.15，与 core
 *   InterfaceTextSize 的 factor 对齐；core 五档 larger/largest 由映射收敛）；
 * - default 预设直接使用 base.css 的精确值，保证默认观感零回归。
 *
 * 色板数据形状与后端 core `CustomTheme` / `settings/get` 的 v1 JSON 一致
 * （light/dark 各 primary/pageBackground/surface/text/border）。
 */

import type { Corners, CustomThemeColors, CustomThemeSetting, InterfaceTextSize, ThemePreset } from './rpc'

/** 预设顺序即设置页展示顺序 */
export const ACCENT_PRESETS: readonly ThemePreset[] = ['default', 'teal', 'green', 'purple', 'custom']

/** 界面字号档位（小/中/大） */
export const INTERFACE_TEXT_SIZES: readonly InterfaceTextSize[] = ['small', 'medium', 'large']

/** 界面圆角档位（上游 #570；顺序即设置页展示顺序） */
export const CORNERS: readonly Corners[] = ['square', 'small', 'default', 'large', 'larger']

/** 圆角档位 → root CSS 变量 --corner-radius（供 styles/appearance.css 消费） */
export const CORNER_RADIUS: Record<Corners, string> = {
  square: '0px',
  small: '4px',
  default: '8px',
  large: '12px',
  larger: '16px',
}

/** 根字号缩放系数，与 core InterfaceTextSize::factor 对齐 */
export const TEXT_SIZE_FACTOR: Record<InterfaceTextSize, number> = {
  small: 0.9,
  medium: 1.0,
  large: 1.15,
}

const BASE_FONT_SIZE = 14

/** 自定义色板的兜底值 = core CustomTheme::default()（动作蓝） */
export const DEFAULT_CUSTOM_THEME: CustomThemeSetting = {
  light: { primary: '#0969da', pageBackground: '#f2f2f0', surface: '#ffffff', text: '#202120', border: '#d9d9d6' },
  dark: { primary: '#0969da', pageBackground: '#111213', surface: '#18191a', text: '#f3f3f2', border: '#292a2b' },
}

/** 命名预设的 5 色组；default 用 base.css 的精确基线 */
const PRESET_COLORS: Record<Exclude<ThemePreset, 'custom'>, CustomThemeSetting> = {
  default: DEFAULT_CUSTOM_THEME,
  teal: {
    light: { primary: '#0f766e', pageBackground: '#eef2f1', surface: '#ffffff', text: '#17211f', border: '#d3dedb' },
    dark: { primary: '#2dd4bf', pageBackground: '#0f1413', surface: '#131918', text: '#e6efec', border: '#273632' },
  },
  green: {
    light: { primary: '#1a7f37', pageBackground: '#f0f2ee', surface: '#ffffff', text: '#1a231a', border: '#d5ded4' },
    dark: { primary: '#3fb950', pageBackground: '#101410', surface: '#141814', text: '#e9f0e8', border: '#273327' },
  },
  purple: {
    light: { primary: '#8250df', pageBackground: '#f1f0f4', surface: '#ffffff', text: '#201e26', border: '#dbd7e4' },
    dark: { primary: '#ab7df8', pageBackground: '#121016', surface: '#16141b', text: '#eeeaf4', border: '#2e2939' },
  },
}

/* ---------------- 颜色工具 ---------------- */

type Rgb = { r: number; g: number; b: number }

function hexToRgb(hex: string): Rgb {
  const body = hex.replace('#', '')
  const full =
    body.length === 3
      ? body
          .split('')
          .map((c) => c + c)
          .join('')
      : body
  return {
    r: parseInt(full.slice(0, 2), 16),
    g: parseInt(full.slice(2, 4), 16),
    b: parseInt(full.slice(4, 6), 16),
  }
}

function clamp(value: number): number {
  return Math.max(0, Math.min(255, Math.round(value)))
}

function rgbToHex({ r, g, b }: Rgb): string {
  return `#${[r, g, b].map((v) => clamp(v).toString(16).padStart(2, '0')).join('')}`
}

/** a 向 b 混合 r（0..1） */
function mix(a: string, b: string, r: number): string {
  const ca = hexToRgb(a)
  const cb = hexToRgb(b)
  return rgbToHex({
    r: ca.r * (1 - r) + cb.r * r,
    g: ca.g * (1 - r) + cb.g * r,
    b: ca.b * (1 - r) + cb.b * r,
  })
}

/** 简易相对亮度（0..1），只用于对比色决策 */
function luminance(hex: string): number {
  const { r, g, b } = hexToRgb(hex)
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255
}

function rgba(hex: string, alpha: number): string {
  const { r, g, b } = hexToRgb(hex)
  return `rgba(${r}, ${g}, ${b}, ${alpha})`
}

const WHITE = '#ffffff'
const BLACK = '#000000'

/**
 * 5 色组 → 该 scheme 的完整 CSS 变量组。派生比例取自 base.css 基线值
 * （primary/accent 族、中性灰阶、层级面），保证派生预设与默认观感同一体系。
 */
function deriveVars(colors: CustomThemeColors, scheme: 'light' | 'dark'): Record<string, string> {
  const dark = scheme === 'dark'
  const { primary: p, pageBackground: w, surface: s, text: t, border: b } = colors
  // 深色主题的动作色更亮，ink 用深色；浅色主题按亮度兜底。
  const ink = dark
    ? luminance(p) > 0.3
      ? mix(p, BLACK, 0.85)
      : WHITE
    : luminance(p) > 0.55
      ? mix(w, BLACK, 0.8)
      : WHITE
  const soft = mix(p, s, dark ? 0.75 : 0.85)
  return {
    '--primary': p,
    '--primary-hover': mix(p, WHITE, 0.12),
    '--primary-pressed': mix(p, BLACK, dark ? 0.15 : 0.12),
    '--primary-ink': ink,
    '--accent': p,
    '--accent-hover': mix(p, WHITE, 0.12),
    '--accent-ink': ink,
    '--accent-soft': soft,
    '--accent-pale': mix(p, s, dark ? 0.85 : 0.94),
    '--accent-tint': rgba(p, dark ? 0.16 : 0.1),
    '--accent-tint-strong': soft,
    '--window': w,
    '--sidebar': mix(w, t, dark ? 0.02 : 0.01),
    '--view': s,
    '--surface-raised': dark ? mix(s, t, 0.02) : mix(s, w, 0.25),
    '--popover': dark ? mix(s, t, 0.04) : s,
    '--pill': dark ? mix(s, t, 0.05) : mix(w, t, 0.01),
    '--pill-hover': dark ? mix(s, t, 0.06) : mix(w, t, 0.04),
    '--hairline': dark ? mix(s, t, 0.05) : mix(b, w, 0.5),
    '--border': b,
    '--ink': t,
    '--ink-dim': mix(t, s, dark ? 0.36 : 0.4),
    '--ink-faint': mix(t, s, dark ? 0.58 : 0.54),
    '--title': t,
    '--heading': mix(t, dark ? BLACK : WHITE, 0.06),
    '--body-text': mix(t, dark ? BLACK : WHITE, 0.18),
    '--secondary': mix(t, s, dark ? 0.36 : 0.4),
    '--muted': mix(t, s, dark ? 0.5 : 0.48),
    '--faint': mix(t, s, dark ? 0.58 : 0.54),
    '--selected-row': dark ? mix(s, t, 0.06) : mix(w, t, 0.05),
    '--avatar-bg': dark ? mix(s, t, 0.11) : mix(b, w, 0.5),
    '--focus-ring': `0 0 0 3px ${rgba(p, dark ? 0.3 : 0.24)}`,
  }
}

/** base.css 的精确基线（default 预设零回归） */
const DEFAULT_LIGHT_VARS: Record<string, string> = {
  '--primary': '#0969da',
  '--primary-hover': '#1675df',
  '--primary-pressed': '#0757b5',
  '--primary-ink': '#ffffff',
  '--accent': '#0969da',
  '--accent-hover': '#1675df',
  '--accent-ink': '#ffffff',
  '--accent-soft': '#dcecff',
  '--accent-pale': '#edf6ff',
  '--accent-tint': 'rgba(9, 105, 218, 0.1)',
  '--accent-tint-strong': '#dcecff',
  '--window': '#f2f2f0',
  '--sidebar': '#f0f0ee',
  '--view': '#ffffff',
  '--surface-raised': '#fbfbfa',
  '--popover': '#ffffff',
  '--pill': '#f1f1ef',
  '--pill-hover': '#e8e8e5',
  '--hairline': '#e6e6e2',
  '--border': '#d9d9d6',
  '--ink': '#202120',
  '--ink-dim': '#72736f',
  '--ink-faint': '#949591',
  '--title': '#202120',
  '--heading': '#30312f',
  '--body-text': '#4b4c49',
  '--secondary': '#72736f',
  '--muted': '#888985',
  '--faint': '#949591',
  '--selected-row': '#e9e9e6',
  '--avatar-bg': '#e6e6e2',
  '--focus-ring': '0 0 0 3px rgba(9, 105, 218, 0.24)',
}

const DEFAULT_DARK_VARS: Record<string, string> = {
  '--primary': '#0969da',
  '--primary-hover': '#1675df',
  '--primary-pressed': '#0757b5',
  '--primary-ink': '#ffffff',
  '--accent': '#5ca3ff',
  '--accent-hover': '#74b1ff',
  '--accent-ink': '#0b1a2b',
  '--accent-soft': '#26364a',
  '--accent-pale': '#1c2a3a',
  '--accent-tint': 'rgba(92, 163, 255, 0.16)',
  '--accent-tint-strong': '#26364a',
  '--window': '#111213',
  '--sidebar': '#161718',
  '--view': '#18191a',
  '--surface-raised': '#1d1e1f',
  '--popover': '#202122',
  '--pill': '#232425',
  '--pill-hover': '#242526',
  '--hairline': '#232425',
  '--border': '#292a2b',
  '--ink': '#f3f3f2',
  '--ink-dim': '#a0a19e',
  '--ink-faint': '#737471',
  '--title': '#f3f3f2',
  '--heading': '#e4e4e2',
  '--body-text': '#c5c6c3',
  '--secondary': '#a0a19e',
  '--muted': '#80817e',
  '--faint': '#737471',
  '--selected-row': '#252627',
  '--avatar-bg': '#303132',
  '--focus-ring': '0 0 0 3px rgba(92, 163, 255, 0.3)',
}

/* ---------------- 归一化（localStorage / 后端回读的形状兜底） ---------------- */

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/

function normalizeColor(value: unknown, fallback: string): string {
  return typeof value === 'string' && HEX_COLOR.test(value) ? value.toLowerCase() : fallback
}

function normalizeSchemeColors(value: unknown, fallback: CustomThemeColors): CustomThemeColors {
  if (!value || typeof value !== 'object') return fallback
  const source = value as Record<string, unknown>
  return {
    primary: normalizeColor(source.primary, fallback.primary),
    pageBackground: normalizeColor(source.pageBackground, fallback.pageBackground),
    surface: normalizeColor(source.surface, fallback.surface),
    text: normalizeColor(source.text, fallback.text),
    border: normalizeColor(source.border, fallback.border),
  }
}

export function normalizeAccentPreset(value: unknown): ThemePreset {
  return ACCENT_PRESETS.includes(value as ThemePreset) ? (value as ThemePreset) : 'default'
}

export function normalizeCustomTheme(value: unknown): CustomThemeSetting {
  if (!value || typeof value !== 'object') return DEFAULT_CUSTOM_THEME
  const source = value as Partial<CustomThemeSetting>
  return {
    light: normalizeSchemeColors(source.light, DEFAULT_CUSTOM_THEME.light),
    dark: normalizeSchemeColors(source.dark, DEFAULT_CUSTOM_THEME.dark),
  }
}

export function normalizeTextSize(value: unknown): InterfaceTextSize {
  return INTERFACE_TEXT_SIZES.includes(value as InterfaceTextSize) ? (value as InterfaceTextSize) : 'medium'
}

/** 圆角档位校验：旧持久化数据没有该字段时回落到 default */
export function normalizeCorners(value: unknown): Corners {
  return CORNERS.includes(value as Corners) ? (value as Corners) : 'default'
}

/* ---------------- W7：default 预设主色跟随宿主令牌 ---------------- */

/**
 * 宿主主题令牌里的强调色（--color-primary / --color-accent 族）。
 * 只接受十六进制色值——下面 hover/pressed/ink 的派生需要做颜色数学，
 * rgb()/oklch()/var() 一律不采纳（保守降级为内置色板，零回归）。
 */
let hostAccentPrimary: string | null = null

const HOST_ACCENT_HEX = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/

/** 从宿主 theme.tokens 里挑出可用的强调色令牌；缺失/不像颜色返回 null */
export function pickHostAccentToken(tokens: Record<string, string> | undefined | null): string | null {
  if (!tokens || typeof tokens !== 'object') return null
  const entries = Object.entries(tokens)
  const matches = (name: string) => {
    const key = name.toLowerCase()
    return key.includes('primary') || key.includes('accent')
  }
  // 精确名优先，其余含 primary/accent 的键兜底
  const ordered = [
    ...entries.filter(([name]) => name.toLowerCase() === '--color-primary'),
    ...entries.filter(([name]) => matches(name) && name.toLowerCase() !== '--color-primary'),
  ]
  for (const [, value] of ordered) {
    if (typeof value === 'string' && HOST_ACCENT_HEX.test(value.trim())) return value.trim()
  }
  return null
}

/** 设置宿主强调色（null = 无令牌/老宿主，回到内置 default 色板） */
export function setHostAccentToken(token: string | null): void {
  hostAccentPrimary = token && HOST_ACCENT_HEX.test(token) ? token : null
}

/** default 基线 + 宿主强调色 → 主色族覆盖（与 deriveVars 同一套派生公式） */
function withHostPrimary(base: Record<string, string>, scheme: 'light' | 'dark'): Record<string, string> {
  const accent = hostAccentPrimary
  if (!accent) return base
  const dark = scheme === 'dark'
  const ink =
    luminance(accent) > (dark ? 0.3 : 0.55)
      ? mix(accent, BLACK, dark ? 0.85 : 0.8)
      : WHITE
  return {
    ...base,
    '--primary': accent,
    '--primary-hover': mix(accent, WHITE, 0.12),
    '--primary-pressed': mix(accent, BLACK, dark ? 0.15 : 0.12),
    '--primary-ink': ink,
  }
}

/* ---------------- CSS 生成与应用 ---------------- */

function varsToCss(selector: string, vars: Record<string, string>): string {
  const lines = Object.entries(vars).map(([key, value]) => `  ${key}: ${value};`)
  return `${selector} {\n${lines.join('\n')}\n}`
}

/** 预设/自定义色板 → 浅深两组 CSS 变量 */
function paletteVars(preset: ThemePreset, customTheme: CustomThemeSetting): [Record<string, string>, Record<string, string>] {
  if (preset === 'custom') {
    return [deriveVars(customTheme.light, 'light'), deriveVars(customTheme.dark, 'dark')]
  }
  if (preset === 'default') {
    // W7：宿主令牌提供强调色时 default 预设的主色族跟随宿主；其余键保持 base.css 基线
    return [withHostPrimary(DEFAULT_LIGHT_VARS, 'light'), withHostPrimary(DEFAULT_DARK_VARS, 'dark')]
  }
  const colors = PRESET_COLORS[preset]
  return [deriveVars(colors.light, 'light'), deriveVars(colors.dark, 'dark')]
}

/** 生成外观覆盖样式（root 变量 + 根字号缩放 + 全局圆角变量） */
export function buildAppearanceCss(
  preset: ThemePreset,
  customTheme: CustomThemeSetting,
  size: InterfaceTextSize,
  corners: Corners = 'default',
): string {
  const [baseLight, dark] = paletteVars(preset, customTheme)
  // 圆角是全局设计令牌，浅深两套主题共用，直接进 :root 块（复制一份，避免改到共享基线）
  const light = { ...baseLight, '--corner-radius': CORNER_RADIUS[corners] ?? CORNER_RADIUS.default }
  const blocks = [varsToCss(':root', light), varsToCss('html[data-theme="dark"]', dark)]
  const factor = TEXT_SIZE_FACTOR[size] ?? 1
  if (factor !== 1) {
    blocks.push(`html, body {\n  font-size: calc(${BASE_FONT_SIZE}px * ${factor});\n}`)
  }
  return blocks.join('\n\n')
}

const STYLE_ID = 'dbx-mail-appearance'
let lastCss = ''

/**
 * 把外观样式注入/更新到 document root（幂等：内容不变则跳过）。
 * 圆角另写 documentElement 的 data-corners 与 --corner-radius，
 * 供 styles/appearance.css 以低优先级选择器覆盖常见表面。
 */
export function applyAppearanceCss(
  preset: ThemePreset,
  customTheme: CustomThemeSetting,
  size: InterfaceTextSize,
  corners: Corners = 'default',
): void {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  const safeCorners = normalizeCorners(corners)
  if (root.dataset.corners !== safeCorners) root.dataset.corners = safeCorners
  root.style.setProperty('--corner-radius', CORNER_RADIUS[safeCorners])
  const css = buildAppearanceCss(preset, customTheme, size, safeCorners)
  if (css === lastCss) return
  lastCss = css
  let style = document.getElementById(STYLE_ID) as HTMLStyleElement | null
  if (!style) {
    style = document.createElement('style')
    style.id = STYLE_ID
    document.head.appendChild(style)
  }
  style.textContent = css
}

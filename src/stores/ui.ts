/**
 * 界面外壳状态：语言、外观、工作区模式、Profile、当前弹层、目录选择请求
 *
 * 业务数据放在 useMail 里；这里只放「窗口级」的东西，避免两个 store 互相引用。
 * 工作区模式与 Profile 只影响界面，持久化到 localStorage，不写后端 settings。
 */
import { create } from 'zustand'
import { hostAppearance, hostLocale, normalizeHostLocale, bridge } from '../lib/bridge'
import {
  applyAppearanceCss,
  DEFAULT_CUSTOM_THEME,
  normalizeAccentPreset,
  normalizeCorners,
  normalizeCustomTheme,
  normalizeTextSize,
  pickHostAccentToken,
  setHostAccentToken,
} from '../lib/appearance'
import type { Corners, CustomThemeSetting, InterfaceTextSize, ThemePreset } from '../lib/rpc'
import { createPluginKvStore } from '../../shared/frontend/pluginStorage'

export type DialogName = 'settings' | 'wizard' | 'shortcuts' | null
export type SettingsTab = 'general' | 'appearance' | 'accounts' | 'rules' | 'sync' | 'calendar' | 'ai' | 'agent' | 'about'
export type WorkspaceMode = 'full' | 'minimal'
/**
 * 顶层视图类型（B0 并发脚手架）：mail 之外的域由 views/registry 接管。
 * 只在内存里，不持久化——避免存储迁移，刷新后总是回到邮件视图。
 */
export type ViewKind = 'mail' | 'calendar' | 'contacts' | 'files'

/** 多个邮箱账户的界面分组；accountIds 为空表示「全部账户」 */
export interface Profile {
  id: string
  name: string
  color: string
  accountIds: number[]
}

export interface DirPickerRequest {
  mode: 'dir' | 'file'
  start: string
  title: string
  resolve: (value: string | null) => void
}

const STORAGE_KEY = 'dbx-mail:ui'
// 宿主工作台是 opaque origin，直接 localStorage 在真实宿主里会抛 SecurityError；
// 走公共适配层：host.storage → localStorage → 内存。
const uiStorage = createPluginKvStore([STORAGE_KEY])
const PROFILE_COLORS = ['#3584e4', '#2ec27e', '#9141ac', '#e01b24', '#e5a50a', '#2190a4', '#c061cb', '#e8660c']

export const DEFAULT_PROFILE_ID = 'default'

const DEFAULT_PROFILE: Profile = {
  id: DEFAULT_PROFILE_ID,
  name: '',
  color: PROFILE_COLORS[0],
  accountIds: [],
}

interface PersistedUI {
  workspaceMode: WorkspaceMode
  profiles: Profile[]
  activeProfileId: string
  /** W4-C 外观偏好（后端有等价键时以后端为准，这里兜底 demo/legacy） */
  accentPreset: ThemePreset
  customTheme: CustomThemeSetting
  interfaceTextSize: InterfaceTextSize
  corners: Corners
  showAvatars: boolean
  messageColors: Record<string, string>
  spellcheck: boolean
}

function loadPersisted(): Partial<PersistedUI> {
  if (typeof window === 'undefined') return {}
  try {
    const raw = uiStorage.getItem(STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as Partial<PersistedUI>
    const profiles = Array.isArray(parsed.profiles)
      ? parsed.profiles
          .filter((item): item is Profile => Boolean(item) && typeof item.id === 'string')
          .map((item) => ({
            id: item.id,
            name: typeof item.name === 'string' ? item.name : '',
            color: typeof item.color === 'string' ? item.color : PROFILE_COLORS[0],
            accountIds: Array.isArray(item.accountIds)
              ? item.accountIds.filter((id) => typeof id === 'number')
              : [],
          }))
      : []
    if (!profiles.some((item) => item.id === DEFAULT_PROFILE_ID)) profiles.unshift(DEFAULT_PROFILE)
    // 外观偏好：逐字段形状校验，非法值回默认。
    const messageColors: Record<string, string> = {}
    if (parsed.messageColors && typeof parsed.messageColors === 'object') {
      for (const [email, color] of Object.entries(parsed.messageColors as Record<string, unknown>)) {
        if (email && typeof color === 'string') messageColors[email] = color
      }
    }
    return {
      workspaceMode: parsed.workspaceMode === 'minimal' ? 'minimal' : 'full',
      profiles,
      activeProfileId:
        typeof parsed.activeProfileId === 'string' &&
        profiles.some((item) => item.id === parsed.activeProfileId)
          ? parsed.activeProfileId
          : DEFAULT_PROFILE_ID,
      accentPreset: normalizeAccentPreset(parsed.accentPreset),
      customTheme: normalizeCustomTheme(parsed.customTheme),
      interfaceTextSize: normalizeTextSize(parsed.interfaceTextSize),
      corners: normalizeCorners(parsed.corners),
      showAvatars: parsed.showAvatars !== false,
      messageColors,
      spellcheck: parsed.spellcheck !== false,
    }
  } catch {
    return {}
  }
}

function persist(state: PersistedUI): void {
  if (typeof window === 'undefined') return
  try {
    uiStorage.setItem(STORAGE_KEY, JSON.stringify(state))
  } catch {
    /* 隐私模式或配额不足：持久化失败不影响使用 */
  }
}

const persisted = loadPersisted()

interface UIState {
  /** 解析后的界面 locale（语言选择器写 'host' 哨兵时由这里落地为宿主语言） */
  locale: string
  /** W7 语言来源：'host' = 跟随宿主（默认）；否则为显式选择的语言 */
  localePref: string
  appearance: 'light' | 'dark'
  workspaceMode: WorkspaceMode
  profiles: Profile[]
  activeProfileId: string
  dialog: DialogName
  settingsTab: SettingsTab
  sidebarHidden: boolean
  dirPicker: DirPickerRequest | null
  /** 当前顶层视图；默认 'mail'，不持久化 */
  view: ViewKind
  /** W4-C 外观：命名主题预设（custom 时用 customTheme 色板） */
  accentPreset: ThemePreset
  /** 自定义色板（浅深各 5 色） */
  customTheme: CustomThemeSetting
  /** 界面字号：小/中/大（根字号缩放） */
  interfaceTextSize: InterfaceTextSize
  /** 界面圆角：直角/小/默认/大/更大（上游 #570） */
  corners: Corners
  /** 列表/阅读器显示发件人头像（后端 settings 的镜像） */
  showAvatars: boolean
  /** 消息颜色：发件人邮箱 → 颜色（纯界面偏好，无后端等价键） */
  messageColors: Record<string, string>
  /** 撰写器拼写检查（浏览器/系统词典） */
  spellcheck: boolean
  setLocale: (locale: string) => void
  /** 宿主 locale/env 推送：仅跟随模式生效；raw 缺省时重读桥上当前值 */
  applyHostLocale: (raw?: string) => void
  /** W7：读宿主 theme.tokens 的强调色 → default 预设主色跟随（幂等，缺失时回内置色板） */
  applyHostAccentTokens: () => void
  setAppearance: (appearance: 'light' | 'dark') => void
  setWorkspaceMode: (mode: WorkspaceMode) => void
  toggleWorkspaceMode: () => void
  setActiveProfile: (id: string) => void
  addProfile: (accountIds: number[]) => Profile
  updateProfile: (id: string, patch: Partial<Omit<Profile, 'id'>>) => void
  removeProfile: (id: string) => void
  openDialog: (dialog: DialogName, tab?: SettingsTab) => void
  closeDialog: () => void
  toggleSidebar: () => void
  closeDirPicker: (value: string | null) => void
  setView: (view: ViewKind) => void
  setAccentPreset: (preset: ThemePreset) => void
  setCustomTheme: (theme: CustomThemeSetting) => void
  setInterfaceTextSize: (size: InterfaceTextSize) => void
  setCorners: (corners: Corners) => void
  setShowAvatars: (value: boolean) => void
  setMessageColors: (colors: Record<string, string>) => void
  setSpellcheck: (value: boolean) => void
}

function snapshot(state: UIState): PersistedUI {
  return {
    workspaceMode: state.workspaceMode,
    profiles: state.profiles,
    activeProfileId: state.activeProfileId,
    accentPreset: state.accentPreset,
    customTheme: state.customTheme,
    interfaceTextSize: state.interfaceTextSize,
    corners: state.corners,
    showAvatars: state.showAvatars,
    messageColors: state.messageColors,
    spellcheck: state.spellcheck,
  }
}

export const useUI = create<UIState>((set, get) => ({
  locale: hostLocale(),
  localePref: 'host',
  appearance: hostAppearance(),
  workspaceMode: persisted.workspaceMode ?? 'full',
  profiles: persisted.profiles ?? [DEFAULT_PROFILE],
  activeProfileId: persisted.activeProfileId ?? DEFAULT_PROFILE_ID,
  accentPreset: persisted.accentPreset ?? 'default',
  customTheme: persisted.customTheme ?? DEFAULT_CUSTOM_THEME,
  interfaceTextSize: persisted.interfaceTextSize ?? 'medium',
  corners: persisted.corners ?? 'default',
  showAvatars: persisted.showAvatars ?? true,
  messageColors: persisted.messageColors ?? {},
  spellcheck: persisted.spellcheck ?? true,
  dialog: null,
  settingsTab: 'general',
  sidebarHidden: false,
  dirPicker: null,
  view: 'mail',
  setLocale: (locale) => {
    if (locale === 'host' || locale === '') {
      // 「跟随 DBX」哨兵：落地为当前宿主语言，env 推送继续跟随
      set({ localePref: 'host', locale: hostLocale() })
      return
    }
    set({ localePref: locale, locale })
  },
  applyHostLocale: (raw) => {
    if (get().localePref !== 'host') return
    const locale = typeof raw === 'string' && raw ? normalizeHostLocale(raw) : hostLocale()
    if (locale !== get().locale) set({ locale })
  },
  applyHostAccentTokens: () => {
    setHostAccentToken(pickHostAccentToken(bridge()?.theme?.tokens))
    applyAppearanceState(get())
  },
  setView: (view) => set({ view }),
  setAppearance: (appearance) => set({ appearance }),
  setWorkspaceMode: (workspaceMode) => {
    set({ workspaceMode })
    persist(snapshot(get()))
  },
  toggleWorkspaceMode: () => {
    const workspaceMode = get().workspaceMode === 'full' ? 'minimal' : 'full'
    set({ workspaceMode })
    persist({ ...snapshot(get()), workspaceMode })
  },
  setActiveProfile: (activeProfileId) => {
    if (!get().profiles.some((item) => item.id === activeProfileId)) return
    set({ activeProfileId })
    persist({ ...snapshot(get()), activeProfileId })
  },
  addProfile: (accountIds) => {
    const profiles = get().profiles
    const id = `profile-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
    const profile: Profile = {
      id,
      name: '',
      color: PROFILE_COLORS[profiles.length % PROFILE_COLORS.length],
      accountIds: [...accountIds],
    }
    const next = [...profiles, profile]
    set({ profiles: next, activeProfileId: id })
    persist({ ...snapshot(get()), profiles: next, activeProfileId: id })
    return profile
  },
  updateProfile: (id, patch) => {
    const profiles = get().profiles.map((item) => (item.id === id ? { ...item, ...patch } : item))
    set({ profiles })
    persist({ ...snapshot(get()), profiles })
  },
  removeProfile: (id) => {
    if (id === DEFAULT_PROFILE_ID) return
    const profiles = get().profiles.filter((item) => item.id !== id)
    const activeProfileId = get().activeProfileId === id ? DEFAULT_PROFILE_ID : get().activeProfileId
    set({ profiles, activeProfileId })
    persist({ ...snapshot(get()), profiles, activeProfileId })
  },
  openDialog: (dialog, tab) =>
    set((state) => ({ dialog, settingsTab: tab ?? (dialog === 'settings' ? state.settingsTab : 'general') })),
  closeDialog: () => set({ dialog: null }),
  toggleSidebar: () => set((state) => ({ sidebarHidden: !state.sidebarHidden })),
  closeDirPicker: (value) => {
    const request = get().dirPicker
    set({ dirPicker: null })
    request?.resolve(value)
  },
  setAccentPreset: (accentPreset) => {
    set({ accentPreset })
    persist(snapshot(get()))
  },
  setCustomTheme: (customTheme) => {
    set({ customTheme })
    persist(snapshot(get()))
  },
  setInterfaceTextSize: (interfaceTextSize) => {
    set({ interfaceTextSize })
    persist(snapshot(get()))
  },
  setCorners: (corners) => {
    set({ corners })
    persist(snapshot(get()))
  },
  setShowAvatars: (showAvatars) => {
    set({ showAvatars })
    persist(snapshot(get()))
  },
  setMessageColors: (messageColors) => {
    set({ messageColors })
    persist(snapshot(get()))
  },
  setSpellcheck: (spellcheck) => {
    set({ spellcheck })
    persist(snapshot(get()))
  },
}))

/* ---------------- W4-C 外观应用（全局，与设置页是否打开无关） ---------------- */

/**
 * 外观状态 → document root：CSS 变量（浅深两组）+ 根字号缩放。
 * 模块加载即应用一次（首帧前生效），之后订阅 store 变化跟随；
 * applyAppearanceCss 内部对相同内容幂等跳过。
 */
function applyAppearanceState(
  state: Pick<UIState, 'accentPreset' | 'customTheme' | 'interfaceTextSize' | 'corners'>,
): void {
  applyAppearanceCss(state.accentPreset, state.customTheme, state.interfaceTextSize, state.corners)
}
applyAppearanceState(useUI.getState())
useUI.subscribe((state) => applyAppearanceState(state))
// W7：宿主主题令牌里的强调色（default 预设主色跟随）；theme env 推送会再次刷新
useUI.getState().applyHostAccentTokens()

/**
 * 后端 settings → ui store 外观镜像（ThreadList/Reader 等消费端读 ui store）。
 * 只同步「有后端等价键且本次返回了值」的字段；legacy 引擎不认识外观扩容键
 * （返回里没有），本地 ui 值原样保留——这正是 demo/legacy 的兜底路径。
 */
export function syncAppearanceFromSettings(settings: Partial<SettingsShape> | undefined): void {
  if (!settings) return
  const state = useUI.getState()
  const patch: Partial<UIState> = {}
  if (typeof settings.showAvatars === 'boolean' && settings.showAvatars !== state.showAvatars)
    patch.showAvatars = settings.showAvatars
  if (settings.themePreset !== undefined) {
    const preset = normalizeAccentPreset(settings.themePreset)
    if (preset !== state.accentPreset) patch.accentPreset = preset
  }
  if (settings.interfaceTextSize !== undefined) {
    const size = normalizeTextSize(settings.interfaceTextSize)
    if (size !== state.interfaceTextSize) patch.interfaceTextSize = size
  }
  if (settings.corners !== undefined) {
    const corners = normalizeCorners(settings.corners)
    if (corners !== state.corners) patch.corners = corners
  }
  if (settings.customTheme !== undefined) {
    const theme = normalizeCustomTheme(settings.customTheme)
    if (JSON.stringify(theme) !== JSON.stringify(state.customTheme)) patch.customTheme = theme
  }
  if (Object.keys(patch).length) {
    useUI.setState(patch)
    persist(snapshot(useUI.getState()))
  }
}

/** 后端 Settings 的外观相关形状（避免与 stores/mail 循环引用，这里只声明所需字段） */
type SettingsShape = {
  showAvatars: boolean
  themePreset: ThemePreset
  customTheme: CustomThemeSetting
  interfaceTextSize: InterfaceTextSize
  corners?: Corners
}

/** 当前 Profile 允许的账户；空 accountIds 表示全部 */
export function profileAccountIds(profile: Profile | undefined): number[] | null {
  if (!profile || profile.accountIds.length === 0) return null
  return profile.accountIds
}

export function activeProfile(state: Pick<UIState, 'profiles' | 'activeProfileId'>): Profile | undefined {
  return state.profiles.find((item) => item.id === state.activeProfileId)
}

/** 弹出目录选择器；用户取消返回 null */
export function pickDirectory(start = '', title = ''): Promise<string | null> {
  return new Promise((resolve) => {
    useUI.setState({ dirPicker: { mode: 'dir', start, title, resolve } })
  })
}

/** 弹出文件选择器；用户取消返回 null */
export function pickFile(start = '', title = ''): Promise<string | null> {
  return new Promise((resolve) => {
    useUI.setState({ dirPicker: { mode: 'file', start, title, resolve } })
  })
}

/**
 * 宿主 host.storage 水合完成后把持久化的界面状态灌回 store。
 * 首帧仍用默认值/旧 localStorage 值，水合到达后触发一次重渲染。
 */
export const uiStorageReady: Promise<void> = uiStorage.ready.then(() => {
  const stored = loadPersisted()
  if (!Object.keys(stored).length) return
  useUI.setState((state) => ({
    workspaceMode: stored.workspaceMode ?? state.workspaceMode,
    profiles: stored.profiles ?? state.profiles,
    activeProfileId: stored.activeProfileId ?? state.activeProfileId,
    accentPreset: stored.accentPreset ?? state.accentPreset,
    customTheme: stored.customTheme ?? state.customTheme,
    interfaceTextSize: stored.interfaceTextSize ?? state.interfaceTextSize,
    corners: stored.corners ?? state.corners,
    showAvatars: stored.showAvatars ?? state.showAvatars,
    messageColors: stored.messageColors ?? state.messageColors,
    spellcheck: stored.spellcheck ?? state.spellcheck,
  }))
})

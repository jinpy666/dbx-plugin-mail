/**
 * 阅读器偏好（B7/W4）：缩放、默认展开、渲染器显示选项等纯 UI 状态，持久化到插件 KV
 * （宿主 host.storage → localStorage → 内存，与 ui store 同一降级链）。
 *
 * 不走后端 settings：这是设备级显示偏好，换设备不必同步。
 */
import { create } from 'zustand'
import { createPluginKvStore } from '../../shared/frontend/pluginStorage'

const STORAGE_KEY = 'dbx-mail:reader'

/** Web Storage 子集（host.storage / localStorage / 内存，同 pluginStorage 语义） */
const readerStorage = createPluginKvStore([STORAGE_KEY])

/** 缩放范围与步进（%） */
export const ZOOM_MIN = 50
export const ZOOM_MAX = 200
export const ZOOM_STEP = 10
export const ZOOM_DEFAULT = 100

/** 默认展开（W4 M02）：仅最新一封 / 会话内全部展开 */
export type ReaderDefaultExpand = 'latest' | 'all'
/** 远程图片（W4 V05）：阻止 / 允许 */
export type ReaderRemoteImages = 'block' | 'allow'
/** 深色 HTML 适配（W4 V03）：自动检测浅背景 / 强制反色 / 关闭 */
export type ReaderDarkHtml = 'auto' | 'force' | 'off'
/** 阅读字号（W4 V05） */
export type ReaderFontSize = 'small' | 'medium' | 'large'
/** 消息显示方式（上游 #544）：auto 跟随全局设置，其余为按设备覆盖 */
export type ReaderMessageView = 'auto' | 'original' | 'reader' | 'plainText'

export const READER_DEFAULT_EXPAND: ReaderDefaultExpand = 'latest'
export const READER_REMOTE_IMAGES: ReaderRemoteImages = 'block'
export const READER_DARK_HTML: ReaderDarkHtml = 'auto'
export const READER_FONT_SIZE: ReaderFontSize = 'medium'
export const READER_MESSAGE_VIEW: ReaderMessageView = 'auto'

const DEFAULT_EXPAND_VALUES: readonly ReaderDefaultExpand[] = ['latest', 'all']
const REMOTE_IMAGES_VALUES: readonly ReaderRemoteImages[] = ['block', 'allow']
const DARK_HTML_VALUES: readonly ReaderDarkHtml[] = ['auto', 'force', 'off']
const FONT_SIZE_VALUES: readonly ReaderFontSize[] = ['small', 'medium', 'large']
const MESSAGE_VIEW_VALUES: readonly ReaderMessageView[] = ['auto', 'original', 'reader', 'plainText']

/** 枚举值白名单校验：旧版本/损坏数据回默认值 */
function pick<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return allowed.includes(value as T) ? (value as T) : fallback
}

interface PersistedPrefs {
  zoom: number
  defaultExpand: ReaderDefaultExpand
  remoteImages: ReaderRemoteImages
  darkHtml: ReaderDarkHtml
  fontSize: ReaderFontSize
  plainText: boolean
  messageView: ReaderMessageView
}

function clampZoom(value: number): number {
  if (!Number.isFinite(value)) return ZOOM_DEFAULT
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round(value / ZOOM_STEP) * ZOOM_STEP))
}

function loadPersisted(): Partial<PersistedPrefs> {
  if (typeof window === 'undefined') return {}
  try {
    const raw = readerStorage.getItem(STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as Record<string, unknown>
    return {
      zoom: clampZoom(Number(parsed.zoom)),
      defaultExpand: pick(parsed.defaultExpand, DEFAULT_EXPAND_VALUES, READER_DEFAULT_EXPAND),
      remoteImages: pick(parsed.remoteImages, REMOTE_IMAGES_VALUES, READER_REMOTE_IMAGES),
      darkHtml: pick(parsed.darkHtml, DARK_HTML_VALUES, READER_DARK_HTML),
      fontSize: pick(parsed.fontSize, FONT_SIZE_VALUES, READER_FONT_SIZE),
      plainText: parsed.plainText === true,
      // 旧数据兼容：此前只有 plainText 布尔开关，开启即迁移为「纯文本」显示方式
      messageView: pick(
        parsed.messageView,
        MESSAGE_VIEW_VALUES,
        parsed.plainText === true ? 'plainText' : READER_MESSAGE_VIEW,
      ),
    }
  } catch {
    return {}
  }
}

function persist(prefs: PersistedPrefs) {
  try {
    readerStorage.setItem(STORAGE_KEY, JSON.stringify(prefs))
  } catch {
    // 存储不可用时保持内存态即可
  }
}

interface ReaderPrefsState {
  /** 阅读器正文缩放（50–200，步进 10） */
  zoom: number
  setZoom: (value: number) => void
  zoomBy: (delta: number) => void
  zoomReset: () => void
  /** 会话默认展开（M02）：'latest' 仅最新 / 'all' 全部展开 */
  defaultExpand: ReaderDefaultExpand
  setDefaultExpand: (value: ReaderDefaultExpand) => void
  /** 远程图片（V05）：'block' 阻止 / 'allow' 允许 */
  remoteImages: ReaderRemoteImages
  setRemoteImages: (value: ReaderRemoteImages) => void
  /** 深色 HTML 适配（V03）：'auto' 自动 / 'force' 强制反色 / 'off' 关闭 */
  darkHtml: ReaderDarkHtml
  setDarkHtml: (value: ReaderDarkHtml) => void
  /** 阅读字号（V05） */
  fontSize: ReaderFontSize
  setFontSize: (value: ReaderFontSize) => void
  /** 纯文本优先（V05）：有文本正文时跳过 HTML 渲染（保留以兼容旧持久化数据） */
  plainText: boolean
  setPlainText: (value: boolean) => void
  /** 消息显示方式（#544）：auto 跟随全局设置 */
  messageView: ReaderMessageView
  setMessageView: (value: ReaderMessageView) => void
}

function snapshot(state: ReaderPrefsState): PersistedPrefs {
  return {
    zoom: state.zoom,
    defaultExpand: state.defaultExpand,
    remoteImages: state.remoteImages,
    darkHtml: state.darkHtml,
    fontSize: state.fontSize,
    plainText: state.plainText,
    messageView: state.messageView,
  }
}

const persisted = loadPersisted()

export const useReaderPrefs = create<ReaderPrefsState>((set, get) => ({
  zoom: persisted.zoom ?? ZOOM_DEFAULT,
  setZoom: (value) => {
    const zoom = clampZoom(value)
    set((state) => {
      persist({ ...snapshot(state), zoom })
      return { zoom }
    })
  },
  zoomBy: (delta) => get().setZoom(get().zoom + delta),
  zoomReset: () => get().setZoom(ZOOM_DEFAULT),
  defaultExpand: persisted.defaultExpand ?? READER_DEFAULT_EXPAND,
  setDefaultExpand: (value) => {
    set((state) => {
      persist({ ...snapshot(state), defaultExpand: value })
      return { defaultExpand: value }
    })
  },
  remoteImages: persisted.remoteImages ?? READER_REMOTE_IMAGES,
  setRemoteImages: (value) => {
    set((state) => {
      persist({ ...snapshot(state), remoteImages: value })
      return { remoteImages: value }
    })
  },
  darkHtml: persisted.darkHtml ?? READER_DARK_HTML,
  setDarkHtml: (value) => {
    set((state) => {
      persist({ ...snapshot(state), darkHtml: value })
      return { darkHtml: value }
    })
  },
  fontSize: persisted.fontSize ?? READER_FONT_SIZE,
  setFontSize: (value) => {
    set((state) => {
      persist({ ...snapshot(state), fontSize: value })
      return { fontSize: value }
    })
  },
  plainText: persisted.plainText ?? false,
  setPlainText: (value) => {
    set((state) => {
      persist({ ...snapshot(state), plainText: value })
      return { plainText: value }
    })
  },
  messageView: persisted.messageView ?? READER_MESSAGE_VIEW,
  setMessageView: (value) => {
    set((state) => {
      // 同时镜像旧 plainText 布尔，降级到老版本时仍保持「纯文本优先」语义
      const plainText = value === 'plainText'
      persist({ ...snapshot(state), messageView: value, plainText })
      return { messageView: value, plainText }
    })
  },
}))

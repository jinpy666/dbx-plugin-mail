/**
 * 会话标签（仅前端）
 *
 * 打开会话时由 App 同步一个标签；标签存 sessionStorage，刷新页面不丢。
 * 不改变后端数据流：点击标签仍调用 `useMail.openThread(thread)`。
 *
 * W7 注：sessionStorage 在工作台沙箱（opaque origin）里同样不可用，降级为
 * 纯内存——但标签本就是会话级临时状态（设计如此），不迁插件 KV。
 */
import { create } from 'zustand'
import type { ThreadItem } from '../lib/rpc'

export const MAX_TABS = 12
const STORAGE_KEY = 'dbx-mail:tabs'

export interface TabItem {
  key: string
  thread: ThreadItem
}

export function tabKey(thread: Pick<ThreadItem, 'accountId' | 'threadId'>): string {
  return `${thread.accountId}:${thread.threadId}`
}

interface PersistedTabs {
  tabs: TabItem[]
  activeKey: string
}

function isThread(value: unknown): value is ThreadItem {
  if (!value || typeof value !== 'object') return false
  const item = value as Partial<ThreadItem>
  return (
    typeof item.threadId === 'string' &&
    typeof item.accountId === 'number' &&
    typeof item.latestId === 'number'
  )
}

function load(): PersistedTabs {
  if (typeof window === 'undefined') return { tabs: [], activeKey: '' }
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY)
    if (!raw) return { tabs: [], activeKey: '' }
    const parsed = JSON.parse(raw) as Partial<PersistedTabs>
    const tabs = Array.isArray(parsed.tabs)
      ? parsed.tabs
          .filter((tab): tab is TabItem => Boolean(tab) && typeof tab.key === 'string' && isThread(tab.thread))
          .slice(0, MAX_TABS)
      : []
    const activeKey = tabs.some((tab) => tab.key === parsed.activeKey) ? (parsed.activeKey as string) : ''
    return { tabs, activeKey }
  } catch {
    return { tabs: [], activeKey: '' }
  }
}

function persist(tabs: TabItem[], activeKey: string): void {
  if (typeof window === 'undefined') return
  try {
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ tabs, activeKey }))
  } catch {
    /* 会话存储不可用时只保留内存状态 */
  }
}

const initial = load()

interface TabsState {
  tabs: TabItem[]
  activeKey: string
  /** 打开或激活一个会话标签；超过上限时丢弃最旧的未激活标签 */
  open: (thread: ThreadItem) => void
  /**
   * 在当前标签内导航（对齐 flectar：一个标签是一个“位置”）：
   * 已有同会话标签则激活；否则替换活动标签的内容；没有活动标签才新建。
   * 列表里 j/k 浏览走这条路径，避免每经过一个会话就多一个标签。
   */
  openInCurrent: (thread: ThreadItem) => void
  activate: (key: string) => void
  /** 关闭标签；返回应当接着打开的相邻标签（没有则为 null） */
  close: (key: string) => { next: ThreadItem | null; wasActive: boolean }
  /** 关闭除指定标签外的其他标签 */
  closeOthers: (key: string) => { next: ThreadItem | null }
  /** 关闭指定标签右侧的所有标签 */
  closeToRight: (key: string) => { next: ThreadItem | null; wasActiveClosed: boolean }
  clear: () => void
}

export const useTabs = create<TabsState>((set, get) => ({
  tabs: initial.tabs,
  activeKey: initial.activeKey,

  open: (thread) => {
    const key = tabKey(thread)
    const tabs = get().tabs
    const existing = tabs.findIndex((tab) => tab.key === key)
    let next: TabItem[]
    if (existing >= 0) {
      next = tabs.map((tab, index) => (index === existing ? { key, thread } : tab))
    } else {
      next = [...tabs]
      if (next.length >= MAX_TABS) {
        const activeKey = get().activeKey
        const drop = next.findIndex((tab) => tab.key !== activeKey)
        if (drop >= 0) next.splice(drop, 1)
        else next.shift()
      }
      next.push({ key, thread })
    }
    set({ tabs: next, activeKey: key })
    persist(next, key)
  },

  activate: (key) => {
    if (!get().tabs.some((tab) => tab.key === key)) return
    set({ activeKey: key })
    persist(get().tabs, key)
  },

  openInCurrent: (thread) => {
    const key = tabKey(thread)
    const { tabs, activeKey } = get()
    if (tabs.some((tab) => tab.key === key)) {
      set({ activeKey: key })
      persist(tabs, key)
      return
    }
    const activeIndex = tabs.findIndex((tab) => tab.key === activeKey)
    if (activeIndex < 0) {
      get().open(thread)
      return
    }
    const next = tabs.map((tab, index) => (index === activeIndex ? { key, thread } : tab))
    set({ tabs: next, activeKey: key })
    persist(next, key)
  },

  close: (key) => {
    const tabs = get().tabs
    const index = tabs.findIndex((tab) => tab.key === key)
    if (index < 0) return { next: null, wasActive: false }
    const wasActive = get().activeKey === key
    const remaining = tabs.filter((tab) => tab.key !== key)
    if (!wasActive) {
      set({ tabs: remaining })
      persist(remaining, get().activeKey)
      return { next: null, wasActive: false }
    }
    const neighbour = remaining[index] ?? remaining[index - 1] ?? null
    const activeKey = neighbour?.key ?? ''
    set({ tabs: remaining, activeKey })
    persist(remaining, activeKey)
    return { next: neighbour?.thread ?? null, wasActive: true }
  },

  closeOthers: (key) => {
    const target = get().tabs.find((tab) => tab.key === key)
    if (!target) return { next: null }
    const remaining = [target]
    set({ tabs: remaining, activeKey: target.key })
    persist(remaining, target.key)
    return { next: target.thread }
  },

  closeToRight: (key) => {
    const tabs = get().tabs
    const index = tabs.findIndex((tab) => tab.key === key)
    if (index < 0) return { next: null, wasActiveClosed: false }
    const remaining = tabs.slice(0, index + 1)
    const activeStillExists = remaining.some((tab) => tab.key === get().activeKey)
    if (activeStillExists) {
      set({ tabs: remaining })
      persist(remaining, get().activeKey)
      return { next: null, wasActiveClosed: false }
    }
    const fallback = remaining[remaining.length - 1] ?? null
    const nextKey = fallback?.key ?? ''
    set({ tabs: remaining, activeKey: nextKey })
    persist(remaining, nextKey)
    return { next: fallback?.thread ?? null, wasActiveClosed: true }
  },

  clear: () => {
    set({ tabs: [], activeKey: '' })
    persist([], '')
  },
}))

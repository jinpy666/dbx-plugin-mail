/**
 * 搜索/列表偏好（B3）：每个列表范围的「最新 / 最早」排序记忆。
 *
 * 持久化走 shared/frontend 公共适配层 createPluginKvStore
 * （host.storage → localStorage → 内存），与 stores/ui.ts 同款通道降级。
 * 只存 UI 状态，不进后端 settings。
 */
import { create } from 'zustand'
import { createPluginKvStore } from '../../../shared/frontend/pluginStorage'
import type { Scope } from './mail'

export type ListSortOrder = 'newest' | 'oldest'

const STORAGE_KEY = 'dbx-mail:searchPrefs'

interface PersistedPrefs {
  /** 范围键 → 排序 */
  orders: Record<string, ListSortOrder>
}

const prefsStorage = createPluginKvStore([STORAGE_KEY])

function loadPersisted(): PersistedPrefs {
  if (typeof window === 'undefined') return { orders: {} }
  try {
    const raw = prefsStorage.getItem(STORAGE_KEY)
    if (!raw) return { orders: {} }
    const parsed = JSON.parse(raw) as Partial<PersistedPrefs>
    const orders: Record<string, ListSortOrder> = {}
    if (parsed.orders && typeof parsed.orders === 'object') {
      for (const [key, value] of Object.entries(parsed.orders)) {
        if (value === 'newest' || value === 'oldest') orders[key] = value
      }
    }
    return { orders }
  } catch {
    return { orders: {} }
  }
}

/** 列表范围的稳定键：scope.kind + 具体对象 id */
export function scopeKey(scope: Scope): string {
  switch (scope.kind) {
    case 'mailbox':
      return `mailbox:${scope.mailboxId ?? 0}`
    case 'label':
      return `label:${scope.labelId ?? 0}`
    case 'account':
      return `account:${scope.accountId ?? 0}`
    default:
      return scope.kind
  }
}

interface SearchPrefsState {
  orders: Record<string, ListSortOrder>
  orderFor: (scope: Scope) => ListSortOrder
  setOrder: (scope: Scope, order: ListSortOrder) => void
}

/** 等持久化水合完成（宿主档首读命中）；应用启动时挂起即可 */
export const searchPrefsReady = prefsStorage.ready

export const useSearchPrefs = create<SearchPrefsState>((set, get) => ({
  ...loadPersisted(),
  orderFor: (scope) => get().orders[scopeKey(scope)] ?? 'newest',
  setOrder: (scope, order) => {
    const key = scopeKey(scope)
    const orders = { ...get().orders, [key]: order }
    set({ orders })
    try {
      prefsStorage.setItem(STORAGE_KEY, JSON.stringify({ orders } satisfies PersistedPrefs))
    } catch {
      // 存储满/不可写：内存里仍生效到本次会话结束
    }
  },
}))

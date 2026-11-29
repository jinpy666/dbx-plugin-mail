/**
 * 保存搜索未读计数（B3）：节流刷新的共享缓存。
 *
 * `search/savedCounts` 每次全量返回各保存搜索的未读会话数；多消费方
 * （侧栏计数徽标 / 列表头）共享一个 60 秒轮询 + 窗口聚焦即刷的实例，
 * 在途请求合并，避免各自开计时器。
 */
import { create } from 'zustand'
import { savedSearchCounts } from '../../lib/rpc/search'

const REFRESH_MS = 60_000

interface SavedCountsState {
  /** 保存搜索 id → 未读会话数 */
  counts: Record<string, number>
  loaded: boolean
  /** 手动触发（保存/删除/移动保存搜索后调用） */
  refresh: () => Promise<void>
}

let timer: number | null = null
let inFlight = false
let refCount = 0

async function fetchCounts(set: (partial: Partial<SavedCountsState>) => void): Promise<void> {
  if (inFlight) return
  inFlight = true
  try {
    const { counts } = await savedSearchCounts()
    set({ counts, loaded: true })
  } catch {
    // 计数是锦上添花：失败静默保留旧值（引擎未起/演示外环境等）
  } finally {
    inFlight = false
  }
}

export const useSavedCounts = create<SavedCountsState>((set) => ({
  counts: {},
  loaded: false,
  refresh: () => fetchCounts(set),
}))

function startPolling(): void {
  if (timer !== null) return
  timer = window.setInterval(() => void useSavedCounts.getState().refresh(), REFRESH_MS)
  const onFocus = () => void useSavedCounts.getState().refresh()
  window.addEventListener('focus', onFocus)
  ;(startPolling as unknown as { onFocus?: () => void }).onFocus = onFocus
}

function stopPolling(): void {
  if (timer !== null) {
    window.clearInterval(timer)
    timer = null
  }
  const onFocus = (startPolling as unknown as { onFocus?: () => void }).onFocus
  if (onFocus) window.removeEventListener('focus', onFocus)
}

/** 消费方挂载/卸载：第一个消费者启动节流，最后一个停止 */
export function retainSavedCounts(): () => void {
  refCount += 1
  if (refCount === 1) {
    void useSavedCounts.getState().refresh()
    startPolling()
  }
  return () => {
    refCount = Math.max(0, refCount - 1)
    if (refCount === 0) stopPolling()
  }
}

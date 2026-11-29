/**
 * 服务器续搜状态机（B3）：本地搜索结果之后「在服务器继续搜索」。
 *
 * 首次 `start()` 与后续 `continueSearch()` 都走 `mail/searchServer`
 * （每账户每页 ≤25 条，游标每账户透传）；结果行由调用方标记
 * （threadId 收集在 `itemIds`）。查询或范围变化时 `reset()`。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { searchServerMail } from '../../lib/rpc/search'
import type { ServerSearchCursor, SearchQueryInput } from '../../lib/rpc/search'
import type { ThreadItem } from '../../lib/rpc'

export interface ServerSearchState {
  /** 服务器找到的会话行（本地已有的由调用方去重） */
  items: ThreadItem[]
  /** 服务器结果行的 threadId 集合（行上显示「服务器」标识） */
  itemIds: Set<string>
  /** 每账户下一页游标（原样回传给下一页） */
  cursor: Record<string, ServerSearchCursor>
  /** 不可服务器搜索的账户（POP3 / 仅本地） */
  unsearchable: number[]
  /** 失败账户 → 错误消息 */
  failed: Array<{ accountId: number; error: string }>
  running: boolean
  /** 已经启动过至少一次 */
  started: boolean
  /** 全部账户翻完 */
  done: boolean
  error: string
}

const INITIAL: ServerSearchState = {
  items: [],
  itemIds: new Set(),
  cursor: {},
  unsearchable: [],
  failed: [],
  running: false,
  started: false,
  done: false,
  error: '',
}

export interface ServerSearchApi extends ServerSearchState {
  start: () => void
  continueSearch: () => void
  reset: () => void
}

export function useServerSearch(query: SearchQueryInput | null, accountIds: number[]): ServerSearchApi {
  const [state, setState] = useState<ServerSearchState>(INITIAL)
  // 每页之间的游标在 ref 里推进，避免闭包读到旧值
  const cursorRef = useRef<Record<string, ServerSearchCursor>>({})
  const runRef = useRef<((useCursor: boolean) => Promise<void>) | null>(null)
  const queryRef = useRef(query)
  queryRef.current = query

  const run = useCallback(async (useCursor: boolean) => {
    const currentQuery = queryRef.current
    if (!currentQuery) return
    setState((prev) => ({ ...prev, running: true, error: '' }))
    try {
      const page = await searchServerMail({
        query: currentQuery,
        accountIds,
        cursor: useCursor ? cursorRef.current : undefined,
      })
      cursorRef.current = page.cursor
      setState((prev) => {
        const seen = new Set(prev.itemIds)
        const fresh: ThreadItem[] = []
        for (const item of page.items) {
          if (!seen.has(item.threadId)) {
            seen.add(item.threadId)
            fresh.push(item)
          }
        }
        return {
          items: [...prev.items, ...fresh],
          itemIds: seen,
          cursor: page.cursor,
          unsearchable: page.unsearchable,
          failed: page.failed,
          running: false,
          started: true,
          done: page.done,
          error: '',
        }
      })
    } catch (error) {
      setState((prev) => ({
        ...prev,
        running: false,
        started: true,
        error: error instanceof Error ? error.message : String(error),
      }))
    }
  }, [accountIds])

  runRef.current = run

  const start = useCallback(() => {
    cursorRef.current = {}
    setState({ ...INITIAL })
    void runRef.current?.(false)
  }, [])

  const continueSearch = useCallback(() => {
    if (state.done || state.running) return
    void runRef.current?.(true)
  }, [state.done, state.running])

  const reset = useCallback(() => {
    cursorRef.current = {}
    setState({ ...INITIAL })
  }, [])

  useEffect(() => reset, [reset])

  return { ...state, start, continueSearch, reset }
}

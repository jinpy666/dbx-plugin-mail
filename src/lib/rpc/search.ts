/**
 * 搜索域 API（B3 搜索完整化）
 *
 * - `mail/search`：结构化 SearchQuery 本地全文搜索（offset 分页 + 最早/最新序）
 * - `mail/searchServer`：服务器续搜（每账户每页 25 条，游标透传）
 * - `search/savedCounts`：保存搜索未读计数
 * - `search/moveSaved`：保存搜索排序
 *
 * 类型与后端 `engine/search.rs` 的 Rust 镜像一一对应；解析在
 * `../searchQuery.ts`。
 */

import { call } from './common'
import type { ThreadItem } from './mail'
import type { SearchQuery } from '../searchQuery'

/** 查询条件：结构化对象或已解析好的 core 语法串 */
export type SearchQueryInput = SearchQuery | string

/** 本地搜索排序；缺省最新序 */
export type SearchOrder = 'newest' | 'oldest'

export interface SearchMailParams {
  query: SearchQueryInput
  /** 限定账户集合；缺省搜全部账户 */
  accountIds?: number[]
  limit?: number
  offset?: number
  order?: SearchOrder
}

export interface SearchMailPage {
  items: ThreadItem[]
  offset: number
  limit: number
  /** 还有下一页时的建议 offset；缺省表示到底了 */
  nextOffset?: number
  /** 'server'：core 原生全语法；'local'：legacy 引擎本地子集 */
  applied: 'server' | 'local'
}

export interface ServerSearchParams {
  query: SearchQueryInput
  accountIds: number[]
  /** 每账户游标（上一页响应原样回传） */
  cursor?: Record<string, ServerSearchCursor>
  limit?: number
}

/** core ServerSearchCursor（camelCase 透传，不要本地重组） */
export interface ServerSearchCursor {
  pageToken?: string | null
  position: number
  /** [folderId, uid] 对，IMAP 按文件夹续读 */
  below?: Array<[number, number]>
}

export interface ServerSearchPage {
  items: ThreadItem[]
  /** 每账户下一页游标；空的账户已翻完 */
  cursor: Record<string, ServerSearchCursor>
  /** 无法服务器搜索的账户（POP3 / 本地邮件） */
  unsearchable: number[]
  /** 搜索失败的账户与原因 */
  failed: Array<{ accountId: number; error: string }>
  /** 全部账户都翻完了 */
  done: boolean
}

export interface SavedCounts {
  /** 键为保存搜索 id */
  counts: Record<string, number>
}

/** `mail/search`：结构化条件本地搜索 */
export function searchMail(params: SearchMailParams, timeoutMs?: number): Promise<SearchMailPage> {
  return call<SearchMailPage>('mail/search', params as unknown as object, timeoutMs)
}

/** `mail/searchServer`：跨账户服务器续搜 */
export function searchServerMail(
  params: ServerSearchParams,
  timeoutMs?: number,
): Promise<ServerSearchPage> {
  // 服务器搜索要走 IMAP/JMAP/Gmail 远端，超时放宽到网络档
  return call<ServerSearchPage>('mail/searchServer', params as unknown as object, timeoutMs ?? 110_000)
}

/** `search/savedCounts`：保存搜索的未读会话数 */
export function savedSearchCounts(): Promise<SavedCounts> {
  return call<SavedCounts>('search/savedCounts')
}

/** `search/moveSaved`：调整保存搜索在侧栏的顺序 */
export function moveSavedSearch(id: number, position: number): Promise<{ ok: true }> {
  return call<{ ok: true }>('search/moveSaved', { id, position })
}

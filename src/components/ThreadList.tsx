import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import {
  Archive,
  ArrowLeft,
  Check,
  ChevronDown,
  Clock3,
  Copy,
  Download,
  ExternalLink,
  FileText,
  FolderInput,
  Forward,
  HelpCircle,
  Inbox,
  LayoutPanelLeft,
  ListFilter,
  MailOpen,
  MoreHorizontal,
  MoreVertical,
  PanelLeft,
  Loader2,
  Mail,
  Paperclip,
  RefreshCw,
  Reply,
  ReplyAll,
  RotateCcw,
  Search,
  Server,
  Settings2,
  Star,
  Tag,
  Trash2,
  TriangleAlert,
  X,
} from 'lucide-react'
import { t } from '../lib/i18n'
import { avatarColor, displayName, formatListTime, initials } from '../lib/format'
import { clearMailDrag, writeMailDrag } from '../lib/mailDnd'
import {
  parseSearch,
  parseSearchQuery,
  withoutOperator,
  type SearchTokens,
} from '../lib/searchQuery'
import { searchMail } from '../lib/rpc/search'
import type { SearchMailPage } from '../lib/rpc/search'
import * as api from '../lib/rpc'
import type { Draft, OutboxItem, ThreadItem } from '../lib/rpc'
import { useMail } from '../stores/mail'
import type { FilterKind, MailTab, Scope } from '../stores/mail'
import { useSearchPrefs } from '../stores/searchPrefs'
import { useUI, pickDirectory, pickFile } from '../stores/ui'
import { useTabs } from '../stores/tabs'
import { openDraft, openForward, openReply } from '../stores/composer'
import { cancelOutbox, deleteOutbox, retryOutbox } from '../lib/rpc'
import { ContextMenu, ContextSubmenu } from './common/ContextMenu'
import {
  FlagDueBadge,
  OutlookFlagIcon,
  OutlookFlagMenuItems,
  applyOutlookFlag,
  formatFlagDueShort,
  resolveFlagStatus,
} from './flag/OutlookFlag'
import { extraListActions } from './list/extraActions'
import { extraListRuleActions } from './list/extraActions.rules'
import { BatchLabelMenu } from './list/BatchLabelMenu'
import { BatchMoveMenu } from './list/BatchMoveMenu'
import { SearchHints, SearchHintsOpenButton } from './search/SearchHints'
import { SortMenu } from './search/SortMenu'
import { useServerSearch } from './search/useServerSearch'
import '../styles/search.css'
import './list/tabs.css'
import { toast } from 'sonner'

const FILTERS: Array<{ key: FilterKind; label: string }> = [
  { key: 'all', label: 'list.filter.all' },
  { key: 'unread', label: 'list.filter.unread' },
  { key: 'flagged', label: 'list.filter.flagged' },
  { key: 'files', label: 'list.filter.files' },
]

/** W4-A：列表分栏（对标 flectar Mail M04）。important/other 传 mail/list 的
 * tab 参数（core split_id -1/-2）；legacy/无分栏能力的引擎忽略该参数。 */
const MAIL_TABS: Array<{ key: MailTab; label: string }> = [
  { key: 'all', label: 'list.tab.all' },
  { key: 'important', label: 'list.tab.important' },
  { key: 'other', label: 'list.tab.other' },
]

export function scopeTitle(scope: Scope, locale: string): string {
  switch (scope.kind) {
    case 'all-inbox':
      return t(locale, 'nav.allInbox')
    case 'starred':
      return t(locale, 'nav.starred')
    case 'outbox':
      return t(locale, 'outbox.title')
    case 'drafts':
      return t(locale, 'nav.drafts')
    case 'all':
      return t(locale, 'nav.all')
    case 'label': {
      const label = useMail.getState().labels.find((item) => item.id === scope.labelId)
      return label?.name ?? t(locale, 'nav.labels')
    }
    case 'account': {
      const account = useMail.getState().accounts.find((item) => item.id === scope.accountId)
      return account?.email ?? t(locale, 'nav.accounts')
    }
    case 'mailbox': {
      const state = useMail.getState()
      const mailbox = state.mailboxes.find((item) => item.id === scope.mailboxId)
      if (!mailbox) return t(locale, 'nav.mailboxes')
      const keys: Record<string, string> = {
        inbox: 'nav.inbox',
        sent: 'nav.sent',
        drafts: 'nav.drafts',
        archive: 'nav.archive',
        junk: 'nav.junk',
        trash: 'nav.trash',
      }
      // 同角色多个文件夹时，重复的那几个用真实名字，否则两个「垃圾邮件」分不清
      const sameRole = state.mailboxes
        .filter((item) => item.accountId === mailbox.accountId && item.role === mailbox.role)
        .sort((left, right) => left.sortOrder - right.sortOrder)
      const duplicated = sameRole.findIndex((item) => item.id === mailbox.id) > 0
      return !duplicated && keys[mailbox.role] ? t(locale, keys[mailbox.role]) : mailbox.name
    }
    default:
      return t(locale, 'nav.inbox')
  }
}

export function ThreadList() {
  const mail = useMail()
  const setQuery = useMail((state) => state.setQuery)
  const locale = useUI((state) => state.locale)
  const workspaceMode = useUI((state) => state.workspaceMode)
  const toggleWorkspaceMode = useUI((state) => state.toggleWorkspaceMode)
  const sidebarHidden = useUI((state) => state.sidebarHidden)
  const toggleSidebar = useUI((state) => state.toggleSidebar)
  const openDialog = useUI((state) => state.openDialog)
  const [searchOpen, setSearchOpen] = useState(false)
  const [draftQuery, setDraftQuery] = useState(mail.query)
  const [menuOpen, setMenuOpen] = useState(false)
  const [filterOpen, setFilterOpen] = useState(false)
  const [hintsOpen, setHintsOpen] = useState(false)
  // W4-A：仅重要筛选、标记全部已读二次确认、分栏菜单
  const [importantOnly, setImportantOnly] = useState(false)
  const [confirmMarkAll, setConfirmMarkAll] = useState(false)
  const [routeMenuFor, setRouteMenuFor] = useState<string | null>(null)
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; thread: ThreadItem } | null>(null)
  const [selMoreOpen, setSelMoreOpen] = useState(false)
  const [draggingIds, setDraggingIds] = useState<number[]>([])
  const selectAllRef = useRef<HTMLInputElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)

  /* ---- B3 结构化搜索：本地结果页 + 服务器续搜 + 排序记忆 ---- */
  const [searchPage, setSearchPage] = useState<SearchMailPage | null>(null)
  const [searchLoading, setSearchLoading] = useState(false)
  const searchSeq = useRef(0)
  const committedQuery = mail.query
  const committedParse = useMemo(() => parseSearchQuery(committedQuery), [committedQuery])
  const searchOrder = useSearchPrefs((state) => state.orderFor(mail.scope))
  const setSearchOrder = useSearchPrefs((state) => state.setOrder)
  const accountIds = useMemo(() => mail.accounts.map((account) => account.id), [mail.accounts])
  const server = useServerSearch(committedQuery.trim() ? committedParse.query : null, accountIds)

  /** 本地结构化搜索（mail/search）；失败（legacy 等）时回落 mail/list 流 */
  useEffect(() => {
    const trimmed = committedQuery.trim()
    if (mail.scope.kind === 'drafts' || mail.scope.kind === 'outbox' || !trimmed) {
      searchSeq.current += 1
      setSearchPage(null)
      setSearchLoading(false)
      return
    }
    const seq = ++searchSeq.current
    setSearchLoading(true)
    searchMail({ query: committedParse.query, limit: Math.max(20, mail.settings.pageSize || 60), offset: 0 })
      .then((page) => {
        if (searchSeq.current !== seq) return
        setSearchPage(page)
        setSearchLoading(false)
      })
      .catch(() => {
        if (searchSeq.current !== seq) return
        setSearchPage(null)
        setSearchLoading(false)
      })
    // committedParse.query 随 committedQuery 单调变化，避免重复请求
  }, [committedQuery, mail.scope.kind])

  /** 查询/范围变化时服务器续搜从头开始 */
  useEffect(() => {
    server.reset()
  }, [committedQuery, mail.scope.kind]) // eslint-disable-line react-hooks/exhaustive-deps

  /** 搜索模式下本地结果加载下一页 */
  const loadMoreSearch = async () => {
    if (!searchPage?.nextOffset || searchLoading) return
    const offset = searchPage.nextOffset
    setSearchLoading(true)
    try {
      const page = await searchMail({
        query: committedParse.query,
        limit: Math.max(20, mail.settings.pageSize || 60),
        offset,
      })
      const seen = new Set(searchPage.items.map((item) => item.threadId))
      const fresh = page.items.filter((item) => !seen.has(item.threadId))
      setSearchPage({
        ...page,
        items: [...searchPage.items, ...fresh],
        offset: searchPage.offset,
        nextOffset: page.nextOffset,
      })
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    } finally {
      setSearchLoading(false)
    }
  }
  /* ---- B3 结束 ---- */

  /** 当前打开的是具体文件夹时返回它的 id：刷新只同步这一个，别把整账户重拉一遍 */
  const currentMailboxId = (): number | undefined =>
    mail.scope.kind === 'mailbox' ? mail.scope.mailboxId : undefined

  /** 未读数：打开具体文件夹时用该文件夹的，否则用全局收件箱未读 */
  const unreadBadge =
    mail.scope.kind === 'mailbox'
      ? (mail.mailboxes.find((item) => item.id === mail.scope.mailboxId)?.unread ?? 0)
      : mail.counts.inboxUnread

  useEffect(() => {
    if (!searchOpen) return
    inputRef.current?.focus()
  }, [searchOpen])

  useEffect(() => {
    const open = () => {
      setSearchOpen(true)
      // 已经打开时 effect 不会重跑，这里补一次聚焦
      window.setTimeout(() => inputRef.current?.focus(), 0)
    }
    window.addEventListener('mail:search', open)
    return () => window.removeEventListener('mail:search', open)
  }, [])

  // 切换文件夹/账户会清空查询，输入框跟着同步，避免「框里有词、列表却是全部」
  useEffect(() => {
    setDraftQuery(committedQuery)
  }, [committedQuery])

  useEffect(() => {
    if (!searchOpen) return
    // TODO(protocol v2): 后端 `search/query` 就绪后改为传 parseSearch(draftQuery) 的结构化条件；
    // 当前 mail/list 只接受单一 search 字符串，所以操作符原样拼回查询串。
    const timer = window.setTimeout(() => setQuery(draftQuery.trim()), 380)
    return () => window.clearTimeout(timer)
  }, [draftQuery, searchOpen, setQuery])

  useEffect(() => {
    if (!menuOpen) return
    const onClick = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) setMenuOpen(false)
    }
    document.addEventListener('mousedown', onClick)
    return () => document.removeEventListener('mousedown', onClick)
  }, [menuOpen])

  /** 搜索模式：mail/search 结构化结果已就绪且非草稿/发件箱视图 */
  const searchActive =
    mail.scope.kind !== 'drafts' &&
    mail.scope.kind !== 'outbox' &&
    committedQuery.trim().length > 0 &&
    searchPage !== null

  /** 搜索结果上的顶部筛选（store 列表路径由 mail/list 的 kind 参数承担） */
  const applySearchFilter = (items: ThreadItem[]): ThreadItem[] => {
    switch (mail.filter) {
      case 'unread':
        return items.filter((item) => item.unread > 0)
      case 'flagged':
        return items.filter((item) => item.flagged)
      case 'files':
        return items.filter((item) => item.hasAttachments)
      default:
        return items
    }
  }

  /** 展示列表：搜索模式 = 本地结构化结果 + 服务器续搜（按 threadId 去重）；否则 store 列表 */
  const displayThreads = useMemo(() => {
    if (!searchActive || !searchPage) return mail.threads as ThreadItem[]
    const seen = new Set<string>()
    const merged: ThreadItem[] = []
    for (const item of [
      ...applySearchFilter(searchPage.items),
      ...applySearchFilter(server.items),
    ]) {
      if (seen.has(item.threadId)) continue
      seen.add(item.threadId)
      merged.push(item)
    }
    return merged
    // applySearchFilter 是纯闭包，依赖 mail.filter 即可
  }, [searchActive, searchPage, server.items, mail.filter, mail.threads])

  /** 「最早」序：累积数组整体翻转展示（分页仍按最新序向后取，游标语义不变） */
  const orderedThreads = useMemo(() => {
    const base = searchOrder === 'oldest' ? displayThreads.slice().reverse() : displayThreads
    // W4-A「仅重要」：前端按 highImportance 过滤当前列表，不必后端支持
    return importantOnly ? base.filter((item) => item.highImportance) : base
  }, [displayThreads, searchOrder, importantOnly])

  /** 勾选行的会话信息：批量移动/标签需要按账户分组，星标需要判断当前是否全星标 */
  const checkedThreads = useMemo(
    () => displayThreads.filter((thread) => mail.checked.includes(thread.latestId)),
    [displayThreads, mail.checked],
  )
  const allStarred = checkedThreads.length > 0 && checkedThreads.every((thread) => thread.flagged)
  /** 勾选全在垃圾邮件里时，垃圾按钮切换成「移出垃圾邮件」 */
  const allJunk = checkedThreads.length > 0 && checkedThreads.every((thread) => thread.mailboxRole === 'junk')

  const groupedThreads = useMemo(() => {
    if (!mail.settings.groupMailByDate) {
      return [{ key: 'all', label: '', items: orderedThreads }]
    }
    const groups: Array<{ key: string; label: string; items: ThreadItem[] }> = []
    for (const thread of orderedThreads) {
      const date = new Date(thread.date)
      const key = `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`
      let group = groups[groups.length - 1]
      if (!group || group.key !== key) {
        group = { key, label: dayLabel(thread.date, locale), items: [] }
        groups.push(group)
      }
      group.items.push(thread)
    }
    return groups
  }, [orderedThreads, mail.settings.groupMailByDate, locale])

  const title = mail.query ? t(locale, 'search.results', { query: mail.query }) : scopeTitle(mail.scope, locale)
  const isDrafts = mail.scope.kind === 'drafts'
  const isOutbox = mail.scope.kind === 'outbox'
  const showFilters = !isDrafts && !isOutbox
  // W4-A：分栏条只属于会话列表视图（草稿/发件箱/稍后处理三视图除外）
  const isLaterView =
    mail.scope.kind === 'snoozed' || mail.scope.kind === 'reminders' || mail.scope.kind === 'scheduled'
  const showTabs = showFilters && !isLaterView
  /** 分栏内允许「移到对方栏」：需要当前在重点/其他，且引擎支持 routeTab
   * （默认引擎能力探测 tabRouting；demo 恒可用；legacy 模式下菜单不出现） */
  const canRouteTab =
    (mail.tab === 'important' || mail.tab === 'other') && (mail.demo || mail.tabRouting)

  const searchParse = useMemo(() => parseSearchQuery(draftQuery), [draftQuery])
  const searchTokens = useMemo(() => parseSearch(draftQuery), [draftQuery])
  const searchChips = useMemo(() => {
    const chips: Array<{ key: keyof SearchTokens; label: string }> = []
    if (searchTokens.from) {
      chips.push({ key: 'from', label: `${t(locale, 'search.op.from')}: ${searchTokens.from}` })
    }
    if (searchTokens.to) {
      chips.push({ key: 'to', label: `${t(locale, 'search.op.to')}: ${searchTokens.to}` })
    }
    if (searchTokens.subject) {
      chips.push({ key: 'subject', label: `${t(locale, 'search.op.subject')}: ${searchTokens.subject}` })
    }
    if (searchTokens.hasAttachment) {
      chips.push({ key: 'hasAttachment', label: t(locale, 'search.op.attachment') })
    }
    if (searchTokens.unread) {
      chips.push({ key: 'unread', label: t(locale, 'search.op.unread') })
    }
    if (searchTokens.mailbox) {
      chips.push({ key: 'mailbox', label: `${t(locale, 'search.op.mailbox')}: ${searchTokens.mailbox}` })
    }
    return chips
  }, [searchTokens, locale])

  const removeOperator = (operator: keyof SearchTokens) => {
    setDraftQuery(withoutOperator(searchTokens, operator))
  }

  const closeSearch = () => {
    setSearchOpen(false)
    setDraftQuery('')
    mail.setQuery('')
  }

  const doImport = async () => {
    setMenuOpen(false)
    const path = await pickFile('', t(locale, 'action.import'))
    if (!path) return
    try {
      await mail.importEml(path)
      toast.success(t(locale, 'toast.imported'))
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    }
  }

  const selectAll = () => {
    setMenuOpen(false)
    const ids = mail.threads.map((item) => item.latestId).filter((id) => !mail.checked.includes(id))
    for (const id of ids) mail.toggleCheck(id)
  }

  /* ---- W4-A：分栏工具条（全选 / 仅重要 / 标记全部已读 / 行内移栏）---- */
  /** 展示中会话的勾选 id（latestId，去重）：全选框的基准 */
  const viewIds = useMemo(
    () => Array.from(new Set(orderedThreads.map((item) => item.latestId))),
    [orderedThreads],
  )
  const allChecked = viewIds.length > 0 && viewIds.every((id) => mail.checked.includes(id))
  const someChecked = viewIds.some((id) => mail.checked.includes(id))
  useEffect(() => {
    if (selectAllRef.current) selectAllRef.current.indeterminate = someChecked && !allChecked
  }, [someChecked, allChecked])
  const toggleSelectAll = () => {
    if (allChecked) {
      mail.clearCheck()
      return
    }
    for (const id of viewIds) {
      if (!mail.checked.includes(id)) mail.toggleCheck(id)
    }
  }
  /** 当前视图未读总数：标记全部已读的确认文案与「没有未读」提示用 */
  const unreadInView = useMemo(
    () => displayThreads.reduce((sum, item) => sum + Math.max(0, item.unread), 0),
    [displayThreads],
  )
  const doMarkAllRead = async () => {
    setConfirmMarkAll(false)
    try {
      const updated = await mail.markAllRead()
      toast.success(t(locale, 'list.markAllReadDone', { count: updated }))
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    }
  }
  const routeThread = (threadId: string) => {
    const target: 'important' | 'other' = mail.tab === 'important' ? 'other' : 'important'
    setRouteMenuFor(null)
    mail
      .routeTab(threadId, target)
      .then(() => toast.success(t(locale, target === 'other' ? 'list.routeDoneOther' : 'list.routeDoneImportant')))
      .catch((error) => toast.error(error instanceof Error ? error.message : String(error)))
  }
  useEffect(() => {
    if (!routeMenuFor) return
    const close = () => setRouteMenuFor(null)
    document.addEventListener('click', close)
    return () => document.removeEventListener('click', close)
  }, [routeMenuFor])
  // 换视图时收起临时状态，避免残留的确认/筛选串到新列表
  useEffect(() => {
    setImportantOnly(false)
    setConfirmMarkAll(false)
    setRouteMenuFor(null)
    setCtxMenu(null)
  }, [mail.scope])

  const copyPlainText = async (value: string) => {
    if (!value) return
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(value)
      } else {
        const textarea = document.createElement('textarea')
        textarea.value = value
        textarea.style.position = 'fixed'
        textarea.style.opacity = '0'
        document.body.appendChild(textarea)
        textarea.select()
        document.execCommand('copy')
        textarea.remove()
      }
      toast.success(t(locale, 'action.copied'))
    } catch {
      toast.error(t(locale, 'action.copyFailed'))
    }
  }

  const composeFromThread = async (
    thread: ThreadItem,
    mode: 'reply' | 'replyAll' | 'forward',
  ) => {
    try {
      const current = useMail.getState().detail
      const detail =
        current && current.id === thread.latestId
          ? current
          : await api.openMessage(thread.latestId, true)
      if (mode === 'forward') openForward(detail)
      else openReply(detail, mode === 'replyAll')
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    }
  }

  return (
    <section className={`list-pane ${mail.settings.showAvatars ? '' : 'no-avatars'}`}>
      {mail.demo && (
        <div className="demo-strip" title={t(locale, 'app.demoHint')}>
          <Star size={12} />
          {t(locale, 'app.demo')}
        </div>
      )}
      <div className="list-head">
        {workspaceMode !== 'minimal' && (
          <button
            className={`cap-btn ${sidebarHidden ? 'active' : ''}`}
            title={t(locale, 'action.toggleSidebar')}
            onClick={toggleSidebar}
          >
            <PanelLeft size={15} />
          </button>
        )}
        <div className="list-title-wrap">
          <h1 className="list-title">{title}</h1>
          <div
            className="list-meta"
            title={
              isDrafts || isOutbox
                ? undefined
                : `${t(locale, 'list.threadCount', { count: orderedThreads.length })}${unreadBadge > 0 && mail.scope.kind !== 'starred' ? ` · ${t(locale, 'list.unreadCount', { count: unreadBadge })}` : ''}`
            }
          >
            {isDrafts ? (
              <span>{t(locale, 'misc.of', { count: mail.drafts.length })}</span>
            ) : isOutbox ? (
              <span>{t(locale, 'misc.of', { count: mail.outboxItems.length })}</span>
            ) : (
              <>
                {/* UX-9：主数字是会话数、未读是消息数——口径分开说清 */}
                <span>{t(locale, 'list.threadCount', { count: orderedThreads.length })}</span>
                {unreadBadge > 0 && mail.scope.kind !== 'starred' && (
                  <span className="list-meta-unread">· {t(locale, 'list.unreadCount', { count: unreadBadge })}</span>
                )}
              </>
            )}
          </div>
        </div>
        <div className="capsule">
          {workspaceMode === 'minimal' && (
            <>
              <button
                className="cap-btn"
                title={t(locale, 'workspace.toggleFull')}
                onClick={toggleWorkspaceMode}
              >
                <LayoutPanelLeft size={15} />
              </button>
              <button
                className="cap-btn"
                title={t(locale, 'action.settings')}
                onClick={() => openDialog('settings')}
              >
                <Settings2 size={15} />
              </button>
              <span className="cap-sep" />
            </>
          )}
          {showFilters && (
            <>
              <SortMenu
                value={searchOrder}
                onChange={(order) => setSearchOrder(mail.scope, order)}
              />
              <div style={{ position: 'relative' }}>
                <button
                  className={`cap-btn ${mail.filter !== 'all' ? 'active' : ''}`}
                  title={t(locale, 'action.filter')}
                  onClick={() => setFilterOpen(!filterOpen)}
                >
                  <ListFilter size={15} />
                </button>
            {filterOpen && (
              <>
                <div
                  style={{ position: 'fixed', inset: 0, zIndex: 30 }}
                  onClick={() => setFilterOpen(false)}
                />
                <div className="menu" style={{ right: 0, top: 36 }}>
                  {FILTERS.map((filter) => (
                    <button
                      key={filter.key}
                      onClick={() => {
                        setFilterOpen(false)
                        mail.setFilter(filter.key)
                      }}
                    >
                      {mail.filter === filter.key ? <Check size={14} /> : <span style={{ width: 14 }} />}
                      {t(locale, filter.label)}
                    </button>
                  ))}
                </div>
              </>
            )}
              </div>
            </>
          )}
          <button
            className={`cap-btn ${searchOpen ? 'active' : ''}`}
            title={t(locale, 'action.search')}
            onClick={() => (searchOpen ? closeSearch() : setSearchOpen(true))}
          >
            <Search size={15} />
          </button>
          <button
            className="cap-btn"
            title={
              mail.syncing && mail.progress
                ? `${mail.progress.mailbox} ${mail.progress.done}/${mail.progress.total}`
                : t(locale, 'action.sync')
            }
            onClick={() => void mail.sync(currentMailboxId())}
            disabled={mail.syncing}
          >
            {mail.syncing ? <Loader2 size={15} className="spin" /> : <RefreshCw size={15} />}
            {mail.syncing && mail.progress && mail.progress.total > 0 && (
              <span style={{ marginLeft: 6, fontSize: 12 }}>
                {mail.progress.done}/{mail.progress.total}
              </span>
            )}
          </button>
          <span className="cap-sep" />
          <div style={{ position: 'relative' }} ref={menuRef}>
            <button className="cap-btn" title={t(locale, 'action.more')} onClick={() => setMenuOpen(!menuOpen)}>
              <ChevronDown size={15} />
            </button>
            {menuOpen && (
              <div className="menu" style={{ right: 0, top: 36 }}>
                <button onClick={selectAll}>
                  <Mail size={14} /> {t(locale, 'action.selectAll')}
                </button>
                <button onClick={doImport}>
                  <Download size={14} /> {t(locale, 'action.import')}
                </button>
                <button
                  onClick={() => {
                    setMenuOpen(false)
                    setHintsOpen(true)
                  }}
                >
                  <HelpCircle size={14} /> {t(locale, 'search.hints.open')}
                </button>
                <div className="sep" />
                <button
                  onClick={() => {
                    setMenuOpen(false)
                    void mail.loadList(true)
                  }}
                >
                  <RefreshCw size={14} /> {t(locale, 'action.refresh')}
                </button>
              </div>
            )}
          </div>
        </div>
      </div>

      {searchOpen && (
        <div style={{ padding: '0 18px 8px' }} className="fade-in">
          <div className="searchbar-row">
            <input
              ref={inputRef}
              className="input"
              placeholder={t(locale, 'search.placeholder')}
              value={draftQuery}
              onChange={(event) => setDraftQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape') closeSearch()
              }}
            />
            <SearchHintsOpenButton onOpen={() => setHintsOpen(true)} />
          </div>
          {searchParse.errors.length > 0 && (
            <div className="search-syntax" title={t(locale, 'search.error.title')}>
              {searchParse.errors.map((error, index) => (
                <span key={`${error.code}-${index}`} className="search-syntax-item">
                  {t(locale, `search.error.${error.code}`, { token: error.token })}
                </span>
              ))}
            </div>
          )}
          {searchChips.length > 0 ? (
            <div className="search-chips">
              {searchChips.map((chip) => (
                <button
                  key={chip.key}
                  type="button"
                  className="search-chip"
                  title={t(locale, 'action.remove')}
                  onClick={() => removeOperator(chip.key)}
                >
                  <span>{chip.label}</span>
                  <X size={11} />
                </button>
              ))}
            </div>
          ) : (
            <div className="search-hint">{t(locale, 'search.opsHint')}</div>
          )}
        </div>
      )}

      {/* W4-A：分栏条（全部/重点/其他）+ 仅重要 + 全选 + 标记全部已读 */}
      {showTabs && (
        <div className="mail-tabs-bar" data-testid="mail-tabs-bar">
          <div className="mail-tabs">
            {MAIL_TABS.map((tab) => (
              <button
                key={tab.key}
                type="button"
                className={`mail-tab ${mail.tab === tab.key ? 'on' : ''}`}
                data-testid={`mail-tab-${tab.key}`}
                onClick={() => mail.setTab(tab.key)}
              >
                {t(locale, tab.label)}
              </button>
            ))}
          </div>
          <div className="mail-tabs-tools">
            {/* 确认时只留确认/取消一对，避免窄列表里挤进阅读区 */}
            {confirmMarkAll ? (
              <>
                <button
                  type="button"
                  className="btn btn-danger btn-sm"
                  data-testid="mail-markAllRead-confirm"
                  onClick={() => void doMarkAllRead()}
                >
                  {t(locale, 'list.markAllReadConfirm', { count: unreadInView })}
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  data-testid="mail-markAllRead-cancel"
                  onClick={() => setConfirmMarkAll(false)}
                >
                  {t(locale, 'action.cancel')}
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className={`mail-important-toggle ${importantOnly ? 'on' : ''}`}
                  data-testid="mail-important-only"
                  title={t(locale, 'list.onlyImportant')}
                  aria-pressed={importantOnly}
                  onClick={() => setImportantOnly((value) => !value)}
                >
                  {t(locale, 'list.onlyImportant')}
                </button>
                <label className="mail-select-all" title={t(locale, 'list.selectAll')}>
                  <input
                    ref={selectAllRef}
                    type="checkbox"
                    aria-label={t(locale, 'list.selectAll')}
                    data-testid="mail-select-all"
                    checked={allChecked}
                    onChange={toggleSelectAll}
                  />
                </label>
                {mail.scope.kind !== 'label' && (
                  <button
                    type="button"
                    className="mail-markall-btn"
                    data-testid="mail-markAllRead"
                    title={t(locale, 'list.markAllRead')}
                    onClick={() => {
                      if (unreadInView === 0) {
                        toast(t(locale, 'list.markAllReadNone'))
                        return
                      }
                      setConfirmMarkAll(true)
                    }}
                  >
                    {t(locale, 'list.markAllRead')}
                  </button>
                )}
              </>
            )}
          </div>
        </div>
      )}

      {mail.checked.length > 0 && (
        <div className="selection-bar">
          <span className="grow">{t(locale, 'list.selected', { count: mail.checked.length })}</span>
          <button
            className="icon-btn"
            title={t(locale, 'action.archive')}
            style={{ color: 'inherit' }}
            onClick={() => void mail.archive(mail.checked)}
          >
            <Archive size={15} />
          </button>
          <button
            className="icon-btn"
            title={t(locale, 'action.delete')}
            style={{ color: 'inherit' }}
            onClick={() => void mail.trash(mail.checked)}
          >
            <Trash2 size={15} />
          </button>
          <BatchMoveMenu ids={mail.checked} threads={displayThreads} />
          <BatchLabelMenu ids={mail.checked} threads={displayThreads} />
          <button
            className={`icon-btn ${allStarred ? 'flag-active' : ''}`}
            title={t(locale, allStarred ? 'flag.clearFlag' : 'flag.followUp')}
            style={allStarred ? undefined : { color: 'inherit' }}
            data-testid="sel-star"
            onClick={() =>
              void applyOutlookFlag(mail.setMessageFlag, mail.checked, locale, {
                flagStatus: allStarred ? 'notFlagged' : 'flagged',
              })
            }
          >
            <OutlookFlagIcon status={allStarred ? 'flagged' : 'notFlagged'} size={15} />
          </button>
          <div style={{ position: 'relative' }}>
            <button
              className="icon-btn"
              title={t(locale, 'action.more')}
              style={{ color: 'inherit' }}
              data-testid="sel-more"
              onClick={() => setSelMoreOpen(!selMoreOpen)}
            >
              <MoreHorizontal size={15} />
            </button>
            {selMoreOpen && (
              <>
                <div
                  style={{ position: 'fixed', inset: 0, zIndex: 30 }}
                  onClick={() => setSelMoreOpen(false)}
                />
                <div className="menu" style={{ right: 0, top: 32 }}>
                  <button
                    onClick={() => {
                      setSelMoreOpen(false)
                      void (allJunk ? mail.notSpam(mail.checked) : mail.spam(mail.checked)).catch(
                        (error) =>
                          toast.error(
                            t(locale, 'toast.moveFailed', {
                              message: error instanceof Error ? error.message : String(error),
                            }),
                          ),
                      )
                    }}
                  >
                    {allJunk ? <Inbox size={14} /> : <TriangleAlert size={14} />}{' '}
                    {t(locale, allJunk ? 'action.notSpam' : 'action.spam')}
                  </button>
                  <div className="sep" />
                  <button
                    onClick={() => {
                      setSelMoreOpen(false)
                      const checkedThreads = displayThreads.filter((item) =>
                        mail.checked.includes(item.latestId),
                      )
                      const threadIds = checkedThreads
                        .map((item) => Number(item.threadId))
                        .filter((id) => Number.isFinite(id) && id > 0)
                      void mail
                        .setMessageFlag(mail.checked, {
                          seen: false,
                          threadId:
                            checkedThreads.length === 1 ? checkedThreads[0].threadId : undefined,
                          threadIds: threadIds.length ? threadIds : undefined,
                        })
                        .then(() => toast.success(t(locale, 'toast.markedUnread')))
                        .catch((error) =>
                          toast.error(error instanceof Error ? error.message : String(error)),
                        )
                    }}
                  >
                    <Mail size={14} /> {t(locale, 'action.markUnread')}
                  </button>
                  <button
                    onClick={() => {
                      setSelMoreOpen(false)
                      const checkedThreads = displayThreads.filter((item) =>
                        mail.checked.includes(item.latestId),
                      )
                      const threadIds = checkedThreads
                        .map((item) => Number(item.threadId))
                        .filter((id) => Number.isFinite(id) && id > 0)
                      void mail
                        .setMessageFlag(mail.checked, {
                          seen: true,
                          threadId:
                            checkedThreads.length === 1 ? checkedThreads[0].threadId : undefined,
                          threadIds: threadIds.length ? threadIds : undefined,
                        })
                        .then(() => toast.success(t(locale, 'toast.markedRead')))
                        .catch((error) =>
                          toast.error(error instanceof Error ? error.message : String(error)),
                        )
                    }}
                  >
                    <MailOpen size={14} /> {t(locale, 'action.markRead')}
                  </button>
                  <button
                    onClick={async () => {
                      setSelMoreOpen(false)
                      const dir = await pickDirectory('', t(locale, 'dir.title'))
                      if (!dir) return
                      try {
                        const paths = await mail.exportEml(mail.checked, dir)
                        toast.success(t(locale, 'toast.exported', { count: paths.length }))
                        mail.clearCheck()
                      } catch (error) {
                        toast.error(error instanceof Error ? error.message : String(error))
                      }
                    }}
                  >
                    <Download size={14} /> {t(locale, 'action.export')}
                  </button>
                  {/* B0 插槽：扩展批量动作（稍后处理/规则等）收进「更多」，窄列表不挤占工具条 */}
                  {[...extraListActions, ...extraListRuleActions].map((action) => (
                    <button
                      key={action.id}
                      onClick={() => {
                        setSelMoreOpen(false)
                        action.run({
                          threadIds: mail.checked,
                          clearSelection: () => mail.clearCheck(),
                        })
                      }}
                    >
                      {action.icon} {action.title}
                    </button>
                  ))}
                </div>
              </>
            )}
          </div>
          <button
            className="icon-btn"
            title={t(locale, 'action.clearSelection')}
            style={{ color: 'inherit' }}
            onClick={() => mail.clearCheck()}
          >
            <X size={15} />
          </button>
        </div>
      )}

      <div className="list-body">
        {isOutbox ? (
          <OutboxList />
        ) : isDrafts ? (
          <DraftList />
        ) : (searchActive || !mail.query.trim()) &&
          searchLoading &&
          orderedThreads.length === 0 ? (
          <SkeletonList />
        ) : !searchActive && mail.loadingList && mail.threads.length === 0 ? (
          <SkeletonList />
        ) : orderedThreads.length === 0 ? (
          <div className="empty-list">
            <div className="art">
              {mail.query ? <Search size={22} /> : <Inbox size={22} />}
            </div>
            <div className="title">
              {mail.query ? t(locale, 'list.noResults') : t(locale, 'list.emptyTitle')}
            </div>
            <div className="desc">
              {mail.query ? t(locale, 'list.noResultsDesc') : t(locale, 'list.emptyDesc')}
            </div>
            {/* 自定义文件夹不在默认同步范围，给一个明确的入口，别让人以为坏了 */}
            {!mail.query && mail.scope.kind === 'mailbox' && (
              <button
                className="btn btn-sm"
                style={{ marginTop: 14 }}
                disabled={mail.syncing}
                onClick={() => void mail.sync(currentMailboxId())}
              >
                {mail.syncing ? <Loader2 size={13} className="spin" /> : <RefreshCw size={13} />}
                {t(locale, 'action.syncFolder')}
              </button>
            )}
          </div>
        ) : (
          <>
            {groupedThreads.map((group) => (
              <Fragment key={group.key}>
                {group.label && <div className="date-header">{group.label}</div>}
                {group.items.map((thread) => {
              const active =
                mail.thread?.threadId === thread.threadId && mail.thread?.accountId === thread.accountId
              const threadLabels = mail.labels.filter((label) =>
                (thread.labelIds ?? []).includes(label.id),
              )
              const checked = mail.checked.includes(thread.latestId)
              const flagStatus = resolveFlagStatus(thread)
              return (
                <button
                  key={`${thread.accountId}-${thread.threadId}`}
                  className={`thread-row ${active ? 'active' : ''} ${checked ? 'selected' : ''} ${draggingIds.includes(thread.latestId) ? 'drag-source' : ''} ${thread.unread > 0 ? 'unread' : ''} ${flagStatus === 'flagged' ? 'flagged-row' : ''}`}
                  draggable
                  onDragStart={(event) => {
                    // 拖已勾选的行 = 拖全部勾选；拖未勾选的行 = 只拖这一行
                    const ids =
                      checked && mail.checked.length > 0 ? mail.checked : [thread.latestId]
                    const items = ids.flatMap((id) => {
                      const row = displayThreads.find((item) => item.latestId === id)
                      return row
                        ? [{ id: row.latestId, accountId: row.accountId, mailboxId: row.mailboxId }]
                        : []
                    })
                    if (!items.length) {
                      event.preventDefault()
                      return
                    }
                    writeMailDrag(
                      event.dataTransfer,
                      {
                        items,
                        selectedIds: Array.from(new Set([...mail.checked, ...ids])),
                      },
                      t(locale, 'dnd.dragCount', { count: items.length }),
                    )
                    setDraggingIds(items.map((item) => item.id))
                    document.body.classList.add('mail-dragging')
                  }}
                  onDragEnd={() => {
                    setDraggingIds([])
                    document.body.classList.remove('mail-dragging')
                    clearMailDrag()
                  }}
                  onClick={(event) => {
                    if (event.ctrlKey || event.metaKey) {
                      mail.toggleCheck(thread.latestId)
                      return
                    }
                    void mail.openThread(thread)
                  }}
                  onAuxClick={(event) => {
                    // 中键：按 flectar 语义新开一个标签，而不是替换当前标签。
                    if (event.button !== 1) return
                    event.preventDefault()
                    useTabs.getState().open(thread)
                    void mail.openThread(thread)
                  }}
                  onContextMenu={(event) => {
                    event.preventDefault()
                    setRouteMenuFor(null)
                    setCtxMenu({ x: event.clientX, y: event.clientY, thread })
                  }}
                >
                  <span
                    className="row-avatar"
                    style={{ background: thread.accountColor || avatarColor(thread.fromAddr) }}
                  >
                    {initials(thread.fromName, thread.fromAddr)}
                  </span>
                  <span className="row-main">
                    <span className="row-top">
                      <span className="row-from">
                        {displayName(thread.fromName, thread.fromAddr) || t(locale, 'misc.unknownSender')}
                      </span>
                      {thread.unread > 0 && <span className="unread-dot" />}
                      {thread.highImportance && (
                        <span
                          className="row-important"
                          title={t(locale, 'list.importantBadge')}
                          data-testid="row-important"
                        >
                          ❗
                        </span>
                      )}
                      {thread.hasAttachments && (
                        <Paperclip size={12} className="row-indicator" aria-label={t(locale, 'misc.attachment')} />
                      )}
                      {thread.answered && (
                        <Reply size={12} className="row-indicator" aria-label={t(locale, 'action.reply')} />
                      )}
                      {server.itemIds.has(thread.threadId) && (
                        <span className="search-server-badge">{t(locale, 'search.server.badge')}</span>
                      )}
                      <span className="row-fill" />
                      <FlagDueBadge status={flagStatus} dueAt={thread.flagDueAt} locale={locale} />
                      {thread.count > 1 && (
                        <span className="row-count" title={`${thread.count}`}>
                          <Reply size={11} />
                          {thread.count}
                        </span>
                      )}
                      <span className="row-time">{formatListTime(thread.date, locale)}</span>
                    </span>
                    <span className="row-subject">{thread.subject || t(locale, 'misc.noSubject')}</span>
                    <span className="row-bottom">
                      {threadLabels.length > 0 && (
                        <span className="row-labels">
                          {threadLabels.slice(0, 2).map((label) => (
                            <span
                              key={label.id}
                              className="row-label"
                              style={{ '--label-color': label.color } as CSSProperties}
                            >
                              {label.name}
                            </span>
                          ))}
                          {threadLabels.length > 2 && (
                            <span className="row-label more">+{threadLabels.length - 2}</span>
                          )}
                        </span>
                      )}
                      {thread.accountId > 0 && mail.accounts.length > 1 && (
                        <span className="row-account" title={thread.accountEmail}>
                          <span
                            className="row-account-dot"
                            style={{ background: thread.accountColor || 'var(--icon-other)' }}
                          />
                          {accountLabel(thread.accountId, mail.accounts, thread.accountEmail)}
                        </span>
                      )}
                      {mail.settings.previewLines > 0 && (
                        <span
                          className="row-snippet"
                          style={{ WebkitLineClamp: mail.settings.previewLines }}
                        >
                          {thread.snippet}
                        </span>
                      )}
                    </span>
                  </span>
                  <span className="row-flags">
                    {canRouteTab && (
                      <>
                        <span
                          role="button"
                          tabIndex={-1}
                          className="route-btn"
                          data-testid="row-route"
                          title={mail.tab === 'important' ? t(locale, 'list.routeToOther') : t(locale, 'list.routeToImportant')}
                          onClick={(event) => {
                            event.stopPropagation()
                            setRouteMenuFor(routeMenuFor === thread.threadId ? null : thread.threadId)
                          }}
                        >
                          <MoreVertical size={14} />
                        </span>
                        {routeMenuFor === thread.threadId && (
                          <span className="route-menu" data-testid="route-menu">
                            <span
                              role="menuitem"
                              tabIndex={-1}
                              className="route-menu-item"
                              data-testid={mail.tab === 'important' ? 'route-to-other' : 'route-to-important'}
                              onClick={(event) => {
                                event.stopPropagation()
                                routeThread(thread.threadId)
                              }}
                            >
                              {mail.tab === 'important'
                                ? t(locale, 'list.routeToOther')
                                : t(locale, 'list.routeToImportant')}
                            </span>
                          </span>
                        )}
                      </>
                    )}
                    <span
                      role="button"
                      tabIndex={-1}
                      className={`star-btn ${flagStatus === 'flagged' ? 'on flag-active' : ''} ${flagStatus === 'complete' ? 'flag-complete' : ''}`}
                      title={t(locale, flagStatus === 'flagged' ? 'flag.clearFlag' : 'flag.followUp')}
                      onClick={(event) => {
                        event.stopPropagation()
                        const nextStatus = flagStatus === 'flagged' ? 'notFlagged' : 'flagged'
                        void applyOutlookFlag(mail.setMessageFlag, [thread.latestId], locale, {
                          flagStatus: nextStatus,
                          threadId: thread.threadId,
                        })
                      }}
                      onContextMenu={(event) => {
                        event.preventDefault()
                        event.stopPropagation()
                        setRouteMenuFor(null)
                        setCtxMenu({ x: event.clientX, y: event.clientY, thread })
                      }}
                    >
                      <OutlookFlagIcon status={flagStatus} size={14} />
                    </span>
                  </span>
                </button>
              )
                })}
              </Fragment>
            ))}
            {searchActive ? (
              searchPage?.nextOffset ? (
                <div style={{ padding: '4px 10px 8px' }}>
                  <button
                    className="btn btn-ghost"
                    style={{ width: '100%' }}
                    onClick={() => void loadMoreSearch()}
                    disabled={searchLoading}
                  >
                    {searchLoading ? <Loader2 size={14} className="spin" /> : <ChevronDown size={14} />}
                    {t(locale, 'list.loadMore')}
                  </button>
                </div>
              ) : null
            ) : (
              mail.more && (
                <div style={{ padding: '4px 10px 8px' }}>
                  <button
                    className="btn btn-ghost"
                    style={{ width: '100%' }}
                    onClick={() => void mail.loadList(false)}
                    disabled={mail.loadingList}
                  >
                    {mail.loadingList ? <Loader2 size={14} className="spin" /> : <ChevronDown size={14} />}
                    {t(locale, 'list.loadMore')}
                  </button>
                </div>
              )
            )}
          </>
        )}
        {searchActive && (
          <div className="search-server-row">
            {!server.started ? (
              <button
                className="search-server-btn"
                onClick={server.start}
                disabled={server.running}
              >
                <Server size={13} />
                {t(locale, 'search.server.search')}
              </button>
            ) : server.running ? (
              <span className="search-server-note">
                <Loader2 size={13} className="spin" style={{ verticalAlign: -2 }} />{' '}
                {t(locale, 'search.server.searching')}
              </span>
            ) : server.error ? (
              <span className="search-server-note">
                {t(locale, 'search.server.failed', { error: server.error })}
              </span>
            ) : !server.done ? (
              <>
                <button className="search-server-btn" onClick={server.continueSearch}>
                  <Server size={13} />
                  {t(locale, 'search.server.continue')}
                </button>
                {server.unsearchable.length > 0 && (
                  <span className="search-server-note">{t(locale, 'search.server.unsearchable')}</span>
                )}
              </>
            ) : (
              <span className="search-server-note">
                {server.items.length > 0
                  ? t(locale, 'search.server.done')
                  : t(locale, 'search.server.none')}
              </span>
            )}
          </div>
        )}
      </div>
      <SearchHints open={hintsOpen} onClose={() => setHintsOpen(false)} />
      {ctxMenu && (() => {
        const targetThread = ctxMenu.thread
        const inSelection = mail.checked.includes(targetThread.latestId) && mail.checked.length > 1
        const targetIds = inSelection ? mail.checked : [targetThread.latestId]
        const targetThreads = inSelection
          ? displayThreads.filter((item) => mail.checked.includes(item.latestId))
          : [targetThread]
        const isBatch = targetIds.length > 1
        const targetThreadIds = targetThreads
          .map((item) => Number(item.threadId))
          .filter((id) => Number.isFinite(id) && id > 0)
        const singleThreadId = targetThreads.length === 1 ? targetThreads[0].threadId : undefined
        const flagStatus = resolveFlagStatus(targetThread)
        const hasUnread = targetThreads.some((item) => item.unread > 0)
        const allInJunk =
          targetThreads.length > 0 && targetThreads.every((item) => item.mailboxRole === 'junk')
        const moveGroups = (() => {
          const byAccount = new Map<number, { ids: number[]; mailboxIds: Set<number> }>()
          for (const item of targetThreads) {
            const entry = byAccount.get(item.accountId) ?? {
              ids: [],
              mailboxIds: new Set<number>(),
            }
            if (!entry.ids.includes(item.latestId)) entry.ids.push(item.latestId)
            entry.mailboxIds.add(item.mailboxId)
            byAccount.set(item.accountId, entry)
          }
          return Array.from(byAccount.entries())
            .map(([accountId, entry]) => {
              const folders = mail.mailboxes
                .filter(
                  (mailbox) =>
                    mailbox.accountId === accountId &&
                    mailbox.selectable &&
                    mailbox.role !== 'drafts' &&
                    mailbox.role !== 'sent' &&
                    !(entry.mailboxIds.size === 1 && entry.mailboxIds.has(mailbox.id)),
                )
                .sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name))
              return {
                accountId,
                email:
                  mail.accounts.find((acc) => acc.id === accountId)?.email ?? String(accountId),
                ids: entry.ids,
                folders,
              }
            })
            .filter((group) => group.folders.length > 0)
        })()
        const availableLabels = mail.labels.filter(
          (label) => label.ownerAccountId == null || label.ownerAccountId === targetThread.accountId,
        )
        const flagBadge =
          flagStatus === 'complete'
            ? t(locale, 'flag.status.complete')
            : targetThread.flagDueAt
              ? formatFlagDueShort(targetThread.flagDueAt, locale)
              : flagStatus === 'flagged'
                ? t(locale, 'flag.status.flagged')
                : undefined

        return (
          <ContextMenu
            x={ctxMenu.x}
            y={ctxMenu.y}
            testId={canRouteTab ? 'route-menu' : 'thread-context-menu'}
            onClose={() => setCtxMenu(null)}
          >
            {isBatch && (
              <div className="ctx-header">
                <span>{t(locale, 'list.selected', { count: targetIds.length })}</span>
              </div>
            )}
            <div className="ctx-quick-row">
              {!isBatch && (
                <>
                  <button
                    type="button"
                    className="ctx-quick-btn"
                    title={t(locale, 'action.reply')}
                    onClick={() => {
                      setCtxMenu(null)
                      void composeFromThread(targetThread, 'reply')
                    }}
                  >
                    <Reply size={15} />
                  </button>
                  <button
                    type="button"
                    className="ctx-quick-btn"
                    title={t(locale, 'action.replyAll')}
                    onClick={() => {
                      setCtxMenu(null)
                      void composeFromThread(targetThread, 'replyAll')
                    }}
                  >
                    <ReplyAll size={15} />
                  </button>
                  <button
                    type="button"
                    className="ctx-quick-btn"
                    title={t(locale, 'action.forward')}
                    onClick={() => {
                      setCtxMenu(null)
                      void composeFromThread(targetThread, 'forward')
                    }}
                  >
                    <Forward size={15} />
                  </button>
                </>
              )}
              <button
                type="button"
                className="ctx-quick-btn"
                title={t(locale, 'action.archive')}
                onClick={() => {
                  setCtxMenu(null)
                  void mail.archive(targetIds)
                }}
              >
                <Archive size={15} />
              </button>
              <button
                type="button"
                className="ctx-quick-btn danger"
                title={t(locale, 'action.delete')}
                onClick={() => {
                  setCtxMenu(null)
                  void mail.trash(targetIds)
                }}
              >
                <Trash2 size={15} />
              </button>
            </div>
            <div className="sep" />

            {!isBatch && (
              <button
                type="button"
                className="ctx-item"
                onClick={() => {
                  setCtxMenu(null)
                  useTabs.getState().open(targetThread)
                  void mail.openThread(targetThread)
                }}
              >
                <ExternalLink size={14} />
                <span className="grow">{t(locale, 'ctx.openInNewTab')}</span>
              </button>
            )}

            <button
              type="button"
              className="ctx-item"
              onClick={() => {
                setCtxMenu(null)
                void mail
                  .setMessageFlag(targetIds, {
                    seen: hasUnread,
                    threadId: singleThreadId,
                    threadIds: targetThreadIds.length ? targetThreadIds : undefined,
                  })
                  .then(() =>
                    toast.success(t(locale, hasUnread ? 'toast.markedRead' : 'toast.markedUnread')),
                  )
                  .catch((error) =>
                    toast.error(error instanceof Error ? error.message : String(error)),
                  )
              }}
            >
              {hasUnread ? <MailOpen size={14} /> : <Mail size={14} />}
              <span className="grow">
                {t(locale, hasUnread ? 'action.markRead' : 'action.markUnread')}
              </span>
            </button>

            <ContextSubmenu
              icon={<OutlookFlagIcon status={flagStatus} size={14} />}
              label={t(locale, 'flag.title')}
              badge={flagBadge}
            >
              <OutlookFlagMenuItems
                status={flagStatus}
                dueAt={targetThread.flagDueAt}
                locale={locale}
                onSelectPreset={(preset) => {
                  setCtxMenu(null)
                  void applyOutlookFlag(mail.setMessageFlag, targetIds, locale, {
                    flagStatus: 'flagged',
                    preset,
                    threadId: !isBatch ? targetThread.threadId : undefined,
                  })
                }}
                onMarkComplete={() => {
                  setCtxMenu(null)
                  void applyOutlookFlag(mail.setMessageFlag, targetIds, locale, {
                    flagStatus: 'complete',
                    threadId: !isBatch ? targetThread.threadId : undefined,
                  })
                }}
                onClearFlag={() => {
                  setCtxMenu(null)
                  void applyOutlookFlag(mail.setMessageFlag, targetIds, locale, {
                    flagStatus: 'notFlagged',
                    threadId: !isBatch ? targetThread.threadId : undefined,
                  })
                }}
              />
            </ContextSubmenu>

            {canRouteTab && !isBatch && (
              <button
                type="button"
                className="ctx-item"
                data-testid={mail.tab === 'important' ? 'route-to-other' : 'route-to-important'}
                onClick={() => {
                  setCtxMenu(null)
                  routeThread(targetThread.threadId)
                }}
              >
                <MoreVertical size={14} />
                <span className="grow">
                  {mail.tab === 'important'
                    ? t(locale, 'list.routeToOther')
                    : t(locale, 'list.routeToImportant')}
                </span>
              </button>
            )}

            {availableLabels.length > 0 && (
              <ContextSubmenu icon={<Tag size={14} />} label={t(locale, 'nav.labels')}>
                {availableLabels.map((label) => {
                  const assigned = targetThreads.every((item) =>
                    (item.labelIds ?? []).includes(label.id),
                  )
                  return (
                    <button
                      key={label.id}
                      type="button"
                      className={`ctx-item ${assigned ? 'active' : ''}`}
                      onClick={() => {
                        setCtxMenu(null)
                        const threadIds = targetThreads
                          .map((item) => Number(item.threadId))
                          .filter(Number.isFinite)
                        void mail.assignLabel(threadIds, label.id, !assigned)
                      }}
                    >
                      <span className="reader-label-dot" style={{ background: label.color }} />
                      <span className="grow">{label.name}</span>
                      {assigned && <Check size={13} />}
                    </button>
                  )
                })}
              </ContextSubmenu>
            )}

            {moveGroups.length > 0 && (
              <ContextSubmenu icon={<FolderInput size={14} />} label={t(locale, 'action.move')}>
                {moveGroups.map((group, groupIndex) => (
                  <div key={group.accountId}>
                    {groupIndex > 0 && <div className="sep" />}
                    {moveGroups.length > 1 && <div className="ctx-header">{group.email}</div>}
                    {group.folders.map((mailbox) => {
                      const keys: Record<string, string> = {
                        inbox: 'nav.inbox',
                        sent: 'nav.sent',
                        drafts: 'nav.drafts',
                        archive: 'nav.archive',
                        junk: 'nav.junk',
                        trash: 'nav.trash',
                      }
                      const folderLabel = keys[mailbox.role]
                        ? t(locale, keys[mailbox.role])
                        : mailbox.name
                      return (
                        <button
                          key={mailbox.id}
                          type="button"
                          className="ctx-item"
                          onClick={() => {
                            setCtxMenu(null)
                            void mail
                              .moveTo(group.ids, mailbox.id)
                              .then(() => {
                                if (inSelection) {
                                  for (const id of targetIds) {
                                    if (!group.ids.includes(id)) {
                                      useMail.getState().toggleCheck(id)
                                    }
                                  }
                                }
                                toast.success(t(locale, 'toast.moved'))
                              })
                              .catch((error) =>
                                toast.error(
                                  t(locale, 'toast.moveFailed', {
                                    message:
                                      error instanceof Error ? error.message : String(error),
                                  }),
                                ),
                              )
                          }}
                        >
                          <FolderInput size={14} />
                          <span className="grow">{folderLabel}</span>
                        </button>
                      )
                    })}
                  </div>
                ))}
              </ContextSubmenu>
            )}

            <button
              type="button"
              className="ctx-item"
              onClick={() => {
                setCtxMenu(null)
                void (allInJunk ? mail.notSpam(targetIds) : mail.spam(targetIds)).catch((error) =>
                  toast.error(
                    t(locale, 'toast.moveFailed', {
                      message: error instanceof Error ? error.message : String(error),
                    }),
                  ),
                )
              }}
            >
              {allInJunk ? <Inbox size={14} /> : <TriangleAlert size={14} />}
              <span className="grow">
                {t(locale, allInJunk ? 'action.notSpam' : 'action.spam')}
              </span>
            </button>

            {!isBatch && (
              <>
                <div className="sep" />
                {targetThread.fromAddr && (
                  <>
                    <button
                      type="button"
                      className="ctx-item"
                      onClick={() => {
                        setCtxMenu(null)
                        void copyPlainText(targetThread.fromAddr)
                      }}
                    >
                      <Copy size={14} />
                      <span className="grow">{t(locale, 'ctx.copySender')}</span>
                    </button>
                    <button
                      type="button"
                      className="ctx-item"
                      onClick={() => {
                        setCtxMenu(null)
                        const q = `from:${targetThread.fromAddr}`
                        setSearchOpen(true)
                        setDraftQuery(q)
                        mail.setQuery(q)
                      }}
                    >
                      <Search size={14} />
                      <span className="grow">{t(locale, 'ctx.searchSender')}</span>
                    </button>
                  </>
                )}
                {targetThread.subject && (
                  <button
                    type="button"
                    className="ctx-item"
                    onClick={() => {
                      setCtxMenu(null)
                      void copyPlainText(targetThread.subject)
                    }}
                  >
                    <Copy size={14} />
                    <span className="grow">{t(locale, 'ctx.copySubject')}</span>
                  </button>
                )}
              </>
            )}

            <div className="sep" />
            <button
              type="button"
              className="ctx-item"
              onClick={async () => {
                setCtxMenu(null)
                const dir = await pickDirectory('', t(locale, 'dir.title'))
                if (!dir) return
                try {
                  const paths = await mail.exportEml(targetIds, dir)
                  toast.success(t(locale, 'toast.exported', { count: paths.length }))
                } catch (error) {
                  toast.error(error instanceof Error ? error.message : String(error))
                }
              }}
            >
              <Download size={14} />
              <span className="grow">{t(locale, 'action.export')}</span>
            </button>
          </ContextMenu>
        )
      })()}
    </section>
  )
}

/** 列表日期分组标题：今天/昨天用本地化词，其余用月日（跨年带年份）。 */
function dayLabel(timestamp: number, locale: string): string {
  const date = new Date(timestamp)
  const now = new Date()
  const startOf = (value: Date) => new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime()
  const day = 24 * 60 * 60 * 1000
  if (startOf(date) === startOf(now)) return t(locale, 'date.today')
  if (startOf(date) === startOf(now) - day) return t(locale, 'date.yesterday')
  return new Intl.DateTimeFormat(locale, {
    month: 'short',
    day: 'numeric',
    ...(date.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}),
  }).format(date)
}

/** 统一收件箱里的账户标签：优先显示账户名，其次是邮箱前缀。 */
function accountLabel(accountId: number, accounts: Array<{ id: number; displayName: string; email: string }>, email: string): string {
  const account = accounts.find((item) => item.id === accountId)
  return account?.displayName || (email ? email.split('@')[0] : '')
}

function SkeletonList() {
  return (
    <div>
      {[0, 1, 2, 3, 4, 5].map((index) => (
        <div className="skeleton-row" key={index}>
          <div className="sk" style={{ width: 34, height: 34, borderRadius: 17 }} />
          <div style={{ display: 'grid', gap: 7 }}>
            <div className="sk" style={{ width: `${40 + ((index * 13) % 30)}%`, height: 10 }} />
            <div className="sk" style={{ width: '85%', height: 10 }} />
            <div className="sk" style={{ width: '65%', height: 9 }} />
          </div>
        </div>
      ))}
    </div>
  )
}

function DraftList() {
  const { drafts, loadDrafts, reloadMeta } = useMail()
  const locale = useUI((state) => state.locale)
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; draft: Draft } | null>(null)

  useEffect(() => {
    void loadDrafts()
  }, [loadDrafts])

  if (!drafts.length) {
    return (
      <div className="empty-list">
        <div className="art">
          <FileText size={22} />
        </div>
        <div className="title">{t(locale, 'list.emptyTitle')}</div>
        <div className="desc">{t(locale, 'list.emptyDesc')}</div>
      </div>
    )
  }

  return (
    <>
      {drafts.map((draft) => (
        <button
          key={draft.id}
          className="thread-row"
          onClick={() => openDraft(draft)}
          onContextMenu={(event) => {
            event.preventDefault()
            setCtxMenu({ x: event.clientX, y: event.clientY, draft })
          }}
        >
          <span className="row-avatar" style={{ background: 'var(--ink-faint)' }}>
            <FileText size={15} />
          </span>
          <span className="row-main">
            <span className="row-top">
              <span className="row-from">{t(locale, 'misc.draft')}</span>
              <span className="row-time">{formatListTime(draft.updatedAt, locale)}</span>
            </span>
            <span className="row-subject">{draft.subject || t(locale, 'misc.noSubject')}</span>
            <span className="row-snippet">
              {draft.toAddrs.length ? draft.toAddrs.join(', ') : t(locale, 'composer.to')}
            </span>
          </span>
          <span className="row-flags">
            {draft.attachments.length > 0 && (
              <span className="tag">
                <Paperclip size={10} /> {draft.attachments.length}
              </span>
            )}
          </span>
        </button>
      ))}
      {ctxMenu && (
        <ContextMenu x={ctxMenu.x} y={ctxMenu.y} onClose={() => setCtxMenu(null)}>
          <button
            type="button"
            className="ctx-item"
            onClick={() => {
              const draft = ctxMenu.draft
              setCtxMenu(null)
              openDraft(draft)
            }}
          >
            <FileText size={14} />
            <span className="grow">{t(locale, 'ctx.editDraft')}</span>
          </button>
          <div className="sep" />
          <button
            type="button"
            className="ctx-item danger"
            onClick={async () => {
              const draft = ctxMenu.draft
              setCtxMenu(null)
              try {
                await api.deleteDraft(draft.id)
                await loadDrafts()
                await reloadMeta()
                toast.success(t(locale, 'composer.discarded'))
              } catch (error) {
                toast.error(error instanceof Error ? error.message : String(error))
              }
            }}
          >
            <Trash2 size={14} />
            <span className="grow">{t(locale, 'ctx.deleteDraft')}</span>
          </button>
        </ContextMenu>
      )}
    </>
  )
}

function OutboxList() {
  const { outboxItems, loadOutbox, loadDrafts } = useMail()
  const locale = useUI((state) => state.locale)
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; item: OutboxItem } | null>(null)

  useEffect(() => {
    void loadOutbox()
    const timer = window.setInterval(() => void loadOutbox(), 4000)
    return () => window.clearInterval(timer)
  }, [loadOutbox])

  const statusLabel = (status: string) => {
    switch (status) {
      case 'sending':
        return t(locale, 'outbox.sending')
      case 'sent':
        return t(locale, 'outbox.sent')
      case 'failed':
        return t(locale, 'outbox.failed')
      case 'canceled':
        return t(locale, 'outbox.canceled')
      // W9-K7：引擎透传的等待/重试状态（上游 paused/retrying）
      case 'paused':
        return t(locale, 'outbox.paused')
      case 'retrying':
        return t(locale, 'outbox.retrying')
      default:
        return t(locale, 'outbox.queued')
    }
  }

  if (!outboxItems.length) {
    return (
      <div className="empty-list">
        <div className="art">
          <Clock3 size={22} />
        </div>
        <div className="title">{t(locale, 'outbox.empty')}</div>
      </div>
    )
  }

  return (
    <>
      {outboxItems.map((item) => (
        <div
          key={item.id}
          className="thread-row"
          style={{ cursor: 'default' }}
          onContextMenu={(event) => {
            event.preventDefault()
            setCtxMenu({ x: event.clientX, y: event.clientY, item })
          }}
        >
          <span
            className="row-avatar"
            style={{
              background:
                item.status === 'failed'
                  ? 'var(--red)'
                  : item.status === 'sent'
                    ? 'var(--green)'
                    : 'var(--accent)',
            }}
          >
            {item.status === 'failed' ? <X size={15} /> : item.status === 'sent' ? <ArrowLeft size={14} style={{ transform: 'rotate(135deg)' }} /> : <Clock3 size={14} />}
          </span>
          <span className="row-main">
            <span className="row-top">
              <span className="row-from">{item.subject || t(locale, 'misc.noSubject')}</span>
              <span className="row-time">{formatListTime(item.scheduledAt, locale)}</span>
            </span>
            <span className="row-subject" style={{ color: 'var(--ink-dim)' }}>
              {item.toAddrs.join(', ')}
            </span>
            <span className="row-tags">
              <span className={`tag ${item.status === 'failed' ? 'accent' : ''}`}>{statusLabel(item.status)}</span>
              {item.attachments.length > 0 && (
                <span className="tag">
                  <Paperclip size={10} /> {item.attachments.length}
                </span>
              )}
              {item.attempts > 1 && <span className="tag">×{item.attempts}</span>}
            </span>
            {item.error && (
              <span className="row-snippet" style={{ color: 'var(--red)' }}>
                {item.error}
              </span>
            )}
            {(item.status === 'queued' || item.status === 'failed') && (
              <span style={{ display: 'flex', gap: 6, marginTop: 6 }}>
                <button
                  className="btn btn-sm"
                  onClick={async () => {
                    try {
                      await cancelOutbox(item.id)
                      toast.success(t(locale, 'outbox.canceledToast'))
                      void loadOutbox()
                    } catch (error) {
                      toast.error(error instanceof Error ? error.message : String(error))
                    }
                  }}
                >
                  {t(locale, 'outbox.cancel')}
                </button>
                {item.status === 'failed' && (
                  <button
                    className="btn btn-sm"
                    onClick={async () => {
                      await retryOutbox(item.id)
                      void loadOutbox()
                    }}
                  >
                    {t(locale, 'outbox.retry')}
                  </button>
                )}
                <button
                  className="btn btn-sm btn-ghost"
                  onClick={async () => {
                    await deleteOutbox(item.id)
                    void loadOutbox()
                    void loadDrafts()
                  }}
                >
                  {t(locale, 'outbox.delete')}
                </button>
              </span>
            )}
          </span>
          <span className="row-flags" />
        </div>
      ))}
      {ctxMenu && (
        <ContextMenu x={ctxMenu.x} y={ctxMenu.y} onClose={() => setCtxMenu(null)}>
          {(ctxMenu.item.status === 'failed' || ctxMenu.item.status === 'canceled') && (
            <button
              type="button"
              className="ctx-item"
              onClick={async () => {
                const id = ctxMenu.item.id
                setCtxMenu(null)
                try {
                  await retryOutbox(id)
                  void loadOutbox()
                } catch (error) {
                  toast.error(error instanceof Error ? error.message : String(error))
                }
              }}
            >
              <RotateCcw size={14} />
              <span className="grow">{t(locale, 'ctx.retrySend')}</span>
            </button>
          )}
          {(ctxMenu.item.status === 'queued' ||
            ctxMenu.item.status === 'paused' ||
            ctxMenu.item.status === 'retrying') && (
            <button
              type="button"
              className="ctx-item"
              onClick={async () => {
                const id = ctxMenu.item.id
                setCtxMenu(null)
                try {
                  await cancelOutbox(id)
                  toast.success(t(locale, 'outbox.canceledToast'))
                  void loadOutbox()
                } catch (error) {
                  toast.error(error instanceof Error ? error.message : String(error))
                }
              }}
            >
              <X size={14} />
              <span className="grow">{t(locale, 'ctx.cancelSend')}</span>
            </button>
          )}
          <button
            type="button"
            className="ctx-item danger"
            onClick={async () => {
              const id = ctxMenu.item.id
              setCtxMenu(null)
              try {
                await deleteOutbox(id)
                void loadOutbox()
                void loadDrafts()
              } catch (error) {
                toast.error(error instanceof Error ? error.message : String(error))
              }
            }}
          >
            <Trash2 size={14} />
            <span className="grow">{t(locale, 'outbox.delete')}</span>
          </button>
        </ContextMenu>
      )}
    </>
  )
}

/**
 * 邮件状态
 *
 * 唯一的数据来源：账户、文件夹、设置、列表、当前会话与正文。
 * 所有写操作都是「先请求后端，再更新内存」，后端失败时界面保持原样并抛出错误。
 */
import { create } from 'zustand'
import { toast } from 'sonner'
import * as api from '../lib/rpc'
import * as laterApi from '../lib/rpc/later'
import type {
  Account,
  Bootstrap,
  Counts,
  Draft,
  MailLabel,
  Mailbox,
  SavedSearch,
  MessageDetail,
  MessageSummary,
  OutboxItem,
  Settings,
  ThreadItem,
} from '../lib/rpc'
import type { LaterCounts, ScheduledSendItem as LaterScheduledSend } from '../lib/rpc/later'
import { demoEnabled } from '../lib/demo'
import { hostConnectionId } from '../lib/bridge'
import { t } from '../lib/i18n'
import { useUI, DEFAULT_PROFILE_ID } from './ui'
import { useUndo } from './undo'
import { useTabs, tabKey } from './tabs'

export type ScopeKind =
  | 'all-inbox'
  | 'starred'
  | 'outbox'
  | 'drafts'
  | 'inbox'
  | 'sent'
  | 'archive'
  | 'junk'
  | 'trash'
  | 'all'
  | 'account'
  | 'mailbox'
  | 'label'
  // B2 稍后处理三视图
  | 'snoozed'
  | 'reminders'
  | 'scheduled'

export type FilterKind = 'all' | 'unread' | 'flagged' | 'files'

/** W4-A：列表分栏（对标 flectar Mail M04）。all=不过滤；important/other 走
 * mail/list 的 tab 参数（core split_id -1/-2），legacy 与 demo 之外的引擎忽略。 */
export type MailTab = 'all' | 'important' | 'other'

export interface Scope {
  kind: ScopeKind
  mailboxId?: number
  accountId?: number
  labelId?: number
}

const DEFAULT_SETTINGS: Settings = {
  theme: 'system',
  // W7：全新安装默认「跟随 DBX」宿主语言；后端返回显式语言时以返回为准
  locale: 'host',
  density: 'comfortable',
  remoteImages: false,
  markReadOnOpen: true,
  undoDelay: 10,
  syncInterval: 5,
  conversations: true,
  pageSize: 60,
  previewLines: 1,
  showAvatars: true,
  groupMailByDate: true,
}

const EMPTY_COUNTS: Counts = { inboxUnread: 0, starred: 0, drafts: 0, outbox: 0 }

interface MailState {
  ready: boolean
  error: string
  demo: boolean
  version: string
  dataDir: string
  vault: 'keyring' | 'local' | ''
  platform: string

  accounts: Account[]
  mailboxes: Mailbox[]
  labels: MailLabel[]
  savedSearches: SavedSearch[]
  settings: Settings
  counts: Counts

  /** 宿主连接作用域（context.connectionId → 绑定账户）：0 = 未作用域（多账户 UI） */
  connectionAccountId: number

  scope: Scope
  filter: FilterKind
  /** W4-A：列表分栏（重点/其他），随 mail/list 的 tab 参数下发 */
  tab: MailTab
  /** W4-A：默认引擎能力探测（laterCounts 成功 = 分栏/全部已读可用） */
  tabRouting: boolean
  query: string

  threads: ThreadItem[]
  loadingList: boolean
  more: boolean
  checked: number[]

  thread: ThreadItem | null
  messages: MessageSummary[]
  activeId: number | null
  detail: MessageDetail | null
  loadingDetail: boolean
  detailError: string
  allowImages: boolean

  drafts: Draft[]
  outboxItems: OutboxItem[]
  /** B2：定时发送（core Scheduled 视图），sidebar「已定时」与 scheduled 作用域用 */
  scheduledItems: LaterScheduledSend[]
  /** B2：稍后处理三区块徽标（已稍后/提醒/已定时） */
  laterCounts: LaterCounts
  syncing: boolean
  /** 正在同步的文件夹与进度（done/total），来自 sync/status 轮询 */
  progress: { mailbox: string; done: number; total: number } | null
  lastSyncAt: number

  init: () => Promise<void>
  loadLabels: () => Promise<void>
  saveLabel: (payload: {
    id?: number
    name: string
    color?: string
    ownerAccountId?: number
    listVisibility?: MailLabel['listVisibility']
  }) => Promise<MailLabel>
  deleteLabel: (id: number) => Promise<void>
  assignLabel: (threadIds: number[], labelId: number, assigned: boolean) => Promise<void>
  loadSavedSearches: () => Promise<void>
  saveSearch: (payload: { id?: number; name: string; query: string }) => Promise<SavedSearch>
  deleteSavedSearch: (id: number) => Promise<void>
  runSavedSearch: (search: SavedSearch) => void
  /** 宿主 init/context 到达后幂等补作用域（独立邮箱 tab） */
  applyConnectionScope: () => Promise<void>
  /** 消费后端推送事件（协议 v2 `event` 通知）；没有事件通道时不会被调用 */
  handleHostEvent: (raw: unknown) => void
  reloadMeta: () => Promise<void>
  setScope: (scope: Scope) => void
  setFilter: (filter: FilterKind) => void
  /** W4-A：切换分栏（全部/重点/其他）并重载列表 */
  setTab: (tab: MailTab) => void
  /** W5-A：切换 Profile（写 ui store 的 activeProfileId）并按新 scope 重载列表 */
  setProfile: (profileId: string) => void
  /** W4-A：当前视图全部标记已读（二次确认在 UI 层），返回 updated 数 */
  markAllRead: () => Promise<number>
  /** W4-A：把会话移到重点/其他分栏 */
  routeTab: (threadId: string, target: 'important' | 'other') => Promise<void>
  setQuery: (query: string) => void
  loadList: (reset?: boolean) => Promise<void>
  openThread: (thread: ThreadItem) => Promise<void>
  closeThread: () => void
  openMessage: (id: number) => Promise<void>
  reloadDetail: () => Promise<void>
  setMessageFlag: (
    ids: number[],
    patch: {
      seen?: boolean
      flagged?: boolean
      answered?: boolean
      flagStatus?: api.FlagStatus
      flagDueAt?: number | null
      threadId?: string
      threadIds?: number[]
    },
  ) => Promise<void>
  archive: (ids: number[]) => Promise<void>
  trash: (ids: number[]) => Promise<void>
  /** 批量标记垃圾邮件：按角色让后端解析各账户的 junk 文件夹 */
  spam: (ids: number[]) => Promise<void>
  /** 批量移出垃圾邮件：回到各账户的收件箱 */
  notSpam: (ids: number[]) => Promise<void>
  moveTo: (ids: number[], mailboxId: number) => Promise<void>
  toggleCheck: (id: number) => void
  clearCheck: () => void
  toggleImages: () => void
  loadDrafts: () => Promise<void>
  loadOutbox: () => Promise<void>
  /** B2：拉取定时发送列表（sidebar「已定时」面板与 scheduled 作用域） */
  loadScheduled: () => Promise<void>
  /** B2：刷新稍后处理三区块徽标；失败静默（legacy 无此能力） */
  loadLaterCounts: () => Promise<void>
  /** B2：稍后处理。ids 是列表勾选的 latestId（消息 id）或会话 id；reader 直传 threadId */
  snoozeThreads: (ids: number[], wakeAt: number, threadId?: string) => Promise<void>
  unsnoozeThreads: (ids: number[], threadId?: string) => Promise<void>
  /** B2：回复提醒（threadId 为 v1 字符串） */
  setReminder: (threadId: string, at: number, note?: string) => Promise<void>
  dismissReminder: (threadId: string) => Promise<void>
  /** B2：定时发送运维（id 为 actionId，draftId 可选直传免反查） */
  scheduledReschedule: (id: number, sendAt: number, draftId?: number) => Promise<void>
  scheduledSendNow: (id: number, draftId?: number) => Promise<void>
  scheduledCancel: (id: number, draftId?: number) => Promise<void>
  sync: (mailboxId?: number) => Promise<void>
  syncFolderIfNeeded: (mailboxId: number) => Promise<void>
  /** 保存设置；options.proxyPassword 不传=保留已存，''=清除，非空=改写 */
  saveSettings: (patch: Partial<Settings>, options?: { proxyPassword?: string }) => Promise<void>
  addAccount: (payload: Record<string, unknown>) => Promise<Account>
  updateAccount: (payload: Record<string, unknown>) => Promise<void>
  removeAccount: (id: number) => Promise<void>
  importEml: (path: string) => Promise<void>
  exportEml: (ids: number[], dir: string) => Promise<string[]>
}

export const useMail = create<MailState>((set, get) => ({
  ready: false,
  error: '',
  demo: demoEnabled,
  version: '',
  dataDir: '',
  vault: '',
  platform: '',

  accounts: [],
  mailboxes: [],
  labels: [],
  savedSearches: [],
  settings: DEFAULT_SETTINGS,
  counts: EMPTY_COUNTS,

  connectionAccountId: 0,

  scope: { kind: 'all-inbox' },
  filter: 'all',
  tab: 'all',
  tabRouting: false,
  query: '',

  threads: [],
  loadingList: false,
  more: false,
  checked: [],

  thread: null,
  messages: [],
  activeId: null,
  detail: null,
  loadingDetail: false,
  detailError: '',
  allowImages: false,

  drafts: [],
  outboxItems: [],
  scheduledItems: [],
  laterCounts: { snoozed: 0, reminders: 0, scheduled: 0 },
  syncing: false,
  progress: null,
  lastSyncAt: 0,

  init: async () => {
    set({ error: '' })
    try {
      // 宿主连接作用域：connection-provider 打开的 tab 只服务绑定的那个邮箱
      const connectionId = hostConnectionId()
      let scopedAccountId = 0
      if (connectionId) {
        try {
          const { account } = await api.accountByConnection(connectionId)
          scopedAccountId = account?.id ?? 0
        } catch {
          /* 解析失败按未作用域打开（多账户 UI） */
        }
        if (!scopedAccountId) {
          // 宿主连接尚未绑定账户：给出可行动路径而不是静默多账户视图（W10）
          toast.info(t(useUI.getState().locale, 'scope.unbound'))
        }
      }
      const data: Bootstrap = await api.bootstrap(scopedAccountId || undefined)
      applyBootstrap(set, data)
      // 作用域内默认看该账户的收件箱聚合，列表查询全程携带 accountId
      if (scopedAccountId) {
        set({ connectionAccountId: scopedAccountId, scope: { kind: 'all-inbox', accountId: scopedAccountId } })
      }
      set({ ready: true })
      void get().loadLabels()
      void get().loadSavedSearches()
      // B2：稍后处理三区块徽标（legacy 无此接口时静默为 0）
      void get().loadLaterCounts()
      // 列表在 ready 之后拉：工作台骨架先出来，列表到自己就位再填
      // （loadingList 自带骨架态），别让首屏等一次列表查询。
      void get().loadList(true)
    } catch (error) {
      set({ ready: true, error: error instanceof Error ? error.message : String(error) })
    }
  },

  reloadMeta: async () => {
    try {
      const data = await api.bootstrap(get().connectionAccountId || undefined)
      applyBootstrap(set, data)
      void get().loadLabels()
    } catch {
      /* 元数据刷新失败不打断当前阅读 */
    }
  },

  loadLabels: async () => {
    try {
      const { items } = await api.labelList()
      set({ labels: items })
    } catch {
      // legacy 引擎没有标签：保持空列表，侧栏不显示该分组
      set({ labels: [] })
    }
  },

  saveLabel: async (payload) => {
    const { label } = await api.labelSave(payload)
    await get().loadLabels()
    return label
  },

  deleteLabel: async (id) => {
    await api.labelDelete(id)
    const { scope } = get()
    if (scope.kind === 'label' && scope.labelId === id) {
      set({ scope: { kind: 'all-inbox' }, thread: null, messages: [], detail: null, activeId: null })
      void get().loadList(true)
    }
    await get().loadLabels()
  },

  assignLabel: async (threadIds, labelId, assigned) => {
    await api.assignLabels({ threadIds, labelId, assigned })
    const update = (item: ThreadItem): ThreadItem => ({
      ...item,
      labelIds: assigned
        ? Array.from(new Set([...(item.labelIds ?? []), labelId]))
        : (item.labelIds ?? []).filter((id) => id !== labelId),
    })
    const wanted = new Set(threadIds.map(String))
    set((state) => ({
      threads: state.threads.map((item) => (wanted.has(item.threadId) ? update(item) : item)),
      thread: state.thread && wanted.has(state.thread.threadId) ? update(state.thread) : state.thread,
    }))
  },

  loadSavedSearches: async () => {
    try {
      const { items } = await api.savedSearches()
      set({ savedSearches: items })
    } catch {
      // legacy 引擎没有保存搜索：保持空列表，侧栏不显示该分组
      set({ savedSearches: [] })
    }
  },

  saveSearch: async (payload) => {
    const { search } = await api.saveSearch(payload)
    await get().loadSavedSearches()
    return search
  },

  deleteSavedSearch: async (id) => {
    await api.deleteSavedSearch(id)
    await get().loadSavedSearches()
  },

  runSavedSearch: (search) => {
    set({
      scope: { kind: 'all' },
      query: search.query,
      thread: null,
      messages: [],
      detail: null,
      activeId: null,
      checked: [],
    })
    void get().loadList(true)
  },

  applyConnectionScope: async () => {
    // 幂等 + 可重绑（HARM-1）：宿主 init 晚于插件启动时由 onInit 兜底；
    // context 推送（reopen/作用域切换）到达时按新 connectionId 重新绑定。
    const connectionId = hostConnectionId()
    if (!connectionId) return
    try {
      const { account } = await api.accountByConnection(connectionId)
      const scoped = account?.id ?? 0
      if (!scoped) {
        // 宿主连接尚未绑定账户：提示用户路径而不是静默回落多账户视图（W10）
        toast.info(t(useUI.getState().locale, 'scope.unbound'))
        return
      }
      if (get().connectionAccountId === scoped) return
      const data: Bootstrap = await api.bootstrap(scoped)
      applyBootstrap(set, data)
      set({ connectionAccountId: scoped, scope: { kind: 'all-inbox', accountId: scoped } })
      void get().loadLabels()
      void get().loadSavedSearches()
      await get().loadList(true)
    } catch {
      /* 解析失败按未作用域打开（多账户 UI） */
    }
  },

  handleHostEvent: (raw) => {
    const event = normalizeEvent(raw)
    if (!event) return
    switch (event.type) {
      case 'mail/new': {
        const data = (event.data ?? {}) as { threadIds?: unknown }
        const count = Array.isArray(data.threadIds) ? data.threadIds.length : 1
        toast.success(t(useUI.getState().locale, 'toast.newMail'), {
          description: count > 1 ? String(count) : undefined,
        })
        scheduleRefresh(get)
        break
      }
      case 'mail/updated':
        scheduleRefresh(get)
        break
      case 'sync/status': {
        const data = event.data
        if (typeof data === 'boolean') {
          set({ syncing: data })
          break
        }
        if (!data || typeof data !== 'object') break
        const record = data as Record<string, unknown>
        const patch: Partial<MailState> = {}
        if (typeof record.syncing === 'boolean') patch.syncing = record.syncing
        if (typeof record.state === 'string') {
          const state = record.state.toLowerCase()
          if (state === 'syncing' || state === 'running') patch.syncing = true
          if (state === 'idle' || state === 'done' || state === 'finished') {
            patch.syncing = false
            patch.progress = null
          }
        }
        if (
          typeof record.done === 'number' &&
          typeof record.total === 'number' &&
          record.total > 0
        ) {
          const folder =
            typeof record.folder === 'string'
              ? record.folder
              : typeof record.mailbox === 'string'
                ? record.mailbox
                : ''
          patch.progress = { mailbox: folder, done: record.done, total: record.total }
        }
        if (Object.keys(patch).length) set(patch)
        break
      }
      default:
        break
    }
  },

  setScope: (scope) => {
    // 作用域内强制收敛到绑定账户，避免聚合视图串到其他账户
    const scoped = get().connectionAccountId
    const effective = scoped ? { ...scope, accountId: scoped } : scope
    set({ scope: effective, checked: [], thread: null, messages: [], detail: null, activeId: null, query: '' })
    void get().loadList(true)
    if (effective.kind === 'drafts') void get().loadDrafts()
    if (effective.kind === 'outbox') void get().loadOutbox()
    if (effective.kind === 'scheduled') {
      // 定时发送不是会话：列表区按 ScheduledSend 渲染成行，正文区不响应点击
      set({ threads: [] })
      void get().loadScheduled()
    }
    if (effective.kind === 'outbox' || effective.kind === 'drafts') set({ threads: [] })
    // 自定义文件夹不在默认同步范围内，第一次点进来时补拉
    const mailboxId = effective.kind === 'mailbox' ? effective.mailboxId : undefined
    if (mailboxId) void get().syncFolderIfNeeded(mailboxId)
  },

  setFilter: (filter) => {
    set({ filter })
    void get().loadList(true)
  },

  setTab: (tab) => {
    set({ tab, checked: [] })
    void get().loadList(true)
  },

  setProfile: (profileId) => {
    // activeProfileId 持久化在 ui store；列表参数由 listParams 在 reload 时
    // 读取（非 default 才下发 profileId）。未知 id 直接忽略，不触发重载。
    if (profileId === useUI.getState().activeProfileId) return
    useUI.getState().setActiveProfile(profileId)
    set({ checked: [] })
    void get().loadList(true)
  },

  markAllRead: async () => {
    const { scope } = get()
    // scope → markAllRead 参数：mailbox 直接给 folderId，label 作用域没有
    // 对应参数（协议无 labelId），退化为该账户的收件箱。
    const params: { view?: string; accountId?: number; folderId?: number; profileId?: string } = {}
    switch (scope.kind) {
      case 'mailbox':
        params.folderId = scope.mailboxId
        params.view = 'all'
        break
      case 'account':
        params.accountId = scope.accountId
        params.view = 'inbox'
        break
      case 'label':
        params.view = 'inbox'
        if (scope.accountId) params.accountId = scope.accountId
        break
      case 'starred':
        params.view = 'starred'
        break
      case 'all':
        params.view = 'all'
        break
      case 'sent':
      case 'archive':
      case 'junk':
      case 'trash':
        params.view = scope.kind
        break
      default:
        params.view = 'inbox'
        break
    }
    // W5-A Profile：与列表同口径（非默认 Profile 下发 id，后端按账户集合
    // 清未读；legacy 忽略）。'default'/缺省 = 全部账户，不传。
    const activeProfileId = useUI.getState().activeProfileId
    if (activeProfileId && activeProfileId !== DEFAULT_PROFILE_ID) params.profileId = activeProfileId
    const { updated } = await api.markAllRead(params)
    // 未读数与列表都可能变化：列表重载 + 计数走 bootstrap 刷新
    void get().loadList(true)
    void refreshCounts(set)
    return updated
  },

  routeTab: async (threadId, target) => {
    await api.routeTab(threadId, target)
    // 分栏归属变化：重载当前列表（在重点/其他里会立即消失/出现）
    void get().loadList(true)
  },

  setQuery: (query) => {
    set({ query })
    void get().loadList(true)
  },

  loadList: async (reset = true) => {
    const { scope, filter, query, tab, settings, threads } = get()
    if (scope.kind === 'drafts' || scope.kind === 'outbox') return
    const offset = reset ? 0 : threads.length
    const limit = Math.max(20, settings.pageSize || 60)
    set({ loadingList: true })
    try {
      if (scope.kind === 'snoozed') {
        // 已稍后视图：同一分页语义，条目带 snoozedUntil
        const accountId = scope.kind === 'snoozed' ? scope.accountId : undefined
        const page = await laterApi.snoozedList({ accountId, limit, offset })
        const items = reset ? page.items : dedupe([...threads, ...page.items])
        set({ threads: items, more: page.items.length >= limit, loadingList: false })
        return
      }
      if (scope.kind === 'reminders') {
        const { items } = await laterApi.remindersList()
        set({ threads: items, more: false, loadingList: false })
        return
      }
      if (scope.kind === 'scheduled') {
        // 定时发送按 ThreadItem 形状渲染成行；正文区对其不响应
        const { items } = await laterApi.scheduledList()
        const rows: ThreadItem[] = items.map((send) => ({
          threadId: send.threadId,
          subject: send.subject || t(useUI.getState().locale, 'later.scheduled'),
          snippet: send.to.join(', '),
          date: send.sendAt,
          fromName: send.to[0] ?? '',
          fromAddr: send.to[0] ?? '',
          toAddrs: send.to,
          accountId: send.accountId,
          accountEmail: '',
          accountColor: '',
          mailboxId: 0,
          mailboxRole: 'scheduled',
          latestId: send.draftId,
          count: 1,
          unread: 0,
          flagged: false,
          hasAttachments: false,
          answered: false,
          participants: send.to.map((email) => ({ name: '', email })),
          labelIds: [],
        }))
        set({ threads: rows, more: false, loadingList: false })
        return
      }
      const page = await api.listThreads({ ...listParams(scope, filter, query, tab), limit, offset })
      const items = reset ? page.items : dedupe([...threads, ...page.items])
      set({ threads: items, more: page.items.length >= limit, loadingList: false })
    } catch (error) {
      set({ loadingList: false, error: error instanceof Error ? error.message : String(error) })
    }
  },

  openThread: async (thread) => {
    if (get().scope.kind === 'scheduled') {
      // 定时发送行不是会话：正文区不打开（运维动作在侧栏「已定时」面板）
      return
    }
    set({
      thread,
      messages: [],
      detail: null,
      activeId: null,
      loadingDetail: true,
      detailError: '',
      allowImages: get().settings.remoteImages,
    })
    try {
      const { items } = await api.loadThread(thread.accountId, thread.threadId)
      const ordered = items.slice().sort((left, right) => left.date - right.date)
      set({ messages: ordered, loadingDetail: false })
      const target = ordered.find((item) => !item.seen) ?? ordered[ordered.length - 1]
      if (target) await get().openMessage(target.id)
    } catch (error) {
      set({ loadingDetail: false, detailError: error instanceof Error ? error.message : String(error) })
    }
  },

  closeThread: () => set({ thread: null, messages: [], detail: null, activeId: null, detailError: '' }),

  openMessage: async (id) => {
    set({ activeId: id, loadingDetail: true, detailError: '' })
    try {
      const detail = await api.openMessage(id, true)
      set({ detail, loadingDetail: false })
      if (!detail.seen && get().settings.markReadOnOpen) {
        await get().setMessageFlag([id], { seen: true })
      }
    } catch (error) {
      set({
        loadingDetail: false,
        detailError: error instanceof Error ? error.message : String(error),
      })
    }
  },

  reloadDetail: async () => {
    const detail = get().detail
    if (!detail) return
    try {
      const fresh = await api.openMessage(detail.id, true)
      set({ detail: fresh })
    } catch (error) {
      set({ detailError: error instanceof Error ? error.message : String(error) })
    }
  },

  setMessageFlag: async (ids, patch) => {
    if (!ids.length) return
    await api.setFlags(ids, patch)
    // UX-4：星标/已读同样是 core 撤销手势，会替换撤销栈——旧 pill 撤掉，
    // 避免「pill 显示归档、撤销的却是标记」的矛盾态。
    useUndo.getState().dismiss()
    const nextFlagged =
      patch.flagged !== undefined
        ? patch.flagged
        : patch.flagStatus !== undefined
          ? patch.flagStatus === 'flagged'
          : undefined
    const nextFlagStatus: api.FlagStatus | undefined =
      patch.flagStatus !== undefined
        ? patch.flagStatus
        : patch.flagged !== undefined
          ? patch.flagged
            ? 'flagged'
            : 'notFlagged'
          : undefined
    const hasDuePatch = 'flagDueAt' in patch
    const applyFlagPatch = <
      T extends {
        flagged: boolean
        flagStatus?: api.FlagStatus
        flagDueAt?: number | null
        seen?: boolean
        answered?: boolean
      },
    >(
      item: T,
    ): T => {
      const updated: T = { ...item }
      if (patch.seen !== undefined && 'seen' in updated) updated.seen = patch.seen
      if (patch.answered !== undefined && 'answered' in updated) updated.answered = patch.answered
      if (nextFlagged !== undefined) updated.flagged = nextFlagged
      if (nextFlagStatus !== undefined) {
        updated.flagStatus = nextFlagStatus
        if (nextFlagStatus === 'notFlagged' || nextFlagStatus === 'complete') {
          updated.flagDueAt = null
        } else if (hasDuePatch) {
          updated.flagDueAt = patch.flagDueAt ?? null
        }
      } else if (hasDuePatch) {
        updated.flagDueAt = patch.flagDueAt ?? null
      }
      return updated
    }
    set((state) => {
      const threadMatches =
        state.thread != null &&
        ((patch.threadId !== undefined && patch.threadId === state.thread.threadId) ||
          (patch.threadIds !== undefined &&
            patch.threadIds.includes(Number(state.thread.threadId))))
      const shouldPatchAllThreadMessages = threadMatches && patch.seen !== undefined
      return {
        messages: state.messages.map((message) =>
          ids.includes(message.id) || shouldPatchAllThreadMessages
            ? applyFlagPatch(message)
            : message,
        ),
        detail:
          state.detail && (ids.includes(state.detail.id) || shouldPatchAllThreadMessages)
            ? applyFlagPatch(state.detail)
            : state.detail,
        thread: state.thread
          ? {
              ...state.thread,
              flagged:
                nextFlagged === undefined
                  ? state.thread.flagged
                  : nextFlagged ||
                    state.messages.some((message) => !ids.includes(message.id) && message.flagged),
              flagStatus:
                nextFlagStatus === undefined ? state.thread.flagStatus : nextFlagStatus,
              flagDueAt:
                nextFlagStatus === 'notFlagged' || nextFlagStatus === 'complete'
                  ? null
                  : hasDuePatch
                    ? (patch.flagDueAt ?? null)
                    : state.thread.flagDueAt,
              unread:
                patch.seen === undefined
                  ? state.thread.unread
                  : shouldPatchAllThreadMessages
                    ? patch.seen
                      ? 0
                      : Math.max(1, state.messages.length || state.thread.count)
                    : Math.max(
                        0,
                        state.thread.unread +
                          (patch.seen
                            ? -state.messages.filter(
                                (message) => ids.includes(message.id) && !message.seen,
                              ).length
                            : state.messages.filter(
                                (message) => ids.includes(message.id) && message.seen,
                              ).length),
                      ),
            }
          : null,
        threads: state.threads.map((item) =>
          ids.includes(item.latestId) ||
          (patch.threadId !== undefined && item.threadId === patch.threadId) ||
          (patch.threadIds !== undefined && patch.threadIds.includes(Number(item.threadId)))
            ? {
                ...applyFlagPatch(item),
                unread:
                  patch.seen === undefined
                    ? item.unread
                    : patch.seen
                      ? 0
                      : Math.max(1, item.unread),
              }
            : item,
        ),
      }
    })
    void refreshCounts(set)
  },

  archive: async (ids) => {
    if (!ids.length) return
    await api.moveMessages(ids, { kind: 'archive' })
    afterMove(set, get, ids)
    useUndo.getState().recordUndo(t(useUI.getState().locale, 'undo.kind.archive'), Promise.resolve())
  },

  trash: async (ids) => {
    if (!ids.length) return
    await api.moveMessages(ids, { kind: 'trash' })
    afterMove(set, get, ids)
    useUndo.getState().recordUndo(t(useUI.getState().locale, 'undo.kind.trash'), Promise.resolve())
  },

  spam: async (ids) => {
    if (!ids.length) return
    await api.moveMessages(ids, { kind: 'junk' })
    afterMove(set, get, ids)
    useUndo.getState().recordUndo(t(useUI.getState().locale, 'undo.kind.spam'), Promise.resolve())
  },

  notSpam: async (ids) => {
    if (!ids.length) return
    await api.moveMessages(ids, { kind: 'notjunk' })
    afterMove(set, get, ids)
    useUndo.getState().recordUndo(t(useUI.getState().locale, 'undo.kind.not_spam'), Promise.resolve())
  },

  moveTo: async (ids, mailboxId) => {
    if (!ids.length) return
    await api.moveMessages(ids, { kind: 'mailbox', mailboxId })
    afterMove(set, get, ids)
  },

  toggleCheck: (id) =>
    set((state) => ({
      checked: state.checked.includes(id)
        ? state.checked.filter((item) => item !== id)
        : [...state.checked, id],
    })),

  clearCheck: () => set({ checked: [] }),

  toggleImages: () => set((state) => ({ allowImages: !state.allowImages })),

  loadDrafts: async () => {
    try {
      const { items } = await api.listDrafts()
      set({ drafts: items })
    } catch {
      /* 草稿列表失败不阻塞界面 */
    }
  },

  loadOutbox: async () => {
    try {
      const { items } = await api.listOutbox()
      set({ outboxItems: items })
    } catch {
      /* 同上 */
    }
  },

  loadScheduled: async () => {
    try {
      const { items } = await laterApi.scheduledList()
      set({ scheduledItems: items })
    } catch {
      /* legacy/失败时保持现有列表，不打断界面 */
    }
  },

  loadLaterCounts: async () => {
    try {
      const counts = await laterApi.laterCounts()
      set({ laterCounts: counts, tabRouting: true })
    } catch {
      /* legacy 没有稍后处理能力：徽标保持 0，分栏菜单同样隐藏 */
    }
  },

  snoozeThreads: async (ids, wakeAt, threadId) => {
    if (!ids.length && !threadId) return
    // reader 直传 threadId；列表勾选是 latestId（消息 id），能从当前列表
    // 解析出会话 id 时优先按会话传，否则按消息 id 传（后端两种都落会话）。
    let threadIds: number[] | null = null
    if (threadId) threadIds = [Number(threadId)]
    else {
      const byLatest = get().threads.filter((item) => ids.includes(item.latestId))
      if (byLatest.length) threadIds = byLatest.map((item) => Number(item.threadId))
    }
    if (threadIds && threadIds.some((id) => !Number.isFinite(id) || id <= 0)) {
      toast.error(t(useUI.getState().locale, 'later.toast.notScheduled'))
      return
    }
    if (threadIds) await laterApi.snoozeThreads(threadIds, wakeAt)
    else await laterApi.snoozeThreads(ids, wakeAt)
    useUndo.getState().dismiss()
    afterLaterMutation(set, get, ids)
    toast.success(
      t(useUI.getState().locale, 'later.toast.snoozed', {
        count: threadIds ? threadIds.length : ids.length,
      }),
    )
  },

  unsnoozeThreads: async (ids, threadId) => {
    if (threadId) {
      await laterApi.unsnoozeThreads([Number(threadId)])
    } else {
      if (!ids.length) return
      const byLatest = get().threads.filter((item) => ids.includes(item.latestId))
      if (byLatest.length) {
        await laterApi.unsnoozeThreads(byLatest.map((item) => Number(item.threadId)))
      } else {
        await laterApi.unsnoozeThreads(ids)
      }
    }
    afterLaterMutation(set, get, ids)
    toast.success(t(useUI.getState().locale, 'later.toast.unsnoozed'))
  },

  setReminder: async (threadId, at, note) => {
    await laterApi.reminderSet({ threadId, at, note })
    await get().loadLaterCounts()
    if (get().scope.kind === 'reminders') void get().loadList(true)
    toast.success(
      t(useUI.getState().locale, 'later.toast.remindSet', {
        time: formatLaterStamp(at, useUI.getState().locale),
      }),
    )
  },

  dismissReminder: async (threadId) => {
    await laterApi.reminderDismiss(threadId)
    await get().loadLaterCounts()
    if (get().scope.kind === 'reminders') void get().loadList(true)
    toast.success(t(useUI.getState().locale, 'later.toast.remindDismissed'))
  },

  scheduledReschedule: async (id, sendAt, draftId) => {
    await laterApi.scheduledReschedule(id, sendAt, draftId)
    await get().loadScheduled()
    if (get().scope.kind === 'scheduled') void get().loadList(true)
    toast.success(t(useUI.getState().locale, 'later.toast.rescheduled'))
  },

  scheduledSendNow: async (id, draftId) => {
    const result = await laterApi.scheduledSendNow(id, draftId)
    await get().loadScheduled()
    const locale = useUI.getState().locale
    if (result.started) toast.success(t(locale, 'later.toast.sentNow'))
    else toast.warning(t(locale, 'later.toast.sentNotWaiting'))
  },

  scheduledCancel: async (id, draftId) => {
    const result = await laterApi.scheduledCancel(id, draftId)
    await get().loadScheduled()
    await get().loadLaterCounts()
    if (get().scope.kind === 'scheduled') void get().loadList(true)
    const locale = useUI.getState().locale
    if (result.status === 'cancelled') toast.success(t(locale, 'later.toast.cancelled'))
    else if (result.status === 'mayStillGoOut') toast.warning(t(locale, 'later.toast.mayStillGoOut'))
    else toast.info(t(locale, 'later.toast.notScheduled'))
  },

  sync: async (mailboxId) => {
    if (get().syncing) return
    set({ syncing: true })
    // 同步期间轮询进度（sync/status），列表按钮展示 N/M；demo 模式没有该接口，静默忽略
    const poll = setInterval(() => {
      void api
        .syncStatus()
        .then((status) => {
          const item = status.progress?.[0]
          set({
            progress: item ? { mailbox: item.mailbox, done: item.done, total: item.total } : null,
          })
        })
        .catch(() => {})
    }, 600)
    try {
      const params: { mailboxId?: number } = {}
      if (mailboxId) params.mailboxId = mailboxId
      await api.syncNow(params)
      const data = await api.bootstrap()
      applyBootstrap(set, data)
      await get().loadList(true)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      set({ error: message })
      toast.error(message)
    } finally {
      clearInterval(poll)
      set({ syncing: false, progress: null, lastSyncAt: Date.now() })
    }
  },

  /**
   * 首次进入某个文件夹时按需拉取
   *
   * 同步范围默认只覆盖收件箱/已发送/草稿/存档，自定义文件夹（如「12306」「通行费」）
   * 从来没有邮件头，点进去就是空的。uidValidity 为 0 说明这个文件夹从未同步过，
   * 这里主动拉一次；同步过（或服务器上本来就是空文件夹）就不会再触发。
   */
  syncFolderIfNeeded: async (mailboxId) => {
    const mailbox = get().mailboxes.find((item) => item.id === mailboxId)
    if (!mailbox || !mailbox.selectable) return
    if (mailbox.uidValidity > 0 || mailbox.lastUid > 0) return
    if (get().syncing) return
    await get().sync(mailboxId)
  },

  saveSettings: async (patch, options) => {
    const next = { ...get().settings, ...patch }
    set({ settings: next })
    if (patch.locale) useUI.getState().setLocale(patch.locale)
    try {
      const result = await api.saveSettings(next, options)
      set({ settings: result.settings })
    } catch (error) {
      set({ settings: get().settings })
      throw error
    }
  },

  addAccount: async (payload) => {
    const result = await api.accountAdd(payload)
    await get().reloadMeta()
    void get().sync()
    return result.account
  },

  updateAccount: async (payload) => {
    await api.accountUpdate(payload)
    await get().reloadMeta()
  },

  removeAccount: async (id) => {
    await api.accountRemove(id)
    const accounts = get().accounts.filter((account) => account.id !== id)
    set({
      accounts,
      mailboxes: get().mailboxes.filter((mailbox) => mailbox.accountId !== id),
      thread: null,
      messages: [],
      detail: null,
      activeId: null,
      scope: accounts.length ? { kind: 'all-inbox' } : { kind: 'all-inbox' },
    })
    await get().reloadMeta()
    await get().loadList(true)
  },

  importEml: async (path) => {
    const { scope, mailboxes, accounts } = get()
    let mailboxId = scope.mailboxId ?? 0
    let accountId = scope.accountId ?? 0
    if (!mailboxId) {
      // 没有明确文件夹时落到第一个收件箱；Graph 纯后台账户后端不接收导入，跳过
      const inbox = mailboxes.find(
        (mailbox) =>
          mailbox.role === 'inbox' &&
          mailbox.selectable &&
          !api.isAppOnlyAccount(accounts.find((account) => account.id === mailbox.accountId)),
      )
      mailboxId = inbox?.id ?? 0
      accountId = inbox?.accountId ?? accounts.find((account) => !api.isAppOnlyAccount(account))?.id ?? 0
    }
    if (!mailboxId) throw new Error('先添加一个账户')
    await api.importEml(accountId, mailboxId, path)
    await get().loadList(true)
    await refreshCounts(set)
  },

  exportEml: async (ids, dir) => {
    const result = await api.exportEml(ids, dir)
    return result.paths
  },
}))

/* ---------------- 内部工具 ---------------- */

type Setter = (partial: Partial<MailState> | ((state: MailState) => Partial<MailState>)) => void

function applyBootstrap(set: Setter, data: Bootstrap) {
  const settings = { ...DEFAULT_SETTINGS, ...data.settings }
  set({
    version: data.version,
    dataDir: data.dataDir,
    vault: data.vault,
    platform: data.platform,
    accounts: data.accounts,
    mailboxes: data.mailboxes,
    settings,
    counts: data.counts,
  })
  // W7：'host' 哨兵 → ui store 落地为当前宿主语言并保持跟随；显式语言原样生效
  useUI.getState().setLocale(settings.locale)
}

function listParams(scope: Scope, filter: FilterKind, query: string, tab: MailTab = 'all') {
  const params: Parameters<typeof api.listThreads>[0] = { kind: filter, query }
  if (scope.mailboxId) params.mailboxId = scope.mailboxId
  if (scope.accountId) params.accountId = scope.accountId
  if (scope.labelId) params.labelId = scope.labelId
  // W4-A 分栏：仅重点/其他下发给后端；「全部」不传（后端按不过滤处理）
  if (tab === 'important' || tab === 'other') params.tab = tab
  // W5-A Profile：非默认 Profile 下发 id，后端按其账户集合过滤（legacy 忽略降级）。
  // 与 accountId 同时存在时后端取交集；未读徽标仍为全量口径，不随 Profile 收窄。
  const activeProfileId = useUI.getState().activeProfileId
  if (activeProfileId && activeProfileId !== DEFAULT_PROFILE_ID) params.profileId = activeProfileId
  switch (scope.kind) {
    case 'all-inbox':
    case 'inbox':
      params.role = 'inbox'
      break
    case 'starred':
      params.role = 'starred'
      break
    case 'all':
      params.role = 'all'
      break
    case 'sent':
    case 'archive':
    case 'junk':
    case 'trash':
      params.role = scope.kind
      break
    default:
      break
  }
  return params
}

interface HostEvent {
  type: string
  data: unknown
}

/** 兼容 `{type,data}`、`{method:'event',params:{type,data}}` 与 JSON 字符串三种形态 */
function normalizeEvent(raw: unknown): HostEvent | null {
  let value = raw
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value)
    } catch {
      return null
    }
  }
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  const params =
    record.params && typeof record.params === 'object'
      ? (record.params as Record<string, unknown>)
      : null
  const source = params ?? record
  const type = source.type
  if (typeof type !== 'string' || !type) return null
  return { type, data: source.data }
}

/** 合并短时间内的多条事件，避免一次同步推 20 条就拉 20 次列表 */
let eventRefreshTimer: ReturnType<typeof setTimeout> | null = null

function scheduleRefresh(get: () => MailState): void {
  if (eventRefreshTimer) return
  eventRefreshTimer = setTimeout(() => {
    eventRefreshTimer = null
    const state = get()
    void state.reloadMeta()
    void state.loadList(true)
    // 稍后处理到期/取消也会以 MailUpdated 推送，徽标与视图一起刷新
    void state.loadLaterCounts()
  }, 300)
}

/** 稍后处理动作后的列表善后：移除受影响行、刷新徽标，作用域视图整页重拉 */
function afterLaterMutation(
  set: Setter,
  get: () => MailState,
  ids: number[],
): void {
  void get().loadLaterCounts()
  const kind = get().scope.kind
  if (kind === 'snoozed' || kind === 'reminders') {
    void get().loadList(true)
    return
  }
  const keep = (item: ThreadItem) => !ids.includes(item.latestId)
  set({
    threads: get().threads.filter(keep),
    checked: [],
    // 列表被移空且还有更多时补一页
  })
  if (kind !== 'outbox' && kind !== 'drafts' && kind !== 'scheduled') {
    const { threads, more } = get()
    if (threads.length === 0 && more) void get().loadList(true)
  }
}

/** 稍后处理时间戳的本地展示（时区换算只在展示层） */
function formatLaterStamp(ts: number, locale: string): string {
  try {
    return new Date(ts).toLocaleString(locale, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    })
  } catch {
    return new Date(ts).toLocaleString()
  }
}

function dedupe(items: ThreadItem[]): ThreadItem[] {
  const seen = new Map<string, ThreadItem>()
  for (const item of items) seen.set(`${item.accountId}:${item.threadId}`, item)
  return Array.from(seen.values())
}

async function refreshCounts(set: Setter) {
  try {
    const data = await api.bootstrap()
    set({ counts: data.counts, mailboxes: data.mailboxes, accounts: data.accounts })
  } catch {
    /* 计数刷新失败不影响主流程 */
  }
}

function afterMove(set: Setter, get: () => MailState, ids: number[]) {
  const state = get()
  const keep = (item: ThreadItem) => !ids.includes(item.latestId)
  set({
    threads: state.threads.filter(keep),
    messages: state.messages.filter((message) => !ids.includes(message.id)),
    checked: [],
  })
  // UX-4：新手势（move/archive/trash）会替换 core 的单槽撤销栈——先撤掉
  // 旧 pill，保持「pill 存在 ⇒ 撤销可用」不变量（archive/trash 随后重新 record）。
  useUndo.getState().dismiss()
  if (state.messages.every((message) => ids.includes(message.id))) {
    set({ thread: null, detail: null, activeId: null })
    // UX-4：会话已归档/删除——顶部会话标签自动关闭（标签只是快捷方式，
    // 不自动打开相邻标签；相邻标签保持为可点击的快捷入口）。
    const tabs = useTabs.getState()
    if (state.thread && tabs.tabs.some((tab) => tab.key === tabKey(state.thread!))) {
      tabs.close(tabKey(state.thread!))
    }
  }
  void refreshCounts(set)
}

export { DEFAULT_SETTINGS }

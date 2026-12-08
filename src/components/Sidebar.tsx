import { Fragment, useEffect, useRef, useState } from 'react'
import type { CSSProperties, DragEvent } from 'react'
import {
  Archive,
  Check,
  Clock3,
  FileText,
  Folder,
  Inbox,
  LayoutPanelLeft,
  Mail,
  MailOpen,
  Pencil,
  PenLine,
  Plus,
  RefreshCw,
  Search,
  Send,
  Tag,
  Settings2,
  ShieldAlert,
  Star,
  Trash2,
  X,
} from 'lucide-react'
import { ChevronDown, ChevronUp } from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import { t } from '../lib/i18n'
import * as api from '../lib/rpc'
import type { Mailbox } from '../lib/rpc'
import { isAppOnlyAccount } from '../lib/rpc/account'
import { clearMailDrag, peekMailDrag, readMailDrag } from '../lib/mailDnd'
import { moveSavedSearch } from '../lib/rpc/search'
import { retainSavedCounts, useSavedCounts } from './search/useSavedCounts'
import { viewsNavSections } from './nav/viewsSections'
import { initials } from '../lib/format'
import { useMail } from '../stores/mail'
import type { Scope } from '../stores/mail'
import { openNewMessage } from '../stores/composer'
import { activeProfile, DEFAULT_PROFILE_ID, profileAccountIds, useUI } from '../stores/ui'
import { extraNavSections } from './nav/extraSections'
import { toast } from 'sonner'
import '../styles/label-visibility.css'

const ROLE_ICONS: Record<string, LucideIcon> = {
  inbox: Inbox,
  sent: Send,
  drafts: FileText,
  archive: Archive,
  junk: ShieldAlert,
  trash: Trash2,
  flagged: Star,
  all: Mail,
}

const ROLE_ORDER = ['inbox', 'sent', 'drafts', 'archive', 'junk', 'trash']

const ROLE_KEYS: Record<string, string> = {
  inbox: 'nav.inbox',
  sent: 'nav.sent',
  drafts: 'nav.drafts',
  archive: 'nav.archive',
  junk: 'nav.junk',
  trash: 'nav.trash',
  flagged: 'nav.starred',
  all: 'nav.all',
}

function sameScope(scope: Scope, other: Scope): boolean {
  return (
    scope.kind === other.kind &&
    (scope.mailboxId ?? 0) === (other.mailboxId ?? 0) &&
    (scope.accountId ?? 0) === (other.accountId ?? 0) &&
    (scope.labelId ?? 0) === (other.labelId ?? 0)
  )
}

export function Sidebar() {
  const { accounts, mailboxes, labels, savedSearches, counts, scope, syncing, setScope, setProfile } = useMail()
  const savedCounts = useSavedCounts((state) => state.counts)
  useEffect(() => retainSavedCounts(), [])
  const mailQuery = useMail((state) => state.query)
  const locale = useUI((state) => state.locale)
  const openDialog = useUI((state) => state.openDialog)
  const workspaceMode = useUI((state) => state.workspaceMode)
  const toggleWorkspaceMode = useUI((state) => state.toggleWorkspaceMode)
  const profiles = useUI((state) => state.profiles)
  const profile = useUI((state) => activeProfile(state))
  // W5-A：侧栏顶部的 Profile 切换器（default + 各 Profile），切换经 mail store
  // 的 setProfile（写 ui store activeProfileId + 按新 scope 重载列表）
  const [profileOpen, setProfileOpen] = useState(false)
  const profileSwitchRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    if (!profileOpen) return
    const onOutside = (event: MouseEvent) => {
      if (profileSwitchRef.current && !profileSwitchRef.current.contains(event.target as Node)) {
        setProfileOpen(false)
      }
    }
    document.addEventListener('mousedown', onOutside)
    return () => document.removeEventListener('mousedown', onOutside)
  }, [profileOpen])
  const [folderQuery, setFolderQuery] = useState('')
  const query = folderQuery.trim().toLowerCase()
  const matches = (text: string) => !query || text.toLowerCase().includes(query)
  const folderHit = (mailbox: { name: string; role: string }) =>
    matches(mailbox.name) || (ROLE_KEYS[mailbox.role] ? matches(t(locale, ROLE_KEYS[mailbox.role])) : false)
  // 搜索命中的收藏项：整组都不命中时隐藏（与上游「Find folder」一致）
  const favoritesVisible =
    !query ||
    matches(t(locale, 'nav.favorites')) ||
    [t(locale, 'nav.allInbox'), t(locale, 'nav.starred'), t(locale, 'nav.outbox'), t(locale, 'nav.drafts')].some(matches)
  const [labelDraft, setLabelDraft] = useState<{ id?: number; name: string; color: string } | null>(null)
  // 标签「更多」分组：默认折叠；命中隐藏标签的当前选中时自动展开，保证选中态可见
  const [labelsMoreOpen, setLabelsMoreOpen] = useState(false)
  const [folderDraft, setFolderDraft] = useState<{
    mode: 'create' | 'rename'
    mailboxId?: number
    accountId: number
    name: string
  } | null>(null)
  const [searchDraft, setSearchDraft] = useState<{ id?: number; name: string; query: string } | null>(null)
  const [contextMenu, setContextMenu] = useState<{
    kind: 'label' | 'folder' | 'saved'
    id: number
    name: string
    x: number
    y: number
    canRename: boolean
    canDelete: boolean
  } | null>(null)
  const [dropFolderId, setDropFolderId] = useState<number | null>(null)
  /** 松手后先确认再移动：ids 只含落点账户的邮件 */
  const [pendingDrop, setPendingDrop] = useState<{
    ids: number[]
    selectedIds: number[]
    mailbox: Mailbox
    folderName: string
  } | null>(null)

  /** 只有可写文件夹接收邮件：不可选、草稿、已发送不接收；账户不匹配也不接收 */
  const canAcceptMail = (mailbox: Mailbox): boolean => {
    if (!mailbox.selectable || mailbox.role === 'drafts' || mailbox.role === 'sent') return false
    const drag = peekMailDrag()
    return !!drag && drag.items.some((item) => item.accountId === mailbox.accountId)
  }

  const folderDropProps = (mailbox: Mailbox, folderName: string = mailbox.name) => ({
    onDragOver: (event: DragEvent<HTMLButtonElement>) => {
      if (!canAcceptMail(mailbox)) return
      event.preventDefault()
      event.dataTransfer.dropEffect = 'move'
      if (dropFolderId !== mailbox.id) setDropFolderId(mailbox.id)
    },
    onDragLeave: (event: DragEvent<HTMLButtonElement>) => {
      if (event.currentTarget.contains(event.relatedTarget as Node | null)) return
      if (dropFolderId === mailbox.id) setDropFolderId(null)
    },
    onDrop: (event: DragEvent<HTMLButtonElement>) => {
      if (!canAcceptMail(mailbox)) return
      event.preventDefault()
      setDropFolderId(null)
      const drag = readMailDrag(event.dataTransfer)
      clearMailDrag()
      if (!drag) return
      // 一次只移动落点账户的邮件；松手后弹确认，确认前不改动数据
      const ids = drag.items
        .filter((item) => item.accountId === mailbox.accountId)
        .map((item) => item.id)
      if (!ids.length) return
      setPendingDrop({ ids, selectedIds: drag.selectedIds, mailbox, folderName })
    },
  })

  const confirmDrop = () => {
    if (!pendingDrop) return
    const { ids, selectedIds, mailbox } = pendingDrop
    setPendingDrop(null)
    void useMail
      .getState()
      .moveTo(ids, mailbox.id)
      .then(() => {
        // afterMove 清空勾选：恢复未移动的其它账户/行
        for (const id of selectedIds) {
          if (!ids.includes(id)) useMail.getState().toggleCheck(id)
        }
        toast.success(t(locale, 'toast.moved'))
      })
      .catch((error) =>
        toast.error(
          t(locale, 'toast.moveFailed', {
            message: error instanceof Error ? error.message : String(error),
          }),
        ),
      )
  }

  const LABEL_COLORS = ['#3584e4', '#22a06b', '#f5b301', '#f59e0b', '#8b5cf6', '#d946ef', '#ff5b4d', '#64748b']

  /** 该账户能否新建文件夹：以引擎下发的 canCreateChildren 为准（Graph 纯后台账户自建文件夹已支持） */
  const canCreateFolderIn = (accountId: number): boolean => {
    if (!isAppOnlyAccount(accounts.find((item) => item.id === accountId))) return true
    return mailboxes.some((box) => box.accountId === accountId && box.canCreateChildren === true)
  }

  const accountForNewFolder = (): number => {
    if (scope.accountId) return scope.accountId
    if (scope.mailboxId) {
      const box = mailboxes.find((item) => item.id === scope.mailboxId)
      if (box) return box.accountId
    }
    // 没有明确账户时优先挑一个能建文件夹的
    return (visibleAccounts.find((item) => canCreateFolderIn(item.id)) ?? visibleAccounts[0])?.id ?? 0
  }

  const submitLabel = async () => {
    if (!labelDraft || !labelDraft.name.trim()) return
    try {
      await useMail.getState().saveLabel({
        id: labelDraft.id,
        name: labelDraft.name.trim(),
        color: labelDraft.color,
      })
      toast.success(t(locale, 'toast.labelSaved'))
      setLabelDraft(null)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    }
  }

  /** 设置 Gmail 标签的列表可见性；保留当前名称/颜色（上游 #253） */
  const saveLabelVisibility = async (id: number, listVisibility: 'show' | 'showIfUnread' | 'hide') => {
    const label = labels.find((item) => item.id === id)
    if (!label) return
    try {
      await useMail.getState().saveLabel({
        id: label.id,
        name: label.name,
        color: label.color,
        listVisibility,
      })
      toast.success(t(locale, 'toast.labelSaved'))
    } catch (error) {
      // 非 Gmail 标签后端可能拒绝：沿用统一 toast 错误，菜单保持可用
      toast.error(error instanceof Error ? error.message : String(error))
    }
  }

  const submitFolder = async () => {
    if (!folderDraft || !folderDraft.name.trim()) return
    try {
      if (folderDraft.mode === 'create') {
        await api.createFolder({
          accountId: folderDraft.accountId,
          name: folderDraft.name.trim(),
        })
        toast.success(t(locale, 'toast.folderCreated'))
      } else if (folderDraft.mailboxId) {
        await api.renameFolder(folderDraft.mailboxId, folderDraft.name.trim())
        toast.success(t(locale, 'toast.folderRenamed'))
      }
      setFolderDraft(null)
      await useMail.getState().reloadMeta()
      await useMail.getState().loadList(true)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    }
  }

  const submitSearch = async () => {
    if (!searchDraft || !searchDraft.name.trim()) return
    try {
      await useMail.getState().saveSearch({
        id: searchDraft.id,
        name: searchDraft.name.trim(),
        query: searchDraft.query,
      })
      toast.success(t(locale, 'toast.searchSaved'))
      setSearchDraft(null)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    }
  }

  const deleteTarget = async (menu: NonNullable<typeof contextMenu>) => {
    try {
      if (menu.kind === 'saved') {
        await useMail.getState().deleteSavedSearch(menu.id)
        toast.success(t(locale, 'toast.searchDeleted'))
      } else if (menu.kind === 'label') {
        await useMail.getState().deleteLabel(menu.id)
        toast.success(t(locale, 'toast.labelDeleted'))
      } else {
        await api.deleteFolder(menu.id)
        toast.success(t(locale, 'toast.folderDeleted'))
        await useMail.getState().reloadMeta()
        await useMail.getState().loadList(true)
      }
      setContextMenu(null)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    }
  }

  // Profile 只过滤「侧栏里显示哪些账户」；过滤后为空时仍回退到全部，避免侧栏空白
  const allowed = profileAccountIds(profile)
  const filtered = allowed ? accounts.filter((account) => allowed.includes(account.id)) : accounts
  const visibleAccounts = filtered.length ? filtered : accounts
  const profileName = profile?.name || t(locale, 'profile.default')
  const newFolderAccountId = accountForNewFolder()
  const newFolderBlocked = newFolderAccountId > 0 && !canCreateFolderIn(newFolderAccountId)

  /** 标签列表可见性：缺省 show（非 Gmail 标签后端恒为 show） */
  const labelVisibility = (label: (typeof labels)[number]): 'show' | 'showIfUnread' | 'hide' =>
    label.listVisibility ?? 'show'
  /** 每标签未读数：bootstrap counts.labels；旧后端缺失时按 undefined 处理 */
  const labelUnread = (labelId: number): number | undefined => counts.labels?.[String(labelId)]
  /** 是否直接显示在标签列表：show 恒显示；showIfUnread 仅在确有未读计数时显示 */
  const labelListed = (label: (typeof labels)[number]): boolean => {
    const visibility = labelVisibility(label)
    if (visibility === 'show') return true
    if (visibility !== 'showIfUnread') return false
    const unread = labelUnread(label.id)
    return unread !== undefined && unread > 0
  }

  const userLabels = labels.filter((label) => !label.isAuto)
  const listedLabels = userLabels.filter(labelListed)
  const moreLabels = userLabels.filter((label) => !labelListed(label))
  const moreOpen = labelsMoreOpen

  // 当前选中的标签若被隐藏，自动展开一次「更多」，保证选中态可见；之后仍可手动折叠
  useEffect(() => {
    if (moreLabels.some((label) => sameScope(scope, { kind: 'label', labelId: label.id }))) {
      setLabelsMoreOpen(true)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope, labels])

  /** 标签行（可见标签与「更多」分组共用；选择/过滤行为保持不变） */
  const renderLabelRow = (label: (typeof labels)[number]) => (
    <button
      key={label.id}
      className={`nav-row ${sameScope(scope, { kind: 'label', labelId: label.id }) ? 'active' : ''}`}
      data-role="folder"
      onClick={() => setScope({ kind: 'label', labelId: label.id })}
      onContextMenu={(event) => {
        event.preventDefault()
        setContextMenu({
          kind: 'label',
          id: label.id,
          name: label.name,
          x: event.clientX,
          y: event.clientY,
          canRename: !label.isAuto,
          canDelete: !label.isAuto,
        })
      }}
    >
      <span className="nav-icon" style={{ color: label.color }}>
        <Tag size={15} />
      </span>
      <span className="nav-text">{label.name}</span>
      {label.isAuto && <span className="nav-auto">A</span>}
    </button>
  )

  return (
    <aside className="sidebar">
      <div className="sidebar-top">
        <button className="compose-btn" onClick={() => openNewMessage()}>
          <PenLine size={16} />
          <span>{t(locale, 'action.compose')}</span>
        </button>
        <label className="folder-search">
          <Search size={14} />
          <input
            value={folderQuery}
            onChange={(event) => setFolderQuery(event.target.value)}
            placeholder={t(locale, 'nav.searchFolders')}
            aria-label={t(locale, 'nav.searchFolders')}
          />
          {folderQuery && (
            <button
              className="folder-search-clear"
              onClick={() => setFolderQuery('')}
              title={t(locale, 'nav.clearSearch')}
              type="button"
            >
              <X size={12} />
            </button>
          )}
        </label>
      </div>

      <div className="side-scroll">
        {favoritesVisible && (
          <>
        <div className="side-label">{t(locale, 'nav.favorites')}</div>
        <button
          className={`nav-row ${sameScope(scope, { kind: 'all-inbox' }) ? 'active' : ''}`}
          data-role="inbox"
          onClick={() => setScope({ kind: 'all-inbox' })}
        >
          <span className="nav-icon">
            <Inbox size={16} />
          </span>
          <span className="nav-text">{t(locale, 'nav.allInbox')}</span>
          {counts.inboxUnread > 0 && <span className="nav-count">{counts.inboxUnread}</span>}
        </button>
        <button
          className={`nav-row ${sameScope(scope, { kind: 'starred' }) ? 'active' : ''}`}
          data-role="starred"
          onClick={() => setScope({ kind: 'starred' })}
        >
          <span className="nav-icon">
            <Star size={16} />
          </span>
          <span className="nav-text">{t(locale, 'nav.starred')}</span>
          {counts.starred > 0 && <span className="nav-count">{counts.starred}</span>}
        </button>
        <button
          className={`nav-row ${sameScope(scope, { kind: 'outbox' }) ? 'active' : ''}`}
          data-role="scheduled"
          onClick={() => setScope({ kind: 'outbox' })}
        >
          <span className="nav-icon">
            <Clock3 size={16} />
          </span>
          <span className="nav-text">{t(locale, 'nav.outbox')}</span>
          {counts.outbox > 0 && <span className="nav-count">{counts.outbox}</span>}
        </button>
        <button
          className={`nav-row ${sameScope(scope, { kind: 'drafts' }) ? 'active' : ''}`}
          data-role="drafts"
          onClick={() => setScope({ kind: 'drafts' })}
        >
          <span className="nav-icon">
            <FileText size={16} />
          </span>
          <span className="nav-text">{t(locale, 'nav.drafts')}</span>
          {counts.drafts > 0 && <span className="nav-count">{counts.drafts}</span>}
        </button>
          </>
        )}

        {(savedSearches.length > 0 || mailQuery.trim()) && (
          <>
            <div className="side-label">
              <span>{t(locale, 'nav.savedSearches')}</span>
              <button
                className="side-label-action"
                title={t(locale, 'search.save')}
                onClick={() => {
                  if (!mailQuery.trim()) return
                  setSearchDraft({ name: '', query: mailQuery.trim() })
                }}
              >
                <Plus size={12} />
              </button>
            </div>
            {savedSearches.map((search) => (
              <button
                key={search.id}
                className={`nav-row ${mailQuery === search.query ? 'active' : ''}`}
                data-role="saved"
                onClick={() => useMail.getState().runSavedSearch(search)}
                onContextMenu={(event) => {
                  event.preventDefault()
                  setContextMenu({
                    kind: 'saved',
                    id: search.id,
                    name: search.name,
                    x: event.clientX,
                    y: event.clientY,
                    canRename: true,
                    canDelete: true,
                  })
                }}
              >
                <span className="nav-icon">
                  <Search size={15} />
                </span>
                <span className="nav-text">{search.name}</span>
                {(savedCounts[String(search.id)] ?? 0) > 0 && (
                  <span
                    className="nav-count saved-count"
                    title={t(locale, 'search.savedCounts.label', { count: savedCounts[String(search.id)] })}
                  >
                    {savedCounts[String(search.id)]}
                  </span>
                )}
              </button>
            ))}
          </>
        )}

        {/* B0 插槽：后续批次在 extraNavSections 注册侧栏区块，不直接改本文件 */}
        {[...extraNavSections, ...viewsNavSections].map((section) => (
              <Fragment key={section.id}>{section.render()}</Fragment>
            ))}

        {userLabels.length > 0 && (
          <>
            <div className="side-label">
              <span>{t(locale, 'nav.labels')}</span>
              <button
                className="side-label-action"
                title={t(locale, 'label.new')}
                onClick={() => setLabelDraft({ name: '', color: LABEL_COLORS[0] })}
              >
                <Plus size={12} />
              </button>
            </div>
            {listedLabels.map(renderLabelRow)}
            {moreLabels.length > 0 && (
              <>
                <button
                  className="nav-row label-more-row"
                  data-role="more"
                  aria-expanded={moreOpen}
                  title={t(locale, 'label.more')}
                  onClick={() => setLabelsMoreOpen((open) => !open)}
                >
                  <span className="nav-icon">
                    {moreOpen ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
                  </span>
                  <span className="nav-text">{t(locale, 'label.more')}</span>
                  <span className="nav-count">{moreLabels.length}</span>
                </button>
                {moreOpen && moreLabels.map(renderLabelRow)}
              </>
            )}
          </>
        )}

        {labels.some((label) => label.isAuto) && (
          <>
            <div className="side-label">
              <span>{t(locale, 'nav.categories')}</span>
            </div>
            {labels.filter((label) => label.isAuto).map((label) => (
              <button
                key={label.id}
                className={`nav-row ${sameScope(scope, { kind: 'label', labelId: label.id }) ? 'active' : ''}`}
                data-role="folder"
                onClick={() => setScope({ kind: 'label', labelId: label.id })}
              >
                <span className="nav-icon" style={{ color: label.color }}>
                  <Tag size={15} />
                </span>
                <span className="nav-text">{label.name}</span>
              </button>
            ))}
          </>
        )}

        <div className="side-label">
          <span>{t(locale, 'nav.accounts')}</span>
          {/* W5-A：Profile 切换器。注：徽标计数（counts.*）保持全量口径，
              不随 Profile 收窄——切换只过滤列表与侧栏账户分组。 */}
          <div className="profile-switch" ref={profileSwitchRef} data-role="profile-switch">
            <button
              className="profile-switch-btn"
              data-role="profile-current"
              title={t(locale, 'profile.switcher')}
              onClick={() => setProfileOpen((open) => !open)}
            >
              <span className="side-label-note" title={profileName}>
                {profileName}
              </span>
              <ChevronDown size={12} />
            </button>
            {profileOpen && (
              <div className="profile-switch-menu" data-role="profile-menu" role="listbox">
                {profiles.map((item, index) => {
                  const active = item.id === (profile?.id ?? DEFAULT_PROFILE_ID)
                  const label =
                    item.name ||
                    t(locale, item.id === DEFAULT_PROFILE_ID ? 'profile.default' : 'profile.defaultName', {
                      index: index + 1,
                    })
                  return (
                    <button
                      key={item.id}
                      className={`profile-switch-item ${active ? 'active' : ''}`}
                      data-role="profile-option"
                      role="option"
                      aria-selected={active}
                      onClick={() => {
                        setProfile(item.id)
                        setProfileOpen(false)
                      }}
                    >
                      <span className="profile-dot" style={{ background: item.color }} />
                      <span className="grow">{label}</span>
                      <span className="profile-count">
                        {item.accountIds.length
                          ? t(locale, 'profile.count', { count: item.accountIds.length })
                          : t(locale, 'profile.allAccounts')}
                      </span>
                    </button>
                  )
                })}
              </div>
            )}
          </div>
        </div>
        {visibleAccounts.map((account) => {
          const own = mailboxes
            .filter((mailbox) => mailbox.accountId === account.id)
            .sort((left, right) => {
              const leftIndex = ROLE_ORDER.indexOf(left.role)
              const rightIndex = ROLE_ORDER.indexOf(right.role)
              return (
                (leftIndex < 0 ? 99 : leftIndex) - (rightIndex < 0 ? 99 : rightIndex) ||
                left.sortOrder - right.sortOrder
              )
            })
          const accountHit =
            matches(account.displayName || account.email) || matches(account.email)
          if (query && !accountHit && !own.some(folderHit)) return null
          const extras = own.filter(
            (mailbox) =>
              !ROLE_ORDER.includes(mailbox.role) && mailbox.selectable && (accountHit || folderHit(mailbox)),
          )
          const accountScope: Scope = { kind: 'account', accountId: account.id }
          return (
            <div
              className="acct"
              key={account.id}
              style={{ '--acct-color': account.color } as CSSProperties}
            >
              <button
                className={`acct-head ${sameScope(scope, accountScope) ? 'active' : ''}`}
                onClick={() => setScope(accountScope)}
                title={account.email}
              >
                <span className="acct-avatar" style={{ background: account.color }}>
                  {initials(account.displayName || account.email, account.email)}
                </span>
                <span className="acct-meta">
                  <span className="acct-name">
                    {account.displayName || account.email.split('@')[0]}
                    {/* W4-D：账户颜色圆点徽标（account/color 的可视化） */}
                    <span
                      className="acct-color-dot"
                      data-test={`sidebar-acct-color-${account.id}`}
                      title={account.color}
                      style={{
                        display: 'inline-block',
                        width: 8,
                        height: 8,
                        borderRadius: '50%',
                        background: account.color || 'var(--accent)',
                        marginLeft: 6,
                        flex: 'none',
                      }}
                    />
                  </span>
                  <span className="acct-mail">{account.email}</span>
                </span>
                {account.lastError && (
                  <span className="acct-badge" title={account.lastError}>
                    <ShieldAlert size={12} />
                  </span>
                )}
              </button>
              {own
                .filter((mailbox) => ROLE_ORDER.includes(mailbox.role) && (accountHit || folderHit(mailbox)))
                .map((mailbox) => {
                  const Icon = ROLE_ICONS[mailbox.role] ?? Folder
                  const active = sameScope(scope, { kind: 'mailbox', mailboxId: mailbox.id })
                  const unread = mailbox.unread
                  // 同一角色可能对上多个真实文件夹（如「垃圾邮件」和「广告邮件」都判为 junk）：
                  // 第一个仍用角色名，后面重复的用服务器上的名字区分
                  const sameRole = own.filter((item) => item.role === mailbox.role)
                  const duplicated = sameRole.findIndex((item) => item.id === mailbox.id) > 0
                  const displayName = duplicated
                    ? mailbox.name
                    : ROLE_KEYS[mailbox.role]
                      ? t(locale, ROLE_KEYS[mailbox.role])
                      : mailbox.name
                  return (
                    <button
                      key={mailbox.id}
                      className={`nav-row ${active ? 'active' : ''} ${dropFolderId === mailbox.id ? 'drop-target' : ''}`}
                      data-role={mailbox.role}
                      {...folderDropProps(mailbox, displayName)}
                      onClick={() => setScope({ kind: 'mailbox', mailboxId: mailbox.id, accountId: account.id })}
                      onContextMenu={(event) => {
                        event.preventDefault()
                        setContextMenu({
                          kind: 'folder',
                          id: mailbox.id,
                          name: mailbox.name,
                          x: event.clientX,
                          y: event.clientY,
                          canRename: mailbox.canRename ?? mailbox.role === 'custom',
                          canDelete: mailbox.canDelete ?? mailbox.role === 'custom',
                        })
                      }}
                    >
                      <span className="nav-icon">
                        <Icon size={15} />
                      </span>
                      <span className="nav-text">{displayName}</span>
                      {dropFolderId === mailbox.id ? (
                        <span className="nav-drop-hint">{t(locale, 'dnd.releaseToMove')}</span>
                      ) : (
                        unread > 0 && <span className="nav-count">{unread}</span>
                      )}
                    </button>
                  )
                })}
              {extras.map((mailbox) => {
                const active = sameScope(scope, { kind: 'mailbox', mailboxId: mailbox.id })
                return (
                  <button
                    key={mailbox.id}
                    className={`nav-row ${active ? 'active' : ''} ${dropFolderId === mailbox.id ? 'drop-target' : ''}`}
                    data-role="folder"
                    {...folderDropProps(mailbox)}
                    onClick={() => setScope({ kind: 'mailbox', mailboxId: mailbox.id, accountId: account.id })}
                    onContextMenu={(event) => {
                      event.preventDefault()
                      setContextMenu({
                        kind: 'folder',
                        id: mailbox.id,
                        name: mailbox.name,
                        x: event.clientX,
                        y: event.clientY,
                        canRename: mailbox.canRename ?? true,
                        canDelete: mailbox.canDelete ?? true,
                      })
                    }}
                    title={mailbox.name}
                  >
                    <span className="nav-icon">
                      <Folder size={15} />
                    </span>
                    <span className="nav-text">{mailbox.name}</span>
                    {dropFolderId === mailbox.id ? (
                      <span className="nav-drop-hint">{t(locale, 'dnd.releaseToMove')}</span>
                    ) : (
                      mailbox.unread > 0 && <span className="nav-count">{mailbox.unread}</span>
                    )}
                  </button>
                )
              })}
            </div>
          )
        })}

        <button
          className="nav-row"
          style={{ marginTop: 4, ...(newFolderBlocked ? { opacity: 0.5, cursor: 'not-allowed' } : {}) }}
          data-test="nav-new-folder"
          disabled={newFolderBlocked}
          title={newFolderBlocked ? t(locale, 'folder.newUnavailable') : undefined}
          onClick={() => {
            const accountId = accountForNewFolder()
            if (!accountId || !canCreateFolderIn(accountId)) return
            setFolderDraft({ mode: 'create', accountId, name: '' })
          }}
        >
          <span className="nav-icon">
            <Folder size={16} />
          </span>
          <span className="nav-text">{t(locale, 'folder.new')}</span>
        </button>

        <button className="nav-row" style={{ marginTop: 2 }} onClick={() => openDialog('wizard')}>
          <span className="nav-icon">
            <Plus size={16} />
          </span>
          <span className="nav-text">{t(locale, 'nav.addAccount')}</span>
        </button>
      </div>

      <div className="side-foot">
        <span className={`sync-dot ${syncing ? 'busy' : accounts.length ? 'live' : ''}`} />
        <span className="grow">
          {syncing ? t(locale, 'action.sync') : accounts.length ? accountHint(accounts, locale) : t(locale, 'app.noAccountTitle')}
        </span>
        <button
          className="icon-btn"
          title={t(locale, workspaceMode === 'full' ? 'workspace.toggleMinimal' : 'workspace.toggleFull')}
          onClick={toggleWorkspaceMode}
          style={{ width: 26, height: 26 }}
        >
          <LayoutPanelLeft size={14} />
        </button>
        <button
          className="icon-btn"
          title={t(locale, 'action.settings')}
          onClick={() => openDialog('settings')}
          style={{ width: 26, height: 26 }}
        >
          <Settings2 size={14} />
        </button>
        <button
          className="icon-btn"
          title={t(locale, 'misc.help')}
          onClick={() => openDialog('shortcuts')}
          style={{ width: 26, height: 26 }}
        >
          <span style={{ fontSize: 12, fontWeight: 700 }}>?</span>
        </button>
      </div>

      {contextMenu && (
        <>
          <div className="context-scrim" onClick={() => setContextMenu(null)} />
          <div
            className="menu context-menu"
            style={{
              left: Math.min(contextMenu.x, window.innerWidth - 200),
              top: Math.min(contextMenu.y, window.innerHeight - 240),
            }}
          >
            {contextMenu.kind === 'folder' && (
              <>
                <button
                  onClick={async () => {
                    const folderId = contextMenu.id
                    setContextMenu(null)
                    try {
                      const { updated } = await api.markAllRead({ folderId, view: 'all' })
                      await useMail.getState().reloadMeta()
                      await useMail.getState().loadList(true)
                      toast.success(t(locale, 'list.markAllReadDone', { count: updated }))
                    } catch (error) {
                      toast.error(error instanceof Error ? error.message : String(error))
                    }
                  }}
                >
                  <MailOpen size={14} />
                  {t(locale, 'list.markAllRead')}
                </button>
                <button
                  onClick={() => {
                    const folderId = contextMenu.id
                    setContextMenu(null)
                    void useMail.getState().sync(folderId)
                  }}
                >
                  <RefreshCw size={14} />
                  {t(locale, 'action.syncFolder')}
                </button>
                {(contextMenu.canRename || contextMenu.canDelete) && <div className="sep" />}
              </>
            )}
            {contextMenu.canRename && (
              <button
                onClick={() => {
                  const menu = contextMenu
                  setContextMenu(null)
                  if (menu.kind === 'saved') {
                    const saved = savedSearches.find((item) => item.id === menu.id)
                    setSearchDraft({ id: menu.id, name: menu.name, query: saved?.query ?? '' })
                  } else if (menu.kind === 'label') {
                    const label = labels.find((item) => item.id === menu.id)
                    setLabelDraft({
                      id: menu.id,
                      name: menu.name,
                      color: label?.color ?? LABEL_COLORS[0],
                    })
                  } else {
                    const box = mailboxes.find((item) => item.id === menu.id)
                    setFolderDraft({
                      mode: 'rename',
                      mailboxId: menu.id,
                      accountId: box?.accountId ?? 0,
                      name: menu.name,
                    })
                  }
                }}
              >
                <Pencil size={14} />
                {t(
                  locale,
                  contextMenu.kind === 'saved'
                    ? 'search.save'
                    : contextMenu.kind === 'label'
                      ? 'label.rename'
                      : 'folder.rename',
                )}
              </button>
            )}
            {contextMenu.kind === 'saved' && (
              <>
                <button
                  onClick={() => {
                    const id = contextMenu.id
                    setContextMenu(null)
                    const index = savedSearches.findIndex((item) => item.id === id)
                    if (index > 0) {
                      void moveSavedSearch(id, index - 1).then(() => useMail.getState().loadSavedSearches())
                    }
                  }}
                >
                  <ChevronUp size={14} /> {t(locale, 'search.move.up')}
                </button>
                <button
                  onClick={() => {
                    const id = contextMenu.id
                    setContextMenu(null)
                    const index = savedSearches.findIndex((item) => item.id === id)
                    if (index >= 0 && index < savedSearches.length - 1) {
                      void moveSavedSearch(id, index + 1).then(() => useMail.getState().loadSavedSearches())
                    }
                  }}
                >
                  <ChevronDown size={14} /> {t(locale, 'search.move.down')}
                </button>
              </>
            )}
            {contextMenu.canDelete && (
              <button onClick={() => void deleteTarget(contextMenu)}>
                <Trash2 size={14} />
                {t(
                  locale,
                  contextMenu.kind === 'saved'
                    ? 'search.delete'
                    : contextMenu.kind === 'label'
                      ? 'label.delete'
                      : 'folder.delete',
                )}
              </button>
            )}
            {contextMenu.kind === 'label' &&
              (() => {
                const label = labels.find((item) => item.id === contextMenu.id)
                // 仅账户/提供商标签（Gmail）支持列表可见性；非账户标签不展示
                if (!label || label.ownerAccountId == null) return null
                const current = label.listVisibility ?? 'show'
                const choices: Array<{
                  value: 'show' | 'showIfUnread' | 'hide'
                  key: 'label.visibility.show' | 'label.visibility.showIfUnread' | 'label.visibility.hide'
                }> = [
                  { value: 'show', key: 'label.visibility.show' },
                  { value: 'showIfUnread', key: 'label.visibility.showIfUnread' },
                  { value: 'hide', key: 'label.visibility.hide' },
                ]
                return (
                  <>
                    <div className="sep" />
                    <div className="context-menu-label">{t(locale, 'label.visibility')}</div>
                    {choices.map((choice) => (
                      <button
                        key={choice.value}
                        className={choice.value === current ? 'active' : undefined}
                        onClick={() => {
                          setContextMenu(null)
                          void saveLabelVisibility(label.id, choice.value)
                        }}
                      >
                        <span className="context-menu-check">{choice.value === current && <Check size={14} />}</span>
                        {t(locale, choice.key)}
                      </button>
                    ))}
                  </>
                )
              })()}
          </div>
        </>
      )}

      {pendingDrop && (
        <div className="overlay" style={{ zIndex: 50 }} onClick={() => setPendingDrop(null)}>
          <div
            className="dialog sm"
            role="dialog"
            aria-modal="true"
            data-testid="dnd-confirm-dialog"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="dialog-head">
              <h2>{t(locale, 'dnd.confirmTitle')}</h2>
              <button className="icon-btn" onClick={() => setPendingDrop(null)}>
                <X size={16} />
              </button>
            </div>
            <div className="dialog-body">
              <p style={{ margin: 0, lineHeight: 1.6 }}>
                {t(locale, 'dnd.confirmBody', {
                  count: pendingDrop.ids.length,
                  folder: pendingDrop.folderName,
                })}
              </p>
            </div>
            <div className="dialog-foot">
              <button
                className="btn"
                data-testid="dnd-cancel"
                onClick={() => setPendingDrop(null)}
              >
                {t(locale, 'action.cancel')}
              </button>
              <button
                className="btn btn-primary"
                data-testid="dnd-confirm"
                onClick={confirmDrop}
              >
                {t(locale, 'dnd.confirmAction')}
              </button>
            </div>
          </div>
        </div>
      )}

      {labelDraft && (
        <div className="overlay" style={{ zIndex: 50 }} onClick={() => setLabelDraft(null)}>
          <div className="dialog prompt-dialog" onClick={(event) => event.stopPropagation()}>
            <div className="dialog-head">
              <h2>{t(locale, labelDraft.id ? 'label.rename' : 'label.new')}</h2>
              <button className="icon-btn" onClick={() => setLabelDraft(null)}>
                <X size={16} />
              </button>
            </div>
            <div className="dialog-body">
              <label className="prompt-field">
                <span>{t(locale, 'label.name')}</span>
                <input
                  className="input"
                  autoFocus
                  value={labelDraft.name}
                  maxLength={64}
                  onChange={(event) => setLabelDraft({ ...labelDraft, name: event.target.value })}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') void submitLabel()
                  }}
                />
              </label>
              <div className="prompt-field">
                <span>{t(locale, 'label.color')}</span>
                <div className="swatches">
                  {LABEL_COLORS.map((color) => (
                    <button
                      key={color}
                      className={`swatch ${labelDraft.color === color ? 'active' : ''}`}
                      style={{ background: color }}
                      onClick={() => setLabelDraft({ ...labelDraft, color })}
                      aria-label={color}
                    />
                  ))}
                </div>
              </div>
            </div>
            <div className="dialog-foot">
              <button className="btn" onClick={() => setLabelDraft(null)}>
                {t(locale, 'action.cancel')}
              </button>
              <button className="btn btn-primary" disabled={!labelDraft.name.trim()} onClick={() => void submitLabel()}>
                {t(locale, 'action.save')}
              </button>
            </div>
          </div>
        </div>
      )}

      {searchDraft && (
        <div className="overlay" style={{ zIndex: 50 }} onClick={() => setSearchDraft(null)}>
          <div className="dialog prompt-dialog" onClick={(event) => event.stopPropagation()}>
            <div className="dialog-head">
              <h2>{t(locale, 'search.save')}</h2>
              <button className="icon-btn" onClick={() => setSearchDraft(null)}>
                <X size={16} />
              </button>
            </div>
            <div className="dialog-body">
              <label className="prompt-field">
                <span>{t(locale, 'search.name')}</span>
                <input
                  className="input"
                  autoFocus
                  value={searchDraft.name}
                  maxLength={100}
                  onChange={(event) => setSearchDraft({ ...searchDraft, name: event.target.value })}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') void submitSearch()
                  }}
                />
              </label>
              <div className="prompt-query">{searchDraft.query}</div>
            </div>
            <div className="dialog-foot">
              <button className="btn" onClick={() => setSearchDraft(null)}>
                {t(locale, 'action.cancel')}
              </button>
              <button
                className="btn btn-primary"
                disabled={!searchDraft.name.trim()}
                onClick={() => void submitSearch()}
              >
                {t(locale, 'action.save')}
              </button>
            </div>
          </div>
        </div>
      )}

      {folderDraft && (
        <div className="overlay" style={{ zIndex: 50 }} onClick={() => setFolderDraft(null)}>
          <div className="dialog prompt-dialog" onClick={(event) => event.stopPropagation()}>
            <div className="dialog-head">
              <h2>{t(locale, folderDraft.mode === 'create' ? 'folder.new' : 'folder.rename')}</h2>
              <button className="icon-btn" onClick={() => setFolderDraft(null)}>
                <X size={16} />
              </button>
            </div>
            <div className="dialog-body">
              <label className="prompt-field">
                <span>{t(locale, 'folder.name')}</span>
                <input
                  className="input"
                  autoFocus
                  value={folderDraft.name}
                  maxLength={128}
                  onChange={(event) => setFolderDraft({ ...folderDraft, name: event.target.value })}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') void submitFolder()
                  }}
                />
              </label>
            </div>
            <div className="dialog-foot">
              <button className="btn" onClick={() => setFolderDraft(null)}>
                {t(locale, 'action.cancel')}
              </button>
              <button className="btn btn-primary" disabled={!folderDraft.name.trim()} onClick={() => void submitFolder()}>
                {t(locale, 'action.save')}
              </button>
            </div>
          </div>
        </div>
      )}
    </aside>
  )
}

function accountHint(accounts: Array<{ lastSyncAt: number }>, locale: string): string {
  const latest = accounts.reduce((max, account) => Math.max(max, account.lastSyncAt), 0)
  if (!latest) return t(locale, 'app.never')
  const minutes = Math.max(0, Math.round((Date.now() - latest) / 60_000))
  if (minutes < 1) return t(locale, 'time.justNow')
  if (minutes < 60) return `${t(locale, 'app.lastSync')} · ${minutes}m`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${t(locale, 'app.lastSync')} · ${hours}h`
  return `${t(locale, 'app.lastSync')} · ${Math.round(hours / 24)}d`
}

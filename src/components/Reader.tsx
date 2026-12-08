import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { MouseEvent } from 'react'
import {
  Archive,
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Ban,
  BellOff,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  FileCode2,
  Forward,
  ImageOff,
  Inbox,
  Info,
  KeyRound,
  Loader2,
  Mail,
  MailOpen,
  MoreHorizontal,
  FolderInput,
  Paperclip,
  Printer,
  Reply,
  ReplyAll,
  Search,
  SlidersHorizontal,
  Tag,
  Trash2,
  TriangleAlert,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react'
import { toast } from 'sonner'
import type {
  Attachment,
  MessageDetail,
  MessageSummary,
  MessageTranslation,
  TranslationOffer,
  TranslationSettings,
  UnsubscribeOffer,
} from '../lib/rpc'
import { bridge } from '../lib/bridge'
import * as api from '../lib/rpc'
import { answerReadReceipt, receiptStatus } from '../lib/rpc/feedback'
import { InvitationCard } from './calendar/InvitationCard'
import type { ReceiptStatus } from '../lib/rpc/feedback'
import { t } from '../lib/i18n'
import { avatarColor, displayName, formatBytes, formatFullTime, initials } from '../lib/format'
import { applyImagePolicy, adaptForDark, hasRemoteImages, prepareMailBody } from '../lib/html'
import { useMail } from '../stores/mail'
import { useTabs } from '../stores/tabs'
import { openForward, openNewMessage, openReply, useComposer } from '../stores/composer'
import { openExternalLink } from '../lib/workbench'
import { base64ToBytes, hasHostFileSave, saveBytesToHostPath } from '../lib/fileSave'
import { READER_RECEIPT_KEY, interactionPrefs } from '../lib/interactionPrefs'
import { pickDirectory, useUI } from '../stores/ui'
import { useReaderPrefs, ZOOM_STEP } from '../stores/readerPrefs'
import { readerT } from '../lib/i18n/reader'
import { pgpDecrypt } from '../lib/rpc/pgp'
import { ContextMenu, ContextSubmenu } from './common/ContextMenu'
import {
  FlagDueBadge,
  OutlookFlagIcon,
  OutlookFlagMenuItems,
  ReaderFlagBanner,
  ToolbarFlagButton,
  applyOutlookFlag,
  formatFlagDueShort,
  resolveFlagStatus,
} from './flag/OutlookFlag'
import { extraReaderActions } from './reader/extraActions'
import { extraReaderRuleActions } from './reader/extraActions.rules'
import './ai/readerActions'
import './reader/pgp.css'
import type { ReaderAction } from './reader/extraActions'
import { FindBar } from './reader/FindBar'
import { SourceModal } from './reader/SourceModal'
import { PreviewLayer, classifyPreviewKind } from './reader/PreviewLayer'
import { BilingualBody } from './reader/BilingualBody'
import { MessageRecipients } from './reader/MessageRecipients'
import { ComposerAi } from './ai/ComposerAi'
import './reader/reader-w4.css'
import '../styles/reader-view.css'
import '../styles/appearance.css'

/* 翻译设置一次读取，多封邮件共享；失败后允许下次重试。 */
let translationSettingsPromise: Promise<{ settings: TranslationSettings }> | null = null
function loadTranslationSettingsOnce() {
  if (!translationSettingsPromise) {
    translationSettingsPromise = api.translationGetSettings().catch((error: unknown) => {
      translationSettingsPromise = null
      throw error
    })
  }
  return translationSettingsPromise
}

export function Reader() {
  const mail = useMail()
  const locale = useUI((state) => state.locale)
  const appearance = useUI((state) => state.appearance)
  const [moreOpen, setMoreOpen] = useState(false)
  const [moveOpen, setMoveOpen] = useState(false)
  const [labelMenuOpen, setLabelMenuOpen] = useState(false)
  const [unsubscribeOffer, setUnsubscribeOffer] = useState<UnsubscribeOffer | null>(null)
  const [detailsOpen, setDetailsOpen] = useState(false)
  // B7：查找条 / 缩放菜单 / 消息源码
  const [findOpen, setFindOpen] = useState(false)
  const [zoomOpen, setZoomOpen] = useState(false)
  const [sourceOpen, setSourceOpen] = useState(false)
  // W4 V05：显示选项面板
  const [displayOpen, setDisplayOpen] = useState(false)
  const [msgCtxMenu, setMsgCtxMenu] = useState<{
    x: number
    y: number
    message: MessageSummary
  } | null>(null)
  // W4 M02：多封保持打开——展开集合与各卡片的详情缓存（store 只存焦点邮件的 detail）
  const [expandedIds, setExpandedIds] = useState<Set<number>>(() => new Set())
  const detailCacheRef = useRef(new Map<number, MessageDetail>())
  // 详情缓存变化时 bump 一次触发重渲染
  const [, bumpDetailCache] = useState(0)
  const initForRef = useRef<string | null>(null)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const zoom = useReaderPrefs((state) => state.zoom)
  const zoomBy = useReaderPrefs((state) => state.zoomBy)
  const zoomReset = useReaderPrefs((state) => state.zoomReset)
  // W4 V05/M02：渲染器显示偏好（readerPrefs 持久化）
  const defaultExpand = useReaderPrefs((state) => state.defaultExpand)
  const remoteImagesPref = useReaderPrefs((state) => state.remoteImages)
  const darkHtmlPref = useReaderPrefs((state) => state.darkHtml)
  const fontSizePref = useReaderPrefs((state) => state.fontSize)
  // #544：消息显示方式（auto 跟随全局 settings.messageView）
  const messageViewPref = useReaderPrefs((state) => state.messageView)
  const setDefaultExpand = useReaderPrefs((state) => state.setDefaultExpand)
  const setRemoteImagesPref = useReaderPrefs((state) => state.setRemoteImages)
  const setDarkHtmlPref = useReaderPrefs((state) => state.setDarkHtml)
  const setFontSizePref = useReaderPrefs((state) => state.setFontSize)
  const setMessageView = useReaderPrefs((state) => state.setMessageView)
  // 纯文本等宽显示是全局设置（上游 plain_text_fixed_width）；旧引擎读不到时保持原等宽行为
  const plainTextFixedWidth = mail.settings.plainTextFixedWidth ?? true
  const thread = mail.thread
  // W4 V05：阅读字号挂 .reader-pane（medium 为默认，无类）
  const fontSizeClass = fontSizePref === 'small' ? ' w4-font-small' : fontSizePref === 'large' ? ' w4-font-large' : ''

  useEffect(() => {
    setMoreOpen(false)
    setMoveOpen(false)
    setLabelMenuOpen(false)
    setDetailsOpen(false)
    setZoomOpen(false)
    setSourceOpen(false)
    setDisplayOpen(false)
    setMsgCtxMenu(null)
    setUnsubscribeOffer(null)
  }, [thread?.threadId])

  // W4 M02：进会话按「默认展开」初始化展开集合（仅最新=store 选中那封 / 全部展开）。
  // 消息列表是 openThread 异步加载的：切换会话先清空，等 messages 就绪后初始化一次。
  const messagesReady = mail.messages.length > 0
  useEffect(() => {
    if (!thread) return
    if (!messagesReady) {
      // 会话切换瞬间（messages 被清空）：重置展开集合与详情缓存，待就绪后重建
      initForRef.current = null
      setExpandedIds(new Set())
      detailCacheRef.current = new Map()
      bumpDetailCache((v) => v + 1)
      return
    }
    if (initForRef.current === thread.threadId) return
    initForRef.current = thread.threadId
    const state = useMail.getState()
    const ids = state.messages.map((message) => message.id)
    if (!ids.length) return
    const focusId = state.activeId ?? thread.latestId
    const initial = defaultExpand === 'all' ? ids : ids.filter((id) => id === focusId)
    setExpandedIds(new Set(initial.length ? initial : [ids[ids.length - 1]]))
    if (defaultExpand !== 'all') return
    void (async () => {
      // 逐封加载详情（复用 openMessage：顺带处理已读标记），最后回到进会话时的焦点邮件
      for (const id of ids) {
        if (id === focusId) continue
        if (useMail.getState().thread?.threadId !== thread.threadId) return
        await useMail.getState().openMessage(id)
      }
      if (useMail.getState().thread?.threadId === thread.threadId) {
        await useMail.getState().openMessage(focusId)
      }
    })()
    // defaultExpand 刻意不入依赖：改偏好只影响下一次进会话
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [thread?.threadId, messagesReady])

  // W4 M02：store 加载到的详情进缓存，供非焦点的展开卡片渲染
  useEffect(() => {
    const current = mail.detail
    if (current) {
      detailCacheRef.current.set(current.id, current)
      bumpDetailCache((v) => v + 1)
    }
  }, [mail.detail])

  // W4 V05：远程图片偏好对阅读器生效——切会话/改偏好时把 mail store 的运行态对齐
  // （openThread 每次用后端 settings.remoteImages 初始化，这里以设备级偏好为准）
  useEffect(() => {
    const desired = remoteImagesPref === 'allow'
    const state = useMail.getState()
    if (state.allowImages !== desired) state.toggleImages()
  }, [thread?.threadId, remoteImagesPref])

  // 切会话时收起查找条；会话内切换消息保持打开（FindBar 按 resetKey 重搜）
  useEffect(() => {
    setFindOpen(false)
  }, [thread?.threadId])

  // B7 快捷键：Ctrl/Cmd+F 查找、Ctrl/Cmd +/-/0 缩放
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey)) return
      if (event.key === 'f' || event.key === 'F') {
        event.preventDefault()
        setFindOpen(true)
        // 已开时直接聚焦输入框；未开时等挂载后由 autoFocus 生效
        document.querySelector<HTMLInputElement>('.reader-find-input')?.focus()
      } else if (event.key === '+' || event.key === '=') {
        event.preventDefault()
        zoomBy(ZOOM_STEP)
      } else if (event.key === '-' || event.key === '_') {
        event.preventDefault()
        zoomBy(-ZOOM_STEP)
      } else if (event.key === '0') {
        event.preventDefault()
        zoomReset()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [zoomBy, zoomReset])

  // 打开「更多」时才问退订方式：只读本地邮件头，不联网。
  useEffect(() => {
    if (!moreOpen) return
    const current = useMail.getState().detail
    if (!current) return
    let alive = true
    api
      .unsubscribeOffer(current.id)
      .then(({ offer }) => {
        if (alive) setUnsubscribeOffer(offer)
      })
      .catch(() => {
        if (alive) setUnsubscribeOffer(null)
      })
    return () => {
      alive = false
    }
  }, [moreOpen])

  const copyAddressText = useCallback(
    async (text: string, successMessage: string): Promise<boolean> => {
      try {
        await copyText(text)
        toast.success(successMessage)
        return true
      } catch {
        toast.error(t(locale, 'action.copyFailed'))
        return false
      }
    },
    [locale],
  )

  if (!thread) {
    return (
      <main className={`reader-pane ${mail.settings.showAvatars ? '' : 'no-avatars'}${fontSizeClass}`}>
        <div className="placeholder">
          <div className="placeholder-inner">
            <div className="placeholder-art">
              <MailOpen size={26} />
            </div>
            <div className="placeholder-title">{t(locale, 'reader.emptyTitle')}</div>
            <div className="placeholder-desc">{t(locale, 'reader.emptyDesc')}</div>
          </div>
        </div>
      </main>
    )
  }

  const detail = mail.detail && mail.detail.id === mail.activeId ? mail.detail : null
  const ids = mail.checked.length ? mail.checked : mail.activeId ? [mail.activeId] : [thread.latestId]
  const flagIds = Array.from(new Set([...ids, thread.latestId]))
  const flaggedMsgInThread = mail.messages
    .slice()
    .reverse()
    .find((item) => resolveFlagStatus(item) !== 'notFlagged')
  const activeMsgSummary =
    mail.messages.find((item) => item.id === mail.activeId) ??
    mail.messages[mail.messages.length - 1]
  const flagSource =
    detail && resolveFlagStatus(detail) !== 'notFlagged'
      ? detail
      : flaggedMsgInThread ??
        (resolveFlagStatus(thread) !== 'notFlagged' ? thread : detail ?? activeMsgSummary ?? thread)
  const readerFlagStatus = resolveFlagStatus(flagSource)
  const readerFlagDueAt =
    flagSource?.flagDueAt ?? detail?.flagDueAt ?? activeMsgSummary?.flagDueAt ?? thread.flagDueAt ?? null
  const folderName = folderLabel(thread.mailboxRole, thread.accountId, locale)

  const accountMailboxes = mail.mailboxes.filter(
    (mailbox) => mailbox.accountId === thread.accountId && mailbox.selectable,
  )
  const junkMailbox = accountMailboxes.find((mailbox) => mailbox.role === 'junk')
  const movableFolders = accountMailboxes.filter(
    (mailbox) => mailbox.id !== thread.mailboxId && mailbox.role !== 'drafts' && mailbox.role !== 'sent',
  )

  const doExport = async () => {
    setMoreOpen(false)
    const dir = await pickDirectory('', t(locale, 'dir.title'))
    if (!dir) return
    try {
      const paths = await mail.exportEml(ids, dir)
      toast.success(t(locale, 'toast.exported', { count: paths.length }))
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    }
  }

  // W4 M02：展开/收起/导航。展开即 openMessage（store 负责详情与已读标记），
  // 焦点跟随 activeId；store 里没有 setActiveId，重复 openMessage 会重取详情，
  // 但卡片有本地缓存时渲染不受影响。
  const openInThread = (id: number) => {
    setExpandedIds((prev) => (prev.has(id) ? prev : new Set(prev).add(id)))
    void mail.openMessage(id)
  }

  const collapseMessage = (id: number) => {
    setExpandedIds((prev) => {
      if (!prev.has(id)) return prev
      const next = new Set(prev)
      next.delete(id)
      return next
    })
  }

  const scrollToMessage = (id: number) => {
    window.requestAnimationFrame(() => {
      scrollRef.current
        ?.querySelector(`[data-mid="${id}"]`)
        ?.scrollIntoView({ block: 'center', behavior: 'smooth' })
    })
  }

  // W4 M02：上一封/下一封——在会话消息间逐条移动焦点并滚动到位；目标未展开则展开
  const navStep = (delta: 1 | -1) => {
    const state = useMail.getState()
    if (!state.messages.length) return
    const order = state.messages.map((message) => message.id)
    const currentIndex = order.indexOf(state.activeId ?? order[0])
    const base = currentIndex < 0 ? 0 : currentIndex
    const target = order[Math.min(order.length - 1, Math.max(0, base + delta))]
    if (target == null) return
    openInThread(target)
    scrollToMessage(target)
  }

  // B0 插槽执行器：把 Reader 已有对象打包成 ctx 交给外部动作（extraReaderActions，当前为空）
  const runReaderAction = (action: ReaderAction) => {
    void Promise.resolve(
      action.run({
        locale,
        thread,
        message: detail,
        messageIds: ids,
        close: () => {
          mail.closeThread()
          useTabs.setState({ activeKey: '' })
        },
      }),
    ).catch((error) => {
      toast.error(error instanceof Error ? error.message : String(error))
    })
  }

  return (
    <main className={`reader-pane ${mail.settings.showAvatars ? '' : 'no-avatars'}${fontSizeClass}`}>
      <div className="reader-toolbar">
        <button
          className="icon-btn reader-close"
          onClick={() => {
            mail.closeThread()
            useTabs.setState({ activeKey: '' })
          }}
          title={t(locale, 'tab.close')}
        >
          <X size={16} />
        </button>
        <button
          className="icon-btn reader-back"
          onClick={() => {
            mail.closeThread()
            useTabs.setState({ activeKey: '' })
          }}
          title={t(locale, 'action.back')}
        >
          <ArrowLeft size={16} />
        </button>
        <span className="reader-toolbar-spacer" />

        <div className="capsule">
          <button
            className="cap-btn"
            title={t(locale, 'action.reply')}
            disabled={!detail}
            onClick={() => detail && openReply(detail)}
          >
            <Reply size={15} />
          </button>
          <button
            className="cap-btn"
            title={t(locale, 'action.replyAll')}
            disabled={!detail}
            onClick={() => detail && openReply(detail, true)}
          >
            <ReplyAll size={15} />
          </button>
          <button
            className="cap-btn"
            title={t(locale, 'action.forward')}
            disabled={!detail}
            onClick={() => detail && openForward(detail)}
          >
            <Forward size={15} />
          </button>
          <span className="cap-sep" />
          <button className="cap-btn" title={t(locale, 'action.archive')} onClick={() => void mail.archive(ids)}>
            <Archive size={15} />
          </button>
          <button className="cap-btn" title={t(locale, 'action.delete')} onClick={() => void mail.trash(ids)}>
            <Trash2 size={15} />
          </button>
          <span className="cap-sep" />
          {thread.mailboxRole === 'junk' ? (
            <button
              className="cap-btn"
              title={t(locale, 'action.notSpam')}
              onClick={() => {
                void mail
                  .notSpam(ids)
                  .then(() => toast.success(t(locale, 'undo.kind.not_spam')))
                  .catch((error) =>
                    toast.error(t(locale, 'toast.moveFailed', { message: String(error) })),
                  )
              }}
            >
              <Inbox size={15} />
            </button>
          ) : (
            <button
              className="cap-btn"
              title={t(locale, 'action.spam')}
              disabled={!junkMailbox}
              onClick={() => {
                if (!junkMailbox) return
                void mail
                  .moveTo(ids, junkMailbox.id)
                  .then(() => toast.success(t(locale, 'toast.spam')))
                  .catch((error) =>
                    toast.error(t(locale, 'toast.moveFailed', { message: String(error) })),
                  )
              }}
            >
              <TriangleAlert size={15} />
            </button>
          )}
          <div style={{ position: 'relative' }}>
            <button
              className={`cap-btn ${moveOpen ? 'active' : ''}`}
              title={t(locale, 'action.move')}
              disabled={!movableFolders.length}
              onClick={() => setMoveOpen(!moveOpen)}
            >
              <FolderInput size={15} />
            </button>
            {moveOpen && (
              <>
                <div
                  style={{ position: 'fixed', inset: 0, zIndex: 30 }}
                  onClick={() => setMoveOpen(false)}
                />
                <div className="menu" style={{ right: 0, top: 36, maxHeight: 320, overflowY: 'auto' }}>
                  {movableFolders.map((mailbox) => (
                    <button
                      key={mailbox.id}
                      onClick={() => {
                        setMoveOpen(false)
                        void mail
                          .moveTo(ids, mailbox.id)
                          .then(() => toast.success(t(locale, 'toast.moved')))
                          .catch((error) =>
                            toast.error(t(locale, 'toast.moveFailed', { message: String(error) })),
                          )
                      }}
                    >
                      <FolderInput size={14} />
                      {mailboxName(mailbox, locale)}
                    </button>
                  ))}
                </div>
              </>
            )}
          </div>
          <div style={{ position: 'relative' }}>
            <button
              className={`cap-btn ${thread.labelIds?.length ? 'active' : ''}`}
              title={t(locale, 'nav.labels')}
              onClick={() => setLabelMenuOpen(!labelMenuOpen)}
            >
              <Tag size={15} />
            </button>
            {labelMenuOpen && (
              <>
                <div
                  style={{ position: 'fixed', inset: 0, zIndex: 30 }}
                  onClick={() => setLabelMenuOpen(false)}
                />
                <div className="menu" style={{ right: 0, top: 36, maxHeight: 320, overflowY: 'auto' }}>
                  {mail.labels.length === 0 && (
                    <div className="menu-empty">{t(locale, 'nav.labels')}</div>
                  )}
                  {mail.labels.map((label) => {
                    const assigned = thread.labelIds?.includes(label.id)
                    return (
                      <button
                        key={label.id}
                        onClick={() => {
                          setLabelMenuOpen(false)
                          void mail.assignLabel([Number(thread.threadId)], label.id, !assigned)
                        }}
                      >
                        <span className="reader-label-dot" style={{ background: label.color }} />
                        <span className="grow">{label.name}</span>
                        {assigned && <Check size={14} />}
                      </button>
                    )
                  })}
                </div>
              </>
            )}
          </div>

          {/* B7：查找 / 缩放 / 打印；W4 M02 逐条导航与 V05 显示选项 */}
          <button
            className={`icon-btn reader-find-toggle ${findOpen ? 'on' : ''}`}
            title={t(locale, 'reader.find')}
            onClick={() => setFindOpen(!findOpen)}
          >
            <Search size={16} />
          </button>
          <button
            className="icon-btn reader-nav-prev"
            title={readerT(locale, 'reader.w4.prevMessage')}
            aria-label={readerT(locale, 'reader.w4.prevMessage')}
            disabled={mail.messages.length < 2}
            onClick={() => navStep(-1)}
          >
            <ArrowUp size={16} />
          </button>
          <button
            className="icon-btn reader-nav-next"
            title={readerT(locale, 'reader.w4.nextMessage')}
            aria-label={readerT(locale, 'reader.w4.nextMessage')}
            disabled={mail.messages.length < 2}
            onClick={() => navStep(1)}
          >
            <ArrowDown size={16} />
          </button>
          <div style={{ position: 'relative' }}>
            <button
              className={`icon-btn reader-display-toggle ${displayOpen ? 'on' : ''}`}
              title={readerT(locale, 'reader.w4.displayOptions')}
              aria-label={readerT(locale, 'reader.w4.displayOptions')}
              aria-expanded={displayOpen}
              onClick={() => setDisplayOpen(!displayOpen)}
            >
              <SlidersHorizontal size={16} />
            </button>
            {displayOpen && (
              <>
                <div
                  style={{ position: 'fixed', inset: 0, zIndex: 30 }}
                  onClick={() => setDisplayOpen(false)}
                />
                <div className="menu reader-w4-menu" style={{ right: 0, top: 36 }}>
                  <div className="reader-w4-menu-title">{readerT(locale, 'reader.w4.remoteImages')}</div>
                  <div className="reader-w4-seg">
                    <button
                      className={mail.allowImages ? 'on' : ''}
                      onClick={() => {
                        setRemoteImagesPref('allow')
                        if (!mail.allowImages) mail.toggleImages()
                      }}
                    >
                      {readerT(locale, 'reader.w4.remoteAllow')}
                    </button>
                    <button
                      className={!mail.allowImages ? 'on' : ''}
                      onClick={() => {
                        setRemoteImagesPref('block')
                        if (mail.allowImages) mail.toggleImages()
                      }}
                    >
                      {readerT(locale, 'reader.w4.remoteBlock')}
                    </button>
                  </div>
                  <div className="reader-w4-menu-title">{readerT(locale, 'reader.w4.darkHtml')}</div>
                  <div className="reader-w4-seg">
                    {(['auto', 'force', 'off'] as const).map((mode) => (
                      <button
                        key={mode}
                        className={darkHtmlPref === mode ? 'on' : ''}
                        onClick={() => setDarkHtmlPref(mode)}
                      >
                        {readerT(
                          locale,
                          mode === 'auto'
                            ? 'reader.w4.darkAuto'
                            : mode === 'force'
                              ? 'reader.w4.darkForce'
                              : 'reader.w4.darkOff',
                        )}
                      </button>
                    ))}
                  </div>
                  <div className="reader-w4-menu-title">{readerT(locale, 'reader.w4.fontSize')}</div>
                  <div className="reader-w4-seg">
                    {(['small', 'medium', 'large'] as const).map((size) => (
                      <button
                        key={size}
                        className={fontSizePref === size ? 'on' : ''}
                        onClick={() => setFontSizePref(size)}
                      >
                        {readerT(
                          locale,
                          size === 'small'
                            ? 'reader.w4.fontSmall'
                            : size === 'medium'
                              ? 'reader.w4.fontMedium'
                              : 'reader.w4.fontLarge',
                        )}
                      </button>
                    ))}
                  </div>
                  <div className="reader-w4-menu-title">{readerT(locale, 'reader.view.label')}</div>
                  <div className="reader-w4-seg reader-view-seg">
                    {(['auto', 'original', 'reader', 'plainText'] as const).map((mode) => (
                      <button
                        key={mode}
                        className={messageViewPref === mode ? 'on' : ''}
                        onClick={() => setMessageView(mode)}
                      >
                        {readerT(
                          locale,
                          mode === 'auto'
                            ? 'reader.view.auto'
                            : mode === 'original'
                              ? 'reader.view.original'
                              : mode === 'reader'
                                ? 'reader.view.reader'
                                : 'reader.view.plainText',
                        )}
                      </button>
                    ))}
                  </div>
                  <button
                    className="reader-w4-row"
                    onClick={() => {
                      void mail.saveSettings({ plainTextFixedWidth: !plainTextFixedWidth }).catch((error) => {
                        toast.error(
                          t(locale, 'settings.saveFailed', {
                            message: error instanceof Error ? error.message : String(error),
                          }),
                        )
                      })
                    }}
                  >
                    <span className="grow">{readerT(locale, 'reader.view.fixedWidth')}</span>
                    {plainTextFixedWidth && <Check size={14} />}
                  </button>
                  <div className="reader-w4-menu-title">{readerT(locale, 'reader.w4.defaultExpand')}</div>
                  <div className="reader-w4-seg">
                    <button
                      className={defaultExpand === 'latest' ? 'on' : ''}
                      onClick={() => setDefaultExpand('latest')}
                    >
                      {readerT(locale, 'reader.w4.expandLatest')}
                    </button>
                    <button
                      className={defaultExpand === 'all' ? 'on' : ''}
                      onClick={() => setDefaultExpand('all')}
                    >
                      {readerT(locale, 'reader.w4.expandAll')}
                    </button>
                  </div>
                </div>
              </>
            )}
          </div>
          <div style={{ position: 'relative' }}>
            <button
              className={`icon-btn reader-zoom-toggle ${zoomOpen ? 'on' : ''}`}
              title={t(locale, 'reader.zoom')}
              onClick={() => setZoomOpen(!zoomOpen)}
            >
              <ZoomIn size={16} />
            </button>
            {zoomOpen && (
              <>
                <div
                  style={{ position: 'fixed', inset: 0, zIndex: 30 }}
                  onClick={() => setZoomOpen(false)}
                />
                <div className="menu" style={{ right: 0, top: 36 }}>
                  <button
                    className="reader-zoom-out"
                    onClick={() => {
                      setZoomOpen(false)
                      zoomBy(-ZOOM_STEP)
                    }}
                  >
                    <ZoomOut size={14} /> {t(locale, 'reader.zoomOut')}
                  </button>
                  <button
                    className="reader-zoom-reset"
                    onClick={() => {
                      setZoomOpen(false)
                      zoomReset()
                    }}
                  >
                    <span className="reader-zoom-value">{zoom}%</span>
                    <span style={{ color: 'var(--muted)' }}>{t(locale, 'reader.zoomReset')}</span>
                  </button>
                  <button
                    className="reader-zoom-in"
                    onClick={() => {
                      setZoomOpen(false)
                      zoomBy(ZOOM_STEP)
                    }}
                  >
                    <ZoomIn size={14} /> {t(locale, 'reader.zoomIn')}
                  </button>
                </div>
              </>
            )}
          </div>
          <button
            className="icon-btn reader-print-btn"
            title={t(locale, 'reader.print')}
            onClick={() => window.print()}
          >
            <Printer size={16} />
          </button>

        </div>

        <ToolbarFlagButton
          status={readerFlagStatus}
          dueAt={readerFlagDueAt}
          locale={locale}
          buttonTestId="reader-flag-btn"
          onQuickToggle={() => {
            const next = readerFlagStatus === 'flagged' ? 'notFlagged' : 'flagged'
            void applyOutlookFlag(mail.setMessageFlag, flagIds, locale, {
              flagStatus: next,
              threadId: thread.threadId,
            })
          }}
          onSelectPreset={(preset) => {
            void applyOutlookFlag(mail.setMessageFlag, flagIds, locale, {
              flagStatus: 'flagged',
              preset,
              threadId: thread.threadId,
            })
          }}
          onMarkComplete={() => {
            void applyOutlookFlag(mail.setMessageFlag, flagIds, locale, {
              flagStatus: 'complete',
              threadId: thread.threadId,
            })
          }}
          onClearFlag={() => {
            void applyOutlookFlag(mail.setMessageFlag, flagIds, locale, {
              flagStatus: 'notFlagged',
              threadId: thread.threadId,
            })
          }}
        />

        <div style={{ position: 'relative' }}>
          <button className="icon-btn" title={t(locale, 'action.more')} onClick={() => setMoreOpen(!moreOpen)}>
            <MoreHorizontal size={16} />
          </button>
          {moreOpen && (
            <>
              <div style={{ position: 'fixed', inset: 0, zIndex: 30 }} onClick={() => setMoreOpen(false)} />
              <div className="menu" style={{ right: 0, top: 40 }}>
                <button
                  onClick={() => {
                    setMoreOpen(false)
                    void mail.setMessageFlag(ids, { seen: false })
                    toast.success(t(locale, 'toast.markedUnread'))
                  }}
                >
                  <Mail size={14} /> {t(locale, 'action.markUnread')}
                </button>
                <button
                  onClick={() => {
                    setMoreOpen(false)
                    void mail.setMessageFlag(ids, { seen: true })
                    toast.success(t(locale, 'toast.markedRead'))
                  }}
                >
                  <MailOpen size={14} /> {t(locale, 'action.markRead')}
                </button>
                {unsubscribeOffer && (
                  <button
                    onClick={async () => {
                      setMoreOpen(false)
                      if (!detail) return
                      try {
                        const { outcome } = await api.unsubscribeRun(detail.id)
                        if (outcome.kind === 'needsBrowser') {
                          await copyText(outcome.url)
                          // W7：除复制外给一个「打开浏览器」动作按钮——退订点击链路里
                          // 调 openExternalLink（宿主 openUrl 白名单 → 弹窗 → 复制），
                          // 用户手势上下文里 window.open 通常可用。
                          toast.success(t(locale, 'toast.unsubscribeBrowser', { url: outcome.url }), {
                            action: {
                              label: t(locale, 'action.openBrowser'),
                              onClick: () => void openExternalLink(outcome.url),
                            },
                          })
                        } else {
                          toast.success(
                            t(
                              locale,
                              outcome.kind === 'mailtoSent'
                                ? 'toast.unsubscribedMailto'
                                : 'toast.unsubscribed',
                            ),
                          )
                        }
                      } catch (error) {
                        toast.error(
                          t(locale, 'toast.flagFailed', {
                            message: error instanceof Error ? error.message : String(error),
                          }),
                        )
                      }
                    }}
                  >
                    <BellOff size={14} /> {t(locale, 'action.unsubscribe')}
                  </button>
                )}
                <button
                  onClick={async () => {
                    setMoreOpen(false)
                    if (!detail) return
                    try {
                      await api.blockSender(detail.fromAddr)
                      toast.success(t(locale, 'toast.blocked', { address: detail.fromAddr }))
                    } catch (error) {
                      toast.error(
                        t(locale, 'toast.flagFailed', {
                          message: error instanceof Error ? error.message : String(error),
                        }),
                      )
                    }
                  }}
                >
                  <Ban size={14} /> {t(locale, 'action.blockSender')}
                </button>
                <div className="sep" />
                <button onClick={doExport}>
                  <Download size={14} /> {t(locale, 'action.export')}
                </button>
                <button
                  onClick={() => {
                    setMoreOpen(false)
                    setDetailsOpen(!detailsOpen)
                  }}
                >
                  <Info size={14} /> {detailsOpen ? t(locale, 'action.hideDetails') : t(locale, 'action.details')}
                </button>
                <button
                  className="reader-source-item"
                  onClick={() => {
                    setMoreOpen(false)
                    if (!detail) {
                      toast.error(t(locale, 'reader.notCached'))
                      return
                    }
                    setSourceOpen(true)
                  }}
                >
                  <FileCode2 size={14} /> {t(locale, 'reader.messageSource')}
                </button>
                {/* B0 插槽：后续批次在 extraReaderActions 注册（placement: 'more'），不直接改本文件 */}
                {[...extraReaderActions, ...extraReaderRuleActions]
                  .filter((action) => action.placement === 'more')
                  .map((action) => (
                    <button
                      key={action.id}
                      onClick={() => {
                        setMoreOpen(false)
                        runReaderAction(action)
                      }}
                    >
                      {action.icon}
                      {action.title}
                    </button>
                  ))}
              </div>
            </>
          )}
        </div>
        {/* B0 插槽：后续批次在 extraReaderActions 注册（placement: 'toolbar'），不直接改本文件 */}
        {[...extraReaderActions, ...extraReaderRuleActions]
          .filter((action) => action.placement === 'toolbar')
          .map((action) => (
            <button key={action.id} className="icon-btn" title={action.title} onClick={() => runReaderAction(action)}>
              {action.icon}
            </button>
          ))}
      </div>

      {findOpen && (
        <FindBar
          containerRef={scrollRef}
          resetKey={`${thread.threadId}:${mail.activeId}:${appearance}`}
          onClose={() => setFindOpen(false)}
        />
      )}

      <div className="reader-scroll" ref={scrollRef}>
        <div className="reader-inner" style={{ zoom: zoom / 100 }}>
          <div className="reader-title-block">
            <div className="reader-crumb">
              {thread.accountEmail} · {folderName}
              {mail.messages.length > 1 ? ` · ${t(locale, 'reader.messageCount', { count: mail.messages.length })}` : ''}
            </div>
            <h1 className="reader-subject">{thread.subject || t(locale, 'misc.noSubject')}</h1>
            {thread.labelIds?.length > 0 && (
              <div className="reader-labels">
                {mail.labels
                  .filter((label) => thread.labelIds.includes(label.id))
                  .map((label) => (
                    <span
                      key={label.id}
                      className="reader-label"
                      style={{ borderColor: label.color }}
                    >
                      <span className="reader-label-dot" style={{ background: label.color }} />
                      {label.name}
                    </span>
                  ))}
              </div>
            )}
            <ReaderFlagBanner
              status={readerFlagStatus}
              dueAt={readerFlagDueAt}
              locale={locale}
              onMarkComplete={() => {
                void applyOutlookFlag(mail.setMessageFlag, flagIds, locale, {
                  flagStatus: 'complete',
                  threadId: thread.threadId,
                })
              }}
              onClearFlag={() => {
                void applyOutlookFlag(mail.setMessageFlag, flagIds, locale, {
                  flagStatus: 'notFlagged',
                  threadId: thread.threadId,
                })
              }}
            />
          </div>
          {mail.messages.map((message) => {
            // W4 M02：展开集合决定卡片开合；焦点（activeId）只负责高亮与导航落点
            const expanded = expandedIds.has(message.id)
            const focused = message.id === mail.activeId
            const cached = detailCacheRef.current.get(message.id)
            const msgFlagStatus = resolveFlagStatus(message)
            return (
              <article
                className={`msg ${expanded ? 'open' : ''} ${focused ? 'msg-focus' : ''}`}
                key={message.id}
                data-mid={message.id}
              >
                {expanded ? (
                  <div
                    className="msg-head msg-head-open"
                    onContextMenu={(event) => {
                      event.preventDefault()
                      setMsgCtxMenu({ x: event.clientX, y: event.clientY, message })
                    }}
                  >
                    <span className="msg-avatar" style={{ background: avatarColor(message.fromAddr) }}>
                      {initials(message.fromName, message.fromAddr)}
                    </span>
                    <div className="msg-meta">
                      <div className="msg-line">
                        <span className="msg-name">
                          {displayName(message.fromName, message.fromAddr) || t(locale, 'misc.unknownSender')}
                        </span>
                        <span
                          className="msg-addr msg-addr-copy"
                          role="button"
                          tabIndex={0}
                          title={readerT(locale, 'reader.recipients.copyOne', { address: message.fromAddr })}
                          onClick={() => {
                            if (window.getSelection()?.toString()) return
                            void copyAddressText(
                              message.fromAddr,
                              readerT(locale, 'reader.recipients.copiedOne', { address: message.fromAddr }),
                            )
                          }}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter' || event.key === ' ') {
                              event.preventDefault()
                              void copyAddressText(
                                message.fromAddr,
                                readerT(locale, 'reader.recipients.copiedOne', { address: message.fromAddr }),
                              )
                            }
                          }}
                        >
                          &lt;{message.fromAddr}&gt;
                        </span>
                        {isHighImportance(message) && (
                          <span className="msg-importance" title={readerT(locale, 'reader.w4.importance')}>
                            <TriangleAlert size={11} />
                            {readerT(locale, 'reader.w4.importance')}
                          </span>
                        )}
                        <FlagDueBadge
                          status={msgFlagStatus}
                          dueAt={message.flagDueAt}
                          locale={locale}
                        />
                        <span className="msg-time">{formatFullTime(message.date, locale)}</span>
                        <button
                          type="button"
                          className="msg-collapse"
                          title={readerT(locale, 'reader.w4.collapseMessage')}
                          aria-label={readerT(locale, 'reader.w4.collapseMessage')}
                          onClick={(event) => {
                            event.stopPropagation()
                            collapseMessage(message.id)
                          }}
                        >
                          <ChevronUp size={15} />
                        </button>
                      </div>
                      <MessageRecipients
                        key={message.id}
                        toAddrs={message.toAddrs}
                        ccAddrs={message.ccAddrs}
                        locale={locale}
                        onCopy={copyAddressText}
                      />
                    </div>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="msg-head"
                    onClick={() => openInThread(message.id)}
                    onContextMenu={(event) => {
                      event.preventDefault()
                      setMsgCtxMenu({ x: event.clientX, y: event.clientY, message })
                    }}
                  >
                    <span className="msg-avatar" style={{ background: avatarColor(message.fromAddr) }}>
                      {initials(message.fromName, message.fromAddr)}
                    </span>
                    <span className="msg-meta">
                      <span className="msg-line">
                        <span className="msg-name">
                          {displayName(message.fromName, message.fromAddr) || t(locale, 'misc.unknownSender')}
                        </span>
                        <span className="msg-addr">&lt;{message.fromAddr}&gt;</span>
                        {isHighImportance(message) && (
                          <span className="msg-importance" title={readerT(locale, 'reader.w4.importance')}>
                            <TriangleAlert size={11} />
                            {readerT(locale, 'reader.w4.importance')}
                          </span>
                        )}
                        <FlagDueBadge
                          status={msgFlagStatus}
                          dueAt={message.flagDueAt}
                          locale={locale}
                        />
                        <span className="msg-time">{formatFullTime(message.date, locale)}</span>
                      </span>
                      <span className="msg-to">
                        {t(locale, 'reader.to')}: {message.toAddrs.join(', ') || '—'}
                        {message.ccAddrs.length > 0 ? ` · ${t(locale, 'reader.cc')}: ${message.ccAddrs.join(', ')}` : ''}
                      </span>
                    </span>
                    <ChevronDown size={15} style={{ color: 'var(--ink-faint)', marginTop: 8, flex: 'none' }} />
                  </button>
                )}

                {expanded ? (
                  <div className="msg-body">
                    <InvitationCard messageId={message.id} />
                    <ReceiptNotice messageId={message.id} />
                    {detailsOpen && <DetailsBlock message={message} locale={locale} />}
                    {cached && cached.id === message.id ? (
                      <MessageBody key={message.id} detail={cached} />
                    ) : detail && detail.id === message.id ? (
                      <MessageBody key={message.id} detail={detail} />
                    ) : mail.loadingDetail ? (
                      <div style={{ padding: '10px 0', color: 'var(--ink-dim)', fontSize: 13 }}>
                        <Loader2 size={14} className="spin" /> {t(locale, 'reader.loading')}
                      </div>
                    ) : (
                      <div style={{ padding: '8px 0' }}>
                        <div style={{ fontWeight: 700, fontSize: 13.5 }}>{t(locale, 'reader.notCached')}</div>
                        <div className="hint">{mail.detailError || t(locale, 'reader.notCachedDesc')}</div>
                        <button
                          className="btn btn-sm"
                          style={{ marginTop: 10 }}
                          onClick={() => openInThread(message.id)}
                        >
                          {t(locale, 'action.retry')}
                        </button>
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="msg-body collapsed">
                    <div className="msg-snippet">{message.snippet}</div>
                  </div>
                )}
              </article>
            )
          })}

          {detail && <QuickReply key={detail.threadId} detail={detail} />}
        </div>
      </div>

      {sourceOpen && detail && (
        <SourceModal
          messageId={detail.id}
          subject={thread.subject}
          onClose={() => setSourceOpen(false)}
        />
      )}

      {msgCtxMenu && (() => {
        const msg = msgCtxMenu.message
        const msgFlag = resolveFlagStatus(msg)
        const isExpanded = expandedIds.has(msg.id)
        const cachedDetail =
          detailCacheRef.current.get(msg.id) ?? (detail?.id === msg.id ? detail : null)
        const openComposeForMsg = async (mode: 'reply' | 'replyAll' | 'forward') => {
          setMsgCtxMenu(null)
          try {
            const targetDetail = cachedDetail ?? (await api.openMessage(msg.id, true))
            if (mode === 'forward') openForward(targetDetail)
            else openReply(targetDetail, mode === 'replyAll')
          } catch (error) {
            toast.error(error instanceof Error ? error.message : String(error))
          }
        }
        const flagBadge =
          msgFlag === 'complete'
            ? t(locale, 'flag.status.complete')
            : msg.flagDueAt
              ? formatFlagDueShort(msg.flagDueAt, locale)
              : msgFlag === 'flagged'
                ? t(locale, 'flag.status.flagged')
                : undefined

        return (
          <ContextMenu
            x={msgCtxMenu.x}
            y={msgCtxMenu.y}
            testId="reader-msg-context-menu"
            onClose={() => setMsgCtxMenu(null)}
          >
            <div className="ctx-quick-row">
              <button
                type="button"
                className="ctx-quick-btn"
                title={t(locale, 'action.reply')}
                onClick={() => void openComposeForMsg('reply')}
              >
                <Reply size={15} />
              </button>
              <button
                type="button"
                className="ctx-quick-btn"
                title={t(locale, 'action.replyAll')}
                onClick={() => void openComposeForMsg('replyAll')}
              >
                <ReplyAll size={15} />
              </button>
              <button
                type="button"
                className="ctx-quick-btn"
                title={t(locale, 'action.forward')}
                onClick={() => void openComposeForMsg('forward')}
              >
                <Forward size={15} />
              </button>
              <button
                type="button"
                className="ctx-quick-btn"
                title={t(locale, 'action.archive')}
                onClick={() => {
                  setMsgCtxMenu(null)
                  void mail.archive([msg.id])
                }}
              >
                <Archive size={15} />
              </button>
              <button
                type="button"
                className="ctx-quick-btn danger"
                title={t(locale, 'action.delete')}
                onClick={() => {
                  setMsgCtxMenu(null)
                  void mail.trash([msg.id])
                }}
              >
                <Trash2 size={15} />
              </button>
            </div>
            <div className="sep" />

            <button
              type="button"
              className="ctx-item"
              onClick={() => {
                setMsgCtxMenu(null)
                if (isExpanded) collapseMessage(msg.id)
                else openInThread(msg.id)
              }}
            >
              {isExpanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
              <span className="grow">
                {isExpanded
                  ? readerT(locale, 'reader.w4.collapseMessage')
                  : readerT(locale, 'reader.w4.expandLatest')}
              </span>
            </button>

            <button
              type="button"
              className="ctx-item"
              onClick={() => {
                setMsgCtxMenu(null)
                void mail
                  .setMessageFlag([msg.id], { seen: !msg.seen })
                  .then(() =>
                    toast.success(t(locale, msg.seen ? 'toast.markedUnread' : 'toast.markedRead')),
                  )
              }}
            >
              {msg.seen ? <Mail size={14} /> : <MailOpen size={14} />}
              <span className="grow">
                {t(locale, msg.seen ? 'action.markUnread' : 'action.markRead')}
              </span>
            </button>

            <ContextSubmenu
              icon={<OutlookFlagIcon status={msgFlag} size={14} />}
              label={t(locale, 'flag.title')}
              badge={flagBadge}
            >
              <OutlookFlagMenuItems
                status={msgFlag}
                dueAt={msg.flagDueAt}
                locale={locale}
                onSelectPreset={(preset) => {
                  setMsgCtxMenu(null)
                  void applyOutlookFlag(mail.setMessageFlag, [msg.id], locale, {
                    flagStatus: 'flagged',
                    preset,
                    threadId: thread.threadId,
                  })
                }}
                onMarkComplete={() => {
                  setMsgCtxMenu(null)
                  void applyOutlookFlag(mail.setMessageFlag, [msg.id], locale, {
                    flagStatus: 'complete',
                    threadId: thread.threadId,
                  })
                }}
                onClearFlag={() => {
                  setMsgCtxMenu(null)
                  void applyOutlookFlag(mail.setMessageFlag, [msg.id], locale, {
                    flagStatus: 'notFlagged',
                    threadId: thread.threadId,
                  })
                }}
              />
            </ContextSubmenu>

            <div className="sep" />
            {msg.fromAddr && (
              <button
                type="button"
                className="ctx-item"
                onClick={() => {
                  setMsgCtxMenu(null)
                  void copyAddressText(
                    msg.fromAddr,
                    readerT(locale, 'reader.recipients.copiedOne', { address: msg.fromAddr }),
                  )
                }}
              >
                <Copy size={14} />
                <span className="grow">{t(locale, 'ctx.copySender')}</span>
              </button>
            )}
            {msg.subject && (
              <button
                type="button"
                className="ctx-item"
                onClick={() => {
                  setMsgCtxMenu(null)
                  void copyAddressText(msg.subject, t(locale, 'action.copied'))
                }}
              >
                <Copy size={14} />
                <span className="grow">{t(locale, 'ctx.copySubject')}</span>
              </button>
            )}

            <div className="sep" />
            <button
              type="button"
              className="ctx-item"
              onClick={async () => {
                setMsgCtxMenu(null)
                if (mail.activeId !== msg.id) {
                  await mail.openMessage(msg.id)
                }
                setSourceOpen(true)
              }}
            >
              <FileCode2 size={14} />
              <span className="grow">{t(locale, 'reader.messageSource')}</span>
            </button>
            <button
              type="button"
              className="ctx-item"
              onClick={async () => {
                setMsgCtxMenu(null)
                const dir = await pickDirectory('', t(locale, 'dir.title'))
                if (!dir) return
                try {
                  const paths = await mail.exportEml([msg.id], dir)
                  toast.success(t(locale, 'toast.exported', { count: paths.length }))
                } catch (error) {
                  toast.error(error instanceof Error ? error.message : String(error))
                }
              }}
            >
              <Download size={14} />
              <span className="grow">{t(locale, 'action.export')}</span>
            </button>
            <button
              type="button"
              className="ctx-item"
              onClick={() => {
                setMsgCtxMenu(null)
                window.print()
              }}
            >
              <Printer size={14} />
              <span className="grow">{t(locale, 'reader.print')}</span>
            </button>
          </ContextMenu>
        )
      })()}
    </main>
  )
}

/**
 * R07：消息级重要度（后端契约 highImportance，缺失即 false——不依赖类型定义先行落地）
 */
function isHighImportance(message: MessageSummary): boolean {
  return (message as MessageSummary & { highImportance?: boolean }).highImportance === true
}

/** 颜色 token 的相对亮度是否高于阈值（浅色） */
function isLightColor(token: string): boolean {
  const value = token.trim().toLowerCase()
  if (!value) return false
  if (value === 'white') return true
  const hex = /^#([0-9a-f]{3,8})$/.exec(value)
  if (hex) {
    let digits = hex[1]
    if (digits.length === 3 || digits.length === 4) {
      digits = digits
        .slice(0, 3)
        .split('')
        .map((c) => c + c)
        .join('')
    }
    if (digits.length < 6) return false
    const r = parseInt(digits.slice(0, 2), 16)
    const g = parseInt(digits.slice(2, 4), 16)
    const b = parseInt(digits.slice(4, 6), 16)
    return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255 > 0.72
  }
  const rgb = /^rgba?\(\s*(\d{1,3})\s*[,\s]\s*(\d{1,3})\s*[,\s]\s*(\d{1,3})/.exec(value)
  if (rgb) {
    const r = Number(rgb[1])
    const g = Number(rgb[2])
    const b = Number(rgb[3])
    return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255 > 0.72
  }
  return false
}

/**
 * V03：检测正文是否带内联浅色背景（bgcolor 属性或内联 style 的 background(-color)）。
 * 只做启发式字符串扫描，不改写 DOM；命中才在深色主题套反色滤镜（auto 档）。
 */
/**
 * 邮件是否自带作者配色（任意内联 color/background 样式）。深色模式下，带
 * 作者色的邮件整封反色渲染（反转后对比度由容器强制深底深字保证）；不带
 * 作者色的纯文本邮件走主题文字。仅看前 20 个带 style 的节点，够判意图。
 */
function hasAuthoredColors(html: string): boolean {
  if (!html) return false
  const styled = html.match(/style\s*=\s*["'][^"']*/gi) || []
  let seen = 0
  for (const item of styled) {
    if (seen >= 20) break
    seen += 1
    if (/color\s*:/i.test(item)) return true
    if (/background/i.test(item)) return true
    if (/bgcolor/i.test(item)) return true
  }
  return false
}

function hasLightBackground(html: string): boolean {
  if (!html) return false
  const bgcolor = /<([a-z][^\s>]*)[^>]*\sbgcolor\s*=\s*["']?\s*([^"'\s>]+)/i.exec(html)
  if (bgcolor && isLightColor(bgcolor[2])) return true
  const background = /background(?:-color)?\s*:\s*([^;"'}!]*)/gi
  let match: RegExpExecArray | null
  while ((match = background.exec(html))) {
    // background 简写可能带 url() 等多段值；逐段看
    for (const token of match[1].split(/\s+/)) {
      if (isLightColor(token)) return true
    }
    if (isLightColor(match[1])) return true
  }
  return false
}

async function copyText(text: string): Promise<void> {
  const host = bridge()
  if (host?.copy) {
    await host.copy(text)
    return
  }
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text)
      return
    } catch {
      /* 沙箱 iframe 或非焦点态可能拒绝 clipboard API，退回 execCommand */
    }
  }
  const textarea = document.createElement('textarea')
  textarea.value = text
  textarea.setAttribute('readonly', '')
  textarea.style.position = 'fixed'
  textarea.style.opacity = '0'
  document.body.appendChild(textarea)
  textarea.select()
  const ok = document.execCommand('copy')
  textarea.remove()
  if (!ok) throw new Error('copy failed')
}

function mailboxName(mailbox: { role: string; name: string }, locale: string): string {
  const keys: Record<string, string> = {
    inbox: 'nav.inbox',
    sent: 'nav.sent',
    drafts: 'nav.drafts',
    archive: 'nav.archive',
    junk: 'nav.junk',
    trash: 'nav.trash',
  }
  return keys[mailbox.role] ? t(locale, keys[mailbox.role]) : mailbox.name
}

function folderLabel(role: string, accountId: number, locale: string): string {
  const keys: Record<string, string> = {
    inbox: 'nav.inbox',
    sent: 'nav.sent',
    drafts: 'nav.drafts',
    archive: 'nav.archive',
    junk: 'nav.junk',
    trash: 'nav.trash',
  }
  if (keys[role]) return t(locale, keys[role])
  const mailbox = useMail.getState().mailboxes.find((item) => item.accountId === accountId && item.role === role)
  return mailbox?.name ?? t(locale, 'nav.mailboxes')
}

function DetailsBlock({ message, locale }: { message: MessageSummary; locale: string }) {
  return (
    <div
      style={{
        margin: '4px 0 10px',
        padding: '10px 12px',
        borderRadius: 10,
        background: 'color-mix(in srgb, var(--ink) 4%, transparent)',
        fontSize: 12,
        color: 'var(--ink-dim)',
        display: 'grid',
        gap: 4,
        overflowWrap: 'anywhere',
      }}
    >
      <div>
        <b>{t(locale, 'reader.from')}</b> {message.fromName} &lt;{message.fromAddr}&gt;
      </div>
      <div>
        <b>{t(locale, 'reader.to')}</b> {message.toAddrs.join(', ') || '—'}
      </div>
      {message.ccAddrs.length > 0 && (
        <div>
          <b>{t(locale, 'reader.cc')}</b> {message.ccAddrs.join(', ')}
        </div>
      )}
      <div>
        <b>{t(locale, 'app.lastSync')}</b> {formatFullTime(message.date, locale)} · {formatBytes(message.size)}
      </div>
    </div>
  )
}

/* ---------------- W5-C：OpenPGP 解密 ---------------- */

const PGP_BEGIN = '-----BEGIN PGP MESSAGE-----'
const PGP_END = '-----END PGP MESSAGE-----'

/** 抽取正文里的 inline PGP 数据块（BEGIN/END 之间的完整段）；没有则 null。 */
function extractPgpBlock(text: string | null | undefined): string | null {
  if (!text) return null
  const start = text.indexOf(PGP_BEGIN)
  if (start < 0) return null
  const end = text.indexOf(PGP_END, start)
  return end >= 0 ? text.slice(start, end + PGP_END.length) : text.slice(start)
}

/** 纯文本按空行分段渲染：保留段内换行与引用符，不走 innerHTML（#544 非等宽纯文本 / 阅读模式） */
function TextBody({ text }: { text: string }) {
  const blocks = useMemo(() => {
    const normalized = text.replace(/\r\n?/g, '\n').trim()
    return normalized ? normalized.split(/\n{2,}/) : []
  }, [text])
  return (
    <div className="mail-text-prose">
      {blocks.map((block, blockIndex) => {
        const lines = block.split('\n')
        return (
          <p key={blockIndex}>
            {lines.map((line, lineIndex) => (
              <span key={lineIndex} className={line.startsWith('>') ? 'mail-text-quote' : undefined}>
                {line}
                {lineIndex < lines.length - 1 ? <br /> : null}
              </span>
            ))}
          </p>
        )
      })}
    </div>
  )
}

function MessageBody({ detail }: { detail: MessageDetail }) {
  const locale = useUI((state) => state.locale)
  const appearance = useUI((state) => state.appearance)
  const allowImages = useMail((state) => state.allowImages)
  const toggleImages = useMail((state) => state.toggleImages)
  const darkHtmlPref = useReaderPrefs((state) => state.darkHtml)
  const messageViewPref = useReaderPrefs((state) => state.messageView)
  // #544：显示方式——per-reader 覆盖优先，auto 跟随全局设置（默认 original）
  const settingsView = useMail((state) => state.settings.messageView)
  const plainTextFixedWidth = useMail((state) => state.settings.plainTextFixedWidth ?? true)
  const view = messageViewPref === 'auto' ? (settingsView ?? 'original') : messageViewPref
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const isDark = appearance === 'dark'
  // W4 V03：深色 HTML 适配——auto 检测正文内联浅背景再套反色滤镜；force 总是套；
  // off 关闭新滤镜（沿用既有的「剥离内联颜色」降级路径）。
  const darkSafe =
    isDark && darkHtmlPref !== 'off' && (darkHtmlPref === 'force' || hasLightBackground(detail.htmlBody) || hasAuthoredColors(detail.htmlBody))
  const body = useMemo(
    () => prepareMailBody(detail.htmlBody, isDark && !darkSafe),
    [detail.htmlBody, isDark, darkSafe],
  )
  const html = useMemo(
    () => (isDark && !darkSafe ? adaptForDark(body.html) : body.html),
    [body, isDark, darkSafe],
  )
  // #544：纯文本模式下有文本正文时跳过 HTML 渲染；没有文本正文则回退 HTML
  const showHtml = Boolean(html) && !(view === 'plainText' && detail.textBody)
  const remote = useMemo(() => hasRemoteImages(detail.htmlBody), [detail.htmlBody])
  const [blocked, setBlocked] = useState(0)

  /* ---------- W5-C：PGP 解密状态（口令只在内存，不持久化） ---------- */
  const pgpBlock = useMemo(
    () => extractPgpBlock(detail.textBody) ?? extractPgpBlock(detail.htmlBody),
    [detail.textBody, detail.htmlBody],
  )
  const [pgpState, setPgpState] = useState<'idle' | 'asking' | 'busy' | 'done'>('idle')
  const [pgpDecrypted, setPgpDecrypted] = useState('')
  const [pgpShowOriginal, setPgpShowOriginal] = useState(false)
  const [pgpPassInput, setPgpPassInput] = useState('')

  // 换消息时重置解密视图。
  useEffect(() => {
    setPgpState('idle')
    setPgpDecrypted('')
    setPgpShowOriginal(false)
    setPgpPassInput('')
  }, [detail.id])

  const confirmPgpDecrypt = () => {
    if (!pgpBlock || pgpState === 'busy') return
    setPgpState('busy')
    pgpDecrypt({ text: pgpBlock, passphrase: pgpPassInput || undefined })
      .then((result) => {
        setPgpDecrypted(result.decrypted)
        setPgpPassInput('')
        setPgpShowOriginal(false)
        setPgpState('done')
      })
      .catch((error) => {
        setPgpState('asking')
        toast.error(error instanceof Error ? error.message : String(error))
      })
  }

  /* ---------- 双语对照（段落对照）：原文保留，译文逐段插入 ---------- */
  const [bilingualMode, setBilingualMode] = useState<'off' | 'bilingual'>('off')
  const [translation, setTranslation] = useState<MessageTranslation | null>(null)
  const [translationLoading, setTranslationLoading] = useState(false)
  const [translationError, setTranslationError] = useState<string | null>(null)
  const [translationReady, setTranslationReady] = useState(false)
  const [translationOfferInfo, setTranslationOfferInfo] = useState<TranslationOffer | null>(null)
  const translationRunId = useRef(0)

  const runTranslation = useCallback(
    async (silent: boolean) => {
      const runId = ++translationRunId.current
      setTranslationLoading(true)
      setTranslationError(null)
      try {
        const result = await api.translationTranslate(detail.id, { locales: [locale] })
        if (runId !== translationRunId.current) return
        setTranslation(result)
        setBilingualMode('bilingual')
      } catch (error) {
        if (runId !== translationRunId.current) return
        const reason = api.isAiUnavailable(error)
        const message =
          reason === 'notConfigured'
            ? t(locale, 'translation.notConfigured')
            : reason === 'privacyOff'
              ? t(locale, 'ai.privacyOff')
              : error instanceof Error
                ? error.message
                : String(error)
        setTranslationError(message)
        setBilingualMode('off')
        // 自动翻译失败保持安静，只留内联重试；手动切换失败给 toast。
        if (!silent) toast.error(message)
      } finally {
        if (runId === translationRunId.current) setTranslationLoading(false)
      }
    },
    [detail.id, locale],
  )
  const runTranslationRef = useRef(runTranslation)
  runTranslationRef.current = runTranslation

  // 换消息：清空译文/模式，读一次翻译设置并探测语言；命中「始终翻译」则自动开始。
  useEffect(() => {
    translationRunId.current += 1
    setBilingualMode('off')
    setTranslation(null)
    setTranslationError(null)
    setTranslationLoading(false)
    setTranslationOfferInfo(null)
    let cancelled = false
    void loadTranslationSettingsOnce()
      .then(async ({ settings }) => {
        if (cancelled) return
        const configured = Boolean(settings.service)
        setTranslationReady(configured)
        if (!configured) return
        try {
          const offer = await api.translationOffer(detail.id, [locale])
          if (cancelled) return
          setTranslationOfferInfo(offer)
          if (offer.automatic) {
            setBilingualMode('bilingual')
            void runTranslationRef.current(true)
          }
        } catch {
          /* 语言探测是尽力而为；失败不影响手动翻译入口 */
        }
      })
      .catch(() => {
        if (!cancelled) setTranslationReady(false)
      })
    return () => {
      cancelled = true
      translationRunId.current += 1
    }
  }, [detail.id, locale])

  // 切回原文：同时作废进行中的翻译请求，避免结果回来后又被强制切回双语。
  const showOriginal = () => {
    translationRunId.current += 1
    setTranslationLoading(false)
    setBilingualMode('off')
  }

  const toggleBilingual = () => {
    if (bilingualMode === 'bilingual') return
    if (translation) {
      setTranslationError(null)
      setBilingualMode('bilingual')
      return
    }
    setBilingualMode('bilingual')
    void runTranslation(false)
  }

  const pgpShowingDecrypted = pgpState === 'done' && !pgpShowOriginal
  const bilingualActive = bilingualMode === 'bilingual' && translation !== null
  const showBilingualBar =
    translationReady &&
    !pgpShowingDecrypted &&
    Boolean(translationOfferInfo?.offer || bilingualMode !== 'off' || translation || translationError)

  // 邮件自带的 CSS：以 textContent 写进 <style>，不经过 HTML 解析
  useEffect(() => {
    const element = bodyRef.current
    if (!element) return
    const existing = element.querySelector<HTMLStyleElement>('style[data-mail-css]')
    if (!body.css) {
      existing?.remove()
      return
    }
    const style = existing ?? document.createElement('style')
    if (!existing) {
      style.dataset.mailCss = '1'
      element.prepend(style)
    }
    style.textContent = body.css
  }, [body.css, html, bilingualActive, translation])

  useEffect(() => {
    const element = bodyRef.current
    if (!element) return
    if (!html) {
      setBlocked(0)
      return
    }
    let alive = true
    void applyImagePolicy(element, allowImages).then((count) => {
      if (alive) setBlocked(count)
    })
    return () => {
      alive = false
    }
  }, [html, allowImages, detail.id, bilingualActive, translation])

  // UX-6：附件卡点击即下载（复用 saveAttachment 的宿主优先流程），
  // 进行中/成功/失败均有反馈；进行中由 loading toast + 卡内 spinner 承担。
  const [savingIdx, setSavingIdx] = useState<number | null>(null)

  const saveAttachment = async (file: Attachment) => {
    // W7 宿主优先保存：宿主有 saveFile 能力时，附件字节经 mail/part 取回后由
    // 宿主落盘（沙箱 iframe 里 <a download> 被静默拦截，这是宿主内唯一可靠通道）。
    // 取数失败 / 宿主拒绝 → 原样回退 DirPicker + 后端写盘流程，零回归。
    if (hasHostFileSave()) {
      try {
        const part = await api.readPart(detail.id, file.index)
        const bytes = base64ToBytes(part.dataBase64)
        const saved = await saveBytesToHostPath(file.filename || 'attachment', bytes, part.mime || file.mime || undefined)
        if (saved.status === 'host') {
          toast.success(t(locale, 'toast.savedTo', { path: saved.path ?? file.filename }))
          return
        }
        if (saved.status === null) {
          // 用户在宿主保存对话框里点了取消
          toast.info(t(locale, 'toast.saveCancelled'))
          return
        }
        /* 'fallback'：宿主调用失败 → 走原流程 */
      } catch {
        /* mail/part 取数失败（legacy 引擎等）→ 走原流程 */
      }
    }
    const dir = await pickDirectory('', t(locale, 'dir.title'))
    if (!dir) return
    try {
      const result = await api.saveAttachment({
        messageId: detail.id,
        index: file.index,
        dir,
        filename: file.filename,
      })
      toast.success(t(locale, 'toast.savedTo', { path: result.path }))
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    }
  }

  // B7 + 多格式预览：附件点击 → 可预览类型走多格式预览层（Office/PDF/图片/音视频/代码/Markdown/OFD/XMind，字节走 mail/part），
  // 未知格式保持直接下载（UX-6：带进行中/成功/失败反馈，不再“点了没反应”）。
  const [previewFile, setPreviewFile] = useState<Attachment | null>(null)
  const downloadAttachment = (file: Attachment) => {
    if (savingIdx !== null) return
    setSavingIdx(file.index)
    const loadingId = toast.loading(t(locale, 'toast.savingAttachment'))
    void saveAttachment(file)
      .catch((cause) => {
        toast.error(cause instanceof Error ? cause.message : String(cause), { id: loadingId })
      })
      .finally(() => {
        // 成功/取消路径已在 saveAttachment 内各自提示；这里只收掉 loading 态
        toast.dismiss(loadingId)
        setSavingIdx(null)
      })
  }
  const openAttachment = (file: Attachment) => {
    if (classifyPreviewKind(file.mime, file.filename) === 'none') {
      downloadAttachment(file)
      return
    }
    setPreviewFile(file)
  }

  const visible = detail.attachments.filter((file) => !file.inline)

  /**
   * 正文交互：链接永远不导航插件自身 iframe。
   * - `mailto:` 直接在撰写器里预填收件人；
   * - `http(s):` 交给宿主打开（`host.openUrl` → 弹窗 → 复制链接）；
   * - 其余点击用于「放开远程图片」的占位框。
   */
  const onClickBody = (event: MouseEvent<HTMLDivElement>) => {
    const target = event.target
    if (target instanceof Element) {
      const anchor = target.closest('a[href]')
      if (anchor) {
        const href = anchor.getAttribute('href') ?? ''
        if (/^mailto:/i.test(href)) {
          event.preventDefault()
          const address = decodeURIComponent(href.slice(7).split('?')[0])
          const key = openNewMessage(detail.accountId)
          if (address) useComposer.getState().patch(key, { to: address })
          return
        }
        if (/^https?:/i.test(href)) {
          event.preventDefault()
          void openExternalLink(href).then((result) => {
            if (result === 'copied') {
              toast.success(t(locale, 'toast.linkCopied', { url: href }))
            }
          })
          return
        }
      }
    }
    if (allowImages) return
    if (!(target instanceof HTMLImageElement)) return
    if (!target.dataset.remote) return
    if (target.closest('a')) return
    event.preventDefault()
    toggleImages()
  }

  return (
    <>
      {(remote || blocked > 0) && !allowImages && (
        <div className="remote-banner">
          <ImageOff size={14} />
          <span style={{ flex: 1 }}>{t(locale, 'reader.remoteBlocked')}</span>
          <button className="btn btn-sm" onClick={toggleImages}>
            {t(locale, 'reader.showImages')}
          </button>
        </div>
      )}

      {pgpBlock && (
        <div className="pgp-banner" data-role="pgp-banner">
          {pgpState === 'done' && !pgpShowOriginal ? (
            <>
              <KeyRound size={14} />
              <span style={{ flex: 1 }}>{t(locale, 'pgp.encryptedNotice')}</span>
              <button className="btn btn-sm" data-role="pgp-show-original" onClick={() => setPgpShowOriginal(true)}>
                {t(locale, 'pgp.showOriginal')}
              </button>
            </>
          ) : pgpState === 'done' && pgpShowOriginal ? (
            <>
              <KeyRound size={14} />
              <span style={{ flex: 1 }}>{t(locale, 'pgp.encryptedNotice')}</span>
              <button
                className="btn btn-sm"
                data-role="pgp-show-decrypted"
                onClick={() => setPgpShowOriginal(false)}
              >
                {t(locale, 'pgp.showDecrypted')}
              </button>
            </>
          ) : pgpState === 'asking' || pgpState === 'busy' ? (
            <>
              <KeyRound size={14} />
              <span style={{ flex: 1 }}>{t(locale, 'pgp.decryptPassphrase')}</span>
              <input
                type="password"
                data-role="pgp-reader-pass"
                value={pgpPassInput}
                disabled={pgpState === 'busy'}
                onChange={(event) => setPgpPassInput(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') confirmPgpDecrypt()
                }}
              />
              <button
                className="btn btn-sm"
                data-role="pgp-reader-decrypt"
                onClick={confirmPgpDecrypt}
                disabled={pgpState === 'busy'}
              >
                {pgpState === 'busy' ? t(locale, 'pgp.decrypting') : t(locale, 'pgp.decrypt')}
              </button>
            </>
          ) : (
            <>
              <KeyRound size={14} />
              <span style={{ flex: 1 }}>{t(locale, 'pgp.encryptedNotice')}</span>
              <button className="btn btn-sm" data-role="pgp-reader-decrypt" onClick={() => setPgpState('asking')}>
                {t(locale, 'pgp.decrypt')}
              </button>
            </>
          )}
        </div>
      )}

      {showBilingualBar && (
        <div className="reader-bilingual-bar" data-role="bilingual-bar">
          {translationLoading && (
            <span className="reader-bilingual-status">
              <Loader2 size={12} className="spin" />
              {t(locale, 'translation.bilingual.loading')}
            </span>
          )}
          {translationError && !translationLoading && (
            <span className="reader-bilingual-status reader-bilingual-error" title={translationError}>
              <TriangleAlert size={12} />
              {t(locale, 'translation.bilingual.failed')}
              <button
                type="button"
                className="reader-bilingual-retry"
                onClick={() => void runTranslation(false)}
              >
                {t(locale, 'translation.bilingual.retry')}
              </button>
            </span>
          )}
          <div className="reader-bilingual-seg" role="group" aria-label={t(locale, 'translation.title')}>
            <button
              type="button"
              className={bilingualMode === 'off' ? 'active' : undefined}
              aria-pressed={bilingualMode === 'off'}
              onClick={showOriginal}
            >
              {t(locale, 'translation.original')}
            </button>
            <button
              type="button"
              className={bilingualMode === 'bilingual' ? 'active' : undefined}
              aria-pressed={bilingualMode === 'bilingual'}
              disabled={translationLoading || (!translationOfferInfo?.offer && !translation)}
              onClick={toggleBilingual}
            >
              {t(locale, 'translation.bilingual')}
            </button>
          </div>
        </div>
      )}

      {pgpState === 'done' && !pgpShowOriginal ? (
        <pre className="mail-text pgp-decrypted" data-role="pgp-decrypted-body">
          {pgpDecrypted}
        </pre>
      ) : bilingualActive && translation && showHtml ? (
        <BilingualBody
          html={html}
          text={detail.textBody}
          translation={translation}
          showHtml
          isDark={isDark}
          darkSafe={darkSafe}
          target={translation.target || locale}
          rightToLeft={translation.rightToLeft}
          className={`mail-html${view === 'reader' ? ' mail-reader-mode' : ''}${darkSafe ? ' mail-html-dark-safe' : ''}`}
          bodyRef={bodyRef}
          onClickBody={onClickBody}
        />
      ) : bilingualActive && translation && detail.textBody ? (
        <BilingualBody
          html={html}
          text={detail.textBody}
          translation={translation}
          showHtml={false}
          isDark={isDark}
          darkSafe={darkSafe}
          target={translation.target || locale}
          rightToLeft={translation.rightToLeft}
        />
      ) : showHtml ? (
        <div
          className={`mail-html${view === 'reader' ? ' mail-reader-mode' : ''}${darkSafe ? ' mail-html-dark-safe' : ''}`}
          ref={bodyRef}
          onClick={onClickBody}
          dangerouslySetInnerHTML={{ __html: html }}
        />
      ) : detail.textBody && (view === 'reader' || (view === 'plainText' && !plainTextFixedWidth)) ? (
        <TextBody text={detail.textBody} />
      ) : (
        <pre className="mail-text">{detail.textBody}</pre>
      )}

      {visible.length > 0 && (
        <>
          <div
            style={{
              marginTop: 18,
              fontSize: 11.5,
              fontWeight: 700,
              letterSpacing: '0.04em',
              textTransform: 'uppercase',
              color: 'var(--ink-faint)',
            }}
          >
            {t(locale, 'reader.attachments')} · {visible.length}
          </div>
          <div className="attach-list">
            {visible.map((file) => (
              <div
                key={file.index}
                role="button"
                tabIndex={0}
                className="attach"
                onClick={() => openAttachment(file)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault()
                    openAttachment(file)
                  }
                }}
                title={file.mime || undefined}
              >
                <span className="attach-icon">
                  {savingIdx === file.index ? (
                    <Loader2 size={13} className="spin" />
                  ) : (
                    <Paperclip size={13} />
                  )}
                </span>
                <span style={{ minWidth: 0, flex: 1 }}>
                  <span className="attach-name" style={{ display: 'block' }}>
                    {file.filename || t(locale, 'misc.attachment')}
                  </span>
                  {/* UX-6：大小 + 类型（数据里有就展示） */}
                  <span className="attach-size">
                    {formatBytes(file.size)}
                    {file.mime ? ` · ${file.mime}` : ''}
                  </span>
                </span>
                <button
                  type="button"
                  className="attach-dl-btn"
                  title={t(locale, 'action.download')}
                  aria-label={t(locale, 'action.download')}
                  onClick={(event) => {
                    event.stopPropagation()
                    downloadAttachment(file)
                  }}
                >
                  <Download size={13} />
                </button>
              </div>
            ))}
          </div>
        </>
      )}

      {previewFile && (
        <PreviewLayer
          messageId={detail.id}
          file={previewFile}
          onClose={() => setPreviewFile(null)}
          onDownload={downloadAttachment}
        />
      )}
    </>
  )
}

function QuickReply({ detail }: { detail: MessageDetail }) {
  const locale = useUI((state) => state.locale)
  const loadOutbox = useMail((state) => state.loadOutbox)
  const accounts = useMail((state) => state.accounts)
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const inputRef = useRef<HTMLTextAreaElement | null>(null)
  const selectionRangeRef = useRef<{ start: number; end: number } | null>(null)

  const activeAccount = accounts.find((item) => item.id === detail.accountId)
  const aiSelfEmail = detail.accountEmail || activeAccount?.email || ''
  const aiSenderName = displayName(detail.accountName || activeAccount?.displayName || '', aiSelfEmail)
  const aiHasSignature = (detail.signature || activeAccount?.signature || '').trim() !== ''
  const replySubject = /^re:/i.test(detail.subject) ? detail.subject : `Re: ${detail.subject}`

  const focusInput = (cursorPos?: number) => {
    window.requestAnimationFrame(() => {
      const el = inputRef.current
      if (!el) return
      el.focus()
      if (cursorPos !== undefined) {
        el.setSelectionRange(cursorPos, cursorPos)
      }
    })
  }

  const send = async () => {
    const body = text.trim()
    if (!body || busy) return
    setBusy(true)
    try {
      const quote = detail.htmlBody || ''
      const html = `<p>${escapeText(body).replace(/\n/g, '<br>')}</p><p><br></p><blockquote style="padding-left:12px;border-left:2px solid #d8d8de;color:#6e6e76">${quote}</blockquote>`
      const result = await api.sendMail({
        accountId: detail.accountId,
        to: [detail.fromAddr],
        cc: [],
        bcc: [],
        subject: replySubject,
        html,
        attachments: [],
        inReplyTo: detail.messageId,
        references: [...detail.references, detail.messageId].filter(Boolean),
        mode: 'delay',
        delaySeconds: 3,
      })
      setText('')
      void loadOutbox()
      toast.success(t(locale, 'composer.undoSend', { seconds: Math.max(1, result.undoSeconds) }), {
        action: {
          label: t(locale, 'action.undo'),
          onClick: () => void api.cancelOutbox(result.outboxId),
        },
      })
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="reply-box">
      <textarea
        ref={inputRef}
        className="reply-input"
        placeholder={t(locale, 'reader.replyHint', { name: detail.fromName || detail.fromAddr })}
        value={text}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') void send()
        }}
      />
      <div className="reply-foot">
        <ComposerAi
          locale={locale}
          threadId={detail.threadId}
          replyToMessageId={detail.id}
          accountId={detail.accountId}
          selfEmail={aiSelfEmail}
          senderName={aiSenderName}
          hasSignature={aiHasSignature}
          bodyOnly
          size="sm"
          canRewrite={text.trim().length > 0}
          current={{
            subject: replySubject,
            to: detail.fromAddr,
            cc: '',
            bcc: '',
          }}
          getSelection={() => {
            const el = inputRef.current
            if (el && el.selectionStart !== el.selectionEnd) {
              const start = Math.min(el.selectionStart, el.selectionEnd)
              const end = Math.max(el.selectionStart, el.selectionEnd)
              selectionRangeRef.current = { start, end }
              return text.slice(start, end)
            }
            selectionRangeRef.current = null
            return text.trim()
          }}
          onInsert={(inserted) => {
            const trimmed = inserted.trim()
            if (!trimmed) return
            const next = text.trim() ? `${text}\n\n${trimmed}` : trimmed
            setText(next)
            focusInput(next.length)
          }}
          onReplaceSelection={(rewritten) => {
            const range = selectionRangeRef.current
            selectionRangeRef.current = null
            if (range && range.start <= text.length && range.end <= text.length) {
              const next = `${text.slice(0, range.start)}${rewritten}${text.slice(range.end)}`
              setText(next)
              window.requestAnimationFrame(() => {
                const el = inputRef.current
                if (!el) return
                el.focus()
                el.setSelectionRange(range.start, range.start + rewritten.length)
              })
              return
            }
            setText(rewritten)
            focusInput(rewritten.length)
          }}
          onApplyDraft={(fields) => {
            const body = fields.body?.trim()
            if (!body) return
            const next = text.trim() ? `${body}\n\n${text}` : body
            setText(next)
            focusInput(body.length)
          }}
        />
        <span className="grow" />
        <button className="btn btn-ghost btn-sm" onClick={() => openReply(detail, true)}>
          <ReplyAll size={13} /> {t(locale, 'action.replyAll')}
        </button>
        <button className="btn btn-primary btn-sm" onClick={() => void send()} disabled={!text.trim() || busy}>
          {busy ? <Loader2 size={13} className="spin" /> : <Reply size={13} />}
          {t(locale, 'action.send')}
        </button>
      </div>
    </div>
  )
}

function escapeText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/* ---------------- B5：已读回执应答卡 ---------------- */

/** 「已应答过」的本地记录（插件 KV，宿主里 localStorage 不可写）；服务端以 receiptStatus 为准。 */
const RECEIPT_ANSWERED_MAX = 200

function answeredReceiptIds(): number[] {
  try {
    const raw = interactionPrefs.getItem(READER_RECEIPT_KEY)
    const parsed: unknown = raw ? JSON.parse(raw) : []
    return Array.isArray(parsed)
      ? parsed.filter((id): id is number => typeof id === 'number')
      : []
  } catch {
    return []
  }
}

function rememberReceiptAnswered(id: number) {
  try {
    const next = answeredReceiptIds().filter((existing) => existing !== id)
    next.push(id)
    interactionPrefs.setItem(READER_RECEIPT_KEY, JSON.stringify(next.slice(-RECEIPT_ANSWERED_MAX)))
  } catch {
    /* 本地记录失败只影响提示记忆，服务端状态仍兜底 */
  }
}

/**
 * 「发件人请求已读回执」应答卡：消息头区域一次性应答（发送 / 不发送）。
 * 只应答一次——服务端 receiptStatus.answered/requested 兜底 + 本地
 * localStorage 记录，任一命中都不再显示。
 */
function ReceiptNotice({ messageId }: { messageId: number }) {
  const locale = useUI((state) => state.locale)
  const [status, setStatus] = useState<ReceiptStatus | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let alive = true
    setStatus(null)
    receiptStatus(messageId)
      .then((result) => {
        if (alive) setStatus(result)
      })
      .catch(() => {
        /* legacy 引擎没有该接口：不显示卡片 */
      })
    return () => {
      alive = false
    }
  }, [messageId])

  if (!status || !status.requested || status.answered || answeredReceiptIds().includes(messageId)) {
    return null
  }

  const answer = (choice: 'send' | 'decline') => {
    setBusy(true)
    answerReadReceipt(messageId, choice)
      .then(() => {
        rememberReceiptAnswered(messageId)
        setStatus({ ...status, requested: false, answered: true })
        toast.success(t(locale, choice === 'send' ? 'receipt.sent' : 'receipt.declined'))
      })
      .catch((error) => {
        toast.error(error instanceof Error ? error.message : t(locale, 'receipt.failed'))
      })
      .finally(() => setBusy(false))
  }

  return (
    <div className="receipt-card" data-testid="receipt-card">
      <div className="receipt-card-text">
        <strong>{t(locale, 'receipt.request')}</strong>
        <span>{t(locale, 'receipt.requestDesc')}</span>
      </div>
      <div className="receipt-card-actions">
        <button
          className="btn btn-primary btn-sm"
          data-testid="receipt-send"
          disabled={busy}
          onClick={() => answer('send')}
        >
          {t(locale, 'receipt.send')}
        </button>
        <button
          className="btn btn-sm"
          data-testid="receipt-decline"
          disabled={busy}
          onClick={() => answer('decline')}
        >
          {t(locale, 'receipt.decline')}
        </button>
      </div>
    </div>
  )
}

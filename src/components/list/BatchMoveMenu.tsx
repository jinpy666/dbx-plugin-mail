/**
 * 列表多选：移动到文件夹。
 *
 * `mail/move` 一次只接受一个目标文件夹，而列表勾选可能跨账户（全部收件箱）。
 * 菜单因此按账户分组：点哪个账户下的文件夹，就只移动该账户勾选的邮件；
 * 其余账户的勾选在 afterMove 清空后恢复，避免一次操作丢掉全部选择。
 */
import { useMemo, useState } from 'react'
import { FolderInput } from 'lucide-react'
import { toast } from 'sonner'
import { t } from '../../lib/i18n'
import type { Account, Mailbox, ThreadItem } from '../../lib/rpc'
import { useMail } from '../../stores/mail'
import { useUI } from '../../stores/ui'

interface AccountGroup {
  accountId: number
  email: string
  ids: number[]
  /** 该组勾选邮件所在的文件夹；只有一个时从菜单里排除（移到自己没意义） */
  mailboxIds: Set<number>
}

function buildGroups(ids: number[], threads: ThreadItem[], accounts: Account[]): AccountGroup[] {
  const wanted = new Set(ids)
  const byAccount = new Map<number, { ids: number[]; mailboxIds: Set<number> }>()
  for (const thread of threads) {
    if (!wanted.has(thread.latestId)) continue
    const entry = byAccount.get(thread.accountId) ?? { ids: [], mailboxIds: new Set<number>() }
    if (!entry.ids.includes(thread.latestId)) entry.ids.push(thread.latestId)
    entry.mailboxIds.add(thread.mailboxId)
    byAccount.set(thread.accountId, entry)
  }
  // 勾选来自当前列表但不在传入 threads（例如列表刚刷新）时，能归到唯一账户就归过去
  const known = new Set(Array.from(byAccount.values()).flatMap((entry) => entry.ids))
  const unknown = ids.filter((id) => !known.has(id))
  if (unknown.length && byAccount.size === 1) {
    const [entry] = byAccount.values()
    entry.ids.push(...unknown)
  }
  return Array.from(byAccount.entries()).map(([accountId, entry]) => ({
    accountId,
    email: accounts.find((account) => account.id === accountId)?.email ?? String(accountId),
    ids: entry.ids,
    mailboxIds: entry.mailboxIds,
  }))
}

/** 系统文件夹用本地化名字，自定义文件夹用服务器上的名字 */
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

export function BatchMoveMenu({ ids, threads }: { ids: number[]; threads: ThreadItem[] }) {
  const locale = useUI((state) => state.locale)
  const mailboxes = useMail((state) => state.mailboxes)
  const accounts = useMail((state) => state.accounts)
  const [open, setOpen] = useState(false)

  const groups = useMemo(() => buildGroups(ids, threads, accounts), [ids, threads, accounts])

  const foldersFor = (group: AccountGroup): Mailbox[] =>
    mailboxes
      .filter(
        (mailbox) =>
          mailbox.accountId === group.accountId &&
          mailbox.selectable &&
          mailbox.role !== 'drafts' &&
          mailbox.role !== 'sent' &&
          !(group.mailboxIds.size === 1 && group.mailboxIds.has(mailbox.id)),
      )
      .sort((left, right) => left.sortOrder - right.sortOrder || left.name.localeCompare(right.name))

  const canMove = groups.some((group) => foldersFor(group).length > 0)

  const moveGroup = async (group: AccountGroup, mailbox: Mailbox) => {
    setOpen(false)
    try {
      await useMail.getState().moveTo(group.ids, mailbox.id)
      // afterMove 会清空所有勾选：把其它账户还没移动的勾选恢复回来
      for (const id of ids) {
        if (!group.ids.includes(id)) useMail.getState().toggleCheck(id)
      }
      toast.success(t(locale, 'toast.moved'))
    } catch (error) {
      toast.error(
        t(locale, 'toast.moveFailed', {
          message: error instanceof Error ? error.message : String(error),
        }),
      )
    }
  }

  return (
    <div style={{ position: 'relative' }}>
      <button
        className="icon-btn"
        title={t(locale, 'action.move')}
        style={{ color: 'inherit' }}
        data-testid="sel-move"
        disabled={!canMove}
        onClick={() => setOpen(!open)}
      >
        <FolderInput size={15} />
      </button>
      {open && (
        <>
          <div style={{ position: 'fixed', inset: 0, zIndex: 30 }} onClick={() => setOpen(false)} />
          <div
            className="menu"
            style={{ right: 0, top: 32, maxHeight: 340, overflowY: 'auto' }}
            data-testid="sel-move-menu"
          >
            {groups.map((group) => {
              const folders = foldersFor(group)
              return (
                <div key={group.accountId} data-testid={`sel-move-group-${group.accountId}`}>
                  {groups.length > 1 && (
                    <div className="selection-menu-title">{group.email}</div>
                  )}
                  {folders.length === 0 && (
                    <div className="menu-empty">{t(locale, 'nav.mailboxes')}</div>
                  )}
                  {folders.map((mailbox) => (
                    <button
                      key={mailbox.id}
                      data-testid={`sel-move-folder-${mailbox.id}`}
                      onClick={() => void moveGroup(group, mailbox)}
                    >
                      <FolderInput size={14} />
                      {mailboxName(mailbox, locale)}
                    </button>
                  ))}
                </div>
              )
            })}
          </div>
        </>
      )}
    </div>
  )
}

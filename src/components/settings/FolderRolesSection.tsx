/**
 * 设置 → 账户：单个账户的「文件夹角色」折叠区（B6）。
 *
 * 对标 core `account_folder_roles` / `set_account_folder_role`：给
 * Sent/Drafts/Trash/Spam/Archive 五个角色挑服务器文件夹（Inbox 由服务器
 * 保留）。仅 IMAP 账户可用；接口不支持时整块隐藏。
 */
import { useState } from 'react'
import { ChevronRight, Loader2 } from 'lucide-react'
import { toast } from 'sonner'
import { t } from '../../lib/i18n'
import {
  accountFolderRoleSet,
  accountFolderRoles,
  type FolderRoleItem,
  type FolderRoleOption,
} from '../../lib/rpc/account'
import { useUI } from '../../stores/ui'

/** 角色键 → i18n 键（复用侧栏的角色文案，另补 all/snoozed 等） */
const ROLE_LABEL_KEYS: Record<string, string> = {
  sent: 'nav.sent',
  drafts: 'nav.drafts',
  trash: 'nav.trash',
  spam: 'nav.junk',
  junk: 'nav.junk',
  archive: 'nav.archive',
}

const CHOOSABLE_ROLES = ['sent', 'drafts', 'trash', 'spam', 'archive']

function roleLabel(role: string, locale: string): string {
  const key = ROLE_LABEL_KEYS[role]
  return key ? t(locale, key) : role
}

export function FolderRolesSection({ accountId }: { accountId: number }) {
  const locale = useUI((state) => state.locale)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [roles, setRoles] = useState<FolderRoleItem[] | null>(null)
  const [options, setOptions] = useState<FolderRoleOption[]>([])

  const load = async () => {
    setBusy(true)
    try {
      const { roles: items, options: choices } = await accountFolderRoles(accountId)
      setRoles(items)
      setOptions(choices)
    } catch {
      setRoles(null)
    } finally {
      setBusy(false)
    }
  }

  const choose = async (role: string, mailboxId: number | null) => {
    const previous = roles
    setBusy(true)
    try {
      await accountFolderRoleSet(role, mailboxId, accountId)
      await load()
    } catch (error) {
      setRoles(previous)
      toast.error(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const openFold = () => {
    const next = !open
    setOpen(next)
    if (next) void load()
  }

  // IMAP 之外（POP3/本地/Graph）core 会拒绝：加载失败时整块隐藏。
  if (open && roles === null && !busy) return null

  return (
    <div className="acct-sync">
      <button className="acct-sync-head" onClick={openFold}>
        <ChevronRight size={13} className={open ? 'rot' : ''} />
        <span>{t(locale, 'settings.folderRoles')}</span>
        {busy && <Loader2 size={11} className="spin" />}
      </button>
      {open && roles !== null && (
        <div className="acct-sync-body">
          <div className="hint">{t(locale, 'settings.folderRolesHint')}</div>
          {CHOOSABLE_ROLES.map((role) => {
            const item = roles.find((entry) => entry.role === role)
            return (
              <label className="acct-set-row" key={role}>
                <span>{roleLabel(role, locale)}</span>
                <select
                  className="select"
                  data-test={`folder-role-${role}`}
                  value={item?.mailboxId != null ? String(item.mailboxId) : ''}
                  onChange={(event) =>
                    void choose(role, event.target.value ? Number(event.target.value) : null)
                  }
                >
                  <option value="">{t(locale, 'settings.folderRoleSuggested')}</option>
                  {options.map((option) => (
                    <option key={option.mailboxId} value={String(option.mailboxId)}>
                      {option.name}
                    </option>
                  ))}
                </select>
              </label>
            )
          })}
        </div>
      )}
    </div>
  )
}

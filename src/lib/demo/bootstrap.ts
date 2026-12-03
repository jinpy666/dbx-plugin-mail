/**
 * 演示模式：应用启动数据（counts/bootstrap）
 */

import type { Bootstrap } from '../rpc'
import { accounts, allMessages, mailboxes, settings } from './data'
import { drafts, outbox } from './compose'

export function counts() {
  return {
    inboxUnread: mailboxes.filter((item) => item.role === 'inbox').reduce((sum, item) => sum + item.unread, 0),
    starred: allMessages.filter((message) => message.flagged).length,
    drafts: drafts.length,
    outbox: outbox.filter((item) => item.status === 'queued').length,
    // 演示标签未读：工作 2、旅行 0（用于验证 showIfUnread 的显示/更多分组）
    labels: { '1': 2, '2': 0, '3': 0 },
  }
}

export function bootstrap(): Bootstrap {
  return {
    version: '0.1.4',
    dataDir: 'C:\\Users\\demo\\AppData\\Roaming\\dbx-mail',
    vault: 'keyring',
    platform: 'windows',
    accounts,
    mailboxes: mailboxes.filter((box) => !box.hidden),
    settings,
    counts: counts(),
  }
}

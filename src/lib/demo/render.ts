/**
 * 演示模式：阅读渲染域 handler —— `mail/source`（B7）
 *
 * 没有真实 RFC822 存档可读，按后端协议拼一份近似原文：fixture 的头部字段
 * （From/To/Cc/Subject/Date/Message-ID/Content-Type）+ 空行 + 文本正文。
 * 只用本地 fixture 数据，不发起任何网络请求。
 */

import { delay, messageById } from './data'

function rfc5322Date(timestamp: number): string {
  return new Date(timestamp).toUTCString().replace(/GMT$/, '+0000')
}

function header(name: string, value: string): string {
  return value ? `${name}: ${value}\r\n` : ''
}

/** 把 fixture 消息拼成 RFC822 形状的原文（与真实邮件的头块布局一致）。 */
function buildRawSource(params: { messageId: number }): string {
  const message = messageById.get(params.messageId)
  if (!message) return ''
  const headerBlock = [
    header('From', message.fromAddr ? `${message.fromName} <${message.fromAddr}>` : message.fromAddr),
    header('To', message.toAddrs.join(', ')),
    header('Cc', message.ccAddrs.join(', ')),
    header('Subject', message.subject),
    header('Date', rfc5322Date(message.date)),
    header('Message-ID', message.messageId),
    header('MIME-Version', '1.0'),
    header('Content-Type', 'text/plain; charset=utf-8'),
    header('Content-Transfer-Encoding', '8bit'),
  ].join('')
  return `${headerBlock}\r\n${message.textBody}\r\n`
}

/** `mail/source` 演示实现：`{ raw, truncated, size }`，与后端同形状。 */
export function demoMailSource(params: Record<string, unknown>): Promise<{
  raw: string
  truncated: boolean
  size: number
}> {
  const messageId = Number(params.messageId ?? params.id ?? 0)
  const raw = buildRawSource({ messageId })
  if (!raw) {
    return Promise.reject(new Error('演示模式没有这封邮件'))
  }
  return delay({ raw, truncated: false, size: raw.length }, 120)
}

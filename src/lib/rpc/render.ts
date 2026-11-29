/** B7 填充：消息源码 相关 API。 */

import { call, NETWORK_TIMEOUT } from './common'
import { demoEnabled } from '../demo'
import { demoMailSource } from '../demo/render'

/** `mail/source` 响应：RFC822 原文（UTF-8 lossy 解码），超过 2 MB 截断。 */
export interface MailSourceResult {
  /** RFC822 原文（可能被截断到 2 MB） */
  raw: string
  /** 是否因超过 2 MB 被截断 */
  truncated: boolean
  /** 原始字节大小（截断前的完整尺寸） */
  size: number
}

/**
 * 读取邮件 RFC822 原文（阅读器「消息源码」）。
 * 正文未缓存时后端会先等待抓取，走网络超时。
 */
export function mailSource(messageId: number): Promise<MailSourceResult> {
  if (demoEnabled) {
    return demoMailSource({ messageId })
  }
  return call<MailSourceResult>('mail/source', { messageId }, NETWORK_TIMEOUT)
}

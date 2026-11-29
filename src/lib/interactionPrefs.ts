/**
 * 交互记忆（W7 宿主集成）：撰写器发送前检查开关、已读回执应答记录。
 *
 * 之前直接写 window.localStorage——工作台 iframe 是 sandbox（opaque origin），
 * localStorage 访问直接抛 SecurityError，宿主里这些偏好静默丢失。迁到公共
 * 适配层 createPluginKvStore（host.storage → localStorage → 内存）；键名沿用
 * 旧 localStorage 键，宿主档水合时对 localStorage 旧值做一次性惰性搬家，
 * 浏览器直连场景无感升级。
 */
import { createPluginKvStore } from '../../shared/frontend/pluginStorage'

/** 撰写器发送前检查开关（'0' = 关，缺省开） */
export const COMPOSER_SEND_CHECK_KEY = 'dbx-mail:beforeSendChecks'

/** 已读回执「已应答过」的消息 id 列表（JSON 数组，服务端 receiptStatus 兜底） */
export const READER_RECEIPT_KEY = 'dbx-mail:receiptAnswered'

export const interactionPrefs = createPluginKvStore([COMPOSER_SEND_CHECK_KEY, READER_RECEIPT_KEY])

/**
 * Sidecar 调用层入口（域拆分重导出）
 *
 * `import * as api from '../lib/rpc'` 与 `import type { … } from '../lib/rpc'`
 * 的对外导出面与拆分前的单文件完全一致；内部超时常量不对外导出。
 */

export * from './account'
export * from './mail'
export * from './rules'
export * from './compose'
export * from './settings'
export * from './fs'
export * from './contacts'
export * from './identity'
export * from './later'
export * from './search'
export * from './render'
export * from './filesbox'
export * from './pgp'
export * from './calendar'
export * from './ai'
export { call, probeSidecar, bootstrap, appInfo } from './common'
export type { Counts, Bootstrap, Participant } from './common'

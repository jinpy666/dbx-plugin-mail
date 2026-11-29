/**
 * 演示模式：全局设置 handler
 */

import { settings } from './data'

export function demoSettingsGet(): Promise<unknown> {
  return Promise.resolve({ settings })
}

export function demoSettingsSet(params: Record<string, unknown>): Promise<unknown> {
  Object.assign(settings, params.settings ?? params)
  // settings/set 的顶层 proxyPassword 参数：空串=清除，非空=已保存（get 侧只读回显）
  const proxyPassword = params.proxyPassword
  if (typeof proxyPassword === 'string') {
    settings.networkProxyPasswordSaved = proxyPassword !== ''
  }
  return Promise.resolve({ settings })
}

/**
 * 演示模式：全局设置 handler
 */

import { settings } from './data'

export function demoSettingsGet(): Promise<unknown> {
  return Promise.resolve({ settings })
}

export function demoSettingsSet(params: Record<string, unknown>): Promise<unknown> {
  Object.assign(settings, params.settings ?? params)
  return Promise.resolve({ settings })
}

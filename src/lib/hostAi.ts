/**
 * DBX 宿主 AI 客户端（`host.ai.*`）
 *
 * DBX 只把内置 AI 开放给插件前端：`host.ai.listModels` 给出已配置的模型，
 * `host.ai.generateText` 按次询问用户确认后由宿主解析密钥并发起调用。
 * 插件不再自己保存服务器地址/密钥。
 *
 * 约束（宿主 manifest / pluginHostBridge）：
 * - 清单需声明 `host.ai`；宿主能力位 `capabilities.aiCompletion` 为真才可用；
 * - prompt 上限 100000 字符，返回文本上限 16000 字符；
 * - 同一工作台同时只允许一个生成请求；
 * - 用户在确认框里拒绝时 request 会 reject，原文透传即可。
 *
 * 选中的模型（configId + model）只存 UI 偏好（非敏感），走宿主 storage。
 */
import { bridge, type DbxPluginBridge } from './bridge'
import { createPluginKvStore } from '../../shared/frontend/pluginStorage'
import { demoEnabled } from './demo'

export interface HostAiModel {
  configId: string
  name: string
  model: string
  isDefault: boolean
}

export interface HostAiSelection {
  configId: string
  model: string
}

const MODEL_KEY = 'ai.model'
const preference = createPluginKvStore([MODEL_KEY])
let ready: Promise<void> | null = null

function ensureReady(): Promise<void> {
  if (!ready) ready = preference.ready.catch(() => undefined)
  return ready
}

/** 宿主是否提供内置 AI（能力位 + 桥方法都在）。 */
export function hostAiAvailable(): boolean {
  const api = bridge()
  return Boolean(api && api.capabilities?.aiCompletion && typeof api.request === 'function')
}

async function hostBridge(): Promise<DbxPluginBridge | null> {
  if (!hostAiAvailable()) return null
  await ensureReady()
  return bridge() ?? null
}

/** DBX 里已配置、可用于文本生成的模型；宿主不可用/未配置时为空。 */
export async function listHostAiModels(): Promise<HostAiModel[]> {
  const api = await hostBridge()
  if (!api) return []
  try {
    const models = (await api.request('host.ai.listModels', {})) as unknown
    if (!Array.isArray(models)) return []
    return models.filter(
      (item): item is HostAiModel =>
        Boolean(
          item &&
            typeof item === 'object' &&
            typeof (item as HostAiModel).configId === 'string' &&
            typeof (item as HostAiModel).model === 'string',
        ),
    )
  } catch {
    return []
  }
}

function storedSelection(): HostAiSelection | null {
  const raw = preference.getItem(MODEL_KEY)
  if (!raw) return null
  try {
    const value = JSON.parse(raw) as Partial<HostAiSelection>
    if (typeof value.configId === 'string' && typeof value.model === 'string') {
      return { configId: value.configId, model: value.model }
    }
  } catch {
    /* 坏数据按未选择处理 */
  }
  return null
}

/** 当前选择：优先用户保存的模型，否则 DBX 默认模型，最后取第一个。 */
export function selectedHostAiModel(models: HostAiModel[]): HostAiModel | null {
  if (!models.length) return null
  const selected = storedSelection()
  if (selected) {
    const match = models.find(
      (model) => model.configId === selected.configId && model.model === selected.model,
    )
    if (match) return match
  }
  return models.find((model) => model.isDefault) ?? models[0]
}

/** 保存模型选择（只存 UI 偏好，不涉及凭据）。 */
export function setHostAiSelection(selection: HostAiSelection): void {
  preference.setItem(MODEL_KEY, JSON.stringify(selection))
}

/** 宿主 AI 的可用状态（供设置页与各生成入口共用）。 */
export interface HostAiState {
  available: boolean
  configured: boolean
  model: HostAiModel | null
  models: HostAiModel[]
}

export async function hostAiState(): Promise<HostAiState> {
  if (demoEnabled) {
    const model: HostAiModel = { configId: 'demo', name: 'DBX AI', model: 'llama3.1', isDefault: true }
    return { available: true, configured: true, model, models: [model] }
  }
  const available = hostAiAvailable()
  const models = available ? await listHostAiModels() : []
  const model = selectedHostAiModel(models)
  return { available, configured: available && Boolean(model), model, models }
}

/**
 * 通过 DBX 内置 AI 生成文本。
 *
 * 没有可用模型时抛 `AI_NOT_CONFIGURED` 前缀错误，与旧后端约定的 UI 识别口径
 * 一致（`isAiUnavailable` 会引导去设置）。
 */
export async function generateHostAiText(prompt: string): Promise<string> {
  const api = await hostBridge()
  if (!api) {
    throw new Error('AI_NOT_CONFIGURED：当前 DBX 版本没有插件 AI 能力，请升级 DBX')
  }
  const models = await listHostAiModels()
  const model = selectedHostAiModel(models)
  if (!model) {
    throw new Error('AI_NOT_CONFIGURED：请先到 设置 → AI 选择 DBX AI 模型')
  }
  const text = await api.request('host.ai.generateText', {
    configId: model.configId,
    model: model.model,
    prompt,
  })
  if (typeof text !== 'string') {
    throw new Error('DBX AI 返回了无法识别的结果')
  }
  return text
}

/** 最近一次成功使用的模型名，供 `ai/status` 展示。 */
export async function hostAiModelLabel(): Promise<string> {
  const state = await hostAiState()
  return state.model?.model ?? ''
}

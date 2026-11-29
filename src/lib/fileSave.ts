/**
 * W7 宿主集成：统一文件保存通道（host saveFile 优先，缺位回退插件自管流程）。
 *
 * 背景：工作台 iframe 是 sandbox（opaque origin），`<a download>` / blob anchor
 * 下载会被静默拦截——宿主 Host API 1.1 起提供
 * `window.dbxPlugin.saveFile({fileName, contentType?}, bytes) => Promise<{path}|null>`
 * （能力位 `capabilities.saveFile`，用户取消返回 null），这是宿主内唯一可靠的
 * 落盘通道。纯浏览器 / 老宿主没有该能力时返回 'fallback'，调用方保留原流程
 * （DirPicker + 后端写盘 / `<a download>`），零回归。
 *
 * 大文件（导出 EML、云盘落盘等）仍走后端流式写盘，不在此通道——这里只服务
 * 「字节已在手」的小中型保存（附件、预览下载）。
 */
import { bridge } from './bridge'

/** 宿主 saveFile 面（Host API 1.1+；能力位 + 方法双探测） */
type HostSaveFile = (
  options: { fileName: string; contentType?: string },
  data: Uint8Array | ArrayBuffer | string,
) => Promise<{ path?: unknown } | null>

function resolveHostSaveFile(): HostSaveFile | null {
  const host = bridge()
  if (!host) return null
  const saveFile = (host as { saveFile?: unknown }).saveFile
  if (typeof saveFile !== 'function') return null
  // 宿主 0.6.76 的 capabilities 字典尚未声明 `saveFile` 位（桥方法已上线，
  // 声明位随后续版本补齐）——故以方法存在性为主探测；capabilities.saveFile
  // 为 false（宿主显式声明不支持）时仍尊重并关闭。
  const capabilities = (host as { capabilities?: Record<string, unknown> }).capabilities
  if (capabilities && capabilities.saveFile === false) return null
  return saveFile.bind(host) as HostSaveFile
}

/** F7：文件名长度上限（含扩展名）与兜底名；宿主侧有自己的净化，这里纵深防御 */
const MAX_FILE_NAME = 80
const DEFAULT_FILE_NAME = 'attachment'
/** contentType 只接受 `token/token`（RFC 7803 子集）；其余一律丢字段 */
const MIME_TYPE_RE = /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}$/

/**
 * F7：落盘文件名净化。只留 basename；去掉路径分隔符（/ \）与控制字符、
 * 前导点（隐藏文件/相对路径技巧）；超长按「保扩展名」截断（无省略号）；
 * 结果为空回 'attachment'。附件与云盘预览共用（都经 saveBytesToHostPath）。
 */
export function sanitizeFileName(raw: string): string {
  let base = raw.split(/[\\/]/).pop() ?? ''
  base = Array.from(base)
    .filter((ch) => {
      const code = ch.codePointAt(0) ?? 0
      return code > 0x1f && code !== 0x7f
    })
    .join('')
  base = base.replace(/^\.+/, '').trim()
  if (!base) return DEFAULT_FILE_NAME
  if (base.length <= MAX_FILE_NAME) return base
  const dot = base.lastIndexOf('.')
  const ext = dot > 0 && dot < base.length - 1 ? base.slice(dot) : ''
  if (ext && ext.length < MAX_FILE_NAME) {
    return base.slice(0, MAX_FILE_NAME - ext.length) + ext
  }
  return base.slice(0, MAX_FILE_NAME)
}

/** F7：contentType 形状校验，非法/缺位丢字段（交给宿主按扩展名推断） */
export function sanitizeContentType(mime?: string): string | undefined {
  if (!mime) return undefined
  const value = mime.trim()
  return MIME_TYPE_RE.test(value) ? value : undefined
}

/** 宿主是否具备 saveFile 能力（能力位 + 方法双探测；不触发任何保存） */
export function hasHostFileSave(): boolean {
  return resolveHostSaveFile() !== null
}

export type HostFileSaveStatus = 'host' | 'fallback' | null

export interface HostFileSaveResult {
  /** 'host' = 已落盘；null = 用户取消；'fallback' = 宿主无能力/失败，调用方走原流程 */
  status: HostFileSaveStatus
  /** status === 'host' 时宿主返回的目标路径（可能缺失，展示兜底文件名） */
  path?: string
}

/**
 * 宿主优先保存字节。无能力或宿主调用失败 → 'fallback'（调用方保留原流程）；
 * 用户取消 → null。返回详细结果（含宿主路径，供「已保存到 <path>」提示）。
 */
export async function saveBytesToHostPath(
  fileName: string,
  bytes: Uint8Array,
  contentType?: string,
): Promise<HostFileSaveResult> {
  const saveFile = resolveHostSaveFile()
  if (!saveFile) return { status: 'fallback' }
  try {
    // F7：文件名与 contentType 先净化，脏输入不透传宿主（纵深防御）
    const options: { fileName: string; contentType?: string } = {
      fileName: sanitizeFileName(fileName),
    }
    const safeType = sanitizeContentType(contentType)
    if (safeType) options.contentType = safeType
    const result = await saveFile(options, bytes)
    if (result === null || result === undefined) return { status: null }
    const path = typeof result.path === 'string' && result.path ? result.path : undefined
    return { status: 'host', path }
  } catch {
    /* 宿主拒绝（未声明权限/IO 失败）：回退插件自管流程 */
    return { status: 'fallback' }
  }
}

/** 规范签名版：'host' | 'fallback' | null（null = 用户取消） */
export async function saveBytesToHost(
  fileName: string,
  bytes: Uint8Array,
  contentType?: string,
): Promise<HostFileSaveStatus> {
  return (await saveBytesToHostPath(fileName, bytes, contentType)).status
}

/** base64 → 字节（附件/云盘预览共用的取数形态） */
export function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64)
  const bytes = new Uint8Array(new ArrayBuffer(binary.length))
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index)
  }
  return bytes
}

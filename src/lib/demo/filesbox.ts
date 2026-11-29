/**
 * 云端文件域：演示 handler 与 fixture（B11）。
 *
 * 与 demo/ 约定一致（params 为 Record<string, unknown>，返回 Promise），
 * 但不改 demo/index.ts 的 switch：`filesboxHandlers` 由 `rpc/filesbox.ts`
 * 的 `demoCall` 直连（与 calendarHandlers / laterHandlers 相同的接线方式）。
 *
 * fixture 决策：available=true（JMAP 账户 1 + Nextcloud 链接服务），给
 * 2 个目录 / 6 个文件的小树，便于 UI 验收列表/导航/搜索/预览/离线/分享：
 * - /Documents/：quarterly-report.pdf（PDF 预览）、meeting-notes.txt、roadmap.md（文本）
 * - /Photos/：team-offsite.png（图片预览）、logo.svg
 * - / 根：budget.csv
 * 附件搜索固定返回 6 条附件（文件名/mime/大小过滤在 handler 内生效），
 * 元数据带发件人与主题。下载回 fixture 内嵌的 base64 字节。
 * 演示模式不模拟真实网络：离线标记与链接服务都是模块内存态，刷新即恢复。
 */

import type {
  CloudFileItem,
  FileDownload,
  FilesCapabilities,
  FilesListing,
  LinkServiceInfo,
  LinkShareResult,
} from '../rpc/filesbox'
import { delay } from './data'

/* ---------------- fixture 字节（data URL 级别的最小样本） ---------------- */

/** 1×1 红色 PNG */
const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
/** 最小可打开的 PDF（一行文字） */
const PDF_BASE64 =
  'JVBERi0xLjQKJcOkw7zDtsOfCjEgMCBvYmoKPDwvVHlwZS9DYXRhbG9nL1BhZ2VzIDIgMCBSPj4KZW5kb2JqCjIgMCBvYmoKPDwvVHlwZS9QYWdlcy9LaWRzWzMgMCBSXS9Db3VudCAxPj4KZW5kb2JqCjMgMCBvYmoKPDwvVHlwZS9QYWdlL01lZGlhQm94WzAgMCA1OTUgODQyXS9QYXJlbnQgMiAwIFIvUmVzb3VyY2VzPDwvRm9udDw8L0YxIDQgMCBSPj4+Pj4KZW5kb2JqCjQgMCBvYmoKPDwvVHlwZS9Gb250L1N1YnR5cGUvVHlwZTEvQmFzZUZvbnQvSGVsdmV0aWNhPj4KZW5kb2JqCjUgMCBvYmoKPDwvTGVuZ3RoIDQ0Pj4Kc3RyZWFtCkJUL0YxIDE4IFRmIDUwIDgwMCBUZCAoTWFpbCBBdHRhY2htZW50IERlbW8pIFRqIEVUCmVuZHN0cmVhbQplbmRvYmoKdHJhaWxlcgo8PC9Sb290IDEgMCBSL1NpemUgNj4+CnN0YXJ0eHJlZgo0MDAKJSVFT0YK'
const TEXT_BASE64 = (text: string): string => {
  const bytes = new TextEncoder().encode(text)
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

const FILES_BASE64: Record<string, string> = {
  '/Documents/quarterly-report.pdf': PDF_BASE64,
  '/Documents/meeting-notes.txt': TEXT_BASE64(
    '会议纪要\n\n- 文件视图对标完成\n- 附件搜索走本地缓存表\n- 链接服务只接应用密码直连\n',
  ),
  '/Documents/roadmap.md': TEXT_BASE64(
    '# Roadmap\n\n- [x] 目录浏览\n- [x] 离线标记\n- [ ] 空间配额可视化\n',
  ),
  '/Photos/team-offsite.png': PNG_BASE64,
  '/Photos/logo.svg': TEXT_BASE64(
    '<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48"><circle cx="24" cy="24" r="20" fill="#3584e4"/></svg>',
  ),
  '/budget.csv': TEXT_BASE64('季度,支出,收入\nQ1,12000,15000\nQ2,13500,18000\n'),
}

interface StoredNode {
  id: string
  name: string
  kind: 'file' | 'dir'
  path: string
  size: number
  mime: string
  modifiedAt: string
}

function node(base: Omit<StoredNode, 'id' | 'size'>): StoredNode {
  const bytes = FILES_BASE64[base.path]
  return {
    id: `node-${base.path.replace(/\//g, '-')}`,
    size: bytes ? Math.floor(atob(bytes).length * 1.0) : base.kind === 'dir' ? 0 : 128,
    ...base,
  }
}

const TREE: StoredNode[] = [
  node({ name: 'Documents', kind: 'dir', path: '/Documents', mime: '', modifiedAt: '2026-11-20T09:30:00Z' }),
  node({ name: 'Photos', kind: 'dir', path: '/Photos', mime: '', modifiedAt: '2026-11-24T14:00:00Z' }),
  node({
    name: 'budget.csv',
    kind: 'file',
    path: '/budget.csv',
    mime: 'text/csv',
    modifiedAt: '2026-11-18T08:00:00Z',
  }),
  node({
    name: 'quarterly-report.pdf',
    kind: 'file',
    path: '/Documents/quarterly-report.pdf',
    mime: 'application/pdf',
    modifiedAt: '2026-11-25T16:20:00Z',
  }),
  node({
    name: 'meeting-notes.txt',
    kind: 'file',
    path: '/Documents/meeting-notes.txt',
    mime: 'text/plain',
    modifiedAt: '2026-11-26T10:05:00Z',
  }),
  node({
    name: 'roadmap.md',
    kind: 'file',
    path: '/Documents/roadmap.md',
    mime: 'text/markdown',
    modifiedAt: '2026-11-26T18:40:00Z',
  }),
  node({
    name: 'team-offsite.png',
    kind: 'file',
    path: '/Photos/team-offsite.png',
    mime: 'image/png',
    modifiedAt: '2026-11-22T12:00:00Z',
  }),
  node({
    name: 'logo.svg',
    kind: 'file',
    path: '/Photos/logo.svg',
    mime: 'image/svg+xml',
    modifiedAt: '2026-11-10T09:00:00Z',
  }),
]

/** 附件搜索结果（本地缓存附件表的演示形状：带邮件元数据） */
const ATTACHMENTS: CloudFileItem[] = [
  {
    id: '401',
    source: 'attachment',
    accountId: 1,
    threadId: 12,
    name: '合同扫描件.pdf',
    kind: 'file',
    size: 812_345,
    mime: 'application/pdf',
    modifiedAt: 1_764_000_000_000,
    sender: '林之昂 <lin@example.com>',
    subject: '季度合同签署',
    cached: true,
  },
  {
    id: '402',
    source: 'attachment',
    accountId: 1,
    threadId: 15,
    name: '年度预算.xlsx',
    kind: 'file',
    size: 45_200,
    mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    modifiedAt: 1_764_100_000_000,
    sender: '王倩 <wang@example.com>',
    subject: '预算评审',
    cached: false,
  },
  {
    id: '403',
    source: 'attachment',
    accountId: 1,
    threadId: 18,
    name: '团队合影.jpg',
    kind: 'file',
    size: 2_400_000,
    mime: 'image/jpeg',
    modifiedAt: 1_764_200_000_000,
    sender: '林之昂 <lin@example.com>',
    subject: '团建照片',
    cached: false,
  },
  {
    id: '404',
    source: 'attachment',
    accountId: 1,
    threadId: 21,
    name: '纪要-11月.txt',
    kind: 'file',
    size: 3_120,
    mime: 'text/plain',
    modifiedAt: 1_764_300_000_000,
    sender: '苏黎 <su@example.com>',
    subject: '11月例会纪要',
    cached: true,
  },
  {
    id: '405',
    source: 'attachment',
    accountId: 1,
    threadId: 24,
    name: 'logo-dark.svg',
    kind: 'file',
    size: 1_860,
    mime: 'image/svg+xml',
    modifiedAt: 1_764_400_000_000,
    sender: '王倩 <wang@example.com>',
    subject: '品牌素材',
    cached: false,
  },
  {
    id: '406',
    source: 'attachment',
    accountId: 1,
    threadId: 27,
    name: '发票-11月.png',
    kind: 'file',
    size: 320_400,
    mime: 'image/png',
    modifiedAt: 1_764_500_000_000,
    sender: '苏黎 <su@example.com>',
    subject: '报销凭证',
    cached: false,
  },
]

/* ---------------- 模块内存态 ---------------- */

const offlineIds = new Set<string>(['/Documents/quarterly-report.pdf'])
const linkServices: LinkServiceInfo[] = [
  {
    id: 1,
    kind: 'nextcloud',
    accountId: null,
    serverUrl: 'https://cloud.example.com/',
    loginName: 'demo@example.com',
    displayName: 'Example Cloud',
  },
]

/** 附件下载的演示内容：按 mime 给最小样本字节 */
function attachmentBytes(mime: string | null | undefined): string {
  if (mime === 'application/pdf') return PDF_BASE64
  if (mime?.startsWith('image/')) return PNG_BASE64
  return TEXT_BASE64('演示附件内容\n')
}

/* ---------------- handler ---------------- */

function dirListing(path: string): StoredNode[] {
  if (path === '/' || path === '') return TREE.filter((item) => !item.path.slice(1).includes('/'))
  const prefix = path.endsWith('/') ? path : `${path}/`
  return TREE.filter(
    (item) => item.path.startsWith(prefix) && !item.path.slice(prefix.length).includes('/'),
  )
}

function toItem(accountId: number, storage: StoredNode): CloudFileItem {
  return {
    id: storage.id,
    source: 'storage',
    accountId,
    name: storage.name,
    kind: storage.kind,
    size: storage.size,
    mime: storage.mime,
    modifiedAt: storage.modifiedAt,
    path: storage.path,
    offline: offlineIds.has(storage.path),
    mayWrite: true,
    mayShare: true,
  }
}

export function demoFilesCapabilities(): Promise<FilesCapabilities> {
  return delay({
    available: true,
    reason: null,
    kinds: ['jmap'],
    accounts: [{ accountId: 1, email: 'demo@example.com', displayName: '演示账户', kinds: ['jmap'] }],
    linkServices: linkServices.map((service) => ({ ...service })),
  })
}

export function demoFilesList(params: Record<string, unknown>): Promise<FilesListing> {
  const path = typeof params.path === 'string' && params.path ? params.path : '/'
  const accountId = typeof params.accountId === 'number' ? params.accountId : 1
  const items = dirListing(path).map((storage) => toItem(accountId, storage))
  return delay({
    items,
    cursor: null,
    path,
    breadcrumb: path.split('/').filter(Boolean),
    offlineView: false,
    quota: '演示配额 · 12.4 GB / 50 GB',
    canCreate: true,
  })
}

export function demoFilesSearch(params: Record<string, unknown>): Promise<{ items: CloudFileItem[]; cursor: null }> {
  const query = String(params.query ?? '').trim().toLowerCase()
  const mime = typeof params.mime === 'string' && params.mime ? params.mime.toLowerCase() : null
  const minSize = typeof params.minSize === 'number' ? params.minSize : null
  const maxSize = typeof params.maxSize === 'number' ? params.maxSize : null
  const items = ATTACHMENTS.filter((item) => {
    if (query && !`${item.name} ${item.subject} ${item.sender}`.toLowerCase().includes(query)) return false
    if (mime && !(item.mime ?? '').toLowerCase().startsWith(mime.replace(/\*$/, ''))) return false
    if (minSize !== null && (item.size ?? 0) < minSize) return false
    if (maxSize !== null && (item.size ?? 0) > maxSize) return false
    return true
  })
  return delay({ items, cursor: null })
}

export function demoFilesDownload(params: Record<string, unknown>): Promise<FileDownload> {
  const id = String(params.id ?? '')
  if (params.source === 'attachment' || id.startsWith('att-')) {
    const item = ATTACHMENTS.find((entry) => entry.id === id.replace(/^att-/, ''))
    return delay({ dataBase64: attachmentBytes(item?.mime), mime: item?.mime ?? '', name: item?.name ?? '' })
  }
  const storage = TREE.find((entry) => entry.id === id)
  const data = storage ? FILES_BASE64[storage.path] ?? '' : ''
  return delay({ dataBase64: data, mime: storage?.mime ?? '', name: storage?.name ?? '' })
}

export function demoFilesOfflineSet(params: Record<string, unknown>): Promise<{ ok: boolean }> {
  const storage = TREE.find((entry) => entry.id === String(params.id ?? ''))
  if (storage) {
    if (params.offline) offlineIds.add(storage.path)
    else offlineIds.delete(storage.path)
  }
  return delay({ ok: true })
}

export function demoFilesUpload(params: Record<string, unknown>): Promise<{ item: CloudFileItem }> {
  const path = typeof params.path === 'string' && params.path !== '/' ? params.path : ''
  const name = String(params.name ?? 'upload.bin')
  const data = String(params.dataBase64 ?? '')
  const fullPath = `${path}/${name}`
  const storage: StoredNode = {
    id: `node-${fullPath.replace(/\//g, '-')}`,
    name,
    kind: 'file',
    path: fullPath,
    size: Math.floor(data.length * 0.75),
    mime: 'application/octet-stream',
    modifiedAt: new Date().toISOString(),
  }
  TREE.push(storage)
  FILES_BASE64[fullPath] = data
  return delay({ item: toItem(1, storage) })
}

export function demoLinkList(): Promise<{ items: LinkServiceInfo[] }> {
  return delay({ items: linkServices.map((service) => ({ ...service })) })
}

export function demoLinkAdd(params: Record<string, unknown>): Promise<{ ok: boolean; service: LinkServiceInfo }> {
  const config = (params.config ?? {}) as Record<string, unknown>
  const serverUrl = String(config.serverUrl ?? '').trim()
  const loginName = String(config.loginName ?? '').trim()
  const appPassword = String(config.appPassword ?? '').trim()
  if (!serverUrl || !loginName || !appPassword) {
    return Promise.reject(new Error('需要 serverUrl、loginName 与 appPassword'))
  }
  let host = serverUrl
  try {
    host = new URL(serverUrl).host
  } catch {
    /* 演示模式容忍任意字符串 */
  }
  const service: LinkServiceInfo = {
    id: Date.now(),
    kind: 'nextcloud',
    accountId: null,
    serverUrl,
    loginName,
    displayName: host,
  }
  linkServices.push(service)
  return delay({ ok: true, service: { ...service } }, 400)
}

export function demoLinkRemove(params: Record<string, unknown>): Promise<{ ok: boolean }> {
  const id = Number(params.id ?? 0)
  const index = linkServices.findIndex((service) => service.id === id)
  if (index >= 0) linkServices.splice(index, 1)
  return delay({ ok: true })
}

export function demoLinkShare(params: Record<string, unknown>): Promise<LinkShareResult> {
  if (!linkServices.length) {
    return Promise.reject(new Error('没有可用的链接服务，请先在链接服务里添加'))
  }
  const service = linkServices.find((entry) => entry.id === Number(params.serviceId ?? 0)) ?? linkServices[0]
  const id = String(params.fileId ?? '')
  const name = TREE.find((entry) => entry.id === id)?.name ?? 'file'
  return delay({
    url: `https://cloud.example.com/s/demo-${Math.abs(hashCode(id)).toString(16)}`,
    name,
    size: 1024,
    serviceId: service.id,
  }, 350)
}

function hashCode(text: string): number {
  let hash = 0
  for (let index = 0; index < text.length; index += 1) {
    hash = (hash * 31 + text.charCodeAt(index)) | 0
  }
  return hash
}

/** `rpc/filesbox.ts` 的 demoCall 直连表（方法 → handler） */
export const filesboxHandlers: Record<
  string,
  (params: Record<string, unknown>) => Promise<unknown>
> = {
  'files/capabilities': () => demoFilesCapabilities(),
  'files/list': (params) => demoFilesList(params),
  'files/search': (params) => demoFilesSearch(params),
  'files/download': (params) => demoFilesDownload(params),
  'files/offlineSet': (params) => demoFilesOfflineSet(params),
  'files/upload': (params) => demoFilesUpload(params),
  'link/list': () => demoLinkList(),
  'link/add': (params) => demoLinkAdd(params),
  'link/remove': (params) => demoLinkRemove(params),
  'link/share': (params) => demoLinkShare(params),
}

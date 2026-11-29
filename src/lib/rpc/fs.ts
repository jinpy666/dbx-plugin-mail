/**
 * 本地文件域 API：目录浏览、本地读取、上传暂存与附件保存
 * （从 lib/rpc.ts 拆出，类型与方法保持不变）。
 */

import { call, NETWORK_TIMEOUT } from './common'
import type { DraftAttachment } from './compose'

export interface DirEntry {
  name: string
  path: string
  size?: number
  mtime?: number
}

export interface DirListing {
  path: string
  parent: string
  entries: DirEntry[]
  roots: DirEntry[]
  shortcuts: DirEntry[]
  writable: boolean
}

/* ---------------- 文件系统 ---------------- */

export function listDirs(path = ''): Promise<DirListing> {
  return call('fs/dirs', { path })
}

export function listFiles(path = ''): Promise<{ items: DirEntry[] }> {
  return call('fs/files', { path })
}

export function readLocalFile(path: string): Promise<{
  name: string
  path: string
  mime: string
  size: number
  dataBase64: string
}> {
  return call('fs/readFile', { path }, NETWORK_TIMEOUT)
}

export function saveUpload(name: string, dataBase64: string): Promise<DraftAttachment> {
  return call('fs/saveUpload', { name, dataBase64 }, NETWORK_TIMEOUT)
}

export function defaultDir(): Promise<{ path: string }> {
  return call('fs/defaultDir')
}

export function saveAttachment(params: {
  messageId: number
  index: number
  dir: string
  filename: string
}): Promise<{ path: string }> {
  return call('fs/saveAttachment', params, NETWORK_TIMEOUT)
}

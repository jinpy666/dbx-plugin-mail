import { call } from './common'

/**
 * PGP 域 RPC：`pgp/status`、`pgp/keys`、`pgp/sign|encrypt|decrypt`。
 * 引擎侧为 GnuPG 子进程桥；demo 模式走 pgpHandlers。
 */

export interface PgpStatus {
  available: boolean
  version?: string
  binary?: string
  error?: string
}

export interface PgpKeyInfo {
  fingerprint: string
  uids: string[]
  hasSecret: boolean
  createdAt?: number
}

export async function pgpStatus(): Promise<PgpStatus> {
  return call('pgp/status', {})
}

export async function pgpKeys(params: { secretOnly?: boolean } = {}): Promise<{ keys: PgpKeyInfo[] }> {
  return call('pgp/keys', params)
}

export async function pgpSign(params: {
  text: string
  keyFingerprint?: string
  passphrase?: string
}): Promise<{ signed: string }> {
  return call('pgp/sign', params)
}

export async function pgpEncrypt(params: {
  text: string
  toFingerprints: string[]
  sign?: boolean
  signFingerprint?: string
  passphrase?: string
}): Promise<{ encrypted: string }> {
  return call('pgp/encrypt', params)
}

export async function pgpDecrypt(params: {
  text: string
  passphrase?: string
}): Promise<{ decrypted: string; verified?: boolean }> {
  return call('pgp/decrypt', params)
}



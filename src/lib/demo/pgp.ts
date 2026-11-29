/**
 * demo 模式 PGP handlers：模拟 GnuPG 桥（探测可用、密钥两条、
 * 签名/加密/解密以可逆文本变形模拟，保证 UI 流程可演示）。
 *
 * 变形口径：签名产物是 `BEGIN PGP SIGNED MESSAGE`（明文 + base64 签名块），
 * 加密产物是 `BEGIN PGP MESSAGE`（base64 正文），解密按块类型反向还原。
 * 与真机 gpg 的 armor 结构一致，Reader/Composer 的检测逻辑在 demo 与真机
 * 两种模式下走同一条 UI 路径。
 */

import { installDemoThread, now, hour } from './data'
import type { PgpKeyInfo, PgpStatus } from '../rpc/pgp'

const STATUS: PgpStatus = { available: true, version: '2.4.5 (demo)', binary: '/usr/bin/gpg' }

const KEYS: PgpKeyInfo[] = [
  { fingerprint: 'AB12CD34EF5660789ABCDEF0123456789ABCDEF0', uids: ['演示用户 <demo@fernwood.example>'], hasSecret: true, createdAt: 1700000000000 },
  { fingerprint: 'CD34EF56AB12789012CDEF34567890ABCDEF1234', uids: ['同事甲 <colleague@fernwood.example>'], hasSecret: false, createdAt: 1700100000000 },
]

const BEGIN_SIGNED = '-----BEGIN PGP SIGNED MESSAGE-----'
const BEGIN_SIGNATURE = '-----BEGIN PGP SIGNATURE-----'
const BEGIN_MESSAGE = '-----BEGIN PGP MESSAGE-----'
const END_MESSAGE = '-----END PGP MESSAGE-----'

/* ---------------- UTF-8 安全的 base64 ---------------- */

function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text)
  let binary = ''
  bytes.forEach((byte) => {
    binary += String.fromCharCode(byte)
  })
  return btoa(binary)
}

function base64ToUtf8(value: string): string {
  const binary = atob(value)
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0))
  return new TextDecoder().decode(bytes)
}

/** armor 正文按 64 字符折行（与真机 armor 一致的观感）。 */
function armorWrap(value: string): string {
  return (value.match(/.{1,64}/g) ?? []).join('\n')
}

/* ---------------- 模拟 gpg 产物 ---------------- */

function demoSign(text: string): string {
  return [
    BEGIN_SIGNED,
    'Hash: SHA256',
    '',
    text,
    BEGIN_SIGNATURE,
    '',
    armorWrap(utf8ToBase64(text)),
    '=demo',
    '-----END PGP SIGNATURE-----',
  ].join('\n')
}

function demoEncrypt(text: string): string {
  return [BEGIN_MESSAGE, 'Version: demo', '', armorWrap(utf8ToBase64(text)), END_MESSAGE].join('\n')
}

/** 取 BEGIN/END 标记之间的原始段（找不到返回 null）。 */
function armorSegment(text: string, begin: string, end: string): string | null {
  const start = text.indexOf(begin)
  if (start < 0) return null
  const stop = text.indexOf(end, start)
  const body = stop >= 0 ? text.slice(start + begin.length, stop) : text.slice(start + begin.length)
  return body
}

/** demo 解密：SIGNED 块取明文段，MESSAGE 块 base64 反解。 */
function demoDecrypt(text: string): { decrypted: string; verified: boolean } {
  if (text.includes(BEGIN_SIGNED)) {
    const segment = armorSegment(text, BEGIN_SIGNED, BEGIN_SIGNATURE) ?? ''
    const lines = segment.split('\n')
    // 跳过 `Hash: SHA256` 头部与随后的空行，其余是明文。
    let index = 0
    while (index < lines.length && lines[index].trim() !== '') index += 1
    const body = lines.slice(index + 1).join('\n').replace(/\n+$/, '')
    if (!body.trim()) throw new Error('未识别的 PGP 签名块（demo）')
    // demo 产物视为签名可信（真机由 gpg stderr 的校验信息推断）。
    return { decrypted: body, verified: true }
  }
  if (text.includes(BEGIN_MESSAGE)) {
    const segment = armorSegment(text, BEGIN_MESSAGE, END_MESSAGE) ?? ''
    const payload = segment
      .split('\n')
      .filter((line) => line.trim() && !/^[A-Za-z-]+: /.test(line))
      .join('')
    if (!payload) throw new Error('未识别的 PGP 数据块（demo）')
    return { decrypted: base64ToUtf8(payload), verified: true }
  }
  throw new Error('未识别的 PGP 数据块（demo 仅支持 armor 文本）')
}

/* ---------------- demo 邮件 fixture ----------------
 * 注入一封加密演示邮件到 Archive，让「阅读器 → 解密 → 原文切换」链路
 * 在 demo 模式完整可达（check29）。用 Archive 而非 Inbox，避免影响既有
 * 检查对收件箱线程数的假设。 */

let pgpMailInstalled = false
function ensurePgpMail() {
  if (pgpMailInstalled) return
  pgpMailInstalled = true
  installDemoThread({
    accountId: 1,
    mailboxRole: 'archive',
    subject: '加密的项目简报',
    fromName: '同事甲',
    fromAddr: 'colleague@fernwood.example',
    to: ['dana@fernwood.example'],
    date: now - 3 * hour,
    snippet: '（OpenPGP 加密邮件，点击解密查看）',
    body: demoEncrypt('这是解密后的项目简报正文：DBX Mail 的 OpenPGP 桥按 optional 降级接入，解密成功。'),
    unread: false,
  })
}
ensurePgpMail()

/* ---------------- handlers ---------------- */

export const pgpHandlers: Record<string, (params: Record<string, unknown>) => Promise<unknown>> = {
  'pgp/status': async () => STATUS,
  'pgp/keys': async () => ({ keys: KEYS }),
  'pgp/sign': async (params) => {
    const text = String(params.text ?? '')
    if (!text.trim()) throw new Error('签名内容不能为空')
    return { signed: demoSign(text) }
  },
  'pgp/encrypt': async (params) => {
    const text = String(params.text ?? '')
    if (!text.trim()) throw new Error('加密内容不能为空')
    const to = params.toFingerprints
    if (!Array.isArray(to) || to.filter((item) => String(item).trim()).length === 0) {
      throw new Error('加密收件人指纹不能为空')
    }
    return { encrypted: demoEncrypt(text) }
  },
  'pgp/decrypt': async (params) => {
    const text = String(params.text ?? '')
    if (!text.trim()) throw new Error('解密内容不能为空')
    return demoDecrypt(text)
  },
}

/* UI 检查探针（仅 demo 模式存在）：暴露与 pgpHandlers 同款变形函数，供
 * mail-ui-check29 直接断言「发送产物含变形正文」。真实引擎模式无此探针。 */
if (typeof window !== 'undefined') {
  ;(window as unknown as Record<string, unknown>).__dbxDemoPgp = { demoSign, demoEncrypt, demoDecrypt }
}

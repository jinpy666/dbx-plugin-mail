/**
 * 演示模式：发送身份 / 命名签名 / 模板 fixture 与 handler
 *
 * fixture：2 个身份、2 个签名、3 个模板（内存态，刷新即还原）。
 * handler 只在本文件导出，`demo/index.ts` 的接线由集成者完成
 * （方法 → 导出函数映射见批次报告）。
 */

import type { NamedSignature, SenderIdentity, SignatureDefaults, Snippet } from '../rpc/identity'

const demoIdentityDefaults = { cc: [], bcc: [] }

const demoIdentities: SenderIdentity[] = [
  {
    accountId: 1,
    email: 'dana@fernwood.example',
    displayName: 'Dana Reyes',
    replyToEmail: null,
    isPrimary: true,
    isProviderDefault: true,
    verificationStatus: 'accepted',
    lastSyncedAt: Date.now() - 60_000,
    source: 'provider',
    deliveryStatus: 'confirmed',
    deliveryError: null,
    bcc: [],
    cc: [],
  },
  {
    accountId: 1,
    email: 'product@fernwood.example',
    displayName: '产品团队',
    replyToEmail: 'support@fernwood.example',
    isPrimary: false,
    isProviderDefault: false,
    verificationStatus: 'accepted',
    lastSyncedAt: Date.now() - 60_000,
    source: 'manual',
    deliveryStatus: 'confirmed',
    deliveryError: null,
    bcc: [],
    cc: [{ name: null, email: 'pm@fernwood.example' }],
  },
]

const demoSignatures: NamedSignature[] = [
  {
    id: 'sig-demo-1',
    accountId: 1,
    name: 'Dana Reyes',
    html: '<div>Dana Reyes<br>Head of Product, Fernwood</div>',
  },
  {
    id: 'sig-demo-2',
    accountId: 1,
    name: '产品团队',
    html: '<div>产品团队 · 数字化中心</div>',
  },
]

const demoSignatureDefaults: Record<number, SignatureDefaults> = {
  1: { newId: 'sig-demo-1', replyId: null },
}

const demoSnippets: Snippet[] = [
  { id: 1, name: '问候', shortcut: ';hi', subject: null, bodyText: '您好！\n\n祝好', usageCount: 12 },
  { id: 2, name: '会议邀请', shortcut: ';mtg', subject: '会议邀请', bodyText: '您好！\n\n想约 30 分钟同步一下进展，附件是建议议程。', usageCount: 5 },
  { id: 3, name: '致歉回复', shortcut: null, subject: null, bodyText: '抱歉回复晚了，已确认相关事项。', usageCount: 2 },
]

let snippetSeq = 4

const lower = (value: unknown) => String(value ?? '').trim().toLowerCase()
const sameEmail = (left: unknown, right: unknown) => lower(left) === lower(right) && lower(left) !== ''

/* ---------------- identity/* ---------------- */

export function demoIdentityList(params: Record<string, unknown>): Promise<unknown> {
  const accountId = Number(params.accountId)
  return Promise.resolve({
    items: demoIdentities.filter((identity) => identity.accountId === accountId),
    defaultEmail:
      demoIdentities.find((identity) => identity.accountId === accountId && identity.isProviderDefault)
        ?.email ?? null,
    accountCopies: demoIdentityDefaults,
  })
}

export function demoIdentitySave(params: Record<string, unknown>): Promise<unknown> {
  const identity = (params.identity ?? params) as Record<string, unknown>
  const accountId = Number(params.accountId)
  const email = String(identity.email ?? '').trim()
  if (!email) return Promise.reject(new Error('缺少身份邮箱地址'))
  const cc = Array.isArray(identity.cc)
    ? (identity.cc as string[]).map((value) => ({ name: null, email: String(value).trim() }))
    : undefined
  const bcc = Array.isArray(identity.bcc)
    ? (identity.bcc as string[]).map((value) => ({ name: null, email: String(value).trim() }))
    : undefined
  let saved = demoIdentities.find(
    (item) => item.accountId === accountId && sameEmail(item.email, email),
  )
  if (!saved) {
    saved = {
      accountId,
      email,
      displayName: null,
      replyToEmail: null,
      isPrimary: false,
      isProviderDefault: false,
      verificationStatus: 'accepted',
      lastSyncedAt: Date.now(),
      source: 'manual',
      deliveryStatus: 'unknown',
      deliveryError: null,
      bcc: [],
      cc: [],
    }
    demoIdentities.push(saved)
  }
  if (identity.displayName !== undefined) saved.displayName = String(identity.displayName) || null
  if (identity.replyTo !== undefined) saved.replyToEmail = String(identity.replyTo) || null
  if (cc) saved.cc = cc
  if (bcc) saved.bcc = bcc
  return Promise.resolve({ identity: saved })
}

export function demoIdentityDelete(params: Record<string, unknown>): Promise<unknown> {
  const accountId = Number(params.accountId)
  const index = demoIdentities.findIndex(
    (item) => item.accountId === accountId && sameEmail(item.email, params.email),
  )
  if (index < 0) return Promise.reject(new Error('身份不存在或由服务端管理'))
  if (demoIdentities[index].isPrimary) {
    return Promise.reject(new Error('主身份由服务端管理，不能在这里删除'))
  }
  demoIdentities.splice(index, 1)
  return Promise.resolve({ deleted: true })
}

export function demoIdentityDefault(params: Record<string, unknown>): Promise<unknown> {
  const accountId = Number(params.accountId)
  const target = demoIdentities.find(
    (item) => item.accountId === accountId && sameEmail(item.email, params.email),
  )
  if (!target) return Promise.reject(new Error('身份不存在'))
  demoIdentities.forEach((item) => {
    if (item.accountId === accountId) item.isProviderDefault = item === target
  })
  return Promise.resolve({ ok: true })
}

/* ---------------- signature/* ---------------- */

export function demoSignatureList(params: Record<string, unknown>): Promise<unknown> {
  const accountId = Number(params.accountId)
  return Promise.resolve({
    items: demoSignatures.filter((signature) => signature.accountId === accountId),
    defaults: demoSignatureDefaults[accountId] ?? { newId: null, replyId: null },
  })
}

export function demoSignatureSave(params: Record<string, unknown>): Promise<unknown> {
  const accountId = Number(params.accountId)
  const name = String(params.name ?? '').trim()
  if (!name) return Promise.reject(new Error('缺少签名名称'))
  const body = String(params.body ?? params.html ?? '')
  const id = typeof params.id === 'string' && params.id ? params.id : `sig-demo-${Date.now()}`
  let saved = demoSignatures.find((item) => item.id === id && item.accountId === accountId)
  if (!saved) {
    saved = { id, accountId, name, html: body }
    demoSignatures.push(saved)
  } else {
    saved.name = name
    saved.html = body
  }
  const defaults = demoSignatureDefaults[accountId] ?? { newId: null, replyId: null }
  demoSignatureDefaults[accountId] = defaults
  if (params.isDefaultNew === true) defaults.newId = id
  if (params.isDefaultNew === false && defaults.newId === id) defaults.newId = null
  if (params.isDefaultReply === true) defaults.replyId = id
  if (params.isDefaultReply === false && defaults.replyId === id) defaults.replyId = null
  return Promise.resolve({ signature: saved, defaults })
}

export function demoSignatureDelete(params: Record<string, unknown>): Promise<unknown> {
  const accountId = Number(params.accountId)
  const id = String(params.id ?? '')
  const index = demoSignatures.findIndex(
    (item) => item.id === id && item.accountId === accountId,
  )
  if (index >= 0) demoSignatures.splice(index, 1)
  const defaults = demoSignatureDefaults[accountId]
  if (defaults) {
    if (defaults.newId === id) defaults.newId = null
    if (defaults.replyId === id) defaults.replyId = null
  }
  return Promise.resolve({ deleted: true })
}

/* ---------------- snippet/* ---------------- */

export function demoSnippetList(): Promise<unknown> {
  return Promise.resolve({ items: [...demoSnippets].sort((left, right) => right.usageCount - left.usageCount) })
}

export function demoSnippetSave(params: Record<string, unknown>): Promise<unknown> {
  const snippet = (params.snippet ?? params) as Record<string, unknown>
  const name = String(snippet.name ?? '').trim()
  if (!name) return Promise.reject(new Error('缺少模板名称'))
  const rawId = Number(snippet.id) || 0
  const body = String(snippet.body ?? snippet.bodyText ?? '')
  const shortcut = snippet.shortcut ? String(snippet.shortcut) : null
  const subject = snippet.subject ? String(snippet.subject) : null
  let saved = rawId ? demoSnippets.find((item) => item.id === rawId) : undefined
  if (!saved) {
    saved = { id: snippetSeq++, name, shortcut, subject, bodyText: body, usageCount: 0 }
    demoSnippets.push(saved)
  } else {
    saved.name = name
    saved.shortcut = shortcut
    saved.subject = subject
    saved.bodyText = body
  }
  return Promise.resolve({ snippet: saved })
}

export function demoSnippetDelete(params: Record<string, unknown>): Promise<unknown> {
  const id = Number(params.id)
  const index = demoSnippets.findIndex((item) => item.id === id)
  if (index >= 0) demoSnippets.splice(index, 1)
  return Promise.resolve({ deleted: true })
}

export function demoSnippetUse(params: Record<string, unknown>): Promise<unknown> {
  const snippet = demoSnippets.find((item) => item.id === Number(params.id))
  if (snippet) snippet.usageCount += 1
  return Promise.resolve({ ok: true })
}

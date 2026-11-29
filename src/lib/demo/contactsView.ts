/**
 * 演示模式：联系人视图（contact/* 域）
 *
 * fixture：10 位联系人（含 1 个同步冲突、1 条只读地址簿条目、2 条邮件派生
 * 建议）、1 条已连接的 CardDAV 连接、vCard 导入预览样例（4 新 + 2 重复）。
 * 姓名与邮箱复用 demo/data.ts 的邮件人物，保持演示数据自洽。
 *
 * 由 demo/index.ts 的 demoInvoke 接线（contact/* 各 case 转到本文件）；
 * 旧 contacts/list（只读参与者列表）仍走 demo/mail.ts 的 demoContactsList。
 */

import { delay } from './data'
import type {
  ContactAddressBook,
  ContactConnection,
  ContactImportRow,
  ContactRecord,
} from '../rpc/contacts'

/* ---------------- fixture ---------------- */

let seq = 100

const demoContacts: ContactRecord[] = [
  {
    id: 1,
    name: 'Priya Raman',
    email: 'priya@fernwood.example',
    phone: '{{PHONE_9zvkpkto}}',
    company: 'Fernwood 工作室',
    jobTitle: '设计负责人',
    website: 'https://fernwood.example/priya',
    birthday: '{{DATE_9kx3d2ga}}',
    postalAddress: '盐湖路 12 号，Fernwood',
    notes: '季度设计评审与会者，偏好简洁的邮件。',
    tags: '同事,设计',
    isFavorite: true,
    interactions: 42,
    lastInteracted: 1764172800000,
    accountIds: [1, 2],
    isManaged: true,
    revision: 3,
    emails: [
      { key: 'EMAIL;PREF=1', value: 'priya@fernwood.example', label: '工作', preference: 1 },
      { key: 'EMAIL;TYPE=HOME', value: 'priya@cp.example', label: '个人', preference: 100 },
    ],
    phones: [{ key: 'TEL;CELL', value: '{{PHONE_9zvkpkto}}', label: '手机', preference: 1 }],
    source: 'Fernwood CardDAV',
    readOnly: false,
    sync: 'synced',
    photoHash: 'demo-priya',
  },
  {
    id: 2,
    name: 'Jonas Weber',
    email: 'jonas@fernwood.example',
    phone: '{{PHONE_9zvkpkto}}',
    company: 'Fernwood 工作室',
    jobTitle: '前端工程师',
    website: '',
    birthday: '',
    postalAddress: '',
    notes: '',
    tags: '同事',
    isFavorite: false,
    interactions: 27,
    lastInteracted: 1764086400000,
    accountIds: [1],
    isManaged: true,
    revision: 2,
    emails: [{ key: 'EMAIL;PREF=1', value: 'jonas@fernwood.example', label: '工作', preference: 1 }],
    phones: [],
    source: 'Fernwood CardDAV',
    readOnly: false,
    sync: 'synced',
    photoHash: null,
  },
  {
    id: 3,
    name: '王磊',
    email: 'wang.lei@example.com',
    phone: '{{PHONE_9zvkpkto}}',
    company: '远洋物流',
    jobTitle: '项目经理',
    website: '',
    birthday: '{{DATE_9kx3d2ga}}',
    postalAddress: '{{ADDRESS_w2m6vqtx}}',
    notes: '合同会签走他，抄送财务。',
    tags: '客户',
    isFavorite: false,
    interactions: 18,
    lastInteracted: 1763913600000,
    accountIds: [2],
    isManaged: true,
    revision: 4,
    emails: [{ key: 'EMAIL;PREF=1', value: 'wang.lei@example.com', label: '工作', preference: 1 }],
    phones: [{ key: 'TEL;WORK', value: '+1 555 0173', label: '工作', preference: 2 }],
    source: '本机',
    readOnly: false,
    sync: 'pending',
    photoHash: null,
  },
  {
    id: 4,
    name: '陈琳',
    email: 'lin.chen@example.com',
    phone: '',
    company: '数字化中心',
    jobTitle: '系统架构师',
    website: 'https://example.com/~lin.chen',
    birthday: '',
    postalAddress: '科创园 5 号楼',
    notes: '本地改了手机号，服务器同周也更新了名片。',
    tags: '同事',
    isFavorite: false,
    interactions: 15,
    lastInteracted: 1763827200000,
    accountIds: [2],
    isManaged: true,
    revision: 3,
    emails: [{ key: 'EMAIL;PREF=1', value: 'lin.chen@example.com', label: '工作', preference: 1 }],
    phones: [{ key: 'TEL;CELL', value: '{{PHONE_9zvkpkto}}', label: '手机', preference: 1 }],
    source: 'Exmail CardDAV',
    readOnly: false,
    sync: 'conflict',
    photoHash: null,
  },
  {
    id: 5,
    name: 'Dana Reyes',
    email: 'dana@fernwood.example',
    phone: '',
    company: 'Fernwood 工作室',
    jobTitle: '产品负责人',
    website: '',
    birthday: '',
    postalAddress: '',
    notes: '',
    tags: '团队',
    isFavorite: true,
    interactions: 51,
    lastInteracted: 1764172800000,
    accountIds: [1],
    isManaged: true,
    revision: 1,
    emails: [{ key: 'EMAIL;PREF=1', value: 'dana@fernwood.example', label: '工作', preference: 1 }],
    phones: [],
    source: 'Fernwood CardDAV',
    readOnly: false,
    sync: 'synced',
    photoHash: null,
  },
  {
    id: 6,
    name: '赵敏',
    email: 'zhao.min@example.com',
    phone: '',
    company: '',
    jobTitle: '',
    website: '',
    birthday: '',
    postalAddress: '',
    notes: '',
    tags: '',
    isFavorite: false,
    interactions: 9,
    lastInteracted: 1763395200000,
    accountIds: [2],
    isManaged: true,
    revision: 1,
    emails: [{ key: 'EMAIL;PREF=1', value: 'zhao.min@example.com', label: '', preference: 1 }],
    phones: [],
    source: null,
    readOnly: false,
    sync: 'local',
    photoHash: null,
  },
  {
    id: 7,
    name: 'Tomas Silva',
    email: 'tomas@allotment.example',
    phone: '',
    company: 'Allotment 社区农场',
    jobTitle: '',
    website: 'https://allotment.example',
    birthday: '',
    postalAddress: '',
    notes: '',
    tags: '社区',
    isFavorite: false,
    interactions: 6,
    lastInteracted: 1763136000000,
    accountIds: [1],
    isManaged: true,
    revision: 2,
    emails: [{ key: 'EMAIL;PREF=1', value: 'tomas@allotment.example', label: '工作', preference: 1 }],
    phones: [],
    source: 'Fernwood CardDAV（只读）',
    readOnly: true,
    sync: 'synced',
    photoHash: null,
  },
  {
    id: -11,
    name: 'Mara Okafor',
    email: 'mara.okafor@example.com',
    phone: '',
    company: '',
    jobTitle: '',
    website: '',
    birthday: '',
    postalAddress: '',
    notes: '',
    tags: '',
    isFavorite: false,
    interactions: 12,
    lastInteracted: 1763740800000,
    accountIds: [1],
    isManaged: false,
    revision: 0,
    emails: [],
    phones: [],
    source: null,
    readOnly: false,
    sync: 'local',
    photoHash: null,
  },
  {
    id: -12,
    name: 'Prof. Kemi Adeyemi',
    email: 'k.adeyemi@uni.example',
    phone: '',
    company: '',
    jobTitle: '',
    website: '',
    birthday: '',
    postalAddress: '',
    notes: '',
    tags: '',
    isFavorite: false,
    interactions: 4,
    lastInteracted: 1763222400000,
    accountIds: [2],
    isManaged: false,
    revision: 0,
    emails: [],
    phones: [],
    source: null,
    readOnly: false,
    sync: 'local',
    photoHash: null,
  },
  {
    id: -13,
    name: 'CP Comboios',
    email: 'bilhetes@cp.example',
    phone: '',
    company: '',
    jobTitle: '',
    website: '',
    birthday: '',
    postalAddress: '',
    notes: '',
    tags: '',
    isFavorite: false,
    interactions: 3,
    lastInteracted: 1763049600000,
    accountIds: [1],
    isManaged: false,
    revision: 0,
    emails: [],
    phones: [],
    source: null,
    readOnly: false,
    sync: 'local',
    photoHash: null,
  },
]

let demoConnections: ContactConnection[] = [
  {
    connectionId: 1,
    accountId: 1,
    kind: 'carddav',
    status: 'connected',
    addressbook: 'https://card.fernwood.example/dav/',
    url: 'https://card.fernwood.example/dav/',
    username: 'dana@fernwood.example',
    enabled: true,
    lastError: null,
  },
]

const demoBooks: ContactAddressBook[] = [
  {
    id: 1,
    accountId: 1,
    url: 'https://card.fernwood.example/dav/fernwood/',
    displayName: 'Fernwood 团队',
    readOnly: false,
    enabled: true,
    isDefault: true,
    lastSyncedAt: 1764172800000,
  },
  {
    id: 2,
    accountId: 1,
    url: 'https://card.fernwood.example/dav/vendors/',
    displayName: '供应商（只读）',
    readOnly: true,
    enabled: true,
    isDefault: false,
    lastSyncedAt: 1764086400000,
  },
]

/** vCard 导入预览样例：4 位新联系人 + 2 位与已有条目重复 */
const demoImportPreview: ContactImportRow[] = [
  { name: 'Priya Raman', email: 'priya@fernwood.example', emails: ['priya@fernwood.example', 'p.sharma@cp.example'], isNew: false, conflict: true },
  { name: 'Jonas Weber', email: 'jonas@fernwood.example', emails: ['jonas@fernwood.example'], isNew: false, conflict: true },
  { name: '赵敏', email: 'zhao.min.work@example.com', emails: ['zhao.min.work@example.com'], isNew: true, conflict: false },
  { name: 'Tomas Silva', email: 'tomas.vcf@allotment.example', emails: ['tomas.vcf@allotment.example'], isNew: true, conflict: false },
  { name: 'GitHub', email: 'notifications@github.com', emails: ['notifications@github.com'], isNew: true, conflict: false },
  { name: 'CP Comboios', email: 'bilhetes.vcf@cp.example', emails: ['bilhetes.vcf@cp.example'], isNew: true, conflict: false },
]

/** 1×1 透明 PNG（演示头像占位） */
const DEMO_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='

/* ---------------- helpers ---------------- */

function textMatch(record: ContactRecord, query: string): boolean {
  const q = query.trim().toLowerCase()
  if (!q) return true
  const haystack = [
    record.name,
    record.email,
    record.phone,
    record.company,
    record.jobTitle,
    record.notes,
    record.tags,
    ...record.emails.map((value) => value.value),
    ...record.phones.map((value) => value.value),
  ]
    .join('\n')
    .toLowerCase()
  return q.split(/\s+/).every((token) => haystack.includes(token))
}

function sortName(record: ContactRecord): string {
  return (record.name || record.email || '').toLowerCase()
}

/** Google Contacts 演示授权：2 秒后变成功 */
let googleJobStartedAt = 0

function stamp(): string {
  const date = new Date()
  const pad = (value: number) => String(value).padStart(2, '0')
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  )
}

/* ---------------- handlers（由 demo/index.ts 接线） ---------------- */

export function demoContactList(params: Record<string, unknown>): Promise<unknown> {
  const query = String(params.query ?? '')
  const accountId = Number(params.accountId ?? 0)
  const favoritesOnly = Boolean(params.favoritesOnly)
  const suggestionsOnly = Boolean(params.suggestionsOnly)
  const offset = Math.max(0, Number(params.offset ?? 0))
  const limit = Math.max(1, Number(params.limit ?? 60))

  let items = demoContacts.filter((record) => textMatch(record, query))
  if (accountId > 0) items = items.filter((record) => record.accountIds.includes(accountId))
  if (favoritesOnly) items = items.filter((record) => record.isFavorite)
  if (suggestionsOnly) items = items.filter((record) => !record.isManaged)
  items = [...items].sort((a, b) => {
    if (a.isFavorite !== b.isFavorite) return a.isFavorite ? -1 : 1
    return sortName(a).localeCompare(sortName(b))
  })
  const total = items.length
  return Promise.resolve({
    items: items.slice(offset, offset + limit),
    total,
    favoriteCount: demoContacts.filter((record) => record.isFavorite).length,
    suggestionCount: demoContacts.filter((record) => !record.isManaged).length,
    accounts: [1, 2].map((id) => ({
      accountId: id,
      count: demoContacts.filter((record) => record.accountIds.includes(id)).length,
    })),
    nextCursor: null,
  })
}

export function demoContactSave(params: Record<string, unknown>): Promise<unknown> {
  const node = (params.contact ?? {}) as Partial<ContactRecord>
  const name = String(node.name ?? '').trim()
  const email = String(node.email ?? '').trim()
  if (!name && !email) return Promise.reject(new Error('联系人至少要有姓名或邮箱'))

  const existing = node.id ? demoContacts.find((record) => record.id === Number(node.id)) : undefined
  if (existing) {
    if (existing.readOnly) return Promise.reject(new Error('该联系人来自只读地址簿'))
    existing.name = name || email
    existing.email = email
    existing.phone = String(node.phone ?? '')
    existing.company = String(node.company ?? '')
    existing.jobTitle = String(node.jobTitle ?? '')
    existing.website = String(node.website ?? '')
    existing.birthday = String(node.birthday ?? '')
    existing.postalAddress = String(node.postalAddress ?? '')
    existing.notes = String(node.notes ?? '')
    existing.tags = String(node.tags ?? '')
    existing.isFavorite = Boolean(node.isFavorite)
    existing.emails = Array.isArray(node.emails)
      ? node.emails.map((value, index) => ({
          key: value.key || `EMAIL;DEMO-${index}`,
          value: value.value,
          label: value.label || '',
          preference: value.preference || 100,
        }))
      : existing.emails
    existing.phones = Array.isArray(node.phones)
      ? node.phones.map((value, index) => ({
          key: value.key || `TEL;DEMO-${index}`,
          value: value.value,
          label: value.label || '',
          preference: value.preference || 100,
        }))
      : existing.phones
    existing.revision += 1
    if (existing.sync === 'conflict') existing.sync = 'synced'
    return delay({ contact: { ...existing } }, 120)
  }

  const record: ContactRecord = {
    id: seq++,
    name: name || email,
    email,
    phone: String(node.phone ?? ''),
    company: String(node.company ?? ''),
    jobTitle: String(node.jobTitle ?? ''),
    website: String(node.website ?? ''),
    birthday: String(node.birthday ?? ''),
    postalAddress: String(node.postalAddress ?? ''),
    notes: String(node.notes ?? ''),
    tags: String(node.tags ?? ''),
    isFavorite: Boolean(node.isFavorite),
    interactions: 0,
    lastInteracted: null,
    accountIds: [1],
    isManaged: true,
    revision: 1,
    emails: Array.isArray(node.emails)
      ? node.emails.map((value, index) => ({
          key: value.key || `EMAIL;DEMO-${index}`,
          value: value.value,
          label: value.label || '',
          preference: value.preference || 100,
        }))
      : email
        ? [{ key: '', value: email, label: '', preference: 1 }]
        : [],
    phones: Array.isArray(node.phones)
      ? node.phones.map((value, index) => ({
          key: value.key || `TEL;DEMO-${index}`,
          value: value.value,
          label: value.label || '',
          preference: value.preference || 100,
        }))
      : [],
    source: null,
    readOnly: false,
    sync: 'local',
    photoHash: null,
  }
  demoContacts.push(record)
  return delay({ contact: { ...record } }, 120)
}

export function demoContactDelete(params: Record<string, unknown>): Promise<unknown> {
  const id = Number(params.id ?? 0)
  const index = demoContacts.findIndex((record) => record.id === id)
  if (index >= 0) {
    if (demoContacts[index].readOnly) return Promise.reject(new Error('该联系人来自只读地址簿'))
    demoContacts.splice(index, 1)
  }
  return Promise.resolve({ deleted: true })
}

export function demoContactSuggest(params: Record<string, unknown>): Promise<unknown> {
  const text = String(params.text ?? '').trim().toLowerCase()
  if (!text) return Promise.resolve({ items: [] })
  const limit = Math.max(1, Number(params.limit ?? 8))
  const items = demoContacts
    .filter((record) => textMatch(record, text))
    .sort((a, b) => b.interactions - a.interactions)
    .slice(0, limit)
    .map((record) => ({ name: record.name, email: record.email, interactions: record.interactions }))
  return Promise.resolve({ items })
}

export function demoContactAutocomplete(params: Record<string, unknown>): Promise<unknown> {
  const text = String(params.text ?? '').trim().toLowerCase()
  if (!text) return Promise.resolve({ items: [] })
  const limit = Math.max(1, Number(params.limit ?? 8))
  const items = demoContacts
    .filter(
      (record) =>
        record.name.toLowerCase().startsWith(text) || record.email.toLowerCase().startsWith(text),
    )
    .slice(0, limit)
    .map((record) => ({ name: record.name, email: record.email, interactions: 0 }))
  return Promise.resolve({ items })
}

export function demoContactPhoto(params: Record<string, unknown>): Promise<unknown> {
  const hash = String(params.hash ?? '')
  if (!hash) return Promise.resolve({ dataBase64: null, mime: null })
  const known = demoContacts.some((record) => record.photoHash === hash)
  if (!known) return Promise.resolve({ dataBase64: null, mime: null })
  return Promise.resolve({ dataBase64: DEMO_PNG_BASE64, mime: 'image/png' })
}

export function demoContactImportPreview(_params: Record<string, unknown>): Promise<unknown> {
  return delay(
    {
      preview: demoImportPreview.map((row) => ({ ...row, emails: [...row.emails] })),
      counts: {
        new: demoImportPreview.filter((row) => row.isNew).length,
        duplicates: demoImportPreview.filter((row) => row.conflict).length,
        unreadable: 0,
      },
      problem: null,
    },
    150,
  )
}

export function demoContactImport(params: Record<string, unknown>): Promise<unknown> {
  const strategy = String(params.strategy ?? 'merge')
  const accountId = Number(params.accountId ?? 0) || 1
  let imported = 0
  let merged = 0
  let copied = 0
  let skipped = 0

  for (const row of demoImportPreview) {
    const saved = demoContacts.find(
      (record) =>
        record.emails.some((value) => value.value.toLowerCase() === row.email.toLowerCase()),
    )
    if (!saved) {
      demoContacts.push({
        id: seq++,
        name: row.name,
        email: row.email,
        phone: '',
        company: '',
        jobTitle: '',
        website: '',
        birthday: '',
        postalAddress: '',
        notes: '（演示导入）',
        tags: '',
        isFavorite: false,
        interactions: 0,
        lastInteracted: null,
        accountIds: [accountId],
        isManaged: true,
        revision: 1,
        emails: row.emails.map((value, index) => ({
          key: index === 0 ? 'EMAIL;PREF=1' : `EMAIL;TYPE=EXTRA${index}`,
          value,
          label: '',
          preference: index === 0 ? 1 : 100,
        })),
        phones: [],
        source: null,
        readOnly: false,
        sync: 'local',
        photoHash: null,
      })
      imported += 1
      if (strategy === 'copy') copied += 1
      continue
    }
    if (strategy === 'new') {
      skipped += 1
      continue
    }
    if (strategy === 'copy') {
      demoContacts.push({
        ...saved,
        id: seq++,
        email: row.email,
        emails: row.emails.map((value, index) => ({
          key: index === 0 ? 'EMAIL;PREF=1' : `EMAIL;TYPE=EXTRA${index}`,
          value,
          label: '',
          preference: index === 0 ? 1 : 100,
        })),
        revision: 1,
        source: null,
        readOnly: false,
        sync: 'local',
      })
      copied += 1
      continue
    }
    // merge：补上已有条目缺的邮箱
    for (const value of row.emails) {
      if (!saved.emails.some((entry) => entry.value.toLowerCase() === value.toLowerCase())) {
        saved.emails.push({ key: '', value, label: '导入', preference: 100 })
      }
    }
    saved.revision += 1
    merged += 1
  }
  return delay(
    { ok: true, imported, merged, copied, skipped, unreadable: 0 },
    250,
  )
}

export function demoContactExport(params: Record<string, unknown>): Promise<unknown> {
  const dir = String(params.dir ?? '')
  if (!dir) return Promise.reject(new Error('缺少导出目录'))
  const bytes = demoContacts.reduce(
    (sum, record) => sum + record.emails.length * 24 + 48,
    0,
  )
  return delay(
    { path: `${dir}/contacts-${stamp()}.vcf`, bytes, count: demoContacts.length },
    200,
  )
}

export function demoContactResolve(params: Record<string, unknown>): Promise<unknown> {
  const id = Number(params.id ?? 0)
  const record = demoContacts.find((item) => item.id === id)
  if (!record) return Promise.reject(new Error('联系人不存在'))
  record.sync = 'synced'
  record.revision += 1
  return delay({ contact: { ...record } }, 150)
}

export function demoContactConnections(): Promise<unknown> {
  return Promise.resolve({ items: demoConnections.map((item) => ({ ...item })) })
}

export function demoContactConnect(params: Record<string, unknown>): Promise<unknown> {
  const accountId = Number(params.accountId ?? 0)
  if (!accountId) return Promise.reject(new Error('缺少 accountId'))
  const kind = String(params.kind ?? 'carddav')
  if (kind === 'google') {
    googleJobStartedAt = Date.now()
    return delay(
      {
        pending: true,
        connection: null,
        connectionId: accountId,
        authorizeUrl: 'https://accounts.google.com/o/oauth2/auth?response_type=code&demo=1',
      },
      200,
    )
  }
  const url = String(params.url ?? '').trim()
  const username = String(params.username ?? '').trim()
  if (!url || !username) return Promise.reject(new Error('CardDAV 需要服务器地址与用户名'))
  if (!String(params.password ?? '').trim()) {
    return Promise.reject(new Error('CardDAV 需要应用专用密码'))
  }
  demoConnections = demoConnections.filter((item) => item.accountId !== accountId)
  const connection: ContactConnection = {
    connectionId: accountId,
    accountId,
    kind: 'carddav',
    status: 'connected',
    addressbook: url,
    url,
    username,
    enabled: true,
    lastError: null,
  }
  demoConnections.push(connection)
  return delay(
    {
      pending: false,
      connection: { ...connection },
      addressbooks: demoBooks.map((book) => ({ ...book, accountId })),
    },
    400,
  )
}

export function demoContactConnectStatus(params: Record<string, unknown>): Promise<unknown> {
  const connectionId = Number(params.connectionId ?? 0)
  if (!googleJobStartedAt) return Promise.resolve({ status: 'idle' })
  if (Date.now() - googleJobStartedAt < 2000) {
    return Promise.resolve({ status: 'pending' })
  }
  googleJobStartedAt = 0
  demoConnections = demoConnections.filter((item) => item.accountId !== connectionId)
  const connection: ContactConnection = {
    connectionId,
    accountId: connectionId,
    kind: 'google',
    status: 'connected',
    addressbook: 'google-contacts',
    url: 'google-contacts',
    username: '',
    enabled: true,
    lastError: null,
  }
  demoConnections.push(connection)
  return Promise.resolve({
    status: 'connected',
    connection: { ...connection },
    addressbooks: demoBooks.map((book) => ({ ...book, accountId: connectionId })),
  })
}

export function demoContactDisconnect(params: Record<string, unknown>): Promise<unknown> {
  const connectionId = Number(params.connectionId ?? 0)
  demoConnections = demoConnections.filter((item) => item.connectionId !== connectionId)
  return Promise.resolve({ ok: true })
}

export function demoContactSetEnabled(params: Record<string, unknown>): Promise<unknown> {
  const connectionId = Number(params.connectionId ?? 0)
  const enabled = Boolean(params.enabled)
  const connection = demoConnections.find((item) => item.connectionId === connectionId)
  if (!connection) return Promise.reject(new Error('连接不存在'))
  connection.enabled = enabled
  connection.status = enabled ? 'connected' : 'disabled'
  return delay({ ok: true, enabled }, 120)
}

export function demoContactAddressbooks(params: Record<string, unknown>): Promise<unknown> {
  const connectionId = Number(params.connectionId ?? 0)
  return Promise.resolve({
    items: demoBooks.filter((book) => book.accountId === connectionId).map((book) => ({ ...book })),
  })
}

export function demoContactClearSuggestions(): Promise<unknown> {
  const removed = demoContacts.filter((record) => !record.isManaged).length
  for (let index = demoContacts.length - 1; index >= 0; index -= 1) {
    if (!demoContacts[index].isManaged) demoContacts.splice(index, 1)
  }
  return Promise.resolve({ removed })
}

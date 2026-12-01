#!/usr/bin/env node
/**
 * 默认引擎（flectar core）Graph 纯后台账户：后续能力的端到端验证。
 *
 * 覆盖 v0.1.19 补上的三项能力，全程只打本机 scripts/mock-graph.mjs：
 *
 *   F1 文件夹管理：新建（根级/嵌套）、重命名、删除回写到服务器；
 *      重名 409、系统文件夹拒绝、服务端删除后本地表同步
 *   F2 服务端搜索：`mail/searchServer` 找到本机窗口之外的历史邮件
 *      （mock 的 /__test/injectSearch 注入只被 $search 看到、不参与 delta 的邮件），
 *      结果落成本地标题行、本地搜索也能看到、分页游标可续搜
 *   F3 草稿回写：`draft/save` 把草稿上传到服务器「草稿」文件夹；再次保存替换旧草稿
 *      （不重复）；`draft/delete` 从服务器删除
 *
 * 需要 debug 构建（端点覆盖只在 debug 构建生效）：npm run backend:dev
 *
 * 用法：node scripts/graph-app-followups-check.mjs [--bin <path>] [--only F1,F2,F3]
 */
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startMockGraph } from './mock-graph.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function arg(name, fallback = '') {
  const index = process.argv.indexOf(`--${name}`)
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback
}

function findBinary() {
  const explicit = arg('bin')
  if (explicit) return resolve(explicit)
  const candidates = [join(root, 'backend/target/debug/backend'), join(root, 'backend/target/debug/backend.exe')]
  const found = candidates.find((file) => {
    try {
      return statSync(file).isFile()
    } catch {
      return false
    }
  })
  if (!found) {
    console.error('找不到 debug 后端可执行文件，请先运行 npm run backend:dev 或 --bin 指定路径')
    process.exit(2)
  }
  return found
}

const binary = findBinary()
if (/[\\/]release[\\/]/.test(binary)) {
  console.log(`SKIP：${binary} 是 release 构建，不含 mock 端点覆盖（需要 debug 构建：npm run backend:dev）`)
  process.exit(0)
}

const only = new Set(
  arg('only')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean),
)
const wanted = (phase) => only.size === 0 || only.has(phase)

const SECRET = 'app-secret-check'
const HOST_EMAIL = 'graph-app@example.com'
const HOST_MAILBOX = 'appuser@example.com'
const CONNECTION_ID = 'conn-graph-followups-1'

const mock = await startMockGraph()
const tempDirs = []
const sidecars = []

function tempDir(tag) {
  const dir = mkdtempSync(join(tmpdir(), `dbx-mail-graph-followups-${tag}-`))
  tempDirs.push(dir)
  return dir
}

function lifecycle({ secret = SECRET, id = CONNECTION_ID } = {}) {
  return {
    provider: { id: 'io.dbx.mail.connection', databaseType: 'mail' },
    connection: {
      id,
      name: 'M365 纯后台',
      external_config: {
        kind: 'graph',
        auth_mode: 'app',
        email: HOST_EMAIL,
        client_id: 'mock-client',
        tenant_id: 'mock-tenant',
        user_id: HOST_MAILBOX,
      },
      connection_secrets: { client_secret: secret },
    },
    runtime: {},
  }
}

function startSidecar(dataDir) {
  const env = {
    ...process.env,
    DBX_PLUGIN_DATA_DIR: dataDir,
    RUST_BACKTRACE: '1',
    DBX_MAIL_TEST_ENDPOINTS: '1',
    DBX_MAIL_AUTHORIZE_BASE: mock.authorizeBase,
    DBX_MAIL_GRAPH_BASE: mock.graphBase,
    DBX_MAIL_SECRET_FILE: '1',
  }
  delete env.MAIL_ENGINE
  const child = spawn(binary, [], { env, stdio: ['pipe', 'pipe', 'pipe'] })
  let buffer = ''
  let stderrText = ''
  let nextId = 1
  const pending = new Map()
  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8')
    let index
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (!line) continue
      let message
      try {
        message = JSON.parse(line)
      } catch {
        continue
      }
      if (message.id !== undefined && pending.has(message.id)) {
        const { done, fail } = pending.get(message.id)
        pending.delete(message.id)
        if (message.error) fail(Object.assign(new Error(message.error.message), { rpc: message.error }))
        else done(message.result)
      }
    }
  })
  child.stderr.on('data', (chunk) => {
    stderrText += chunk.toString('utf8')
  })
  const sidecar = {
    dataDir,
    stderr: () => stderrText,
    call(method, params = {}, timeout = 30000) {
      const id = nextId++
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
      return new Promise((resolvePromise, rejectPromise) => {
        const timer = setTimeout(() => {
          pending.delete(id)
          rejectPromise(new Error(`timeout: ${method}`))
        }, timeout)
        pending.set(id, {
          done: (value) => {
            clearTimeout(timer)
            resolvePromise(value)
          },
          fail: (error) => {
            clearTimeout(timer)
            rejectPromise(error)
          },
        })
      })
    },
    async try(method, params = {}, timeout = 30000) {
      try {
        return { result: await sidecar.call(method, params, timeout) }
      } catch (error) {
        return { error }
      }
    },
    async stop() {
      const exited = new Promise((done) => child.once('exit', done))
      child.stdin.end()
      setTimeout(() => child.kill(), 1500).unref()
      await exited
    },
  }
  sidecars.push({ sidecar, child })
  return sidecar
}

/* ------------------------------ 断言工具 ------------------------------ */

const outcomes = []
const failures = []

function check(name, ok, detail = '') {
  const passed = Boolean(ok)
  outcomes.push({ name, passed })
  console.log(`  ${passed ? 'ok  ' : 'FAIL'} ${name}${detail ? `  ${detail}` : ''}`)
  if (!passed) failures.push(name)
}

function short(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  return text && text.length > 300 ? `${text.slice(0, 300)}…` : text
}

async function waitFor(fn, timeoutMs = 30000, intervalMs = 300) {
  const deadline = Date.now() + timeoutMs
  let last = null
  while (Date.now() < deadline) {
    try {
      last = await fn()
      if (last) return last
    } catch {
      last = null
    }
    await new Promise((done) => setTimeout(done, intervalMs))
  }
  return null
}

async function mockJson(path, init) {
  const response = await fetch(`${mock.base}${path}`, init)
  return response.json()
}

const mockInjectSearch = (spec) =>
  mockJson('/__test/injectSearch', { method: 'POST', body: JSON.stringify(spec), headers: { 'content-type': 'application/json' } })

/** 服务器当前状态里某文件夹的邮件主题 */
async function serverSubjects(folderId) {
  const state = await mockJson('/__test/state')
  return (state.folders.find((item) => item.id === folderId)?.messages ?? []).map((message) => message.subject)
}

async function foldersOf(sc, accountId) {
  const list = await sc.call('mailbox/list', { accountId, includeHidden: true })
  return list?.items ?? []
}

/* ------------------------------ 主流程 ------------------------------ */

const mainDir = tempDir('main')
const sc = startSidecar(mainDir)
let accountId = 0

try {
  const init = await sc.call('plugin/initialize', { protocolVersions: [1, 2] })
  check('握手', init?.protocolVersion === 1 && init?.plugin?.id === 'io.dbx.mail', short(init))
  const caps = await sc.call('capabilities/get')
  check('默认后端是 flectar', caps?.engine?.backend === 'flectar', short(caps?.engine))

  const connected = await sc.call('connection/connect', lifecycle(), 60000)
  check('connect 成功', connected?.success === true, short(connected))
  const bound = await sc.call('account/byConnection', { connectionId: CONNECTION_ID })
  accountId = Number(bound?.account?.id ?? 0)
  check('byConnection 绑定到账户', accountId > 0, short(bound))

  // 首轮同步：出现收件箱与夹具里的邮件
  const inbox = await waitFor(async () => {
    await sc.try('sync/now', { accountId }, 60000)
    return (await foldersOf(sc, accountId)).find((item) => item.role === 'inbox' && item.accountId === accountId)
  }, 90000)
  check('收件箱出现', Boolean(inbox), short(inbox))

  /* ------------------------------ F1 文件夹管理 ------------------------------ */
  if (wanted('F1')) {
    console.log('\n── F1 文件夹管理 ──')
    const created = await sc.try('mailbox/create', { accountId, name: '跟进验证' })
    check('新建根级文件夹', created.result?.ok === true, short(created.result ?? created.error?.message))
    const rootFolder = await waitFor(async () => (await foldersOf(sc, accountId)).find((item) => item.name === '跟进验证'), 20000)
    check('本地出现新文件夹且可再建子文件夹', rootFolder?.canCreateChildren === true, short(rootFolder))

    const nested = await sc.try('mailbox/create', { accountId, name: '子目录', parentId: rootFolder?.id })
    check('新建嵌套文件夹', nested.result?.ok === true, short(nested.result ?? nested.error?.message))
    const nestedFolder = await waitFor(
      async () => (await foldersOf(sc, accountId)).find((item) => String(item.name).endsWith('/子目录')),
      20000,
    )
    check('本地出现子文件夹', Boolean(nestedFolder?.id), short(nestedFolder))

    // Exchange 允许在收件箱下建子文件夹；能力位必须放行
    const underInbox = await sc.try('mailbox/create', { accountId, name: '收件箱子目录', parentId: inbox?.id })
    check('收件箱下可建子文件夹', underInbox.result?.ok === true, short(underInbox.result ?? underInbox.error?.message))
    const inboxChild = await waitFor(
      async () => (await foldersOf(sc, accountId)).find((item) => String(item.name).endsWith('收件箱子目录')),
      20000,
    )
    if (inboxChild) await sc.try('mailbox/delete', { mailboxId: inboxChild.id })

    const serverFolders = async () => (await mockJson('/__test/state')).folders
    check(
      '服务器上已有该文件夹',
      (await serverFolders()).some((item) => item.displayName === '跟进验证'),
      short((await serverFolders()).map((item) => item.displayName)),
    )

    const renamed = await sc.try('mailbox/rename', { mailboxId: rootFolder?.id, name: '跟进验证改' })
    check('重命名文件夹', renamed.result?.ok === true, short(renamed.result ?? renamed.error?.message))
    const afterRename = await waitFor(async () => (await foldersOf(sc, accountId)).find((item) => item.name === '跟进验证改'), 20000)
    check('本地名称随重命名更新', Boolean(afterRename), short(afterRename?.name))
    const afterResync = await waitFor(async () => {
      await sc.try('sync/now', { accountId }, 30000)
      const folders = await foldersOf(sc, accountId)
      return folders.filter((item) => item.name === '跟进验证改').length === 1 && !folders.some((item) => item.name === '跟进验证') ? folders : null
    }, 30000)
    check('同步后不产生重复文件夹', Boolean(afterResync), short(afterResync?.map((item) => item.name).filter((name) => String(name).includes('跟进'))))

    const duplicate = await sc.try('mailbox/create', { accountId, name: '跟进验证改' })
    check('同级重名被拒绝', Boolean(duplicate.error) && !/panic/i.test(duplicate.error?.message ?? ''), short(duplicate.error?.message ?? duplicate.result))

    const system = await sc.try('mailbox/rename', { mailboxId: inbox?.id, name: '收件箱改' })
    check('系统文件夹不可重命名', Boolean(system.error), short(system.error?.message ?? system.result))
    const systemDelete = await sc.try('mailbox/delete', { mailboxId: inbox?.id })
    check('系统文件夹不可删除', Boolean(systemDelete.error), short(systemDelete.error?.message ?? systemDelete.result))

    const removed = await sc.try('mailbox/delete', { mailboxId: rootFolder?.id })
    check('删除文件夹', removed.result?.ok === true, short(removed.result ?? removed.error?.message))
    const gone = await waitFor(async () => {
      await sc.try('sync/now', { accountId }, 30000)
      const folders = await foldersOf(sc, accountId)
      return folders.some(
        (item) => item.name === '跟进验证改' || String(item.name).endsWith('/子目录'),
      )
        ? null
        : folders
    }, 30000)
    check('本地表不再有该文件夹及其子文件夹', Boolean(gone), short(gone?.map((item) => item.name).filter((name) => String(name).includes('跟进'))))
    check(
      '服务器上该文件夹及其子文件夹已删除',
      !(await serverFolders()).some((item) => item.displayName === '跟进验证改' || item.displayName === '子目录'),
      short((await serverFolders()).map((item) => item.displayName)),
    )
  }

  /* ------------------------------ F2 服务端搜索 ------------------------------ */
  if (wanted('F2')) {
    console.log('\n── F2 服务端搜索 ──')
    // 后端每账户每页上限 25 条：30 封才有第二页
    for (let index = 1; index <= 30; index += 1) {
      await mockInjectSearch({ subject: `历史归档：对账单 2023 第 ${index} 封`, from: `归档${index} <archive${index}@example.com>` })
    }
    const before = await sc.call('mail/search', { query: 'subject:对账单', limit: 50 }).catch(() => null)
    check(
      '搜索前本地没有这些邮件',
      !(before?.items ?? []).some((item) => String(item.subject ?? '').includes('历史归档')),
      short((before?.items ?? []).length),
    )

    const page = await sc.call('mail/searchServer', { query: 'subject:对账单', accountIds: [accountId] }, 120000)
    const items = page?.items ?? []
    const cursor = page?.cursor ?? {}
    check('服务端搜索返回结果', items.some((item) => String(item.subject ?? '').includes('历史归档')), short(items.length))
    // 一次调用内部沿 @odata.nextLink 翻到「没有新邮件」为止（每页 25，预算 20 页）
    check('沿 nextLink 取回整批结果', items.length === 30, short(items.length))
    check('结果取完时不留游标', Object.keys(cursor).length === 0, short(cursor))

    const local = await waitFor(async () => {
      const found = await sc.call('mail/search', { query: 'subject:对账单', limit: 50 })
      return (found?.items ?? []).filter((item) => String(item.subject ?? '').includes('历史归档')).length >= 30 ? found : null
    }, 30000)
    check('搜索结果落成本地标题行，本地搜索可见', Boolean(local), short((local?.items ?? []).length))

    const opened = await waitFor(async () => {
      const threads = await sc.call('mail/search', { query: 'subject:对账单', limit: 50 })
      const thread = (threads?.items ?? []).find((item) => String(item.subject ?? '').includes('历史归档'))
      if (!thread) return null
      const detail = await sc.call('mail/open', { id: thread.latestId })
      return detail?.htmlBody?.includes('正文') ? detail : null
    }, 30000)
    check('搜索命中的邮件可读正文（按需下载）', Boolean(opened), short(opened?.messageId))
  }

  /* ------------------------------ F3 草稿回写 ------------------------------ */
  if (wanted('F3')) {
    console.log('\n── F3 草稿回写 ──')
    const saved = await sc.call('draft/save', {
      accountId,
      subject: '草稿回写验证',
      toAddrs: ['peer@example.com'],
      bodyHtml: '<p>hi</p>',
    })
    check('保存草稿', Number(saved?.id) > 0, short(saved))
    const draftId = Number(saved?.id ?? 0)

    const uploaded = await waitFor(async () => {
      await sc.try('sync/now', { accountId }, 30000)
      const subjects = await serverSubjects('f-drafts')
      return subjects.find((subject) => subject.includes('草稿回写验证')) ? subjects : null
    }, 45000)
    check('草稿上传到服务器「草稿」文件夹', Boolean(uploaded), short(uploaded))

    const updated = await sc.call('draft/save', {
      accountId,
      id: draftId,
      subject: '草稿回写验证 v2',
      toAddrs: ['peer@example.com'],
      bodyHtml: '<p>hi again</p>',
    })
    check('再次保存草稿', Number(updated?.id) === draftId, short(updated))
    const replaced = await waitFor(async () => {
      await sc.try('sync/now', { accountId }, 30000)
      const subjects = await serverSubjects('f-drafts')
      const v2 = subjects.filter((subject) => subject.includes('草稿回写验证 v2'))
      const v1 = subjects.filter((subject) => subject.includes('草稿回写验证') && !subject.includes('v2'))
      return v2.length === 1 && v1.length === 0 ? subjects : null
    }, 45000)
    check('更新替换旧草稿，不重复', Boolean(replaced), short(replaced))

    const deleted = await sc.call('draft/delete', { id: draftId })
    check('删除草稿', deleted?.ok === true, short(deleted))
    const gone = await waitFor(async () => {
      await sc.try('sync/now', { accountId }, 30000)
      const subjects = await serverSubjects('f-drafts')
      return subjects.some((subject) => subject.includes('草稿回写验证')) ? null : subjects
    }, 45000)
    check('服务器上的草稿已删除', Boolean(gone), short(gone))
  }

  const stderr = sc.stderr()
  check('侧车 stderr 没有 panic', !/panicked at/.test(stderr), short(stderr))
} finally {
  for (const { sidecar } of sidecars) await sidecar.stop().catch(() => {})
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
  await mock.close()
}

const failed = outcomes.filter((item) => !item.passed)
console.log(`\n${failed.length === 0 ? '全部通过' : `${failed.length} 项失败`}（${outcomes.length} 项检查）`)
if (failed.length > 0) {
  for (const item of failed) console.log(`  FAIL ${item.name}`)
  process.exit(1)
}

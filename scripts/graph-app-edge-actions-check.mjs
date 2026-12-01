#!/usr/bin/env node
/**
 * 默认引擎（flectar core）Graph 纯后台账户：动作队列的边界场景。
 *
 * graph-app-engine-check 覆盖「正常路径」（mock 的 move 不换 id、发送总是回 202）。
 * 本脚本补真实 Graph 才有的、会出事的路径，全程只打本机 scripts/mock-graph.mjs：
 *
 *   S1 移动后邮件换新 id：本地行要跟着换 id，之后的已读/星标要打到新 id，
 *      同步后本地只有一份（不重复）                      mock: /__test/config {moveGivesNewId}
 *   S2 移动遇到 404（邮件已被别的客户端挪走）：本地「幽灵行」要删掉，
 *      同步后只剩真实的那一份，且动作不算失败
 *   S3 目标文件夹已不存在：永久失败并回滚（邮件回到原文件夹）
 *   S4 发送：服务器收下邮件但 202 丢了，「已发送」副本几秒后才出现：
 *      轮询按 Message-ID 查到后收尾（草稿变成已发送行），整个过程只投递一次
 *                                          mock: /__test/config {sendDropsAnswer, sentCopyDelayMs}
 *   S5（--slow）发送结果始终查不到：不自动重发，进「可能已发出」状态；
 *      副本稍后出现、同步后仍只有一份
 *
 * 需要 debug 构建（端点覆盖只在 debug 构建生效）：npm run backend:dev
 *
 * 用法：node scripts/graph-app-edge-actions-check.mjs [--bin <path>] [--slow] [--only S1,S4]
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
const only = new Set(arg('only').split(',').map((item) => item.trim().toUpperCase()).filter(Boolean))
const wanted = (name) => only.size === 0 || only.has(name)

/* ------------------------------ 公共夹具 ------------------------------ */

const SECRET = 'app-secret-check'
const mock = await startMockGraph()
const tempDirs = []
const sidecars = []

function tempDir(tag) {
  const dir = mkdtempSync(join(tmpdir(), `dbx-mail-graph-edge-${tag}-`))
  tempDirs.push(dir)
  return dir
}

function lifecycle({ id, email, mailbox }) {
  return {
    provider: { id: 'io.dbx.mail.connection', databaseType: 'mail' },
    connection: {
      id,
      name: 'M365 纯后台（边界场景）',
      external_config: { kind: 'graph', auth_mode: 'app', email, client_id: 'mock-client', tenant_id: 'mock-tenant', user_id: mailbox },
      connection_secrets: { client_secret: SECRET },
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
  child.stderr.on('data', () => {})
  const sidecar = {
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
      try {
        child.stdin.end()
      } catch {
        /* 已关闭 */
      }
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

const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

async function mockJson(path, body) {
  const init = body === undefined ? undefined : { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }
  const response = await fetch(`${mock.base}${path}`, init)
  return response.json()
}
const mockRequests = async () => (await mockJson('/__test/requests')).items
const mockSent = async () => (await mockJson('/__test/sent')).items

/** 服务器当前状态里按主题找邮件：`{ folder, message }` 或 null */
async function serverMessage(subjectPart) {
  const state = await mockJson('/__test/state')
  for (const folder of state.folders) {
    for (const message of folder.messages) {
      if (message.subject.includes(subjectPart)) return { folder, message }
    }
  }
  return null
}

/** 本机（sidecar）里所有文件夹中主题含 subjectPart 的会话行。 */
async function localCopies(sc, accountId, subjectPart) {
  const folders = (await sc.call('mailbox/list', { accountId, includeHidden: true }))?.items ?? []
  const copies = []
  for (const folder of folders) {
    const list = await sc.try('mail/list', { accountId, mailboxId: folder.id, limit: 50 })
    for (const item of list.result?.items ?? []) {
      if (String(item.subject ?? '').includes(subjectPart)) copies.push({ ...item, mailboxId: folder.id, role: folder.role, mailbox: folder.name })
    }
  }
  return copies
}

/** 新建一个干净的 mock + sidecar + 已连接并同步完的账户。 */
let accountSeq = 0
async function freshAccount(tag) {
  await mockJson('/__test/reset', {})
  const seq = ++accountSeq
  const mailbox = `edge${seq}@example.com`
  const email = `graph-edge-${seq}@example.com`
  const connectionId = `conn-graph-edge-${seq}`
  const sc = startSidecar(tempDir(tag))
  await sc.call('plugin/initialize', { protocolVersions: [1, 2] })
  const connected = await sc.try('connection/connect', lifecycle({ id: connectionId, email, mailbox }), 60000)
  check(`${tag}：connect 成功`, connected.result?.success === true, short(connected.error?.message ?? connected.result))
  const bound = await sc.call('account/byConnection', { connectionId })
  const accountId = bound?.account?.id
  const folders = (await sc.call('mailbox/list', { accountId, includeHidden: true }))?.items ?? []
  await sc.try('sync/now', { accountId }, 40000)
  const byRole = (role) => folders.find((item) => item.role === role)
  const custom = folders.find((item) => item.name === '项目')
  return { sc, accountId, folders, inbox: byRole('inbox'), sent: byRole('sent'), archive: byRole('archive'), custom }
}

async function threadWith(sc, account, subjectPart) {
  return waitFor(async () => {
    const list = await sc.call('mail/list', { accountId: account.accountId, mailboxId: account.inbox.id, limit: 50 })
    return list?.items?.find((item) => String(item.subject ?? '').includes(subjectPart)) ?? null
  }, 30000)
}

/* ------------------------------ 场景 ------------------------------ */

/** S1：移动后邮件换新 id */
async function s1() {
  console.log('S1：移动后邮件换新 id')
  const account = await freshAccount('S1')
  const { sc, accountId, custom } = account
  await mockJson('/__test/config', { moveGivesNewId: true })
  const thread = await threadWith(sc, account, '登录提醒')
  if (!thread || !custom) return check('S1：夹具就绪', false, short({ thread: Boolean(thread), custom: Boolean(custom) }))
  const oldId = (await serverMessage('登录提醒')).message.id

  await sc.call('mail/move', { ids: [thread.latestId], destination: { kind: 'mailbox', mailboxId: custom.id } })
  const moved = await waitFor(async () => {
    const hit = await serverMessage('登录提醒')
    return hit?.folder.id === 'f-custom' ? hit : null
  }, 20000)
  check('S1：服务器上移到了自定义文件夹', Boolean(moved), short(moved?.folder.id))
  check('S1：移动后服务器邮件确实换了新 id（mock 开关生效）', Boolean(moved) && moved.message.id !== oldId, short({ oldId, now: moved?.message.id }))

  // 之后的旗标要打到新 id：旧 id 在服务器上已经没有了
  await sc.call('mail/flags', { ids: [thread.latestId], seen: true, flagged: true })
  const flagged = await waitFor(async () => {
    const hit = await serverMessage('登录提醒')
    return hit?.message.seen === true && hit?.message.flagged === true ? hit : null
  }, 20000)
  check('S1：移动换 id 之后，已读 + 星标仍回写到新 id', Boolean(flagged), short(await serverMessage('登录提醒')))

  // 再移回收件箱：用的也是换过的 id
  await sc.call('mail/move', { ids: [thread.latestId], destination: { kind: 'mailbox', mailboxId: account.inbox.id } })
  const back = await waitFor(async () => (await serverMessage('登录提醒'))?.folder.id === 'f-inbox', 20000)
  check('S1：连续两次移动（第二次用换过的 id）都落到服务器', Boolean(back), short((await serverMessage('登录提醒'))?.folder.id))

  await sc.try('sync/now', { accountId }, 40000)
  await sc.try('sync/now', { accountId }, 40000)
  const copies = await localCopies(sc, accountId, '登录提醒')
  check('S1：同步后本地只有一份（没有因换 id 产生重复行）', copies.length === 1, short(copies.map((item) => item.mailbox)))
  check('S1：这一份在收件箱', copies[0]?.mailboxId === account.inbox.id, short(copies.map((item) => item.mailbox)))
}

/** S2：移动遇到 404（邮件已被别的客户端挪走） */
async function s2() {
  console.log('S2：移动遇到 404（邮件已被别的客户端挪走）')
  const account = await freshAccount('S2')
  const { sc, accountId, custom } = account
  const thread = await threadWith(sc, account, '登录提醒')
  if (!thread || !custom) return check('S2：夹具就绪', false, short({ thread: Boolean(thread), custom: Boolean(custom) }))
  const staleId = (await serverMessage('登录提醒')).message.id
  // 别的客户端把它挪进「项目」，本机还不知道
  await mockJson('/__test/relocate', { id: staleId, toFolderId: 'f-custom' })

  const marker = (await mockRequests()).length
  await sc.call('mail/move', { ids: [thread.latestId], destination: { kind: 'archive' } })
  const attempted = await waitFor(async () => {
    const requests = (await mockRequests()).slice(marker)
    return requests.some((line) => line.startsWith('POST ') && line.includes(`/messages/${staleId}/move`)) ? true : null
  }, 20000)
  check('S2：动作确实拿旧 id 去移动过（得到 404）', Boolean(attempted))
  const server = await serverMessage('登录提醒')
  check('S2：服务器上邮件仍在别的客户端放的地方（没被我们的动作带走）', server?.folder.id === 'f-custom', short(server?.folder.id))

  // 幽灵行（旧 id、挂在「存档」里）必须没有了；同步可能已经把真实那份带进来，所以不要求恰好 0 份
  const settled = await waitFor(async () => {
    const copies = await localCopies(sc, accountId, '登录提醒')
    return copies.every((item) => item.mailboxId !== account.archive.id && item.mailboxId !== account.inbox.id) ? copies : null
  }, 20000)
  check('S2：本地没有留下挂在存档/收件箱里的幽灵行', Boolean(settled), short((await localCopies(sc, accountId, '登录提醒')).map((item) => item.mailbox)))

  await sc.try('sync/now', { accountId }, 40000)
  await sc.try('sync/now', { accountId }, 40000)
  const copies = await localCopies(sc, accountId, '登录提醒')
  check('S2：同步后本地恰好一份', copies.length === 1, short(copies.map((item) => item.mailbox)))
  check('S2：这一份在「项目」（服务器上真实所在的文件夹）', copies[0]?.mailboxId === custom.id, short(copies.map((item) => item.mailbox)))
}

/** S3：目标文件夹已不存在 → 永久失败并回滚 */
async function s3() {
  console.log('S3：目标文件夹已不存在')
  const account = await freshAccount('S3')
  const { sc, accountId } = account
  const thread = await threadWith(sc, account, '登录提醒')
  if (!thread || !account.archive) return check('S3：夹具就绪', false, short({ thread: Boolean(thread), archive: Boolean(account.archive) }))
  // 别的客户端删了「存档」；本机文件夹表还有它（没再同步）
  await mockJson('/__test/dropFolder', { id: 'f-archive' })
  const marker = (await mockRequests()).length
  await sc.call('mail/move', { ids: [thread.latestId], destination: { kind: 'archive' } })
  const attempted = await waitFor(async () => {
    const requests = (await mockRequests()).slice(marker)
    return requests.some((line) => line.startsWith('POST ') && line.includes('/move')) ? true : null
  }, 20000)
  check('S3：动作向服务器发过移动请求（得到 404）', Boolean(attempted))
  // 乐观移动被回滚：邮件回到收件箱，而不是留在一个不存在的存档里
  const rolledBack = await waitFor(async () => {
    const copies = await localCopies(sc, accountId, '登录提醒')
    return copies.length === 1 && copies[0].mailboxId === account.inbox.id ? copies : null
  }, 20000)
  check('S3：永久失败后本地移动被回滚（邮件回到收件箱）', Boolean(rolledBack), short((await localCopies(sc, accountId, '登录提醒')).map((item) => item.mailbox)))
  const server = await serverMessage('登录提醒')
  check('S3：服务器上邮件没动', server?.folder.id === 'f-inbox', short(server?.folder.id))
}

/** 发一封信，返回 { subject, queued }。 */
async function composeSend(sc, accountId, subject) {
  return sc.try(
    'compose/send',
    { accountId, to: ['friend@example.com'], subject, html: `<p>${subject}</p>`, mode: 'delay', delaySeconds: 0 },
    20000,
  )
}

/** S4：202 丢了，副本几秒后才出现 */
async function s4() {
  console.log('S4：发送的 202 丢了，「已发送」副本几秒后才出现')
  const account = await freshAccount('S4')
  const { sc, accountId, sent } = account
  const subject = 'edge send answer lost'
  await mockJson('/__test/config', { sendDropsAnswer: true, sentCopyDelayMs: 5000 })
  const startedAt = Date.now()
  const queued = await composeSend(sc, accountId, subject)
  check('S4：compose/send 入队', queued.result && !queued.error, short(queued.error?.message ?? queued.result))

  const filed = await waitFor(async () => {
    const copies = await localCopies(sc, accountId, subject)
    return copies.some((item) => item.role === 'sent') ? copies : null
  }, 60000, 500)
  const took = Date.now() - startedAt
  check('S4：轮询按 Message-ID 查到副本后，草稿变成「已发送」里的行', Boolean(filed), short(filed?.map((item) => item.mailbox)))
  check('S4：不是立刻判定（至少等过第一次查找的间隔）', took >= 3000, `${took}ms`)
  const delivered = await mockSent()
  check('S4：服务器只收到一次投递（没有重发）', delivered.length === 1, `${delivered.length}`)
  const outbox = await sc.try('outbox/list')
  check('S4：发件箱已空（动作完成，不是失败/可能已发出）', (outbox.result?.items ?? []).length === 0, short(outbox.result?.items))
  const drafts = await localCopies(sc, accountId, subject)
  check('S4：草稿不再留在草稿箱', !drafts.some((item) => item.role === 'drafts'), short(drafts.map((item) => item.mailbox)))

  // 副本随后被同步带进来：仍然只有一份
  await sleep(2500)
  await sc.try('sync/now', { accountId }, 40000)
  await sc.try('sync/now', { accountId }, 40000)
  const after = await localCopies(sc, accountId, subject)
  check('S4：同步带来服务器副本后本地「已发送」仍只有一份', after.filter((item) => item.role === 'sent').length === 1 && after.length === 1, short(after.map((item) => item.mailbox)))
  void sent
}

/** S5（--slow）：发送结果始终查不到 */
async function s5() {
  console.log('S5：发送结果始终查不到（--slow）')
  const account = await freshAccount('S5')
  const { sc, accountId } = account
  const subject = 'edge send never confirmed'
  await mockJson('/__test/config', { sendDropsAnswer: true, sentCopyDelayMs: 75000 })
  const queued = await composeSend(sc, accountId, subject)
  check('S5：compose/send 入队', queued.result && !queued.error, short(queued.error?.message ?? queued.result))
  const uncertain = await waitFor(async () => {
    const outbox = await sc.try('outbox/list')
    return (outbox.result?.items ?? []).find((item) => item.subject === subject && item.status !== 'queued' && item.status !== 'sending') ?? null
  }, 90000, 1000)
  check('S5：轮询用完预算后进入「可能已发出」（不是继续重试）', Boolean(uncertain), short(uncertain))
  await sleep(8000)
  check('S5：之后也没有自动重发', (await mockSent()).length === 1, `${(await mockSent()).length}`)
  const drafts = await localCopies(sc, accountId, subject)
  check('S5：草稿还在（等副本出现后由同步认领）', drafts.length === 1, short(drafts.map((item) => item.mailbox)))
  // 副本出现后同步
  await waitFor(async () => {
    const hit = (await mockJson('/__test/state')).folders.find((folder) => folder.id === 'f-sent')
    return hit?.messages.some((message) => message.subject.includes(subject)) ? true : null
  }, 90000, 1000)
  await sc.try('sync/now', { accountId }, 40000)
  await sc.try('sync/now', { accountId }, 40000)
  const after = await localCopies(sc, accountId, subject)
  check('S5：副本被同步带进来后，本地恰好一份且在「已发送」', after.length === 1 && after[0].role === 'sent', short(after.map((item) => item.mailbox)))
}

async function main() {
  try {
    if (wanted('S1')) await s1()
    if (wanted('S2')) await s2()
    if (wanted('S3')) await s3()
    if (wanted('S4')) await s4()
    if (process.argv.includes('--slow') && wanted('S5')) await s5()
  } catch (error) {
    check('脚本异常中断', false, String(error?.stack ?? error))
  } finally {
    for (const { sidecar, child } of sidecars) {
      if (child.exitCode === null && child.signalCode === null) await sidecar.stop().catch(() => {})
    }
    mock.close()
    if (!process.env.KEEP_TEMP) {
      for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
    } else {
      console.log(`保留临时目录：${tempDirs.join(', ')}`)
    }
  }
  const passed = outcomes.filter((item) => item.passed).length
  console.log(`\n${passed}/${outcomes.length} 项通过`)
  if (failures.length > 0) {
    console.log('失败项：')
    for (const name of failures) console.log(`  - ${name}`)
    process.exit(1)
  }
  process.exit(0)
}

await main()

#!/usr/bin/env node
/**
 * 默认引擎（flectar core）的 Microsoft Graph 纯后台（client_credentials）端到端冒烟。
 *
 * 与其它脚本的分工：
 * - sidecar-check 显式 `MAIL_ENGINE=legacy`，覆盖旧实现的 Graph / 纯后台链路；
 * - engine-check 跑默认引擎，只验证「不接 Graph 的输入要明确报错」等静态面；
 * - 本脚本跑默认引擎（不设 MAIL_ENGINE）+ scripts/mock-graph.mjs，验证宿主连接
 *   （kind=graph / auth_mode=app）与向导纯后台建号真的能收发，且 client secret
 *   对宿主连接只留内存。全程只打本机 mock，不碰真实租户。
 *
 * 覆盖（按阶段）：
 *   1 宿主生命周期：握手 / connection/test / 错误 secret / connect / byConnection /
 *     文件夹 / 同步 / 正文 / 已读星标回写 / 移动与删除 / 发送 / 增量新邮件 /
 *     断开后不再拉取 / 重连 / secret 不落盘（数据目录字节扫描 + 侧车 stderr）
 *   2 向导 account/add（provider=graph + clientSecret + userId）：校验 / 错误 secret / 建号 / 同步
 *   3 重启：宿主连接的 secret 随进程消失（无 secret 不发任何 Graph 请求），
 *     向导账户的持久化注册仍可用，重连后恢复
 *   4 迁移：legacy 引擎建的 oauth2_app 账户，默认引擎启动后迁入 core 并能同步；
 *     secret 不对的旧账户记进迁移 failed 而不是静默丢弃
 *
 * 需要 debug 构建（端点覆盖只在 debug 构建生效；release 构建会被跳过，避免把测试
 * 流量打到真实微软端点）：npm run backend:dev
 *
 * 用法：node scripts/graph-app-engine-check.mjs [--bin <path>] [--phase 1,2,3,4]
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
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
  // debug 优先：端点覆盖只在 debug 构建生效
  const candidates = [
    join(root, 'backend/target/debug/backend'),
    join(root, 'backend/target/debug/backend.exe'),
    join(root, 'backend/target/release/backend'),
    join(root, 'backend/target/release/backend.exe'),
  ]
  const found = candidates.find((file) => {
    try {
      return statSync(file).isFile()
    } catch {
      return false
    }
  })
  if (!found) {
    console.error('找不到后端可执行文件，请先运行 npm run backend:dev 或 --bin 指定路径')
    process.exit(2)
  }
  return found
}

const binary = findBinary()
if (/[\\/]release[\\/]/.test(binary) && !process.argv.includes('--allow-release')) {
  console.log(`SKIP：${binary} 是 release 构建，不含 mock 端点覆盖（需要 debug 构建：npm run backend:dev）`)
  process.exit(0)
}

const phases = new Set(
  arg('phase', '1,2,3,4')
    .split(',')
    .map((item) => Number(item.trim()))
    .filter(Boolean),
)

/* ------------------------------ 公共夹具 ------------------------------ */

/** mock 的应用 secret（mock-graph.mjs 的 state.appSecret 默认值） */
const SECRET = 'app-secret-check'
const WRONG_SECRET = 'definitely-not-the-secret'
const HOST_EMAIL = 'graph-app@example.com'
const HOST_MAILBOX = 'appuser@example.com'
const CONNECTION_ID = 'conn-graph-app-1'
const WIZARD_EMAIL = 'wizard-app@example.com'
const WIZARD_MAILBOX = 'wizard-upn@example.com'

const mock = await startMockGraph()
const tempDirs = []
const sidecars = []

function tempDir(tag) {
  const dir = mkdtempSync(join(tmpdir(), `dbx-mail-graph-app-${tag}-`))
  tempDirs.push(dir)
  return dir
}

/** 宿主 connection-provider 生命周期载荷（kind=graph / auth_mode=app）。 */
function lifecycle({ secret = SECRET, id = CONNECTION_ID, email = HOST_EMAIL, mailbox = HOST_MAILBOX } = {}) {
  return {
    provider: { id: 'io.dbx.mail.connection', databaseType: 'mail' },
    connection: {
      id,
      name: 'M365 纯后台',
      external_config: {
        kind: 'graph',
        auth_mode: 'app',
        email,
        client_id: 'mock-client',
        tenant_id: 'mock-tenant',
        user_id: mailbox,
      },
      connection_secrets: { client_secret: secret },
    },
    runtime: {},
  }
}

/** 拉起侧车（默认引擎；engine='legacy' 仅用于阶段 4 造旧账户）。 */
function startSidecar(dataDir, { engine = '' } = {}) {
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
  if (engine) env.MAIL_ENGINE = engine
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
    /** 调用并把失败收成 `{ error }`（不抛） */
    async try(method, params = {}, timeout = 30000) {
      try {
        return { result: await sidecar.call(method, params, timeout) }
      } catch (error) {
        return { error }
      }
    },
    /** SIGKILL：模拟崩溃/被杀（没有任何清理机会） */
    async kill() {
      const exited = new Promise((done) => child.once('exit', done))
      child.kill('SIGKILL')
      await exited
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

async function mockJson(path, init) {
  const response = await fetch(`${mock.base}${path}`, init)
  return response.json()
}
const mockInject = (spec) =>
  mockJson('/__test/inject', { method: 'POST', body: JSON.stringify(spec), headers: { 'content-type': 'application/json' } })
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

/** 错误文本不得带出 secret，也不得是空/内部占位文本。 */
function clearFailure(error) {
  const message = String(error?.message ?? '')
  return message.length >= 4 && !message.includes(SECRET) && !message.includes(WRONG_SECRET) && !/panic|\[object /i.test(message)
}

async function inboxOf(sc, accountId) {
  const folders = await sc.call('mailbox/list', { accountId, includeHidden: true })
  return folders?.items?.find((item) => item.role === 'inbox' && (item.accountId === accountId || item.accountId === undefined))
}

async function threadsOf(sc, accountId, mailboxId) {
  const list = await sc.call('mail/list', { accountId, mailboxId, limit: 50 })
  return list?.items ?? []
}

/** 一直 sync/now 到 mail/list 里出现该主题（增量可能要两轮） */
async function syncUntilSubject(sc, accountId, mailboxId, subjectPart, timeoutMs = 40000) {
  return waitFor(async () => {
    await sc.try('sync/now', { accountId }, 30000)
    const items = await threadsOf(sc, accountId, mailboxId)
    return items.some((item) => String(item.subject ?? '').includes(subjectPart)) ? items : null
  }, timeoutMs, 500)
}

/** 递归扫描目录里所有文件的字节，找 secret 明文。 */
function filesContaining(dir, needle) {
  const hits = []
  const walk = (current) => {
    for (const name of readdirSync(current)) {
      const full = join(current, name)
      let stat
      try {
        stat = statSync(full)
      } catch {
        continue
      }
      if (stat.isDirectory()) walk(full)
      else if (stat.isFile()) {
        try {
          if (readFileSync(full).includes(needle)) hits.push(full)
        } catch {
          /* 读不了的文件（被占用）跳过 */
        }
      }
    }
  }
  walk(dir)
  return hits
}

/* ------------------------------ 阶段 1：宿主连接 ------------------------------ */

const mainDir = tempDir('main')
let sc = null
let hostAccountId = 0

async function phase1() {
  console.log('阶段 1：宿主连接（kind=graph / auth_mode=app）')
  sc = startSidecar(mainDir)

  const init = await sc.call('plugin/initialize', { protocolVersions: [1, 2] })
  check('握手', init?.protocolVersion === 1 && init?.plugin?.id === 'io.dbx.mail', short(init))
  const caps = await sc.call('capabilities/get')
  check('默认后端是 flectar', caps?.engine?.backend === 'flectar', short(caps?.engine))

  // connection/test：引擎无关的探测，换一次应用令牌
  const testBad = await sc.call('connection/test', lifecycle({ secret: WRONG_SECRET }))
  check('test：错误 secret 失败且信息可读', testBad?.success === false && clearFailure({ message: testBad?.message }), short(testBad))
  const testOk = await sc.call('connection/test', lifecycle())
  check('test：正确 secret 成功', testOk?.success === true, short(testOk))

  // 错误 secret：connect 失败，不建账户、不留绑定
  const badConnect = await sc.try('connection/connect', lifecycle({ secret: WRONG_SECRET }), 40000)
  check('connect：错误 secret 失败且信息可读', badConnect.error && clearFailure(badConnect.error), short(badConnect.error?.message ?? badConnect.result))
  const afterBad = await sc.call('account/byConnection', { connectionId: CONNECTION_ID })
  check('connect 失败后无绑定', afterBad?.account === null, short(afterBad))
  const listAfterBad = await sc.call('account/list')
  check('connect 失败后没有留下账户', !listAfterBad?.items?.some((item) => item.email === HOST_EMAIL), short(listAfterBad?.items?.map((item) => item.email)))

  // 浏览器授权模式的 Graph 连接：明确不支持，话术指向工作台
  const browserLifecycle = lifecycle({ id: 'conn-graph-browser-1', email: 'graph-browser@example.com' })
  browserLifecycle.connection.external_config.auth_mode = 'browser'
  delete browserLifecycle.connection.connection_secrets
  const browser = await sc.try('connection/connect', browserLifecycle)
  check(
    'connect：浏览器授权模式明确不支持（-32004，指向插件工作台）',
    browser.error?.rpc?.code === -32004 && /工作台/.test(browser.error?.message ?? ''),
    short(browser.error?.message ?? browser.result),
  )

  // 正常 connect
  const connected = await sc.try('connection/connect', lifecycle(), 60000)
  check('connect：正确 secret 成功', connected.result?.success === true, short(connected.error?.message ?? connected.result))
  const bound = await sc.call('account/byConnection', { connectionId: CONNECTION_ID })
  const account = bound?.account
  hostAccountId = account?.id ?? 0
  check(
    'byConnection：graph / oauth2_app / 宿主绑定 / 目标邮箱',
    account?.provider === 'graph' &&
      account?.authType === 'oauth2_app' &&
      account?.hostBound === true &&
      account?.email === HOST_EMAIL &&
      account?.userId === HOST_MAILBOX,
    short(account),
  )
  const listed = await sc.call('account/list')
  check('account/list 含该账户', listed?.items?.some((item) => item.id === hostAccountId), short(listed?.items?.map((item) => item.email)))
  if (!hostAccountId) {
    console.log('  （没有账户，后续检查跳过）')
    return
  }

  // 重复 connect 幂等：同一账户
  const again = await sc.try('connection/connect', lifecycle(), 60000)
  const boundAgain = await sc.call('account/byConnection', { connectionId: CONNECTION_ID })
  check('connect 幂等（同一账户）', again.result?.success === true && boundAgain?.account?.id === hostAccountId, short(again.error?.message ?? boundAgain?.account?.id))

  // 已连接时错误 secret 重发 connect：失败，原账户不受影响
  const badAgain = await sc.try('connection/connect', lifecycle({ secret: WRONG_SECRET }), 40000)
  const boundAfterBadAgain = await sc.call('account/byConnection', { connectionId: CONNECTION_ID })
  check('已连接时错误 secret 重连失败，账户保留', badAgain.error && boundAfterBadAgain?.account?.id === hostAccountId, short(badAgain.error?.message ?? badAgain.result))

  // 文件夹
  const folders = await waitFor(async () => {
    const result = await sc.call('mailbox/list', { accountId: hostAccountId, includeHidden: true })
    const items = (result?.items ?? []).filter((item) => item.accountId === hostAccountId)
    return items.some((item) => item.role === 'inbox') ? items : null
  }, 30000)
  const roles = (folders ?? []).map((item) => item.role)
  check('文件夹发现：收件箱/已发送/草稿/已删除/垃圾/存档', ['inbox', 'sent', 'drafts', 'trash', 'junk', 'archive'].every((role) => roles.includes(role)), short(roles))
  check('文件夹发现：自定义文件夹', (folders ?? []).some((item) => item.name === '项目'), short((folders ?? []).map((item) => item.name)))
  const inbox = folders?.find((item) => item.role === 'inbox')
  const sentFolder = folders?.find((item) => item.role === 'sent')
  const customFolder = folders?.find((item) => item.name === '项目')
  if (!inbox) return

  // 同步：夹具三封邮件
  const sync1 = await sc.try('sync/now', { accountId: hostAccountId }, 40000)
  check('首次同步无错误', sync1.result && (sync1.result.errors?.length ?? 0) === 0, short(sync1.error?.message ?? sync1.result?.errors))
  const threads = await waitFor(async () => {
    const items = await threadsOf(sc, hostAccountId, inbox.id)
    const subjects = items.map((item) => String(item.subject ?? '')).join('|')
    return subjects.includes('项目周报') && subjects.includes('登录提醒') ? items : null
  }, 30000)
  check('收件箱拉到 mock 的邮件', Boolean(threads), short(threads?.map((item) => item.subject)))
  const requests = await mockRequests()
  check(
    '走 /users/{目标邮箱}（应用令牌没有 /me）',
    requests.some((line) => line.includes(`/v1.0/users/${HOST_MAILBOX}/`)) && !requests.some((line) => /\/v1\.0\/me(\/|$)/.test(line.split(' ')[1] ?? '')),
    short(requests.slice(0, 4)),
  )
  const loginThread = (threads ?? []).find((item) => String(item.subject).includes('登录提醒'))
  const weeklyThread = (threads ?? []).find((item) => String(item.subject).includes('项目周报'))
  if (!loginThread) return

  // 正文
  const opened = await waitFor(async () => {
    const detail = await sc.call('mail/open', { id: loginThread.latestId })
    return detail?.htmlBody?.includes('正文') ? detail : null
  }, 30000)
  check('mail/open：正文来自 $value 原文', Boolean(opened), short(opened ? opened.messageId : '无正文'))

  // 已读 / 星标回写
  await sc.call('mail/flags', { ids: [loginThread.latestId], seen: true, flagged: true })
  const flagged = await waitFor(async () => {
    const hit = await serverMessage('登录提醒')
    return hit?.message.seen === true && hit?.message.flagged === true ? hit : null
  }, 20000)
  check('标已读 + 星标回写到服务器', Boolean(flagged), short(await serverMessage('登录提醒')))
  await sc.call('mail/flags', { ids: [loginThread.latestId], seen: false, flagged: false })
  const cleared = await waitFor(async () => {
    const hit = await serverMessage('登录提醒')
    return hit?.message.seen === false && hit?.message.flagged === false ? hit : null
  }, 20000)
  check('标未读 + 取消星标回写到服务器', Boolean(cleared), short(await serverMessage('登录提醒')))

  // 移动到自定义文件夹
  if (customFolder) {
    await sc.call('mail/move', { ids: [loginThread.latestId], destination: { kind: 'mailbox', mailboxId: customFolder.id } })
    const moved = await waitFor(async () => (await serverMessage('登录提醒'))?.folder.id === 'f-custom', 20000)
    check('移动到自定义文件夹回写到服务器', Boolean(moved), short((await serverMessage('登录提醒'))?.folder.id))
  } else {
    check('移动到自定义文件夹回写到服务器', false, '没有自定义文件夹')
  }

  // 删除（进已删除邮件）
  if (weeklyThread) {
    await sc.call('mail/move', { ids: [weeklyThread.latestId], destination: { kind: 'trash' } })
    const trashed = await waitFor(async () => {
      const state = await mockJson('/__test/state')
      const deleted = state.folders.find((item) => item.id === 'f-deleted')
      return deleted?.messages.some((message) => message.subject.includes('项目周报')) ? deleted : null
    }, 20000)
    check('删除进已删除邮件（服务器侧）', Boolean(trashed), short((await mockJson('/__test/state')).folders.map((item) => [item.id, item.messages.length])))
  }

  // 发送：走撰写器入口（delaySeconds=0 绕过撤销窗口，仅测试用）
  const sentBefore = (await mockSent()).length
  const sendResult = await sc.try('compose/send', {
    accountId: hostAccountId,
    to: ['friend@example.com'],
    subject: 'graph app engine smoke send',
    html: '<p>SMOKE-BODY</p>',
    mode: 'delay',
    delaySeconds: 0,
  }, 20000)
  check('compose/send 入队', sendResult.result && !sendResult.error, short(sendResult.error?.message ?? sendResult.result))
  const delivered = await waitFor(async () => {
    const sent = await mockSent()
    return sent.length > sentBefore ? sent[sent.length - 1] : null
  }, 40000)
  check(
    '发送到达 mock 的 sendMail（主题与收件人）',
    Boolean(delivered) && /Subject: graph app engine smoke send/i.test(delivered) && /friend@example\.com/.test(delivered),
    short(delivered?.split('\r\n').slice(0, 6)),
  )
  const outbox = await sc.try('outbox/list')
  check('发件箱没有失败项', !(outbox.result?.items ?? []).some((item) => item.status === 'failed'), short(outbox.result?.items?.map((item) => [item.status, item.error])))
  if (sentFolder) {
    // 发送一完成，草稿就原地转成「已发出」行：不用等下一次同步就在已发送里
    const subjectCount = (items) => items.filter((item) => String(item.subject ?? '').includes('graph app engine smoke send')).length
    const immediately = await waitFor(async () => {
      const items = await threadsOf(sc, hostAccountId, sentFolder.id)
      return subjectCount(items) > 0 ? items : null
    }, 8000, 300)
    check('发送完成即出现在已发送（无需等同步）', Boolean(immediately), short((await threadsOf(sc, hostAccountId, sentFolder.id)).map((item) => item.subject)))
    const draftsFolder = folders?.find((item) => item.role === 'drafts')
    if (draftsFolder) {
      const drafts = await threadsOf(sc, hostAccountId, draftsFolder.id)
      check('已发出的邮件不留在草稿箱', subjectCount(drafts) === 0, short(drafts.map((item) => item.subject)))
    }
    const inSent = await syncUntilSubject(sc, hostAccountId, sentFolder.id, 'graph app engine smoke send', 40000)
    check('同步后已发送文件夹出现该邮件', Boolean(inSent), short(inSent?.map((item) => item.subject)))
    // 服务器在 Sent Items 里存的那份被认领到本地行，而不是再插一行
    await sc.try('sync/now', { accountId: hostAccountId }, 30000)
    await sleep(1500)
    await sc.try('sync/now', { accountId: hostAccountId }, 30000)
    const finalSent = await threadsOf(sc, hostAccountId, sentFolder.id)
    check('服务器副本被认领：已发送里恰好一份', subjectCount(finalSent) === 1, short(finalSent.map((item) => item.subject)))
  }

  // 增量新邮件
  await mockInject({ folderId: 'f-inbox', newMessage: { subject: 'injected after connect' } })
  const injected = await syncUntilSubject(sc, hostAccountId, inbox.id, 'injected after connect', 40000)
  check('注入的新邮件经 sync 增量可见', Boolean(injected), short(injected?.map((item) => item.subject)))
  const inboxAfterMove = injected ?? []
  check('已移走的邮件不再出现在收件箱', !inboxAfterMove.some((item) => String(item.subject).includes('登录提醒')), short(inboxAfterMove.map((item) => item.subject)))

  // 断开：幂等；不再用 secret 拉取
  const disconnect = await sc.call('connection/disconnect', { connection: { id: CONNECTION_ID } })
  check('disconnect 成功（纯宿主账户：没有「不会撤销」提示）', disconnect?.success === true && !/不会撤销/.test(disconnect?.message ?? ''), short(disconnect))
  const disconnectAgain = await sc.call('connection/disconnect', { connection: { id: CONNECTION_ID } })
  check('disconnect 幂等', disconnectAgain?.success === true, short(disconnectAgain))
  const unbound = await sc.call('account/byConnection', { connectionId: CONNECTION_ID })
  check('disconnect 后解除绑定', unbound?.account === null, short(unbound))
  const listAfterDisconnect = await sc.call('account/list')
  check('disconnect 后账户行保留（离线可读）', listAfterDisconnect?.items?.some((item) => item.id === hostAccountId && item.hostBound === false), short(listAfterDisconnect?.items?.map((item) => [item.email, item.hostBound])))

  // 断开后只留「手动检查」：不再自动轮询（核心把检查间隔切到 Manual）
  await sleep(1500) // 让断开前最后一轮在途请求落地
  const requestsBefore = (await mockRequests()).length
  await mockInject({ folderId: 'f-inbox', newMessage: { subject: 'injected while disconnected' } })
  await sleep(3500)
  const requestsAfter = (await mockRequests()).slice(requestsBefore)
  check('disconnect 后不再自动检查（无后台 Graph 请求）', requestsAfter.length === 0, short(requestsAfter.slice(0, 3)))

  // 重连：同一账户，恢复同步，拿到断开期间到的邮件
  const reconnected = await sc.try('connection/connect', lifecycle(), 60000)
  const reBound = await sc.call('account/byConnection', { connectionId: CONNECTION_ID })
  check('重连成功且仍是同一账户', reconnected.result?.success === true && reBound?.account?.id === hostAccountId, short(reconnected.error?.message ?? reBound?.account?.id))
  const catchUp = await syncUntilSubject(sc, hostAccountId, inbox.id, 'injected while disconnected', 40000)
  check('重连后同步恢复，拿到断开期间的新邮件', Boolean(catchUp), short(catchUp?.map((item) => item.subject)))

  // secret 不落盘（宿主连接）：数据目录里不得有明文；侧车 stderr 也不得有
  const hits = filesContaining(mainDir, Buffer.from(SECRET))
  check('client secret 不在插件数据目录的任何文件里', hits.length === 0, short(hits))
  check('client secret 不在侧车 stderr 日志里', !sc.stderr().includes(SECRET), '')
}

/* ------------------------------ 阶段 1a：崩溃窗口 ------------------------------ */

/**
 * 宿主 secret 从不经过持久化保管（不是「落盘后再删」）：connect 返回后立刻
 * SIGKILL（模拟崩溃，没有任何清理机会），同一数据目录重启——保管库是加密的，
 * 只能行为性验证：未重连前该账户不得对目标邮箱发任何 Graph 请求，重连后才恢复。
 */
async function phase1Crash() {
  console.log('阶段 1a：崩溃窗口（connect 后 SIGKILL，重启不应自行恢复访问）')
  const dir = tempDir('crash')
  const email = 'crash-app@example.com'
  const mailbox = 'crash-upn@example.com'
  const connectionId = 'conn-graph-crash-1'
  const payload = lifecycle({ id: connectionId, email, mailbox })

  const first = startSidecar(dir)
  await first.call('plugin/initialize', { protocolVersions: [1, 2] })
  const connected = await first.try('connection/connect', payload, 60000)
  check('崩溃测试：connect 成功', connected.result?.success === true, short(connected.error?.message ?? connected.result))
  const bound = await first.call('account/byConnection', { connectionId })
  const accountId = bound?.account?.id
  check('崩溃测试：账户已建且已绑定', Boolean(accountId), short(bound?.account?.id))
  await first.kill()

  const second = startSidecar(dir)
  await second.call('plugin/initialize', { protocolVersions: [1, 2] })
  const listed = await second.call('account/list')
  const account = listed?.items?.find((item) => item.email === email)
  check('崩溃后重启：账户行与绑定仍在', Boolean(account) && account.id === accountId, short(listed?.items?.map((item) => item.email)))
  if (!account) {
    await second.stop()
    return
  }
  await sleep(3000) // 启动期的自动同步窗口
  const marker = (await mockRequests()).length
  await mockInject({ folderId: 'f-inbox', newMessage: { subject: 'after crash without secret' } })
  await second.try('sync/now', { accountId: account.id }, 30000)
  await sleep(2000)
  const requests = (await mockRequests()).slice(marker).filter((line) => line.includes(`/users/${mailbox}/`))
  check('崩溃后重启：未重连前不发任何 Graph 请求（持久化保管里没有 secret）', requests.length === 0, short(requests.slice(0, 3)))
  const inbox = await inboxOf(second, account.id)
  const before = inbox ? await threadsOf(second, account.id, inbox.id) : []
  check('崩溃后重启：未重连前新邮件没有被拉下来', !before.some((item) => String(item.subject ?? '').includes('after crash without secret')), short(before.map((item) => item.subject)))

  const again = await second.try('connection/connect', payload, 60000)
  check('崩溃后重启：重新 connect 成功', again.result?.success === true, short(again.error?.message ?? again.result))
  const caught = inbox ? await syncUntilSubject(second, account.id, inbox.id, 'after crash without secret', 40000) : null
  check('崩溃后重连：恢复同步并拿到新邮件', Boolean(caught), short(caught?.map((item) => item.subject)))
  check('崩溃测试：secret 不在数据目录里', filesContaining(dir, Buffer.from(SECRET)).length === 0, '')
  // 停掉这个侧车：它的自动轮询会和后面阶段抢 mock 的全局 delta 队列
  await second.stop()
}

/* ------------------------------ 阶段 2：向导建号 ------------------------------ */

async function phase2() {
  console.log('阶段 2：向导 account/add（纯后台）')
  if (!sc) {
    sc = startSidecar(mainDir)
    await sc.call('plugin/initialize', { protocolVersions: [1, 2] })
  }
  const base = {
    provider: 'graph',
    email: WIZARD_EMAIL,
    displayName: '向导后台接入',
    tenantId: 'mock-tenant',
    clientId: 'mock-client',
    clientSecret: SECRET,
    userId: WIZARD_MAILBOX,
  }

  const missingUser = await sc.try('account/add', { ...base, userId: '' })
  check('缺目标邮箱报错', missingUser.error && /userId|目标邮箱/.test(missingUser.error.message), short(missingUser.error?.message ?? missingUser.result))
  const missingClient = await sc.try('account/add', { ...base, clientId: '' })
  check('缺 Client ID 报错', missingClient.error && /Client ID/.test(missingClient.error.message), short(missingClient.error?.message ?? missingClient.result))
  const noSecret = await sc.try('account/add', { ...base, clientSecret: '' })
  check('graph 既没授权又没 secret：-32004', noSecret.error?.rpc?.code === -32004, short(noSecret.error?.message ?? noSecret.result))
  const secretOnly = await sc.try('account/add', { ...base, provider: '', imapHost: 'imap.example.com' })
  check('只有 secret 却不是 graph：-32004', secretOnly.error?.rpc?.code === -32004, short(secretOnly.error?.message ?? secretOnly.result))

  const wrong = await sc.try('account/add', { ...base, clientSecret: WRONG_SECRET }, 40000)
  check('错误 secret 建号失败且信息可读', wrong.error && clearFailure(wrong.error), short(wrong.error?.message ?? wrong.result))
  const listAfterWrong = await sc.call('account/list')
  check('失败后没有留下账户', !listAfterWrong?.items?.some((item) => item.email === WIZARD_EMAIL), short(listAfterWrong?.items?.map((item) => item.email)))

  const added = await sc.try('account/add', base, 60000)
  const account = added.result?.account
  check('向导建号成功（graph / oauth2_app）', account?.provider === 'graph' && account?.authType === 'oauth2_app' && account?.email === WIZARD_EMAIL, short(added.error?.message ?? account))
  check('向导账户不是宿主绑定', account?.hostBound === false, short(account?.hostBound))
  if (!account?.id) return
  check('建号后即有文件夹', (added.result?.warnings?.length ?? 0) === 0, short(added.result?.warnings))

  const inbox = await waitFor(async () => inboxOf(sc, account.id), 30000)
  check('向导账户文件夹发现', Boolean(inbox), short(inbox))
  const sync = await sc.try('sync/now', { accountId: account.id }, 40000)
  check('向导账户首次同步无错误', sync.result && (sync.result.errors?.length ?? 0) === 0, short(sync.error?.message ?? sync.result?.errors))
  const threads = inbox ? await waitFor(async () => {
    const items = await threadsOf(sc, account.id, inbox.id)
    return items.length > 0 ? items : null
  }, 30000) : null
  check('向导账户拉到邮件', Boolean(threads), short(threads?.map((item) => item.subject)))

  // 重新登记（同邮箱再 add）幂等：不新增账户
  const readded = await sc.try('account/add', base, 60000)
  const listAfterReadd = await sc.call('account/list')
  check(
    '同邮箱再次 add 幂等（不重复建号）',
    readded.result?.account?.id === account.id && listAfterReadd.items.filter((item) => item.email === WIZARD_EMAIL).length === 1,
    short(readded.error?.message ?? readded.result?.account?.id),
  )

  // account/update 轮换 secret：错误的被拒绝（联网探测），正确的接受且账户仍能同步
  const rotateBad = await sc.try('account/update', { id: account.id, clientSecret: WRONG_SECRET }, 40000)
  check('account/update：错误的新 secret 被拒绝', rotateBad.error && clearFailure(rotateBad.error), short(rotateBad.error?.message ?? rotateBad.result))
  const rotateOk = await sc.try('account/update', { id: account.id, clientSecret: SECRET, displayName: '向导后台接入（已轮换）' }, 40000)
  check('account/update：正确的新 secret 被接受', !rotateOk.error, short(rotateOk.error?.message ?? rotateOk.result))
  const syncAfterRotate = await sc.try('sync/now', { accountId: account.id }, 40000)
  check('轮换 secret 后仍能同步', syncAfterRotate.result && (syncAfterRotate.result.errors?.length ?? 0) === 0, short(syncAfterRotate.error?.message ?? syncAfterRotate.result?.errors))

  // 宿主连接复用向导账户：宿主 secret 只覆盖在内存，向导自己持久化的注册原样保留；
  // 断开后账户回落到自己的注册——所以 disconnect 不能声称「已撤销」。
  const reuseId = 'conn-graph-reuse-1'
  const reuse = await sc.try('connection/connect', lifecycle({ id: reuseId, email: WIZARD_EMAIL, mailbox: WIZARD_MAILBOX }), 60000)
  const reuseBound = await sc.call('account/byConnection', { connectionId: reuseId })
  check('宿主连接复用向导账户（同一账户）', reuse.result?.success === true && reuseBound?.account?.id === account.id, short(reuse.error?.message ?? reuseBound?.account?.id))
  const reuseDisconnect = await sc.call('connection/disconnect', { connection: { id: reuseId } })
  check('复用账户断开：成功且不声称已撤销', reuseDisconnect?.success === true && /不会撤销/.test(reuseDisconnect?.message ?? ''), short(reuseDisconnect))
  wizardAccountId = account.id
}
let wizardAccountId = 0

/* ------------------------------ 阶段 3：重启 ------------------------------ */

async function phase3() {
  console.log('阶段 3：重启后（宿主 secret 只在内存）')
  if (sc) await sc.stop()
  sc = startSidecar(mainDir)
  await sc.call('plugin/initialize', { protocolVersions: [1, 2] })
  const listed = await sc.call('account/list')
  const host = listed?.items?.find((item) => item.email === HOST_EMAIL)
  const wizard = listed?.items?.find((item) => item.email === WIZARD_EMAIL)
  check('重启后账户都在', Boolean(host) && (phases.has(2) ? Boolean(wizard) : true), short(listed?.items?.map((item) => item.email)))
  if (!host) return
  const bound = await sc.call('account/byConnection', { connectionId: CONNECTION_ID })
  check('重启后宿主绑定仍在（连接 id → 账户）', bound?.account?.id === host.id, short(bound))

  // 没有 secret：不得对宿主账户的邮箱发任何 Graph 请求
  await sleep(2500) // 给启动期自动同步一个窗口
  const marker = (await mockRequests()).length
  await mockInject({ folderId: 'f-inbox', newMessage: { subject: 'after restart without secret' } })
  await sc.try('sync/now', { accountId: host.id }, 30000)
  await sleep(1500)
  const requests = (await mockRequests()).slice(marker)
  const hostRequests = requests.filter((line) => line.includes(`/users/${HOST_MAILBOX}/`))
  check('重启后未重连：宿主账户不发 Graph 请求（secret 不在盘上）', hostRequests.length === 0, short(hostRequests.slice(0, 3)))

  if (wizard) {
    // 向导账户的注册是持久化的：重启后仍能自己同步
    const inbox = await waitFor(async () => inboxOf(sc, wizard.id), 20000)
    const seen = inbox ? await syncUntilSubject(sc, wizard.id, inbox.id, 'after restart without secret', 40000) : null
    const wizardRequests = (await mockRequests()).slice(marker).filter((line) => line.includes(`/users/${WIZARD_MAILBOX}/`))
    check('重启后向导账户（持久化注册）仍能同步', Boolean(seen) || wizardRequests.length > 0, short(wizardRequests.slice(0, 3)))
    // 释放全局 delta 队列：后面只留宿主账户
    const removed = await sc.try('account/remove', { id: wizard.id })
    check('删除向导账户', !removed.error, short(removed.error?.message ?? removed.result))
  }

  const reconnected = await sc.try('connection/connect', lifecycle(), 60000)
  check('重启后重新 connect 成功', reconnected.result?.success === true, short(reconnected.error?.message ?? reconnected.result))
  const inbox = await waitFor(async () => inboxOf(sc, host.id), 20000)
  await mockInject({ folderId: 'f-inbox', newMessage: { subject: 'after reconnect post restart' } })
  const caught = inbox ? await syncUntilSubject(sc, host.id, inbox.id, 'after reconnect post restart', 40000) : null
  check('重连后拉到新邮件', Boolean(caught), short(caught?.map((item) => item.subject)))
  const hits = filesContaining(mainDir, Buffer.from(SECRET))
  check('重启与重连后 secret 仍不在数据目录里', hits.length === 0, short(hits))
  check('重启后侧车 stderr 不含 secret', !sc.stderr().includes(SECRET), '')

  // 删除宿主账户：持久化注册（若有）一并清掉，再无 secret 残留
  const removedHost = await sc.try('account/remove', { id: host.id })
  check('删除宿主账户', !removedHost.error, short(removedHost.error?.message ?? removedHost.result))
  const left = await sc.call('account/list')
  check('删除后账户列表不含它', !left?.items?.some((item) => item.id === host.id), short(left?.items?.map((item) => item.email)))
}

/* ------------------------------ 阶段 4：迁移 ------------------------------ */

async function phase4() {
  console.log('阶段 4：legacy 纯后台账户迁入默认引擎')
  await mockJson('/__test/reset')
  const dir = tempDir('migrate')
  const legacy = startSidecar(dir, { engine: 'legacy' })
  await legacy.call('plugin/initialize', { protocolVersions: [1] })
  const legacyAdd = await legacy.try('account/add', {
    provider: 'graph',
    email: 'legacy-app@example.com',
    displayName: '旧纯后台',
    tenantId: 'mock-tenant',
    clientId: 'mock-client',
    clientSecret: SECRET,
    userId: 'legacy-upn@example.com',
    verify: true,
  }, 40000)
  check('legacy 建纯后台账户（造迁移源）', legacyAdd.result?.account?.authType === 'oauth2_app', short(legacyAdd.error?.message ?? legacyAdd.result?.account))
  // 另一个 secret 已失效的旧账户：迁移必须记 failed，而不是静默丢弃
  const staleAdd = await legacy.try('account/add', {
    provider: 'graph',
    email: 'legacy-stale@example.com',
    tenantId: 'mock-tenant',
    clientId: 'mock-client',
    clientSecret: WRONG_SECRET,
    userId: 'legacy-stale-upn@example.com',
    verify: false,
  }, 40000)
  check('legacy 建（未校验的）失效 secret 账户', staleAdd.result?.account?.authType === 'oauth2_app', short(staleAdd.error?.message ?? staleAdd.result?.account))
  await legacy.stop()

  const engine = startSidecar(dir)
  await engine.call('plugin/initialize', { protocolVersions: [1, 2] })
  const migration = await waitFor(async () => {
    const result = await engine.call('engine/migration')
    return result?.migration ?? null
  }, 90000, 500)
  check('迁移报告：纯后台账户已导入', migration?.imported?.includes('legacy-app@example.com'), short(migration))
  const failed = (migration?.failed ?? []).find((item) => item.email === 'legacy-stale@example.com')
  check('迁移报告：失效 secret 的账户记入 failed 并带原因', Boolean(failed) && clearFailure({ message: failed.reason }), short(migration?.failed))
  check('迁移报告：纯后台账户不再被「需重新授权」跳过', !(migration?.skipped ?? []).some((item) => item.email === 'legacy-app@example.com'), short(migration?.skipped))

  const listed = await engine.call('account/list')
  const account = listed?.items?.find((item) => item.email === 'legacy-app@example.com')
  check('迁入后 account/list 有该账户（graph / oauth2_app）', account?.provider === 'graph' && account?.authType === 'oauth2_app' && account?.userId === 'legacy-upn@example.com', short(account))
  check('失效 secret 的账户没有被建进 core', !listed?.items?.some((item) => item.email === 'legacy-stale@example.com'), short(listed?.items?.map((item) => item.email)))
  if (account) {
    const inbox = await waitFor(async () => inboxOf(engine, account.id), 30000)
    const threads = inbox ? await waitFor(async () => {
      await engine.try('sync/now', { accountId: account.id }, 40000)
      const items = await threadsOf(engine, account.id, inbox.id)
      return items.length > 0 ? items : null
    }, 40000, 500) : null
    check('迁入的账户能直接同步（无需重新授权）', Boolean(threads), short(threads?.map((item) => item.subject)))
  }
  const hits = filesContaining(dir, Buffer.from(SECRET))
  check('迁移后数据目录里没有 secret 明文', hits.length === 0, short(hits))

  // 幂等：重启后再迁移不重复建号
  await engine.stop()
  const again = startSidecar(dir)
  await again.call('plugin/initialize', { protocolVersions: [1, 2] })
  const second = await waitFor(async () => (await again.call('engine/migration'))?.migration ?? null, 90000, 500)
  const listedAgain = await again.call('account/list')
  check(
    '再次启动迁移幂等（不重复建号）',
    listedAgain?.items?.filter((item) => item.email === 'legacy-app@example.com').length === 1 && !(second?.imported ?? []).includes('legacy-app@example.com'),
    short(second),
  )
}

/* ------------------------------ 主流程 ------------------------------ */

async function main() {
  console.log(`后端：${binary}`)
  console.log(`mock graph：${mock.base}`)
  try {
    if (phases.has(1)) {
      // 崩溃窗口先跑：它的侧车跑完即停，mock 复位后再进主流程，互不抢 delta 队列
      await phase1Crash()
      await mockJson('/__test/reset')
      await phase1()
    }
    if (phases.has(2)) await phase2()
    if (phases.has(3)) await phase3()
    if (phases.has(4)) await phase4()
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

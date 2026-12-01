#!/usr/bin/env node
/**
 * 默认引擎（flectar core）Graph 纯后台账户：同步（收信）侧的边界场景。
 *
 * graph-app-engine-check 覆盖正常路径，graph-app-edge-actions-check 覆盖动作队列。
 * 本脚本补「收信时才出事」的路径，全程只打本机 scripts/mock-graph.mjs：
 *
 *   S1 瞬时失败（$value 回 500）永远不算「放弃」：同一封邮件连续失败 8 轮后仍在重试，
 *      失败记录的计数不涨；故障解除后立刻收下，状态里的提示消失     mock: valueFaults
 *   S2 永久失败（$value 回 400）：失败 5 次后放弃并留下墓碑（不被清掉）；
 *      账户状态和 sync/now 都说「1 message could not be downloaded」；
 *      重新全量读取该文件夹时墓碑里的邮件被跳过；到点（或被问到且隔了一阵）重试，
 *      成功后墓碑与提示都消失；其它邮件始终照常同步
 *   S3 H2 移动后的「已移除」：用户的移动还没到服务器时，旧文件夹的 Removed 不删本地行；
 *      移动不再排队（失败）后，同一个 Removed 才删掉幽灵行
 *                                                                mock: writeFaultStatus
 *   S4 L1 动作失败（写入回 500）不拖垮同步：新邮件照常进来
 *   S5 M2 delta 状态过期（410）后的「空窗」：服务器上静默删掉的邮件，
 *      全量重读之后本地行被清理；没删的还在                      mock: deltaGone, silentRemoveId
 *   S6 M2 全量重读读到空页（可疑）时不清理；下一次正常的全量重读才清理   mock: emptyFresh
 *   S7 M1 邮件历史变长（改库后重启）：delta 链接带着当时的历史边界，变长就重读；
 *      变短或不变不重读；重读后清掉空窗里删掉的邮件
 *   S8 H3 发出去了但本地草稿没收尾：「已发送」里出现同 Message-ID 的邮件，
 *      草稿变成已发送行（不重复、发送动作收尾）
 *
 * S3、S7、S8 要改 SQLite（本机 sqlite3 命令行）；没有 sqlite3 时这几项跳过。
 * 需要 debug 构建（端点覆盖只在 debug 构建生效）：npm run backend:dev
 *
 * 用法：node scripts/graph-app-edge-sync-check.mjs [--bin <path>] [--only S1,S4]
 */
import { execFileSync, spawn } from 'node:child_process'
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

let hasSqlite = true
try {
  execFileSync('sqlite3', ['--version'], { stdio: 'ignore' })
} catch {
  hasSqlite = false
}

function tempDir(tag) {
  const dir = mkdtempSync(join(tmpdir(), `dbx-mail-graph-sync-${tag}-`))
  tempDirs.push(dir)
  return dir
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

const outcomes = []
const failures = []

function check(name, ok, detail = '') {
  const passed = Boolean(ok)
  outcomes.push({ name, passed })
  console.log(`  ${passed ? 'ok  ' : 'FAIL'} ${name}${detail ? `  ${detail}` : ''}`)
  if (!passed) failures.push(name)
}

function skip(name, why) {
  console.log(`  skip ${name}  ${why}`)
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
const mockPost = (path, body) =>
  mockJson(path, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } })
const mockInject = (spec) => mockPost('/__test/inject', spec)
const mockConfig = (patch) => mockPost('/__test/config', patch)
const mockRequests = async () => (await mockJson('/__test/requests')).items
const deltaRequests = async () => (await mockJson('/__test/deltaRequests')).items

/** 服务器当前状态里按主题找邮件 id */
async function serverId(subjectPart) {
  const state = await mockJson('/__test/state')
  for (const folder of state.folders) {
    const hit = folder.messages.find((message) => message.subject.includes(subjectPart))
    if (hit) return hit.id
  }
  return null
}

/** 某封邮件被取过多少次原文（GET .../$value） */
async function valueRequests(id) {
  return (await mockRequests()).filter((line) => line.startsWith('GET') && line.endsWith(`/messages/${id}/$value`)).length
}

/** 落在邮件历史窗口里的收信时间 */
const recent = (minutesAgo = 5) => new Date(Date.now() - minutesAgo * 60000).toISOString().replace(/\.\d{3}Z$/, 'Z')

/** 往 mock 的文件夹里放一封「最近」的邮件；silent 的只在全量读取里出现，不进增量 */
async function put(subject, { folderId = 'f-inbox', silent = false, messageId, seen = false } = {}) {
  await mockInject({ folderId, newMessage: { subject, received: recent(), silent, messageId, seen } })
  return serverId(subject)
}

function sql(dataDir, query) {
  return execFileSync('sqlite3', ['-cmd', '.timeout 8000', join(dataDir, 'engine', 'flectar-mail.db'), query], { encoding: 'utf8' }).trim()
}

/** 向导 account/add（注册落盘，重启后还在）；before 在建号前布置 mock。 */
async function freshAccount(tag, { before } = {}) {
  await mockJson('/__test/reset')
  if (before) await before()
  const dir = tempDir(tag)
  const sc = startSidecar(dir)
  await sc.call('plugin/initialize', { protocolVersions: [1, 2] })
  const email = `edge-sync-${tag.toLowerCase()}@example.com`
  const added = await sc.try(
    'account/add',
    { provider: 'graph', email, displayName: `边缘同步 ${tag}`, tenantId: 'mock-tenant', clientId: 'mock-client', clientSecret: SECRET, userId: `${tag.toLowerCase()}-upn@example.com` },
    60000,
  )
  const accountId = added.result?.account?.id
  if (!accountId) throw new Error(`建号失败：${short(added.error?.message ?? added.result)}`)
  return { sc, accountId, dir }
}

async function syncNow(sc, accountId) {
  const r = await sc.try('sync/now', { accountId }, 60000)
  const errors = [...(r.result?.errors ?? []), ...(r.result?.reports ?? []).flatMap((report) => report.errors ?? [])]
  const text = [r.error?.message, ...errors.map((item) => (typeof item === 'string' ? item : JSON.stringify(item)))].filter(Boolean).join(' | ')
  return { ...r, text }
}

async function inboxId(sc, accountId) {
  const folders = await sc.call('mailbox/list', { accountId, includeHidden: true })
  return folders?.items?.find((item) => item.role === 'inbox')?.id
}

async function subjectsIn(sc, accountId, mailboxId) {
  const list = await sc.call('mail/list', { accountId, mailboxId, limit: 100 })
  return (list?.items ?? []).map((item) => String(item.subject ?? ''))
}

async function threadOf(sc, accountId, mailboxId, subjectPart) {
  const list = await sc.call('mail/list', { accountId, mailboxId, limit: 100 })
  return (list?.items ?? []).find((item) => String(item.subject ?? '').includes(subjectPart)) ?? null
}

async function lastError(sc, accountId) {
  const list = await sc.call('account/list')
  return String(list?.items?.find((item) => item.id === accountId)?.lastError ?? '')
}

const has = (subjects, part) => subjects.some((subject) => subject.includes(part))

/* ------------------------------ S1：瞬时失败不放弃 ------------------------------ */

async function s1() {
  console.log('S1 瞬时失败（5xx）永远不算放弃')
  let id = null
  const { sc, accountId, dir } = await freshAccount('S1', {
    before: async () => {
      id = await put('EDGE-TRANSIENT', { silent: true })
      await mockConfig({ valueFaults: { [id]: { status: 500, times: -1 } } })
    },
  })
  const inbox = await inboxId(sc, accountId)
  let last = null
  for (let round = 0; round < 8; round += 1) last = await syncNow(sc, accountId)
  const tries = await valueRequests(id)
  check('S1：连续失败 8 轮后仍在重试（取原文次数 ≥ 8）', tries >= 8, `${tries}`)
  check('S1：失败期间 sync/now 说有邮件没下来', /could not be downloaded/.test(last.text), short(last.text))
  check('S1：账户状态里有同样的提示', /could not be downloaded/.test(await lastError(sc, accountId)), await lastError(sc, accountId))
  check('S1：失败的邮件没有进本地', !has(await subjectsIn(sc, accountId, inbox), 'EDGE-TRANSIENT'))
  check('S1：其它邮件照常同步', has(await subjectsIn(sc, accountId, inbox), '项目周报'))
  if (hasSqlite) {
    const row = sql(dir, 'SELECT attempts FROM sync_failures')
    check('S1：失败记录的「计数」始终是 0（瞬时失败不涨）', row === '0', row)
  }
  await mockConfig({ valueFaults: {} })
  const healed = await syncNow(sc, accountId)
  check('S1：故障解除后邮件进来', has(await subjectsIn(sc, accountId, inbox), 'EDGE-TRANSIENT'), short(healed.text))
  check('S1：提示随之消失', (await lastError(sc, accountId)) === '', await lastError(sc, accountId))
  check('S1：sync/now 恢复成功', !healed.text, short(healed.text))
  if (hasSqlite) check('S1：失败记录清空', sql(dir, 'SELECT COUNT(*) FROM sync_failures') === '0')
}

/* ------------------------------ S2：永久失败留墓碑 ------------------------------ */

async function s2() {
  console.log('S2 永久失败（4xx）：放弃但留墓碑，到点再试')
  let id = null
  const { sc, accountId, dir } = await freshAccount('S2', {
    before: async () => {
      id = await put('EDGE-PERMANENT', { silent: true })
      await mockConfig({ valueFaults: { [id]: { status: 400, times: -1 } } })
    },
  })
  const inbox = await inboxId(sc, accountId)
  // 每一轮失败一次；第 5 次放弃
  let last = null
  for (let round = 0; round < 12; round += 1) {
    last = await syncNow(sc, accountId)
    if (hasSqlite && Number(sql(dir, 'SELECT COALESCE(MAX(attempts), 0) FROM sync_failures') || 0) >= 5) break
  }
  const given = await valueRequests(id)
  check('S2：尝试了恰好 5 次就放弃', given === 5, `${given}`)
  if (hasSqlite) {
    check('S2：墓碑留在库里（计数 ≥ 5，下次重试在未来）', sql(dir, "SELECT attempts >= 5 AND next_retry_at > CAST(strftime('%s','now') AS INTEGER) * 1000 FROM sync_failures") === '1', sql(dir, 'SELECT attempts, next_retry_at FROM sync_failures'))
  }
  last = await syncNow(sc, accountId)
  check('S2：sync/now 如实说「1 message could not be downloaded」', /1 message could not be downloaded/.test(last.text), short(last.text))
  check('S2：账户状态里是同一句话', (await lastError(sc, accountId)) === '1 message could not be downloaded', await lastError(sc, accountId))
  check('S2：放弃之后不再取它的原文', (await valueRequests(id)) === given, `${await valueRequests(id)}`)
  // 其它邮件始终照常同步
  await put('EDGE-OTHER')
  await syncNow(sc, accountId)
  check('S2：别的新邮件照常进来（墓碑不挡同步）', has(await subjectsIn(sc, accountId, inbox), 'EDGE-OTHER'))
  // delta 过期 → 全量重读：墓碑里的邮件被跳过，不再取原文
  await mockConfig({ deltaGone: { folderId: 'f-inbox', times: 1 } })
  const before = (await deltaRequests()).length
  await syncNow(sc, accountId)
  const fresh = (await deltaRequests()).slice(before).some((entry) => entry.folderId === 'f-inbox' && !entry.token)
  check('S2：delta 过期后收件箱被重新全量读取', fresh)
  check('S2：重读时墓碑里的邮件被跳过（没有新的原文请求）', (await valueRequests(id)) === given, `${await valueRequests(id)}`)
  check('S2：墓碑仍在（重读没有把它清掉）', !hasSqlite || sql(dir, 'SELECT COUNT(*) FROM sync_failures WHERE attempts >= 5') === '1')
  if (hasSqlite) {
    // 故障解除；让墓碑「到点」，再被问一次
    await mockConfig({ valueFaults: {} })
    sql(dir, 'UPDATE sync_failures SET next_retry_at = 1, updated_at = 1')
    const healed = await syncNow(sc, accountId)
    check('S2：到点重试，邮件进来了', has(await subjectsIn(sc, accountId, inbox), 'EDGE-PERMANENT'), short(healed.text))
    check('S2：墓碑和提示都没了', sql(dir, 'SELECT COUNT(*) FROM sync_failures') === '0' && (await lastError(sc, accountId)) === '', await lastError(sc, accountId))
  } else {
    skip('S2：到点重试', '没有 sqlite3')
  }
}

/* ------------------------------ S3 / S4：移动后的 Removed、动作失败不拖垮同步 ------------------------------ */

async function s3s4() {
  console.log('S3 移动尚未到服务器时，旧文件夹的 Removed 不删本地行（H2）；S4 动作失败不拖垮同步（L1）')
  const { sc, accountId, dir } = await freshAccount('S3')
  const inbox = await inboxId(sc, accountId)
  await syncNow(sc, accountId)
  const folders = await sc.call('mailbox/list', { accountId, includeHidden: true })
  const custom = folders.items.find((item) => item.name === '项目')
  const thread = await threadOf(sc, accountId, inbox, '登录提醒')
  if (!custom || !thread) {
    check('S3：前置（自定义文件夹与邮件）', false, short({ custom, thread }))
    return
  }
  const oldId = await serverId('登录提醒')
  // 服务器写入全部失败：用户的移动到不了服务器，一直排队
  await mockConfig({ writeFaultStatus: 500 })
  const moved = await sc.try('mail/move', { ids: [thread.latestId], destination: { kind: 'mailbox', mailboxId: custom.id } })
  check('S3：本地乐观移动成功', !moved.error, short(moved.error?.message));
  await sleep(1500)
  check('S3：邮件已在自定义文件夹里（乐观）', has(await subjectsIn(sc, accountId, custom.id), '登录提醒'))
  // 同时，服务器那边把它从收件箱删了（别的客户端）
  await mockInject({ removeId: oldId, folderId: 'f-inbox' })
  const first = await syncNow(sc, accountId)
  check('S3：移动还在排队时，收件箱的 Removed 没有删掉本地行', has(await subjectsIn(sc, accountId, custom.id), '登录提醒'), short(first.text))

  // S4：写入仍然失败，此时有已读动作排队；新邮件仍要进来
  await sc.try('mail/flags', { ids: [(await threadOf(sc, accountId, inbox, '项目周报'))?.latestId], seen: true, flagged: true })
  await put('EDGE-L1-NEW')
  const during = await syncNow(sc, accountId)
  check('S4：写入动作失败期间，新邮件照常同步进来（L1）', has(await subjectsIn(sc, accountId, inbox), 'EDGE-L1-NEW'), short(during.text))

  if (hasSqlite) {
    // 移动不再排队（放弃）之后，同一个 Removed 才删掉幽灵行
    sql(dir, "UPDATE pending_actions SET state = 'failed' WHERE state IN ('pending', 'inflight')")
    await mockInject({ removeId: oldId, folderId: 'f-inbox' })
    await syncNow(sc, accountId)
    check('S3：移动不再排队后，Removed 删掉了幽灵行', !has(await subjectsIn(sc, accountId, custom.id), '登录提醒'), short(await subjectsIn(sc, accountId, custom.id)))
  } else {
    skip('S3：移动放弃后删幽灵行', '没有 sqlite3')
  }
  await mockConfig({ writeFaultStatus: 0 })
}

/* ------------------------------ S5 / S6：全量重读后的清理 ------------------------------ */

async function s5s6() {
  console.log('S5 delta 过期后的空窗：全量重读清掉静默删除的邮件（M2）；S6 读到空页不清理')
  const { sc, accountId } = await freshAccount('S5')
  const inbox = await inboxId(sc, accountId)
  await put('EDGE-GAP-GONE')
  await put('EDGE-GAP-KEEP')
  await syncNow(sc, accountId)
  const present = await subjectsIn(sc, accountId, inbox)
  check('S5：前置：两封邮件都已同步', has(present, 'EDGE-GAP-GONE') && has(present, 'EDGE-GAP-KEEP'))
  const goneId = await serverId('EDGE-GAP-GONE')
  await mockInject({ silentRemoveId: goneId })
  await mockConfig({ deltaGone: { folderId: 'f-inbox', times: 1 } })
  const before = (await deltaRequests()).length
  await syncNow(sc, accountId)
  const requests = (await deltaRequests()).slice(before).filter((entry) => entry.folderId === 'f-inbox')
  check('S5：先试 delta 链接（410），再全量重读', requests.some((entry) => entry.token) && requests.some((entry) => !entry.token), short(requests))
  const after = await subjectsIn(sc, accountId, inbox)
  check('S5：空窗里被删的邮件，本地行被清理', !has(after, 'EDGE-GAP-GONE'), short(after))
  check('S5：没删的邮件还在', has(after, 'EDGE-GAP-KEEP') && has(after, '项目周报'))

  // S6：全量重读读到空页（读漏了）——不能据此把整个文件夹清空
  await put('EDGE-EMPTY-GONE')
  await syncNow(sc, accountId)
  await mockInject({ silentRemoveId: await serverId('EDGE-EMPTY-GONE') })
  await mockConfig({ deltaGone: { folderId: 'f-inbox', times: 1 }, emptyFresh: 'f-inbox' })
  await syncNow(sc, accountId)
  const guarded = await subjectsIn(sc, accountId, inbox)
  check('S6：读到空页时一封都不清理（收件箱原样）', has(guarded, 'EDGE-EMPTY-GONE') && has(guarded, 'EDGE-GAP-KEEP') && has(guarded, '项目周报'), short(guarded))
  await mockConfig({ emptyFresh: '', deltaGone: { folderId: 'f-inbox', times: 1 } })
  await syncNow(sc, accountId)
  const swept = await subjectsIn(sc, accountId, inbox)
  check('S6：下一次正常的全量重读才清理', !has(swept, 'EDGE-EMPTY-GONE') && has(swept, 'EDGE-GAP-KEEP'), short(swept))
}

/* ------------------------------ S7：邮件历史变长 ------------------------------ */

async function s7() {
  console.log('S7 邮件历史变长（M1）：delta 链接记着当时的边界')
  if (!hasSqlite) {
    skip('S7', '没有 sqlite3')
    return
  }
  const { sc, accountId, dir } = await freshAccount('S7')
  const inbox = await inboxId(sc, accountId)
  await put('EDGE-HIST-GONE')
  await put('EDGE-HIST-KEEP')
  await syncNow(sc, accountId)
  const link = sql(dir, "SELECT graph_delta_link FROM folders WHERE role = 'inbox'")
  check('S7：收件箱的 delta 链接带着历史边界前缀（<毫秒>|<链接>）', /^\d+\|https?:\/\//.test(link), link.slice(0, 80))
  check('S7：前置：两封邮件都已同步', has(await subjectsIn(sc, accountId, inbox), 'EDGE-HIST-GONE'))
  // 服务器上静默删掉一封，然后（直接改库，不走 core 的设置接口）把历史改成「全部」，重启
  await mockInject({ silentRemoveId: await serverId('EDGE-HIST-GONE') })
  await sc.stop()
  sql(dir, "UPDATE accounts SET settings_json = json_set(settings_json, '$.mailHistory', 'all')")
  const sc2 = startSidecar(dir)
  await sc2.call('plugin/initialize', { protocolVersions: [1, 2] })
  const before = (await deltaRequests()).length
  await syncNow(sc2, accountId)
  const widened = (await deltaRequests()).slice(before).filter((entry) => entry.folderId === 'f-inbox')
  check('S7：历史变长后收件箱被重新全量读取（不带 delta 令牌、没有时间过滤）', widened.some((entry) => !entry.token && entry.filter === ''), short(widened))
  check('S7：重读后链接的边界是「all」', /^all\|https?:\/\//.test(sql(dir, "SELECT graph_delta_link FROM folders WHERE role = 'inbox'")))
  check('S7：重读顺带清掉了空窗里删掉的邮件（M1 + M2）', !has(await subjectsIn(sc2, accountId, inbox), 'EDGE-HIST-GONE') && has(await subjectsIn(sc2, accountId, inbox), 'EDGE-HIST-KEEP'))
  // 变短（或不变）不重读
  await sc2.stop()
  sql(dir, "UPDATE accounts SET settings_json = json_set(settings_json, '$.mailHistory', 'threeMonths')")
  const sc3 = startSidecar(dir)
  await sc3.call('plugin/initialize', { protocolVersions: [1, 2] })
  const before2 = (await deltaRequests()).length
  await syncNow(sc3, accountId)
  const narrowed = (await deltaRequests()).slice(before2).filter((entry) => entry.folderId === 'f-inbox')
  check('S7：历史变短不重读（只用 delta 链接）', narrowed.length > 0 && narrowed.every((entry) => entry.token), short(narrowed))
}

/* ------------------------------ S8：没收尾的草稿 ------------------------------ */

async function s8() {
  console.log('S8 发出去了但本地草稿没收尾：「已发送」里的同 Message-ID 邮件认领它（H3）')
  if (!hasSqlite) {
    skip('S8', '没有 sqlite3')
    return
  }
  const { sc, accountId, dir } = await freshAccount('S8')
  await syncNow(sc, accountId)
  const saved = await sc.try('draft/save', { accountId, toAddrs: ['friend@example.com'], subject: 'EDGE-H3-DRAFT', bodyHtml: '<p>hi</p>' })
  const draftId = saved.result?.id ?? saved.result?.draft?.id
  check('S8：存草稿成功', Boolean(draftId), short(saved.error?.message ?? saved.result))
  if (!draftId) return
  // 草稿回写是异步动作：等排队中的 save_draft 落完再模拟「本机草稿没收尾」，
  // 否则它会把手动清掉的 Graph id 又写回去
  for (let index = 0; index < 80; index += 1) {
    const pending = sql(
      dir,
      `SELECT COUNT(*) FROM pending_actions WHERE message_id = ${draftId} AND kind = 'save_draft' AND state IN ('pending','inflight')`,
    )
    if (pending === '0') break
    await new Promise((done) => setTimeout(done, 250))
  }
  const messageId = 'edge-h3-unfinished@example.com'
  // 只留一份「只在本机」的草稿：没有 Graph id、没有排队的动作，带一个「可能已发出」的发送动作
  sql(dir, `UPDATE messages SET message_id = '${messageId}', graph_id = NULL WHERE id = ${draftId}`)
  sql(dir, `UPDATE pending_actions SET state = 'cancelled' WHERE message_id = ${draftId}`)
  sql(dir, `INSERT INTO pending_actions (account_id, kind, message_id, payload, state, created_at) VALUES (${accountId}, 'send', ${draftId}, '{"draftId":${draftId},"uncertain":1}', 'failed', 0)`)
  // 邮件其实已经发出：服务器的「已发送」里有同一个 Message-ID
  await put('EDGE-H3-DRAFT', { folderId: 'f-sent', messageId, seen: true })
  await syncNow(sc, accountId)
  await syncNow(sc, accountId)
  const row = sql(
    dir,
    `SELECT COUNT(*), SUM(is_draft), SUM(graph_id IS NOT NULL), group_concat((SELECT role FROM folders f WHERE f.id = m.folder_id)) FROM messages m WHERE message_id = '${messageId}'`,
  )
  check('S8：只有一行，不再是草稿，带上了 Graph id，在「已发送」里', row === '1|0|1|sent', row)
  const send = sql(dir, `SELECT state FROM pending_actions WHERE message_id = ${draftId} AND kind = 'send'`)
  check('S8：它的发送动作收了尾（不会再发）', send === 'done', send)
  const drafts = await sc.call('draft/list', {})
  check('S8：草稿箱里没有它了', !(drafts?.items ?? []).some((item) => String(item.subject ?? '').includes('EDGE-H3-DRAFT')), short(drafts))
}

async function main() {
  try {
    if (wanted('S1')) await s1()
    if (wanted('S2')) await s2()
    if (wanted('S3') || wanted('S4')) await s3s4()
    if (wanted('S5') || wanted('S6')) await s5s6()
    if (wanted('S7')) await s7()
    if (wanted('S8')) await s8()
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

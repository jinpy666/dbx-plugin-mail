#!/usr/bin/env node
/**
 * 真实 M365 租户验收（默认引擎 / flectar core，纯后台 client_credentials，**只读**）
 *
 * 用插件本体（侧车）按宿主连接的真实生命周期连真实租户：connection/test →
 * connection/connect → 文件夹发现 → 首次同步（limit 在 syncRange 内）→ 读邮件头与
 * 正文 → 断开重连。全程不标已读/不移动/不删除/不发送：只调用只读 RPC 与本地设置。
 * 凭据只经环境变量注入，不写入任何文件；脚本末尾扫描临时数据目录与侧车 stderr，
 * 确认 client secret 没有落盘。
 *
 * 用法：
 *   M365_TENANT=<tenantId> M365_CLIENT=<clientId> M365_CLIENT_SECRET=<secret> \
 *   M365_USERS=a@x.com,b@x.com [M365_RANGE=1m] [M365_WAIT_SEC=600] \
 *   node scripts/real-m365-engine-check.mjs [--bin <path>]
 *
 * 注意：真实端点只在不设 DBX_MAIL_TEST_ENDPOINTS 时生效；本脚本显式清掉它。
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const tenant = process.env.M365_TENANT
const clientId = process.env.M365_CLIENT
const clientSecret = process.env.M365_CLIENT_SECRET
const users = (process.env.M365_USERS || '').split(',').map((item) => item.trim()).filter(Boolean)
const range = process.env.M365_RANGE || ''
const waitSeconds = Number(process.env.M365_WAIT_SEC || 600)

if (!tenant || !clientId || !clientSecret || users.length === 0) {
  console.error('用法：M365_TENANT=… M365_CLIENT=… M365_CLIENT_SECRET=… M365_USERS=a@x.com,b@x.com node scripts/real-m365-engine-check.mjs')
  process.exit(2)
}

function arg(name) {
  const index = process.argv.indexOf(`--${name}`)
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : ''
}
const binary = arg('bin') ? resolve(arg('bin')) : join(root, 'backend/target/debug/backend')
if (!existsSync(binary)) {
  console.error(`找不到后端：${binary}（先 npm run backend:dev）`)
  process.exit(2)
}

const failures = []
function check(name, condition, detail = '') {
  if (condition) console.log(`  ok   ${name}`)
  else {
    failures.push(`${name}${detail ? `：${detail}` : ''}`)
    console.log(`  FAIL ${name}${detail ? `：${detail}` : ''}`)
  }
}
const short = (value) => (typeof value === 'string' ? value : JSON.stringify(value)).slice(0, 220)
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

/* ------------------------------ 侧车 ------------------------------ */

const dataDir = mkdtempSync(join(tmpdir(), 'dbx-mail-real-engine-'))
const env = { ...process.env, DBX_PLUGIN_DATA_DIR: dataDir, DBX_MAIL_SECRET_FILE: '1' }
// 真实端点：任何测试端点覆盖都不能带进来
for (const key of ['DBX_MAIL_TEST_ENDPOINTS', 'DBX_MAIL_GRAPH_BASE', 'DBX_MAIL_AUTHORIZE_BASE', 'MAIL_ENGINE']) delete env[key]
// 凭据只留给本脚本，不传给侧车环境
for (const key of ['M365_CLIENT_SECRET', 'M365_TENANT', 'M365_CLIENT', 'M365_USERS']) delete env[key]

const child = spawn(binary, [], { env, stdio: ['pipe', 'pipe', 'pipe'] })
let nextId = 1
let buffer = ''
let stderrText = ''
const pending = new Map()
child.stdout.setEncoding('utf8')
child.stdout.on('data', (chunk) => {
  buffer += chunk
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
function call(method, params = {}, timeout = 60000) {
  const id = nextId++
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
  return new Promise((done, fail) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      fail(new Error(`timeout: ${method}`))
    }, timeout)
    pending.set(id, {
      done: (value) => { clearTimeout(timer); done(value) },
      fail: (error) => { clearTimeout(timer); fail(error) },
    })
  })
}

function lifecycle(connectionId, user) {
  return {
    provider: { id: 'io.dbx.mail.connection', databaseType: 'mail' },
    connection: {
      id: connectionId,
      name: user.split('@')[0],
      db_type: 'plugin',
      host: 'graph.microsoft.com',
      port: 443,
      username: user,
      password: '',
      external_config: {
        kind: 'graph', email: user, provider: 'custom',
        client_id: clientId, tenant_id: tenant, auth_mode: 'app', user_id: user,
      },
      connection_secrets: { client_secret: clientSecret },
      plugin_connection_type: 'mail',
    },
    runtime: { host: 'graph.microsoft.com', port: 443 },
    operationId: `real-${connectionId}`,
  }
}

/** 等该账户首轮同步“静默”：sync/status 里该账户不在 running、也没有进度，连续 3 次。 */
async function waitQuiet(accountId, label) {
  const deadline = Date.now() + waitSeconds * 1000
  let stable = 0
  while (Date.now() < deadline) {
    const status = await call('sync/status', {})
    // 静止态 core 报的是「INBOX · idle」（与 IMAP IDLE 同款），不算忙
    const busy = (status?.progress ?? []).some((item) => item.accountId === accountId && !/· idle$/.test(item.mailbox))
    const running = (status?.running ?? []).includes(accountId)
    const resting = (status?.progress ?? []).some((item) => item.accountId === accountId && /· idle$/.test(item.mailbox))
    stable = busy || (running && !resting) ? 0 : stable + 1
    if (stable >= 3) return true
    await sleep(3000)
  }
  console.log(`  （${label}：等待 ${waitSeconds}s 仍未静默，按当前状态继续）`)
  return false
}

/** 每个文件夹的会话数（mailbox/list 的 total 恒为 0，计数走 mail/list）。 */
async function threadsByFolder(accountId, folders) {
  const counts = {}
  for (const folder of folders) {
    const list = await call('mail/list', { accountId, mailboxId: folder.id, limit: 500 }).catch(() => null)
    counts[folder.name] = (list?.items || list?.threads || []).length
  }
  return counts
}

/* ------------------------------ 验收 ------------------------------ */

try {
  console.log(`后端：${binary}（真实端点，只读）｜邮箱 ${users.length} 个｜syncRange=${range || '默认'}`)
  const init = await call('plugin/initialize', { host: { protocolVersions: [1], name: 'real-engine-check' } })
  check('握手成功', init?.protocolVersion === 1, short(init?.plugin))

  let n = 0
  for (const user of users) {
    n += 1
    const connectionId = `real-conn-${n}`
    console.log(`\n── ${user.split('@')[0]} ──`)

    const tested = await call('connection/test', lifecycle(connectionId, user), 90000).catch((error) => ({ success: false, message: error.message }))
    check('connection/test 成功（应用令牌 + 信箱可读）', tested?.success !== false, short(tested?.message))

    const started = Date.now()
    const connected = await call('connection/connect', lifecycle(connectionId, user), 120000).catch((error) => ({ success: false, message: error.message }))
    check('connection/connect 成功', connected?.success === true, short(connected?.message))
    if (connected?.success !== true) continue

    const bound = await call('account/byConnection', { connectionId })
    const account = bound?.account
    check('byConnection 绑定到纯后台账户', account?.provider === 'graph' && account?.authType === 'oauth2_app' && account?.userId === user, short(account))
    if (!account) continue

    if (range) {
      // 本地设置：缩小首轮窗口（首轮可能已在更宽窗口开跑，之后的 delta 轮按新窗口重来）
      await call('account/update', { id: account.id, syncRange: range }).catch((error) => console.log(`  （syncRange 设置失败：${error.message}）`))
    }

    let folders = []
    for (let attempt = 0; attempt < 30 && folders.length < 4; attempt++) {
      folders = ((await call('mailbox/list', { accountId: account.id })).items || []).filter((item) => item.accountId === account.id)
      if (folders.length < 4) await sleep(2000)
    }
    console.log(`  文件夹出现耗时 ${Math.round((Date.now() - started) / 1000)}s`)
    check('发现 ≥ 4 个文件夹且含收件箱', folders.length >= 4 && folders.some((item) => item.role === 'inbox'), `${folders.length}：${folders.map((f) => f.name).join('/')}`)

    const quiet = await waitQuiet(account.id, user)
    console.log(`  首轮同步耗时 ${Math.round((Date.now() - started) / 1000)}s（静默=${quiet}）`)

    const after = ((await call('mailbox/list', { accountId: account.id })).items || []).filter((item) => item.accountId === account.id)
    const counts = await threadsByFolder(account.id, after)
    const synced = Object.values(counts).reduce((sum, value) => sum + value, 0)
    console.log(`  文件夹（${after.length}）会话数：${Object.entries(counts).map(([name, n]) => `${name}=${n}`).join('，')}`)
    if (process.env.M365_DEBUG) console.log(`  stderr 末尾：\n${stderrText.split('\n').slice(-25).join('\n')}`)
    const acct = ((await call('account/list', {})).items || []).find((item) => item.id === account.id)
    check('账户无同步错误', !acct?.lastError, short(acct?.lastError))
    check('lastSyncAt 已更新', (acct?.lastSyncAt ?? 0) > 0, String(acct?.lastSyncAt))

    // 抽读：每个有邮件的文件夹取最新一页，读第一封的正文（不标已读）
    let listed = 0
    let opened = 0
    let bodies = 0
    for (const folder of after.filter((f) => counts[f.name] > 0).slice(0, 4)) {
      const list = await call('mail/list', { accountId: account.id, mailboxId: folder.id, limit: 5 }).catch(() => null)
      const items = list?.items || list?.threads || []
      listed += items.length
      const first = items[0]
      const messageId = first?.latestId ?? first?.id
      if (messageId) {
        const detail = await call('mail/open', { id: messageId, network: true }, 60000).catch(() => null)
        opened += detail ? 1 : 0
        bodies += detail && (detail.textBody || detail.htmlBody || detail.snippet) ? 1 : 0
      }
    }
    if (synced > 0) {
      check('会话列表有内容', listed > 0, `listed=${listed}`)
      check('抽读邮件正文成功', opened > 0 && bodies === opened, `opened=${opened} bodies=${bodies}`)
    } else {
      console.log('  （该窗口内没有邮件，跳过抽读）')
    }

    // 断开后令牌作废：手动同步必须失败（不能再凭缓存令牌读信箱）
    await call('connection/disconnect', { connection: { id: connectionId } })
    const manual = await call('sync/now', { accountId: account.id }, 60000).then(
      (result) => ({ result }),
      (error) => ({ error }),
    )
    const manualFailed = Boolean(manual.error) || (manual.result?.errors?.length ?? 0) > 0
    check('断开后凭据已丢弃：手动同步不再成功', manualFailed, short(manual))

    // 重连恢复
    const again = await call('connection/connect', lifecycle(connectionId, user), 120000).catch((error) => ({ success: false, message: error.message }))
    check('重连成功', again?.success === true, short(again?.message))
    await call('connection/disconnect', { connection: { id: connectionId } }).catch(() => {})
  }

  // client secret 不落盘（数据目录字节扫描）+ 不进侧车 stderr
  const needle = Buffer.from(clientSecret)
  const hits = []
  const scan = (dir) => {
    for (const name of readdirSync(dir)) {
      const file = join(dir, name)
      const info = statSync(file)
      if (info.isDirectory()) scan(file)
      else if (info.size < 512 * 1024 * 1024 && readFileSync(file).includes(needle)) hits.push(file.replace(dataDir, '<data>'))
    }
  }
  scan(dataDir)
  check('client secret 不在插件数据目录的任何文件里', hits.length === 0, hits.join(', '))
  check('client secret 不在侧车 stderr 日志里', !stderrText.includes(clientSecret))
  check('侧车 stderr 没有 panic', !/panicked|RUST_BACKTRACE/.test(stderrText), short(stderrText.split('\n').filter((l) => /panic/.test(l)).join(' | ')))
} catch (error) {
  failures.push(`脚本异常：${error.message}`)
  console.log(`  FAIL 脚本异常：${error.message}`)
} finally {
  try {
    child.stdin.end()
  } catch {
    /* 已关闭 */
  }
  setTimeout(() => child.kill(), 1500).unref()
  await new Promise((done) => child.once('exit', done))
  rmSync(dataDir, { recursive: true, force: true })
}

if (failures.length) {
  console.log('\n失败项：')
  for (const item of failures) console.log(` - ${item}`)
  process.exit(1)
}
console.log('\n全部通过')

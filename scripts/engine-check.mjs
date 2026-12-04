#!/usr/bin/env node
/**
 * 默认引擎（flectar）冒烟：不设 MAIL_ENGINE，验证插件默认行为。
 *
 * 与 sidecar-check.mjs 的分工：
 * - sidecar-check 显式 `MAIL_ENGINE=legacy`，覆盖旧实现的 Graph mock/宿主链路；
 * - 本脚本跑默认配置，验证 core 引擎启动、能力表、设置、OAuth 桥与
 *   「上游不支持的输入要报错而不是静默写旧库」。
 *
 * 用法：node scripts/engine-check.mjs [--bin <path>]
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function arg(name, fallback = '') {
  const index = process.argv.indexOf(`--${name}`)
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback
}

/** 与 engine::pgp::find_gpg 同款候选：探测宿主机是否装了 gpg（环境分支用）。 */
function findHostGpg() {
  const candidates = [
    'gpg2',
    'gpg',
    '/usr/local/bin/gpg',
    '/opt/homebrew/bin/gpg',
    '/usr/bin/gpg',
    '/usr/local/MacGPG2/bin/gpg2',
    '/usr/local/MacGPG2/bin/gpg',
  ]
  const separator = process.platform === 'win32' ? ';' : ':'
  for (const candidate of candidates) {
    if (candidate.includes('/') || candidate.includes('\\')) {
      if (existsSync(candidate)) return candidate
    } else {
      for (const dir of (process.env.PATH || '').split(separator)) {
        const full = join(dir, candidate)
        if (existsSync(full)) return full
      }
    }
  }
  return null
}

function findBinary() {  const explicit = arg('bin')
  if (explicit) return resolve(explicit)
  const candidates = [
    join(root, 'backend/target/debug/backend'),
    join(root, 'backend/target/release/backend'),
    join(root, 'backend/target/debug/backend.exe'),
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
const dataDir = mkdtempSync(join(tmpdir(), 'dbx-mail-engine-check-'))
const env = { ...process.env, DBX_PLUGIN_DATA_DIR: dataDir, RUST_BACKTRACE: '1' }
delete env.MAIL_ENGINE // 关键：默认引擎

const child = spawn(binary, [], { env, stdio: ['pipe', 'pipe', 'pipe'] })
let buffer = ''
const pending = new Map()
let nextId = 1
const failures = []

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
      const { resolve: done, reject } = pending.get(message.id)
      pending.delete(message.id)
      if (message.error) reject(Object.assign(new Error(message.error.message), { rpc: message.error }))
      else done(message.result)
    }
  }
})
child.stderr.on('data', (chunk) => process.stderr.write(`[backend] ${chunk}`))

function call(method, params = {}, timeout = 20000) {
  const id = nextId++
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      rejectPromise(new Error(`timeout: ${method}`))
    }, timeout)
    pending.set(id, {
      resolve: (value) => {
        clearTimeout(timer)
        resolvePromise(value)
      },
      reject: (error) => {
        clearTimeout(timer)
        rejectPromise(error)
      },
    })
  })
}

function check(name, ok, detail = '') {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? `  ${detail}` : ''}`)
  if (!ok) failures.push(name)
}

async function expectError(name, promise, expectedCode, contains = '') {
  try {
    await promise
    check(name, false, '没有报错')
  } catch (error) {
    const code = error?.rpc?.code
    const message = String(error?.message ?? '')
    check(
      name,
      code === expectedCode && (!contains || message.includes(contains)),
      `code=${code} ${message}`,
    )
  }
}

/* W8：最小 IMAP/SMTP mock（明文，security=none），只求 core 的
 * add_account_password 校验（IMAP 登录 + SELECT INBOX + SMTP 握手）走得通，
 * 让 engine-check 在空库离线环境也能有一个真实（非 local）账户来验证
 * B1 连接设置回填与 B2 账户级代理密码。 */

function startImapMock({ dieAfterLogin = false } = {}) {
  const server = net.createServer((socket) => {
    socket.write('* OK IMAP4rev1 mock ready\r\n')
    let buffered = ''
    let idleTag = null
    // W10 复验发现的竞态：登录 OK 写出后、flush 回调断开前，客户端流水线
    // 发来的 SELECT 可能先被处理并得到应答——K4「登录后断开」就不再可
    // 复现（偶发绿灯）。置 dead 后一律不再应答，SELECT 保证拿到 EOF。
    let dead = false
    socket.on('data', (chunk) => {
      buffered += chunk.toString('utf8')
      let index
      while ((index = buffered.indexOf('\r\n')) >= 0) {
        const line = buffered.slice(0, index)
        buffered = buffered.slice(index + 2)
        if (dead) continue
        const tag = line.split(' ')[0] || '*'
        const command = (line.split(' ')[1] || '').toUpperCase()
        const ok = (text) => socket.write(`${tag} OK ${text}\r\n`)
        switch (command) {
          case 'CAPABILITY':
            socket.write('* CAPABILITY IMAP4rev1 AUTH=PLAIN\r\n')
            ok('CAPABILITY completed')
            break
          case 'LOGIN':
          case 'AUTHENTICATE':
            if (dieAfterLogin) {
              // W9-K5(c)：登录 OK 照常送达（flush 后再掐断）——core 的
              // SELECT INBOX 只会拿到 EOF，add 校验必须在 SELECT 阶段失败，
              // 插件侧映射为可读中文。
              socket.write(`${tag} OK logged in\r\n`, () => socket.destroy())
              dead = true
              return
            }
            ok('logged in')
            break
          case 'SELECT':
          case 'EXAMINE':
            socket.write('* 1 EXISTS\r\n* OK [UIDVALIDITY 1] UIDs valid\r\n')
            ok(`[READ-WRITE] ${command} completed`)
            break
          case 'LIST':
          case 'LSUB':
            socket.write('* LIST () "/" INBOX\r\n')
            ok(`${command} completed`)
            break
          case 'IDLE':
            idleTag = tag
            socket.write('+ idling\r\n')
            break
          case 'LOGOUT':
            socket.write('* BYE mock logging out\r\n')
            ok('LOGOUT completed')
            socket.end()
            break
          default:
            if (line.trim().toUpperCase() === 'DONE' && idleTag) {
              socket.write(`${idleTag} OK IDLE terminated\r\n`)
              idleTag = null
            } else {
              ok('completed')
            }
        }
      }
    })
    socket.on('error', () => {})
  })
  return new Promise((resolvePromise) => server.listen(0, '127.0.0.1', () => resolvePromise(server)))
}

function startSmtpMock() {
  const server = net.createServer((socket) => {
    socket.write('220 mock ESMTP ready\r\n')
    let buffered = ''
    socket.on('data', (chunk) => {
      buffered += chunk.toString('utf8')
      let index
      while ((index = buffered.indexOf('\r\n')) >= 0) {
        const line = buffered.slice(0, index)
        buffered = buffered.slice(index + 2)
        const command = line.slice(0, 4).toUpperCase()
        if (command === 'EHLO' || command === 'HELO') {
          socket.write('250-mock greets you\r\n250-AUTH PLAIN\r\n250 8BITMIME\r\n')
        } else if (command === 'AUTH') {
          socket.write('235 2.7.0 Authentication successful\r\n')
        } else if (command === 'MAIL' || command === 'RCPT' || command === 'NOOP') {
          socket.write('250 OK\r\n')
        } else if (command === 'DATA') {
          socket.write('354 End with <CR><LF>.<CR><LF>\r\n')
        } else if (line === '.') {
          socket.write('250 OK queued\r\n')
        } else if (command === 'QUIT') {
          socket.write('221 Bye\r\n')
          socket.end()
        } else {
          socket.write('250 OK\r\n')
        }
      }
    })
    socket.on('error', () => {})
  })
  return new Promise((resolvePromise) => server.listen(0, '127.0.0.1', () => resolvePromise(server)))
}

let imapMock = null
let smtpMock = null

try {
  const init = await call('plugin/initialize', { protocolVersions: [1, 2] })
  check('plugin/initialize', init?.protocolVersion === 1 && init?.plugin?.id === 'io.dbx.mail')

  const caps = await call('capabilities/get')
  check('默认后端是 flectar', caps?.engine?.backend === 'flectar', JSON.stringify(caps?.engine))
  check(
    '能力表声明邮件 v1+v2',
    Array.isArray(caps?.domains?.mail?.versions) && caps.domains.mail.versions.includes(2),
    JSON.stringify(caps?.domains?.mail),
  )

  const status = await call('engine/status')
  check('引擎已启动', status?.selected === 'flectar' && status?.started === true, JSON.stringify(status))
  check('事件订阅已挂上', status?.events === true)
  check('引擎库在插件数据目录', String(status?.dbPath || '').startsWith(dataDir), status?.dbPath)

  // 空旧库也应产生一份迁移报告（后台线程，给它两秒）。
  let migration = await call('engine/migration')
  for (let i = 0; i < 20 && migration?.migration === null; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100))
    migration = await call('engine/migration')
  }
  check(
    '空旧库迁移报告为空列表',
    Array.isArray(migration?.migration?.imported) && migration.migration.imported.length === 0,
    JSON.stringify(migration?.migration),
  )

  const boot = await call('app/bootstrap')
  check('bootstrap 账户为空', Array.isArray(boot?.accounts) && boot.accounts.length === 0)
  check('bootstrap 设置完整', boot?.settings?.pageSize === 60 && boot?.settings?.theme !== undefined)
  check(
    'bootstrap 带列表预览/头像设置',
    boot?.settings?.previewLines === 1 && boot?.settings?.showAvatars === true && boot?.settings?.groupMailByDate === true,
    JSON.stringify({ previewLines: boot?.settings?.previewLines, showAvatars: boot?.settings?.showAvatars }),
  )

  const saved = await call('settings/set', { settings: { theme: 'dark', locale: 'ja', syncInterval: 30 } })
  check('设置写入 core', saved?.settings?.theme === 'dark' && saved?.settings?.locale === 'ja')
  const reloaded = await call('settings/get')
  check('设置可读回', reloaded?.settings?.theme === 'dark' && reloaded?.settings?.syncInterval === 30)

  // 回归：显式 dark → 跟随系统（system）必须能写进 core 并读回。以前 flectar
  // 引擎把 system 当未知值忽略，设置「跟随系统」静默失败，插件会一直钉在
  // 旧的 light/dark 上，宿主切明暗时界面不跟随。
  const follow = await call('settings/set', { settings: { theme: 'system' } })
  check('跟随系统主题可写入', follow?.settings?.theme === 'system', JSON.stringify(follow?.settings?.theme))
  const followReload = await call('settings/get')
  check('跟随系统主题可读回', followReload?.settings?.theme === 'system')

  // pageSize 是 v1 独有偏好：落插件侧 prefs.json，重启（重新 get）不能回默认。
  const paged = await call('settings/set', { settings: { pageSize: 120 } })
  check('pageSize 写入后立即回显', paged?.settings?.pageSize === 120, JSON.stringify(paged?.settings))
  const pagedReload = await call('settings/get')
  check('pageSize 可读回', pagedReload?.settings?.pageSize === 120)
  check(
    'pageSize 落在插件数据目录',
    existsSync(join(dataDir, 'engine', 'prefs.json')),
    join(dataDir, 'engine', 'prefs.json'),
  )
  const bootAfter = await call('app/bootstrap')
  check('bootstrap 读取持久化偏好', bootAfter?.settings?.pageSize === 120)

  const visual = await call('settings/set', { settings: { previewLines: 2, showAvatars: false, groupMailByDate: false } })
  check(
    '预览行数/头像写入 core',
    visual?.settings?.previewLines === 2 &&
      visual?.settings?.showAvatars === false &&
      visual?.settings?.groupMailByDate === false,
    JSON.stringify({ previewLines: visual?.settings?.previewLines, showAvatars: visual?.settings?.showAvatars }),
  )
  const visualReload = await call('settings/get')
  check(
    '预览行数/头像可读回',
    visualReload?.settings?.previewLines === 2 &&
      visualReload?.settings?.showAvatars === false &&
      visualReload?.settings?.groupMailByDate === false,
  )

  const list = await call('mail/list', { role: 'inbox', limit: 10 })
  check('空邮箱可查询', Array.isArray(list?.items) && list.items.length === 0)

  // ---- W4-A：分栏 tab / 标记全部已读 / routeTab / highImportance ----
  const tabImportant = await call('mail/list', { role: 'inbox', limit: 10, tab: 'important' })
  check('mail/list 支持 tab=important', Array.isArray(tabImportant?.items) && tabImportant.items.length === 0)
  const tabOther = await call('mail/list', { role: 'inbox', limit: 10, tab: 'other' })
  check('mail/list 支持 tab=other', Array.isArray(tabOther?.items) && tabOther.items.length === 0)
  const tabWeird = await call('mail/list', { role: 'inbox', limit: 10, tab: 'all' })
  check('未知 tab 降级为不过滤', Array.isArray(tabWeird?.items) && tabWeird.items.length === 0)
  const marked = await call('mail/markAllRead', { view: 'inbox' })
  check('mail/markAllRead 返回 updated 数字', typeof marked?.updated === 'number' && marked.updated === 0, JSON.stringify(marked))
  const markedAll = await call('mail/markAllRead', {})
  check('mail/markAllRead 缺省 view=inbox', typeof markedAll?.updated === 'number')
  await expectError('mail/markAllRead 未知 view 报 -32602', call('mail/markAllRead', { view: 'nope' }), -32602)
  await expectError('mail/routeTab 缺 target 报 -32602', call('mail/routeTab', { threadId: 1 }), -32602)
  await expectError('mail/routeTab 非法 target 报 -32602', call('mail/routeTab', { threadId: 1, target: 'label:1' }), -32602)
  const routed = await call('mail/routeTab', { threadId: '1', target: 'important' })
  check('mail/routeTab 合法 target 可调用（空库无此会话也不报错）', routed !== undefined && routed !== null)

  // 标签：无账户也能建全局标签；列表过滤与删除闭环。
  const initialLabels = await call('label/list')
  check('标签列表可用', Array.isArray(initialLabels?.items))
  const madeLabel = await call('label/save', { name: 'Smoke label', color: '#3584e4' })
  check('创建标签', madeLabel?.label?.id > 0 && madeLabel?.label?.name === 'Smoke label', JSON.stringify(madeLabel?.label))
  const labelsAfter = await call('label/list')
  check('标签可列出', labelsAfter?.items?.some?.((item) => item.name === 'Smoke label'))
  const filtered = await call('mail/list', { role: 'inbox', limit: 5, labelId: madeLabel.label.id })
  check('按标签过滤列表不报错', Array.isArray(filtered?.items) && filtered.items.length === 0)
  await call('label/delete', { id: madeLabel.label.id })
  const labelsFinal = await call('label/list')
  check('标签可删除', labelsFinal?.items?.every?.((item) => item.name !== 'Smoke label'))
  await expectError('标签名不能为空', call('label/save', { name: '  ' }), -32602, '标签名')
  await expectError('打标签缺少目标', call('mail/labels', { labelId: 1 }), -32602)
  await expectError('新建文件夹缺少账户', call('mailbox/create', { name: 'x' }), -32602)
  const allBoxes = await call('mailbox/list', { includeHidden: true })
  check('文件夹列表支持 includeHidden', Array.isArray(allBoxes?.items) && allBoxes.items.length === 0)
  await expectError('隐藏文件夹缺少 ID', call('mailbox/hidden', {}), -32602)
  await expectError('暂停同步缺少 ID', call('mailbox/synced', {}), -32602)
  await expectError('退订缺少邮件 ID', call('unsubscribe/offer', {}), -32602)
  const saved0 = await call('search/saved')
  check('保存搜索列表可用', Array.isArray(saved0?.items))
  const savedMade = await call('search/save', { name: 'Smoke search', query: 'smoke' })
  check('可保存搜索', savedMade?.search?.id > 0 && savedMade?.search?.query === 'smoke', JSON.stringify(savedMade?.search))
  const savedAfter = await call('search/saved')
  check('保存搜索可列出', savedAfter?.items?.some?.((item) => item.name === 'Smoke search'))
  await expectError('保存搜索名不能为空', call('search/save', { name: ' ', query: 'x' }), -32602)
  await expectError('保存搜索内容不能为空', call('search/save', { name: 'x', query: ' ' }), -32602)
  await call('search/delete', { id: savedMade.search.id })
  const savedFinal = await call('search/saved')
  check('保存搜索可删除', savedFinal?.items?.every?.((item) => item.name !== 'Smoke search'))

  // ---- B1：身份/签名（需要账户；engine-check 空库时跳过）----
  const accountsForIdentity = (await call('account/list'))?.items ?? []
  if (accountsForIdentity.length > 0) {
    const accountId0 = accountsForIdentity[0].id
    const idn0 = await call('identity/list', { accountId: accountId0 })
    check('identity/list 含主身份', Array.isArray(idn0?.items) && idn0.items.length >= 1)
    check('identity/list 给出默认 From', typeof idn0?.defaultEmail === 'string' && idn0.defaultEmail.length > 0)
    const savedIdentity = await call('identity/save', { accountId: accountId0, identity: { email: 'billing@example.test', displayName: '账务', cc: ['audit@example.test'] } })
    check('identity/save 新建手动身份', savedIdentity?.identity?.source === 'manual', JSON.stringify(savedIdentity?.identity))
    const idn1 = await call('identity/list', { accountId: accountId0 })
    const addedIdentity = idn1?.items?.find((item) => item.email === 'billing@example.test')
    check('身份级自动 Cc 已保存', addedIdentity?.cc?.[0]?.email === 'audit@example.test')
    await expectError('provider 身份删除被拒', call('identity/delete', { accountId: accountId0, email: idn0.defaultEmail }), -32000)
    await call('identity/default', { accountId: accountId0, email: idn0.defaultEmail })
    await call('identity/delete', { accountId: accountId0, email: 'billing@example.test' })
    const sigMade = await call('signature/save', { accountId: accountId0, name: '工作签名', body: '<div>Team</div>', isDefaultNew: true })
    check('signature/save 生成 id 且设默认', /^sig-/.test(sigMade?.signature?.id ?? '') && sigMade?.defaults?.newId === sigMade.signature.id)
    const sigList = await call('signature/list', { accountId: accountId0 })
    check('signature/list 回读', sigList?.items?.some?.((item) => item.id === sigMade.signature.id))
    await call('signature/delete', { accountId: accountId0, id: sigMade.signature.id })
  } else {
    console.log('SKIP 身份/签名：engine-check 环境无账户')
  }
  const snipMade = await call('snippet/save', { name: '问候', body: '您好', shortcut: ';hi' })
  const snipList = await call('snippet/list')
  const snipBefore = snipList?.items?.find?.((item) => item.id === snipMade.snippet.id)?.usageCount ?? 0
  await call('snippet/use', { id: snipMade.snippet.id })
  const snipList2 = await call('snippet/list')
  check('snippet/use 计数 +1', (snipList2?.items?.find?.((item) => item.id === snipMade.snippet.id)?.usageCount ?? 0) === snipBefore + 1)
  await call('snippet/delete', { id: snipMade.snippet.id })

  // ---- B2：稍后处理（Snooze/提醒/定时）----
  const laterCounts = await call('mail/laterCounts')
  check('laterCounts 三徽标为 0', laterCounts?.snoozed === 0 && laterCounts?.reminders === 0 && laterCounts?.scheduled === 0, JSON.stringify(laterCounts))
  const snoozedPage = await call('mail/snoozed', { limit: 10, offset: 0 })
  check('mail/snoozed 空页形状', Array.isArray(snoozedPage?.items) && snoozedPage.items.length === 0 && snoozedPage.offset === 0 && snoozedPage.limit === 10)
  check('mail/reminders 空列表', (await call('mail/reminders'))?.items?.length === 0)
  check('outbox/scheduled 空列表', (await call('outbox/scheduled'))?.items?.length === 0)
  await expectError('mail/snooze 缺 wakeAt 报 -32602', call('mail/snooze', { threadIds: [1] }), -32602)
  await expectError('mail/reminderSet 缺 at 报 -32602', call('mail/reminderSet', { threadId: '1' }), -32602)
  await expectError('outbox/reschedule 未知 id 报 -32602', call('outbox/reschedule', { id: 999999, sendAt: 1750000000000 }), -32602)
  await expectError('mail/unsnooze 无此会话报 -32000', call('mail/unsnooze', { threadIds: [1] }), -32000, '取消稍后处理失败')

  // ---- B3：搜索完整化 ----
  const structPage = await call('mail/search', { query: { parts: [{ kind: 'from', value: 'smoke' }, { kind: 'is', value: 'unread' }] }, limit: 10 })
  check('结构化搜索可用', Array.isArray(structPage?.items) && structPage?.applied === 'server', JSON.stringify({ applied: structPage?.applied, n: structPage?.items?.length }))
  const rawPage = await call('mail/search', { query: 'smoke', limit: 5 })
  check('字符串 query 兼容', Array.isArray(rawPage?.items))
  await expectError('搜索条件缺失', call('mail/search', {}), -32602)
  await expectError('搜索条件非法', call('mail/search', { query: { parts: [{ kind: 'from' }] } }), -32602)
  await expectError('服务器搜索缺账户', call('mail/searchServer', { query: 'smoke', accountIds: [] }), -32602)
  const counts = await call('search/savedCounts', {})
  check('保存搜索计数', counts?.counts && typeof counts.counts === 'object', JSON.stringify(counts?.counts))

  // ---- B4：服务器规则（Sieve）与据邮件建规则 ----
  const serverRules0 = await call('rules/serverStatus')
  check('服务器规则状态可列出（空表）', Array.isArray(serverRules0?.items) && serverRules0.items.length === 0)
  await expectError('放到服务器缺少账户', call('rules/putOnServer', {}), -32602)
  await expectError('放到服务器未知账户', call('rules/putOnServer', { accountId: 999 }), -32000)
  await expectError('据邮件建规则缺少 ID', call('rules/fromMessage', {}), -32602)
  await expectError('据会话建规则 ID 无效', call('rules/fromThread', { threadId: 'abc' }), -32602)

  // ---- B5：撤销 / 通知中心 / 已读回执 ----
  const undoEmpty = await call('undo/last', {})
  check('undo/last 空窗口 undone=null', undoEmpty?.ok === true && undoEmpty?.undone === null)
  const notifyList = await call('notify/list', {})
  check('notify/list 形状', Array.isArray(notifyList?.items) && typeof notifyList?.unread === 'number')
  await expectError('receiptStatus 无效 messageId', call('mail/receiptStatus', { messageId: 0 }), -32602)
  await expectError('undo/action 非法 id', call('undo/action', { actionId: 0 }), -32602)
  await expectError('mail/readReceipt 缺 answer', call('mail/readReceipt', { messageId: 1 }), -32602)
  await expectError('notify/dismiss 空 ids', call('notify/dismiss', {}), -32602)

  // ---- B6：账户深度 / 存储 ----
  const statsB6 = await call('storage/stats')
  check('storage/stats 形状', typeof statsB6?.bytes === 'number' && Array.isArray(statsB6?.byAccount))
  const cleanupSetB6 = await call('storage/cleanupSet', { folderRole: 'trash', days: 14 })
  check('storage/cleanupSet 保留 trash=14', cleanupSetB6?.trashDays === 14)
  await expectError('storage/cleanupSet 未知角色', call('storage/cleanupSet', { folderRole: 'nope', days: 1 }), -32602)
  check('storage/cleanupRun 返回删除数', Number.isInteger((await call('storage/cleanupRun', {}))?.deleted))
  const snapDir = [dataDir, 'engine-check-snap'].join('/')
  await (await import('node:fs/promises')).mkdir(snapDir, { recursive: true })
  const snapB6 = await call('storage/snapshot', { dir: snapDir }, 120000)
  check('storage/snapshot 生成目录', typeof snapB6?.path === 'string' && snapB6.path.startsWith(snapDir) && typeof snapB6?.bytes === 'number')
  check('storage/snapshot 目录不冲突', (await call('storage/snapshot', { dir: snapDir }, 120000))?.path !== snapB6.path)
  const accountsB6 = (await call('account/list'))?.items ?? []
  if (accountsB6.length > 0) {
    const acctB6 = accountsB6[0].id
    check('account/networkSet 45 秒被拒', (await call('account/networkSet', { accountId: acctB6, settings: { serverTimeoutSeconds: 45 } }).catch((error) => error))?.code === -32602)
    await expectError('account/folderRoles 缺 accountId', call('account/folderRoles', {}), -32602)
    const rolesB6 = await call('account/folderRoles', { accountId: acctB6 })
    check('account/folderRoles 形状', Array.isArray(rolesB6?.items) && Array.isArray(rolesB6?.options))
    const autoB6 = await call('account/autoReply', { accountId: acctB6 })
    check('account/autoReply 带 capability', autoB6 && typeof autoB6.capability === 'string')
  } else {
    console.log('SKIP 账户深度：engine-check 环境无账户')
  }

  // ---- B8：日历 ----
  const calList = await call('calendar/list')
  check('calendar/list 空列表', Array.isArray(calList?.items) && calList.items.length === 0)
  const calConns = await call('calendar/connections')
  check('calendar/connections 空列表', Array.isArray(calConns?.items) && calConns.items.length === 0)
  const calEvents = await call('calendar/events', {})
  check('calendar/events 默认范围空列表', Array.isArray(calEvents?.items) && calEvents.items.length === 0)
  await expectError('calendar/eventSave 缺标题', call('calendar/eventSave', { event: { title: '  ' } }), -32602)
  await expectError('calendar/eventSave 结束早于开始', call('calendar/eventSave', { event: { title: 'x', startsAt: Date.now(), endsAt: Date.now() - 1000 } }), -32602)
  await expectError('calendar/eventDelete 缺 id', call('calendar/eventDelete', {}), -32602)
  await expectError('calendar/rsvp 空库 messageId 非法', call('calendar/rsvp', { messageId: 1, answer: 'wait' }), -32602)
  await expectError('calendar/invitation 缺 messageId', call('calendar/invitation', {}), -32602)
  await expectError('calendar/connect kind 非法', call('calendar/connect', { kind: 'exchange', accountId: 1 }), -32602)
  await expectError('calendar/disconnect 缺 connectionId', call('calendar/disconnect', {}), -32602)
  await expectError('calendar/delete 显式降级', call('calendar/delete', { id: 1 }), -32005)
  const calSettings = await call('calendar/settings')
  check('calendar/settings 默认邀请策略 known', calSettings?.policy === 'known', JSON.stringify(calSettings))
  const calSet = await call('calendar/settingsSet', { policy: 'everyone' })
  check('calendar/settingsSet 写入回显', calSet?.policy === 'everyone')
  check('calendar/settings 读回 everyone', (await call('calendar/settings'))?.policy === 'everyone')
  await expectError('calendar/settingsSet 非法策略', call('calendar/settingsSet', { policy: 'all' }), -32602)
  check('calendar/sync 立即返回 ok', (await call('calendar/sync'))?.ok === true)
  await call('calendar/settingsSet', { policy: 'known' })

  // ---- B10：AI / 翻译 ----
  {
    const statusAi = await call('ai/status')
    check('ai/status 形状', statusAi?.available === true && statusAi?.privacy === false && statusAi?.configured === undefined)
    await expectError('隐私关时 prepare 拒绝', call('ai/prepare', { kind: 'rewrite', text: 'x' }), -32000, 'AI_PRIVACY_DISABLED')
    check('ai/privacySet', (await call('ai/privacySet', { allow: true })).privacy === true)
    const preparedAi = await call('ai/prepare', { kind: 'rewrite', text: 'make this shorter', mode: 'shorten' })
    check(
      'ai/prepare 返回 prompt/state',
      typeof preparedAi?.prompt === 'string' && preparedAi.prompt.includes('make this shorter') && preparedAi?.state?.kind === 'rewrite',
    )
    const completedAi = await call('ai/complete', { raw: 'Shorter.', state: preparedAi.state })
    check('ai/complete 解析形状', completedAi?.text === 'Shorter.')
    await expectError('ai/prepare 未知 kind', call('ai/prepare', { kind: 'nope' }), -32602)
    await expectError('ai/complete 缺 state', call('ai/complete', { raw: 'x' }), -32602)
    const translation = await call('translation/settings')
    check('translation/settings 默认形状', translation?.settings?.service === '' && translation?.settings?.offer === true && Array.isArray(translation?.settings?.always))
    await expectError('translation 服务 model 已停用', call('translation/settingsSet', { settings: { ...translation.settings, service: 'model' } }), -32602, 'model')
    await expectError('translation/key 非法服务', call('translation/key', { service: 'google', key: 'x' }), -32602)
    check('translation/key deepl', (await call('translation/key', { service: 'deepl', key: 'k' })).saved === true)
    await expectError('translate 未配置服务拒绝', call('translation/translate', { messageId: 1 }), -32000, 'AI_NOT_CONFIGURED')
    await call('translation/key', { service: 'deepl', key: '' })
    await call('ai/privacySet', { allow: false })
  }

  // ---- B11：文件 / 链接 ----
  const filesCaps = await call('files/capabilities')
  check('files/capabilities 空库 available:false', filesCaps?.available === false && typeof filesCaps?.reason === 'string' && Array.isArray(filesCaps?.accounts) && Array.isArray(filesCaps?.linkServices))
  const filesSearchEmpty = await call('files/search', { query: 'report' })
  check('files/search 空库返回空页', Array.isArray(filesSearchEmpty?.items) && filesSearchEmpty.items.length === 0)
  await expectError('files/list 缺 accountId', call('files/list', {}), -32602, 'accountId')
  await expectError('files/list 路径穿越', call('files/list', { accountId: 1, path: '/a/../b' }), -32602, '非法目录路径')
  await expectError('files/download 缺 id', call('files/download', { accountId: 1 }), -32602, 'id')
  await expectError('files/offlineSet 缺 offline', call('files/offlineSet', { id: 'a', accountId: 1 }), -32602, 'offline')
  await expectError('files/upload 非法文件名', call('files/upload', { accountId: 1, path: '/', name: 'a/b', dataBase64: 'aGk=' }), -32602)
  await expectError('files/upload 非法 Base64', call('files/upload', { accountId: 1, path: '/', name: 'ok.txt', dataBase64: '!!!' }), -32602)
  await expectError('files/upload 空库无账户', call('files/upload', { accountId: 1, path: '/', name: 'ok.txt', dataBase64: 'aGk=' }), -32000)
  await expectError('link/share 缺 fileId', call('link/share', {}), -32602)
  await expectError('link/remove 非法 id', call('link/remove', { id: 0 }), -32602)
  await expectError('link/add 缺 config', call('link/add', {}), -32602)

  // ---- B12：Agent 访问与工具门卫 ----
  const accessB12 = await call('agent/access', {})
  check('agent/access 默认三开关与工具目录', accessB12?.readable === true && accessB12?.writable === false && accessB12?.draftsOnly === true && Array.isArray(accessB12?.tools) && accessB12.tools.length >= 16)
  const deniedB12 = await call('mcp/call', { tool: 'contact_save', arguments: { contact: { name: 'A', email: 'a@x.y' }, execute: true } }).then(() => null, (error) => error)
  check('默认写权关闭 execute 报 permission denied', deniedB12?.rpc?.code === -32000 && /permission denied/i.test(deniedB12?.message || ''))
  const previewB12 = JSON.parse((await call('mcp/call', { tool: 'contact_save', arguments: { contact: { name: 'A', email: 'a@x.y' } } })).content?.[0]?.text ?? '{}')
  check('dryRun 预览不受写门卫限制', previewB12?.dryRun === true)
  const logB12 = await call('agent/activity', {})
  check('拒绝记入活动日志', (logB12?.items || []).some((item) => item.tool === 'contact_save' && item.outcome === 'refused' && item.undoable === false), JSON.stringify(logB12?.count))
  const setB12 = await call('agent/accessSet', { writable: true })
  check('agent/accessSet 持久化并回读', setB12?.writable === true)
  const undoB12 = await call('agent/undo', { activityId: logB12?.items?.[0]?.id ?? 0 })
  check('无可撤活动 undo 返回 ok:false', undoB12?.ok === false)
  await call('agent/activityClear', {})
  check('清空后活动为空', ((await call('agent/activity', {}))?.items || []).length === 0)
  await call('agent/accessSet', { writable: false, readable: true, draftsOnly: true })

  // ---- B9：联系人 ----
  const pageB9 = await call('contact/list', { limit: 20 })
  check('contact/list 分页结构', Array.isArray(pageB9?.items) && typeof pageB9?.total === 'number'
    && pageB9.items.every((contact) => typeof contact.email === 'string' && Array.isArray(contact.emails) && 'photoHash' in contact))
  const createdB9 = await call('contact/save', { contact: { name: 'B9 Check', email: 'b9check@example.test' } })
  check('contact/save 新建', createdB9?.contact?.id > 0)
  const updatedB9 = await call('contact/save', { contact: { ...createdB9.contact, company: 'B9 Co' } })
  check('contact/save 编辑走 revision', updatedB9?.contact?.company === 'B9 Co' && updatedB9?.contact?.revision > createdB9.contact.revision)
  const accountsB9 = (await call('account/list'))?.items ?? []
  if (accountsB9.length > 0) {
    const acctB9 = accountsB9[0].id
    check('contact/autocomplete 前缀命中', (await call('contact/autocomplete', { text: 'B9 Check', accountId: acctB9 })).items.some((item) => item.email === 'b9check@example.test'))
    check('contact/suggest 返回 items', Array.isArray((await call('contact/suggest', { text: 'B9 Check' })).items))
    const vcfPath = [dataDir, 'engine-check-b9.vcf'].join('/')
    await (await import('node:fs/promises')).writeFile(vcfPath, ['BEGIN:VCARD', 'VERSION:3.0', 'FN:B9 Check', 'EMAIL:b9check@example.test', 'END:VCARD'].join('\r\n'))
    const previewB9 = await call('contact/importPreview', { path: vcfPath })
    check('contact/importPreview 逐卡明细', Array.isArray(previewB9?.preview) && previewB9.preview.some((row) => row.conflict === true) && typeof previewB9?.counts?.new === 'number')
    check('contact/import skip 重复', (await call('contact/import', { accountId: acctB9, path: vcfPath, strategy: 'new' })).skipped >= 1)
    check('contact/import merge', (await call('contact/import', { accountId: acctB9, path: vcfPath, strategy: 'merge' })).merged >= 1)
    const exportDirB9 = [dataDir, 'engine-check-b9-export'].join('/')
    await (await import('node:fs/promises')).mkdir(exportDirB9, { recursive: true })
    const exportedB9 = await call('contact/export', { accountId: acctB9, dir: exportDirB9 })
    check('contact/export 落盘 vcf', exportedB9?.bytes > 0 && String(exportedB9?.path).endsWith('.vcf'))
    await expectError('contact/resolve 未知策略拒绝', call('contact/resolve', { id: createdB9.contact.id, strategy: 'bogus', revision: updatedB9.contact.revision }), -32602)
    await expectError('contact/import 未知策略拒绝', call('contact/import', { accountId: acctB9, path: vcfPath, strategy: 'bogus' }), -32602)
    check('contact/addressbooks 返回 items', Array.isArray((await call('contact/addressbooks', { connectionId: acctB9 })).items))
    check('contact/delete 按 revision', (await call('contact/delete', { id: createdB9.contact.id, revision: updatedB9.contact.revision })).deleted === true)
  } else {
    console.log('SKIP 联系人账户相关断言：engine-check 环境无账户')
  }
  const photoB9 = await call('contact/photo', { id: createdB9.contact.id })
  check('contact/photo 缺省占位', photoB9?.dataBase64 === null && photoB9?.mime === null)
  await expectError('contact/save 空联系人拒绝', call('contact/save', { contact: {} }), -32602)
  check('contact/connections 返回 items', Array.isArray((await call('contact/connections')).items))

  // ---- B7：消息源码 ----
  await expectError('消息源码缺少邮件 ID', call('mail/source', {}), -32602)
  await expectError('消息源码未知消息', call('mail/source', { messageId: 424242 }), -32000)

  await expectError('账户设置缺少 ID', call('account/settings', {}), -32602)
  await expectError('账户设置未知账户', call('account/settings', { id: 999 }), -32000, '账户不存在')
  await expectError('账户设置写入缺少 ID', call('account/settingsSet', { settings: { push: false } }), -32602)

  // 收件规则：新建/列表/开关/预览/执行/排序/删除；校验交给 core。
  const rules0 = await call('rules/list')
  check('规则列表可用', Array.isArray(rules0?.items))
  await expectError(
    '规则名不能为空',
    call('rules/save', {
      rule: {
        name: ' ',
        conditions: [{ field: 'subject', op: 'contains', value: 'x' }],
        actions: [{ kind: 'markRead' }],
      },
    }),
    -32000,
  )
  const ruleDraft = {
    name: 'Smoke rule',
    enabled: true,
    matchAll: true,
    conditions: [{ field: 'subject', op: 'contains', value: 'smoke' }],
    actions: [{ kind: 'markRead' }],
    stop: false,
  }
  const ruleMade = await call('rules/save', { rule: ruleDraft })
  check(
    '可保存收件规则',
    ruleMade?.rule?.id > 0 && ruleMade.rule.name === 'Smoke rule' && ruleMade.rule.accountId === null,
    JSON.stringify(ruleMade?.rule),
  )
  const ruleId = ruleMade.rule.id
  const rulesAfter = await call('rules/list')
  check('收件规则可列出', rulesAfter?.items?.some?.((item) => item.id === ruleId))
  const disabled = await call('rules/enabled', { id: ruleId, enabled: false })
  const rulesDisabled = await call('rules/list')
  check(
    '规则开关可切换',
    disabled?.ok === true && rulesDisabled?.items?.find?.((item) => item.id === ruleId)?.enabled === false,
  )
  const previewed = await call('rules/matches', { rule: ruleDraft })
  check(
    '规则可预览命中',
    previewed?.count === 0 && Array.isArray(previewed?.messageIds) && previewed?.unknown === 0,
    JSON.stringify(previewed),
  )
  const ran = await call('rules/run', { rule: ruleDraft })
  check('规则可立即执行', ran?.matched === 0 && Array.isArray(ran?.actionIds), JSON.stringify(ran))
  const reordered = await call('rules/reorder', { ids: [ruleId] })
  check('规则可排序', reordered?.ok === true)
  await call('rules/delete', { id: ruleId })
  const rulesFinal = await call('rules/list')
  check('收件规则可删除', rulesFinal?.items?.every?.((item) => item.id !== ruleId))

  const beyond = await call('mail/list', { role: 'inbox', limit: 10, offset: 500 })
  check(
    'offset 超过单页上限不报错',
    Array.isArray(beyond?.items) && beyond.items.length === 0 && beyond?.offset === 500,
    JSON.stringify(beyond),
  )

  // OAuth：合法 GUID → 真实 Microsoft 授权 URL；取消后按过期处理。
  const begin = await call('account/oauthBegin', { clientId: '11111111-2222-3333-4444-555555555555' })
  check(
    'OAuth 授权 URL 指向 Microsoft',
    String(begin?.authorizeUrl || '').includes('login.microsoftonline.com/common/oauth2/v2.0/authorize') &&
      String(begin?.authorizeUrl || '').includes('code_challenge_method=S256'),
    String(begin?.authorizeUrl || '').slice(0, 80),
  )
  const state = begin?.state
  const pendingStatus = await call('account/oauthStatus', { state })
  check('OAuth 轮询为 pending', pendingStatus?.status === 'pending', JSON.stringify(pendingStatus))
  const cancelled = await call('account/oauthCancel', { state })
  check('OAuth 可取消', cancelled?.ok === true)
  const expired = await call('account/oauthStatus', { state })
  check('取消后状态过期', expired?.status === 'expired')

  // Graph 纯后台（client credentials）已由默认引擎接入，端到端见 graph-app-engine-check.mjs；
  // 这里只留不联网的静态面：授权方式不全时明确报错。
  await expectError(
    'Graph 建号：既无浏览器授权也无 client secret → -32004',
    call('account/add', { provider: 'graph', email: 'user@example.com' }),
    -32004,
    '浏览器授权',
  )
  await expectError(
    'Graph 纯后台建号缺 Client ID → -32602',
    call('account/add', { provider: 'graph', email: 'user@example.com', clientSecret: 'x', userId: 'user@example.com', tenantId: 't' }),
    -32602,
    'Client ID',
  )
  await expectError(
    'Graph 纯后台建号缺目标邮箱 → -32602',
    call('account/add', { provider: 'graph', email: 'user@example.com', clientSecret: 'x', clientId: 'c', tenantId: 't' }),
    -32602,
    '目标邮箱',
  )
  await expectError(
    '只给 clientSecret 却不是 Graph → -32004',
    call('account/add', { email: 'user@example.com', clientSecret: 'x', imapHost: 'imap.example.com' }),
    -32004,
    '浏览器授权',
  )
  await expectError(
    'Graph 浏览器授权模式的宿主连接明确不支持（指向插件工作台）',
    call('connection/connect', {
      connection: {
        id: 'conn-graph',
        username: 'user@example.com',
        external_config: {
          kind: 'graph',
          email: 'user@example.com',
          client_id: '11111111-2222-3333-4444-555555555555',
          tenant_id: 'common',
        },
        connection_secrets: {},
      },
      runtime: { host: '127.0.0.1', port: 993 },
    }),
    -32004,
    '工作台',
  )
  await expectError('导入在 flectar 模式不支持', call('mail/import', { ids: [1] }), -32004, 'unsupported')
  await expectError('导出在 flectar 模式不支持', call('mail/export', { ids: [1] }), -32004, 'unsupported')

  const byConnection = await call('account/byConnection', { connectionId: 'nope' })
  check('未知连接返回 null', byConnection?.account === null)

  // ---- W4-D：账户深度（自动发现/本地邮件/POP3 建号/Profile/账户颜色）----
  await expectError(
    '自动发现缺 email 报 -32602',
    call('account/autodiscover', {}),
    -32602,
    '邮箱地址',
  )
  await expectError(
    '自动发现非法邮箱报 -32602',
    call('account/autodiscover', { email: 'not-an-email' }),
    -32602,
  )
  // example.invalid 的 DNS 必败：走离线错误路径，不打真实外网。
  await expectError(
    '自动发现不可达域名报可读中文错误',
    call('account/autodiscover', { email: 'user@example.invalid' }),
    -32000,
    '自动发现失败',
  )

  // W9-K5(c)：登录后即掐断的 mock——add 校验必须在 SELECT 阶段失败，且
  // 插件侧映射为可读中文（不再绿灯放行建出 0 文件夹「健康」账户）。
  // W10 复验发现顺序敏感：core 存在「进程内已有过一次建号/编辑验证后，
  // 死亡端点的后续建号可绕过 SELECT 检查绿灯放行（0 文件夹账户）」的
  // 旁路（vendor 侧问题，见 PROGRESS §20.3）。本检查必须保持是进程内第
  // 一个建号验证才可复现，故置于 W8 建号之前；语义与参数不变。
  const deathMock = await startImapMock({ dieAfterLogin: true })
  try {
    await expectError(
      'K4 account/add 登录后断开报可读错误',
      call(
        'account/add',
        {
          provider: 'imap',
          email: 'dying@example.test',
          username: 'dying@example.test',
          password: 'pw',
          imapHost: '127.0.0.1',
          imapPort: deathMock.address().port,
          imapSecurity: 'none',
          incomingLogin: 'plain',
        },
        30000,
      ),
      -32000,
      '服务器在登录后断开',
    )
  } finally {
    deathMock.close()
  }

  // W8-B1/B2：mock 出一个明文 IMAP/SMTP 服务器，建一个真实账户——
  // B1 验证账户视图的连接设置回填，B2 验证 account/networkSet 的顶层 password。
  // W9-K5(a)：本地邮件账户（email 为 NULL 的 local 行）先于真实账户创建。
  // vendor 的 find_by_mailbox 已做 NULL 兼容（见 UPSTREAM.md 记录的补丁），
  // 两者必须共存——旧顺序（add 在前）是当年绕开毒行的 workaround，已撤销。
  const localMailA = await call('account/localMail', {})
  check('本地邮件建号返回 id', Number.isInteger(localMailA?.accountId) && localMailA.accountId > 0, JSON.stringify(localMailA))
  const localMailB = await call('account/localMail', {})
  check('本地邮件幂等（同 id）', localMailB?.accountId === localMailA.accountId)

  imapMock = await startImapMock()
  smtpMock = await startSmtpMock()
  const mockImapPort = imapMock.address().port
  const mockSmtpPort = smtpMock.address().port
  const addedW8 = await call(
    'account/add',
    {
      provider: 'imap',
      email: 'mock@example.test',
      username: 'mock@example.test',
      password: 'mock-pass',
      displayName: 'W8 Mock',
      imapHost: '127.0.0.1',
      imapPort: mockImapPort,
      imapSecurity: 'none',
      incomingLogin: 'plain',
      smtpHost: '127.0.0.1',
      smtpPort: mockSmtpPort,
      smtpSecurity: 'none',
      smtpLogin: 'plain',
      smtpUsername: 'relay-user',
    },
    30000,
  )
  const mockAccountId = addedW8?.account?.id
  check(
    'K1 毒行共存：local 行在场时 account/add 仍成功',
    Number.isInteger(mockAccountId) && mockAccountId > 0,
    JSON.stringify(addedW8),
  )
  check('mock IMAP 账户建号成功', Number.isInteger(mockAccountId) && mockAccountId > 0, JSON.stringify(addedW8?.account))
  const mockViewW8 = (await call('account/list'))?.items?.find((item) => item.id === mockAccountId)
  check(
    'W8-B1 account 视图带 protocol 与连接设置回填',
    mockViewW8?.protocol === 'imap' &&
      mockViewW8?.incomingLogin === 'plain' &&
      mockViewW8?.smtpLogin === 'plain' &&
      mockViewW8?.smtpUsername === 'relay-user' &&
      mockViewW8?.receiveOnly === false,
    JSON.stringify(mockViewW8),
  )

  const localView = (await call('account/list'))?.items?.find((item) => item.id === localMailA.accountId)
  check(
    'K2 本地邮件账户在 account/list 可见（协议 local）',
    localView?.protocol === 'local' && localView?.displayName === '本地邮件',
    JSON.stringify(localView),
  )

  // W9-K5(b)：关闭「仅收信」必须有 SMTP 服务器。先转仅收信（清空 SMTP 一侧），
  // 再不带 host 关闭 → -32602；带 host+port 关闭 → 经 core 重校验后成功。
  const roOnly = await call('account/update', { id: mockAccountId, receiveOnly: true })
  check(
    'account/update receiveOnly:true 生效',
    roOnly?.account?.receiveOnly === true,
    JSON.stringify(roOnly?.account),
  )
  await expectError(
    'K3 receiveOnly:false 且无 SMTP 服务器报 -32602',
    call('account/update', { id: mockAccountId, receiveOnly: false }),
    -32602,
    '需要填写 SMTP 服务器与端口',
  )
  const roOff = await call(
    'account/update',
    {
      id: mockAccountId,
      receiveOnly: false,
      smtpHost: '127.0.0.1',
      smtpPort: mockSmtpPort,
      smtpSecurity: 'none',
      smtpLogin: 'plain',
      smtpUsername: 'relay-user',
    },
    30000,
  )
  check(
    'K3 receiveOnly:false 带 host+port 关闭成功',
    roOff?.account?.receiveOnly === false,
    JSON.stringify(roOff?.account),
  )

  await expectError(
    'createPop3 缺 POP3 服务器报 -32602',
    call('account/createPop3', { email: 'u@example.test', password: 'pw' }),
    -32602,
    'POP3',
  )
  await expectError(
    'createPop3 缺密码报 -32602',
    call('account/createPop3', { email: 'u@example.test', pop3Host: 'pop.example.test' }),
    -32602,
    '密码',
  )

  // W5-B：createJmap 参数校验（离线错误路径；成功建号需可达的 JMAP 服务器，
  // 空库离线环境走不到，按 W4-D createPop3 的 account-guarded 方式只断言校验）。
  await expectError(
    'createJmap 缺服务地址报 -32602',
    call('account/createJmap', {
      email: 'u@example.test',
      username: 'u@example.test',
      password: 'pw',
    }),
    -32602,
    'JMAP',
  )
  await expectError(
    'createJmap 非 http(s) 地址报 -32602',
    call('account/createJmap', {
      email: 'u@example.test',
      jmapUrl: 'jmap.example.test/.well-known/jmap',
      username: 'u@example.test',
      password: 'pw',
    }),
    -32602,
    'http',
  )
  await expectError(
    'createJmap 缺用户名报 -32602',
    call('account/createJmap', {
      email: 'u@example.test',
      jmapUrl: 'https://jmap.example.test/.well-known/jmap',
      password: 'pw',
    }),
    -32602,
    '用户名',
  )
  await expectError(
    'createJmap 缺密码报 -32602',
    call('account/createJmap', {
      email: 'u@example.test',
      jmapUrl: 'https://jmap.example.test/.well-known/jmap',
      username: 'u@example.test',
    }),
    -32602,
    '密码',
  )

  // ---- W10：富连接表单（prefill-preset 动作 / 仅收信 / 端点变更重应用） ----
  // (a) connection/action 预填：custom 按邮箱域名猜服务商；显式 provider 按键取。
  const prefillQq = await call('connection/action', {
    action: { id: 'prefill-preset' },
    connection: {
      id: 'conn-prefill-qq',
      username: '',
      external_config: { kind: 'imap', email: 'email=test@qq.com', provider: 'custom' },
      connection_secrets: {},
    },
    runtime: { host: '', port: 0 },
  })
  check(
    '预填：custom 按邮箱域名匹配 QQ 预设',
    prefillQq?.success === true &&
      prefillQq?.fieldValues?.host === 'imap.qq.com' &&
      prefillQq?.fieldValues?.port === 993 &&
      prefillQq?.fieldValues?.security === 'tls' &&
      prefillQq?.fieldValues?.smtp_host === 'smtp.qq.com' &&
      prefillQq?.fieldValues?.smtp_port === 465 &&
      prefillQq?.fieldValues?.smtp_security === 'tls' &&
      prefillQq?.fieldValues?.username === 'email=test@qq.com',
    JSON.stringify(prefillQq),
  )
  const prefillJmap = await call('connection/action', {
    action: { id: 'prefill-preset' },
    connection: {
      id: 'conn-prefill-jmap',
      external_config: { kind: 'jmap', email: 'u@fastmail.com', provider: 'fastmail' },
      connection_secrets: {},
    },
    runtime: { host: '', port: 0 },
  })
  check(
    '预填：fastmail + jmap → jmap_url',
    prefillJmap?.success === true &&
      prefillJmap?.fieldValues?.jmap_url === 'https://api.fastmail.com/jmap' &&
      String(prefillJmap?.message || '').includes('Fastmail'),
    JSON.stringify(prefillJmap),
  )
  await expectError(
    'connection/action 未知动作报错',
    call('connection/action', {
      action: { id: 'nope' },
      connection: { id: 'x', external_config: {}, connection_secrets: {} },
      runtime: { host: '', port: 0 },
    }),
    -32000,
    '未知连接操作',
  )

  // (c) connection/test：SMTP 留空 → 跳过发信探测且 message 注明
  const testNoSmtp = await call('connection/test', {
    connection: {
      id: 'conn-w10-readonly',
      name: 'W10 Readonly',
      username: 'w10@example.test',
      external_config: { kind: 'imap', email: 'w10@example.test', security: 'none', smtp_host: '' },
      connection_secrets: { password: 'w10-pass' },
    },
    runtime: { host: '127.0.0.1', port: mockImapPort },
  })
  check(
    'test：SMTP 留空跳过发信探测并注明',
    testNoSmtp?.success === true &&
      String(testNoSmtp?.message || '').includes('IMAP 登录成功') &&
      String(testNoSmtp?.message || '').includes('发信未测试（未配置 SMTP）'),
    JSON.stringify(testNoSmtp),
  )

  // (d) 复用账户端点变更重应用：同一 connection.id 连两次，第二次换收信端口
  // —— core 配置的端点必须跟着更新（add_account_password 同邮箱编辑）。
  const w10Lifecycle = (imapPort) => ({
    connection: {
      id: 'conn-w10',
      name: 'W10 Host',
      username: 'w10@example.test',
      external_config: { kind: 'imap', email: 'w10@example.test', security: 'none', smtp_host: '' },
      connection_secrets: { password: 'w10-pass' },
    },
    runtime: { host: '127.0.0.1', port: imapPort },
  })
  const w10ConnectA = await call('connection/connect', w10Lifecycle(mockImapPort), 30000)
  check('connect：仅收信（无 SMTP）成功', w10ConnectA?.success === true, JSON.stringify(w10ConnectA))
  const w10ViewA = await call('account/byConnection', { connectionId: 'conn-w10' })
  check(
    'byConnection：宿主账户可见（首端点）',
    w10ViewA?.account?.email === 'w10@example.test' && w10ViewA?.account?.imapPort === mockImapPort,
    JSON.stringify(w10ViewA?.account),
  )

  const imapMock2 = await startImapMock()
  const w10ConnectB = await call('connection/connect', w10Lifecycle(imapMock2.address().port), 30000)
  check('connect：端点变更重连成功', w10ConnectB?.success === true, JSON.stringify(w10ConnectB))
  const w10ViewB = await call('account/byConnection', { connectionId: 'conn-w10' })
  check(
    '端点变更重应用：core 收信端口已更新',
    w10ViewB?.account?.imapPort === imapMock2.address().port,
    `imapPort=${w10ViewB?.account?.imapPort} expect=${imapMock2.address().port}`,
  )
  imapMock2.close()

  // W8-B2：account/networkSet 的密码指令在顶层 `password`（settings 只描述
  // 代理补丁）；`settings.password` 为旧版兼容。
  const ownProxyW8 = { use: 'own', kind: 'http', host: '127.0.0.1', port: 8080, user: 'ana', bypass: '' }
  const pwSetW8 = await call('account/networkSet', {
    accountId: mockAccountId,
    settings: { proxy: ownProxyW8 },
    password: 'proxy-pass-1',
  })
  check(
    'networkSet 顶层 password 随 own 代理保存（passwordSaved）',
    pwSetW8?.settings?.proxy?.use === 'own' && pwSetW8?.settings?.passwordSaved === true,
    JSON.stringify(pwSetW8?.settings),
  )
  const pwSavedW8 = await call('account/network', { accountId: mockAccountId })
  check(
    'account/network 回读 passwordSaved=true',
    pwSavedW8?.settings?.passwordSaved === true && pwSavedW8?.settings?.proxy?.use === 'own',
    JSON.stringify(pwSavedW8?.settings),
  )
  const pwClearW8 = await call('account/networkSet', {
    accountId: mockAccountId,
    settings: {},
    password: '',
  })
  check(
    'networkSet 空补丁 + 顶层空串清除密码',
    pwClearW8?.settings?.proxy?.use === 'own' && pwClearW8?.settings?.passwordSaved === false,
    JSON.stringify(pwClearW8?.settings),
  )
  const pwResetW8 = await call('account/networkSet', {
    accountId: mockAccountId,
    settings: { proxy: { use: 'app' } },
    password: null,
  })
  check(
    'networkSet 恢复 app 代理 + 顶层 null 清密码',
    pwResetW8?.settings?.proxy?.use === 'app' && pwResetW8?.settings?.passwordSaved === false,
    JSON.stringify(pwResetW8?.settings),
  )
  // 原有 45 秒用例（「账户深度」段落里同款断言在该段落因空库被 SKIP，
  // 这里用 mock 账户真正跑一遍）。
  check(
    'networkSet 45 秒被拒',
    (
      await call('account/networkSet', {
        accountId: mockAccountId,
        settings: { serverTimeoutSeconds: 45 },
      }).catch((error) => error?.rpc)
    )?.code === -32602,
  )

  const profMade = await call('profile/save', { name: '工作', color: '#3584e4' })
  check(
    'profile/save 新建回显',
    typeof profMade?.profile?.id === 'string' &&
      profMade.profile.id.length > 0 &&
      profMade.profile.name === '工作' &&
      profMade.profile.color === '#3584E4',
    JSON.stringify(profMade),
  )
  const profId = profMade.profile.id
  await expectError('profile 同名拒绝', call('profile/save', { name: '工作', color: '#2ec27e' }), -32000)
  const profEdit = await call('profile/save', { id: profId, name: '工作档', color: '#a51d2d' })
  check('profile/save 编辑改名', profEdit?.profile?.name === '工作档' && profEdit?.profile?.color === '#A51D2D')
  const profWithAccounts = await call('profile/save', {
    id: profId,
    name: '工作档',
    color: '#a51d2d',
    accountIds: [localMailA.accountId],
  })
  check(
    'profile/save 只收已连接账户（本地邮件账户被忽略）',
    Array.isArray(profWithAccounts?.profile?.accountIds) && profWithAccounts.profile.accountIds.length === 0,
    JSON.stringify(profWithAccounts),
  )
  const profList = await call('profile/list')
  check(
    'profile/list 含新建且带 accountIds',
    Array.isArray(profList?.profiles) &&
      profList.profiles.some(
        (item) => item.id === profId && item.name === '工作档' && Array.isArray(item.accountIds),
      ),
    JSON.stringify(profList),
  )

  // account/color：成功路径要已连接账户（engine-check 空库没有），这里覆盖
  // 三条错误路径；设置成功与「移出 Profile」语义由 UI/真机验证。
  await expectError(
    'account/color 缺 accountId 报 -32602',
    call('account/color', { color: '#e8660c' }),
    -32602,
    'accountId',
  )
  await expectError('account/color 未知账户', call('account/color', { accountId: 424242, color: '#e8660c' }), -32000)
  await expectError('account/color 非法颜色', call('account/color', { accountId: 424242, color: 'red' }), -32602)

  // ---- W5-A：mail/list 与 mail/markAllRead 的 profileId 过滤 ----
  // W4-D 的 profile/save 只收已连接账户（本地邮件账户被忽略），这里留下的
  // profId 是「空集合 Profile」：列表/搜索应回空，markAllRead 应回 0。
  {
    const emptyProfileList = await call('mail/list', { role: 'inbox', limit: 10, profileId: profId })
    check(
      'mail/list 空集合 Profile 回空列表',
      Array.isArray(emptyProfileList?.items) && emptyProfileList.items.length === 0,
      JSON.stringify({ count: emptyProfileList?.items?.length }),
    )
    const emptyProfileSearch = await call('mail/list', {
      query: 'w4lookup',
      limit: 10,
      profileId: profId,
    })
    check(
      'mail/list 搜索走 Profile 空集合',
      Array.isArray(emptyProfileSearch?.items) && emptyProfileSearch.items.length === 0,
    )
    const emptyProfileMark = await call('mail/markAllRead', { view: 'inbox', profileId: profId })
    check('mail/markAllRead 空集合 Profile 回 0', emptyProfileMark?.updated === 0, JSON.stringify(emptyProfileMark))
    const defaultList = await call('mail/list', { role: 'inbox', limit: 10, profileId: 'default' })
    const unfiltered = await call('mail/list', { role: 'inbox', limit: 10 })
    check(
      "profileId='default' 等价不过滤",
      Array.isArray(defaultList?.items) && defaultList.items.length === unfiltered?.items?.length,
    )
    const ghostList = await call('mail/list', { role: 'inbox', limit: 10, profileId: 'ghost-profile' })
    check(
      '未知 profileId 降级为不过滤',
      Array.isArray(ghostList?.items) && ghostList.items.length === defaultList.items.length,
    )
  }

  await call('profile/delete', { id: profId })
  const profListFinal = await call('profile/list')
  check('profile/delete 生效', profListFinal?.profiles?.every?.((item) => item.id !== profId))
  await expectError('profile/delete 未知 id', call('profile/delete', { id: 'nope' }), -32000)

  // ---- W4-E：MCP 权限模型（agent/config）与新工具面（16→20） ----
  {
    const config0 = await call('agent/config')
    check(
      'agent/config 默认目录（20 工具全启用，updatedAt=null）',
      Array.isArray(config0?.tools) && config0.tools.length === 20 && config0.updatedAt === null,
      `tools=${config0?.tools?.length}`,
    )
    check(
      'draft_send/calendar_delete 默认需审批，其余免审批',
      config0?.tools?.find((item) => item.tool === 'draft_send')?.requiresApproval === true &&
        config0?.tools?.find((item) => item.tool === 'calendar_delete')?.requiresApproval === true &&
        config0?.tools?.filter((item) => item.requiresApproval).length === 2,
    )

    // 单项式保存：禁用 mail_list → mcp/call 报 -32602 且记 refused 活动
    const disabled = await call('agent/configSet', { tool: 'mail_list', enabled: false })
    check(
      'agent/configSet 单项回读（updatedAt 刷新）',
      disabled?.tools?.find((item) => item.tool === 'mail_list')?.enabled === false &&
        typeof disabled?.updatedAt === 'number',
    )
    await expectError(
      '禁用工具 mcp/call 报 -32602',
      call('mcp/call', { tool: 'mail_list', arguments: {} }),
      -32602,
      '工具已被禁用',
    )
    const activityAfterDisabled = await call('agent/activity', { limit: 10 })
    check(
      '禁用拒绝记入活动日志',
      (activityAfterDisabled?.items ?? []).some(
        (item) => item.tool === 'mail_list' && item.outcome === 'refused',
      ),
    )

    // 批量式补丁 + reset 恢复默认
    const batch = await call('agent/configSet', {
      tools: [
        { tool: 'mail_list', enabled: true },
        { tool: 'mail_read', requiresApproval: true },
      ],
    })
    check(
      'agent/configSet 批量回读',
      batch?.tools?.find((item) => item.tool === 'mail_list')?.enabled === true &&
        batch?.tools?.find((item) => item.tool === 'mail_read')?.requiresApproval === true,
    )
    const reset = await call('agent/configSet', { reset: true })
    check(
      '恢复默认',
      reset?.tools?.every((item) => item.enabled === true) &&
        reset?.tools?.find((item) => item.tool === 'mail_read')?.requiresApproval === false,
    )
    await expectError(
      '未知工具的配置拒绝',
      call('agent/configSet', { tool: 'nope', enabled: false }),
      -32602,
      '未知工具',
    )

    // 新工具的审批路径：draft_send / calendar_delete 默认 requiresApproval，
    // 未带 approve:true 的生效调用报 -32000 approval required
    await expectError(
      'draft_send 未审批报 -32000',
      call('mcp/call', { tool: 'draft_send', arguments: { draftId: 1 } }),
      -32000,
      'approval required',
    )
    await expectError(
      'calendar_delete 未审批报 -32000',
      call('mcp/call', { tool: 'calendar_delete', arguments: { id: 1 } }),
      -32000,
      'approval required',
    )
    // approve:true 过审批关，落到 writable 门卫（默认关写）
    await expectError(
      'draft_send 审批后落写门卫',
      call('mcp/call', { tool: 'draft_send', arguments: { draftId: 1, approve: true } }),
      -32000,
      'permission denied',
    )

    // 新只读工具：mailbox_folders / contact_lookup
    const foldersCall = await call('mcp/call', { tool: 'mailbox_folders', arguments: {} })
    const foldersPayload = JSON.parse(foldersCall?.content?.[0]?.text ?? '{}')
    check(
      'mailbox_folders 分组列表可用',
      Array.isArray(foldersPayload?.items) && foldersPayload.items.every((item) => Array.isArray(item.folders)),
      `count=${foldersPayload?.count}`,
    )
    // 造一条带邮箱数组的联系人（contact/save 的 email 简写字段 core 不落库，
    // 须走 emails 数组），lookup 按邮箱与姓名各命中一次
    await call('contact/save', {
      contact: { name: 'W4 查找', emails: [{ value: 'w4lookup@example.test' }] },
    })
    const byEmail = JSON.parse(
      (await call('mcp/call', { tool: 'contact_lookup', arguments: { query: 'w4lookup@example.test' } }))
        ?.content?.[0]?.text ?? '{}',
    )
    check(
      'contact_lookup 按邮箱命中',
      byEmail?.items?.some?.((item) => item.email === 'w4lookup@example.test'),
      `count=${byEmail?.count}`,
    )
    const byName = JSON.parse(
      (await call('mcp/call', { tool: 'contact_lookup', arguments: { query: 'W4 查找' } }))
        ?.content?.[0]?.text ?? '{}',
    )
    check(
      'contact_lookup 按姓名命中（多词全匹配走 suggest）',
      byName?.items?.some?.((item) => item.name === 'W4 查找'),
      `count=${byName?.count}`,
    )
    // W5-A：主路径改走 core suggest_contacts（互动频率排名）。返回形状保持
    // id/name/email 精简三条；suggest 层无联系人 id，id 允许为 null。
    const byEmailItem = byEmail?.items?.find?.((item) => item.email === 'w4lookup@example.test')
    check(
      'contact_lookup 返回 id/name/email 精简形状',
      byEmailItem != null && 'id' in byEmailItem && 'name' in byEmailItem && 'email' in byEmailItem,
      JSON.stringify(byEmailItem ?? null),
    )
    // 带搜索算子的 query：suggest 先剥离算子（from: 变过滤器），自由词
    // 「查找」仍按多词全匹配命中姓名
    const withOperator = JSON.parse(
      (await call('mcp/call', { tool: 'contact_lookup', arguments: { query: 'from:w4lookup@example.test 查找' } }))
        ?.content?.[0]?.text ?? '{}',
    )
    check(
      'contact_lookup 剥离搜索算子后仍命中',
      withOperator?.items?.some?.((item) => item.name === 'W4 查找'),
      `count=${withOperator?.count}`,
    )
  }

  // ---- W5-C：OpenPGP（GnuPG 桥，optional 降级）----
  // 对环境鲁棒：本机有没有 gpg 都要全过——按 find_gpg 同款候选探测分两支断言。
  const gpgBinary = findHostGpg()
  const pgpStatus = await call('pgp/status', {})
  check(
    'pgp/status 返回 available 布尔',
    typeof pgpStatus?.available === 'boolean',
    JSON.stringify(pgpStatus),
  )
  await expectError('pgp/sign 空文本报 -32602', call('pgp/sign', { text: '' }), -32602, '签名内容')
  await expectError(
    'pgp/encrypt 空收件人报 -32602',
    call('pgp/encrypt', { text: 'hi' }),
    -32602,
    '收件人',
  )
  await expectError('pgp/decrypt 空文本报 -32602', call('pgp/decrypt', { text: '  ' }), -32602, '解密内容')
  await expectError(
    'pgp/sign 口令含换行报 -32602',
    call('pgp/sign', { text: 'hi', passphrase: 'a\nb' }),
    -32602,
    'passphrase',
  )
  if (gpgBinary) {
    check('pgp/status（有 gpg）available=true', pgpStatus.available === true, JSON.stringify(pgpStatus))
    check(
      'pgp/status（有 gpg）带版本与二进制路径',
      typeof pgpStatus.version === 'string' && pgpStatus.version.length > 0 && typeof pgpStatus.binary === 'string',
      `${pgpStatus.version} @ ${pgpStatus.binary}`,
    )
    const signed = await call('pgp/sign', { text: 'DBX W5-C engine-check 签名文本' })
    check(
      'pgp/sign 真签产物含 clear-sign armor',
      typeof signed?.signed === 'string' &&
        signed.signed.includes('-----BEGIN PGP SIGNED MESSAGE-----') &&
        signed.signed.includes('-----END PGP SIGNATURE-----') &&
        signed.signed.includes('DBX W5-C engine-check 签名文本'),
    )
  } else {
    check(
      'pgp/status（无 gpg）available=false 且带降级说明',
      pgpStatus.available === false && String(pgpStatus.error || '').includes('未检测到 GnuPG'),
      JSON.stringify(pgpStatus),
    )
    await expectError('pgp/sign 无 gpg 报 -32000 可读错误', call('pgp/sign', { text: 'hi' }), -32000, '未检测到 GnuPG')
    await expectError(
      'pgp/encrypt 无 gpg 报 -32000 可读错误',
      call('pgp/encrypt', { text: 'hi', toFingerprints: ['AB12CD34EF5660789'] }),
      -32000,
      '未检测到 GnuPG',
    )
    await expectError(
      'pgp/decrypt 无 gpg 报 -32000 可读错误',
      call('pgp/decrypt', { text: '-----BEGIN PGP MESSAGE-----\nx\n-----END PGP MESSAGE-----' }),
      -32000,
      '未检测到 GnuPG',
    )
  }
  try {
    const pgpKeys = await call('pgp/keys', {})
    check('pgp/keys 返回 keys 数组', Array.isArray(pgpKeys?.keys), JSON.stringify(pgpKeys)?.slice(0, 160))
    if (gpgBinary) {
      check(
        'pgp/keys 元素形状（fingerprint/uids/hasSecret）',
        pgpKeys.keys.every(
          (key) =>
            typeof key?.fingerprint === 'string' &&
            Array.isArray(key?.uids) &&
            typeof key?.hasSecret === 'boolean',
        ),
      )
    }
  } catch (error) {
    const code = error?.rpc?.code
    check(
      'pgp/keys（无 gpg）报 -32000 可读错误',
      code === -32000 && String(error?.message).includes('未检测到 GnuPG'),
      `code=${code} ${error?.message}`,
    )
  }

  // ---- W6：连接设置对齐（服务器字段可编辑 / 网络代理 / 纯文本回复）----
  // 离线覆盖：参数校验在碰 core 之前报 -32602（点名参数）；代理设置走
  // core 独立 API（无网络交互）；真连路径（建号/编辑重校验服务器）需可达
  // 服务器，由 UI/真机覆盖。
  await expectError(
    'account/update 非法 incomingSecurity 报 -32602',
    call('account/update', { id: 999999, incomingSecurity: 'bogus' }),
    -32602,
    'incomingSecurity',
  )
  await expectError(
    'account/update 非法 incomingLogin 报 -32602',
    call('account/update', { id: 999999, incomingLogin: 'nope' }),
    -32602,
    'incomingLogin',
  )
  await expectError(
    'account/update 越界 incomingPort 报 -32602',
    call('account/update', { id: 999999, incomingPort: 65536 }),
    -32602,
    'incomingPort',
  )
  // 只有展示项字段时不进编辑路径：未知账户保持旧行为（-32000 账户不存在），
  // 不会因为走了新路径而改变错误码。
  await expectError(
    'account/update 仅 displayName 保持旧行为（未知账户 -32000）',
    call('account/update', { id: 999999, displayName: 'x' }),
    -32000,
    '账户不存在',
  )
  await expectError(
    'createPop3 非法 smtpLogin 报 -32602',
    call('account/createPop3', {
      email: 'u@example.test',
      pop3Host: 'pop.example.test',
      password: 'pw',
      smtpLogin: 'nope',
    }),
    -32602,
    'smtpLogin',
  )
  await expectError(
    'createPop3 非字符串 trustedCertificatePem 报 -32602',
    call('account/createPop3', {
      email: 'u@example.test',
      pop3Host: 'pop.example.test',
      password: 'pw',
      trustedCertificatePem: 3,
    }),
    -32602,
    'trustedCertificatePem',
  )
  // W9-K6：创建路径端口严格校验——越界/负数/字符串都报 -32602 点名参数，
  // 不再静默钳制（clamp）或回落默认值。
  await expectError(
    'account/add imapPort 越界报 -32602',
    call('account/add', {
      email: 'u@example.test',
      imapHost: 'h.example.test',
      password: 'pw',
      imapPort: 65536,
    }),
    -32602,
    'imapPort',
  )
  await expectError(
    'account/add imapPort 负数报 -32602',
    call('account/add', {
      email: 'u@example.test',
      imapHost: 'h.example.test',
      password: 'pw',
      imapPort: -1,
    }),
    -32602,
    'imapPort',
  )
  await expectError(
    'account/add imapPort 字符串报 -32602（不再回落默认）',
    call('account/add', {
      email: 'u@example.test',
      imapHost: 'h.example.test',
      password: 'pw',
      imapPort: '993',
    }),
    -32602,
    'imapPort',
  )
  await expectError(
    'createPop3 pop3Port 越界报 -32602',
    call('account/createPop3', {
      email: 'u@example.test',
      pop3Host: 'pop.example.test',
      password: 'pw',
      pop3Port: 0,
    }),
    -32602,
    'pop3Port',
  )

  // W6-C：预设库扩容——19 家、含 POP3/JMAP 字段、域名识别可命中。
  const presetsW6 = await call('account/presets')
  const presetItems = presetsW6?.items ?? []
  const qqPreset = presetItems.find((item) => item.key === 'qq')
  const fastmailPreset = presetItems.find((item) => item.key === 'fastmail')
  check(
    'account/presets 扩容 19 家且 POP3/JMAP 字段齐备',
    presetItems.length >= 19 &&
      qqPreset?.pop3Host === 'pop.qq.com' &&
      qqPreset?.pop3Port === 995 &&
      fastmailPreset?.jmapUrl === 'https://api.fastmail.com/jmap' &&
      presetItems.every((item) => ['imap', 'graph'].includes(item.provider)),
    `items=${presetItems.length}`,
  )

  // settings/get 暴露 networkProxy（mode+manual 形状）与只读的
  // networkProxyPasswordSaved。
  const settingsW6 = await call('settings/get')
  check(
    'settings/get 暴露 networkProxy 与 networkProxyPasswordSaved',
    settingsW6?.settings?.networkProxy &&
      typeof settingsW6.settings.networkProxy.mode === 'string' &&
      typeof settingsW6.settings.networkProxy.manual === 'object' &&
      typeof settingsW6.settings.networkProxyPasswordSaved === 'boolean',
    JSON.stringify(settingsW6?.settings?.networkProxy),
  )
  await expectError(
    'settings/set 手动代理缺主机报 -32602',
    call('settings/set', {
      settings: { networkProxy: { mode: 'manual', manual: { kind: 'socks5', host: '', port: 1080 } } },
    }),
    -32602,
  )
  await expectError(
    'settings/set 非法 networkProxy.mode 报 -32602',
    call('settings/set', { settings: { networkProxy: { mode: 'bogus' } } }),
    -32602,
    'mode',
  )
  const proxySet = await call('settings/set', {
    settings: {
      networkProxy: {
        mode: 'manual',
        manual: { kind: 'http', host: '127.0.0.1', port: 8080, user: 'u', bypass: 'localhost' },
      },
    },
    proxyPassword: 'engine-check-proxy-pw',
  })
  check(
    'settings/set networkProxy manual 回显 + proxyPassword 保存',
    proxySet?.settings?.networkProxy?.mode === 'manual' &&
      proxySet.settings.networkProxy.manual?.kind === 'http' &&
      proxySet.settings.networkProxy.manual?.host === '127.0.0.1' &&
      proxySet.settings.networkProxy.manual?.port === 8080 &&
      proxySet.settings.networkProxyPasswordSaved === true,
    JSON.stringify(proxySet?.settings?.networkProxy),
  )
  // 顶层 proxyPassword=''（不在 settings 里）= 清除已存代理密码。
  const proxyPwClear = await call('settings/set', { settings: {}, proxyPassword: '' })
  check(
    'proxyPassword 空串清除 passwordSaved',
    proxyPwClear?.settings?.networkProxyPasswordSaved === false,
    JSON.stringify(proxyPwClear?.settings?.networkProxyPasswordSaved),
  )
  // 收尾回 system；mode 切走不清 manual 配置（与 core 语义一致）。
  const proxyReset = await call('settings/set', { settings: { networkProxy: { mode: 'system' } } })
  check(
    'networkProxy 收敛回 system 且保留 manual 配置',
    proxyReset?.settings?.networkProxy?.mode === 'system' &&
      proxyReset.settings.networkProxy.manual?.host === '127.0.0.1' &&
      proxyReset.settings.networkProxy.manual?.port === 8080,
    JSON.stringify(proxyReset?.settings?.networkProxy),
  )

  // account/settings 视图含 plainTextReplies：core 的配置列表把本地邮件
  // 账户排除在外（list_configs 过滤 local），空库又没有真实密码账户，
  // 所以这里按账户有无分流——查得到配置就断言键与写入回显，查不到就 SKIP。
  let localAcctSettings = null
  try {
    localAcctSettings = await call('account/settings', { id: localMailA.accountId })
  } catch {
    // 本地邮件账户在配置列表之外（-32000 账户不存在），按无账户处理。
  }
  if (localAcctSettings?.settings) {
    check(
      'account/settings 视图含 plainTextReplies',
      typeof localAcctSettings.settings.plainTextReplies === 'boolean',
      JSON.stringify(localAcctSettings.settings),
    )
    const plainSet = await call('account/settingsSet', {
      id: localMailA.accountId,
      settings: { plainTextReplies: false },
    })
    check(
      'account/settingsSet plainTextReplies 写入回显',
      plainSet?.settings?.plainTextReplies === false,
      JSON.stringify(plainSet?.settings),
    )
  } else {
    console.log('SKIP account/settings plainTextReplies：engine-check 环境无真实账户')
  }

  // W9-K5(a)：本地邮件账户可按 localMail 返回的 id 删除（此前报「账户不
  // 存在」，K1 修复后毒行可清理），删除后列表只剩真实账户。收尾执行，
  // 不影响前面的段落。
  const localRemoved = await call('account/remove', { id: localMailA.accountId })
  check(
    'K1 account/remove 可删除本地邮件账户',
    localRemoved?.deleted === true,
    JSON.stringify(localRemoved),
  )
  const listAfterRemove = (await call('account/list'))?.items ?? []
  check(
    'K1 删除后列表只剩真实账户',
    !listAfterRemove.some((item) => item.id === localMailA.accountId) &&
      listAfterRemove.some((item) => item.id === mockAccountId),
    JSON.stringify(listAfterRemove.map((item) => item.id)),
  )
  const localMailAgain = await call('account/localMail', {})
  check(
    'K1 删除后可重新创建本地邮件账户',
    Number.isInteger(localMailAgain?.accountId) &&
      localMailAgain.accountId > 0 &&
      localMailAgain.accountId !== localMailA.accountId,
    JSON.stringify(localMailAgain),
  )
} finally {
  imapMock?.close()
  smtpMock?.close()
  child.stdin.end()
  child.kill()
  rmSync(dataDir, { recursive: true, force: true })
}

if (failures.length) {
  console.error(`\n失败 ${failures.length} 项：${failures.join('、')}`)
  process.exit(1)
}
console.log('\n全部通过')

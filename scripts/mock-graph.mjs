/**
 * 本地 Microsoft Graph / OAuth2 mock 服务器（冒烟测试专用）
 *
 * 模拟最小可用的 OAuth2 授权码 + PKCE 流程与 Graph API 子集：
 * authorize / token（含 refresh 轮换）/ me / mailFolders / messages 列表与
 * delta / $value 原文 / PATCH 旗标 / move / delete / MIME 建草稿 + send。
 * 另有 /__test/* 控制端点：注入增量变化、读取收到的 MIME、重置状态。
 *
 * token 的 expires_in 固定为 0：强制 sidecar 每次使用前刷新，
 * 从而真实走一遍 refresh_token 轮换（旧 refresh_token 会被拒绝）。
 *
 * 用法（一般由 sidecar-check.mjs 调起，无需手工运行）：
 *   const mock = await startMockGraph();  // ESM 导入
 *   // 或独立运行观察：node scripts/mock-graph.mjs
 */
import { createHash } from 'node:crypto'
import http from 'node:http'

/** 极简 RFC822 夹具 */
function mime({ subject, from, to, messageId, date = 'Mon, 1 Jan 2024 10:00:00 +0000', inReplyTo = '', references = '', html = '<p>正文</p>' }) {
  const headers = [
    `Message-ID: ${messageId}`,
    `Subject: ${subject}`,
    `From: ${from}`,
    `To: ${to}`,
    `Date: ${date}`,
    'MIME-Version: 1.0',
    'Content-Type: text/html; charset=utf-8',
  ]
  if (inReplyTo) headers.push(`In-Reply-To: ${inReplyTo}`)
  if (references) headers.push(`References: ${references}`)
  return `${headers.join('\r\n')}\r\n\r\n${html}\r\n`
}

const now = () => '2024-01-01T10:00:00Z'
let serial = 0
const nextId = () => `mock-${++serial}`

/** 文件夹与邮件夹具（reset 时重建） */
let state
// 当前请求的用户路径前缀（/v1.0/me 或 /v1.0/users/{id}）：delta 的 nextLink/deltaLink 要回到同一前缀，像真实 Graph 一样
let userPrefix = '/v1.0/me'
function resetState() {
  serial = 0
  const m1 = { id: nextId(), conversation: 'conv-weekly', received: '2024-01-01T10:00:00Z', seen: false, flagged: false, hasAttachments: false,
    mime: mime({ subject: '第一封：项目周报', from: '张三 <zhangsan@example.com>', to: 'user@example.com', messageId: '<m1@example.com>', date: 'Mon, 1 Jan 2024 10:00:00 +0000' }) }
  const m2 = { id: nextId(), conversation: 'conv-weekly', received: '2024-01-01T09:00:00Z', seen: true, flagged: true, hasAttachments: false,
    mime: mime({ subject: '第二封：回复：项目周报', from: '李四 <lisi@example.com>', to: 'user@example.com', messageId: '<m2@example.com>', date: 'Mon, 1 Jan 2024 09:00:00 +0000', inReplyTo: '<m1@example.com>', references: '<m1@example.com>' }) }
  const m3 = { id: nextId(), conversation: 'conv-login', received: '2024-01-01T08:00:00Z', seen: false, flagged: false, hasAttachments: false,
    mime: mime({ subject: '第三封：登录提醒', from: '通知 <noreply@example.com>', to: 'user@example.com', messageId: '<m3@example.com>', date: 'Mon, 1 Jan 2024 08:00:00 +0000' }) }
  const sent = { id: nextId(), conversation: 'conv-sent', received: '2024-01-01T07:00:00Z', seen: true, flagged: false, hasAttachments: false,
    mime: mime({ subject: '发出：你好', from: '我 <user@example.com>', to: 'friend@example.com', messageId: '<s1@example.com>', date: 'Mon, 1 Jan 2024 07:00:00 +0000' }) }
  state = {
    folders: [
      { id: 'f-inbox', name: '收件箱', wellKnown: 'inbox', total: 3, unread: 2, messages: [m1, m2, m3] },
      { id: 'f-sent', name: '已发送', wellKnown: 'sentitems', total: 1, unread: 0, messages: [sent] },
      { id: 'f-drafts', name: '草稿', wellKnown: 'drafts', total: 0, unread: 0, messages: [] },
      { id: 'f-deleted', name: '已删除', wellKnown: 'deleteditems', total: 0, unread: 0, messages: [] },
      { id: 'f-junk', name: '垃圾邮件', wellKnown: 'junkemail', total: 0, unread: 0, messages: [] },
      { id: 'f-archive', name: '存档', wellKnown: 'archive', total: 0, unread: 0, messages: [] },
      { id: 'f-custom', name: '项目', wellKnown: '', total: 0, unread: 0, messages: [] },
    ],
    // delta 队列：注入的变化等下一次带 deltaLink 的请求消费
    deltaQueue: [],
    // 只被 $search 看到、不参与 delta 的邮件（模拟「本机窗口之外的历史邮件」）
    searchOnly: [],
    deltaConsumed: 0,
    // 每个 delta 请求的记录：{ folderId, token, filter }（/__test/deltaRequests 读）
    deltaRequests: [],
    // OAuth 状态
    challenges: new Map(), // code → {challenge, state}
    usedCodes: new Set(),
    refreshTokenSeq: 0,
    currentRefresh: null,
    usedRefresh: new Set(),
    currentAccess: null,
    accessSeq: 0,
    // client_credentials 发出的应用令牌都保持有效（并发刷新/多 actor 不会互相踢掉）
    appTokens: new Set(),
    // 收到的 Graph 请求（`METHOD 原始路径`），/__test/requests 读取
    requests: [],
    appSecret: 'app-secret-check', // client_credentials 校验用
    // 收到的发送内容（校验线程头）
    sentMimes: [],
    // 测试开关（/__test/config 改，reset 恢复默认；默认行为与不加这些开关时完全一致）：
    // moveGivesNewId：move 之后邮件换新 id（真实 Graph 的行为）；
    // sendDropsAnswer：sendMail 收下邮件、但不回应就断开连接（客户端读不到 202）；
    // sentCopyDelayMs：sendMail 的「已发送」副本延迟这么久才出现（Exchange 归档有延迟）。
    //
    // 边缘同步用（graph-app-edge-sync-check.mjs，默认全部关闭、行为不变）：
    // valueFaults：{ <邮件 id>: { status, times } }，GET $value 先回这个状态码 times 次（-1 = 一直）；
    // deltaGone：{ folderId, times }，带 $deltatoken 的 delta 请求回 410（syncStateNotFound）times 次；
    // writeFaultStatus：非 0 时 PATCH / move / delete / permanentDelete 一律回这个状态码；
    // emptyFresh：文件夹 id，其全量读取（无 delta 令牌）回空页。
    config: { moveGivesNewId: false, sendDropsAnswer: false, sentCopyDelayMs: 0, valueFaults: {}, deltaGone: { folderId: '', times: 0 }, writeFaultStatus: 0, emptyFresh: '' },
    // sidecar 回调地址（authorize 时注册）
    lastAuthorizeQuery: null,
  }
  state.currentRefresh = null
}
resetState()

function folder(id) {
  return state.folders.find((item) => item.id === id)
}

/** 解码 MIME encoded-word（=?utf-8?B?...?= / =?utf-8?Q?...?=）；真实 Graph 的 subject 字段是解码后的明文 */
function decodeEncodedWord(raw) {
  return raw.replace(/=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g, (_, charset, encoding, text) => {
    try {
      if (encoding.toLowerCase() === 'b') {
        return Buffer.from(text, 'base64').toString(charset.toLowerCase() === 'utf-8' ? 'utf8' : charset)
      }
      const qEncoded = String(text).replace(/_/g, ' ').replace(/=([0-9A-Fa-f]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
      return Buffer.from(qEncoded, 'binary').toString(charset.toLowerCase() === 'utf-8' ? 'utf8' : charset)
    } catch {
      return text
    }
  })
}

function messageJson(message) {
  const header = (name) => message.mime.split('\r\n\r\n')[0].split('\r\n').find((line) => line.startsWith(`${name}:`)) || ''
  const from = header('From').slice(5).trim()
  const nameMatch = from.match(/^(.*)</)
  const addrMatch = from.match(/<(.*)>/)
  const to = header('To').slice(3).trim()
  return {
    id: message.id,
    // 真实 Graph 每封邮件都有 conversationId；未标注的夹具退化为独立会话
    conversationId: message.conversation || message.id,
    internetMessageId: header('Message-ID').slice(11).trim() || null,
    subject: decodeEncodedWord(header('Subject').slice(8).trim()),
    from: { emailAddress: { name: nameMatch ? nameMatch[1].trim() : from, address: addrMatch ? addrMatch[1] : from } },
    toRecipients: to.split(',').map((address) => ({ emailAddress: { address: address.trim() } })),
    receivedDateTime: message.received,
    isRead: message.seen,
    isDraft: Boolean(message.draft),
    flag: { flagStatus: message.flagged ? 'flagged' : 'notFlagged' },
    hasAttachments: message.hasAttachments,
    bodyPreview: '正文',
  }
}

function baseUrl(request) {
  return `http://127.0.0.1:${request.socket.localPort}`
}

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

/** PKCE S256 校验 */
function challengeOf(verifier) {
  return createHash('sha256').update(verifier).digest('base64url')
}

export function startMockGraph() {
  const server = http.createServer((request, response) => {
    const chunks = []
    request.on('data', (chunk) => chunks.push(chunk))
    request.on('end', () => {
      const body = Buffer.concat(chunks)
      const url = new URL(request.url, baseUrl(request))
      let path = url.pathname
      const base = baseUrl(request)
      const bearer = (request.headers.authorization || '').replace(/^Bearer\s+/, '')

      try {
        /* ---------- 控制端点 ---------- */
        if (path === '/__test/reset') {
          resetState()
          return json(response, 200, { ok: true })
        }
        if (path === '/__test/sent') {
          return json(response, 200, { items: state.sentMimes })
        }
        if (path === '/__test/requests') {
          return json(response, 200, { items: state.requests })
        }
        if (path === '/__test/state') {
          // 服务端当前邮箱快照（校验旗标 / 移动 / 删除是否真的推到了服务器）
          const subjectOf = (message) => decodeEncodedWord((message.mime.match(/^Subject:\s*(.*)$/m) || [, ''])[1].trim())
          return json(response, 200, {
            folders: state.folders.map((item) => ({
              id: item.id,
              displayName: item.name,
              parentId: item.parentId || null,
              wellKnown: item.wellKnown,
              messages: item.messages.map((message) => ({ id: message.id, subject: subjectOf(message), seen: message.seen, flagged: message.flagged })),
            })),
          })
        }
        if (path === '/__test/injectSearch') {
          // 注入只被 $search 看到、不参与 delta 的邮件：{ subject, from?, to?, received?, seen? }
          const spec = JSON.parse(body.toString() || '{}')
          const message = {
            id: nextId(),
            received: spec.received || '2023-06-01T10:00:00Z',
            seen: Boolean(spec.seen),
            flagged: false,
            hasAttachments: Boolean(spec.hasAttachments),
            mime: mime({
              subject: spec.subject || '历史邮件',
              from: spec.from || '归档 <archive@example.com>',
              to: spec.to || 'user@example.com',
              messageId: `<search-${nextId()}@example.com>`,
              date: 'Thu, 1 Jun 2023 10:00:00 +0000',
            }),
          }
          state.searchOnly.push(message)
          return json(response, 200, { id: message.id })
        }
        if (path === '/__test/deltaRequests') {
          return json(response, 200, { items: state.deltaRequests })
        }
        if (path === '/__test/deltaConsumed') {
          return json(response, 200, { count: state.deltaConsumed })
        }
        if (path === '/__test/config') {
          // 合并测试开关（见 resetState 里 config 的说明）；GET 读回当前值
          if (request.method === 'POST') Object.assign(state.config, JSON.parse(body.toString() || '{}'))
          return json(response, 200, state.config)
        }
        if (path === '/__test/dropFolder') {
          // 模拟另一个客户端删掉了某个文件夹（其中的邮件一并消失；不产生 delta，本机文件夹表不变）
          const spec = JSON.parse(body.toString() || '{}')
          state.folders = state.folders.filter((item) => item.id !== spec.id)
          return json(response, 200, { ok: true })
        }
        if (path === '/__test/relocate') {
          // 模拟「另一个客户端」把邮件挪到别的文件夹：邮件换新 id，源文件夹出 removed、目标文件夹出 upsert
          const spec = JSON.parse(body.toString() || '{}')
          for (const item of state.folders) {
            const index = item.messages.findIndex((entry) => entry.id === spec.id)
            if (index < 0) continue
            const [message] = item.messages.splice(index, 1)
            item.total = item.messages.length
            state.deltaQueue.push({ kind: 'remove', folderId: item.id, id: spec.id })
            message.id = nextId()
            const target = folder(spec.toFolderId)
            target.messages.unshift(message)
            target.total = target.messages.length
            state.deltaQueue.push({ kind: 'upsert', folderId: target.id, message })
            return json(response, 200, { id: message.id })
          }
          return json(response, 404, { error: 'unknown message' })
        }
        if (path === '/__test/inject') {
          // 注入增量：新邮件 / 删除 / 旗标变化（均按 folderId 归属到具体文件夹）
          const spec = JSON.parse(body.toString() || '{}')
          if (spec.newMessage) {
            const message = {
              id: nextId(),
              // received：ISO 时间（边缘检查需要落在邮件历史窗口里）；seen：已读
              received: spec.newMessage.received || '2024-01-01T11:00:00Z',
              seen: Boolean(spec.newMessage.seen),
              flagged: false,
              hasAttachments: false,
              mime: mime({
                subject: spec.newMessage.subject || '第四封：增量新邮件',
                from: '增量 <delta@example.com>',
                to: 'user@example.com',
                messageId: spec.newMessage.messageId ? `<${spec.newMessage.messageId}>` : `<${nextId()}@example.com>`,
                date: 'Mon, 1 Jan 2024 11:00:00 +0000',
              }),
            }
            folder(spec.folderId).messages.unshift(message)
            // silent：只出现在文件夹里（全量读取看得到），不进增量队列
            if (!spec.newMessage.silent) state.deltaQueue.push({ kind: 'upsert', folderId: spec.folderId, message })
          }
          if (spec.silentRemoveId) {
            // 服务端删除了邮件，但没有任何增量记录（delta 状态过期后的「空窗」）
            for (const item of state.folders) item.messages = item.messages.filter((message) => message.id !== spec.silentRemoveId)
          }
          if (spec.removeId) {
            let owner = null
            for (const item of state.folders) {
              if (item.messages.some((message) => message.id === spec.removeId)) owner = item.id
              item.messages = item.messages.filter((message) => message.id !== spec.removeId)
            }
            state.deltaQueue.push({ kind: 'remove', id: spec.removeId, folderId: owner || spec.folderId })
          }
          if (spec.flagId) {
            let owner = null
            for (const item of state.folders) {
              const target = item.messages.find((message) => message.id === spec.flagId)
              if (target) {
                target.flagged = Boolean(spec.flagged)
                owner = item.id
              }
            }
            state.deltaQueue.push({ kind: 'flag', id: spec.flagId, flagged: Boolean(spec.flagged), folderId: owner || spec.folderId })
          }
          return json(response, 200, { ok: true })
        }

        /* ---------- OAuth2 ---------- */
        if (path.endsWith('/oauth2/v2.0/authorize')) {
          const code = `code-${++serial}`
          state.challenges.set(code, {
            challenge: url.searchParams.get('code_challenge'),
            state: url.searchParams.get('state'),
          })
          state.lastAuthorizeQuery = Object.fromEntries(url.searchParams)
          return json(response, 200, { code, state: url.searchParams.get('state') })
        }
        if (path.endsWith('/oauth2/v2.0/token')) {
          const form = new URLSearchParams(body.toString())
          const grant = form.get('grant_type')
          if (grant === 'authorization_code') {
            const code = form.get('code')
            const entry = state.challenges.get(code)
            if (!entry || state.usedCodes.has(code)) {
              return json(response, 400, { error: 'invalid_grant', error_description: 'code 无效或已使用' })
            }
            if (challengeOf(form.get('code_verifier')) !== entry.challenge) {
              return json(response, 400, { error: 'invalid_grant', error_description: 'PKCE 校验失败' })
            }
            state.usedCodes.add(code)
            state.currentRefresh = `rt-${++state.refreshTokenSeq}`
            state.currentAccess = `at-${++state.accessSeq}`
            return json(response, 200, {
              token_type: 'Bearer',
              scope: 'offline_access Mail.ReadWrite Mail.Send User.Read',
              expires_in: 0, // 强制每次使用前刷新，验证轮换
              access_token: state.currentAccess,
              refresh_token: state.currentRefresh,
            })
          }
          if (grant === 'refresh_token') {
            const token = form.get('refresh_token')
            if (!token || token !== state.currentRefresh || state.usedRefresh.has(token)) {
              return json(response, 400, { error: 'invalid_grant', error_description: `refresh_token 已失效（${token}）` })
            }
            state.usedRefresh.add(token)
            state.currentRefresh = `rt-${++state.refreshTokenSeq}`
            state.currentAccess = `at-${++state.accessSeq}`
            return json(response, 200, {
              token_type: 'Bearer',
              scope: 'offline_access Mail.ReadWrite Mail.Send User.Read',
              expires_in: 0,
              access_token: state.currentAccess,
              refresh_token: state.currentRefresh,
            })
          }
          if (grant === 'client_credentials') {
            // 纯后台接入：校验 client_secret，发无 refresh_token 的应用令牌
            const secret = form.get('client_secret')
            if (!secret || secret !== state.appSecret) {
              return json(response, 401, { error: 'invalid_client', error_description: 'client_secret 校验失败' })
            }
            state.currentAccess = `at-${++state.accessSeq}`
            state.appTokens.add(state.currentAccess)
            return json(response, 200, {
              token_type: 'Bearer',
              scope: 'https://graph.microsoft.com/.default',
              expires_in: 3600,
              access_token: state.currentAccess,
            })
          }
          return json(response, 400, { error: 'unsupported_grant_type' })
        }

        /* ---------- Graph：鉴权 ---------- */
        if (path.startsWith('/v1.0/')) {
          // 纯后台接入走 /v1.0/users/{id}/...，与 /me 同构，归一化后共用路由
          if (state.requests.length < 5000) state.requests.push(`${request.method} ${decodeURIComponent(path)}`)
          userPrefix = (path.match(/^\/v1\.0\/users\/[^/]+/) || ['/v1.0/me'])[0]
          path = path.replace(/^\/v1\.0\/users\/[^/]+/, '/v1.0/me')
          if (bearer !== state.currentAccess && !state.appTokens.has(bearer)) {
            return json(response, 401, { error: { code: 'InvalidAuthenticationToken', message: `token 过期（收到 ${bearer || '空'}，期望 ${state.currentAccess}）` } })
          }
          if (path === '/v1.0/me') {
            return json(response, 200, { displayName: '冒烟用户', userPrincipalName: 'user@example.com', id: 'me-1' })
          }
          if (path === '/v1.0/me/mailFolders') {
            if (request.method === 'POST') {
              // 建文件夹：{ displayName, parentFolderId? }；同一父级下重名回 409，像真实 Graph 一样
              const spec = JSON.parse(body.toString() || '{}')
              const name = String(spec.displayName || '').trim()
              const parentId = spec.parentFolderId || ''
              if (!name) return json(response, 400, { error: { code: 'ErrorInvalidRequest', message: 'displayName 不能为空' } })
              if (parentId && !folder(parentId)) return json(response, 404, { error: { code: 'ErrorItemNotFound', message: '父文件夹不存在' } })
              if (state.folders.some((entry) => entry.name === name && (entry.parentId || '') === parentId)) {
                return json(response, 409, { error: { code: 'ErrorDuplicateFolderName', message: '同名文件夹已存在' } })
              }
              const created = { id: `f-${nextId()}`, name, wellKnown: '', total: 0, unread: 0, messages: [], parentId: parentId || null }
              state.folders.push(created)
              return json(response, 201, folderJson(created))
            }
            return json(response, 200, { value: state.folders.map((item) => folderJson(item)) })
          }
          if (path === '/v1.0/me/messages' && request.method === 'GET') {
            return handleMessageSearch(url, response, base)
          }
          {
            const folderMatch = path.match(/^\/v1\.0\/me\/mailFolders\/([^/]+)(\/.*)?$/)
            if (folderMatch) {
              // 路径段可以是文件夹 id，也可以是 Graph 的知名名称（inbox / sentitems ...）
              const item = folder(folderMatch[1]) || state.folders.find((entry) => entry.wellKnown && entry.wellKnown === folderMatch[1])
              if (!item) return json(response, 404, { error: { code: 'ErrorItemNotFound', message: '文件夹不存在' } })
              const rest = folderMatch[2] || ''
              if (rest === '' ) {
                if (request.method === 'PATCH') {
                  // 重命名：{ displayName }
                  if (item.wellKnown && item.wellKnown !== 'archive') {
                    return json(response, 400, { error: { code: 'ErrorWellKnownFolderName', message: '不能重命名系统文件夹' } })
                  }
                  const spec = JSON.parse(body.toString() || '{}')
                  const name = String(spec.displayName || '').trim()
                  if (!name) return json(response, 400, { error: { code: 'ErrorInvalidRequest', message: 'displayName 不能为空' } })
                  if (state.folders.some((entry) => entry.id !== item.id && entry.name === name && (entry.parentId || '') === (item.parentId || ''))) {
                    return json(response, 409, { error: { code: 'ErrorDuplicateFolderName', message: '同名文件夹已存在' } })
                  }
                  item.name = name
                  return json(response, 200, folderJson(item))
                }
                if (request.method === 'DELETE') {
                  if (item.wellKnown) {
                    return json(response, 400, { error: { code: 'ErrorWellKnownFolderName', message: '不能删除系统文件夹' } })
                  }
                  // 真实 Graph 删除文件夹会连同子文件夹与其中的邮件一起删除
                  const doomed = new Set([item.id])
                  let grew = true
                  while (grew) {
                    grew = false
                    for (const entry of state.folders) {
                      if (entry.parentId && doomed.has(entry.parentId) && !doomed.has(entry.id)) {
                        doomed.add(entry.id)
                        grew = true
                      }
                    }
                  }
                  state.folders = state.folders.filter((entry) => !doomed.has(entry.id))
                  return json(response, 204, {})
                }
                return json(response, 200, folderJson(item))
              }
              if (rest === '/childFolders') {
                // 夹具为扁平结构：无子文件夹
                return json(response, 200, { value: [] })
              }
              if (rest === '/messages' && request.method === 'GET') {
                const top = Number(url.searchParams.get('$top') || 100)
                // `$filter=internetMessageId eq '<…>'`（客户端按 Message-ID 在「已发送」里找邮件）
                const wanted = (url.searchParams.get('$filter') || '').match(/^internetMessageId eq '(.*)'$/)
                const messageIdOf = (message) => (message.mime.match(/^Message-ID:\s*(.+?)\s*$/im) || [])[1] || ''
                const matching = wanted ? item.messages.filter((message) => messageIdOf(message) === wanted[1].replace(/''/g, "'")) : item.messages
                return json(response, 200, { value: matching.slice(0, top).map(messageJson) })
              }
              if (rest === '/messages/delta' && request.method === 'GET') {
                return handleDelta(item, url, base, response)
              }
            }
          }
          if (path === '/v1.0/me/sendMail' && request.method === 'POST') {
            // 一步发送：text/plain 的 base64 MIME（模拟 SaveToSentItems：副本进「已发送」）
            const raw = Buffer.from(body.toString().trim(), 'base64').toString('utf8')
            if (!raw.includes('\r\n\r\n') && !raw.includes('\n\n')) {
              return json(response, 400, { error: { code: 'ErrorMimeContentInvalid', message: 'MIME 无法解析' } })
            }
            const sentFolder = folder('f-sent')
            const message = { id: nextId(), conversation: `conv-${serial}`, received: '2024-01-01T12:00:00Z', seen: true, flagged: false, hasAttachments: false, mime: raw }
            const fileCopy = () => {
              sentFolder.messages.unshift(message)
              sentFolder.total = sentFolder.messages.length
              state.deltaQueue.push({ kind: 'upsert', folderId: 'f-sent', message })
            }
            // 默认：立刻归档副本。sentCopyDelayMs>0：Exchange 过一会儿才把副本放进「已发送」
            if (state.config.sentCopyDelayMs > 0) setTimeout(fileCopy, state.config.sentCopyDelayMs)
            else fileCopy()
            state.sentMimes.push(raw)
            // sendDropsAnswer：邮件已收下，但连接在回 202 之前断掉（客户端无从得知结果）
            if (state.config.sendDropsAnswer) return request.socket.destroy()
            return json(response, 202, {})
          }
          {
            // /v1.0/me/messages/{id}/... 或 /v1.0/me/messages（建草稿）
            const messageMatch = path.match(/^\/v1\.0\/me\/messages(?:\/([^/]+))?(\/[^?]*)?$/)
            if (messageMatch) {
              return handleMessage(messageMatch, request, body, url, response, base)
            }
          }
          return json(response, 404, { error: { code: 'NotFound', message: `未实现的端点：${path}` } })
        }
        return json(response, 404, { error: { code: 'NotFound', message: path } })
      } catch (error) {
        return json(response, 500, { error: { code: 'InternalServerError', message: String(error) } })
      }
    })
  })

  return new Promise((resolvePromise) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const base = `http://127.0.0.1:${address.port}`
      resolvePromise({
        base,
        authorizeBase: base,
        tokenBase: base,
        graphBase: base,
        close: () => server.close(),
        state,
      })
    })
  })
}

function folderJson(item) {
  return {
    id: item.id,
    displayName: item.name,
    wellKnownFolderName: item.wellKnown || null,
    parentFolderId: item.parentId || null,
    totalItemCount: item.total,
    unreadItemCount: item.unread,
    childFolderCount: state.folders.filter((entry) => entry.parentId === item.id).length,
    isHidden: false,
  }
}

/** `$search` 的服务端搜索：KQL 的 from:/to:/cc:/subject:/body:/received>=/received<=/isRead:/hasAttachments: 与自由文本；多个条件取交集 */
function handleMessageSearch(url, response, base) {
  const terms = (url.searchParams.get('$search') || '')
    .replace(/^"|"$/g, '')
    // Graph 的 KQL 在外层引号里用 \" 和 \\ 转义
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, '\\')
    .match(/(?:[^\s"]+:"[^"]*"|[^\s"]+|"[^"]*")/g) || []
  const top = Math.max(1, Number(url.searchParams.get('$top') || 25))
  const start = Math.max(0, Number(url.searchParams.get('$skiptoken') || 0))
  const header = (text, name) => (text.match(new RegExp(`^${name}:\\s*(.+?)\\s*$`, 'im')) || [])[1] || ''
  const hits = []
  for (const item of state.folders) {
    for (const message of item.messages) {
      const text = message.mime
      const subject = decodeEncodedWord(header(text, 'Subject'))
      const from = header(text, 'From')
      const to = header(text, 'To')
      const cc = header(text, 'Cc')
      const matches = terms.every((term) => {
        const property = term.match(/^([A-Za-z]+)(>=|<=)?:(.*)$/)
        if (!property) {
          const needle = term.replace(/^"|"$/g, '').toLowerCase()
          return [subject, from, to, cc, text].some((field) => field.toLowerCase().includes(needle))
        }
        const [, name, comparing, raw] = property
        const value = raw.replace(/^"|"$/g, '')
        switch (`${name.toLowerCase()}${comparing || ''}`) {
          case 'from': return from.toLowerCase().includes(value.toLowerCase())
          case 'to': return to.toLowerCase().includes(value.toLowerCase())
          case 'cc': return cc.toLowerCase().includes(value.toLowerCase())
          case 'subject': return subject.toLowerCase().includes(value.toLowerCase())
          case 'body': return text.toLowerCase().includes(value.toLowerCase())
          case 'received>=': return message.received >= value
          case 'received<=': return message.received <= value
          case 'isread': return message.seen === (value.toLowerCase() === 'true')
          case 'hasattachments': return Boolean(message.hasAttachments) === (value.toLowerCase() === 'true')
          default: return true
        }
      })
      if (matches) hits.push({ item, message })
    }
  }
  // 只被 $search 看到的历史邮件（不在 delta 里，模拟本机窗口之外的邮件）
  for (const message of state.searchOnly) {
    const text = message.mime
    const subject = decodeEncodedWord(header(text, 'Subject'))
    const from = header(text, 'From')
    const to = header(text, 'To')
    const cc = header(text, 'Cc')
    const matches = terms.every((term) => {
      const property = term.match(/^([A-Za-z]+)(>=|<=)?:(.*)$/)
      if (!property) {
        const needle = term.replace(/^"|"$/g, '').toLowerCase()
        return [subject, from, to, cc, text].some((field) => field.toLowerCase().includes(needle))
      }
      const [, name, comparing, raw] = property
      const value = raw.replace(/^"|"$/g, '')
      switch (`${name.toLowerCase()}${comparing || ''}`) {
        case 'from': return from.toLowerCase().includes(value.toLowerCase())
        case 'to': return to.toLowerCase().includes(value.toLowerCase())
        case 'cc': return cc.toLowerCase().includes(value.toLowerCase())
        case 'subject': return subject.toLowerCase().includes(value.toLowerCase())
        case 'body': return text.toLowerCase().includes(value.toLowerCase())
        case 'received>=': return message.received >= value
        case 'received<=': return message.received <= value
        case 'isread': return message.seen === (value.toLowerCase() === 'true')
        case 'hasattachments': return Boolean(message.hasAttachments) === (value.toLowerCase() === 'true')
        default: return true
      }
    })
    if (matches) hits.push({ item: folder('f-inbox'), message })
  }
  hits.sort((a, b) => (a.message.received < b.message.received ? 1 : a.message.received > b.message.received ? -1 : 0))
  const page = hits.slice(start, start + top)
  const body = {
    value: page.map(({ item, message }) => ({ ...messageJson(message), parentFolderId: item.id })),
  }
  if (start + page.length < hits.length) {
    const query = new URLSearchParams(url.searchParams)
    query.set('$skiptoken', String(start + page.length))
    query.set('$top', String(top))
    body['@odata.nextLink'] = `${base}${userPrefix}/messages?${query.toString()}`
  }
  return json(response, 200, body)
}

function handleDelta(item, url, base, response) {
  const deltaToken = url.searchParams.get('$deltatoken')
  state.deltaRequests.push({ folderId: item.id, token: Boolean(deltaToken), filter: url.searchParams.get('$filter') || '' })
  // emptyFresh：该文件夹的全量读取（无 delta 令牌）回空页——「读漏了」的可疑响应
  if (!deltaToken && !url.searchParams.get('$skiptoken') && state.config.emptyFresh && state.config.emptyFresh === item.id) {
    return json(response, 200, { value: [], '@odata.deltaLink': `${base}${userPrefix}/mailFolders/${item.id}/messages/delta?$deltatoken=dl-1` })
  }
  const gone = state.config.deltaGone
  if (deltaToken && gone && gone.times !== 0 && (!gone.folderId || gone.folderId === item.id)) {
    if (gone.times > 0) gone.times -= 1
    return json(response, 410, { error: { code: 'syncStateNotFound', message: 'The sync state generation is not found.' } })
  }
  const skipToken = url.searchParams.get('$skiptoken')
  if (!deltaToken && !skipToken) {
    // 基线第一页：全部消息 + nextLink 指向第二页（验证翻页）
    return json(response, 200, {
      value: item.messages.map(messageJson),
      '@odata.nextLink': `${base}${userPrefix}/mailFolders/${item.id}/messages/delta?$skiptoken=page2`,
    })
  }
  if (skipToken === 'page2') {
    // 基线第二页：空 + deltaLink
    return json(response, 200, { value: [], '@odata.deltaLink': `${base}${userPrefix}/mailFolders/${item.id}/messages/delta?$deltatoken=dl-1` })
  }
  // 增量页：消费该文件夹的变更（按 folderId 过滤）
  const changes = state.deltaQueue
    .map((change, index) => ({ change, index }))
    .filter(({ change }) => change.folderId === item.id)
    .map(({ change, index }) => ({ change, index }))
  state.deltaQueue = state.deltaQueue.filter((_, index) => !changes.some(({ index: used }) => used === index))
  const mapped = changes.map(({ change }) => {
    if (change.kind === 'upsert') {
      return { ...messageJson(change.message), parentFolderId: change.folderId }
    }
    if (change.kind === 'remove') {
      return { id: change.id, '@removed': { reason: 'deleted' } }
    }
    return {
      id: change.id,
      subject: '',
      receivedDateTime: now(),
      isRead: false,
      flag: { flagStatus: change.flagged ? 'flagged' : 'notFlagged' },
      hasAttachments: false,
    }
  })
  state.deltaConsumed += mapped.length
  return json(response, 200, {
    value: mapped,
    '@odata.deltaLink': `${base}${userPrefix}/mailFolders/${item.id}/messages/delta?$deltatoken=dl-2`,
  })
}

function handleMessage(messageMatch, request, body, url, response, base) {
  const id = messageMatch[1]
  const action = messageMatch[2] || ''
  if (id && state.config.writeFaultStatus && (request.method === 'PATCH' || request.method === 'DELETE' || action === '/move' || action === '/permanentDelete')) {
    return json(response, state.config.writeFaultStatus, { error: { code: 'MockFault', message: 'mock fault on a write' } })
  }

  if (!id) {
    // POST /v1.0/me/messages：JSON 建草稿 或 MIME 建草稿（text/plain body）
    const contentType = request.headers['content-type'] || ''
    const target = folder('f-drafts')
    if (contentType.startsWith('text/plain')) {
      // Graph 的 MIME 建草稿（和 sendMail 一样）收 base64 编码的 RFC 5322 原文
      const encoded = body.toString('utf8').trim()
      let text = encoded
      try {
        const decoded = Buffer.from(encoded, 'base64').toString('utf8')
        if (decoded.includes('\r\n\r\n') || /^Message-ID:/im.test(decoded)) text = decoded
      } catch {
        /* 不是 base64 就按原文存 */
      }
      const message = { id: nextId(), received: now(), seen: true, flagged: false, hasAttachments: false, draft: true, mime: text }
      target.messages.push(message)
      target.total = target.messages.length
      return json(response, 201, { id: message.id })
    }
    const spec = JSON.parse(body.toString() || '{}')
    const message = { id: nextId(), received: now(), seen: true, flagged: false, hasAttachments: false, draft: true, mime: mime({ subject: spec.subject || '(mock 草稿)', from: '我 <user@example.com>', to: (spec.toRecipients || []).map((entry) => entry.emailAddress?.address).join(', '), messageId: `<draft-${nextId()}@example.com>` }) }
    target.messages.push(message)
    target.total = target.messages.length
    return json(response, 201, { id: message.id })
  }

  if (action === '/$value' && request.method === 'PUT') {
    // PUT MIME 到草稿
    for (const item of state.folders) {
      const message = item.messages.find((entry) => entry.id === id)
      if (message) {
        message.mime = body.toString('utf8')
        return json(response, 200, {})
      }
    }
    return json(response, 404, { error: { code: 'ErrorItemNotFound', message: '草稿不存在' } })
  }
  if (action === '/$value' && request.method === 'GET') {
    const fault = state.config.valueFaults?.[id]
    if (fault && fault.times !== 0) {
      if (fault.times > 0) fault.times -= 1
      return json(response, fault.status, { error: { code: fault.code || 'MockFault', message: 'mock fault on $value' } })
    }
    for (const item of state.folders) {
      const message = item.messages.find((entry) => entry.id === id)
      if (message) {
        response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
        return response.end(message.mime)
      }
    }
    const historical = state.searchOnly.find((entry) => entry.id === id)
    if (historical) {
      response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
      return response.end(historical.mime)
    }
    return json(response, 404, { error: { code: 'ErrorItemNotFound', message: '邮件不存在' } })
  }
  if (action === '/send') {
    // send：草稿转入「已发送」（模拟 Graph 的 SaveToSentItems 行为）
    for (const item of state.folders) {
      const index = item.messages.findIndex((entry) => entry.id === id)
      if (index >= 0) {
        const [message] = item.messages.splice(index, 1)
        item.total = item.messages.length
        const sent = folder('f-sent')
        sent.messages.unshift(message)
        sent.total = sent.messages.length
        state.deltaQueue.push({ kind: 'upsert', folderId: 'f-sent', message })
        if (message.mime.includes('@dbx-mail')) {
          state.sentMimes.push(message.mime)
        }
        return json(response, 202, {})
      }
    }
    return json(response, 404, { error: { code: 'ErrorItemNotFound', message: '草稿不存在' } })
  }
  if (action === '/move') {
    const spec = JSON.parse(body.toString() || '{}')
    for (const item of state.folders) {
      const index = item.messages.findIndex((entry) => entry.id === id)
      if (index >= 0) {
        const [message] = item.messages.splice(index, 1)
        item.total = item.messages.length
        const target = folder(spec.destinationId)
        // 目标文件夹不存在（被另一个客户端删了）：真实 Graph 回 404，而不是让邮件消失
        if (!target) {
          item.messages.splice(index, 0, message)
          item.total = item.messages.length
          return json(response, 404, { error: { code: 'ErrorItemNotFound', message: '目标文件夹不存在' } })
        }
        // moveGivesNewId：真实 Graph 的移动会让邮件换新 id（默认保持旧 id）
        if (state.config.moveGivesNewId) message.id = nextId()
        target.messages.unshift(message)
        target.total = target.messages.length
        state.deltaQueue.push({ kind: 'remove', id, folderId: item.id })
        state.deltaQueue.push({ kind: 'upsert', folderId: target.id, message })
        return json(response, 201, { id: message.id })
      }
    }
    return json(response, 404, { error: { code: 'ErrorItemNotFound', message: '邮件不存在' } })
  }
  if (action === '' && request.method === 'PATCH') {
    const spec = JSON.parse(body.toString() || '{}')
    for (const item of state.folders) {
      const message = item.messages.find((entry) => entry.id === id)
      if (message) {
        if (typeof spec.isRead === 'boolean') message.seen = spec.isRead
        if (spec.flag) message.flagged = spec.flag.flagStatus === 'flagged'
        return json(response, 200, messageJson(message))
      }
    }
    return json(response, 404, { error: { code: 'ErrorItemNotFound', message: '邮件不存在' } })
  }
  if (action === '/permanentDelete' && request.method === 'POST') {
    // 彻底删除：从所在文件夹移除，并让下一轮 delta 带出 removed
    for (const item of state.folders) {
      const index = item.messages.findIndex((entry) => entry.id === id)
      if (index >= 0) {
        item.messages.splice(index, 1)
        item.total = item.messages.length
        state.deltaQueue.push({ kind: 'remove', id, folderId: item.id })
        return json(response, 204, {})
      }
    }
    return json(response, 404, { error: { code: 'ErrorItemNotFound', message: '邮件不存在' } })
  }
  if (action === '' && request.method === 'DELETE') {
    for (const item of state.folders) {
      const index = item.messages.findIndex((entry) => entry.id === id)
      if (index >= 0) {
        item.messages.splice(index, 1)
        item.total = item.messages.length
        return json(response, 204, {})
      }
    }
    return json(response, 404, { error: { code: 'ErrorItemNotFound', message: '邮件不存在' } })
  }
  return json(response, 404, { error: { code: 'NotFound', message: `未实现的消息操作：${action}` } })
}

// 独立运行时保持进程存活便于人工观察
if (process.argv[1] && process.argv[1].endsWith('mock-graph.mjs') && process.argv.length === 2) {
  const mock = await startMockGraph()
  console.log(`mock graph listening at ${mock.base}`)
}

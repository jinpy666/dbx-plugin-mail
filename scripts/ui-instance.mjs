#!/usr/bin/env node
/**
 * 真机实例 harness：隔离数据目录里拉起真实 sidecar，浏览器页面经
 * window.dbxPlugin shim（invoke → HTTP → sidecar stdio JSON-RPC；
 * onEvent → SSE 事件流）驱动真实插件 UI——实例级 UI 测试入口。
 *
 * 用法：
 *   node scripts/ui-instance.mjs                     # 默认 debug/release 里新者，端口 4175
 *   node scripts/ui-instance.mjs --bin <path> --port 4175
 * 数据目录：$TMPDIR/dbx-mail-instance-<port>，每次启动清空重建。
 */

import { spawn } from 'node:child_process'
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback
}
const port = Number(arg('port', '4175'))

const binCandidates = [
  join(root, 'backend/target/debug/backend'),
  join(root, 'backend/target/release/backend'),
].filter(existsSync)
const bin = arg('bin') || binCandidates.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0]
if (!bin) {
  console.error('找不到 sidecar 二进制，请先 cargo build 或 --bin 指定路径')
  process.exit(1)
}

const dataDir = join(tmpdir(), `dbx-mail-instance-${port}`)
rmSync(dataDir, { recursive: true, force: true })

const child = spawn(bin, [], {
  env: {
    ...process.env,
    DBX_PLUGIN_DATA_DIR: dataDir,
    DBX_MAIL_SECRET_FILE: '1',
    RUST_BACKTRACE: '0',
  },
  stdio: ['pipe', 'pipe', 'pipe'],
})
child.on('exit', (code) => console.error(`[sidecar] exited code=${code}`))
child.stderr.on('data', (d) => process.stderr.write(`[sidecar] ${d}`))

let nextId = 1
const pending = new Map()
const eventClients = new Set()
let buffer = ''
child.stdout.on('data', (chunk) => {
  buffer += chunk.toString()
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
    if (message.id != null && pending.has(message.id)) {
      const { resolve, timer } = pending.get(message.id)
      clearTimeout(timer)
      pending.delete(message.id)
      resolve(message)
    } else if (message.method === 'event' && !message.id) {
      for (const res of eventClients) res.write(`data: ${JSON.stringify(message.params ?? null)}\n\n`)
    }
  }
})

function rpc(method, params = {}, timeoutMs = 60_000) {
  const id = nextId++
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error(`sidecar 调用超时：${method}`))
    }, timeoutMs)
    pending.set(id, { resolve, timer })
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
  })
}

const UI_DIR = join(root, 'ui')
const SHIM = `<script>
(() => {
  const store = new Map()
  const listeners = new Set()
  window.__instanceCopied = null
  window.dbxPlugin = {
    ready: Promise.resolve({}),
    locale: 'zh-CN',
    theme: { appearance: 'light' },
    request: async (method, params) => {
      if (method === 'host.setTitle') { window.__instanceTitle = params && params.title; return {} }
      if (method === 'host.openUrl') { window.__instanceOpened = params && params.url; return { opened: false } }
      return {}
    },
    invoke: async (method, params, options) => {
      const res = await fetch('/rpc', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ method, params }),
        signal: AbortSignal.timeout((options && options.timeoutMs) || 60000),
      })
      const out = await res.json()
      if (out.error) {
        const message = typeof out.error === 'string' ? out.error : (out.error && out.error.message) || JSON.stringify(out.error)
        throw new Error(message)
      }
      return out.result
    },
    onEvent: (handler) => {
      listeners.add(handler)
      const es = new EventSource('/events')
      es.onmessage = (e) => { try { handler(JSON.parse(e.data)) } catch {} }
      es.onerror = () => {}
      return () => { es.close(); listeners.delete(handler) }
    },
    copy: async (text) => { window.__instanceCopied = text; return {} },
  }
})()
</script>`

createServer((req, res) => {
  const url = (req.url || '/').split('?')[0]
  if (url === '/rpc' && req.method === 'POST') {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', async () => {
      try {
        const { method, params } = JSON.parse(body || '{}')
        const message = await rpc(method, params)
        res.setHeader('content-type', 'application/json')
        if (message.error) res.end(JSON.stringify({ error: message.error }))
        else res.end(JSON.stringify({ result: message.result ?? null }))
      } catch (error) {
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ error: { code: -32000, message: String(error.message || error) } }))
      }
    })
    return
  }
  if (url === '/events') {
    res.setHeader('content-type', 'text/event-stream')
    res.setHeader('cache-control', 'no-cache')
    res.flushHeaders()
    res.write(':ok\n\n')
    eventClients.add(res)
    req.on('close', () => eventClients.delete(res))
    return
  }
  if (url === '/' || url === '/index.html') {
    const html = readFileSync(join(UI_DIR, 'index.html'), 'utf8')
    res.setHeader('content-type', 'text/html; charset=utf-8')
    res.end(html.replace('<script type="module"', `${SHIM}<script type="module"`))
    return
  }
  const asset = join(UI_DIR, decodeURIComponent(url.slice(1)))
  if (asset.startsWith(UI_DIR) && existsSync(asset) && statSync(asset).isFile()) {
    const types = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.svg': 'image/svg+xml', '.png': 'image/png' }
    res.setHeader('content-type', types[asset.slice(asset.lastIndexOf('.'))] || 'application/octet-stream')
    res.end(readFileSync(asset))
    return
  }
  res.statusCode = 404
  res.end('not found')
}).listen(port, '127.0.0.1', () => {
  console.log(`ui-instance: http://127.0.0.1:${port}/  sidecar=${bin}`)
  console.log(`ui-instance: dataDir=${dataDir}`)
})

process.on('SIGINT', () => {
  child.kill('SIGTERM')
  process.exit(0)
})

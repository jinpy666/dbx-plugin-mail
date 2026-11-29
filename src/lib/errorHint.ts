/**
 * 错误文案人话映射（UX-3，前端侧展示层，不改 RPC）。
 *
 * 自动发现 / TLS 类后端错误原文是英文且常把 URL 重复两遍，直接透出既读不懂
 * 又不可行动。这里对常见模式做一次纯函数映射：
 * - 命中已知模式 → 可行动的人话（i18n key 由调用方翻译）；
 * - 原始细节（含 URL）降级进可展开的「详情」折叠，不再混进主文案。
 *
 * 纯函数、无依赖：message 为 null 表示「主文案维持原文」（未命中的错误），
 * detail 为 null 表示「无附加细节」。
 */

export interface ErrorHint {
  /** 主文案的 i18n key；null = 未命中已知模式，沿用原文 */
  key: 'settings.connHint.network' | 'settings.connHint.tls' | null
  /** 可折叠展示的原始细节；null = 无（主文案已是原文） */
  detail: string | null
}

/** URL 出现两遍的典型形状：`error sending request for url (imap://…): …`（含 imap/pop3/jmap/https） */
const URL_RE = /[a-z][a-z0-9+.-]*:\/\/[^\s)"']+/gi

function compactUrlDuplicates(raw: string): string {
  const urls = raw.match(URL_RE) ?? []
  const unique = Array.from(new Set(urls.map((url) => url.replace(/[),.]$/, ''))))
  let text = raw
  for (const url of unique) {
    const first = text.indexOf(url)
    if (first < 0) continue
    const second = text.indexOf(url, first + url.length)
    if (second >= 0) text = text.slice(0, second) + text.slice(second + url.length)
  }
  return text
    .replace(/\(\)/g, '') // 去重后残留的空括号
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([):])/, '$1')
    .replace(/[:;,]+$/, '')
    .trim()
}

export function errorHint(raw: string): ErrorHint {
  const text = raw.trim()
  if (!text) return { key: null, detail: null }
  const lower = text.toLowerCase()

  // TLS / 证书握手失败：加密方式或端口对不上、自签证书未信任
  if (
    /tls handshake|handshake (eof|failure|timeout)|certificate (verify|unknown)|self.signed|bad certificate|wrong version number|Check SSL\/TLS versus STARTTLS/i.test(
      text,
    ) ||
    (lower.includes('ssl') && (lower.includes('handshake') || lower.includes('eof')))
  ) {
    return { key: 'settings.connHint.tls', detail: compactUrlDuplicates(text) }
  }

  // 连不上（网络层）：地址/端口/防火墙类问题
  if (
    /error sending request for url|connection (refused|reset|closed|timed? ?out|attempt)|connect (error|timeout|failed)|name or service not known|dns error|no address|unreachable|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EHOSTUNREACH/i.test(
      text,
    )
  ) {
    return { key: 'settings.connHint.network', detail: compactUrlDuplicates(text) }
  }

  return { key: null, detail: null }
}

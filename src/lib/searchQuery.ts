/**
 * 搜索语法：flectar/Gmail 全集的结构化解析（B3 搜索完整化）。
 *
 * 把搜索框输入解析成结构化 [`SearchQuery`]（不再只是字符串），交给
 * `mail/search`（结构化条件）与 `mail/searchServer`（服务器续搜）。
 * 语法以 vendored core `search::parse` 的支持面为准：
 *
 *   - 自由词之间是 AND，全部词都须命中；查不到时 core 回退「任一词」；
 *     FTS 前缀匹配（`vol` 命中 `voltage`）。
 *   - `"引号短语"` 按词序匹配；`subject:` / `body:` 可给词或短语限定列，
 *     例如 `subject:"季度 报告"`。
 *   - `from:` `to:`（子串）、`filename:`（附件名子串）。
 *   - `is:unread` `is:starred`；`has:attachment`。
 *   - `in:inbox|sent|drafts|archive|spam|trash|anywhere`
 *     （不写 `in:` 时默认排除 trash/spam）。
 *   - `after:2026/01/31` `before:`（也接受 - 与 . 分隔、纯数字 epoch）；
 *     `newer_than:7d|1m|1y` `older_than:`（本地时区）。
 *   - `larger:5M` `smaller:100K`（K/M/G，可带 B，Gmail 千分位逗号）。
 *   - 大写 `OR`（比空格绑得紧：`a OR b c` = `(a OR b) c`）；裸 `AND` 容忍跳过。
 *   - `(` `)` 分组；`-` 对紧随其后的词/操作符/分组取反（词内 `-` 保留）。
 *
 * 非法写法不中断解析：与 core 一致地丢弃该条件，同时把错误记进
 * [`ParseResult.errors`]，由界面做行内提示。
 *
 * 兼容面：`parseSearch` / `formatSearch` / `withoutOperator` / `SearchTokens`
 * 保留（现调用方在 ThreadList）；新增 `parseSearchQuery` 与黄金用例表。
 */

/* ---------------- 结构化模型（与后端 engine/search.rs 的 Rust 镜像一一对应） ---------------- */

export type SearchColumn = 'subject' | 'body'
export type SearchMailbox =
  | 'inbox'
  | 'sent'
  | 'drafts'
  | 'archive'
  | 'spam'
  | 'trash'
  | 'anywhere'
export type SearchFlag = 'unread' | 'starred'

/** 一个搜索条件；kind 与后端 Rust 枚举的 serde tag 对齐 */
export type SearchPart =
  | { kind: 'text'; text: string; column?: SearchColumn; phrase?: boolean }
  | { kind: 'from'; value: string }
  | { kind: 'to'; value: string }
  | { kind: 'in'; mailbox: SearchMailbox }
  | { kind: 'is'; value: SearchFlag }
  | { kind: 'has'; value: 'attachment' }
  | { kind: 'filename'; value: string }
  | { kind: 'date'; op: 'after' | 'before'; value: string }
  | { kind: 'age'; op: 'newer_than' | 'older_than'; value: string }
  | { kind: 'size'; op: 'larger' | 'smaller'; value: string }
  | { kind: 'not'; part: SearchPart }
  | { kind: 'or'; parts: SearchPart[] }
  | { kind: 'group'; parts: SearchPart[] }

export interface SearchQuery {
  /** 顶层条件列表，隐式 AND */
  parts: SearchPart[]
}

export type SearchErrorCode =
  | 'unterminatedQuote'
  | 'emptyGroup'
  | 'badOperatorValue'
  | 'badDate'
  | 'badAge'
  | 'badSize'
  | 'strayOr'

export interface SearchSyntaxError {
  code: SearchErrorCode
  /** 出错原文（提示里引用） */
  token: string
}

export interface ParseResult {
  query: SearchQuery
  errors: SearchSyntaxError[]
}

export const EMPTY_QUERY: SearchQuery = { parts: [] }

/* ---------------- 旧接口兼容（SearchTokens / parseSearch / formatSearch / withoutOperator） ---------------- */

export interface SearchTokens {
  text: string
  from: string
  to: string
  subject: string
  hasAttachment: boolean
  unread: boolean
  mailbox: string
}

export const EMPTY_SEARCH: SearchTokens = {
  text: '',
  from: '',
  to: '',
  subject: '',
  hasAttachment: false,
  unread: false,
  mailbox: '',
}

/* ---------------- 词法 ---------------- */

type Token =
  | { type: 'word'; raw: string }
  | { type: 'phrase'; column: SearchColumn | null; text: string }
  | { type: 'open' }
  | { type: 'close' }
  | { type: 'or' }
  | { type: 'and' }
  | { type: 'not' }

/** `subject:` / `body:` 直接贴着引号时给短语限定列 */
function scopedColumn(word: string): SearchColumn | null {
  if (/^subject:(!|!!)?$/.test(word)) return 'subject'
  if (/^body:(!|!!)?$/.test(word)) return 'body'
  return null
}

/**
 * 与 core tokenize 一致：引号内空白保留；未闭合引号产出剩余短语并报错；
 * `(` `)` 独立成词；紧邻非空格的前导 `-`（多个连写算一个）是取反，单独的
 * `-` 或 `-` 后跟空白直接丢弃；词内 `-` 保留。
 */
function tokenize(input: string, errors: SearchSyntaxError[]): Token[] {
  const out: Token[] = []
  let cur = ''
  let inQuote = false
  let pendingColumn: SearchColumn | null = null
  const chars = Array.from(input)
  let index = 0

  const endWord = () => {
    if (!cur) return
    if (cur === 'OR') {
      out.push({ type: 'or' })
    } else if (cur === 'AND') {
      out.push({ type: 'and' })
    } else {
      out.push({ type: 'word', raw: cur })
    }
    cur = ''
  }

  while (index < chars.length) {
    const char = chars[index]
    index += 1
    if (inQuote) {
      if (char === '"') {
        if (cur.length > 0) {
          out.push({ type: 'phrase', column: pendingColumn, text: cur })
          pendingColumn = null
        } else {
          pendingColumn = null
        }
        cur = ''
        inQuote = false
      } else {
        cur += char
      }
      continue
    }
    if (char === '"') {
      // `subject:"..."`：前缀词刚好吃掉，列作用域带进短语
      const column = scopedColumn(cur)
      if (column) {
        pendingColumn = column
        cur = ''
      } else {
        endWord()
      }
      inQuote = true
      continue
    }
    if (char === '(') {
      endWord()
      out.push({ type: 'open' })
      continue
    }
    if (char === ')') {
      endWord()
      out.push({ type: 'close' })
      continue
    }
    if (char === '-' && cur.length === 0) {
      // 词首连字符：连写折叠成一个取反；后面非空白才生效，否则整个丢弃
      while (chars[index] === '-') {
        index += 1
      }
      const next = chars[index]
      if (next !== undefined && !/\s/.test(next)) {
        out.push({ type: 'not' })
      }
      continue
    }
    if (/\s/.test(char)) {
      endWord()
      continue
    }
    cur += char
  }
  if (inQuote) {
    errors.push({ code: 'unterminatedQuote', token: input })
    if (cur.length > 0) {
      out.push({ type: 'phrase', column: pendingColumn, text: cur })
    }
  } else {
    endWord()
  }
  return out
}

/* ---------------- 值校验（与 core 语法一致） ---------------- */

const MAILBOX_VALUES: Record<string, SearchMailbox> = {
  inbox: 'inbox',
  sent: 'sent',
  drafts: 'drafts',
  spam: 'spam',
  trash: 'trash',
  archive: 'archive',
  done: 'archive',
  anywhere: 'anywhere',
}

const FLAG_VALUES: Record<string, SearchFlag> = {
  unread: 'unread',
  starred: 'starred',
}

const ATTACHMENT_VALUES = /^(attachment|attachments|file|files)$/

/**
 * `2026/01/31`、`2026-01-31`、`2026.01.31`（真实日历日期，年 1000-9999）；
 * 或至少 9 位纯数字 epoch 秒（与 core `day_start` 一致，短数字不是 epoch）。
 */
function isValidDateValue(value: string): boolean {
  const match = /^(\d{4})[/.-](\d{1,2})[/.-](\d{1,2})$/.exec(value)
  if (match) {
    const year = Number(match[1])
    const month = Number(match[2])
    const day = Number(match[3])
    if (year < 1000 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31) {
      return false
    }
    const probe = new Date(year, month - 1, day)
    return probe.getFullYear() === year && probe.getMonth() === month - 1 && probe.getDate() === day
  }
  return /^\d{9,}$/.test(value)
}

/** `7d` / `1m` / `1y`（core 只接受天/月/年，本地时区换算） */
function isValidAgeValue(value: string): boolean {
  return /^\d+[dmy]$/.test(value)
}

/** `5`、`5M`、`100K`、`1G`，可带 B；千分位逗号 core 同样拒绝（badSize） */
function isValidSizeValue(value: string): boolean {
  return /^\d+[KkMmGg]?B?$/i.test(value)
}

/** 词里的 `from:`/`to:`/`newer_than:` 等操作符前缀（键可含下划线） */
const OPERATOR_PREFIX = /^([a-zA-Z_]+):(.*)$/s

/* ---------------- 递归下降解析（与 core 的 sequence/alternatives/unary 同构） ---------------- */

class QueryParser {
  private at = 0
  private readonly tokens: Token[]
  private readonly errors: SearchSyntaxError[]

  constructor(tokens: Token[], errors: SearchSyntaxError[]) {
    this.tokens = tokens
    this.errors = errors
  }

  private peek(): Token | undefined {
    return this.tokens[this.at]
  }

  /** 顶层入口：条件序列（隐式 AND） */
  run(): SearchPart[] {
    return this.sequence(false)
  }

  /** 条件序列：隐式 AND；多余 OR/AND/右括号跳过（与 core 一致） */
  private sequence(nested: boolean): SearchPart[] {
    const items: SearchPart[] = []
    while (this.at < this.tokens.length) {
      const token = this.peek()
      if (!token) break
      if (token.type === 'close') {
        if (nested) break
        this.at += 1
        continue
      }
      if (token.type === 'or' || token.type === 'and') {
        if (token.type === 'or') {
          this.errors.push({ code: 'strayOr', token: 'OR' })
        }
        this.at += 1
        continue
      }
      const part = this.alternatives()
      if (part) {
        if (part.kind === 'group' && part.parts.length === 1) {
          items.push(part.parts[0])
        } else {
          items.push(part)
        }
      }
    }
    return items
  }

  /** `a OR b`（OR 比空格绑得紧）；没有 OR 时回落单一条件 */
  private alternatives(): SearchPart | null {
    const options: SearchPart[] = []
    const first = this.unary()
    if (first) options.push(first)
    while (this.peek()?.type === 'or') {
      this.at += 1
      // 悬空 OR（后面是结尾/右括号/又一个 OR/AND）留给 sequence 跳过并报提示
      const next = this.peek()
      if (!next || next.type === 'close' || next.type === 'or' || next.type === 'and') {
        break
      }
      const part = this.unary()
      if (part) options.push(part)
    }
    if (options.length === 0) return null
    if (options.length === 1) return options[0]
    return { kind: 'or', parts: options }
  }

  /** `-` 取反，再取原子 */
  private unary(): SearchPart | null {
    const token = this.peek()
    if (!token) return null
    if (token.type === 'not') {
      this.at += 1
      const inner = this.unary()
      if (!inner) return null
      // `-in:anywhere` 没有意义（anywhere 保留一切），照 core 原样保留取反
      return { kind: 'not', part: inner }
    }
    return this.atom()
  }

  /** 原子：括号组、短语、词（可能带操作符） */
  private atom(): SearchPart | null {
    const token = this.peek()
    if (!token) return null
    this.at += 1

    if (token.type === 'open') {
      const parts = this.sequence(true)
      if (this.peek()?.type === 'close') {
        this.at += 1
      } else {
        this.errors.push({ code: 'emptyGroup', token: '(' })
      }
      if (parts.length === 0) {
        this.errors.push({ code: 'emptyGroup', token: '()' })
        return null
      }
      return { kind: 'group', parts }
    }
    if (token.type === 'close') {
      return null
    }
    if (token.type === 'phrase') {
      return {
        kind: 'text',
        text: token.text,
        ...(token.column ? { column: token.column } : {}),
        phrase: true,
      }
    }
    if (token.type !== 'word') {
      // not/or/and 在 unary/sequence 层已消化；防御性兜底
      return null
    }
    return this.operatorPart(token.raw)
  }

  /** 词 → 操作符条件；非法值丢弃并记错（与 core 的静默丢弃对齐，外加提示） */
  private operatorPart(raw: string): SearchPart | null {
    const free = (): SearchPart => ({ kind: 'text', text: raw })
    const match = OPERATOR_PREFIX.exec(raw)
    if (!match) return free()
    const key = match[1].toLowerCase()
    const value = match[2]
    const bad = (code: SearchErrorCode = 'badOperatorValue'): null => {
      this.errors.push({ code, token: raw })
      return null
    }

    switch (key) {
      case 'from':
        return value ? { kind: 'from', value } : bad()
      case 'to':
        return value ? { kind: 'to', value } : bad()
      case 'subject':
        if (!value) return bad()
        return { kind: 'text', text: value, column: 'subject' }
      case 'body':
        if (!value) return bad()
        return { kind: 'text', text: value, column: 'body' }
      case 'filename':
        return value ? { kind: 'filename', value } : bad()
      case 'in':
      case 'mailbox':
      case 'folder': {
        const mailbox = MAILBOX_VALUES[value.toLowerCase()]
        if (!mailbox) return bad()
        return { kind: 'in', mailbox }
      }
      case 'is': {
        const flag = FLAG_VALUES[value.toLowerCase()]
        if (!flag) return bad()
        return { kind: 'is', value: flag }
      }
      case 'has':
        if (!ATTACHMENT_VALUES.test(value)) return bad()
        return { kind: 'has', value: 'attachment' }
      case 'after':
      case 'before':
        if (!isValidDateValue(value)) return bad('badDate')
        return { kind: 'date', op: key, value }
      case 'newer_than':
      case 'older_than':
        if (!isValidAgeValue(value)) return bad('badAge')
        return { kind: 'age', op: key, value }
      case 'larger':
      case 'smaller':
      case 'size': {
        const op = key === 'size' ? 'larger' : key
        if (!isValidSizeValue(value)) return bad('badSize')
        return { kind: 'size', op, value }
      }
      case 'exclude': {
        // `-词` 的等价写法
        if (!value) return bad()
        return { kind: 'not', part: { kind: 'text', text: value } }
      }
      default:
        // 未知操作符按自由词搜索（含冒号原样），与 core 一致
        return free()
    }
  }
}

/** 解析完整语法；非法部分丢弃并进 errors（结构化 SearchQuery 输出） */
export function parseSearchQuery(input: string): ParseResult {
  const errors: SearchSyntaxError[] = []
  const tokens = tokenize(input, errors)
  const parser = new QueryParser(tokens, errors)
  const parts = parser.run()
  return { query: { parts }, errors }
}

/** 查询是否解析干净（无任何语法提示） */
export function isCleanQuery(result: ParseResult): boolean {
  return result.errors.length === 0
}

/* ---------------- 序列化回 core 语法串（mail/list 的 search 字段、演示模式共用） ---------------- */

function quoteIfNeeded(value: string): string {
  const clean = value.trim()
  return /\s/.test(clean) ? `"${clean.replace(/"/g, '')}"` : clean
}

/** 单个条件 → core 语法串 */
export function formatPart(part: SearchPart): string {
  switch (part.kind) {
    case 'text': {
      const body = part.phrase && /\s/.test(part.text) ? `"${part.text.replace(/"/g, '')}"` : part.text
      return part.column ? `${part.column}:${body}` : body
    }
    case 'from':
      return `from:${quoteIfNeeded(part.value)}`
    case 'to':
      return `to:${quoteIfNeeded(part.value)}`
    case 'in':
      return part.mailbox === 'anywhere' ? 'in:anywhere' : `in:${part.mailbox}`
    case 'is':
      return `is:${part.value}`
    case 'has':
      return 'has:attachment'
    case 'filename':
      return `filename:${quoteIfNeeded(part.value)}`
    case 'date':
      return `${part.op}:${part.value}`
    case 'age':
      return `${part.op}:${part.value}`
    case 'size':
      return `${part.op}:${part.value}`
    case 'not': {
      const inner = formatPart(part.part)
      // 词/操作符/带引号短语直接前缀 `-`；OR 组必须加括号保住绑定
      return needsGroup(part.part) ? `-(${inner})` : `-${inner}`
    }
    case 'or':
      return part.parts.map(formatPart).join(' OR ')
    case 'group':
      return `(${part.parts.map(formatPart).join(' ')})`
  }
}

/** 取反需要括号包住的只有 OR 组本身；词/短语/单操作符 `-` 前缀即可 */
function needsGroup(part: SearchPart): boolean {
  return part.kind === 'or'
}

/** 结构化查询 → core 语法串（顶层隐式 AND） */
export function formatSearchQuery(query: SearchQuery): string {
  return query.parts.map(formatPart).join(' ')
}

/* ---------------- 黄金用例（≥40 条；纯数据导出，Rust 侧映射单测镜像同一组） ---------------- */

export interface SearchGoldenCase {
  /** 输入串 */
  input: string
  /** 期望结构化条件（可省略部分比较字段时用 formatPart 串） */
  formatted?: string
  /** 期望的错误码集合（顺序无关） */
  errors?: SearchErrorCode[]
  /** 旧 SearchTokens 视角的断言（可选） */
  tokens?: Partial<SearchTokens>
}

export const SEARCH_GOLDEN_CASES: SearchGoldenCase[] = [
  // 自由词 / 短语
  { input: '季度报告', formatted: '季度报告', tokens: { text: '季度报告' } },
  { input: 'hello world', formatted: 'hello world' },
  { input: '"exact phrase"', formatted: '"exact phrase"' },
  { input: '"多词 短语" tail', formatted: '"多词 短语" tail' },
  { input: 'vol', formatted: 'vol' },
  { input: 'unterminated "quote tail', formatted: 'unterminated "quote tail"', errors: ['unterminatedQuote'] },
  // from / to（带引号的值：与 core 一致，操作符空值丢弃 + 独立短语，报提示）
  { input: 'from:alice@example.com', formatted: 'from:alice@example.com', tokens: { from: 'alice@example.com' } },
  {
    input: 'from:"Dana Fernwood"',
    formatted: '"Dana Fernwood"',
    errors: ['badOperatorValue'],
  },
  { input: 'to:team@example.com hello', formatted: 'to:team@example.com hello' },
  { input: 'from:', errors: ['badOperatorValue'] },
  // subject / body
  { input: 'subject:invoice', formatted: 'subject:invoice', tokens: { subject: 'invoice' } },
  { input: 'subject:"季度 报告"', formatted: 'subject:"季度 报告"' },
  { input: 'body:signature', formatted: 'body:signature' },
  { input: 'subject:', errors: ['badOperatorValue'] },
  // in / is / has
  { input: 'in:archive', formatted: 'in:archive', tokens: { mailbox: 'archive' } },
  { input: 'in:ANYWHERE', formatted: 'in:anywhere' },
  { input: 'in:done', formatted: 'in:archive' },
  { input: 'in:nowhere', errors: ['badOperatorValue'] },
  { input: 'is:unread', formatted: 'is:unread', tokens: { unread: true } },
  { input: 'is:read', errors: ['badOperatorValue'] },
  { input: 'has:attachment', formatted: 'has:attachment', tokens: { hasAttachment: true } },
  { input: 'has:file', formatted: 'has:attachment' },
  { input: 'has:unicorn', errors: ['badOperatorValue'] },
  // filename（core 会做 clean+lowercase；带引号值同样退化为短语 + 提示）
  { input: 'filename:pdf', formatted: 'filename:pdf' },
  { input: 'filename:report', formatted: 'filename:report' },
  {
    input: 'filename:"quarterly report.pdf"',
    formatted: '"quarterly report.pdf"',
    errors: ['badOperatorValue'],
  },
  // 日期
  { input: 'after:2026/01/31', formatted: 'after:2026/01/31' },
  { input: 'before:2026-02-15', formatted: 'before:2026-02-15' },
  { input: 'after:2026/1/3', formatted: 'after:2026/1/3' },
  { input: 'after:1780000000 before:1790000000', formatted: 'after:1780000000 before:1790000000' },
  { input: 'after:123', errors: ['badDate'] },
  { input: 'before:2026.02.30', errors: ['badDate'] },
  { input: 'after:昨天', errors: ['badDate'] },
  // 相对时间
  { input: 'newer_than:7d', formatted: 'newer_than:7d' },
  { input: 'older_than:1m', formatted: 'older_than:1m' },
  { input: 'newer_than:1y older_than:2y', formatted: 'newer_than:1y older_than:2y' },
  { input: 'newer_than:7w', errors: ['badAge'] },
  { input: 'newer_than:', errors: ['badAge'] },
  // 大小
  { input: 'larger:5M', formatted: 'larger:5M' },
  { input: 'smaller:100K', formatted: 'smaller:100K' },
  { input: 'larger:1G', formatted: 'larger:1G' },
  { input: 'size:1024B', formatted: 'larger:1024B' },
  { input: 'size:1,024', errors: ['badSize'] },
  { input: 'larger:big', errors: ['badSize'] },
  // OR / 分组 / 取反
  { input: 'cat OR dog', formatted: 'cat OR dog' },
  { input: 'a OR b c', formatted: 'a OR b c' },
  { input: 'a OR OR b', errors: ['strayOr'] },
  { input: 'OR a', errors: ['strayOr'] },
  { input: '(in:inbox newer_than:7d)', formatted: '(in:inbox newer_than:7d)' },
  {
    // 单一 OR 的括号组在顶层可安全展平（OR 本来就比空格绑得紧）
    input: '(from:a@x.com OR from:b@x.com) has:attachment',
    formatted: 'from:a@x.com OR from:b@x.com has:attachment',
  },
  { input: '-promo', formatted: '-promo' },
  { input: '-(news OR offers)', formatted: '-(news OR offers)' },
  { input: '--promo', formatted: '-promo' },
  { input: 'a - b', formatted: 'a b' },
  { input: 'invoice -spam', formatted: 'invoice -spam' },
  { input: '-from:newsletter@example.com', formatted: '-from:newsletter@example.com' },
  { input: '-()', errors: ['emptyGroup'] },
  { input: 'exclude:ads', formatted: '-ads' },
  { input: 'e-bike', formatted: 'e-bike' },
  { input: 'AND cat AND dog', formatted: 'cat dog' },
  // 组合
  { input: 'from:bank@example.com subject:"对账单" newer_than:1y has:attachment', formatted: 'from:bank@example.com subject:对账单 newer_than:1y has:attachment' },
  { input: 'in:trash OR in:spam', formatted: 'in:trash OR in:spam' },
  { input: 'body:password -subject:reset', formatted: 'body:password -subject:reset' },
]

/** 旧接口：SearchTokens 视角（chips 用），由结构化解析投影而来 */
export function parseSearch(input: string): SearchTokens {
  const tokens: SearchTokens = { ...EMPTY_SEARCH }
  const { query } = parseSearchQuery(input)
  for (const part of query.parts) projectTokenPart(tokens, part)
  return tokens
}

function projectTokenPart(tokens: SearchTokens, part: SearchPart): void {
  switch (part.kind) {
    case 'text':
      if (!part.column) tokens.text = `${tokens.text} ${part.text}`.trim()
      else if (part.column === 'subject') tokens.subject = part.text
      break
    case 'from':
      tokens.from = part.value
      break
    case 'to':
      tokens.to = part.value
      break
    case 'has':
      tokens.hasAttachment = true
      break
    case 'is':
      if (part.value === 'unread') tokens.unread = true
      break
    case 'in':
      tokens.mailbox = part.mailbox
      break
    default:
      break
  }
}

function quote(value: string): string {
  const clean = value.trim()
  return /\s/.test(clean) ? `"${clean.replace(/"/g, '')}"` : clean
}

/** 旧接口：SearchTokens → 查询串 */
export function formatSearch(tokens: SearchTokens): string {
  const parts: string[] = []
  if (tokens.text.trim()) parts.push(quote(tokens.text))
  if (tokens.from.trim()) parts.push(`from:${quote(tokens.from)}`)
  if (tokens.to.trim()) parts.push(`to:${quote(tokens.to)}`)
  if (tokens.subject.trim()) parts.push(`subject:${quote(tokens.subject)}`)
  if (tokens.hasAttachment) parts.push('has:attachment')
  if (tokens.unread) parts.push('is:unread')
  if (tokens.mailbox.trim()) parts.push(`in:${quote(tokens.mailbox)}`)
  return parts.join(' ')
}

/** 旧接口：移除一个操作符后的查询串（chip 的 × 按钮） */
export function withoutOperator(tokens: SearchTokens, operator: keyof SearchTokens): string {
  return formatSearch({ ...tokens, [operator]: EMPTY_SEARCH[operator] })
}

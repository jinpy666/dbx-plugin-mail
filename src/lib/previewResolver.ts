/**
 * 多格式附件预览解析器（参考 ssh/files 插件的 previewResolver）：
 * 按扩展名与 MIME 判定预览渲染车道：
 * - image：浏览器原生 <img>（png/jpg/gif/webp/svg/bmp/avif/ico）
 * - codemirror：CodeMirror 6 只读语法高亮（代码/日志/配置/Markdown/HTML/JSON/XML/EML 等）
 * - file-viewer：@file-viewer/react 内嵌多格式渲染（PDF/Office Word/Excel/PPTX/CSV/TSV/OFD/XMind/RTF/音视频/HEIC/TIFF/JXL）
 * - hex：未知扩展启发式（UTF-8/GB18030 可读文本 → 只读代码视图；二进制 → 前 512B 十六进制转储）
 */

export type AttachmentPreviewKind = 'image' | 'text' | 'office' | 'pdf' | 'media' | 'unknown'
export type PreviewStrategy = 'codemirror' | 'image' | 'hex' | 'file-viewer'

export interface PreviewResolution {
  /** 归一化的最终扩展名（不含点）；复合归档保留双后缀（tar.gz）。 */
  extension: string
  /** 推断或显式提供的 MIME；未知为 null。 */
  mime: string | null
  kind: AttachmentPreviewKind
  /** 该附件的渲染车道。 */
  previewStrategy: PreviewStrategy
  /** 是否回退到未知扩展启发式。 */
  fallback: boolean
}

/** 大文件预览二次确认阈值：超过 32 MiB 默认引导下载，用户可显式选择「仍要预览」。 */
export const PREVIEW_CONFIRM_BYTES = 32 * 1024 * 1024
/** 浏览器内存预览硬上限：超过 256 MiB 仅提供下载，不尝试整文件解码进内存。 */
export const PREVIEW_MAX_BYTES = 256 * 1024 * 1024

type KnownPreview = {
  kind: Exclude<AttachmentPreviewKind, 'unknown'>
  mime: string
  strategy: Exclude<PreviewStrategy, 'hex'>
}

const IMAGE_MIMES: Record<string, string> = {
  avif: 'image/avif',
  bmp: 'image/bmp',
  gif: 'image/gif',
  ico: 'image/x-icon',
  jpeg: 'image/jpeg',
  jpg: 'image/jpeg',
  png: 'image/png',
  svg: 'image/svg+xml',
  webp: 'image/webp',
}

/** 浏览器原生 <img> 无法直接解码的图片格式，交给 @file-viewer/renderer-image。 */
const VIEWER_IMAGE_MIMES: Record<string, string> = {
  heic: 'image/heic',
  heif: 'image/heif',
  jxl: 'image/jxl',
  tif: 'image/tiff',
  tiff: 'image/tiff',
}

const TEXT_MIMES: Record<string, string> = {
  adoc: 'text/x-asciidoc',
  astro: 'text/plain',
  bat: 'application/x-bat',
  bash: 'application/x-sh',
  bicep: 'text/plain',
  bib: 'text/plain',
  c: 'text/x-c',
  cc: 'text/x-c++',
  cfg: 'text/plain',
  cjs: 'text/javascript',
  cmake: 'text/x-cmake',
  cmd: 'application/x-bat',
  conf: 'text/plain',
  cpp: 'text/x-c++',
  cs: 'text/x-csharp',
  css: 'text/css',
  dart: 'application/dart',
  diff: 'text/x-diff',
  drawio: 'application/xml',
  eex: 'text/plain',
  ejs: 'text/plain',
  el: 'text/x-elisp',
  elm: 'text/plain',
  eml: 'message/rfc822',
  env: 'text/plain',
  erb: 'text/plain',
  ex: 'text/x-elixir',
  exs: 'text/x-elixir',
  f: 'text/x-fortran',
  f03: 'text/x-fortran',
  f08: 'text/x-fortran',
  f90: 'text/x-fortran',
  f95: 'text/x-fortran',
  fish: 'application/x-sh',
  fs: 'text/x-fsharp',
  fsi: 'text/x-fsharp',
  fsx: 'text/x-fsharp',
  gemspec: 'text/x-ruby',
  glsl: 'text/plain',
  go: 'text/x-go',
  gradle: 'text/x-groovy',
  graphql: 'application/graphql',
  groovy: 'text/x-groovy',
  gv: 'text/x-graphviz',
  h: 'text/x-c',
  hbs: 'text/x-handlebars-template',
  hlsl: 'text/plain',
  hpp: 'text/x-c++',
  hs: 'text/x-haskell',
  htm: 'text/html',
  html: 'text/html',
  http: 'text/plain',
  hx: 'text/x-haxe',
  ics: 'text/calendar',
  inc: 'text/plain',
  ini: 'text/plain',
  java: 'text/x-java-source',
  j2: 'text/plain',
  jade: 'text/x-pug',
  jinja: 'text/plain',
  jl: 'text/x-julia',
  js: 'text/javascript',
  json: 'application/json',
  json5: 'application/json5',
  jsonc: 'application/json',
  jsx: 'text/jsx',
  jsp: 'text/x-jsp',
  kt: 'text/x-kotlin',
  kts: 'text/x-kotlin',
  less: 'text/less',
  lisp: 'text/x-lisp',
  lrc: 'text/plain',
  lock: 'text/plain',
  log: 'text/plain',
  lua: 'text/x-lua',
  m: 'text/x-objectivec',
  m3u: 'text/plain',
  m3u8: 'text/plain',
  markdown: 'text/markdown',
  md: 'text/markdown',
  mdown: 'text/markdown',
  mdx: 'text/markdown',
  mjs: 'text/javascript',
  mk: 'text/x-makefile',
  mkd: 'text/markdown',
  ml: 'text/x-ocaml',
  mli: 'text/x-ocaml',
  mm: 'text/x-objectivec',
  mts: 'text/typescript',
  nim: 'text/plain',
  nix: 'text/plain',
  pas: 'text/x-pascal',
  patch: 'text/x-diff',
  php: 'application/x-httpd-php',
  pl: 'text/x-perl',
  plist: 'application/xml',
  pm: 'text/x-perl',
  pp: 'text/x-puppet',
  prisma: 'text/plain',
  properties: 'text/x-properties',
  proto: 'text/x-protobuf',
  ps1: 'application/x-powershell',
  psd1: 'application/x-powershell',
  psm1: 'application/x-powershell',
  py: 'text/x-python',
  pyi: 'text/x-python',
  r: 'text/x-r',
  rake: 'text/x-ruby',
  rb: 'text/x-ruby',
  rs: 'text/x-rust',
  rst: 'text/x-rst',
  sass: 'text/x-sass',
  sbt: 'text/x-scala',
  scala: 'text/x-scala',
  sc: 'text/x-scala',
  scss: 'text/x-scss',
  service: 'text/plain',
  sh: 'application/x-sh',
  sml: 'text/x-sml',
  sol: 'text/plain',
  sql: 'application/sql',
  srt: 'text/plain',
  styl: 'text/x-styl',
  svelte: 'text/plain',
  swift: 'text/x-swift',
  t: 'text/x-perl',
  tf: 'text/x-hcl',
  tfvars: 'text/x-hcl',
  thrift: 'text/plain',
  tmpl: 'text/plain',
  toml: 'application/toml',
  ts: 'text/typescript',
  tsx: 'text/tsx',
  twig: 'text/x-twig',
  txt: 'text/plain',
  v: 'text/x-verilog',
  vb: 'text/x-vb',
  vbs: 'text/x-vbscript',
  vcf: 'text/vcard',
  vhd: 'text/x-vhdl',
  vhdl: 'text/x-vhdl',
  vim: 'text/x-vim',
  vue: 'text/x-vue',
  vtt: 'text/vtt',
  wat: 'text/plain',
  wxml: 'application/xml',
  wxss: 'text/css',
  xhtml: 'application/xhtml+xml',
  xml: 'application/xml',
  xsd: 'application/xml',
  xsl: 'application/xml',
  xslt: 'application/xml',
  yaml: 'text/yaml',
  yml: 'text/yaml',
  zig: 'text/plain',
  zsh: 'application/x-sh',
}

/** 结构化数据格式交给 file-viewer 渲染（表格 / Notebook）。HTML 留在 CodeMirror 以免白底且防脚本执行。 */
const VIEWER_TEXT_MIMES: Record<string, string> = {
  csv: 'text/csv',
  ipynb: 'application/x-ipynb+json',
  tsv: 'text/tab-separated-values',
}

const OFFICE_MIMES: Record<string, string> = {
  dbf: 'application/x-dbf',
  doc: 'application/msword',
  docm: 'application/vnd.ms-word.document.macroEnabled.12',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  dot: 'application/msword',
  dotm: 'application/vnd.ms-word.template.macroEnabled.12',
  dotx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.template',
  fods: 'application/vnd.oasis.opendocument.spreadsheet',
  ofd: 'application/ofd',
  odg: 'application/vnd.oasis.opendocument.graphics',
  odp: 'application/vnd.oasis.opendocument.presentation',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
  odt: 'application/vnd.oasis.opendocument.text',
  pot: 'application/vnd.ms-powerpoint',
  potm: 'application/vnd.ms-powerpoint.template.macroEnabled.12',
  potx: 'application/vnd.openxmlformats-officedocument.presentationml.template',
  pps: 'application/vnd.ms-powerpoint',
  ppsx: 'application/vnd.openxmlformats-officedocument.presentationml.slideshow',
  ppsm: 'application/vnd.ms-powerpoint.slideshow.macroEnabled.12',
  ppt: 'application/vnd.ms-powerpoint',
  pptm: 'application/vnd.ms-powerpoint.presentation.macroEnabled.12',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  rtf: 'application/rtf',
  xla: 'application/vnd.ms-excel',
  xlam: 'application/vnd.ms-excel.addin.macroEnabled.12',
  xls: 'application/vnd.ms-excel',
  xlsb: 'application/vnd.ms-excel.sheet.binary.macroEnabled.12',
  xlsm: 'application/vnd.ms-excel.sheet.macroEnabled.12',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  xlt: 'application/vnd.ms-excel',
  xltm: 'application/vnd.ms-excel.template.macroEnabled.12',
  xltx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.template',
  xmind: 'application/vnd.xmind',
}

const PDF_MIMES: Record<string, string> = {
  pdf: 'application/pdf',
}

const MEDIA_MIMES: Record<string, string> = {
  aac: 'audio/aac',
  avi: 'video/x-msvideo',
  flac: 'audio/flac',
  m4a: 'audio/mp4',
  m4v: 'video/x-m4v',
  mid: 'audio/midi',
  midi: 'audio/midi',
  mkv: 'video/x-matroska',
  mov: 'video/quicktime',
  mp3: 'audio/mpeg',
  mp4: 'video/mp4',
  oga: 'audio/ogg',
  ogg: 'audio/ogg',
  opus: 'audio/opus',
  wav: 'audio/wav',
  weba: 'audio/webm',
  webm: 'video/webm',
  wma: 'audio/x-ms-wma',
  wmv: 'video/x-ms-wmv',
}

const KNOWN_PREVIEWS: Record<string, KnownPreview> = {
  ...Object.fromEntries(
    Object.entries(IMAGE_MIMES).map(([extension, mime]) => [extension, { kind: 'image', mime, strategy: 'image' }]),
  ),
  ...Object.fromEntries(
    Object.entries(VIEWER_IMAGE_MIMES).map(([extension, mime]) => [
      extension,
      { kind: 'image', mime, strategy: 'file-viewer' },
    ]),
  ),
  ...Object.fromEntries(
    Object.entries(TEXT_MIMES).map(([extension, mime]) => [extension, { kind: 'text', mime, strategy: 'codemirror' }]),
  ),
  ...Object.fromEntries(
    Object.entries(VIEWER_TEXT_MIMES).map(([extension, mime]) => [
      extension,
      { kind: 'text', mime, strategy: 'file-viewer' },
    ]),
  ),
  ...Object.fromEntries(
    Object.entries(OFFICE_MIMES).map(([extension, mime]) => [
      extension,
      { kind: 'office', mime, strategy: 'file-viewer' },
    ]),
  ),
  ...Object.fromEntries(
    Object.entries(PDF_MIMES).map(([extension, mime]) => [extension, { kind: 'pdf', mime, strategy: 'file-viewer' }]),
  ),
  ...Object.fromEntries(
    Object.entries(MEDIA_MIMES).map(([extension, mime]) => [
      extension,
      { kind: 'media', mime, strategy: 'file-viewer' },
    ]),
  ),
}

/** 邮件附件常见无扩展名时的 MIME 兜底表 */
const MIME_TO_PREVIEW: Array<[RegExp, Omit<KnownPreview, 'mime'>]> = [
  [/^image\/(heic|heif|tiff|jxl)/i, { kind: 'image', strategy: 'file-viewer' }],
  [/^image\//i, { kind: 'image', strategy: 'image' }],
  [/^application\/pdf$/i, { kind: 'pdf', strategy: 'file-viewer' }],
  [/^text\/(csv|tab-separated-values)$/i, { kind: 'text', strategy: 'file-viewer' }],
  [/^(audio|video)\//i, { kind: 'media', strategy: 'file-viewer' }],
  [
    /^application\/(msword|rtf|ofd|vnd\.ms-(excel|powerpoint|word)|vnd\.openxmlformats-officedocument\.|vnd\.oasis\.opendocument\.|vnd\.xmind)/i,
    { kind: 'office', strategy: 'file-viewer' },
  ],
  [/^(text\/|application\/(json|xml|javascript|x-yaml|yaml|toml|sql)|message\/rfc822)/i, { kind: 'text', strategy: 'codemirror' }],
]

export function extensionFor(filename: string): string {
  const basename = (filename || '').split(/[\\/]/).pop() ?? ''
  const lower = basename.toLowerCase()
  for (const compound of ['tar.gz']) {
    if (lower.endsWith(`.${compound}`)) return compound
  }
  const dot = lower.lastIndexOf('.')
  if (dot <= 0 || dot === lower.length - 1) return ''
  return lower.slice(dot + 1)
}

/** 根据已知 MIME 反查常见扩展名（用于无后缀附件交给 @file-viewer/react 时提供 type）。 */
export function extensionForMime(mime: string): string {
  const clean = (mime || '').split(';')[0].trim().toLowerCase()
  if (!clean) return ''
  for (const [ext, info] of Object.entries(KNOWN_PREVIEWS)) {
    if (info.mime === clean) return ext
  }
  return ''
}

/**
 * 解析附件的预览车道与类型：优先按扩展名识别（与 ssh/files 一致），
 * 无匹配时再按邮件头声明的 MIME 兜底（处理无后缀或通用后缀附件）。
 */
export function resolveAttachmentPreview(mime: string, filename: string): PreviewResolution {
  const extension = extensionFor(filename)
  const cleanMime = (mime || '').split(';')[0].trim().toLowerCase()
  const known = KNOWN_PREVIEWS[extension]
  if (known) {
    return {
      extension,
      mime: known.mime || cleanMime || null,
      kind: known.kind,
      previewStrategy: known.strategy,
      fallback: false,
    }
  }
  if (cleanMime && cleanMime !== 'application/octet-stream') {
    for (const [pattern, match] of MIME_TO_PREVIEW) {
      if (pattern.test(cleanMime)) {
        return {
          extension,
          mime: cleanMime,
          kind: match.kind,
          previewStrategy: match.strategy,
          fallback: false,
        }
      }
    }
  }
  return {
    extension,
    mime: cleanMime || null,
    kind: 'unknown',
    previewStrategy: 'hex',
    fallback: true,
  }
}

/** 是否为可预览附件（点击附件卡打开预览层，未知/压缩包/可执行文件保持直接下载）。 */
export function isPreviewableAttachment(mime: string, filename: string): boolean {
  return !resolveAttachmentPreview(mime, filename).fallback
}

/** 先按 UTF-8 严格解码；失败（GBK/GB2312 等）回退 GB18030。 */
export function decodeTextBytes(bytes: Uint8Array): { text: string; nonUtf8: boolean } {
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes), nonUtf8: false }
  } catch {
    try {
      return { text: new TextDecoder('gb18030').decode(bytes), nonUtf8: true }
    } catch {
      return { text: new TextDecoder('utf-8').decode(bytes), nonUtf8: true }
    }
  }
}

/** 未知扩展可读性启发式：不可打印字符比例 > 8% 判定为二进制（走 hex dump）。 */
export function looksBinaryText(decoded: string): boolean {
  if (!decoded.length) return false
  const printable = decoded.replace(/[^\t\n\r\x20-\x7E\u00A0-\uFFFF]/g, '')
  return 1 - printable.length / decoded.length > 0.08
}

function hexByte(byte: number): string {
  return byte.toString(16).padStart(2, '0')
}

function asciiByte(byte: number): string {
  return byte >= 0x20 && byte <= 0x7e ? String.fromCharCode(byte) : '.'
}

/** 十六进制转储：每行 16 字节（偏移 + 两列 hex + ASCII）。 */
export function hexDump(bytes: Uint8Array, bytesPerRow = 16): string {
  const lines: string[] = []
  for (let offset = 0; offset < bytes.length; offset += bytesPerRow) {
    const row = bytes.subarray(offset, Math.min(offset + bytesPerRow, bytes.length))
    const hexParts: string[] = []
    const ascii: string[] = []
    for (const byte of row) {
      hexParts.push(hexByte(byte))
      ascii.push(asciiByte(byte))
    }
    while (hexParts.length < bytesPerRow) hexParts.push('  ')
    const mid = bytesPerRow / 2
    const hex = `${hexParts.slice(0, mid).join(' ')}  ${hexParts.slice(mid).join(' ')}`
    lines.push(`${offset.toString(16).padStart(8, '0')}  ${hex}  |${ascii.join('')}|`)
  }
  return lines.join('\n')
}

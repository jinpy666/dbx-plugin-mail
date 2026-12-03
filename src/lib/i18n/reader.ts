/**
 * W4-B 阅读器增强域文案（M02 多封保持打开 / R07 重要度 / V05 渲染器设置 / V03 深色适配）
 *
 * 本域文案刻意不并入 src/lib/i18n/index.ts 聚合器（该文件禁改），
 * 由组件直接 `import { readerT } from './reader'` 使用；回退顺序：
 * 当前语言 → 简体中文 → 键名。
 */

/** reader.w4.* 阅读器增强域文案（简体中文为准） */
export const zhReader = {
  'reader.w4.importance': '重要',
  'reader.w4.displayOptions': '显示选项',
  'reader.w4.remoteImages': '远程图片',
  'reader.w4.remoteAllow': '允许',
  'reader.w4.remoteBlock': '阻止',
  'reader.w4.darkHtml': '深色 HTML 适配',
  'reader.w4.darkAuto': '自动',
  'reader.w4.darkForce': '强制反色',
  'reader.w4.darkOff': '关闭',
  'reader.w4.fontSize': '阅读字号',
  'reader.w4.fontSmall': '小',
  'reader.w4.fontMedium': '中',
  'reader.w4.fontLarge': '大',
  'reader.w4.plainText': '纯文本优先',
  'reader.w4.defaultExpand': '默认展开',
  'reader.w4.expandLatest': '仅最新',
  'reader.w4.expandAll': '全部展开',
  'reader.w4.prevMessage': '上一封',
  'reader.w4.nextMessage': '下一封',
  'reader.w4.collapseMessage': '收起这封邮件',
  'reader.view.label': '显示方式',
  'reader.view.auto': '跟随设置',
  'reader.view.original': '原始格式',
  'reader.view.reader': '阅读模式',
  'reader.view.plainText': '纯文本',
  'reader.view.fixedWidth': '等宽显示',
} as const

export type ReaderKey = keyof typeof zhReader
export type ReaderDict = Record<ReaderKey, string>

export const enReader: ReaderDict = {
  'reader.w4.importance': 'Important',
  'reader.w4.displayOptions': 'Display options',
  'reader.w4.remoteImages': 'Remote images',
  'reader.w4.remoteAllow': 'Allow',
  'reader.w4.remoteBlock': 'Block',
  'reader.w4.darkHtml': 'Dark HTML adaptation',
  'reader.w4.darkAuto': 'Auto',
  'reader.w4.darkForce': 'Force invert',
  'reader.w4.darkOff': 'Off',
  'reader.w4.fontSize': 'Reading font size',
  'reader.w4.fontSmall': 'Small',
  'reader.w4.fontMedium': 'Medium',
  'reader.w4.fontLarge': 'Large',
  'reader.w4.plainText': 'Prefer plain text',
  'reader.w4.defaultExpand': 'Default expansion',
  'reader.w4.expandLatest': 'Latest only',
  'reader.w4.expandAll': 'Expand all',
  'reader.w4.prevMessage': 'Previous message',
  'reader.w4.nextMessage': 'Next message',
  'reader.w4.collapseMessage': 'Collapse this message',
  'reader.view.label': 'Display mode',
  'reader.view.auto': 'Follow settings',
  'reader.view.original': 'Original',
  'reader.view.reader': 'Reader',
  'reader.view.plainText': 'Plain text',
  'reader.view.fixedWidth': 'Fixed width',
}

export const zhTWReader: ReaderDict = {
  'reader.w4.importance': '重要',
  'reader.w4.displayOptions': '顯示選項',
  'reader.w4.remoteImages': '遠端圖片',
  'reader.w4.remoteAllow': '允許',
  'reader.w4.remoteBlock': '封鎖',
  'reader.w4.darkHtml': '深色 HTML 調適',
  'reader.w4.darkAuto': '自動',
  'reader.w4.darkForce': '強制反轉',
  'reader.w4.darkOff': '關閉',
  'reader.w4.fontSize': '閱讀字號',
  'reader.w4.fontSmall': '小',
  'reader.w4.fontMedium': '中',
  'reader.w4.fontLarge': '大',
  'reader.w4.plainText': '純文字優先',
  'reader.w4.defaultExpand': '預設展開',
  'reader.w4.expandLatest': '僅最新',
  'reader.w4.expandAll': '全部展開',
  'reader.w4.prevMessage': '上一封',
  'reader.w4.nextMessage': '下一封',
  'reader.w4.collapseMessage': '收起這封郵件',
  'reader.view.label': '顯示方式',
  'reader.view.auto': '跟隨設定',
  'reader.view.original': '原始格式',
  'reader.view.reader': '閱讀模式',
  'reader.view.plainText': '純文字',
  'reader.view.fixedWidth': '等寬顯示',
}

export const esReader: ReaderDict = {
  'reader.w4.importance': 'Importante',
  'reader.w4.displayOptions': 'Opciones de visualización',
  'reader.w4.remoteImages': 'Imágenes remotas',
  'reader.w4.remoteAllow': 'Permitir',
  'reader.w4.remoteBlock': 'Bloquear',
  'reader.w4.darkHtml': 'Adaptación oscura de HTML',
  'reader.w4.darkAuto': 'Automático',
  'reader.w4.darkForce': 'Invertir siempre',
  'reader.w4.darkOff': 'Desactivado',
  'reader.w4.fontSize': 'Tamaño de letra de lectura',
  'reader.w4.fontSmall': 'Pequeño',
  'reader.w4.fontMedium': 'Mediano',
  'reader.w4.fontLarge': 'Grande',
  'reader.w4.plainText': 'Preferir texto sin formato',
  'reader.w4.defaultExpand': 'Expansión predeterminada',
  'reader.w4.expandLatest': 'Solo el último',
  'reader.w4.expandAll': 'Expandir todos',
  'reader.w4.prevMessage': 'Mensaje anterior',
  'reader.w4.nextMessage': 'Mensaje siguiente',
  'reader.w4.collapseMessage': 'Contraer este mensaje',
  'reader.view.label': 'Modo de visualización',
  'reader.view.auto': 'Según ajustes',
  'reader.view.original': 'Original',
  'reader.view.reader': 'Modo lectura',
  'reader.view.plainText': 'Texto sin formato',
  'reader.view.fixedWidth': 'Ancho fijo',
}

export const itReader: ReaderDict = {
  'reader.w4.importance': 'Importante',
  'reader.w4.displayOptions': 'Opzioni di visualizzazione',
  'reader.w4.remoteImages': 'Imagini remote',
  'reader.w4.remoteAllow': 'Consenti',
  'reader.w4.remoteBlock': 'Blocca',
  'reader.w4.darkHtml': 'Adattamento scuro HTML',
  'reader.w4.darkAuto': 'Automatico',
  'reader.w4.darkForce': 'Inverti sempre',
  'reader.w4.darkOff': 'Disattivato',
  'reader.w4.fontSize': 'Dimensione carattere di lettura',
  'reader.w4.fontSmall': 'Piccolo',
  'reader.w4.fontMedium': 'Medio',
  'reader.w4.fontLarge': 'Grande',
  'reader.w4.plainText': 'Preferisci testo semplice',
  'reader.w4.defaultExpand': 'Espansione predefinita',
  'reader.w4.expandLatest': 'Solo ultimo',
  'reader.w4.expandAll': 'Espandi tutti',
  'reader.w4.prevMessage': 'Messaggio precedente',
  'reader.w4.nextMessage': 'Messaggio successivo',
  'reader.w4.collapseMessage': 'Comprimi questo messaggio',
  'reader.view.label': 'Modalità di visualizzazione',
  'reader.view.auto': 'Come da impostazioni',
  'reader.view.original': 'Originale',
  'reader.view.reader': 'Modalità lettura',
  'reader.view.plainText': 'Testo semplice',
  'reader.view.fixedWidth': 'Larghezza fissa',
}

export const jaReader: ReaderDict = {
  'reader.w4.importance': '重要',
  'reader.w4.displayOptions': '表示オプション',
  'reader.w4.remoteImages': 'リモート画像',
  'reader.w4.remoteAllow': '許可',
  'reader.w4.remoteBlock': 'ブロック',
  'reader.w4.darkHtml': 'ダーク HTML 調整',
  'reader.w4.darkAuto': '自動',
  'reader.w4.darkForce': '常に反転',
  'reader.w4.darkOff': 'オフ',
  'reader.w4.fontSize': '閲覧フォントサイズ',
  'reader.w4.fontSmall': '小',
  'reader.w4.fontMedium': '中',
  'reader.w4.fontLarge': '大',
  'reader.w4.plainText': 'プレーンテキスト優先',
  'reader.w4.defaultExpand': '既定の展開',
  'reader.w4.expandLatest': '最新のみ',
  'reader.w4.expandAll': 'すべて展開',
  'reader.w4.prevMessage': '前のメッセージ',
  'reader.w4.nextMessage': '次のメッセージ',
  'reader.w4.collapseMessage': 'このメッセージを折りたたむ',
  'reader.view.label': '表示モード',
  'reader.view.auto': '設定に従う',
  'reader.view.original': '元の形式',
  'reader.view.reader': 'リーダーモード',
  'reader.view.plainText': 'プレーンテキスト',
  'reader.view.fixedWidth': '等幅表示',
}

export const ptReader: ReaderDict = {
  'reader.w4.importance': 'Importante',
  'reader.w4.displayOptions': 'Opções de exibição',
  'reader.w4.remoteImages': 'Imagens remotas',
  'reader.w4.remoteAllow': 'Permitir',
  'reader.w4.remoteBlock': 'Bloquear',
  'reader.w4.darkHtml': 'Adaptação escura de HTML',
  'reader.w4.darkAuto': 'Automático',
  'reader.w4.darkForce': 'Inverter sempre',
  'reader.w4.darkOff': 'Desativado',
  'reader.w4.fontSize': 'Tamanho da fonte de leitura',
  'reader.w4.fontSmall': 'Pequena',
  'reader.w4.fontMedium': 'Média',
  'reader.w4.fontLarge': 'Grande',
  'reader.w4.plainText': 'Preferir texto simples',
  'reader.w4.defaultExpand': 'Expansão padrão',
  'reader.w4.expandLatest': 'Somente a mais recente',
  'reader.w4.expandAll': 'Expandir todas',
  'reader.w4.prevMessage': 'Mensagem anterior',
  'reader.w4.nextMessage': 'Próxima mensagem',
  'reader.w4.collapseMessage': 'Recolher esta mensagem',
  'reader.view.label': 'Modo de exibição',
  'reader.view.auto': 'Seguir configurações',
  'reader.view.original': 'Original',
  'reader.view.reader': 'Modo leitura',
  'reader.view.plainText': 'Texto sem formatação',
  'reader.view.fixedWidth': 'Largura fixa',
}

const DICTIONARIES: Record<string, ReaderDict> = {
  'zh-CN': zhReader,
  'zh-TW': zhTWReader,
  en: enReader,
  es: esReader,
  it: itReader,
  ja: jaReader,
  pt: ptReader,
}

/**
 * 取阅读器增强域文案：当前语言缺键回退简体，再回退键名。
 * @param locale 当前语言
 * @param key 文案键
 * @param vars 占位符变量（{name} 等，与本域文案当前用法一致）
 */
export function readerT(locale: string, key: ReaderKey, vars?: Record<string, string | number>): string {
  const dict = DICTIONARIES[locale] ?? zhReader
  let text = dict[key] ?? zhReader[key] ?? key
  if (vars) {
    for (const [name, value] of Object.entries(vars)) {
      text = text.replaceAll(`{${name}}`, String(value))
    }
  }
  return text
}

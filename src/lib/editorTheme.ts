/**
 * CodeMirror 6 语法高亮与预览主题（对齐 shared/frontend/editorTheme.ts 与 ssh TextPreview）。
 * dbx-mail 有独立 CI 流水线，不跨仓引用 ../shared，在此保持同色板自包含实现。
 */

export type EditorColorScheme = 'light' | 'dark'

type EditorTokenColorKey =
  | 'key'
  | 'string'
  | 'number'
  | 'null'
  | 'punct'
  | 'prop'
  | 'comment'
  | 'function'
  | 'type'
  | 'operator'
  | 'variable'
  | 'regexp'
  | 'link'
  | 'heading'
  | 'invalid'

type EditorTokenPalette = Record<EditorTokenColorKey, string | null>

export const EDITOR_TOKEN_COLORS: { light: EditorTokenPalette; dark: EditorTokenPalette } = {
  light: {
    key: '#0000ff',
    string: '#a31515',
    number: '#098658',
    null: '#795e26',
    punct: '#3b3b3b',
    prop: '#0451a5',
    comment: '#008000',
    function: '#795e26',
    type: '#267f99',
    operator: '#3b3b3b',
    variable: null,
    regexp: '#a31515',
    link: '#0451a5',
    heading: '#0451a5',
    invalid: '#e51400',
  },
  dark: {
    key: '#4fc1ff',
    string: '#ffb86c',
    number: '#c3e88d',
    null: '#e5c07b',
    punct: '#dcdcdc',
    prop: '#7cc7ff',
    comment: '#8b949e',
    function: '#d2a8ff',
    type: '#56d4dd',
    operator: '#ff7b72',
    variable: '#e6e6e6',
    regexp: '#d2a8ff',
    link: '#56d4dd',
    heading: '#56d4dd',
    invalid: '#ff7b72',
  },
}

const TAG_COLOR_GROUPS: Array<{ key: EditorTokenColorKey; tags: string[]; weight?: string }> = [
  {
    key: 'key',
    tags: [
      'keyword',
      'controlKeyword',
      'moduleKeyword',
      'definitionKeyword',
      'operatorKeyword',
      'self',
      'atom',
      'unit',
      'modifier',
      'bool',
      'attributeName',
    ],
  },
  { key: 'string', tags: ['string', 'character', 'attributeValue', 'escape', 'docString'] },
  { key: 'number', tags: ['number', 'integer', 'float'] },
  { key: 'regexp', tags: ['regexp'] },
  { key: 'null', tags: ['null', 'constant(variableName)'] },
  { key: 'prop', tags: ['propertyName'] },
  { key: 'function', tags: ['function(variableName)'] },
  { key: 'type', tags: ['typeName', 'className', 'namespace'] },
  { key: 'comment', tags: ['comment'] },
  { key: 'operator', tags: ['operator'] },
  {
    key: 'punct',
    tags: ['punctuation', 'separator', 'bracket', 'angleBracket', 'squareBracket', 'paren', 'brace'],
  },
  { key: 'variable', tags: ['variableName'] },
  { key: 'link', tags: ['link', 'url'] },
  { key: 'heading', tags: ['heading'], weight: '700' },
  { key: 'invalid', tags: ['invalid'] },
]

const MODIFIED_TAG_PATTERN = /^([A-Za-z]\w*)\(([A-Za-z]\w*)\)$/

function resolveSyntaxTag(tagSet: Record<string, unknown>, tagExpr: string): unknown {
  const match = MODIFIED_TAG_PATTERN.exec(tagExpr)
  if (match) {
    const modifier = tagSet[match[1]]
    const inner = tagSet[match[2]]
    if (typeof modifier === 'function' && inner) return (modifier as (tag: unknown) => unknown)(inner)
  }
  return tagSet[tagExpr]
}

export interface EditorHighlightRuntime {
  HighlightStyle: { define(specs: readonly Record<string, unknown>[]): unknown }
  syntaxHighlighting(style: unknown): unknown
  tags: Record<string, unknown>
}

const highlightCache = new Map<EditorColorScheme, unknown>()

export function mailSyntaxHighlight(scheme: EditorColorScheme, runtime: EditorHighlightRuntime): unknown {
  const cached = highlightCache.get(scheme)
  if (cached) return cached
  const palette = EDITOR_TOKEN_COLORS[scheme]
  const specs: Array<Record<string, unknown>> = []
  for (const group of TAG_COLOR_GROUPS) {
    const color = palette[group.key]
    if (!color) continue
    for (const tagExpr of group.tags) {
      const tag = resolveSyntaxTag(runtime.tags, tagExpr)
      if (!tag) continue
      specs.push(group.weight ? { tag, color, fontWeight: group.weight } : { tag, color })
    }
  }
  const extension = runtime.syntaxHighlighting(runtime.HighlightStyle.define(specs))
  highlightCache.set(scheme, extension)
  return extension
}

export function mailCodeMirrorThemeSpec(scheme: EditorColorScheme): Record<string, Record<string, string>> {
  const selectionBackground = scheme === 'dark' ? '#6481b8ad' : '#7cabecad'
  return {
    '&': {
      height: '100%',
      backgroundColor: 'var(--view)',
      color: 'var(--ink)',
    },
    '.cm-scroller': {
      overflow: 'auto',
      fontFamily: 'var(--mono)',
      fontSize: '12.5px',
      lineHeight: '1.58',
    },
    '.cm-gutters': {
      backgroundColor: 'var(--sidebar)',
      color: 'var(--ink-faint)',
      borderRightColor: 'var(--hairline)',
    },
    '.cm-activeLine, .cm-activeLineGutter': {
      backgroundColor: 'color-mix(in srgb, var(--accent) 10%, transparent)',
    },
    '.cm-selectionBackground, &.cm-focused .cm-selectionBackground': {
      backgroundColor: selectionBackground,
    },
  }
}

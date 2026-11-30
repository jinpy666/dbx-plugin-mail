#!/usr/bin/env node
/**
 * manifest.json 连接表单 lint：把宿主 manifest.rs（dbx-plugin-runtime）的
 * 校验规则等价搬到 Node，本地快速把关，不依赖宿主编译：
 * - 字段对象只允许 13 个键（deny_unknown_fields）
 * - 类型枚举合法（radio 宿主声明但不渲染 → 报错）
 * - select 必须有 options，default 必须在 options 里
 * - 字段 key 是合法标识符且不重复
 * - visible_when / required_when 形状合法且只引用已声明字段
 * - binding 枚举合法
 * - localizations：connection 贡献在全部七语下有 label/description，
 *   每个声明字段都有 label（新表单要求全字段覆盖），options 只用已声明值，
 *   actions 也有对应条目
 *
 * 用法：node scripts/manifest-lint.mjs [--manifest <path>]
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const args = new Map()
for (let i = 2; i < process.argv.length; i++) {
  if (process.argv[i] === '--manifest') args.set('manifest', process.argv[++i])
}
const path = resolve(args.get('manifest') || `${root}/manifest.json`)

const LOCALES = ['zh-CN', 'zh-TW', 'en', 'es', 'it', 'ja', 'pt-BR']
const FIELD_KEYS = [
  'key', 'label', 'type', 'description', 'placeholder', 'required', 'default',
  'options', 'binding', 'picker', 'options_action', 'visible_when', 'required_when',
]
const TYPES = ['text', 'password', 'number', 'boolean', 'select', 'textarea']
const BINDINGS = ['config', 'secret', 'name', 'host', 'port', 'username', 'password', 'database']
const ACTION_KEYS = ['id', 'label', 'description', 'variant', 'when', 'close_on_success', 'requires_valid_form', 'timeout_ms']
const VARIANTS = ['default', 'outline', 'secondary', 'destructive', 'ghost']
const WHENS = ['always', 'create', 'edit']
const FIELD_LOC_KEYS = ['label', 'description', 'placeholder', 'options']
const ACTION_LOC_KEYS = ['label', 'description']
const CONTRIB_LOC_KEYS = ['label', 'description', 'fields', 'actions']

const errors = []
const warn = (message) => console.log(`  warn ${message}`)
const fail = (message) => errors.push(message)

// 宿主 valid_identifier：小写字母/数字开头，允许小写、数字、. - _，≤128 字符
const validIdentifier = (value) =>
  typeof value === 'string' && /^[a-z0-9][a-z0-9._-]{0,127}$/.test(value)

// 宿主 PluginFieldCondition（untagged）：叶子 {field, one_of}；组合
// {all_of}|{any_of}|{not}。one_of 字面量允许字符串/布尔/数字。
const isLiteral = (value) => ['string', 'boolean', 'number'].includes(typeof value)

function checkCondition(condition, fieldKeys, where) {
  if (typeof condition !== 'object' || condition === null || Array.isArray(condition)) {
    fail(`${where} 条件必须是对象`)
    return
  }
  const keys = Object.keys(condition)
  if (keys.includes('field')) {
    if (keys.length !== 2 || !keys.includes('one_of')) {
      fail(`${where} 叶子条件必须只含 field 与 one_of`)
      return
    }
    if (typeof condition.field !== 'string' || !validIdentifier(condition.field)) {
      fail(`${where} field 需要是合法标识符`)
      return
    }
    if (!fieldKeys.has(condition.field)) fail(`${where} 引用了未声明字段 '${condition.field}'`)
    if (!Array.isArray(condition.one_of) || condition.one_of.length === 0) {
      fail(`${where} one_of 必须是非空数组`)
    } else if (condition.one_of.some((item) => !isLiteral(item) || String(item).trim() === '')) {
      fail(`${where} one_of 的字面量必须是非空 string/boolean/number`)
    }
    return
  }
  if (keys.length !== 1) {
    fail(`${where} 组合条件必须恰好是 all_of/any_of/not 之一`)
    return
  }
  const branches = condition[keys[0]]
  if (keys[0] === 'not') {
    checkCondition(branches, fieldKeys, `${where}.not`)
    return
  }
  if (!Array.isArray(branches) || branches.length === 0) {
    fail(`${where}.${keys[0]} 必须是非空数组`)
    return
  }
  branches.forEach((branch, index) => checkCondition(branch, fieldKeys, `${where}.${keys[0]}[${index}]`))
}

const doc = JSON.parse(readFileSync(path, 'utf8'))
const providers = doc.contributions.filter((item) => item.type === 'connection-provider')
if (providers.length === 0) fail('没有 connection-provider 贡献')

for (const provider of providers) {
  const where = `贡献 ${provider.id}`
  const fieldKeys = new Set(provider.fields.map((field) => field.key))
  for (const [index, field] of provider.fields.entries()) {
    const spot = `${where} 字段[${index}] ${field.key || '(?)'}`
    for (const key of Object.keys(field)) {
      if (!FIELD_KEYS.includes(key)) fail(`${spot} 含未知键 '${key}'（字段对象只允许 13 键）`)
    }
    if (!validIdentifier(field.key)) fail(`${spot} key 不是合法标识符`)
    if (typeof field.label !== 'string' || field.label.trim() === '') fail(`${spot} 缺 label`)
    if (!TYPES.includes(field.type)) fail(`${spot} 类型 '${field.type}' 不在可渲染枚举内`)
    if (field.type === 'radio') fail(`${spot} 用了 radio：宿主声明但不渲染，改用 select`)
    if (field.binding !== undefined && !BINDINGS.includes(field.binding)) fail(`${spot} binding '${field.binding}' 非法`)
    if (field.default !== undefined && field.default !== null && !['string', 'number', 'boolean'].includes(typeof field.default)) {
      fail(`${spot} default 类型非法`)
    }
    if (field.type === 'select' || field.type === 'radio') {
      if (!Array.isArray(field.options) || field.options.length === 0) {
        fail(`${spot} select 必须提供非空 options`)
      } else {
        for (const option of field.options) {
          if (typeof option !== 'object' || option === null) fail(`${spot} option 形状非法`)
          else {
            if (Object.keys(option).some((key) => !['value', 'label'].includes(key))) fail(`${spot} option 含未知键`)
            if (typeof option.value !== 'string' || option.value === '') fail(`${spot} option.value 必须是非空字符串`)
            if (option.label !== undefined && typeof option.label !== 'string') fail(`${spot} option.label 必须是字符串`)
          }
        }
        const values = new Set(field.options.map((option) => option?.value))
        if (field.default !== undefined && field.default !== null && !values.has(field.default)) {
          fail(`${spot} select default '${field.default}' 不在 options 里`)
        }
        if (new Set(field.options.map((option) => option?.value)).size !== field.options.length) {
          fail(`${spot} options 值重复`)
        }
      }
    }
    if (field.required !== undefined && typeof field.required !== 'boolean') fail(`${spot} required 必须是布尔`)
    for (const name of ['visible_when', 'required_when']) {
      if (field[name] !== undefined) checkCondition(field[name], fieldKeys, `${spot} ${name}`)
    }
  }
  if (new Set(provider.fields.map((field) => field.key)).size !== provider.fields.length) {
    fail(`${where} 字段 key 重复`)
  }

  // actions
  for (const action of provider.actions || []) {
    const spot = `${where} 动作 ${action.id || '(?)'}`
    for (const key of Object.keys(action)) {
      if (!ACTION_KEYS.includes(key)) fail(`${spot} 含未知键 '${key}'`)
    }
    if (!validIdentifier(action.id)) fail(`${spot} id 不是合法标识符`)
    if (typeof action.label !== 'string' || action.label.trim() === '') fail(`${spot} 缺 label`)
    if (action.when !== undefined && !WHENS.includes(action.when)) fail(`${spot} when '${action.when}' 非法`)
    if (action.variant !== undefined && !VARIANTS.includes(action.variant)) fail(`${spot} variant '${action.variant}' 非法`)
    if (action.requires_valid_form !== undefined && typeof action.requires_valid_form !== 'boolean') {
      fail(`${spot} requires_valid_form 必须是布尔`)
    }
    if (action.timeout_ms !== undefined && !(Number.isInteger(action.timeout_ms) && action.timeout_ms > 0)) {
      fail(`${spot} timeout_ms 必须是正整数`)
    }
  }
  const actionIds = new Set((provider.actions || []).map((action) => action.id))

  // localizations：七语 × 全字段覆盖
  for (const locale of LOCALES) {
    const entry = doc.localizations?.[locale]?.contributions?.[provider.id]
    const spot = `${where} @${locale}`
    if (!entry) {
      fail(`${spot} 缺少连接贡献的本地化条目`)
      continue
    }
    for (const key of Object.keys(entry)) {
      if (!CONTRIB_LOC_KEYS.includes(key)) fail(`${spot} 贡献本地化含未知键 '${key}'`)
    }
    if (typeof entry.label !== 'string' || entry.label.trim() === '') fail(`${spot} 缺 label`)
    if (typeof entry.description !== 'string' || entry.description.trim() === '') fail(`${spot} 缺 description`)
    for (const [key, value] of Object.entries(entry.fields || {})) {
      const spotField = `${spot} 字段.${key}`
      if (!fieldKeys.has(key)) fail(`${spotField} 未在贡献里声明`)
      for (const sub of Object.keys(value)) {
        if (!FIELD_LOC_KEYS.includes(sub)) fail(`${spotField} 字段本地化含未知键 '${sub}'`)
      }
      if (typeof value.label !== 'string' || value.label.trim() === '') fail(`${spotField} 缺 label`)
      const declared = provider.fields.find((field) => field.key === key)
      if (value.options) {
        if (declared?.type !== 'select') warn(`${spotField} 提供了 options 但字段不是 select`)
        const declaredValues = new Set((declared?.options || []).map((option) => option.value))
        for (const [valueKey, label] of Object.entries(value.options)) {
          if (!declaredValues.has(valueKey)) fail(`${spotField} options 引用未声明值 '${valueKey}'`)
          if (typeof label !== 'string' || label.trim() === '') fail(`${spotField} options.${valueKey} label 为空`)
        }
      }
    }
    for (const key of provider.fields.map((field) => field.key)) {
      if (!entry.fields?.[key]) fail(`${spot} 字段 '${key}' 缺本地化`)
    }
    for (const [key, value] of Object.entries(entry.actions || {})) {
      if (!actionIds.has(key)) fail(`${spot} 动作本地化 '${key}' 未在贡献里声明`)
      for (const sub of Object.keys(value)) {
        if (!ACTION_LOC_KEYS.includes(sub)) fail(`${spot} 动作本地化含未知键 '${sub}'`)
      }
      if (typeof value.label !== 'string' || value.label.trim() === '') fail(`${spot} 动作 '${key}' 缺 label`)
    }
    for (const key of actionIds) {
      if (!entry.actions?.[key]) fail(`${spot} 动作 '${key}' 缺本地化`)
    }
  }
}

if (errors.length) {
  console.error(`manifest lint: ${errors.length} 处失败`)
  for (const message of errors) console.error(`  FAIL ${message}`)
  process.exit(1)
}
console.log('manifest lint: ok（connection 贡献 + 七语字段/动作本地化全部通过）')

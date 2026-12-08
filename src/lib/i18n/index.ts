/**
 * 界面文案（简体中文 / 繁體中文 / English / Español / Italiano / 日本語 / Português）
 *
 * 键集合以简体中文为准：`Dict` 由 `zh` 的键推导，任何语言漏键都会在
 * typecheck 阶段报错。`t()` 找不到键时回退到键名，便于发现遗漏。
 *
 * B0 起按域拆分为 src/lib/i18n/ 下各文件，此处仅合并与导出。
 */

import {
  zhCommon, enCommon, zhTWCommon, esCommon, itCommon, jaCommon, ptCommon,
} from './common'
import {
  zhMail, enMail, zhTWMail, esMail, itMail, jaMail, ptMail,
} from './mail'
import {
  zhCompose, enCompose, zhTWCompose, esCompose, itCompose, jaCompose, ptCompose,
} from './compose'
import {
  zhSettings, enSettings, zhTWSettings, esSettings, itSettings, jaSettings, ptSettings,
} from './settings'
import {
  zhRules, enRules, zhTWRules, esRules, itRules, jaRules, ptRules,
} from './rules'
import {
  zhLater, enLater, zhTWLater, esLater, itLater, jaLater, ptLater,
} from './later'
import {
  zhSearch, enSearch, zhTWSearch, esSearch, itSearch, jaSearch, ptSearch,
} from './search'
import {
  zhAppearance, enAppearance, zhTWAppearance, esAppearance, itAppearance, jaAppearance, ptAppearance,
} from './appearance'
import {
  zhCalendar, enCalendar, zhTWCalendar, esCalendar, itCalendar, jaCalendar, ptCalendar,
} from './calendar'
import {
  zhContacts, enContacts, zhTWContacts, esContacts, itContacts, jaContacts, ptContacts,
} from './contacts'
import {
  zhAi, enAi, zhTWAi, esAi, itAi, jaAi, ptAi,
} from './ai'
import {
  zhFiles, enFiles, zhTWFiles, esFiles, itFiles, jaFiles, ptFiles,
} from './files'
import {
  zhAcct, enAcct, zhTWAcct, esAcct, itAcct, jaAcct, ptAcct,
} from './acct'
import {
  zhAgent, enAgent, zhTWAgent, esAgent, itAgent, jaAgent, ptAgent,
} from './agent'
import {
  zhPgp, enPgp, zhTWPgp, esPgp, itPgp, jaPgp, ptPgp,
} from './pgp'
import {
  zhFlag, enFlag, zhTWFlag, esFlag, itFlag, jaFlag, ptFlag,
} from './flag'

export type Locale = 'zh-CN' | 'zh-TW' | 'en' | 'es' | 'it' | 'ja' | 'pt'

const zh = {
  ...zhCommon,
  ...zhMail,
  ...zhCompose,
  ...zhSettings,
  ...zhRules,
  ...zhAi,
  ...zhContacts,
  ...zhCalendar,
  ...zhAppearance,
  ...zhSearch,
  ...zhLater,
  ...zhFiles,
  ...zhAcct,
  ...zhAgent,
  ...zhPgp,
  ...zhFlag,
}

/** 文案键：任何语言字典都必须覆盖这一组键 */
export type DictKey = keyof typeof zh
type Dict = Record<DictKey, string>

const en: Dict = {
  ...enCommon,
  ...enMail,
  ...enCompose,
  ...enSettings,
  ...enRules,
  ...enAi,
  ...enContacts,
  ...enCalendar,
  ...enAppearance,
  ...enSearch,
  ...enLater,
  ...enFiles,
  ...enAcct,
  ...enAgent,
  ...enPgp,
  ...enFlag,
}

const zhTW: Dict = {
  ...zhTWCommon,
  ...zhTWMail,
  ...zhTWCompose,
  ...zhTWSettings,
  ...zhTWRules,
  ...zhTWAi,
  ...zhTWContacts,
  ...zhTWCalendar,
  ...zhTWAppearance,
  ...zhTWSearch,
  ...zhTWLater,
  ...zhTWFiles,
  ...zhTWAcct,
  ...zhTWAgent,
  ...zhTWPgp,
  ...zhTWFlag,
}

const es: Dict = {
  ...esCommon,
  ...esMail,
  ...esCompose,
  ...esSettings,
  ...esRules,
  ...esAi,
  ...esContacts,
  ...esCalendar,
  ...esAppearance,
  ...esSearch,
  ...esLater,
  ...esFiles,
  ...esAcct,
  ...esAgent,
  ...esPgp,
  ...esFlag,
}

const it: Dict = {
  ...itCommon,
  ...itMail,
  ...itCompose,
  ...itSettings,
  ...itRules,
  ...itAi,
  ...itContacts,
  ...itCalendar,
  ...itAppearance,
  ...itSearch,
  ...itLater,
  ...itFiles,
  ...itAcct,
  ...itAgent,
  ...itPgp,
  ...itFlag,
}

const ja: Dict = {
  ...jaCommon,
  ...jaMail,
  ...jaCompose,
  ...jaSettings,
  ...jaRules,
  ...jaAi,
  ...jaContacts,
  ...jaCalendar,
  ...jaAppearance,
  ...jaSearch,
  ...jaLater,
  ...jaFiles,
  ...jaAcct,
  ...jaAgent,
  ...jaPgp,
  ...jaFlag,
}

const pt: Dict = {
  ...ptCommon,
  ...ptMail,
  ...ptCompose,
  ...ptSettings,
  ...ptRules,
  ...ptAi,
  ...ptContacts,
  ...ptCalendar,
  ...ptAppearance,
  ...ptSearch,
  ...ptLater,
  ...ptFiles,
  ...ptAcct,
  ...ptAgent,
  ...ptPgp,
  ...ptFlag,
}

const DICTIONARIES: Record<Locale, Dict> = {
  'zh-CN': zh,
  'zh-TW': zhTW,
  en,
  es,
  it,
  ja,
  pt,
}

/** 支持的语言 */
export const LOCALES: Array<{ key: Locale; label: string }> = [
  { key: 'zh-CN', label: '简体中文' },
  { key: 'zh-TW', label: '繁體中文' },
  { key: 'en', label: 'English' },
  { key: 'es', label: 'Español' },
  { key: 'it', label: 'Italiano' },
  { key: 'ja', label: '日本語' },
  { key: 'pt', label: 'Português' },
]

/**
 * 取文案
 * @param locale 当前语言
 * @param key 文案键
 * @param vars 占位符变量（{name} / {count}）
 */
export function t(locale: string, key: string, vars?: Record<string, string | number>): string {
  const dict = DICTIONARIES[locale as Locale] ?? zh
  let text = dict[key as DictKey] ?? key
  if (vars) {
    for (const [name, value] of Object.entries(vars)) {
      text = text.replaceAll(`{${name}}`, String(value))
    }
  }
  return text
}

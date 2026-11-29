/**
 * 渲染验收脚本：打开 demo 界面 → 打开富格式样例邮件 → 拦截态截图 → 放开图片 → 再截图
 * 顺带校验 <style> 作用域、图片尺寸与 class，避免只看截图靠肉眼猜。
 */
import { fileURLToPath } from 'node:url'
import { chromium, executablePath } from './browser.mjs'
import { mkdirSync, readFileSync } from 'node:fs'

const out = fileURLToPath(new URL('../screenshots/', import.meta.url))
const exe = executablePath
mkdirSync(out, { recursive: true })

const browser = await chromium.launch({ executablePath: exe })
const page = await browser.newPage({ viewport: { width: 1180, height: 1000 } })
await page.goto('http://127.0.0.1:4173/index.html?demo=1&rich=1', { waitUntil: 'networkidle' })
await page.getByText('Validate catalog workflow run').first().click()
await page.waitForTimeout(900)
await page.screenshot({ path: `${out}/rich-blocked.png` })

const blocked = await page.evaluate(() =>
  Array.from(document.querySelectorAll('.mail-html img')).map((img) => ({
    alt: img.alt,
    cls: img.className,
    tracking: img.dataset.tracking ?? '',
    w: Math.round(img.getBoundingClientRect().width),
    h: Math.round(img.getBoundingClientRect().height),
    display: getComputedStyle(img).display,
  })),
)
console.log('拦截态图片:', JSON.stringify(blocked))

const scope = await page.evaluate(() => {
  const mail = document.querySelector('.mail-html')
  const heading = document.querySelector('.mail-html h3')
  const list = document.querySelector('.mail-html ul')
  return {
    mailBg: mail ? getComputedStyle(mail).backgroundColor : 'none',
    bodyBg: getComputedStyle(document.body).backgroundColor,
    h3: heading ? { color: getComputedStyle(heading).color, spacing: getComputedStyle(heading).letterSpacing } : null,
    listStyle: list ? getComputedStyle(list).listStyleType : 'none',
    scopedStyles: Array.from(document.querySelectorAll('style'))
      .map((node) => node.textContent ?? '')
      .filter((text) => text.includes('.mail-html'))
      .map((text) => text.replace(/\s+/g, ' ').slice(0, 120)),
  }
})
console.log('作用域校验:', JSON.stringify(scope, null, 1))

const button = page.getByRole('button', { name: '显示图片' })
if (await button.count()) await button.click()
await page.waitForTimeout(1200)
await page.screenshot({ path: `${out}/rich-loaded.png` })

const after = await page.evaluate(() =>
  Array.from(document.querySelectorAll('.mail-html img')).map((img) => ({
    cls: img.className,
    display: getComputedStyle(img).display,
    w: Math.round(img.getBoundingClientRect().width),
    h: Math.round(img.getBoundingClientRect().height),
  })),
)
console.log('放开态图片:', JSON.stringify(after))

/* ---------------- 对齐上游 flectar/mail：连接设置 ---------------- */

const phaseErrors = []
page.on('console', (message) => {
  if (message.type() === 'error') phaseErrors.push(message.text())
})

// 1) 向导：demo 模式展开「服务器设置」高级面板，断言新增连接字段（登录方式/SMTP 凭据/证书/仅收信）
await page.goto('http://127.0.0.1:4173/index.html?demo=1', { waitUntil: 'networkidle' })
await page.getByText('添加账户', { exact: true }).first().click()
await page.waitForTimeout(300)
await page.getByRole('button', { name: '服务器设置' }).click()
await page.waitForTimeout(300)

const wizardFields = await page.evaluate(() =>
  [
    'wizard-incoming-login',
    'wizard-smtp-login',
    'wizard-smtp-username',
    'wizard-smtp-password',
    'wizard-trusted-cert',
    'wizard-receive-only',
  ].map((name) => [name, Boolean(document.querySelector(`[data-test="${name}"]`))]),
)
const wizardOk = wizardFields.every(([, found]) => found)
console.log(
  '向导高级字段:',
  JSON.stringify({ ok: wizardOk, ...Object.fromEntries(wizardFields.map(([name, found]) => [name, found])) }),
)

// 仅收信：勾选后 SMTP 登录行整块隐藏；再取消勾选还原
await page.evaluate(() => document.querySelector('[data-test="wizard-receive-only"]').click())
await page.waitForTimeout(150)
const smtpHidden = await page.evaluate(() => !document.querySelector('[data-test="wizard-smtp-login"]'))
console.log('仅收信隐藏 SMTP 行:', smtpHidden)
await page.evaluate(() => document.querySelector('[data-test="wizard-receive-only"]').click())

// POP3：收信登录第三项展示 USER-PASS（上游语义）
await page.getByRole('button', { name: 'POP3' }).click()
await page.waitForTimeout(150)
const pop3LoginLabel = await page.evaluate(
  () =>
    document.querySelector('[data-test="wizard-incoming-login"] option[value="login"]')?.textContent?.trim() ?? '',
)
console.log('POP3 登录选项:', pop3LoginLabel)

// 快捷条：常用服务商 chips（类型按钮下方，恒可见，共 6 个）
const chipsCount = await page.evaluate(
  () => document.querySelectorAll('[data-test="wizard-chips"] [data-test^="wizard-chip-"]').length,
)
const chipsOk = chipsCount === 6
console.log('服务商快捷条:', JSON.stringify({ ok: chipsOk, count: chipsCount }))

// POP3 + qq 快捷条 → pop.qq.com 预填（先清空邮箱，隔离域名识别的自动回填）
await page.getByPlaceholder('name@example.com').fill('')
await page.waitForTimeout(150)
await page.evaluate(() => document.querySelector('[data-test="wizard-chip-qq"]').click())
await page.waitForTimeout(250)
const pop3HostAfterChip = await page.evaluate(
  () => document.querySelector('[data-test="wizard-pop3-host"]')?.value ?? '',
)
const chipPop3Ok = pop3HostAfterChip === 'pop.qq.com'
console.log('快捷条 POP3 预填:', JSON.stringify({ ok: chipPop3Ok, pop3Host: pop3HostAfterChip }))

// IMAP + QQ 邮箱地址 → 域名识别卡（QQ 标签 + 本地化指引 + 密码指引）→ 一键填入回填服务器
await page.getByRole('button', { name: 'IMAP / SMTP' }).click()
await page.getByPlaceholder('name@example.com').fill('test@qq.com')
await page.waitForTimeout(350)
const presetCard = await page.evaluate(() => {
  const card = document.querySelector('[data-test="wizard-preset-card"]')
  return {
    card: Boolean(card),
    label: document.querySelector('[data-test="wizard-preset-label"]')?.textContent ?? '',
    hint: card?.textContent ?? '',
    passwordHint: document.querySelector('[data-test="wizard-password-hint"]')?.textContent ?? '',
  }
})
const presetCardOk =
  presetCard.card &&
  presetCard.label.includes('QQ') &&
  presetCard.hint.includes('授权码') &&
  presetCard.passwordHint.includes('授权码')
console.log('域名识别卡:', JSON.stringify(presetCard))
await page.evaluate(() => document.querySelector('[data-test="wizard-preset-fill"]').click())
await page.waitForTimeout(250)
const presetFill = await page.evaluate(() => ({
  imapHost: document.querySelector('input[placeholder="imap.example.com"]')?.value ?? '',
  imapPort: document.querySelectorAll('input[type="number"]')[0]?.value ?? '',
  smtpHost: document.querySelector('input[placeholder="smtp.example.com"]')?.value ?? '',
}))
const presetFillOk =
  presetFill.imapHost === 'imap.qq.com' && presetFill.imapPort === '993' && presetFill.smtpHost === 'smtp.qq.com'
console.log('一键填入:', JSON.stringify({ ok: presetFillOk, ...presetFill }))

await page.keyboard.press('Escape')
await page.waitForTimeout(300)

// 未识别域名：无匹配指引出现 + 自动发现按钮强调（accent 主色）
await page.getByText('添加账户', { exact: true }).first().click()
await page.waitForTimeout(300)
await page.getByPlaceholder('name@example.com').fill('someone@example.invalid')
await page.waitForTimeout(250)
const noMatch = await page.evaluate(() => {
  const hint = document.querySelector('[data-test="wizard-nomatch-hint"]')
  const autodiscover = document.querySelector('[data-test="wizard-autodiscover"]')
  return {
    hint: Boolean(hint),
    text: hint?.textContent ?? '',
    autodiscoverAccent: Boolean(autodiscover?.classList.contains('btn-primary')),
  }
})
const noMatchOk = noMatch.hint && noMatch.text.includes('自动发现') && noMatch.autodiscoverAccent
console.log('无匹配指引:', JSON.stringify(noMatch))
await page.keyboard.press('Escape')
await page.waitForTimeout(300)

// 2) 全局设置 → 同步：网络代理区（demo 走 settings mock，含 proxyPassword 回显）
await page.getByRole('button', { name: '设置' }).click()
await page.waitForTimeout(400)
await page.locator('.dialog .tabs .tab').filter({ hasText: /^同步$/ }).click()
await page.waitForTimeout(300)
const proxyBase = await page.evaluate(() => ({
  section: Boolean(document.querySelector('[data-test="net-proxy-section"]')),
  mode: document.querySelector('[data-test="net-proxy-mode"]')?.value ?? '',
}))
console.log('网络代理区:', JSON.stringify(proxyBase))
await page.selectOption('[data-test="net-proxy-mode"]', 'manual')
await page.waitForTimeout(150)
const proxyManual = await page.evaluate(() =>
  [
    'net-proxy-kind',
    'net-proxy-host',
    'net-proxy-port',
    'net-proxy-user',
    'net-proxy-bypass',
    'net-proxy-password',
    'net-proxy-save',
  ].map((name) => [name, Boolean(document.querySelector(`[data-test="${name}"]`))]),
)
const proxyManualOk = proxyManual.every(([, found]) => found)
await page.evaluate(() => document.querySelector('[data-test="net-proxy-save"]').click())
await page.waitForTimeout(600)
const proxyModeAfterSave = await page.evaluate(
  () => document.querySelector('[data-test="net-proxy-mode"]')?.value ?? '',
)
console.log(
  '网络代理手动字段:',
  JSON.stringify({ ok: proxyManualOk, modeAfterSave: proxyModeAfterSave, ...Object.fromEntries(proxyManual) }),
)

// 3) 账户 tab：服务器设置区（graph 账户隐藏、密码账户展示）+ POP3 的服务器副本保留
await page.locator('.dialog .tabs .tab').filter({ hasText: /^账户$/ }).click()
await page.waitForTimeout(400)
const serverSections = await page.evaluate(() =>
  Array.from(document.querySelectorAll('.account-card'))
    .filter((card) => card.getAttribute('data-test') !== 'profile-section') // Profile 管理区同用 account-card 样式
    .map((card) => ({
      hasServer: Boolean(card.querySelector('[data-test^="acct-server-"]')),
    })),
)
const serverOk =
  serverSections.length === 4 &&
  serverSections.filter((s) => s.hasServer).length === 3 &&
  serverSections[0].hasServer &&
  serverSections[1].hasServer &&
  !serverSections[2].hasServer &&
  serverSections[3].hasServer
console.log('服务器设置区（imap/pop3 展示、graph 隐藏）:', JSON.stringify({ ok: serverOk, cards: serverSections }))

// POP3 账户（第 4 张卡）展开同步面板：keepOnServer 六档 + 纯文本回复 + 1 分钟档
const cards = await page.$$('.account-card')
const pop3Card = cards[3]
const pop3Head = await pop3Card.$('.acct-sync-head')
await pop3Head.click()
await page.waitForTimeout(300)
const pop3Panel = await pop3Card.evaluate((card) => ({
  keepOnServer: Boolean(card.querySelector('[data-test^="acct-keep-on-server-"]')),
  keepChoices: Array.from(card.querySelectorAll('[data-test^="acct-keep-on-server-"] option')).map((o) => o.value),
  oneMinute: Boolean(card.querySelector('option[value="minutes:1"]')),
  plainTextReplies: card.textContent.includes('纯文本回复'),
}))
console.log('POP3 同步面板:', JSON.stringify(pop3Panel))

const phaseOk =
  wizardOk &&
  smtpHidden &&
  pop3LoginLabel === 'USER-PASS' &&
  chipsOk &&
  chipPop3Ok &&
  presetCardOk &&
  presetFillOk &&
  noMatchOk &&
  proxyBase.section &&
  proxyBase.mode === 'system' &&
  proxyManualOk &&
  proxyModeAfterSave === 'manual' &&
  serverOk &&
  pop3Panel.keepOnServer &&
  pop3Panel.keepChoices.length === 6 &&
  pop3Panel.oneMinute &&
  pop3Panel.plainTextReplies
console.log('连接设置对齐:', phaseOk ? 'PASS' : 'FAIL')
if (phaseErrors.length) console.log('阶段控制台错误:', phaseErrors)
if (!phaseOk) process.exitCode = 1

/* ---------------- REVIEW 修复回归：F2 保存回环 / F4 芯片竞态 / F13 仅收信全隐 / F3 账户代理密码 ---------------- */

const reviewErrors = []
page.on('console', (message) => {
  if (message.type() === 'error') reviewErrors.push(message.text())
})

// (1) F2：服务器设置保存回环——改用户名 → 保存（成功 toast）→ 折叠再展开值不丢
const reviewServer = await (async () => {
  const card = page.locator('.account-card').first()
  const head = card.locator('[data-test^="acct-server-"] .acct-sync-head')
  await head.click()
  await page.waitForTimeout(300)
  await page.locator('[data-test="acct-server-username"]').fill('renamed.user@example.com')
  await page.locator('[data-test="acct-server-save"]').click()
  let savedToast = false
  try {
    // waitForFunction 轮询文本：页面里可能有旧 toast 残留，waitForSelector 会提前命中
    await page.waitForFunction(
      () =>
        Array.from(document.querySelectorAll('[data-sonner-toast]')).some((node) =>
          (node.textContent ?? '').includes('服务器设置已保存'),
        ),
      { timeout: 5000 },
    )
    savedToast = true
  } catch {
    savedToast = false
  }
  await page.waitForTimeout(400)
  const keptAfterSave = await page.evaluate(
    () => document.querySelector('[data-test="acct-server-username"]')?.value ?? '',
  )
  // 折叠 → 再展开：后台刷新会整体替换 account 对象，值不得被重置丢掉
  await head.click()
  await page.waitForTimeout(250)
  await head.click()
  await page.waitForTimeout(300)
  const keptAfterReopen = await page.evaluate(
    () => document.querySelector('[data-test="acct-server-username"]')?.value ?? '',
  )
  return { savedToast, keptAfterSave, keptAfterReopen }
})()
const reviewServerOk =
  reviewServer.savedToast &&
  reviewServer.keptAfterSave === 'renamed.user@example.com' &&
  reviewServer.keptAfterReopen === 'renamed.user@example.com'
console.log('F2 服务器保存回环:', JSON.stringify(reviewServer))

// (2) F4：芯片竞态——qq 邮箱自动回填后手改 SMTP，再点 163 芯片，值保持 163 不被旧预设覆盖
await page.keyboard.press('Escape')
await page.waitForTimeout(300)
await page.getByText('添加账户', { exact: true }).first().click()
await page.waitForTimeout(300)
await page.getByRole('button', { name: '服务器设置' }).click()
await page.waitForTimeout(300)
// F4 真正考验守卫：不预先手改（否则点击时 dirty 已为 true、守卫从未被执行）
// ——填 qq 邮箱让识别自动回填 qq 服务器，直接点 163 chip：显式填充置 dirty，
// autofill 不得用旧 matched（qq）覆盖 chip 值。
await page.getByPlaceholder('name@example.com').fill('user@qq.com')
await page.waitForTimeout(400) // 域名识别自动回填 qq 预设
await page.evaluate(() => document.querySelector('[data-test="wizard-chip-163"]').click())
await page.waitForTimeout(400)
const chipRace = await page.evaluate(() => ({
  smtpHost: document.querySelector('[data-test="wizard-smtp-host"]')?.value ?? '',
}))
const chipRaceOk = chipRace.smtpHost === 'smtp.163.com'
console.log('F4 芯片竞态:', JSON.stringify({ ok: chipRaceOk, ...chipRace }))

// (3) F13：仅收信勾选后 SMTP 六项（host/port/security/login/username/password）全部隐藏
await page.evaluate(() => document.querySelector('[data-test="wizard-receive-only"]').click())
await page.waitForTimeout(150)
const smtpAllHidden = await page.evaluate(() =>
  [
    'wizard-smtp-host',
    'wizard-smtp-port',
    'wizard-smtp-security',
    'wizard-smtp-login',
    'wizard-smtp-username',
    'wizard-smtp-password',
  ].every((name) => !document.querySelector(`[data-test="${name}"]`)),
)
console.log('F13 仅收信全隐:', smtpAllHidden)
await page.evaluate(() => document.querySelector('[data-test="wizard-receive-only"]').click())
await page.waitForTimeout(150)
await page.keyboard.press('Escape')
await page.waitForTimeout(300)

// (4) F3：账户级代理密码——失焦保存（toast）→ 输入清空 → 重开折叠区 demo 回显 passwordSaved
await page.getByRole('button', { name: '设置' }).click()
await page.waitForTimeout(400)
await page.locator('.dialog .tabs .tab').filter({ hasText: /^账户$/ }).click()
await page.waitForTimeout(400)
const netPwd = await (async () => {
  const card = page.locator('.account-card').first()
  const fold = card.locator('[data-test="network-fold"]')
  await fold.click()
  await page.waitForTimeout(500)
  // 密码输入只在代理「own」分支渲染：先切 own（触发保存回环），等 passwordSaved 提示出现
  await card.locator('[data-test="network-proxy-use"]').selectOption('own')
  await page.waitForFunction(
    () => Boolean(document.querySelector('[data-test="acct-net-password"]')),
    { timeout: 5000 },
  )
  const input = page.locator('[data-test="acct-net-password"]')
  await input.fill('proxy-secret')
  await input.blur()
  let savedToast = false
  try {
    await page.waitForFunction(
      () =>
        Array.from(document.querySelectorAll('[data-sonner-toast]')).some((node) =>
          (node.textContent ?? '').includes('代理密码已保存'),
        ),
      { timeout: 5000 },
    )
    savedToast = true
  } catch {
    savedToast = false
  }
  await page.waitForTimeout(300)
  const savedHint = await page.evaluate(() =>
    Boolean(document.querySelector('[data-test="acct-net-password-saved"]')),
  )
  const inputCleared =
    (await page.evaluate(() => document.querySelector('[data-test="acct-net-password"]')?.value ?? '')) === ''
  // 重开折叠区：load() 重新拉 demoAccountNetwork，验证 passwordSaved 已持久化
  await fold.click()
  await page.waitForTimeout(250)
  await fold.click()
  await page.waitForTimeout(600)
  const echoAfterReopen = await page.evaluate(() =>
    Boolean(document.querySelector('[data-test="acct-net-password-saved"]')),
  )
  return { savedToast, savedHint, inputCleared, echoAfterReopen }
})()
const netPwdOk =
  netPwd.savedToast && netPwd.savedHint && netPwd.inputCleared && netPwd.echoAfterReopen
console.log('F3 账户代理密码:', JSON.stringify(netPwd))

const reviewOk = reviewServerOk && chipRaceOk && smtpAllHidden && netPwdOk
console.log('REVIEW 修复回归:', reviewOk ? 'PASS' : 'FAIL')
if (reviewErrors.length) console.log('REVIEW 控制台错误:', reviewErrors)
if (!reviewOk) process.exitCode = 1

/* ---------------- W7 宿主集成：语言跟随 / 应用内二次确认 / 附件兜底 ---------------- */

const w7Errors = []
page.on('console', (message) => {
  if (message.type() === 'error') w7Errors.push(message.text())
})

// 拦截原生 confirm：沙箱工作台 iframe（无 allow-modals）里 window.confirm 静默失效，
// 设置页二次确认不得再走原生 dialog
await page.evaluate(() => {
  window.__nativeConfirmCalls = 0
  window.confirm = () => {
    window.__nativeConfirmCalls += 1
    return true
  }
})

// (a) 自动回复：demo 首次启用模拟服务器 {ask} → 应用内确认行出现，而不是原生 confirm
const arCard = page.locator('.account-card').filter({ has: page.locator('[data-test="auto-reply-fold"]') }).first()
await arCard.locator('[data-test="auto-reply-fold"]').click()
await page.waitForTimeout(500)
await arCard.locator('[data-test="auto-reply-enable"]').click()
await page.waitForTimeout(200)
await arCard.locator('[data-test="auto-reply-save"]').click()
await page.waitForTimeout(700)
const askRow = await page.evaluate(() => {
  const row = document.querySelector('[data-test="auto-reply-confirm"]')
  return {
    row: Boolean(row),
    hasQuestion: Boolean(row && (row.textContent ?? '').length > 0),
    continueBtn: Boolean(document.querySelector('[data-test="auto-reply-confirm-continue"]')),
    cancelBtn: Boolean(document.querySelector('[data-test="auto-reply-confirm-cancel"]')),
    native: window.__nativeConfirmCalls,
  }
})
console.log('自动回复应用内确认:', JSON.stringify(askRow))

const askAfter = await page.evaluate(async () => {
  const button = document.querySelector('[data-test="auto-reply-confirm-continue"]')
  if (!button) return { row: false, savedToast: false, native: window.__nativeConfirmCalls, skipped: true }
  button.click()
  await new Promise((resolve) => setTimeout(resolve, 800))
  return {
    row: Boolean(document.querySelector('[data-test="auto-reply-confirm"]')),
    savedToast: Boolean(document.querySelector('[data-sonner-toast]')),
    native: window.__nativeConfirmCalls,
  }
})
console.log('确认后收尾:', JSON.stringify(askAfter))

// (b) 语言选择器：demo settings.locale='host' → 「跟随 DBX」默认选中，document.lang 取宿主兜底 zh-CN
await page.locator('.dialog .tabs .tab').filter({ hasText: /^通用$/ }).click()
await page.waitForTimeout(300)
const localeInfo = await page.evaluate(() => {
  const select = document.querySelector('[data-test="settings-locale"]')
  return {
    present: Boolean(select),
    value: select?.value ?? '',
    hostOptionLabel: select?.querySelector('option[value="host"]')?.textContent ?? '',
    optionCount: select ? select.querySelectorAll('option').length : 0,
    docLang: document.documentElement.lang,
  }
})
console.log('语言跟随宿主:', JSON.stringify(localeInfo))

await page.selectOption('[data-test="settings-locale"]', 'en')
await page.waitForTimeout(400)
const localeEn = await page.evaluate(() => ({
  value: document.querySelector('[data-test="settings-locale"]')?.value ?? '',
  docLang: document.documentElement.lang,
}))
// F15(d)：语言持久化——关设置再开，仍保持 en（demo settings 落盘）
// 注意：切到 en 后按钮文案变 "Settings"，用 locale 无关的 .workspace-pill 重开
await page.keyboard.press('Escape')
await page.waitForTimeout(300)
await page.locator('.workspace-pill').click()
await page.waitForTimeout(400)
const localePersisted = await page.evaluate(() => ({
  value: document.querySelector('[data-test="settings-locale"]')?.value ?? '',
  docLang: document.documentElement.lang,
}))
await page.selectOption('[data-test="settings-locale"]', 'host')
await page.waitForTimeout(400)
const localeBackHost = await page.evaluate(() => ({
  value: document.querySelector('[data-test="settings-locale"]')?.value ?? '',
  docLang: document.documentElement.lang,
}))
console.log('语言切换:', JSON.stringify({ localeEn, localePersisted, localeBackHost }))

// (c) 附件保存兜底：demo 无宿主 saveFile → 仍走 DirPicker + 后端写盘（零回归）
await page.keyboard.press('Escape')
await page.waitForTimeout(300)
await page.getByText('数据中台二期验收材料').first().click()
await page.waitForTimeout(900)
await page.locator('.attach').first().click()
await page.waitForTimeout(700)
const dirPicker = await page.evaluate(() => ({
  dialog: Boolean(document.querySelector('.dialog')),
  title: document.querySelector('.dialog-title')?.textContent ?? '',
  native: window.__nativeConfirmCalls,
}))
console.log('附件保存兜底(DirPicker):', JSON.stringify(dirPicker))
await page.keyboard.press('Escape')
await page.waitForTimeout(200)

const w7Ok =
  askRow.row &&
  askRow.hasQuestion &&
  askRow.continueBtn &&
  askRow.cancelBtn &&
  askRow.native === 0 &&
  askAfter.row === false &&
  askAfter.savedToast &&
  askAfter.native === 0 &&
  localeInfo.present &&
  localeInfo.value === 'host' &&
  localeInfo.hostOptionLabel === '跟随 DBX' &&
  localeInfo.optionCount === 8 &&
  localeInfo.docLang === 'zh-CN' &&
  localeEn.value === 'en' &&
  localeEn.docLang === 'en' &&
  localePersisted.value === 'en' &&
  localePersisted.docLang === 'en' &&
  localeBackHost.value === 'host' &&
  localeBackHost.docLang === 'zh-CN' &&
  dirPicker.dialog &&
  dirPicker.title === '选择目录' &&
  dirPicker.native === 0
console.log('W7 宿主集成:', w7Ok ? 'PASS' : 'FAIL')
if (w7Errors.length) console.log('W7 控制台错误:', w7Errors)
if (!w7Ok) process.exitCode = 1

/* ===== UX/HARM 增补断言：UX-4 归档关标签 / UX-5 1180px / UX-6 附件反馈 /
 * UX-8 主题在外观 / UX-1 关闭确认 / HARM-2 草稿 KV / HARM-3 manifest 七语 ===== */

const uxErrors = []
page.on('console', (message) => {
  if (message.type() === 'error') uxErrors.push(message.text())
})

// UX-6：附件卡带类型展示（上一阶段的「数据中台」附件还开着：xlsx）
const attachMeta = await page.evaluate(() => {
  const card = document.querySelector('.attach')
  return { sizeText: card?.querySelector('.attach-size')?.textContent ?? '' }
})
const ux6Ok = attachMeta.sizeText.includes('·')
console.log('UX-6 附件卡大小+类型:', JSON.stringify({ ok: ux6Ok, ...attachMeta }))
if (!ux6Ok) process.exitCode = 1

// UX-4：归档后顶部会话标签自动关闭（数据中台是单消息会话，整会话归档）
const tabCountBefore = await page.evaluate(() => document.querySelectorAll('.tab-bar [role="tab"]').length)
await page.keyboard.press('e')
await page.waitForTimeout(700)
const tabCountAfter = await page.evaluate(() => document.querySelectorAll('.tab-bar [role="tab"]').length)
const ux4Ok = tabCountBefore >= 1 && tabCountAfter === tabCountBefore - 1
console.log('UX-4 归档关标签:', JSON.stringify({ ok: ux4Ok, tabCountBefore, tabCountAfter }))
if (!ux4Ok) process.exitCode = 1

// UX-5：1180px 列表头不塌陷——统计不逐字换行、子元素无横向溢出、演示条不与列表头重叠
const ux5 = await page.evaluate(() => {
  const head = document.querySelector('.list-head')
  if (!head) return { found: false }
  const overflowKids = Array.from(head.children)
    .filter((node) => node.scrollWidth > node.clientWidth + 1)
    .map((node) => node.className)
  const metaSpan = head.querySelector('.list-meta > span')
  const metaHeight = metaSpan ? Math.round(metaSpan.getBoundingClientRect().height) : 0
  const strip = document.querySelector('.demo-strip')
  const stripBottom = strip ? Math.round(strip.getBoundingClientRect().bottom) : -1
  const headTop = Math.round(head.getBoundingClientRect().top)
  return {
    found: true,
    overflowKids,
    metaHeight,
    stripOverlaps: stripBottom > headTop,
  }
})
const ux5Ok = ux5.found && ux5.overflowKids.length === 0 && ux5.metaHeight > 0 && ux5.metaHeight <= 22 && !ux5.stripOverlaps
console.log('UX-5 1180px 列表头:', JSON.stringify({ ok: ux5Ok, ...ux5 }))
if (!ux5Ok) process.exitCode = 1

// UX-8：主题三态开关在「外观」tab 顶部，原「通用」位置移除
await page.getByRole('button', { name: '设置' }).click()
await page.waitForTimeout(400)
await page.locator('.dialog .tabs .tab').filter({ hasText: /^外观$/ }).click()
await page.waitForTimeout(300)
const ux8Appearance = await page.evaluate(() => ({
  themeRow: Boolean(document.querySelector('[data-role="appearance-theme"]')),
  segButtons: document.querySelectorAll('[data-test="appearance-theme-seg"] .seg-btn').length,
}))
await page.locator('.dialog .tabs .tab').filter({ hasText: /^通用$/ }).click()
await page.waitForTimeout(300)
const ux8General = await page.evaluate(() => ({
  themeRow: Boolean(document.querySelector('[data-role="appearance-theme"]')),
}))
const ux8Ok = ux8Appearance.themeRow && ux8Appearance.segButtons === 3 && !ux8General.themeRow
console.log('UX-8 主题移位:', JSON.stringify({ ok: ux8Ok, ...ux8Appearance, generalHasTheme: ux8General.themeRow }))
if (!ux8Ok) process.exitCode = 1

// UX-1：服务器区有脏字段时关闭设置对话框（含 Esc）→ 应用内确认；保存按钮 sticky 可见
await page.locator('.dialog .tabs .tab').filter({ hasText: /^账户$/ }).click()
await page.waitForTimeout(400)
await page.locator('.account-card').first().locator('[data-test^="acct-server-"] .acct-sync-head').click()
await page.waitForTimeout(300)
await page.locator('[data-test="acct-server-username"]').fill('ux1-dirty@example.com')
await page.waitForTimeout(200)
const stickySave = await page.evaluate(() => {
  const btn = document.querySelector('[data-test="acct-server-save"]')
  if (!btn) return { present: false }
  const rect = btn.getBoundingClientRect()
  return { present: true, inViewport: rect.top >= 0 && rect.bottom <= window.innerHeight }
})
await page.keyboard.press('Escape')
await page.waitForTimeout(250)
const confirmShown = await page.evaluate(() => ({
  row: Boolean(document.querySelector('[data-test="settings-unsaved-confirm"]')),
  dialogStillOpen: Boolean(document.querySelector('.dialog')),
}))
await page.locator('[data-test="settings-unsaved-stay"]').click()
await page.waitForTimeout(200)
const stayedOpen = await page.evaluate(() => Boolean(document.querySelector('.dialog')))
await page.keyboard.press('Escape')
await page.waitForTimeout(250)
await page.locator('[data-test="settings-unsaved-discard"]').click()
await page.waitForTimeout(300)
const discardedClosed = await page.evaluate(() => !document.querySelector('.dialog'))
// 丢弃后重开：用户名仍是已保存值（脏编辑没有落库）
await page.getByRole('button', { name: '设置' }).click()
await page.waitForTimeout(400)
await page.locator('.dialog .tabs .tab').filter({ hasText: /^账户$/ }).click()
await page.waitForTimeout(400)
await page.locator('.account-card').first().locator('[data-test^="acct-server-"] .acct-sync-head').click()
await page.waitForTimeout(300)
const usernameAfterDiscard = await page.evaluate(
  () => document.querySelector('[data-test="acct-server-username"]')?.value ?? '',
)
const ux1Ok =
  stickySave.present &&
  stickySave.inViewport &&
  confirmShown.row &&
  confirmShown.dialogStillOpen &&
  stayedOpen &&
  discardedClosed &&
  usernameAfterDiscard === 'renamed.user@example.com'
console.log('UX-1 关闭确认+sticky 保存:', JSON.stringify({ ok: ux1Ok, stickySave, confirmShown, stayedOpen, discardedClosed, usernameAfterDiscard }))
if (!ux1Ok) process.exitCode = 1
await page.keyboard.press('Escape')
await page.waitForTimeout(300)

// HARM-2：规则草稿走插件 KV（键名归一 dbx-mail:ruleDraft，旧键惰性迁移，刷新后仍在）
await page.evaluate(() => {
  localStorage.removeItem('dbx-mail:ruleDraft')
  localStorage.setItem(
    'dbx-mail.ruleDraft',
    JSON.stringify({
      rule: {
        id: 0,
        accountId: null,
        name: 'UX2迁移规则',
        enabled: true,
        matchAll: false,
        conditions: [{ field: 'from', op: 'contains', value: 'migration@example.com' }],
        actions: [{ kind: 'archive' }],
        stop: false,
      },
      at: Date.now(),
    }),
  )
})
await page.reload({ waitUntil: 'networkidle' })
const kvState = await page.evaluate(() => ({
  legacyGone: localStorage.getItem('dbx-mail.ruleDraft') === null,
  newKeyPresent: localStorage.getItem('dbx-mail:ruleDraft') !== null,
}))
await page.getByRole('button', { name: '设置' }).click()
await page.waitForTimeout(400)
await page.locator('.dialog .tabs .tab').filter({ hasText: /^规则$/ }).click()
await page.waitForTimeout(400)
const ruleName = await page.evaluate(() => document.querySelector('[data-role="rule-name"]')?.value ?? '')
const harm2Ok = kvState.legacyGone && kvState.newKeyPresent && ruleName === 'UX2迁移规则'
console.log('HARM-2 草稿 KV 迁移+持久:', JSON.stringify({ ok: harm2Ok, ...kvState, ruleName }))
if (!harm2Ok) process.exitCode = 1
await page.keyboard.press('Escape')
await page.waitForTimeout(300)

// HARM-3：manifest 七语键存在（JSON 断言，节点侧直接读文件）
const manifest = JSON.parse(readFileSync(fileURLToPath(new URL('../manifest.json', import.meta.url)), 'utf8'))
const manifestLocales = ['zh-CN', 'zh-TW', 'en', 'es', 'it', 'ja', 'pt-BR']
const manifestOk =
  manifest.name === 'Mail' &&
  manifestLocales.every((code) => {
    const entry = manifest.localizations?.[code]
    return Boolean(
      entry?.name &&
        entry?.description &&
        entry?.contributions?.['io.dbx.mail.workbench']?.label &&
        entry?.contributions?.['io.dbx.mail.workbench']?.description &&
        entry?.contributions?.['io.dbx.mail.mcp']?.description &&
        entry?.contributions?.['io.dbx.mail.connection']?.label,
    )
  })
console.log(
  'HARM-3 manifest 七语:',
  manifestOk ? 'PASS' : `FAIL ${JSON.stringify({ name: manifest.name, keys: Object.keys(manifest.localizations ?? {}) })}`,
)
if (!manifestOk) process.exitCode = 1

// F15(a)：控制台错误权威判定。原先这里的 errors 监听注册在全部阶段之后，
// 一个事件都收不到（死代码）——现在汇总各阶段监听结果，并入最终退出码。
const allConsoleErrors = [...new Set([...phaseErrors, ...reviewErrors, ...w7Errors, ...uxErrors])]
console.log('控制台错误:', allConsoleErrors.length ? allConsoleErrors : '无')
if (allConsoleErrors.length) process.exitCode = 1
await browser.close()

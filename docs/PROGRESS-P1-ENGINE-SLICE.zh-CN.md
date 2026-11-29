# 进度：引擎迁移 P1 / P2 纵切与 core 能力对齐（默认引擎）

日期：2026-11-28
分支：`feat/flectar-engine-p1`
上游：`flectar/mail @ f825d45`（`flectar-mail-core 0.2.29` + 补丁 `jmap-client 0.4.2`）

## 0. 本轮完成

| 工作流 | 交付 | 状态 |
| --- | --- | --- |
| 引擎 vendoring | `vendor/flectar/`（8.8 MB / 461 文件）、`scripts/vendor-flectar.sh`（幂等、`--force`、commit 钉死） | 完成 |
| 侧车接入 | `[workspace]` + path 依赖 + `jmap-client = "=0.4.2"` 补丁；`capabilities/get`、`engine/status` | 完成 |
| P2 纵切 1 | 凭据持久化、事件推送、只读方法路由（6 个）、v1 形状映射 | 完成 |
| P2 纵切 2 | `app/bootstrap`、`mailbox/sync`/`sync/now`、`account/update|remove`、消息头 uid/messageId/size/references | 完成 |
| P2 纵切 3 | `mail/flags`、`mail/move`、`compose/send`、`draft/*`、`outbox/*`、MCP 六工具 | 完成 |
| P2 纵切 4 | 宿主连接建号接 core（`connection/connect|disconnect`、`account/byConnection`、绑定表）、`settings/get|set`、`mail/part`、`account/discover`；legacy 专属导入/导出显式 `-32004` | 完成 |
| P2 纵切 5 | **默认引擎切到 flectar**（`MAIL_ENGINE=legacy` 仅排障/启动失败回退）；Graph 接 core 浏览器授权（`oauthBegin/Status/Cancel` + 授权后 `account/add` 回读）；`sync/status` 接事件进度；向导移除纯后台模式；新增 `engine-check.mjs` | 完成 |
| P2 纵切 6 | 旧库账户/授权迁移（IMAP 密码、Graph refresh token → `OAuthBundle`、`resume_account`）；宿主连接凭据改为内存覆盖层（来源 DBX 连接存储，不落盘）；`engine/migration` 报告 | 完成 |
| P2 纵切 7 | `mail/list` 深分页（core 游标行走，offset 不再在 200 条处断裂）；搜索改时间序分页；`pageSize` 落插件侧 `prefs.json`（重启不回默认）；设置页移除默认引擎下无效的同步范围/首次同步条数控件 | 完成 |
| UI 对齐 | 按 flectar `ui/design-system.slint` 重做设计令牌（语义色/字体层级/圆角/度量）与信息架构：44px 顶栏（Profile + 常驻范围标签 + 会话标签 + 新邮件）、230px 侧栏（写邮件主按钮、彩色文件夹图标、账户头像双行）、390px 列表（折叠/筛选/搜索/刷新工具栏，扁平行：发件人+未读点+附件/回复标记+回复数+时间、主题、摘要+账户）、侧栏文件夹搜索、列表预览行数与头像显隐（接 core `preview_lines`/`show_avatars`）、64px 阅读工具栏（关闭/回复组/存档/删除/垃圾/移动/星标）与圆角消息卡片、右下浮动撰写器、简洁模式全宽表格、暗色全套令牌 | 完成 |
| core 交互补全 | 标签全链路（`label/list|save|delete`、`mail/labels`、按标签筛选、侧栏标签/分类分组、列表与阅读器 chips、右键重命名/删除）；文件夹管理（`mailbox/create|rename|delete`、隐藏/暂停同步接口、侧栏新建与右键菜单）；退订/拉黑（`unsubscribe/offer|run`、`block/*`，阅读器「更多」菜单） | 完成 |
| 列表日期分组 | `Settings.groupMailByDate` 直连 core `group_mail_by_date`；列表按本地日期分节、吸顶标题（今天/昨天/月日），设置里可关闭；七语日期词 | 完成 |
| 文件夹可见性/同步 | `mailbox/list` 默认走 `list_shown_folders`，`includeHidden` 返回全部并附带 `hidden`/`synced`；设置 → 账户内逐文件夹勾选「显示 / 同步」，乐观更新 + core 持久化，隐藏后侧栏即时消失、邮件仍同步 | 完成 |
| 保存的搜索 | `search/saved|save|delete` 接 core `Settings.saved_searches`；侧栏分组、运行即查、以当前查询新建、右键重命名/删除 | 完成 |
| 收件规则 | `rules/list|save|delete|enabled|reorder|matches|run` 接 core `mail_rules`/`save_mail_rule`/`run_mail_rule`；设置 → 规则页：条件（10 字段 × 字段可用比较 × 取反）、动作（移动/标签/已读/星标/归档/垃圾/分类）、全部/任一、命中即停、排序/启停/预览命中/立即运行；动作落 core 待同步队列 | 完成 |
| 账户级设置 | `account/settings|settingsSet` 直连 core `AccountConfig.settings`：历史范围、预下载策略、检查间隔（含 5/15/30/60 分钟）、服务器推送、已发送副本、仅订阅文件夹、新邮件格式、已读回执；设置 → 账户卡片内折叠展开、逐项即存即生效 | 完成 |
| DBX 融合 | UI 状态走 `host.storage`（工作台 opaque origin 下原 localStorage 会抛 SecurityError）；`host.setTitle` 跟随范围/会话；邮件正文外链经 `host.openUrl` → 弹窗 → 剪贴板兜底，不再导航插件自身；manifest 声明 `host.storage`/`host.workbench` | 完成 |
| 前端 IA | 工作区模式、会话标签、搜索操作符、快捷键、事件徽标、Profile/账户色、密度 | 完成 |
| 七语 | zh-CN / zh-TW / en / es / it / ja / pt，各 482 键 | 完成 |
| AGPL 合规 | LICENSE/NOTICE/TPN/README/.dbx-store.json；设置页源码入口 | 完成 |
| 迁移工具 | `tools/migrate`（只读、dry-run JSON 报告、13 测试） | 完成 |

## 1. 验证证据

| 项 | 结果 |
| --- | --- |
| `cargo build --locked` | 通过，无 warning |
| `cargo test --locked` | **137 passed, 0 failed**（含旧库迁移/宿主凭据覆盖层/深分页/界面偏好/规则参数解析） |
| 旧库迁移 | 单测覆盖：IMAP 密码导入并 `resume`、Graph refresh token → `OAuthBundle`、宿主账户跳过、重复执行幂等 |
| 宿主凭据 | 覆盖层单测：新建宿主账户磁盘无副本、复用向导账户保留持久化、disconnect 即丢弃；Dovecot e2e 全链路仍通过 |
| 深分页 | 5 项单测：首页单次取数、跨页游标行走（offset 150/limit 60 = 100+100+10）、越界空页、无 next 提前停、超大 offset 有界 |
| 界面偏好 | 3 项单测：缺文件回默认、pageSize 落盘可重读、上下界与非整数忽略；`settings/set` → `get`/bootstrap 一致 |
| `npm run engine-check` | 默认引擎 **59 项**全部通过（启动/能力表/设置与 pageSize 持久化/分页/OAuth URL 与取消/标签/文件夹/退订/账户设置/保存搜索/收件规则 CRUD 与执行/不支持项显式报错） |
| `npm run typecheck` | 0 错误 |
| core 交互验收 | headless Chromium 新增 18 项全过：标签分组/chips/过滤、退订与拉黑菜单、新建/重命名/删除文件夹、host.storage 水合与写穿、setTitle 上报；`engine-check` 新增 9 项（标签 CRUD/过滤、参数校验） |
| 日期分组验收 | headless 7 项：默认分组、今天标题、sticky、关闭后无标题、重新开启恢复、无 console error |
| 文件夹可见性验收 | headless 11 项：设置内文件夹列表、隐藏/恢复、侧栏即时更新、暂停同步、无 console error；engine-check 新增 3 项（includeHidden/缺 ID） |
| 保存搜索验收 | headless 9 项：分组、运行高亮/过滤、新建、重命名、删除、无 console error；engine-check 新增 6 项（列表/保存/校验/删除） |
| 账户设置验收 | headless 8 项：折叠区、5 个下拉齐全、历史范围/检查间隔/推送修改后跨对话框持久、无 console error；engine-check 新增 3 项参数/未知账户校验 |
| 收件规则验收 | headless 14 项：规则页/演示规则/账户摘要、启停、新建与保存、编辑回填、预览命中数、立即运行反馈、两段删除、首行禁用上移、无 console error；engine-check 新增 9 项（校验/CRUD/开关/预览/执行/排序） |
| UI 对齐验收 | headless Chromium 共 **98 项**全过（九套：八套 UI 对齐 + 收件规则 14 项）：顶栏/常驻标签/写邮件、筛选菜单、侧栏折叠、文件夹搜索与清除、预览行数/头像开关、阅读工具栏（含垃圾/移动菜单）、折叠消息卡、标签返回列表、浮动撰写器位置、无 console error；`render-check` 浅色与 `render-check-dark` 暗色富文本作用域/正文色均通过；640 / 820 / 1024 窄屏无横向溢出 |
| `npm run build` | 1618 modules，单文件 639.5 KB / gzip 186.9 KB |
| `sidecar-check.mjs` | 全部通过 |
| `capabilities/get` legacy | `backend=legacy, name=legacy, mail=[1], features=[imap,smtp,graph]` |
| `capabilities/get` flectar | `backend=flectar, mail=[1,2], 14 features`，engine DB 实际创建 |
| Dovecot 实邮 1（只读） | 建号 → 同步 2 会话 → `mail/thread` → `mail/open`（29 字段） → `mailbox/list`（role 映射）→ 13 事件 |
| Dovecot 实邮 2（纵切 2） | 16 项断言：bootstrap 账户/文件夹/计数/未读徽标 → `sync/now` → 更新 → 重启持久化 → 删除 → 二次删除报错 |
| Dovecot 实邮 3（写链路） | 16 项断言：flags 已读/星标、archive 移动、草稿保存/列表/删除、发件箱、**真实 SMTP 投递（sink 收到 1 封）**、发件箱排空 |
| Dovecot 实邮 4（MCP） | 10 项断言：六工具清单、folder_list(6)、mail_list、mail_read 正文、mail_flag、send dryRun 不入队 |
| Dovecot 实邮 5（宿主连接） | 26 项断言 + 1 SKIP：connect 建号/`hostBound`/byConnection → 同步 2 会话 → 附件 `mail/part` 字节 → bootstrap 连接作用域 → 设置读写与重启持久化 → 幂等重连 → 重启后链接持久化 → disconnect 停自动检查 → 重连复用同一账户 → Graph `-32004` |
| 事件推送 | 一次启动 13 条 `event` 通知（sync/progress 4、sync/status 4、account/state 2、mail/updated 2、network/state 1） |
| 凭据 | `secrets.bin` 68 B AES-GCM 密文 + `secrets.key` 32 B；无系统钥匙串弹窗；重启后账户与缓存仍在 |
| 打包 | release 侧车 13.7 MB、`.dbxp` **7.39 MB**（18 条目，sha256 `638fb633…`），LICENSE(AGPL)/licenses/AGPL-3.0.txt/NOTICE/TPN 均进包 |
| 宿主安装 e2e | 隔离 app-data 安装成功（checksum/兼容性通过、activation sha 一致）；安装后侧车**默认即 flectar**（`engine/status.started=true`），`MAIL_ENGINE=legacy` 回退也能启动；空旧库的迁移报告为四个空列表；**安装包里的侧车再跑 engine-check 59 项全过**（含 pageSize 持久化、深分页与收件规则） |
| 前端 | `npm run typecheck` 0 错误；`npm run build` 639.5 KB / gzip 186.9 KB；headless UI 检查通过（标签/键盘/中键/收件规则，无 console error） |

## 2. 文件地图

```
vendor/flectar/             vendored core + jmap-client + LICENSE + UPSTREAM.md
scripts/vendor-flectar.sh   幂等 vendoring
backend/src/engine/
  mod.rs                    引擎选择 / 启动 / capabilities
  credentials.rs            SecretStore → core CredentialStore
  events.rs                 CoreEvent → event 通知
  convert.rs                core → v1 字段映射
  readonly.rs               account/list|add, mailbox/list, mail/list|thread|open（游标行走分页）
  hostconn.rs               宿主连接建号/断连 + connectionId↔accountId 绑定表
  settings.rs               settings/get|set → core 全局设置 + 界面偏好合并
  prefs.rs                  v1 独有界面偏好（pageSize）持久化
  parts.rs                  mail/part：附件 index → core 附件字节
  migrate.rs                旧库账户/授权 → core（import + 凭据 + resume）
  oauth.rs                  Microsoft 授权桥：start_oauth/reauth_account + 轮询任务
  activity.rs               core 事件 → sync/status 进度快照
  labels.rs                 标签 CRUD + 会话打标签
  folders.rs                文件夹 CRUD / 隐藏 / 暂停同步
  safety.rs                 退订与拉黑（offer → run）
  account_settings.rs       账户级同步/存储设置
  saved_searches.rs         保存的搜索
  rules.rs                  收件规则 CRUD / 开关 / 排序 / 预览 / 执行
scripts/engine-check.mjs    默认引擎冒烟（不设 MAIL_ENGINE）
tools/migrate/              旧库只读报告
src/components/TabBar.tsx   会话标签
src/lib/searchQuery.ts      搜索操作符解析
src/stores/tabs.ts          标签状态（sessionStorage）
src/components/RulesPanel.tsx 设置 → 规则：列表与编辑器
```

## 3. 已知缺口（下一纵切）

1. `contacts/*`、`account/test` 仍走 legacy；`mail/import|export` 显式返回
   `-32004`（不写 legacy 表）。
2. Graph 已由 core 的浏览器授权接管；**纯后台 `client_credentials` 不再提供**
   （上游没有该模式），宿主生命周期里的 Graph 连接返回 `-32004`，需在插件
   向导内授权。旧库遗留 Graph 账户需重新授权一次；`engine/status` 会给出
   `legacyGraphAccounts`/`warning`。
3. 宿主连接凭据在 flectar 模式只驻 core `CredentialStore` 的内存覆盖层（来源
   DBX 连接存储）；新建的宿主账户会删除 add 时落下的持久化副本，disconnect
   即丢弃。disconnect 同时以 `CheckInterval::Manual` 停自动检查，账户/缓存保留。
4. `inReplyTo` 无法从 core 取（并入无序 `message_refs`），回复引用头只能靠 `references` 近似。
5. 文件夹 `total` 是会话数近似（80 个文件夹 / 2s 预算）；`pageSize` 已持久化，
   `syncScope/initialLimit/layout` 只对 legacy 生效，默认引擎回默认值且设置页不再展示。
6. `mail/list` 已按游标行走支持深分页（offset 上限 10000）；`query` 走时间序搜索且仍忽略视图。
7. 写链路语义差异：无 SMTP 时 `compose/send` 立即报错（v1 先入队后失败）；`outbox/list` 不保留 canceled/sent 行；`answered` 被忽略；草稿二次保存不更新 inReplyTo。

## 4. 回滚

- 默认 `flectar`；`MAIL_ENGINE=legacy` 可强制旧实现（排障/回滚）。
- core 启动失败时自动退回 legacy；`engine/status` 暴露 `selected`/`started:false` + `error`。

## 6. 下一阶段：完整对标

差距矩阵与并发批次见 `docs/IMPL_PLAN_FULL_PARITY.zh-CN.md`：
70 项能力（邮件 / 日历 / 联系人 / 文件 / AI / 规则 / 账户 / 外观），
B0 脚手架后按 W1–W4 并行推进。

## 7. B0 并发脚手架（2026-11-28，六路并行完成）

为完整对标批次（`docs/IMPL_PLAN_FULL_PARITY.zh-CN.md`）解锁并行：单文件聚合
拆为按域文件 + 注册表，行为零变化。六个并行工作流各自独占文件集，集成后全量验证。

| 工作流 | 交付 |
| --- | --- |
| A1 i18n | `src/lib/i18n/`：common 126 / mail 90 / compose 52 / settings 141 / rules 73 = 482 键 × 7 语；`calendar/contacts/ai` 占位；index 合并，`t()` 语义逐字未动 |
| A2 样式 | `src/styles/{base,mail,settings}.css`（654/2270/459 行），选择器多重集与原文件相等、494 顶层块零丢失、级联顺序保持；`style.css` 只剩 @import |
| A3 dispatch | `backend/src/dispatch/` 14 文件 79 方法，`route()->Option` 链式分发；legacy 辅助函数 `pub(crate)`；cargo 137、engine-check 59 不变 |
| A4 rpc/demo | `src/lib/rpc/` 11 文件（69 导出函数/32 类型逐一相等）、`src/lib/demo/` 8 文件（64 case 逐一对应） |
| A5 设置页 | `src/components/settings/`：五 tab + AccountCard + shared；SettingsDialog 892→37 行外壳；registry 驱动 |
| A6 外壳 | `view: mail\|calendar\|contacts\|files` 路由 + `MailWorkspace`；reader/list/nav 三个空插槽注册表（空数组 = 零 DOM） |

B0 集成追加（集成者）：W1 批次域预埋空桩——
`engine/{identities,signatures,snippets,snooze,reminders,scheduled,search,server_rules,source}.rs`、
`dispatch/{identity,snooze,search}.rs`（route 均返回 None）、
`i18n/{later,search,appearance,calendar,contacts,ai}.ts` 空域片段并入 index、
`rpc/{identity,later,search,render}.ts` 占位并重导出。

集成验证：`tsc` 0 错、`cargo test` 137、`engine-check` 59、UI 九套 98/98、
build 643.7 KB / gzip 186.9 KB。基线备份：`/tmp/dbx-mail-backups/pre-b0-sources.tgz`
+ stash `817527a`。


## 8. W1 并行批次（B1/B2/B3/B4/B7，五路并行完成）

按 `IMPL_PLAN_FULL_PARITY` 第 3–5 节执行：五个并行工作流各自独占文件集，
聚合文件（engine/dispatch 的 mod、i18n/rpc/demo 的 index、注册表、style.css）
由集成者统一接线；每批 engine-check 断言由集成者合并。

| 批次 | 交付 | Rust 测试 | i18n 键 |
| --- | --- | --- | --- |
| B1 身份/签名/模板 | `identity/*`、`signature/*`、`snippet/*`（11 方法）；设置→账户「身份与签名」「模板」区；撰写器 From 菜单带出身份 Cc/Bcc 与签名、模板插入；集成者补 `compose/send|draft/save` 的 `fromEmail`（逐封 From） | 14 | 41 |
| B2 稍后处理 | `mail/snooze|unsnooze|snoozed|reminderSet|reminderDismiss|reminders|laterCounts`、`outbox/scheduled|reschedule|sendNow|cancelScheduled`；侧栏「已稍后/提醒/已定时」+ 弹层预设 + 面板运维 | 7 | 34 |
| B3 搜索完整化 | `mail/search|searchServer`、`search/savedCounts|moveSaved`；`searchQuery.ts` 上游语法全集（63 黄金用例）+ 结构化 SearchQuery 前后端镜像；服务器续搜 25/页；排序按范围记忆；保存搜索计数与排序（侧栏补丁由集成者应用） | 13 | 38 |
| B4 服务器规则 | `rules/serverStatus|putOnServer|fromMessage|fromThread`；ServerRulesAnswer 三态映射；RulesPanel 服务器规则区（状态徽标/上传/run-before 确认/here 问题标记）；「据此建规则」注册表动作 | 6 | 29 |
| B7 阅读器 | `mail/source`（raw_path 有界读取 2MB 截断）；查找条（mark 高亮/计数）、缩放 50–200%、打印（纯 CSS）、源码视图、附件预览（image/pdf/text）；Esc 分层修复（查找条/源码/预览不再误关会话） | 7 | 18 |

集成接线：demo/index.ts 19 个新 case、Sidebar 保存搜索计数+上移/下移、
`compose/send|draft/save` `fromEmail`、engine-check 合并 5 批断言（59→81）。
演示 fixture 修正：附件 part 按附件表返回（ics/pdf）、btoa 非 Latin1 修复。

W1 验证：`tsc` 0 错、`cargo test` **184**、engine-check **81**（debug+release）、
sidecar 通过、UI 十四套 **158+ 项 0 FAIL**、render-check 浅/暗通过、
build 790.9 KB / gzip 226.2 KB。


## 9. W2 并行批次（B5/B6/B8/B9，四路并行完成）

| 批次 | 交付 | Rust 测试 | i18n 键 |
| --- | --- | --- | --- |
| B5 通知/撤销/回执 | `undo/last\|action`、`notify/list\|dismiss\|read`、`mail/receiptStatus\|readReceipt`；通用撤销条、右上通知中心（聚合/已读/撤回）、阅读器已读回执应答卡、发送前检查（空主题/忘附件确认） | 10 | 37 |
| B6 账户深度/存储 | `account/folderRoles\|folderRoleSet`、`account/network*`、`account/autoReply*`、`storage/stats\|snapshot\|cleanup*`、`account/exportMail\|importPreview\|import`；AccountCard 网络/角色/自动回复折叠区、SyncTab 同步与存储、导入向导（Thunderbird/Apple/Outlook/mbox/备份，两阶段） | 18 | 80 |
| B8 日历 | `calendar/*` 19 方法（三源连接 + Google/Microsoft 授权轮询 + Teams 会议、事件 CRUD、RSVP/邀请卡/加入日历、邀请策略）；顶层日历工作区（月/周/日/议程）+ 编辑器 + 设置区块；阅读器邀请卡（集成者接线） | 7 | 110 |
| B9 联系人 | `contact/*` 17 方法（CardDAV/Google 两段授权、suggest/autocomplete、头像、vCard 两阶段导入导出、冲突合并、学习联系人清理）；联系人顶层工作区 + 撰写器补全 hook（集成者接线） | 11 | 96 |

集成接线：nav 顶层视图入口（日历/联系人）、Reader 邀请卡、Composer 联系人补全、
SettingsTab+registry 日历页、mail store 撤销钩子、demo 分发（feedback/calendar
前缀 + contact/storage/account 共 50 case）、App 域视图外壳（← 返回邮件）、
演示 fixture（邀请邮件线程注入 + B2 稍后 fixture 排除该邮件 + autoReply 默认设置）、
engine-check 合并四批断言（81→115，含空库/账户两类环境的 SKIP 策略）。

W2 验证：`tsc` 0 错、`cargo test` **230**、engine-check **115**（debug+release）、
sidecar 通过、UI 十八套 **213 项 0 FAIL**、render-check 浅/暗通过、
build 1,032 KB / gzip 284 KB。对标矩阵更新：**✅46 / 🟨13 / ❌7 / ⛔4**。


## 10. W3 并行批次（B10/B11/B12，三路并行完成）+ B13 全量审计

| 批次 | 交付 | Rust 测试 | i18n 键 |
| --- | --- | --- | --- |
| B10 AI | `ai/*` 17 方法 + 独立 `translation/*` 6 方法；设置→AI 区块（provider/模型/密钥/隐私/指令/用量）；隐私默认关（`AI_NOT_CONFIGURED`/`AI_PRIVACY_DISABLED` 约定错误）；密钥全走宿主 secret binding；摘要卡/翻译卡经阅读器动作注册表接入；撰写器 AI 菜单（集成者接线） | 19 | 84 |
| B11 文件 | `files/*` 8 方法 + `link/*` 3 方法（能力探测、目录分页、附件搜索、下载/上传、离线 pin、Nextcloud 链接分享；-32006 过大 / -32007 无服务）；顶层文件工作区 + 预览层（复用 B7 语义） | 10 | 53 |
| B12 MCP/Agent | MCP 工具 6→16（只读 5 + 写 5 全部 dryRun 两阶段、readOnlyHint 注记）；`agent/access|accessSet|activity|undo|activityClear`（三开关持久化进 core AgentAccess，哨兵区分未配置/显式关闭）；活动日志含 refused 记录与撤销；manifest 注册 10 新工具 + assistant toolset；存量修复 `db.rs` thread_list LIKE 绑定数 | 15 | 30 |

B13 全量对标审计：73 项能力 **✅52 / 🟨14 / ⛔4**（❌ 清零；⛔=拼写检查/系统级 UI/Flectar Sync/OpenPGP 待决策，均登记降级理由）。协议/README/进度同步；
`cargo test` **274**、engine-check **148**（debug+release）、sidecar **44** ok（含 B12 既有 6 工具零回归）、
UI 二十一套 **277 项 0 FAIL**、render-check 浅/暗通过、tsc 0 错、
build 1,151 KB / gzip 317 KB。

## 11. W4 残差清零波次（并发五批）

目标：IMPL_PLAN §11——把矩阵剩余 🟨 14 项清零。预接线（集成者）：i18n
`acct`/`agent` 片段、`engine::autodiscover`/`engine::mail_extra` 模块注册、
矩阵 A02 勘误（B6 已落地文件夹角色 UI）。

### 11.1 五批交付

| 批 | 矩阵项 | 交付要点 |
| --- | --- | --- |
| W4-A 列表 | M04、M06、R07 | `mail/markAllRead`（core 包裹 + legacy db UPDATE）、`mail/routeTab`、`mail/list` tab 参数（split_id -1/-2）、`thread_item`/消息明细 `highImportance`（明细经 `repo::messages::importance` 实取）；UI：分栏条（全部/重点/其他）、全选（半选态）、标记全部已读（二次确认）、❗徽标、仅重要筛选、行内/右键移栏（legacy 隐藏）；i18n/mail.ts +14 键×7 语；engine-check +9 |
| W4-B 阅读器 | M02、V03、V05、R07读 | 展开集合（多封保持打开）、逐条上下导航 + 焦点高亮、单封收起箭头、默认展开偏好；显示选项面板（远程图片/深色 HTML auto·force·off/字号三档/纯文本优先）持久化 readerPrefs；深色适配浅背景启发式（bgcolor/内联 background 亮度检测）+ 反色滤镜；reader.ts 新片段 20 键×7 语 + readerT() 回退 |
| W4-C 外观 | V01、C02 | engine settings get/set 扩容 themePreset/customTheme(10 色)/interfaceTextSize/showAvatars/groupMailByDate/previewLines；外观页：预设五档即时注 CSS 变量、自定义色板、字号、三开关、消息颜色规则（邮箱→色）；全局外观注入不依赖设置页挂载；撰写器原生 spellcheck 开关（C02 等价：系统词典）；i18n/appearance.ts +36 键×7 语 |
| W4-D 账户 | A01、A09/Y03、A11 | `account/autodiscover`（autoconfig.<domain> + .well-known 双源、手写 XML 提取、imap 优先回退 pop3、8 离线单测，引擎无关）；`account/localMail`（repo::local::ensure 幂等）、`account/createPop3`（add_account_password(Pop3)）；`profile/list|save|delete`（save_mail_profile + assign_account_profile 差量折算，只收已连接账户）；`account/color`（legacy 复用 accounts.update 真支持）；向导五类型 + 自动发现回填；账户卡片色板 + 侧栏圆点；i18n/acct.ts 27 键×7 语；engine-check +17 |
| W4-E MCP | I04 | `agent/config`/`agent/configSet`：20 工具目录逐工具 enabled/requiresApproval（持久化 engine/agent_config.json，沿用 prefs 机制）；门卫：禁用 -32602、需审批未带 approve -32000、拒绝记活动；新工具 mailbox_folders/contact_lookup/draft_send/calendar_delete（mail_send 名已被占，发送草稿定名 draft_send，走 compose::send 封装）；manifest 16→20；权限矩阵 UI + 恢复默认；i18n/agent.ts +12 键×7 语；engine-check +15 |

### 11.2 集成者收尾

- 修复存量 bug：`contact_save` 工具简写 `{name, email}` 丢地址（core 只按
  `details.emails` 值列表落库）→ engine/mcp.rs `normalize_contact_emails`
  回填首选 email，+3 单测。
- V07 补强：阅读器导航/显示选项/收起箭头与列表全选补 aria-label，
  仅重要开关补 aria-pressed（响应式三档断点与 mobile-reader 已由 B7 落地）→ V07 转 ✅。
- 矩阵：🟨 14 → **0**；⛔ 4 → 3（C02 拼写检查以系统词典等价转 ✅；剩
  C12 OpenPGP/GnuPG、M03 独立窗口、Y01 外部同步服务、V06 平台壳）。
  最终 **✅ 65 / 🟨 0 / ⛔ 3 / ❌ 0**（含 A02 勘误）。
- README 特性行同步（账户/界面/AI 工具三行）；协议文档 W4 各批已各自追加。

### 11.3 验证（集成后全量）

| 门 | 结果 |
| --- | --- |
| cargo test | **299 通过 / 0 失败**（基线 274 → +25：W4 各批 22 + contact_save 回归 3） |
| tsc --noEmit | 0 错误 |
| engine-check | **188 ok / 0 FAIL**（基线 148 → +40：A +9、D +17、E +15、余为并行增量） |
| sidecar-check（legacy） | 49 项全部通过（含 W4-E legacy 门卫） |
| UI 套件 | 26 套（check1–26）**TOTAL_OK=319 / FAIL=0**，无 console error |
| render-check | light / dark / folder / scroll 四脚本 exit 0 |
| build | ui/assets/index 1,230.33 kB（gzip 338.96 kB） |

**集成期修复**：W4-C 的 `syncAppearanceFromSettings` 对 `showAvatars` 无条件
入 patch，导致启动期每次 mail store 变化都 persist 一份默认快照，覆盖
host.storage 种子（check4「水合出简洁模式」FAIL）——改为差量比较后收敛。
该修复揭示了镜像持久化的通用约束：**镜像写回必须以「与当前值不同」为前提**。

### 11.4 打包

- 版本 0.1.5 → **0.1.6**（package.json + manifest.json）。
- `release/io.dbx.mail-0.1.6-darwin-arm64.dbxp`：18 条目 9.06 MB，
  sha256 `125a123b14c500df…d07b9243`；dist/ 同步。
- 隔离安装 `shared/host-e2e/install.sh dbx-mail --app-data /private/tmp/dbx-e2e-mail17`
  → 安装成功（signature: Unsigned，哈希一致）；
  **安装后侧车 engine-check 188/188 全部通过**。

## 12. W5 收口波次（并发三批）

目标：IMPL_PLAN §12——清掉 W4 各批遗留深化项，最后一项可闭环 ⛔ 转等价。
预接线（集成者）：pgp 域跨 5 个聚合器接线（dispatch/engine/rpc/demo/i18n）、
`engine::pgp` 探测与 `--with-colons` 密钥解析先行实现（+2 单测）。

### 12.1 三批交付

| 批 | 目标 | 交付要点 |
| --- | --- | --- |
| W5-A Profile 过滤 | A11 完全闭环 | `mail/list`/搜索/`mail/markAllRead` 全支持 `profileId`（core `list_threads_for_accounts` + `search_chronological_page_for_accounts`，空集合提前返回，未知 id 降级不过滤）；侧栏 Profile 切换器（色点/账户数/选中态，ui store 现有字段零改动）；MCP `contact_lookup` 改走 core `suggest_contacts`（互动频率排名、算子剥离，contacts::list 保留为回退）；demo 种子"工作/生活"两 Profile；engine-check +9、check27 17/0 |
| W5-B JMAP 建号 | A01/Y03 完全闭环 | `account/createJmap`（jmapUrl/username/password 校验 -32602、`add_account_password(Jmap)` + secret binding、首次文件夹发现 ≤10s）；向导 JMAP 启用（域名猜 `https://jmap.<domain>/.well-known/jmap`、用户名预填 email、手改永不覆盖）；+7 单测、engine-check +4、check28 14/0 |
| W5-C OpenPGP 桥 | C12 ⛔→✅ 等价 | `pgp/sign`（clear-sign）/`pgp/encrypt`（armor + trust-model always + 多收件人 + 可选签名）/`pgp/decrypt`（verified 由 stderr 推断）；口令通道 Unix `--passphrase-fd 3` 匿名管道（只过内存，Windows fd 0 best-effort 已注明）；撰写器签名/加密菜单（私钥选择、收件人公钥 uid 匹配、口令仅内存）、阅读器解密条（原文/解密双向切换）、设置 PGP 探测区；demo armor 变形模拟 + 加密演示邮件；+6 单测、engine-check +21、check29 19/0 |

### 12.2 验证（集成后全量）

| 门 | 结果 |
| --- | --- |
| cargo test | **317 通过 / 0 失败**（基线 301 → +16：A 3、B 7、C 6；预接线 2） |
| tsc --noEmit | 0 错误 |
| engine-check | **209 ok / 0 FAIL**（基线 188 → +21；需 `DBX_MAIL_SECRET_FILE=1`，见 12.3） |
| sidecar-check（legacy） | 全部通过（修复版本一致性：Cargo.toml 0.1.5 → 0.1.7 与 package/manifest 对齐） |
| UI 套件 | 29 套（check1–29）**TOTAL_OK=368 / FAIL=0** |
| render-check | light / dark / folder / scroll 四脚本 exit 0 |
| build | ui/assets/index 1,258.89 kB（gzip 346.76 kB） |

### 12.3 环境要点

- **engine-check 须加 `DBX_MAIL_SECRET_FILE=1`**：sidecar 重编译后签名变化触发
  macOS 钥匙串权限阻塞（translation/key 用例挂起），换文件密钥库即全绿。
- 矩阵终态：**✅ 66 / 🟨 0 / ⛔ 2 / ❌ 0**（⛔ = M03 独立窗口、Y01 上游同步
  服务；V06 平台壳说明；C12 经 GnuPG 桥等价转 ✅）。

### 12.4 打包

- 版本统一 **0.1.7**（package.json + manifest.json + Cargo.toml）。
- `release/io.dbx.mail-0.1.7-darwin-arm64.dbxp`：18 条目 9.09 MB，
  sha256 `a22d62bf…a9670caf3`；dist/ 同步。
- 隔离安装 `/private/tmp/dbx-e2e-mail18` 成功；**安装后侧车 engine-check
  209/209 全部通过**。
- 遗留登记：本机无 gpg，真签/加解密成功路径由 engine-check「有 gpg」分支
  覆盖，装 gpg 后需按该分支复验一轮；Windows 口令通道 best-effort 已注明。

## 13. UI 走查与实例测试（W5 后收口）

### 13.1 UI 走查（demo 模式截图扫扫，双主题 × 窄屏）

20+ 屏逐屏审阅（截图存 /private/tmp/mail-ui-walk/）：三栏/阅读器/分栏条/
全选态/Profile 下拉/设置九页/日历视图/联系人视图/撰写器+PGP/窄屏 mobile-
reader/深色四屏。

发现并处置：

| # | 发现 | 处置 |
| --- | --- | --- |
| 1 | 账户向导五类型按钮文字溢出重叠（`.field-row` 等宽 grid 撞上悬殊文案，「JMAcrosoft Graph」） | base.css 为 `[data-test="wizard-types"]` 改 flex-wrap 内容自适应；截图复核通过（真机实例测试中抓到的真实缺陷） |
| 2 | AI 自定义指令行被右侧窄栏挤压（英文指令截断） | ai.css 该行改上下布局全宽；截图复核通过 |
| 3 | 深色 HTML 适配加固：反色区强制深底深字（反转后呈深底浅字，避免继承主题色文字被反没）；新增 `hasAuthoredColors` 探测——带作者内联配色的邮件整封反色 | reader-w4.css + Reader.tsx；真实深色路径（设置→通用→深色）复核可读。注：走查初判的「深色正文漆黑」经查是探针直接改 `data-theme` 属性而 store 仍 light 的假象，真实路径 check23 本就覆盖 |
| — | check25「Profile 新建后入列」单次时序 flake | 复跑即过，非回归 |

回归：29 套 demo 套件 368/0、实例套件 12/12、tsc 0、render ×4。

### 13.2 实例测试（真实 sidecar + 真机 UI）

新增 **scripts/ui-instance.mjs**：隔离数据目录拉起真实 sidecar，浏览器
`window.dbxPlugin` shim（invoke → HTTP → stdio JSON-RPC；onEvent → SSE
事件流；storage/copy/setTitle 本地兜底）驱动真实插件 UI——实例级 UI 测试
入口（`node scripts/ui-instance.mjs --port 4175`）。

套件 /private/tmp/mail-ui-check30.mjs，**12/12 全过、0 console error**：

- 真机 `app/info`：版本 0.1.7、隔离 dataDir、macos；
- 真机引导空态（无账户 → 「开始使用邮件」引导页，非 demo 横幅）；
- Agent 真机工具目录 20 项（`agent/config` 真实返回）；
- PGP 真机探测：本机无 GnuPG → `available:false` + optional 降级文案；
- 真机 `settings/get` 可读；
- 向导 QQ 预设：识别「已识别服务商配置 · QQ 邮箱」+ 服务器自动填 imap.qq.com；
- **本地邮件一键建号（真实 core `local_mail_account`）**：toast「已就绪 (#1)」
  + 幂等复调同 id；`account/list` 按 core 语义排除 local 账户（空列表属预期）；
- 同一数据目录复用（重启不丢）。

### 13.3 打包（0.1.8）

- 走查/实测修复合入后重打包：package/manifest/Cargo 三处版本对齐 0.1.8。
- `release/io.dbx.mail-0.1.8-darwin-arm64.dbxp`：9.09 MB，
  sha256 `5bd66673…c2b988b4`；dist/ 同步。
- 隔离安装 `/private/tmp/dbx-e2e-mail19` 成功；**安装后侧车 engine-check
  全部通过**。

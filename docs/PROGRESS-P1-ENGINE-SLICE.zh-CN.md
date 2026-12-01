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
2. Graph 浏览器授权由 core 接管；**纯后台 `client_credentials` 已在默认引擎补上**
   （core 的 `MailProtocol::Graph` + `add_graph_app_account`：宿主连接
   `kind=graph`/`auth_mode=app` 与向导 `account/add` + `clientSecret` 都直接建号，
   不再返回 `-32004`；`auth_mode=browser` 的宿主连接仍 `-32004`，需在插件工作台
   授权）。旧库遗留的浏览器授权 Graph 账户需重新授权一次，旧纯后台账户由迁移
   用旧 secret 重新登记（联网探测失败记入 `engine/migration.failed`，下次启动重试）；
   `engine/status` 会给出 `legacyGraphAccounts`/`warning`。端到端见
   `scripts/graph-app-engine-check.mjs`（`npm run graph-app-check`，需 debug 构建）。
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

## 14. W6 连接设置对齐（后端批，2026-11-29）

目标：对齐上游 flectar/mail 的设置对话框——新建/「服务器设置」编辑统一
落 core `add_account_password`（同邮箱 = 编辑：保留账户 id 与账户自己的
代理，重新连接校验服务器）。仅动后端与文档；`src/`（前端）由并行批次接。

### 14.1 交付

- **新模块 `backend/src/engine/server_edit.rs`**（注册进 `engine/mod.rs`）：
  - 枚举/端口/布尔参数解析（非法值 `-32602` 中文点名参数；`incomingLogin`
    无 `none`，`smtpLogin` 有）；创建路径小助手（smtpUsername/smtpPassword/
    trustedCertificatePem/receiveOnly）。
  - `account/update` 服务器字段补丁 `parse_server_patch`（14 键任一出现即
    走编辑路径；全缺省保持旧行为）+ `overlay`（缺省键保留 `AccountConfig`
    现值 → `AddPasswordAccountArgs`）+ `apply_server_edit`（前置拒绝：本地
    邮件、OAuth/Graph、无主密码 `-32602`）。
  - 密码语义（对齐 core 编辑路径）：主密码缺省回读凭据槽
    `engine:<id>:password`；SMTP 独立密码缺省传 `None`（core 回读
    `SmtpPassword` 槽 = 保留），**空串 = 清除**（core 的 add 无清除语义，
    先删槽位再交 core）；`receiveOnly` 强制 SMTP 一侧清空。
  - +9 单测（缺省保留/覆盖/receiveOnly/smtpUsername 清除语义/枚举与端口
    校验/键触发矩阵）。
- **创建透传**：`readonly.rs` `account/add`（IMAP）与 `autodiscover.rs`
  `createPop3` 接受 `incomingLogin`/`smtpLogin`/`smtpUsername`/`smtpPassword`/
  `trustedCertificatePem`/`receiveOnly`（`createJmap` 按上游语义不加）。
- **`account/update` 服务器编辑**：`write.rs` 解析前置（校验错误先于任何
  core 调用），编辑成功后继续套用展示项映射（displayName/color/间隔/范围/
  签名），单次调用可混改；响应仍 `{account}`（更新后现值）。
- **`account/settings` v1**：视图与 `settingsSet` 新增 `plainTextReplies`
  （与 `messageFormat` 共用 core 存储字段，合成一次
  `set_account_message_format` 写入，两键互不覆盖）。
- **`settings/get|set` v1**：`networkProxy`（mode+manual 形状，core serde
  直出）与只读 `networkProxyPasswordSaved`；`settings/set` 按传入键合并，
  manual 模式不完整 `-32602`；顶层可选 `proxyPassword`（缺省保留 / 空串
  清除 / 非空覆盖）；代理走 core 独立 API（`set_network_settings`），先于
  全局设置生效。`bootstrap` 的 settings 视图同步带代理两键。
- **engine-check +12 / 1 SKIP**（离线安全）：update 三个非法枚举/端口、
  仅 displayName 旧行为、createPop3 两类参数校验、settings 网络代理视图/
  校验/写入回显/密码存清/mode 收敛保留 manual；`plainTextReplies` 视图
  因空库无真实账户按 SKIP（core `list_configs` 过滤 local 账户）。
- **文档**：`PROTOCOL_MAIL_V2` §3.1/§3.7/新增 §3.8（完整语义表：编辑保留
  代理、receiveOnly、smtpPassword 空串清除、proxyPassword 顶层参数）、
  §7 实现现状；`IMPL_PLAN_FULL_PARITY` A01/A04 更正 + 新增 A12
  「服务器设置可编辑」。

### 14.2 验证

| 门 | 结果 |
| --- | --- |
| cargo test | **328 通过 / 0 失败**（基线 317 → +11：server_edit 9、settings 2） |
| cargo check/build | 通过（唯一 warning 为 search.rs 既有 dead_code） |
| engine-check（`DBX_MAIL_SECRET_FILE=1`） | **221 ok / 0 FAIL**（基线 209 → +12，另 1 SKIP：真实账户缺失） |

### 14.3 边界与遗留

- core `list_accounts`/`list_configs` 均排除本地邮件账户，故 `apply_server_edit`
  的本地账户前置拒绝实际由「账户不存在」先兜住（防御性保留，上游 SQL 过滤
  变化时生效）；engine-check 相应按 SKIP 分流。
- 真连路径（建号/编辑时的服务器重校验、`plainTextReplies` 真实账户写入）
  由 UI/真机批次覆盖；前端 `src/` 侧接线由并行批次交付。

## 15. W6-B 代理数据面接线（2026-11-29）

前置结论（宿主契约摸底）：**DBX 宿主没有任何全局代理设置**可继承——
`DesktopSettings` 无网络段、无桥接方法、无代理 env 注入；唯一的
`runtime.proxy` SOCKS5 路由（host ≥0.6.17）是连接级契约，mail 不是
connection-provider，不适用。因此代理以插件自有设置为准（W6 的应用级
`networkProxy`
+ 账户级 `account/network*`），本批把代理真正接上收发链路：

### 15.1 交付

- **新模块 `backend/src/sysproxy.rs`**：macOS `scutil --proxy` 解析器
  （HTTP/HTTPS，SOCKS 项与宿主同策略忽略；ExceptionsList → core
  `Bypass::parse_wildcards`；ExcludeSimpleHostnames → `<local>`），60s TTL
  缓存，env 兜底（`HTTP(S)_PROXY/ALL_PROXY/NO_PROXY`），实现 core
  `SystemProxies` trait；+7 单测。
- **新模块 `backend/src/proxy_state.rs`**：`install()`（幂等
  `set_system_source`，先于 engine 打开即装）、`refresh_with(core,
  credentials)`（读 `network_settings` + keyring 密码重建 `AppProxy`，等值
  跳过）、`proxy_state_refresh(app)`（settings 保存路径挂接）、60s 兜底
  tick、`client_proxy()`（reqwest `Proxy::custom`，逐请求问
  `proxy::http_proxy(Owner::App, url)`，重定向逐跳生效）；+6 单测。
- **TCP/TLS 拨号走代理**：`tls.rs` `connect_plain`/`connect` 改经
  core `proxy::connect_for(Owner::App, scheme, …)`（SOCKS5/HTTP CONNECT/
  SOCKS4a + bypass；直连路由保持既有 20s 超时与 happy-eyeballs）；TLS
  SNI/证书校验仍是逻辑主机名（代理侧 DNS）。`imap.rs` 三处调用点带 scheme。
- **SMTP 走代理**：lettre 执行器密封（拨号硬编码直连），代 `mail_routes`
  命中代理时先经 `tls::connect_plain` 建隧道，再经一次性 127.0.0.1 中继
  交 lettre；TLS 身份仍真实主机名；直连保持原路径。
- **HTTPS 客户端代理化**：`graph.rs`、`main.rs`、`oauth.rs`（token 端点）、
  `autodiscover.rs`（autoconfig 拉取）统一 `.proxy(client_proxy())`；
  `net_guard` 逻辑主机校验不变且仍先于拨号。reqwest 启用 `"socks"`
  feature（0.12/0.13 中为空标记，SOCKS 实现自带）——Cargo.lock 零变化、
  零新依赖。
- **接线点**：`main.rs` 先于 engine 装 SystemProxies + spawn tick；
  `engine/mod.rs::start` core 打开后 `refresh_with` 重放持久化代理；
  `engine/settings.rs` 保存 `networkProxy` 后调 `proxy_state_refresh`
  （core 保存时已自行重连，此处兜系统源缓存）。

### 15.2 验证（集成后全量）

| 门槛 | 结果 |
| --- | --- |
| cargo test | **341 通过 / 0 失败**（W6 后端批 328 → +13：sysproxy 7、proxy_state 6） |
| engine-check（`DBX_MAIL_SECRET_FILE=1`） | 全部通过（W6 新用例 + 存量行为零回归） |
| 语义 | 未配置代理（默认 system、env 空）= 直连，行为与接线前逐字节一致 |

## 16. W6-C 预设库扩容与录入引导（2026-11-29）

目标：降低建号门槛——大厂预设一网打尽、输域名即识别并引导。

### 16.1 交付

- **后端（`accounts.rs` + `model.rs`）**：`ProviderPreset` 新增可选
  `pop3_host/pop3_port/pop3_security/jmap_url`（serde camelCase，空 = 无，
  旧消费者零影响）；预设库 8 → **19 家**：网易拆 163/126/yeah.net（此前
  三域共用一台服务器，126/yeah 实际各自的 host，已纠正）、新增 sina、
  sohu、aliexmail（企业邮无固定域名，`domains` 空仅列表展示）、yandex、
  zoho、fastmail（预置 JMAP 端点）、gmx、proton（Bridge 本地端点 + 专用
  指引）；Gmail SMTP 对齐上游 core（587/starttls → 465/tls）；紧凑构造
  助手 + 良构单测（key 唯一、字段成组、graph 不带服务器）与域名识别
  命中单测；cargo test 343/0。
- **前端（`AccountWizard.tsx` + i18n + demo）**：
  - 常用服务商快捷条（gmail/msgraph/qq/163/icloud/yahoo 六 chip，graph
    chip 切授权、imap/pop3 chip 按当前类型预填）；
  - 域名识别卡（识别标签 + 指引 + 一键填入；graph 预设给「切换到 Graph
    授权」；JMAP 类型回填预设 jmapUrl）；
  - 静默回填 + `serversDirty` 守护（手改不覆盖、换域名重置）；
  - 密码字段按服务商显示指引（19 家 × 7 语言 `presetHint.<key>`，缺键回
    退后端 zh 串）+ 无匹配通用指引；
  - 无匹配引导「自动发现」强调态（服务器全空才出现）；
  - demo 预设镜像全量 19 家；52→24 新 i18n 键全七语。
- **检查**：engine-check +1（19 家与 POP3/JMAP 字段断言，222 ok/0 FAIL）；
  render-check 连接设置 phase +5 断言（快捷条渲染与 POP3 预填、识别卡
  标签+指引、一键填入实值、无匹配指引）。

### 16.2 验证

| 门槛 | 结果 |
| --- | --- |
| cargo test | 343 通过 / 0 失败 |
| engine-check | 222 ok / 0 FAIL |
| render-check 四件套 | 连接设置对齐 PASS，dark/folder/scroll 零回归 |
| 实例走查（真 sidecar） | presets 19 家、快捷条 6、识别卡 + 静默回填 imap.qq.com:993/smtp.qq.com、POP3 pop.qq.com:995，零页面错误 |

## 17. W7 宿主集成（2026-11-29）

目标：从「独立邮件软件」走向「DBX 原生」——交互与设置项接在宿主能力上。
前置为两份审计：宿主桥能力目录（host 0.6.76 / API 1.5.0 逐行核验）与
mail「独立软件式」实现点清单。

### 17.1 采纳宿主能力（全部 capabilities 门控 + optional 降级）

- **manifest**：新增 `host.filesystem` 与 8 条 `host.openUrl:<origin>` 白名单
  （Microsoft 登录/Google 账号/Apple ID/Fastmail/QQ·163 邮箱域，恰为上限）。
- **附件保存走宿主**：新 `src/lib/fileSave.ts`（capabilities.saveFile +
  方法探测 → `saveFile`；取消 = null toast 已取消；拒绝/缺失 → 旧
  DirPicker 流原样保留）。`Reader.saveAttachment` 经 `mail/part` 取字节走
  宿主保存对话框；`FilesPreview` 下载同路径（blob 锚点降级——沙箱 opaque
  origin 下 `<a download>` 本来就被静默拦截）。导出/导入大文件保留后端
  目录流。
- **语言跟随宿主（默认）**：语言选择器新增「跟随 DBX」并设为默认
  （`locale:"host"` 哨兵）；后端全链路贯通——core `language:"system"`
  （跟随系统）↔ v1 `"host"` 双向映射（`convert.rs` + `settings.rs` 写回），
  model 默认值翻为 `"host"`；`subscribeHostEnvironment`（vendored
  `shared/frontend/hostThemeRuntime.ts` 单点）驱动 env 事件实时切换，
  MutationObserver 兜底旧宿主；`documentElement.lang` 同步。实例验证：
  宿主 locale=en → 界面 en、选择器显示跟随 DBX。
- **默认主题预设强调色跟随宿主令牌**：`theme.tokens` 有 `--color-primary`
  系时覆盖 default 预设的 `--primary` 族（hex 校验保证派生色安全），
  其他预设/customTheme 不受影响；主题 env 事件实时重放。
- **OAuth 统一降级链**：6 处裸 `window.open` → `openExternalLink`
  （host.openUrl → window.open → 复制）。
- **工作台关闭清理**：`workbench.onClose`（1.2+ 探测）停自动同步定时器与
  通知中心 60s 轮询。

### 17.2 沙箱修复（宿主 iframe 里本来不工作）

- `window.confirm`（自动回复删除）→ 应用内确认行（`auto-reply-confirm-*`），
  render-check 断言 `window.confirm` 调用数为 0。
- 裸 localStorage（撰写前检查开关、已读回执应答记忆）→
  `createPluginKvStore`（键名不变，惰性迁移旧值）；tabs.ts 保持
  sessionStorage（会话标签本就是 ephemeral，注释说明）。
- 退订 needsBrowser：复制后 toast 增「打开浏览器」动作按钮。

### 17.3 明确不做（证据记录）

- OS 桌面通知：宿主桥无通知 API（`notify` 仅 UI→sidecar 通道）。
- 导出走 saveFile：大文件走后端目录流更合适（内存与进度考量）。
- `workbenchState`：幽灵 API（宿主仓库零命中），兄弟插件已踩坑，不引用。

### 17.4 验证

| 门槛 | 结果 |
| --- | --- |
| cargo test | 344 通过 / 0 失败（+1 locale 哨兵映射单测，1 处旧断言随语义更新） |
| engine-check | 222 ok / 0 FAIL |
| typecheck + build | 通过（vendored hostThemeRuntime 类型修正已镜像回工作区单点） |
| render-check 四件套 | W7 宿主集成 PASS（跟随 DBX 默认、应用内确认、旧保存路径零回归）；dark/folder/scroll 零回归 |
| 实例走查（真引擎） | `settings/get` → `locale:"host"`；宿主语言注入 en → 界面/`lang`/选择器全部跟随；零页面错误 |

---

## 18. W8 评审修复批次（后端，2026-11-29）

评审（adversarial review）批出的 11 项后端问题（B1–B11，编号沿用评审记录）逐条
修复；本批次只动 `backend/**`、`scripts/engine-check.mjs` 与协议文档，
`src/`（前端侧消费 B1/B2/B3）由并行批次负责。

### 18.1 评审发现 → 修复对照

| 发现 | 级别 | 修复 |
| --- | --- | --- |
| AR-1 账户视图不带连接设置，ServerSection 显示错误当前值 | P1 | **B1**：`model::Account` 新增六个可选字段 `protocol` / `incomingLogin` / `smtpLogin` / `smtpUsername` / `trustedCertificatePem` / `receiveOnly`（`serde(default)` + 空值不序列化，legacy/宿主连接账户保持旧形状、旧库字节兼容）；`convert::account_full` 从 `mail_protocol.as_str()` 与 `settings.connection` 回填（登录方式用 core 枚举小写串；`receiveOnly` = config.smtp_host 为空，local 协议按默认 false）。全部 7 处构造点（convert/db/hostconn/mcp/accounts/migrate 测试）补齐；convert 单测断言 login/plain + smtpUsername + 证书 + 空 SMTP 主机三元组进视图 |
| FE-1 后端侧：`account/networkSet` 只在代理分支读 `settings.password`，前端顶层 `password` 被静默丢弃 | P2 | **B2**：`engine/network.rs` 密码指令改为顶层 `password` 优先、`settings.password` 向后兼容（顶层显式 null 也算指令）；只有密码指令、无代理补丁时带当前代理值重放照常保存；`settings` 与顶层 `password` 双缺省仍报 `-32602`。`password_directive` 提为纯函数 + 单测 |
| SEC-002 `oauthStatus` done 载荷携带 refresh_token，前端从不消费 | P2 | **B3**：done 只回 `{status:"done"}`；claim/state 流不动（`account/add` 仍服务端取真值）。协议文档 oauthStatus 行同步 |
| SEC-003 legacy `account/update` 无 provider/authType 一致性检查，graph/oauth2 可被改写成密码账户指向别处 | P2 | **B4**：`accounts.rs::update` 先 `db::account_get`，existing 为 graph / oauth2 / oauth2_app 且补丁改了 provider 或 authType 时拒绝（zh-CN 错误串，legacy 风格）；同类型字段级更新（tenant/clientId/userId/展示项/同步）照常放行。+3 单测（降级拒绝且库不变 / graph 同类放行 / 普通密码账户不设限） |
| AR-3+SEC-007 SMTP 独立密码清除顺序：`let _ = delete` 在 core 编辑前，失败静默 | P2 | **B5**：清除 = 先读旧值 → 删槽（失败则整次保存中止，zh-CN 报错）→ core 编辑；编辑失败时尽力回存旧密码再报错（回存失败 eprintln 告警）。模块文档同步语义 |
| AR-1 附带：ServerSection 无法回显当前值（同 B1 数据面） | — | 与 B1 同一修复（视图字段） |
| SEC-006 环境变量代理可绕过 Direct 模式 | P3 | **B6**：graph.rs / oauth.rs / autodiscover.rs 三处 HTTPS 客户端在 `.proxy(client_proxy())` 前显式 `.no_proxy()`（reqwest 0.12 `no_proxy()` 清空代理列表并关 `auto_sys_proxy`，随后 `.proxy()` 只挂 core 数据面这一条）；留注释说明意图 |
| SEC-008 死代码 `sysproxy::system_proxy_urls` 可能泄凭据进日志 | P3 | **B7**：删除该函数与 `allow(dead_code)` |
| SEC-001 远程图片走代理后 net_guard 的本机解析校验失去权威 | P2 | **B8**：`mail_fetch_image` 客户端移除 `.proxy(client_proxy())` 改为显式 `.no_proxy()`（直连唯一，含环境变量兜底），net_guard 逐跳把关保持权威；过时注释改为真实策略（代理用户与 W6-B 之前一样直连取图）；graph/oauth/autodiscover 保持可代理（目标为固定可信/用户选择） |
| AR-8 proxy_state 并发窗口 + 凭据读取静默 | P3 | **B9**：`refresh_with` 应用后重读一次 `network_settings`，变化则重建重放（一次重试）；凭据读取失败由 `.ok()` 改为 eprintln（按无密码继续，留排查线索）。`build_app_proxy` 提为 async 纯映射函数 |
| AR-7 SMTP 中继任务在 `transport_for` 失败后泄漏（持隧道不放） | P3 | **B10**：`DialPlan` 拆三态 `Direct`/`Relayed`（隧道+监听就绪未派生）/`Live`；send/test 先组装 transport（失败直接丢弃 plan，隧道随关、无任务泄漏），成功后 `start_relay()`，会话结束 `abort()` |
| AR-12 宿主绑定账户「需要密码」报错指路不明 | P3 | **B11**：改措辞「需要密码：请在「服务器设置」的「修改密码」中填入当前密码后保存」 |

### 18.2 验证

| 门槛 | 结果 |
| --- | --- |
| cargo test（backend/） | 350 通过 / 0 失败（+B1 convert 回填单测、B4 三例、B5 清除-回存集成例、B2 password_directive 单测） |
| engine-check（重建后 `DBX_MAIL_SECRET_FILE=1 node scripts/engine-check.mjs`） | 全部通过 / 0 FAIL；新增：mock IMAP/SMTP（明文 `security:none`，Node `net` 实现，够 core 建号校验）建真实账户 → B1 视图回填断言（protocol/incomingLogin/smtpLogin/smtpUsername/receiveOnly）、B2 顶层 password 存/读/清三连 + `account/network` 回读、45 秒超时被拒（mock 账户真正跑通；原「账户深度」段落同款断言因空库长期 SKIP，且其 `.catch((e)=>e)?.code` 写法取不到 `rpc.code`，属潜伏 bug——本批次新例已用 `error?.rpc` 正确取码） |
| 协议文档 | oauthStatus done 不带 refreshToken、networkSet 顶层 password、账户视图可选连接设置回填三条已记入 `docs/PROTOCOL_MAIL_V2.zh-CN.md`（§2 表 + §3.8 W8 补充） |

### 18.3 遗留（有意延后，含理由）

1. **账户级代理在 legacy 回退引擎拨号路径被忽略**：flectar 引擎由 core
   拨号、尊重 proxy_owner；legacy 仅在 core 启动失败时兜底，账户 owner
   贯穿 `sync.rs` 留到下一批次。
2. **System 模式 SOCKS 系统代理不解析**（macOS `scutil SOCKSEnable`）：
   mail scheme 仅环境变量兜底；补齐需按 core Thunderbird 语义增加
   `socks5://` 源，另开任务。
3. **SMTP 中继本地抢占为理论面**：回环 + 临时端口 + 单次 accept，本地同权
   进程无增益面，暂不加握手令牌。

### 18.1 W8 复审窄修复（同日第二轮）

三路复审后的快速复审对修复批次逐项深验：B2/B5/B8/F1/F2/F4/F5/fileSave
门控等确认「正确而非仅存在」，同时发现 2 High + 1 Medium + 1 测试弱点，
已全部修复并补测试：

- **B4 守卫改按「接入种类」比较**：`oauth2_app` 账户的常规编辑不带
  clientSecret，重建时 auth_type 推导成 `oauth2`，按精确值比较会拒绝一切
  字段编辑。现按 OAuth↔密码种类双向比较；+`update_allows_app_only_account_field_edits`。
- **B1 receiveOnly 镜像 core `sends_mail()`**：JMAP/Gmail 恒 false
  （EmailSubmission/Graph 发信，无 SMTP 概念），否则设置页对 JMAP 误标
  仅收信并索要 SMTP 主机；Local 对齐 core 判 true（服务器区本就拒绝编辑，
  展示无实际效果）；+`account_view_jmap_is_never_receive_only`。
- **B10 超时路径不泄漏中继**：外层 timeout 早退绕过了 `plan.abort()`，
  持有隧道的中继任务被 detach。发送/检测两条路径改为先并入结果再 abort。
- **F15 chip 竞态用例强化**：去掉预手改（原来点击时 dirty 已为 true，
  守卫从未被执行、断言空转）——现在直接「qq 邮箱自动回填 → 点 163 chip」，
  守卫真实生效才可通过。
- nit 随行：B5 清除前的槽位读取失败不再静默（中止保存）；回存也失败时
  错误文案明示「SMTP 独立密码需重新填写」。

验证：cargo test **352/0**（+2）、engine-check 全通过、render-check 四件套
全 PASS（强化用例 ok:true）。

### 18.2 收敛结论

两轮评审（三路首轮 + 深验复审）发现的 4 个 P1、9 个 P2、2 个测试弱点与
全部随行 nit 已修复并有回归用例钉住；3 项缓办（legacy 拨号账户代理、
System SOCKS 系统源、SMTP 中继握手令牌）已在 §18 记录理由与触发条件。
复审判定「还需一轮窄修复」的事项清零，本轮收敛。

---

## 19. W9 产品体验与对抗评审修复（后端，2026-11-29）

第二轮对抗评审（K1–K8，另有 K9 文档项）复现证据逐条核验后修复；触及
`backend/**`、`vendor/flectar/**`（一处补丁，见 `UPSTREAM.md`）、
`scripts/engine-check.mjs` 与协议文档。前端只动了发件箱状态标签的 i18n
键与 `OutboxList` 两行 switch（K7 明确允许的窄范围）。

### 19.1 评审发现 → 修复对照

| 发现 | 级别 | 核验与修复 |
| --- | --- | --- |
| K1 「毒行」：`account/localMail` 建的 local 行（email=NULL）与真实账户不能共存——vendor `find_by_mailbox`（`db/repo/accounts.rs:114`）`SELECT id, email FROM accounts` 全表扫描后 `row.get::<_, String>` 读 NULL 报 `Invalid column type`，之后任何 `account/add` / 编辑路径永久失败；该行不在 account/list（core 过滤 `mail_protocol <> 'local'`）也无法删除 | P1 | 核验属实（add 流程唯一 NULL 脆弱点就是 find_by_mailbox；`get`/`get_config`/credential_setup 均带过滤或只读 id）。**vendor 补丁**：`find_by_mailbox` 把 email 读成 `Option<String>`，NULL 永不匹配查找值（邮箱查找语义），注释说明缘由；+vendor 单测 `find_by_mailbox_tolerates_the_local_account_row`（local 行在场 → 查任意地址返回 None、真实账户仍命中）。补丁已记入 `vendor/flectar/UPSTREAM.md`。**插件侧**：`account/remove` 存在性检查按 `local_mail_account()` 兜底，local 行可按 localMail 返回的 id 删除（此前「账户不存在」） |
| K2 local 账户必须 UI 可见 | P1 | 核验属实：core `list_accounts`/`list_account_configs` 过滤 local，上游 app 有 `local_mail_account()`。新增共享助手 `engine::append_local_account`（防重复追加）+ `convert::local_account_view(id)`（displayName「本地邮件」、`protocol:"local"`、服务器/同步字段留空，前端按 protocol=="local" 隐藏服务器编辑）；`account/list` 与 `app/bootstrap` 两个构建点统一注入，`account/list` 形状变化已记协议文档。ServerSection/network 编辑对 local 仍是服务端拒绝（§14 既有行为），回复照旧驱动前端从 account/list 拿账户 |
| K3 `account/update {receiveOnly:false}` 在 smtp host 为空时静默无效（core 由「SMTP host 空」推导仅收信） | P2 | 核验属实（overlay 只在 `Some(true)` 清空，`Some(false)` 原样放行）。`apply_server_edit` 在碰 core 前调 `ensure_receive_only_closeable`：`Some(false)` 且结果 smtp host 为空 → `-32602「需要填写 SMTP 服务器与端口才能关闭「仅收信」」`（与前端 F13 行内校验同一文案）；host 非空照常放行。+单测 4 分支（现值有 host 放行 / 补丁换 host 放行 / 现值空拒绝 / 空白 host 拒绝、补丁给非空 host 放行） |
| K4 add 校验在 LOGIN 后、SELECT 阶段断开时绿灯放行 | P1 | **核验与评审描述不符（评审过时）**：pinned 上游（f825d45）的 `check_imap_smtp` 已在登录后 `imap::select(&mut session, "INBOX")` 并把失败传播（lib.rs:2564-2566），断开即 `imap error: connection lost`——无需 vendor 补丁；POP3 probe 在 CAPA 未宣告时本就发 `unique_ids()`，维持不动。**补的是插件侧可读映射**：`engine::{connection_lost_text, add_error}`（`Imap` 文本含 connection lost / io: 前缀 → 「服务器在登录后断开（打开收件箱失败）：请检查服务器是否正常」），接到 4 个建号入口（account/add、createPop3、createJmap 保持 -32000 与原提示、hostconn 连接失败）与 `apply_server_edit` 的两处保存失败；engine-check 用「登录 OK 即掐断」mock 实证（K5(c)） |
| K5 engine-check 回归扩展 | — | (a) 撤销「add 先于 localMail」的 workaround 注释并重排（localMail 在前）→ 毒行共存断言：add 成功、列表同时含两账户；(b) receiveOnly:true → false 无 host 报 -32602、带 host+port 经 core 重校验成功；(c) `startImapMock({dieAfterLogin})` 变体 → add 报可读错误；(d) add imapPort 65536/-1/"993" 与 createPop3 pop3Port 0 全报 -32602 点名参数；(e) status_for_state 走 Rust 单测，engine-check 不加。未注册方法 SKIP 语义未动 |
| K6 创建路径端口静默钳制（`param_int().clamp(1,65535)`） | P3 | 核验属实（add smtpPort/imapPort、createPop3 smtpPort/pop3Port 四处）。新增 `server_edit::port_param`（与 `opt_port` 同语义：JSON 整数 1-65535，缺省/null 用默认；越界或字符串/小数/布尔 → -32602 点名参数；`param_int` 对字符串本就不解析（回落默认），故字符串「993」按当前容差改为显式拒绝而非接受）替换四处 clamp。+单测 12 例 |
| K7 outbox paused/retrying 被抹成 queued | P3 | **核验与评审描述不符（部分）**：vendored core 的 `scheduled_sends` 只回 `pending`/`inflight`/`failed`/`uncertain`（重试等待=带 error 的 pending 行），`paused`/`retrying` 字符串今天不会到达；仍按评审意图把 `status_for_state` 加上直传臂（上游未来出现即透传，不再落默认臂），`attempts` 保持 0（core 不暴露尝试次数，注释保留）。前端窄改：i18n `outbox.paused`/`outbox.retrying` 七语言（compose.ts）+ `OutboxList.statusLabel` 两行 switch |
| K8 `account/networkSet` own 代理无用户名时密码静默丢弃 | P3 | 核验属实（core 对空 user 不存密码）。`apply_account_network`（代理补丁与纯密码重放共用）在 `Own(manual)` 且 `manual.user` 空白、密码指令为 Set 时 → `-32602「代理未设置用户名时无需密码」`；App/Direct 代理与 Remove/Keep 指令不受影响 |

### 19.2 验证

- `backend`: `cargo check --all-targets`（仅存量 search.rs dead_code 警告）、
  `cargo test` 全绿（含新增 server_edit::port_param_is_strict、
  receive_only_off_requires_a_smtp_host、compose status paused/retrying）、
  `cargo build` 成功。
- `vendor/flectar`: `cargo test -p flectar-mail-core --lib` 全绿
  （65 accounts 项含新 `find_by_mailbox_tolerates_the_local_account_row`）。
- `node scripts/engine-check.mjs`（DBX_MAIL_SECRET_FILE=1）全绿，含 §19.1
  K5 新断言；旧 workaround（mock 账户先于 localMail）已移除。
- 前端仅加 i18n 键与两行 switch，未跑 typecheck（src/ 归并行前端批所有；
  键名与 Record<ComposeKey, string> 七块完整覆盖，键集合以 zh 为准）。

## 20. W10 富 DBX 连接表单（connection-provider，2026-11-30）

DBX 宿主连接管理器里的邮件账户表单从「IMAP/Graph 二选一 + SMTP 必填」扩成
引导式富表单：kind 四值（imap/pop3/jmap/graph）、服务商预填动作、SMTP
可选与独立凭据、复用账户的端点重应用。字段 key 全部向后兼容（旧连接值
原样可读），前端 src/ 未动（表单由宿主按 manifest 渲染）。

### 20.1 交付清单

| 模块 | 变更 |
| --- | --- |
| `manifest.json` | 贡献重写：`kind` 四值 select；新增 `provider` select（19 家预设 + `custom`，`visible_when` imap/pop3/jmap）；新增 `jmap_url`（必填、https:// 提示 Fastmail 端点）；新增 `smtp_username`/`smtp_password`（独立凭据，空=沿用共享）；`smtp_host` 改可选（留空=仅收信）；`username` 不再向 jmap/graph 显示；`password` 覆盖到 jmap；每字段补 description/placeholder（security 文案讲清 TLS/STARTTLS/None 端口语义）；新增 actions `prefill-preset`（`when:"create"`、`requires_valid_form:false`、`timeout_ms:15000`，ssh import-sessions 同款 shape）；贡献级 description 重写为「填邮箱 → 选服务商 → 点预填 → 测试」引导。localizations 七语 × 全部 20 字段 label/description/placeholder/options + 动作文案，全部新增 |
| `backend/src/hostconn.rs` | `Spec` 扩 `kind/jmap_url/smtp_username/smtp_password`；`HostSession` 扩 SMTP 独立凭据（`session_smtp_pair` 供 legacy 发送路径合并回落）；`spec_from_lifecycle` 支持 pop3（host/port 同字段、端口缺省 995、provider/protocol 落 pop3）与 jmap（jmap_url 必填 http(s) 校验、邮箱即用户名、无 SMTP 区），kind 越界显式拒绝；smtp_host 可选；`connection/test` 仅收信跳过发信探测并注明「发信未测试（未配置 SMTP）」、独立凭据参与 SMTP 探测、pop3/jmap 返回引导文案；legacy connect 对 pop3/jmap 明确降级；新增 `connection/action`（`prefill-preset`：显式 provider 按键、custom 按邮箱域名、Graph 预设切 kind、清空式回填 + 覆盖语义）；单测 +7（pop3/jmap spec、SMTP 可选与独立凭据合并、预填四场景、kind/jmap 校验入 incomplete 拒绝集） |
| `backend/src/dispatch/account.rs` | 路由 `connection/action`（引擎无关纯数据，与 `connection/test` 同定位） |
| `backend/src/engine/hostconn.rs` | `account_args` 按 kind 映射 `MailProtocol`（Pop3/Jmap）+ `jmap_url` + `smtp_password`（add 独立位）+ `smtp_username`（连接设置）；复用分支新增 `endpoint_changed` 漂移检测（协议/jmap_url/收发端点/加密/用户名/SMTP 独立用户名），有漂移走 `add_account_password` 同邮箱编辑（server_edit 同款）；宿主来源账户（host-links 命中）编辑后删除重落的持久化密码副本维持「凭据只在内存」，向导复用账户保留；`Slot::SmtpPassword` 进内存覆盖层（空值不动已存值）；Graph 拒绝文案改为「打开邮件工作台完成 Microsoft 登录后重试」；单测 +2（pop3/jmap/独立凭据 args 映射、endpoint_changed 六分支漂移） |
| `backend/src/sync.rs` | `test_account` 第三参 SMTP 独立凭据（None=共享凭据）+ 仅收信跳过发信探测；legacy 投递路径的 `SmtpLogin` 合并宿主会话独立凭据（空值回落） |
| `scripts/manifest-lint.mjs` | 新增：宿主 manifest.rs 校验规则的等价 lint（13 键 deny_unknown、类型枚举、select default∈options、binding/when/variant 枚举、visible_when/required_when 形状与已声明字段引用、七语字段/动作本地化完整性与 options 键核对）。当前 manifest 全绿 |
| `scripts/engine-check.mjs` | W10 断言 +8：prefill custom 域名匹配 QQ（imap.qq.com/993/tls + smtp.qq.com/465/tls + username 预填）、fastmail+jmap→jmap_url、未知动作 -32000、test 无 SMTP（「发信未测试（未配置 SMTP）」）、connect 仅收信成功、byConnection 首端点、端点变更重连后 core 收信端口已更新；`startImapMock` 死亡分支加 `dead` 门、K4 块前移至首个建号验证（vendor 侧 0 文件夹旁路，见 20.3） |
| `docs/PROTOCOL_MAIL_V2.zh-CN.md` | §3 `connection/*` 行更新、`connection/action` 新行、「仍走 legacy」test 条目扩 W10 语义、降级表 +2 行（SMTP 独立凭据、端点重应用）、新增 §3.9「W10 DBX 连接表单」 |

### 20.2 设计决策

- **预填覆盖语义**：点按钮即明确意图，host/port/security/smtp_*/username
  直接回填覆盖（label 与 description 已说明）；预设缺该协议字段时不清空，
  message 引导改用 IMAP/手动填写；Graph 预设返回 `kind:"graph"` 让表单
  展开 Azure 区。
- **fieldValues 契约**：键必须是已声明字段、值过宿主类型校验
  （`binding:port` 必须 1-65535）；预设无发信服务器时 `smtp_host:""` +
  `smtp_port:0` 清空（config number 可为 0），其余清空用空串。
- **SMTP 独立密码不回落主密码**（secret 落点独立于 `password`）；
  「清除」宿主表单表达不了，走插件内服务器设置（协议文档降级表已记）。
- **复用账户端点重应用**：漂移才编辑（同邮箱 = core 语义「保留 id 与
  账户代理，重新连接校验」），无漂移维持轻刷。宿主来源账户编辑后
  forget 持久化副本，向导复用账户保留（编辑已把持久化副本更新为宿主
  当前值，断开仍可用，账户不失联）。
- **legacy 引擎**：pop3/jmap 的 spec 解析两种引擎共用（单测覆盖），
  legacy connect/test 给出「需要默认引擎」的明确降级，不硬闯 IMAP 栈。

### 20.3 验证

- `backend`: `cargo test` 全绿（361 项，含 W10 新增 9 项）；`cargo build` 成功。
- `node scripts/manifest-lint.mjs` 全绿（13 键/枚举/条件引用/七语完整性）。
- `node scripts/engine-check.mjs`（DBX_MAIL_SECRET_FILE=1）全绿（含 W10 新
  8 断言）。
- **存量竞态与重排（K4）**：复验发现 W9 的 K4「登录后断开」存在顺序
  敏感的存量问题，且根因在 vendor：进程内已有过一次建号/编辑验证后，
  死亡端点的后续 `add_account_password` 可**绕过 SELECT 检查绿灯放行**
  （复现脚本实证：建出 0 文件夹账户——正是 K5(a) 当年修掉的回归形态，
  未改动 HEAD 的 engine-check 也会复现，与本批无关；vendor/flectar 超
  出本批所有权，建议 vendor 侧跟进）。插件侧处置：`startImapMock` 死亡
  分支加 `dead` 门（登录 OK 后一律不应答，防 mock 侧竞态），并把 K4
  块**前移到 W8 建号之前**——保持进程内第一个建号验证，语义与参数
  不变，重排后连续 3 次全绿。

## 21. W11：服务商预制即免填服务器（连接表单字段隐藏 + 后端派生）

### 21.1 问题

W10 把连接表单扩到四协议 + 19 家预制，但「选厂商」只是给
`prefill-preset` 动作提供输入：服务器字段仍全部可见、仍需点按钮或手填。
用户实测反馈：**选了厂商没有默认填充，预制就不该再手填，应该隐藏**。

### 21.2 方案（后端权威派生 + 表单条件隐藏）

- **后端派生（权威）**：`hostconn::spec_from_lifecycle` 新增预制分支——
  `provider` 为具体厂商 key（非空、非 `custom`）时，收信主机/端口/加密、
  SMTP 主机/端口/加密、登录名（= 完整邮箱）全部由
  `accounts::preset_by_key`（新增）取预制决定，**忽略**宿主表单里同名
  config 的旧值/默认值；独立 SMTP 凭据强制置空（回落账户凭据）。
  Manual（`custom`）路径语义完全不变（runtime 端点优先、端口按协议兜底）。
  `connection/test`、legacy `connection/connect`、引擎
  `engine/hostconn.rs::connect` 三处共用同一解析，一次改动双引擎生效。
- **预制缺协议的引导**：Graph 预制 + IMAP/POP3/JMAP → 明确提示切到
  Graph 类型在插件内授权；无 POP3（Fastmail/Yahoo/iCloud/Proton）→
  提示改 IMAP 或 Manual；无公开 JMAP（除 Fastmail）→ 提示改 IMAP/Manual；
  未知 provider key → 提示从列表选或选 Manual。
- **表单隐藏（体验）**：`host`/`port`/`security`/`username`/`smtp_username`/
  `smtp_password`/`smtp_host`/`smtp_port`/`smtp_security` 的 `visible_when`
  改为 `all_of(kind ∈ {imap,pop3}, provider == custom)`；`jmap_url` 改为
  `all_of(kind == jmap, provider == custom)`。预制模式下表单只剩
  名称/类型/邮箱地址/服务商/密码，`保存并连接` 直接可用。
  宿主语义已核实：隐藏字段不参与必填校验（`ConnectionDialog.vue`
  `pluginVisible && pluginRequired`），编辑旧连接时字段值读取带
  `field.default` 回退，不会被误隐藏。
- **文案**：contribution 描述、provider 字段描述、`prefill-preset` 动作
  （改名「自动填入服务器/Autofill servers」，说明仅 Manual 有用）七语重写，
  `en` 语言包镜像顶层文案。
- **保留 prefill 动作**：Manual 模式下按邮箱域名猜服务商仍有用；预制模式
  下服务器自动配置，该按钮无副作用（值相同）。

### 21.3 验证

- `backend`: `cargo test` **364 项全绿**（新增 4 项：预制派生 imap/pop3/jmap、
  缺协议与未知 key 的可操作报错、预制模式忽略手填旧值 + Manual 不受影响）。
- `npm run typecheck`、`npm run engine-check` 全绿；`manifest-lint` 全绿
  （组合条件形状 + 引用字段 + 七语完整性）。
- **宿主真实求值器**：用 `host/apps/desktop/src/lib/plugins/
  pluginFieldConditions.ts`（tsx 直跑）对 manifest 断言 14 项全过：
  imap/gmail 与 pop3/qq 服务器字段全隐藏、必填只剩 email/password、
  jmap/fastmail 隐藏 jmap_url、Manual 全可见且必填、graph 隐藏 provider
  与服务器区。
- **宿主真机（隔离 app-data）**：`shared/host-e2e/install.sh dbx-mail
  --reinstall` + `launch.sh`，新建连接 → 插件 → 邮箱账户：新文案渲染、
  Manual 模式服务器字段全可见、服务商下拉 19 项、切到 Gmail 后
  **收信服务器/端口/加密/登录用户名/SMTP 区全部消失**，只剩「邮箱密码 /
  授权码」，保存按钮可用。
- e2e 环境注记：测试 bundle 的 `CFBundleShortVersionString` 需与宿主
  checkout 对齐（0.6.76），否则 `>=0.6.59` 兼容门拦截安装；bundle 外壳
  被外部清理后按 `host/target/debug/dbx` + Info.plist 重建即可。
  宿主 headless 下拉在后台键盘操作下「选中后浮层不自动收起」是宿主
  webview 组件的既有行为，不影响选中值与本插件逻辑。

### 21.4 未做 / 后续

- 版本未升（仍 0.1.15）；下一版发 v0.1.16 时随正式发布带出。
- 预制模式下「仅收信」不可选（预制一律带官方 SMTP）；需要仅收信请选
  Manual 并留空 SMTP——文案已写明。

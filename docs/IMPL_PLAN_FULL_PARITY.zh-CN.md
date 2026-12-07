# 实施计划：完整对标 flectar/mail（差距矩阵与并发批次）

日期：2026-12-07（上游同步）
分支基线：`upgrade/flectar-1977d5f`
上游：`flectar/mail @ 1977d5f28ce660934e279de92c9eedd1c15e0322`（与 `vendor/flectar/UPSTREAM.md` 一致；上一批基线是 `9d738e3`，再往前的 `f62d700…` 在上游不存在，已更正）
核心：`flectar-mail-core 0.2.29`（+ 补丁 `jmap-client 0.4.2`）

对标证据：

- 上游 `docs/features.md`（1280 行，41 个特性章节）
- 上游 `ui/`：40 个顶层 `.slint`、`ui/components/` 与会话/日历/联系人/文件视图
- 上游翻译模板：2992 个 msgid
- vendored core：`lib.rs` 205 条公共方法（204 唯一）+ 116 条模块级公共方法，覆盖 `sender_identities` / `signatures` / `server_rules` / `calendar` / `carddav` / `sieve` / `files` / `links` / `agents` / `translate`

本文是「完整对标」的唯一差距与批次来源；完成定义沿用仓库四件套
（单测 + smoke + 清单/进度 + 七语）。

---

## 0. 目标与判定标准

### 0.1 目标

功能面完整对标上游，而不是「能收发邮件」：

1. 上游有 UI 入口 + core 有 API 的能力，插件必须提供协议与 UI。
2. 上游只有平台特有能力（托盘、无边框、自动更新、移动端）时，用 DBX/Web
   等价物替代；没有等价物则明确标注 ⛔ 并写用户可见降级。
3. 所有新方法走 `<域>/<动作>` + camelCase；legacy 下统一 `-32004`。
4. 每个批次独立可验证、可回滚、可并行；共享文件在 B0 拆开。

### 0.2 状态图例

| 标记 | 含义 |
| --- | --- |
| ✅ | 已有且行为完整 |
| 🟨 | 有数据/入口但缺语义、缺视图或缺完整交互 |
| ❌ | 缺失 |
| ⛔ | 上游为平台特有能力或外部服务，插件不做（必须有等价替代或降级说明） |

### 0.3 明确不做

| 项 | 理由 |
| --- | --- |
| 修改 `host/` 子模块 | 仓库红线；宿主能力按 optional 降级 |
| 新增插件 | 工作区决策；能力全部进 `dbx-mail` |
| 复制 Slint/Blitz 原生渲染器 | Web 侧用 DOMPurify + 受控样式逼近；差异登记 |
| Flectar Mail Sync（端到端设备同步服务） | 上游自营云服务；插件不接第三方账号体系，改用 DBX/本机备份 |
| 托盘常驻、无边框窗口、应用图标、默认邮件应用、自动更新 | 宿主进程能力，插件 iframe 内不可实现 |
| Android/iOS 专属行为（后台通知、系统扫码） | DBX 桌面/web 运行形态 |

---

## 1. 现状基线（已核验）

| 域 | 已有 | 证据 |
| --- | --- | --- |
| 引擎 | 默认 flectar，legacy 仅排障；凭据、事件、迁移、OAuth 桥 | `backend/src/engine/`，137 单测 |
| 邮件 | 会话列表/阅读/附件下载/标记/移动/归档/垃圾/草稿/发件箱/撤销发送 | `readonly.rs`、`write.rs`、`compose.rs` |
| 标签 | CRUD、打标签、列表/阅读器 chips、按标签筛选 | `labels.rs`、`Sidebar.tsx`、`Reader.tsx` |
| 文件夹 | CRUD、隐藏、暂停同步、`includeHidden` | `folders.rs`、设置账户卡片 |
| 规则 | 应用内规则 CRUD/启停/排序/预览/立即运行 | `rules.rs`、`RulesPanel.tsx` |
| 安全 | 退订三态、拉黑/取消/黑名单 | `safety.rs` |
| 搜索 | 本地全文 + `from:/to:/subject:/in:/has:/is:` 子集；保存搜索 | `searchQuery.ts`、`saved_searches.rs` |
| 设置 | 通用/账户/规则/同步/关于；七语 482 键 | `SettingsDialog.tsx`、`i18n.ts` |
| DBX | workbench、storage、title、events、openUrl、connection provider、MCP 6 工具 | `manifest.json`、`src/lib/workbench.ts`、`mcp.rs` |
| 质量 | cargo 137、engine-check 59、UI 98、sidecar、隔离安装 | `docs/PROGRESS-P1-ENGINE-SLICE.zh-CN.md` |

当前明确未覆盖（能力表已声明但无实现的：`identity`、`sieve`）：日历、联系人 UI、文件视图、AI、发送身份/别名、命名签名、
自动抄送、Snooze、回复提醒、模板/快速回复、服务器规则/Sieve、自动回复、
通知中心、通用撤销、已读回执应答、重要度、附件预览、消息源码、通用导入导出、
代理/超时、文件夹角色 UI、本地邮件/POP3。

---

## 2. 差距矩阵（完整对标清单）

### 2.1 会话与列表

| ID | 能力 | 上游证据 | core API | 现状 | 差距 | 批次 |
| --- | --- | --- | --- | --- | --- | --- |
| M01 | 会话线程聚合、按时间展开 | features.md `Conversation threads` | `list_threads` / `get_thread` | ✅ | — | — |
| M02 | 多封保持打开、逐条导航、关闭箭头 | 同上 | `get_thread` | ✅ 展开集合 + 逐条导航 + 单封收起箭头（W4-B） | — | — |
| M03 | 会话标签 / 独立会话窗口 | `ui/app.slint` tabs | — | ✅ 标签；⛔ 独立窗口 | 窗口不做 | — |
| M04 | 分栏收件箱（重要/其他/自定义分类） | features.md `Tabs` | `route_thread_to_tab` / 自动分类 | ✅ 列表顶部分栏条（全部/重点/其他）+ 移栏菜单（拖拽以菜单等价，W4-A） | — | — |
| M05 | 最新/最早排序、每个列表记忆 | features.md | `row_time` / `oldest_first_lists` / `set_list_order` | ✅ | — | B3 |
| M06 | 批量选择、全选、标记全部已读 | features.md | `mark_all_read` | ✅ 全选（半选态）+ `mail/markAllRead` 服务端全部已读（W4-A） | — | — |
| M07 | 无限滚动/分页 | features.md | 游标分页 | ✅ | — | — |
| M08 | 会话内查找、缩放、打印、消息源码 | `ui/reader-ui.slint`、`message-source.slint` | `get_body` | ✅ | — | B7 |

### 2.2 搜索

| ID | 能力 | 上游证据 | core API | 现状 | 差距 | 批次 |
| --- | --- | --- | --- | --- | --- | --- |
| S01 | 全文/短语/前缀匹配 | features.md `Search` | `search*` | ✅ | — | B3 |
| S02 | 完整操作符：`filename:` `body:` `in:anywhere` `after/before` `newer_than/older_than` `larger/smaller` | 同上 | `search` | ✅ | — | B3 |
| S03 | `OR`、括号、负号 | 同上 | `search` | ✅ | — | B3 |
| S04 | 服务器搜索、每账户 25 条、继续搜索 | 同上 | `search_server` | ✅ | — | B3 |
| S05 | 搜索提示、保存搜索计数/排序 | `saved-searches.slint` | `saved_search_counts` / `move_saved_search` | ✅ | — | B3 |

### 2.3 账户、身份与签名

| ID | 能力 | 上游证据 | core API | 现状 | 差距 | 批次 |
| --- | --- | --- | --- | --- | --- | --- |
| A01 | 账户发现/预设/高级服务器设置 | features.md `Server settings` | `account/autodiscover`（autoconfig 双源） | ✅ 自动发现 + POP3 高级字段 + 五类型向导（W4-D）；向导高级项（登录方式/SMTP 独立账号密码/自签名证书/只收不发）随 `account/add`·`createPop3` 对齐（W6）；预设库扩容 19 家（网易三域拆分/新浪/搜狐/阿里企业邮/Yandex/Zoho/Fastmail·JMAP/GMX/Proton·Bridge）+ POP3·JMAP 服务器字段 + 向导录入引导（快捷条/域名识别卡/授权码指引，W6-C） | — | — |
| A02 | 文件夹角色/特殊文件夹映射 | `folder-roles.slint` | `account_folder_roles` / `set_account_folder_role` | ✅ 设置账户卡片内逐文件夹角色（B6 已落地，B13 审计漏更） | — | — |
| A03 | 订阅文件夹/仅同步订阅 | features.md | `subscribed_folders_only` | ✅ | — | — |
| A04 | 服务器超时、代理、证书 | `network.slint` | `set_account_server_timeout` | ✅（B6）；W6 补齐：账户证书随 `account/update` 可编辑、应用级代理入 `settings/get\|set`（`networkProxy`）；代理数据面接线：TCP/TLS 拨号经 core `connect_for`（SOCKS5/HTTP CONNECT + bypass）、HTTPS 客户端统一 `client_proxy`、系统源 scutil+env（W6-B） | — | B6/W6/W6-B |
| A05 | 发送身份/别名、默认身份、From 菜单（≤1000） | features.md `Sender addresses` | `list_sender_identities` / `save_sender_identity` / `set_default_sender_identity` | ✅ | — | B1 |
| A06 | 每身份自动 Cc/Bcc（账户 + 身份 + provider） | features.md `Automatic Cc and Bcc` | `SenderIdentity` / `copies_for` | ✅ | — | B1 |
| A07 | 命名签名、新建/回复默认、撰写器选择、富文本签名 | `email-templates.slint`、features.md `Signatures` | `Signature` 模型 | ✅ | — | B1 |
| A08 | 自动回复（休假） | `auto-replies.slint` | `auto_reply` / `set_auto_reply` / `check_auto_reply` | ✅ |  —  | B6 |
| A09 | 本地邮件 / POP3 | `local-mail.slint`、features.md | `local_mail_account` / `add_account_password(Pop3)` | ✅ 向导一键本地邮件 + POP3 建号（W4-D） | — | — |
| A10 | OAuth 应用凭据 | features.md `Sign-in settings` | `set_oauth_apps` | ✅ | — | — |
| A11 | Profile/账户颜色/账户徽标 | features.md `Profiles` | `profile/list|save|delete` / `set_account_color` | ✅ Profile 管理面 + 账户颜色 + 侧栏圆点徽标（W4-D；列表按 Profile 过滤待后续） | — | — |
| A12 | 服务器设置可编辑（设置对话框保存即重校验） | features.md `Server settings` | `add_account_password`（同邮箱 = 编辑：保留 id/代理，重连校验） | ✅ `account/update` 服务器字段（主机/端口/安全/登录/密码/证书/只收不发，W6；OAuth/本地账户拒绝） | — | W6 |

### 2.4 撰写、发送与提醒

| ID | 能力 | 上游证据 | core API | 现状 | 差距 | 批次 |
| --- | --- | --- | --- | --- | --- | --- |
| C01 | 富文本、引用、列表、链接、签名 | features.md `Text formatting` | `queue_send` | ✅ | — | — |
| C02 | 拼写检查 | features.md `Spell check` | — | ✅ 等价：撰写器原生 spellcheck + 开关（系统词典，W4-C） | — | — |
| C03 | 模板/快速回复（snippets） | `email-templates.slint` | `list_snippets` / `save_snippet` / `use_snippet` | ✅ | — | B1 |
| C04 | 联系人自动补全 | `composer-contact-menu.slint` | `suggest_contacts` | ✅ |  —  | B9 |
| C05 | 发送前检查（空主题/附件提醒/收件人确认） | features.md `Before sending` | — | ✅ |  —  | B5 |
| C06 | 撤销发送 | features.md `Undo send` | `cancel_send` | ✅ | — | — |
| C07 | 通用撤销（归档/移动/删除/标签） | features.md `Undo` | `undo_last` / `undo_actions` | ✅ |  —  | B5 |
| C08 | Snooze / Unsnooze / Snoozed 视图 | features.md `Snooze`、`FolderRole::Snoozed` | `perform_action`（`wake_at` + Snooze/Unsnooze） | ✅ | — | B2 |
| C09 | 定时发送：Scheduled 视图、改期、取消、接管 | features.md `Send later` | `scheduled_sends` / `reschedule_send` / `send_now` | ✅ | — | B2 |
| C10 | 回复提醒 | features.md `Reply reminders` | `set_reply_reminder` / `dismiss_reply_reminder` | ✅ | — | B2 |
| C11 | 附件预览（PDF/图片/文本/文档） | `document-preview.slint`、`file-type-icon.slint` | `get_attachment` | ✅ | — | B7 |
| C12 | OpenPGP 签名/加密 | features.md `Signatures and OpenPGP` | `pgp/status|keys|sign|encrypt|decrypt`（GnuPG 桥） | ✅ 等价：GnuPG 子进程 inline PGP（签名/加密/解密 + 密钥管理），未安装时能力探测降级（W5-C） | — | — |

### 2.5 规则、安全与回执

| ID | 能力 | 上游证据 | core API | 现状 | 差距 | 批次 |
| --- | --- | --- | --- | --- | --- | --- |
| R01 | 退订三态 | features.md `Unsubscribing` | `unsubscribe_*` | ✅ | — | — |
| R02 | 拉黑/取消/黑名单 | features.md `Blocking senders` | `block_*` | ✅ | — | — |
| R03 | 应用内规则 CRUD/启停/排序/运行 | features.md `Rules` | `mail_rules` 等 | ✅ | — | — |
| R04 | 服务器规则/Sieve：状态、上传、run-before | `ui/rules.slint` notices | `server_rules` / `put_rules_on_server` | ✅ | — | B4 |
| R05 | 规则问题诊断、从邮件/会话建规则 | 同上 | `rule_from_message` / `rule_from_thread` | ✅ | — | B4 |
| R06 | 已读回执：请求、应答、展示 | `read-receipts.slint`、features.md | `answer_read_receipt` | ✅ |  —  | B5 |
| R07 | 重要度（Importance） | features.md `Importance` | `ThreadSummary.high_importance` / `repo::messages::importance` | ✅ 列表徽标+仅重要筛选、阅读器徽标、消息明细 `highImportance`（W4-A/B） | — | — |

### 2.6 日历

> 旧库有日历/邀请的演示数据与表结构，但没有协议、同步连接或视图；下列均按「缺失」计。


| ID | 能力 | 上游证据 | core API | 现状 | 差距 | 批次 |
| --- | --- | --- | --- | --- | --- | --- |
| K01 | 日历连接：Google / Microsoft / CalDAV | `account-calendars.slint` | `connect_google_calendar` / `connect_microsoft_calendar` / `list_calendar_connections` | ✅ |  —  | B8 |
| K02 | 月/周/日/议程视图、事件 CRUD、重复、时区、冲突 | `calendar.slint` / `calendar-agenda.slint` | `list_events` / `create_event` / `update_event` / `delete_event` | ✅ |  —  | B8 |
| K03 | 邀请卡、RSVP、更新/取消、会议链接 | `invitation.slint`、features.md | `rsvp_event` + 邮件约会解析 | ✅ |  —  | B8 |
| K04 | 日历设置：启用/颜色/默认/邀请策略 | `invitation-settings.slint` | `set_calendar_enabled` / `set_calendar_color` / `set_default_calendar` | ✅ |  —  | B8 |

### 2.7 联系人

| ID | 能力 | 上游证据 | core API | 现状 | 差距 | 批次 |
| --- | --- | --- | --- | --- | --- | --- |
| P01 | CardDAV / Google Contacts 同步 | `contacts-view.slint`、features.md | `connect_google_contacts` / CardDAV | ✅ |  —  | B9 |
| P02 | 联系人列表/详情/头像/冲突合并 | `contacts-view.slint` | `list_contacts` / `contact_photo` / `resolve_contact_conflict` | ✅ |  —  | B9 |
| P03 | 撰写自动补全、联系人菜单 | `composer-contact-menu.slint` | `suggest_contacts` | ✅ |  —  | B9 |
| P04 | vCard 2.1/3.0/4.0 导入/导出/预览 | `contact-import.slint` | `preview_contact_import` / `import_contacts` / `export_contacts` | ✅ |  —  | B9 |

### 2.8 文件

| ID | 能力 | 上游证据 | core API | 现状 | 差距 | 批次 |
| --- | --- | --- | --- | --- | --- | --- |
| F01 | JMAP/WebDAV 文件浏览、附件搜索、离线文件 | `views/files-view.slint`、features.md | 待确认（JMAP/WebDAV 模块） | ✅ |  —  | B11 |
| F02 | PDF/图片/文本预览 | `document-preview.slint` | `get_attachment` | ✅ |  —  | B7/B11 |
| F03 | 链接/云盘服务、按链接分享 | `link-services.slint` | `link_services` / `share_by_link` | ✅ |  —  | B11 |

### 2.9 AI

| ID | 能力 | 上游证据 | core API | 现状 | 差距 | 批次 |
| --- | --- | --- | --- | --- | --- | --- |
| I01 | 摘要、翻译 | `ai-summary.slint` / `translation.slint` | `ai_summarize` / 翻译接口 | ✅ |  —  | B10 |
| I02 | 快速回复、草稿、改写、回答、签名、语音学习 | `ai.slint` | `ai_quick_replies` / `ai_draft` / `ai_rewrite` / `ai_answer` / `ai_signature` / `ai_learn_voice` | ✅ |  —  | B10 |
| I03 | 模型/密钥/用量/设置 | `ai.slint` | `ai_status` / `set_ai_key` / `ai_settings` / `ai_list_models` / `ai_usage_stats` | ✅ |  —  | B10 |
| I04 | AI agent 访问：工具面、权限、活动、撤销 | `agent-access.slint` | `agent/config` + 20 工具门卫 | ✅ 20 工具 + 逐工具启用/审批权限模型 + 活动撤销（W4-E） | — | — |

### 2.10 同步、存储与网络

| ID | 能力 | 上游证据 | core API | 现状 | 差距 | 批次 |
| --- | --- | --- | --- | --- | --- | --- |
| Y01 | 设备端到端同步 | features.md `Flectar Mail Sync` | — | ⛔ 外部服务 | 用 DBX 备份/导出替代 | 决策 |
| Y02 | 数据库快照、导出账户邮件、存储统计 | `storage`/`backups` | `create_database_snapshot` / `export_account_mail` | ✅ |  —  | B6 |
| Y03 | IMAP/JMAP/POP3 同步深度、IDLE/推送 | features.md `Checking for mail` | core 同步器 | ✅ IMAP/JMAP/POP3 建号与同步已接（W4-D；IDLE 推送随 core 同步器） | — | — |
| Y04 | 导入账户/邮件（Thunderbird/Apple/Outlook） | features.md `Importing` | `import_account_configs` | ✅ |  —  | B6 |
| Y05 | 代理/证书/超时 | `network.slint` | `set_account_server_timeout` | ✅ |  —  | B6 |

### 2.11 外观、渲染与平台

| ID | 能力 | 上游证据 | core API | 现状 | 差距 | 批次 |
| --- | --- | --- | --- | --- | --- | --- |
| V01 | 主题/强调色/字体大小/消息颜色 | `theme-editor.slint`、`message-colors.slint` | `settings/get|set`（themePreset/customTheme/interfaceTextSize） | ✅ 主题预设/自定义 10 色板/字号三档/消息颜色规则（W4-C） | — | — |
| V02 | 密度、预览行数、头像、日期分组 | features.md `Appearance` | `set_group_mail_by_date` 等 | ✅ | — | — |
| V03 | HTML 渲染保真、深色 HTML、链接处理 | features.md `HTML rendering` | `get_body` + 浅背景启发式 | ✅ 深色适配 auto/force/off（浅背景检测+反色滤镜）（W4-B） | — | — |
| V04 | 远程图片/跟踪像素策略 | features.md | `get_body` | ✅ | — | — |
| V05 | 渲染器设置、消息源码 | `renderer-settings.slint` / `message-source.slint` | `get_body` | ✅ 阅读器显示选项面板（远程图片/深色适配/字号/纯文本，W4-B）+ 消息源码（B7） | — | — |
| V06 | 托盘/无边框/应用图标/默认邮件应用/更新 | 多个平台 slint | — | ⛔ | 明确不做 | — |
| V07 | 小屏/响应式/快捷键/无障碍 | features.md `Smaller screens` | — | ✅ 820/980/1180 响应式 + mobile-reader（B7）、图标按钮 aria-label/aria-pressed（W4 集成）；快捷键见快捷键面板 | — | — |

---

## 3. 并发批次总览

### 3.1 波次

| 波次 | 批次 | 可并行度 |
| --- | --- | --- |
| W0（串行） | **B0 并发脚手架** | 1 个集成分支，必须先合并 |
| W1（4 路并行） | **B1 身份/签名/模板/自动抄送**、**B2 Snooze/定时/回复提醒**、**B3 搜索完整化**、**B4 服务器规则/重要度** | 后端模块与 UI 插槽互不重叠 |
| W1（可并行） | **B7 阅读/渲染/外观/无障碍** | 只改 `reader/`、`styles/`、`settings/Appearance` |
| W2（4 路并行） | **B5 通知/撤销/回执/发送前检查**、**B6 账户深度/自动回复/存储/导入**、**B8 日历**、**B9 联系人** | B9 依赖 B1 已合并；B5 独占 App shell |
| W3（3 路并行） | **B10 AI**、**B11 文件视图**、**B12 MCP/Agent 完整化** | B12 依赖各域协议稳定 |
| W4 | **B13 全量对标审计 + 发布** | 串行 |

依赖图：

```
B0 ─┬─ B1 ── B9
    ├─ B2
    ├─ B3
    ├─ B4
    ├─ B7
    ├─ B6
    ├─ B5
    ├─ B8
    └───────── B10
               B11
               B12 ── B13
```

### 3.2 规模与优先级

| 批次 | 规模 | 优先级 | 用户价值 |
| --- | --- | --- | --- |
| B0 | M | P0 | 解锁并行，零功能变化 |
| B1 | M | P0 | 发件身份、签名、模板是日常刚需 |
| B2 | M | P0 | Snooze/提醒/定时是上游核心差异化 |
| B3 | M | P0 | 搜索决定大邮箱可用性 |
| B4 | M | P1 | 服务器规则决定关闭应用后仍生效 |
| B5 | M | P1 | 通知/撤销/回执补齐邮件闭环 |
| B6 | L | P1 | 账户深度与数据可迁移 |
| B7 | M | P1 | 阅读体验与视觉对齐 |
| B8 | L | P0（完整对标） | 上游三大主域之一 |
| B9 | L | P0（完整对标） | 撰写/日历都依赖联系人 |
| B10 | M | P2 | AI 增值，需 provider 决策 |
| B11 | L | P2 | 文件是独立产品面，可后置 |
| B12 | M | P1 | Agent/DBX 差异化 |
| B13 | S | P0 | 对标闭环与发布 |

---

## 4. 批次详情

### B0 并发脚手架（串行，先做）

**目标**：把当前「单文件聚合」拆成可并行的注册式结构，行为零变化。

范围：

1. 前端 i18n 拆分：`src/lib/i18n/{common,mail,settings,calendar,contacts,rules,ai}.ts`
   + `index.ts` 合并；`DictKey` 仍由 zh 推导，缺失键 typecheck 失败。
2. 样式拆分：`src/styles/{base,mail,settings,calendar,contacts,rules,ai}.css`，
   `style.css` 只做 `@import`；各批次只改自己的文件。
3. 设置页拆分：`src/components/settings/{GeneralTab,AccountsTab,RulesTab,SyncTab,AboutTab}.tsx`
   + `registry.ts`；`SettingsDialog` 只渲染注册表。
4. 侧栏/导航插槽：`src/components/nav/registry.ts`，日历/联系人/文件各自
   注册入口；`Sidebar` 不再逐域硬编码。
5. 阅读器/列表动作插槽：`src/components/reader/actions.ts`、
   `src/components/list/actions.ts`；Snooze、提醒、AI、撤销等通过注册表加按钮。
6. 顶层视图路由：`useUI.view: 'mail'|'calendar'|'contacts'|'files'`，
   `App` 只做路由；各域自带页面组件。
7. 后端 dispatch 拆分：`backend/src/dispatch/{mail,account,rules,calendar,contacts,ai}.rs`，
   `main.rs` 只保留初始化与 `dispatch()` 委派；每批只改自己的模块。
8. 后端模块声明约定：`engine/mod.rs` 为集成文件，由集成分支在波次末统一加
   `pub mod`，批次内不抢改。
9. `rpc.ts` 拆分：`src/lib/rpc/{common,mail,account,rules,calendar,contacts,ai}.ts`
   + `index.ts` 重导出；`demo.ts` 同域拆分。
10. 能力表扩展：`capabilities/get` 增加 `domains` 与每域 `version`，UI 据此隐藏入口。

**验收**：无行为变化；cargo 137、engine-check 59、UI 98 全过；bundle 体积
波动 <2%；协议文档补「注册表/能力位」说明。

**禁止**：在 B0 里顺手做功能；只做结构搬迁。

---

### B1 身份、签名、模板、自动抄送（W1）

**目标**：一封信可以从任意已验证地址发出，并按身份带签名与固定抄送。

协议：

| 方法 | 参数 | 返回 |
| --- | --- | --- |
| `identity/list` | `{accountId}` | `{items: SenderIdentity[]}` |
| `identity/save` | `{accountId, identity}` | `{identity}` |
| `identity/delete` | `{accountId, email}` | `{deleted}` |
| `identity/default` | `{accountId, email}` | `{ok}` |
| `signature/list` / `save` / `delete` | `{accountId, id?, name, body, isDefaultNew, isDefaultReply}` | `{items}` / `{signature}` / `{deleted}` |
| `snippet/list` / `save` / `delete` | `{id?, name, body}` | `{items}` / `{snippet}` / `{deleted}` |

后端：`engine/identities.rs`（`list_sender_identities` / `refresh_sender_identities` /
`save_sender_identity` / `remove_sender_identity` / `set_default_sender_identity` /
`set_automatic_copies` / `manual_identity_policy`）、
`engine/signatures.rs`（`save_signature` / `delete_signature` /
`set_signature_defaults`；列表从账户配置读取）、`engine/snippets.rs`
（`list_snippets` / `save_snippet` / `delete_snippet` / `use_snippet`）。

前端：

- 设置 → 账户 → 「身份与签名」：身份列表、默认身份、每身份 Cc/Bcc、签名
  列表与默认（新邮件/回复）、富文本签名编辑。
- 撰写器 From 菜单切换身份；自动带出该身份的 Cc/Bcc 与签名；切换身份时替换
  默认抄送但保留用户已输入地址。
- 模板：撰写器工具栏「插入模板」、设置内模板管理（增删改）。

测试：身份 CRUD/默认唯一/越权地址拒绝；抄送去重；签名默认选择；模板插入；
engine-check 8 项；Playwright 10 项；七语 7 键组。

验收：`From` 菜单列出账户 + 全部身份；切换后 Cc/Bcc/签名正确；重启后保留。

---

### B2 Snooze、定时发送完善、回复提醒（W1）

协议：

| 方法 | 参数 | 返回 |
| --- | --- | --- |
| `mail/snooze` | `{threadIds, wakeAt}` | `{ok, actionIds}` |
| `mail/unsnooze` | `{threadIds}` | `{ok, actionIds}` |
| `mail/snoozed` | `{limit?, offset?}` | `{items, offset, limit}` |
| `outbox/scheduled` | `{}` | `{items}` |
| `outbox/reschedule` | `{id, sendAt}` | `{ok}` |
| `outbox/sendNow` | `{id}` | `{ok}` |
| `mail/reminderSet` | `{threadId, at, note?}` | `{ok}` |
| `mail/reminderDismiss` | `{threadId}` | `{ok}` |
| `mail/reminders` | `{}` | `{items}` |

后端：`engine/snooze.rs`（`perform_action` 的 `ActionKind::Snooze/Unsnooze` +
`ActionParams.wake_at`；列表走 `list_threads(View::Snoozed)`，标题为 `ThreadSummary.snoozed_until`）、
`engine/reminders.rs`（`set_reply_reminder` / `dismiss_reply_reminder`）、
`write.rs` 补 `scheduled_sends` / `cancel_scheduled_send` / `reschedule_send` /
`send_now`（`View::Scheduled` 作为入口）。

前端：列表/阅读器菜单「稍后处理」预设（今天晚些、明天、下周、周末、自定义）；
侧栏「已稍后」「提醒」「已定时」三个视图；阅读器「提醒我」；发件箱内改期/立即发送。

测试：Snooze 后从收件箱消失、到期回顶、Unsnooze 即回；定时改期与取消；
提醒到期标记；engine-check 10 项；Playwright 12 项。

验收：时间语义以本地时区展示，core 存 UTC 毫秒；失败不谎称成功。

---

### B3 搜索完整化（W1）

协议：

| 方法 | 参数 | 返回 |
| --- | --- | --- |
| `mail/search` | `{query, accountId?, limit?, offset?}` | `{items, total, nextOffset}` |
| `mail/searchServer` | `{query, accountIds, cursor?}` | `{items, cursor?, done}` |
| `search/savedCounts` | `{}` | `{counts: Record<string, number>}` |
| `search/moveSaved` | `{id, position}` | `{ok}` |

后端：`engine/search.rs` 包装 `search_chronological_page` / `search_server` /
`saved_search_counts`；解析器仍在前端（`searchQuery.ts`），服务端只收结构化
`SearchQuery`，避免两套语法。

前端：`searchQuery.ts` 扩展到完整语法（短语、`OR`、括号、负号、`filename:`、
`body:`、`in:anywhere`、日期/大小相对量）；搜索框提示面板；结果末尾
「在服务器继续搜索」与「继续」；列表排序菜单（最新/最早，按范围记忆）。

测试：解析器 40 条黄金用例；查询构造 12 条；服务器搜索分页 3 条；
engine-check 6 项；Playwright 8 项。

验收：`from:ana OR from:ben -has:attachment after:2026/01/31 larger:5M`
可正确解析并返回；关闭应用后重开排序保持。

---

### B4 服务器规则/Sieve、重要度、从邮件建规则（W1）

协议：

| 方法 | 参数 | 返回 |
| --- | --- | --- |
| `rules/serverStatus` | `{accountId?}` | `{items: ServerRules[]}` |
| `rules/putOnServer` | `{accountId, rules?}` | `{state, onServer, here}` |
| `rules/fromMessage` | `{messageId}` | `{rule}` |
| `rules/fromThread` | `{threadId}` | `{rule}` |
| （无新方法） | `compose/send` 增 `importance`；列表项增 `highImportance` | — |

后端：`engine/server_rules.rs`（`server_rules()` / `put_rules_on_server(account, ServerRulesAnswer)`；
`ServerRulesState::{Unavailable,Runs,Others,RunBefore,Edited,Failed}` 与
`RuleHereWhy` 原样透出）、
`engine/rules.rs` 增补 `rule_from_message` / `rule_from_thread`；重要度仅做读侧投影
（`ThreadItem.highImportance`）与发信参数（`compose/send.importance`）。

前端：设置 → 规则顶部「服务器规则」区（每账户状态、App 内/服务器运行说明、
「放到服务器」按钮、冲突/失败原因）；规则行「有问题」标记；阅读器/列表右键
「据此建规则」；重要度标记与筛选。

测试：server_rules 状态映射；上传失败回滚；rule_from_* 形状；重要度往返；
engine-check 8 项；Playwright 8 项。

验收：服务器不支持时明确显示「仅在应用内运行」，不上传、不报假成功。

---

### B5 通知中心、通用撤销、已读回执、发送前检查（W2）

协议：

| 方法 | 参数 | 返回 |
| --- | --- | --- |
| `undo/last` | `{}` | `{ok, undone}` |
| `undo/action` | `{actionId}` | `{ok}` |
| `mail/readReceipt` | `{messageId, answer: 'send'|'decline'}` | `{ok}` |
| `notify/list` | `{since?}` | `{items}` |
| `notify/dismiss` | `{ids}` | `{ok}` |

后端：`engine/undo.rs`（`undo_last` / `undo_actions`）、`readonly.rs` 补
`answer_read_receipt(message, ReceiptAnswer)`、`engine/notifications.rs`
（`recover_notification_deliveries` / `dispatch_notifications` / `stale_notifications` /
`shown_notifications` / `notifications_withdrawn` / `prune_notifications`）。

前端：全局撤销条（归档/移动/删除/标签后 10 秒）；应用内通知中心（右上铃铛，
聚合未读）；阅读器已读回执应答卡；发送前检查（空主题、疑似忘附件、收件人为空）。

测试：撤销各动作；回执只应答一次；通知去重/撤回；发送前检查开关；engine-check
10 项；Playwright 12 项。

验收：所有破坏性操作均可撤销；通知不重复、不残留。

---

### B6 账户深度、自动回复、存储、导入（W2）

协议：

| 方法 | 参数 | 返回 |
| --- | --- | --- |
| `account/folderRoles` | `{accountId}` | `{items}` |
| `account/folderRoleSet` | `{mailboxId, role}` | `{ok}` |
| `account/network` | `{accountId, timeout?, proxy?}` | `{settings}` |
| `account/autoReply` | `{accountId}` | `{settings}` |
| `account/autoReplySet` | `{accountId, settings}` | `{settings}` |
| `storage/stats` | `{}` | `{bytes, byAccount}` |
| `storage/snapshot` | `{dir?}` | `{path, bytes}` |
| `account/exportMail` | `{accountId, dir?}` | `{path, bytes}` |
| `account/import` | `{source, path}` | `{preview}` + `{ok}` 两阶段 |

后端：`engine/account_settings.rs` 扩展；`engine/auto_reply.rs`（`auto_reply` /
`auto_replies` / `check_auto_reply` / `set_auto_reply`）；`engine/network.rs`
（`network_settings` / `set_network_settings` / `account_network` /
`set_account_network` / `check_network`）；`engine/storage.rs`
（`create_database_snapshot` / `export_account_mail` / `empty_old_mail` /
`set_folder_cleanup`）；`engine/import.rs`（`import_account_configs`）。

前端：设置 → 账户「文件夹角色」「网络」「自动回复」；设置 → 存储页（占用、
快照、导出）；导入向导（Thunderbird/Apple Mail/Outlook/通用 mbox）。

测试：角色映射只允许合法角色；自动回复时间窗/去重；快照可恢复；导入预览
不写库；engine-check 12 项；Playwright 10 项。

验收：自动回复在服务端能力可用时走服务端，否则明确标注「仅在应用运行时发送」。

---

### B7 阅读、渲染、外观、无障碍（W1，独立）

范围：

- 阅读器：查找条、缩放（50–200%）、打印、消息源码、附件预览（PDF/图片/文本）。
- 列表：多封保持打开、逐条导航、全选/键盘。
- 外观：强调色、字号、消息颜色、深色 HTML 适配、渲染器设置。
- 无障碍：焦点顺序、ARIA、快捷键补全、窄屏（640/820/1024）无横向溢出。

协议：`mail/source`（`{messageId}` → `{raw}`）、`mail/print`（前端打印样式，
无需后端）；其余复用现有。

测试：源码与原文一致；预览不发起外网请求；缩放持久；深色下正文对比度
≥4.5:1；engine-check 2 项；Playwright 14 项；render-check 浅/暗。

验收：上游 `message-source`/`document-preview` 的核心用途可用；渲染差异
登记在文档。

---

### B8 日历（W2，L）

协议（节选）：

| 方法 | 说明 |
| --- | --- |
| `calendar/connections` / `calendar/connect` / `calendar/disconnect` | Google/Microsoft/CalDAV 连接 |
| `calendar/list` / `calendar/save` / `calendar/delete` | 日历集合 |
| `calendar/events` | 按时间范围列事件 |
| `calendar/eventSave` / `calendar/eventDelete` | 事件 CRUD（含重复规则） |
| `calendar/rsvp` | 邀请答复 |
| `calendar/sync` | 立即同步 |
| `calendar/settings` / `calendar/settingsSet` | 启用/颜色/默认/邀请策略 |

后端：`engine/calendar.rs`（`list_calendars` / `list_events` / `create_event` /
`update_event` / `delete_event` / `rsvp_event` / `calendar_sync_now` /
`connect_caldav` / `connect_google_calendar` / `connect_microsoft_calendar` /
`list_calendar_connections` / `remove_calendar_connection` /
`set_calendar_connection_enabled` / `set_calendar_enabled` / `set_calendar_color` /
`set_default_calendar` / `create_teams_meeting`）。

前端：顶层视图「日历」；月/周/日/议程；事件编辑器（标题/地点/时间/时区/
重复/参与者/提醒/会议链接）；阅读器邀请卡（接受/可能/拒绝/加入/加入日历）；
设置 → 日历（连接、启用、颜色、默认、邀请策略）。

测试：事件 CRUD/重复/时区；RSVP 只答复一次；邀请卡状态；冲突提示；
engine-check 15 项；Playwright 16 项；Dovecot/CalDAV 仿真。

验收：Google/Microsoft/CalDAV 至少各一条真实链路；离线可读已同步数据。

**决策前置**：日历 OAuth scope 与现有 Graph 授权是否复用（建议独立 scope，
避免邮件授权被拒）。

---

### B9 联系人（W2，L，依赖 B1）

协议：

| 方法 | 说明 |
| --- | --- |
| `contact/list` / `contact/save` / `contact/delete` | 本地/同步联系人 |
| `contact/suggest` | 撰写自动补全 |
| `contact/photo` | 头像 |
| `contact/importPreview` / `contact/import` / `contact/export` | vCard 2.1/3.0/4.0 |
| `contact/resolve` | 重复合并 |
| `contact/connections` / `contact/connect` | CardDAV / Google Contacts |

后端：`engine/contacts.rs`（`list_contacts` / `suggest_contacts` /
`list_contact_records` / `save_contact` / `delete_contact` / `contact_photo` /
`preview_contact_import` / `import_contacts` / `export_contacts` /
`resolve_contact_conflict` / `connect_carddav` / `list_carddav_connections` /
`list_addressbooks` / `set_account_carddav_enabled` / `disconnect_carddav` /
`connect_google_contacts`）。

前端：顶层视图「联系人」；列表/详情/头像；导入向导（新增/合并/复制三种策略）；
导出；撰写器收件人自动补全与联系人卡片。

测试：vCard 三版本解析；导入三策略；合并冲突；补全排序；engine-check 12 项；
Playwright 12 项。

验收：至少 CardDAV 与 Google Contacts 各一条真实链路；导入不丢字段。

---

### B10 AI（W3，M，需决策）

协议：

| 方法 | 说明 |
| --- | --- |
| `ai/status` / `ai/settings` / `ai/settingsSet` | 开关、provider、模型、隐私 |
| `ai/key` | 写入/清除密钥（走宿主 secret binding） |
| `ai/models` | 可用模型 |
| `ai/summarize` | 会话/邮件摘要 |
| `ai/quickReplies` | 快速回复候选 |
| `ai/draft` / `ai/rewrite` / `ai/answer` | 撰写辅助 |
| `ai/signature` / `ai/learnVoice` / `ai/planAutomation` | 签名/语气/自然语言自动化 |
| `ai/usage` | 用量统计 |
| `translation/settings` / `settingsSet` / `key` / `targets` / `offer` / `translate` | 独立翻译域（DeepL/LibreTranslate/模型） |

前端：设置 → AI（provider/密钥/模型/隐私开关/用量）；阅读器「摘要」；
撰写器「AI 起草/改写」；邮件「翻译」。

测试：密钥不落盘明文；无 key 时禁用入口；超时/限流错误可读；engine-check
8 项；Playwright 10 项。

**决策前置**：使用 core 内置 provider 还是宿主 MCP sampling；密钥归属；
是否允许把正文发送到外部服务（需用户显式同意）。

---

### B11 文件视图（W3，L，可后置）

范围：JMAP/WebDAV 存储浏览、附件搜索、离线文件、PDF/图片/文本预览。
协议：`storage/browse` / `storage/search` / `storage/download` / `storage/offline`。
依赖：core 的 JMAP/WebDAV 文件能力（需先做能力探测与降级）。
验收：无远端能力时入口隐藏；预览不发起未授权请求。

---

### B12 MCP/Agent 完整化 + DBX 集成（W3，M）

范围：

- 工具面补齐：`mail_search` / `mail_thread` / `mail_draft` / `mail_send`
  （dryRun 两阶段）/ `mail_snooze` / `rules_*` / `calendar_*` / `contacts_*`。
- 权限模型：只读 / 可写 / 需确认；MCP 写操作默认 dryRun，用户确认后执行。
- 活动与撤销：`update_agent_access` / `agent_activity` / `undo_agent_activity` /
  `clear_agent_activity`，写操作默认 dryRun。
- DBX：未读徽标、命令面板动作、工作台标签、连接 provider 扩展。

测试：每个工具的参数校验与降级；dryRun 不落库；活动日志可撤销；engine-check
10 项；MCP 冒烟。

---

### B13 全量对标审计与发布（W4，S）

- 逐行核对第 2 节矩阵：每项必须 ✅ 或 ⛔（含理由/降级）。
- 七语键完整、无未翻译占位。
- cargo / engine-check / UI 全套 / sidecar / render-check / 隔离安装 / 打包。
- 更新 `PROTOCOL_MAIL_V2`、`README`、`PROGRESS`、版本说明。
- 输出发布包与安装校验（hash、侧车 smoke）。

---

## 5. 并发协作机制

### 5.1 文件所有权

| 文件/目录 | 所有者 | 规则 |
| --- | --- | --- |
| `backend/src/dispatch/*.rs` | 各域批次 | B0 拆分后互不重叠 |
| `backend/src/engine/<域>.rs` | 各域批次 | 新文件，不抢改他人模块 |
| `backend/src/engine/mod.rs` | 集成分支 | 波次末统一加 `pub mod` |
| `src/lib/i18n/<域>.ts` | 各域批次 | B0 拆分；键只增不改 |
| `src/styles/<域>.css` | 各域批次 | B0 拆分 |
| `src/components/settings/<Tab>.tsx` | 各域批次 | 注册表挂载 |
| `src/components/nav/<域>.tsx` | 各域批次 | 注册表挂载 |
| `src/components/Composer.tsx` | B1 | B9 通过 `ComposerContactMenu` 插槽接入 |
| `src/components/Reader.tsx` | B7 | 其他批次通过 `reader/actions` 注册 |
| `src/components/ThreadList.tsx` | B7 | 其他批次通过 `list/actions` 注册 |
| `src/App.tsx` | B0/B5 | B0 建立视图路由；B5 独占壳层改动 |
| `manifest.json` | 集成分支 | 新增权限/工具集中改 |
| `docs/PROTOCOL_MAIL_V2.zh-CN.md` | 集成分支 | 各批次提交方法片段，波次末合并 |

### 5.2 合并顺序

1. B0 → 基线（所有批次从这里切分支）。
2. W1：B1、B2、B3、B4、B7 并行；每批独立 PR/分支，先合 B1（B9 依赖），
   其余按冲突面从小到大合并。
3. W2：B5、B6、B8、B9；B9 必须基于已合并的 B1。
4. W3：B10、B11、B12；B12 最后合，统一工具面。
5. B13 在集成分支上做全量审计。

### 5.3 共享文件锁

- 同一波次内，`App.tsx`、`manifest.json`、`engine/mod.rs`、
  `PROTOCOL_MAIL_V2.zh-CN.md` 任一时刻只有一个写者（集成分支）。
- 其他批次对这些文件的改动以 patch 形式提交，由集成者应用。
- 每批开始前 `git rebase` 到当前集成基线；结束前跑一次全量 typecheck。

### 5.4 CI 门禁（每批必须）

```bash
npm run typecheck
cargo test --manifest-path backend/Cargo.toml
npm run engine-check            # 默认引擎
MAIL_ENGINE=legacy npm run sidecar-check
node /private/tmp/mail-ui-check<N>.mjs   # 本批 UI 套件
npm run build
```

波次末追加：`render-check`、`render-check-dark`、打包、隔离安装、安装后侧车。

---

## 6. 协议增量总表

| 域 | 新方法 |
| --- | --- |
| 身份/签名/模板 | `identity/list|save|delete|default`、`signature/list|save|delete`、`snippet/list|save|delete|use` |
| 稍后/提醒/定时 | `mail/snooze|unsnooze|snoozed`、`outbox/scheduled|reschedule|sendNow`、`mail/reminderSet|reminderDismiss|reminders` |
| 搜索 | `mail/search|searchServer`、`search/savedCounts|moveSaved` |
| 规则 | `rules/serverStatus|putOnServer|fromMessage|fromThread`；`compose/send` 增 `importance` |
| 撤销/回执/通知 | `undo/last|action`、`mail/readReceipt`、`notify/list|dismiss` |
| 账户/存储 | `account/folderRoles|folderRoleSet|network|autoReply|autoReplySet`、`storage/stats|snapshot`、`account/exportMail|import` |
| 日历 | `calendar/connections|connect|disconnect|list|save|delete|events|eventSave|eventDelete|rsvp|sync|settings|settingsSet` |
| 联系人 | `contact/list|save|delete|suggest|photo|importPreview|import|export|resolve|connections|connect` |
| AI | `ai/status|settings|settingsSet|key|models|summarize|quickReplies|draft|rewrite|answer|signature|learnVoice|usage|planAutomation` |
| 翻译 | `translation/settings|settingsSet|key|targets|offer|translate` |
| 文件 | `storage/browse|search|download|offline`、`link/list|add|remove|share`（文件名可再定） |

所有方法：legacy 返回 `-32004`；默认引擎按 core 能力返回；新增字段可选。

---

## 7. 验收矩阵与完成度

### 7.1 每批 DoD

1. 协议文档已更新（方法、参数、降级）。
2. Rust 单测覆盖映射/校验/边界。
3. `engine-check` 新增断言（SKIP 而非 FAIL 的仅限未实现方法）。
4. 本批 Playwright 套件通过，无 console error。
5. 七语文案齐全，无键名/占位符泄漏。
6. demo 数据覆盖新 UI，`?demo=1` 可完整走通。
7. 进度文档记录指标（测试数、体积、sha）。
8. 波次末打包 + 隔离安装 + 安装后侧车 smoke。

### 7.2 对标完成度

- 第 2 节共 **73 项**能力：当前 **✅ 66、🟨 0、❌ 0、⛔ 2**（M03 独立窗口、Y01 外部同步服务；另 V06 平台壳说明。C12 OpenPGP 经 GnuPG 桥等价转 ✅，W5 后）。
- B13 结果：✅ 达成（除 4 项 ⛔ 与少量登记的 🟨 次要项外全部落地）。
- W4 结果（§11）：五批并发交付，残差 🟨 14 → 0；⛔ 收敛为 3 项平台/外部服务级（拼写检查以系统词典等价转 ✅）。矩阵 **✅ 65 / 🟨 0 / ⛔ 3 / ❌ 0**。
- W5 结果（§12）：三批并发交付——Profile 列表过滤、JMAP 建号、OpenPGP GnuPG 桥（等价）；A11/A01/Y03/C12 遗留清零。矩阵最终 **✅ 66 / 🟨 0 / ⛔ 2 / ❌ 0**（⛔ 均为平台/外部服务级：独立窗口、上游同步服务）。
- 三大主域（邮件/日历/联系人）必须全部 ✅；文件/AI 可按决策后置。

### 7.3 建议节奏

| 波次 | 产出 | 验收 |
| --- | --- | --- |
| W0 | B0 合并 | 现有 137/59/98 不回归 |
| W1 | 邮件语义 5 批 | 新增 ≥ 60 engine-check、≥ 45 UI |
| W2 | 日历/联系人/账户/通知 | 新增 ≥ 50 engine-check、≥ 50 UI |
| W3 | AI/文件/Agent | 新增 ≥ 25 engine-check、≥ 25 UI |
| W4 | 审计发布 | 对标矩阵闭环 |

---

## 8. 风险与待决策

| 风险/决策 | 影响 | 处理 |
| --- | --- | --- |
| 日历/联系人使插件从「邮件」扩为「PIM」 | 范围翻倍、导航与设置膨胀 | 视为正式目标；B8/B9 独立波次，导航用注册表 |
| 日历 OAuth scope 与邮件授权冲突 | 授权被拒或权限过大 | 独立 scope，按需增量授权 |
| AI provider、密钥、隐私 | 法务与用户信任 | 需用户决策；默认关闭，正文外发需显式同意 |
| 通知受宿主 iframe 限制 | 无法做系统通知 | 应用内通知中心 + 标题未读；系统通知登记为宿主能力缺口 |
| OpenPGP 依赖本机 GnuPG | 跨平台差异大 | 先登记 ⛔/待决策，不阻塞邮件主链路 |
| 文件视图依赖 JMAP/WebDAV | 账户覆盖有限 | 能力探测；无能力隐藏入口 |
| 服务器规则依赖 IMAP Sieve | 服务器差异大 | 状态驱动；不支持时仅应用内规则 |
| 共享文件冲突 | 并行效率下降 | B0 注册表 + 文件所有权 + 单一集成者 |
| 宿主契约变更 | 编译/运行失败 | 每次 `host-sync.sh contract` 后同步适配层 |
| 打包体积随日历/联系人/AI 增长 | 安装包变大 | 按域拆分 UI chunk（B0 预留动态导入） |

**需要用户确认的决策**（不阻塞 B0–B4）：

1. 日历与联系人是否都纳入本次完整对标（建议是，否则「完整」不成立）。
2. AI 走 core 内置 provider 还是宿主 MCP sampling；密钥由谁持有。
3. OpenPGP 是否纳入；若不纳入，按 ⛔ 记录。
4. 文件视图是否纳入首版；建议后置到 W3。
5. Flectar Mail Sync 确认不做（外部服务），用本地快照/导出替代。

---

## 9. 第一批立即执行项（B0 任务分解）

| # | 任务 | 产出 | 验收 |
| --- | --- | --- | --- |
| 0.1 | i18n 按域拆分 | `src/lib/i18n/*` | 482 键不变、typecheck 过 |
| 0.2 | 样式按域拆分 | `src/styles/*` | 视觉回归无差异 |
| 0.3 | 设置页 tab 注册表 | `settings/registry.ts` | 五个 tab 行为不变 |
| 0.4 | 导航/阅读器/列表插槽 | `nav|reader|list` 注册表 | 现有按钮不丢 |
| 0.5 | 顶层视图路由 | `useUI.view` | 邮件视图行为不变 |
| 0.6 | 后端 dispatch 拆分 | `backend/src/dispatch/*` | 59 项 engine-check 不变 |
| 0.7 | rpc/demo 按域拆分 | `src/lib/rpc/*`、`demo/*` | API 形状不变 |
| 0.8 | 能力表扩展 | `capabilities/get.domains` | UI 可隐藏未实现域 |
| 0.9 | 文档与指标 | 协议/进度 | 记录 B0 基线 |

B0 完成后即可按第 3 节波次并行开工。

---

## 附录 A：并发任务卡模板

每个批次开工时复制一张任务卡，作为该分支的唯一范围声明：

```
批次：B<N> <名称>
分支：feat/parity-b<N>-<slug>
基线：feat/parity-integration（含 B0）
目标：<一句话用户可见结果>

输入（只读）：
- docs/IMPL_PLAN_FULL_PARITY.zh-CN.md 第 2/4 节
- 上游 docs/features.md 对应章节、ui/<组件>.slint
- core 方法：<列表>

输出（只改这些）：
- backend/src/engine/<域>.rs、backend/src/dispatch/<域>.rs
- src/lib/i18n/<域>.ts、src/styles/<域>.css
- src/components/<域>/*、src/components/settings/<Tab>.tsx（注册表挂载）
- tests / engine-check / Playwright 套件

禁止：
- 改 host/、manifest.json、engine/mod.rs、App.tsx、PROTOCOL 主文件（用 patch 交给集成者）
- 改其他批次的域文件
- 顺手重构无关代码

验收：
- 本批 DoD（7.1）全过
- 报告中列出：新增方法、测试数、七语键、已知降级
```

### A.1 批次开工指令（可直接发给并行 agent）

| 批次 | 开工指令摘要 |
| --- | --- |
| B0 | 只做结构搬迁：i18n/样式/设置页/导航/阅读器动作/视图路由/dispatch/rpc 拆分；行为零变化，现有 137/59/98 不回归。 |
| B1 | 实现发送身份、命名签名、模板与自动 Cc/Bcc；From 菜单、设置页、撰写器预填；core `sender_identities`/`signatures`/`snippets`。 |
| B2 | 实现 Snooze/Unsnooze/Snoozed 视图、Scheduled 改期取消、回复提醒；使用 `ActionKind::Snooze` + `wake_at` 与 `scheduled_sends`。 |
| B3 | 扩展搜索语法到上游全集并接 `search_server`；排序记忆、搜索提示、保存搜索计数。 |
| B4 | 暴露 `server_rules`/`put_rules_on_server` 状态与上传；规则问题标记、从邮件建规则、重要度显示。 |
| B5 | 通用撤销、应用内通知中心、已读回执应答、发送前检查；不改系统通知。 |
| B6 | 账户深度：文件夹角色 UI、网络/超时、自动回复、本地/POP3、存储统计/快照/导出、导入向导。 |
| B7 | 阅读器查找/缩放/打印/源码、附件预览、强调色/字号/消息颜色、深色 HTML、无障碍补强。 |
| B8 | 日历：连接（CalDAV/Google/Microsoft）、视图、事件 CRUD/重复/时区、邀请卡 RSVP、设置页。 |
| B9 | 联系人：CardDAV/Google、列表/详情/头像/合并、vCard 导入导出、撰写器补全（依赖 B1）。 |
| B10 | AI：设置/密钥/模型/用量、摘要、快速回复、起草/改写/回答、翻译（独立域）。 |
| B11 | 文件视图：JMAP/WebDAV 浏览、附件搜索、离线、预览、链接服务。 |
| B12 | MCP 工具面补齐、权限与 dryRun、活动/撤销、DBX 徽标/命令/标签。 |

### A.2 波次合并检查表

- [ ] 所有批次已 rebase 到最新集成基线
- [ ] `engine/mod.rs`、`manifest.json`、`App.tsx`、协议主文件的 patch 已由集成者统一应用
- [ ] `npm run typecheck` 0 错误
- [ ] `cargo test` 全过
- [ ] `engine-check` 数量 ≥ 基线 + 本波次新增
- [ ] 本波次全部 Playwright 套件通过、无 console error
- [ ] 七语键数一致、无占位符
- [ ] PROGRESS 记录指标；协议文档已合并
- [ ] 波次末：`npm run build`、`npm run pack`、隔离安装、安装后侧车 smoke

## 11. W4 残差清零波次（B13 后追加）

目标：把第 2 节剩余 🟨 全部转 ✅（⛔ 4 项维持不变）。五批并发，文件归属
沿用第 6 节规则（聚合器仍由集成者独占；本波次预接线：i18n `acct`/`agent`
片段、`engine::autodiscover` 模块已由集成者建好）。

### 11.1 批次卡片

| 批 | 矩阵项 | 交付 |
| --- | --- | --- |
| W4-A 列表增强 | M04、M06、R07 | `mail/markAllRead`（core `mark_all_read` + legacy db UPDATE）；`mail/routeTab`（core `route_thread_to_tab`）；列表 `tab` 参数（important/other，core split_id）；`thread_item` 补 `highImportance`；UI：列表顶部分类 tab 条（全部/重点/其他 + label:）、全选、标记全部已读、行内重要度徽标 + 重要度筛选。文件：`engine/readonly.rs`、新 `engine/mail_extra.rs`、`dispatch/mail.rs`、`main.rs` legacy 部分、`db.rs`、`ThreadList.tsx`、`list/extraActions.tsx`、`rpc/mail.ts`、`demo/mail.ts`、`stores/mail.ts`、`i18n/mail.ts` |
| W4-B 阅读器增强 | M02、R07(读) | 会话内多封消息保持打开（展开集合而非互斥折叠）、逐条上下导航、每封关闭箭头、消息级 `highImportance` 徽标（依赖 W4-A 的 JSON 字段）。文件：`Reader.tsx`、`reader/`、`stores/readerPrefs.ts`、新 css |
| W4-C 外观与渲染 | V01、V03、V05、C02 | `settings/get|set` 映射扩容（`themePreset`/`customTheme`/`interfaceTextSize`/`showAvatars`/`groupMailByDate`/`previewLines`）；外观页：主题预设（default/teal/green/purple/custom）+ 自定义色板 10 色 + 字号 + 头像/按日分组/预览行数；新增渲染设置页（远程图片、深色 HTML 反色、阅读字号）；撰写器系统拼写检查开关（浏览器原生 spellcheck，C02 等价）。文件：`engine/settings.rs`、`dispatch/settings.rs`、`settings/AppearanceSection.tsx`、新 `settings/RenderSection.tsx`、`registry.tsx`(仅追加渲染项，经集成者)、`stores/ui.ts`、`rpc/settings.ts`、`demo/settings.ts`、`Composer.tsx`、`i18n/appearance.ts`+`settings.ts` |
| W4-D 账户深度 | A01、A09/Y03、A11 | `account/autodiscover`（reqwest 抓 autoconfig XML，离线报错）；向导账户类型 IMAP/JMAP/Graph/POP3/本地邮件，POP3 高级字段，本地邮件一键建号（core `local_mail_account`）；Profile 管理（core `save_mail_profile`，`profile/list|save|delete`）+ 账户颜色（core `set_account_color`）+ 侧栏徽标。文件：`engine/autodiscover.rs`、`engine/account_settings.rs` 或新 `engine/profiles.rs`、`dispatch/account.rs`、`AccountWizard.tsx`、`AccountsTab.tsx`、`AccountCard.tsx`、`Sidebar.tsx`、`rpc/account.ts`、`demo/account.ts`、`i18n/acct.ts` |
| W4-E MCP 权限 | I04 | `agent/config` get/set（逐工具启用 + 审批策略，持久化 settings kv）；`mcp.rs` 按配置过滤工具面；工具面 16→20+（补 mail_send、mailbox_folders、calendar_delete、contact_lookup）；AgentSection 权限矩阵 UI。文件：`backend/src/mcp.rs`、`engine/agent.rs`、`dispatch/agent.rs`、`settings/AgentSection.tsx`、`rpc/agent.ts`、`demo/agent.ts`、`i18n/agent.ts`、`manifest.json`(本波独占) |

### 11.2 本波集成点（集成者）

- `registry.tsx` 渲染设置项、`SettingsTab` 联合类型 `'render'` 若跨批冲突由集成者合并。
- `stores/ui.ts` 独占 W4-C；`stores/mail.ts` 独占 W4-A；`stores/readerPrefs.ts` 独占 W4-B。
- W4-B 依赖 W4-A 的 `highImportance` JSON 字段（契约先行，集成时核对）。
- 收尾矩阵目标：🟨 14 → ≤2（V07 无障碍补强留集成者统一微调；⛔ 4 项维持）。

## 12. W5 收口波次（W4 后追加）

目标：处理 W4 各批遗留的深化项与最后一项 ⛔ 的等价实现。三批并发，
聚合器（pgp 域的 dispatch/engine/rpc/demo/i18n 接线）已由集成者预布。

### 12.1 批次卡片

| 批 | 目标 | 交付 |
| --- | --- | --- |
| W5-A Profile 过滤 | A11 完全闭环（W4-D 遗留：Profile 仅管理面）+ contact_lookup 改造 | `mail/list` `profileId` 参数 → profile 账户集合 → core `list_threads_for_accounts`；侧栏 Profile 切换器联动列表与未读计数；MCP `contact_lookup` 改走 core `suggest_contacts`/`list_contacts`（含落库联系人）。文件：`engine/mail_extra.rs`、`engine/readonly.rs`、`dispatch/mail.rs`、`Sidebar.tsx`、`stores/mail.ts`、`rpc/mail.ts`、`demo/mail.ts`、`engine/mcp.rs`、`i18n/mail.ts` |
| W5-B JMAP 建号 | A01/Y03 完全闭环（W4-D 遗留：JMAP 仅入口展示） | `account/createJmap` {jmapUrl, username, password} → core `add_account_password(MailProtocol::Jmap)`（密码走 secret binding）；向导 JMAP 类型启用（URL/用户名/密码 + 测试连接）；demo/七语/engine-check。文件：`engine/autodiscover.rs`、`dispatch/account.rs`、`AccountWizard.tsx`、`rpc/account.ts`、`demo/account.ts`、`i18n/acct.ts` |
| W5-C OpenPGP 桥 | C12 ⛔→✅ 等价（GnuPG 子进程，inline PGP） | `pgp/status`（探测 gpg/gpg2+版本）、`pgp/keys`（--with-colons 解析）、`pgp/sign|encrypt|decrypt`（batch loopback，passphrase 传入不落盘）；撰写器签名/加密开关 + 密钥选择 + 每次发送口令；阅读器解密按钮；设置 PGP 区（能力探测降级）；demo 模拟全流程；离线单测（解析/参数校验，不依赖真实 gpg）。文件：`engine/pgp.rs`、`dispatch/pgp.rs`、`Composer.tsx`、`Reader.tsx`、新 `settings/PgpSection.tsx`、`registry.tsx`、`rpc/pgp.ts`、`demo/pgp.ts`、`i18n/pgp.ts` |

### 12.2 矩阵走向

W5 后：C12 OpenPGP → ✅（等价：GnuPG 探测 + inline PGP，未安装时能力降级）；
⛔ 收敛为 **M03 独立窗口 / Y01 外部同步服务**（平台/外部服务级，等价已文档化）
与 V06 平台壳说明。Profile/JMAP 相关遗留备注清零。

## 13. 2026-12-03 上游同步（`9d738e3`）

vendor 从 `f825d45` 前进到 `9d738e3`（117 个提交，含上游 PR #547–#579）。
Graph 纯后台迁移重编号为 080 并加 `GraphAppOnly` 幂等守卫（旧库按 078 跑过
Graph 时跳过重建）；上游新增 `078_flowed_bodies_to_read_again` 与
`079_gmail_label_list_visibility` 已随 vendor 进入。

已随引擎自动生效（无需 UI 改动）：

- format=flowed 阅读与发送（RFC 3676）、7-bit 服务器 base64 降级；
- 发件/草稿：已发送与草稿保留格式、草稿纯文本 part；
- 签名 HTML 清洗、外链 CSS 阻断、外部签名表格布局保留；
- JMAP 每个文件夹的同步开关（`mailbox/synced` 后端已支持 JMAP）；JMAP 响应解析修复；
- 依赖：`curve25519-dalek 5.1`、`pin-project-lite 0.2.19`、core 新增 `unicode-width`。

本批已接出的协议面：

- `account/settings` / `settingsSet`：`replyBelowQuote`；
- `settings/get|set`：`messageView`、`plainTextFixedWidth`、`corners`；
- `label/save`：`listVisibility`（show / showIfUnread / hide）。

UI 对接（本批已完成）：

| 项 | 上游入口 | 插件现状 | 批次 |
| --- | --- | --- | --- |
| 纯文本阅读器 / Reader 模式 | 阅读器显示方式（Original / Reader / PlainText）+ 等宽字体 | ✅ 阅读器显示选项四档（跟随设置/原始/阅读/纯文本）+ 等宽开关；非等宽纯文本按段渲染，引用行保留 | W6-A |
| 回复位置 | 账户设置「回复置于引文之后」 | ✅ 撰写器打开回复时读取账户设置，签名与光标按引文前/后落位 | W6-A |
| Gmail 标签可见性 | 标签菜单 Show/Hide label、侧栏 More 分组 | ✅ 右键三选项 + 侧栏「更多」折叠；`counts.labels` 已由 bootstrap 下发，`showIfUnread` 按未读数在列表/More 间切换 | W6-B |
| JMAP 文件夹同步 | Folders 的 Sync 开关 | ✅ 现有开关对 JMAP 生效（后端 `set_folder_synced` 已支持），Graph 仍不显示 | W6-B |
| 圆角设置 | 外观设置 Corners 五档 | ✅ 外观页五档选择，持久化并映射 `--corner-radius` | W6-C |
| 签名保真 | 外部签名表格/图片/屏幕阅读器 | 🟨 引擎已变；签名编辑器/预览需用真实外部签名回归 | W6-C |

验证口径：`scripts/vendor-flectar.sh --force` 可完整重放补丁；core
`db::migrations` 含旧库 78→新版本用例；backend `cargo test` 445 项通过；
`npm run check`（typecheck + manifest + backend tests）与 `npm run build`
通过；`npm run engine-check` 通过。另用 `?demo=1` 在浏览器里实测了四档阅读
模式与等宽、Gmail 标签三档 + More 分组（含 `showIfUnread` 按
`counts.labels` 切换）、圆角五档与回复落点。core 全量 1737 通过，4 项环境
失败（3 项缺 GnuPG、1 项要求上游 `.cargo/config.toml` 的
`DEFAULT_PCACHE_INITSZ=0`）。

## 14. 2026-12-07 上游同步（`9d738e3` → `1977d5f`）

pin 前进到上游 main `1977d5f2`（259 个提交，绝大多数是 ohos / l10n / Slint-blitz UI，
不进入我们的执行路径）。core 实际差异 63 改 / 23 增 / 0 删，按 blob 哈希逐文件核对。

补丁与迁移：

- 0002（`find_by_mailbox` NULL email）与 0005（安全附件名）**删除**：上游已把两处修复
  做进自己的代码（前者改为 `WHERE mail_protocol <> 'local'`，后者逐字一致）。
- 0003 重放冲突 4 处，已手工合并：`db/migrations.rs`（上游 080 让位成 081）、
  `sync/engine.rs`（Gmail 拆出 + JMAP 多参数）、`sync/mod.rs`（Pop3/Local 草稿规则改写）、
  `lib.rs`（`graph_token_with_consents` 重构，守卫位置随之移动）。
- 迁移编号：本地 Graph 迁移继续占 080（已发布库 `user_version=80`），上游
  `080_server_rule_mirrors.sql` 由 `scripts/vendor-patches/migrations-shift.txt` 改名为
  081 并注册在 Graph 之后；`vendor-flectar.sh` 增加「上游 >= 080 迁移必须登记改名」的守卫。

已随引擎自动生效（无需 UI 改动）：

- 草稿/垃圾箱与定时发送的排队修正（IMAP/JMAP/Gmail 各路径的「草稿只在本机 / 服务器副本」
  判定、移动与取消发送的先后顺序）；
- 本地邮件账户首个文件夹、从 Move to / New folder 建文件夹、文件夹操作的结果提示；
- mime 嵌套引用剥离样式表；`serde_json 1.0.157`（含上游同批依赖更新）。

本批接出的协议面 / 类型面：

- `ServerRulesState::{Allow,Changed,Alongside}`、`RuleHereWhy::{Text,Address,Combined,Size,Order}`、
  `ServerRulesAnswer::RunAlongside`：backend `answer_from`、TS union、`RulesPanel`
  徽标与确认流程、七语文案全部补齐。这些状态只对 Gmail REST / 微软 IMAP 生效，
  我们暂无触发路径，`Core::allow_rules_on_server` 未暴露成 RPC。
- 日历单次事件改写：`calendar/eventSave` 透传 `event.occurrence` / `event.series`。
  目前**没有可达的 UI 入口**：编辑器只允许编辑本地事件（服务器同步事件只读），而
  core 的 `CreateEventArgs` 没有重复规则字段（新建的本地事件不落 rrule）——能出现在
  列表里的重复事件都来自服务器，所以「只改这一次 / 整个系列」暂时用不上；等支持
  编辑服务器事件时再接。

顺带修掉的既有缺陷（与本批 vendor 无关）：

- `connection/connect` 对**已连接的 Graph 账户**换 secret 重连时，`d8f4784` 的快速
  重连路径不联网探测，错误 secret 被静默接受（宿主以为连上，实际要等首次同步才暴露）。
  现在只有「内存里的注册与本次完全一致」才走快速重连；tenant / client id / secret
  任一变化都回到 `add_graph_app_account` 的联网探测，失败保留原账户。
  `graph-app-check` 的「已连接时错误 secret 重连失败，账户保留」自 `d8f4784` 起一直
  是红的，本次恢复，并补了 `registration_differs` 单测。

验证：backend `cargo test` 465 通过；core lib 1939 通过 + 4 项环境失败（3 项缺 GnuPG、
1 项要求上游 `.cargo/config.toml` 的 `DEFAULT_PCACHE_INITSZ=0`）；`npm run check`、
`npm run build`、`sanitize-check` 通过；引擎冒烟全绿——`engine-check`、
`graph-app-check` 88/88、`graph-app-followups` 33/33、`graph-app-edge-actions` 25/25、
`graph-app-edge-sync` 42/42、`sidecar-check`（legacy）。前四项需
`DBX_MAIL_SECRET_FILE=1` 避开 macOS 钥匙串授权弹窗。

迁移实测（旧库升级路径）：全新库直接到 `user_version=81`；把库改回
`user_version=80` 并删掉 `server_rule_mirrors` 后重开，迁移补跑 081、建表成功，
`accounts` 仍保留 `graph` 协议约束（`GraphAppOnly` 按既有 schema 跳过重建）。

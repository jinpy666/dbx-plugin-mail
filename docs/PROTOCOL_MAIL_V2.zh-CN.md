# 邮件协议 v2（引擎对齐版）

状态：**P0 冻结草案**（2026-11-28）
上游基线：`flectar/mail` @ `9d738e3910f7531994179f05dc54e84c53260548`，
`flectar-mail-core 0.2.29` + 本地补丁 crate `crates/jmap-client 0.4.2`。
适用插件：`io.dbx.mail`（dbx-mail）。

本文是 v1 → v2 的唯一契约来源。v1 是 `backend/src/main.rs` 的 50 个
`域/动作` 方法；v2 在保持旧方法可用的前提下，把后端实现切到
`flectar-mail-core`，并补齐邮件域能力。

---

## 0. 不变量

1. 传输层不变：stdin/stdout 上的 JSON-RPC 2.0，一行一条消息。
2. 方法名仍是 `<域>/<动作>`，参数与返回字段 camelCase。
3. 现有 v1 方法名**不删除**；语义变更必须在本文件登记，并保留至少两个版本。
4. 凭据只出指纹/状态，不出明文；凭据落点由宿主 secret binding 或侧车加密库决定。
5. 未实现/未启用的域返回 `unsupported`，前端按 `capabilities/get` 门控，不得崩。
6. 后端事件需要 manifest `permissions: ["host.events"]`（当前为 `[]`，P1 必改）。

---

## 1. `capabilities/get`

新增方法，替代 `ping` 作为启动探针（`ping` 保留）。

请求：`{}`

```json
{
  "protocol": 2,
  "engine": {
    "name": "flectar-mail-core",
    "version": "0.2.29",
    "commit": "9d738e3910f7531994179f05dc54e84c53260548",
    "backend": "flectar|legacy"
  },
  "domains": {
    "mail": { "versions": [1, 2] },
    "rules": { "versions": [1], "server": "sieve|none" },
    "identity": { "versions": [1] },
    "backup": { "versions": [1] }
  },
  "features": [
    "imap", "smtp", "graph", "pop3", "jmap", "sieve",
    "pgp", "autoReply", "readReceipt", "unsubscribe",
    "importEml", "importMbox", "importMaildir", "snapshot"
  ]
}
```

- `engine.backend` 由环境变量 `MAIL_ENGINE` 决定，用于灰度与回滚。
  `legacy` 档返回 `engine: { "name": "legacy", "backend": "legacy" }`，
  `domains` 只含 `mail.versions = [1]`，`features` 只含
  `["imap", "smtp", "graph"]`——不得谎报引擎能力。
- `features` 是能力开关，不代表当前账户已启用；账户级能力看
  `account/list` 的 `protocol` 字段。

---

## 2. 事件（服务端推送）

新增 JSON-RPC **通知**（无 `id`）：

```json
{ "jsonrpc": "2.0", "method": "event", "params": { "type": "...", "data": {} } }
```

前端经 `window.dbxPlugin.onEvent` 消费；manifest 必须声明
`permissions: ["host.events"]`。宿主把侧车通知以 `{ method, params }`
投递（`method` 可能被宿主加插件前缀），因此前端只读 `params.type/data`，
不依赖 `method` 的字面值。

| `type` | `data` | Core 来源 | 用途 |
| --- | --- | --- | --- |
| `sync/progress` | `{ accountId, folder, done, total }` | `CoreEvent::SyncProgress` | 进度条 |
| `sync/status` | `SyncStatus` | `CoreEvent::SyncStatus` | 状态徽标 |
| `mail/new` | `{ accountId, threadIds }` | `CoreEvent::MailNew` | 列表插入、通知 |
| `mail/updated` | `{ threadIds }` | `CoreEvent::MailUpdated` | 列表刷新 |
| `account/state` | `{ accountId, syncState, syncError, syncRetryAt }` | `CoreEvent::AccountState` | 账户错误 |
| `action/state` | `{ actionId, state, error }` | `CoreEvent::ActionState` | 乐观操作回执 |
| `network/state` | `{ online }` | `CoreEvent::NetworkState` | 离线提示 |
| `rules/changed` | `{ accountId, scope }` | `AutoReplyChanged` / `ServerRulesChanged` | 规则页刷新 |
| `settings/changed` | `{}` | `CoreEvent::SettingsChanged` | 设置同步 |
| `accounts/changed` | `{}` | `CoreEvent::AccountsChanged` | 账户列表刷新 |
| `transfer/finished` | `TransferReport` | `CoreEvent::TransfersFinished` | 跨账户移动 |

> 日历/联系人/AI 事件（`CalendarUpdated`、`ContactsUpdated`、`Ask*`）本期
> 不转发（邮件域范围）。

---

## 3. 方法映射（v1 → v2 → Core）

### 3.1 应用与账户

| v1 | v2 | Core | 备注 |
| --- | --- | --- | --- |
| `ping` | `ping` | — | 保留 |
| — | `capabilities/get` | — | 新增 |
| `app/bootstrap` | `app/bootstrap` | `Core::start_mail_ui_with_platform` | 返回 `capabilities` + 迁移状态 |
| `app/info` | `app/info` | — | 增加 engine 信息 |
| `account/presets` | `account/presets` | — | 保留（服务商预设是我们的）；W6-C 扩容 19 家并新增可选字段 `pop3Host/pop3Port/pop3Security/jmapUrl`（空 = 无，向后兼容） |
| `account/list` | `account/list` | `list_accounts` | 字段对齐 camelCase；**W9-K2 起**列表尾部追加「本地邮件」账户视图（core 列表过滤 local 行）：`id` = `account/localMail` 返回的 id，`displayName`「本地邮件」，`protocol:"local"`，无地址/服务器/同步字段（留空），`app/bootstrap` 同步注入同一形状 |
| `account/add` | `account/add` | `add_account_password` | 密码 / OAuth 分支；**W6** 起接受连接设置透传（见 §3.8）；**W9-K6 起** `imapPort`/`smtpPort` 严格校验（见 §3.8）；**W9-K4 起**登录后断开报可读错误（见 §3.8） |
| `account/update` | `account/update` | `set_account_*` / `add_account_password`（同邮箱=编辑）/ `reauth_account` | 按字段分派；**W6** 起服务器字段走编辑路径（见 §3.8） |
| `account/remove` | `account/remove` | `remove_account` | **W9-K1 起**「本地邮件」账户可按 `account/localMail` 返回的 id 删除（此前列表外账户报「账户不存在」） |
| `account/test` | `account/test` | `test_connection` | |
| `account/discover` | `account/discover` | — | 保留（域名预设 + 自动填） |
| `account/oauthBegin` | `account/oauthBegin` | `start_oauth` | |
| `account/oauthStatus` | `account/oauthStatus` | — | 轮询授权结果；**W8 起** `done` 只回 `{status:"done"}`，不带 `refreshToken`（真值由 `claim` 服务端取走） |
| `account/oauthCancel` | `account/oauthCancel` | `cancel_oauth` | |
| — | `account/oauthSubmitRedirect` | `broker.submit_redirect` | **新增**：远程/容器场景把回调 URL 交回侧车 |
| `account/byConnection` | `account/byConnection` | — | 保留（hostconn 1:1） |
| `connection/*` | `connection/*` | — | 保留（宿主连接管理器）；**W10 起**新增 `connection/action`（`prefill-preset` 预填，§3.9），`connect` 支持 `kind=imap/pop3/jmap` 并重应用端点变更 |
| — | `account/autodiscover` | — | **W4-D 新增**：Thunderbird autoconfig 自动发现（引擎无关的纯网络探测） |
| — | `account/localMail` | `repo::local::ensure` | **W4-D 新增**：本地邮件账户创建/回读 |
| — | `account/createPop3` | `add_account_password` | **W4-D 新增**：POP3 建号（`account/add` 只承诺 IMAP/Graph，不扩容）；**W6** 起同样接受连接设置透传（见 §3.8） |
| — | `account/createJmap` | `add_account_password` | **W5-B 新增**：JMAP 建号（带 `jmap_url`，同 `account/createPop3` 的 `add_account_password` 通路）；JMAP 无独立服务器连接设置，**不**提供 §3.8 的透传字段 |
| — | `account/color` | `set_account_color` / legacy `account/update` | **W4-D 新增**：账户标记色 |
| — | `profile/list\|save\|delete` | `save_mail_profile` / `delete_mail_profile` / `assign_account_profile` | **W4-D 新增**：本地邮件 Profile（账户集合列） |

### 3.2 同步与邮箱

| v1 | v2 | Core |
| --- | --- | --- |
| `mailbox/list` | `mailbox/list` | `list_folders` / `account_folders` |
| `mailbox/sync` | `mailbox/sync` | `sync_accounts` |
| `sync/now` | `sync/now` | `sync_accounts` |
| `sync/status` | `sync/status` | `get_sync_status` |

### 3.3 邮件与操作

| v1 | v2 | Core |
| --- | --- | --- |
| `mail/list` | `mail/list` | `list_threads` / `list_inbox_messages` / `count_threads_filtered` |
| `mail/thread` | `mail/thread` | `get_thread` / `get_thread_outline` |
| `mail/open` | `mail/open` | `get_body` |
| `mail/flags` | `mail/flags` | `perform_action`（`MarkRead`/`MarkUnread`/`Star`/`Unstar`） |
| `mail/move` | `mail/move` | `perform_action`（`Archive`/`Trash`/`Spam`/`Move`/`Copy`）+ `recent_move_targets` |
| `mail/part` | `mail/part` | `get_attachment` |
| `mail/export` | `mail/export` | `export_account_mail` |
| `mail/import` | `mail/import` | `mail_import`（eml/mbox/maildir） |
| `mail/fetchImage` | `mail/fetchImage` | 保留我们的 SSRF 代理（core 的内联图不替代它） |
| — | `mail/undo` | `undo_last` | 新增：撤销上一次操作 |
| — | `mail/unsubscribe` | `unsubscribe_offer` / `unsubscribe_message` | 新增 |
| — | `mail/readReceipt` | `answer_read_receipt` | 新增 |
| — | `mail/block` | `block_sender` / `unblock_sender` / `blocked_senders` | 新增 |
| — | `mail/markAllRead` | `mark_all_read` | 新增（W4-A）：当前视图全部已读；legacy 直写本地缓存 |
| — | `mail/routeTab` | `route_thread_to_tab` | 新增（W4-A）：会话移到重点/其他分栏；仅默认引擎 |

### 3.8 W4-A 列表增强（分栏收件箱 / 全部已读 / 重要度）

| 方法 | 参数 → 返回 | 说明 |
| --- | --- | --- |
| `mail/markAllRead` | `{view?: string, accountId?: number, folderId?: number}` → `{updated: number}` | `view` 取 `mail/list` 的 role 语义（缺省 `"inbox"`；`inbox`/`starred`/`all`/`sent`/`archive`/`junk`/`trash`/`drafts`），未知值报 -32602。`folderId` 进一步限定到文件夹（legacy 即 mailbox）。`updated` = 被清零 unread 的邮件数（与 legacy UPDATE 行数同口径；flectar 先按同一 scope 走 `list_threads` 累加 `unread_count` 再调 core `mark_all_read`）。demo 侧由 handler 直改演示数据。 |
| `mail/routeTab` | `{threadId: number\|string, target: string}` → `{}` | `target` 仅 `"important"` \| `"other"`（core 的 `label:<auto_label_id>` 暂不暴露），非法值 -32602。仅默认引擎；legacy 返回 -32004（与 snooze 降级一致）。会话归属写进 core 的分栏 pin（用户手动归栏优先于自动分类）。 |
| `mail/list` 新增可选参数 | `tab?: "important" \| "other"` | 分别映射 core `split_id` -1（重点）/ -2（其他）；缺省或 `"all"` 不过滤。legacy 与无分栏能力的引擎忽略该参数（降级为普通列表）。搜索路径（带 `query`）不应用分栏。 |

字段补充（camelCase）：

- `ThreadItem.highImportance: boolean`：会话里有高重要度（core messages 表 `importance = High`）的邮件；legacy 恒 `false`，demo 至少 1 封演示数据为 `true`。
- `MessageSummary.highImportance` / `MessageDetail.highImportance`：该邮件以高重要度发送。core 的 `MessageDetail` 不带该列，引擎侧经 `repo::messages::importance` 从 messages 表补齐；legacy 恒 `false`。
- 前端「仅重要」筛选按 `highImportance` 在当前列表内过滤，不需要后端支持。

### 3.4 撰写、草稿、发件箱

| v1 | v2 | Core |
| --- | --- | --- |
| `compose/send` | `compose/send` | `send_now` / `queue_send` |
| — | `compose/schedule` | `reschedule_send` | 新增 |
| `draft/save` | `draft/save` | `save_draft` |
| `draft/list` | `draft/list` | `list_messages`（Drafts 视图） |
| `draft/delete` | `draft/delete` | `delete_draft` |
| `outbox/list` | `outbox/list` | `scheduled_sends` | 项内 `status` ∈ `queued`/`sending`/`failed`/`sent`/`canceled`；**W9-K7 起**透传上游可能的 `paused`（已暂停）/`retrying`（重试中）不再抹成 `queued`（vendored core 当下只回 `pending`/`inflight`/`failed`/`uncertain`，两值是为上游新状态预留的直传臂）；`attempts` 恒 0（core 不暴露尝试次数） |
| `outbox/cancel` | `outbox/cancel` | `cancel_send` |
| `outbox/retry` | `outbox/retry` | `send_now` |
| `outbox/delete` | `outbox/delete` | `cancel_send` + 删除草稿 |

### 3.5 设置、搜索、联系人

| v1 | v2 | Core |
| --- | --- | --- |
| `search`（并入 `mail/list` 参数） | `search/query` | `search` / `search_chronological_page` |
| — | `search/saved` | `save_search` / `list_saved_searches` / `delete_saved_search` | 新增 |
| `settings/get` | `settings/get` | `get_settings` |
| `settings/set` | `settings/set` | `set_settings` |
| `contacts/list` | `contacts/list` | `list_contacts` / `search` 联系人 |
| `fs/*` | `fs/*` | — | 保留（宿主文件通道） |
| `mcp/*` | `mcp/*` | 6 个工具复实现到 Core | 对外 tool 契约不变 |

### 3.6 新增邮件域

| 域 | 方法 | Core |
| --- | --- | --- |
| `rules/*` | `rules/list`、`rules/save`、`rules/delete`、`rules/setEnabled`、`rules/reorder`、`rules/run`、`rules/fromMessage` | `mail_rules`、`save_mail_rule`、`delete_mail_rule`、`set_mail_rule_enabled`、`reorder_mail_rules`、`run_mail_rule`、`rule_from_message` |
| `rule` 自动回复 | `rules/autoReply`（读/写） | 设置项 + `AutoReplyChanged` 事件 |
| `identity/*` | `identity/list`、`identity/save`、`identity/setDefault`、`identity/remove`、`identity/autoCopies` | `list_sender_identities`、`save_sender_identity`、`set_default_sender_identity`、`remove_sender_identity`、`set_automatic_copies` |
| `signature/*` | `signature/list`、`signature/save`、`signature/delete` | `settings.signature_list`（经 `get/set_settings`） |
| `label/*` | `label/list`、`label/save`、`label/delete` | `list_labels`、`save_label`、`delete_label`；`label/save` 可选 `listVisibility`（`show` / `showIfUnread` / `hide`，Gmail 标签列表可见性，上游 #253，写 `set_label_list_visibility`） |
| `snippet/*` | `snippet/list`、`snippet/save`、`snippet/use` | `list_snippets`、`save_snippet`、`use_snippet` |
| `backup/*` | `backup/snapshot`、`backup/exportAccount`、`backup/importAccounts` | `create_database_snapshot`、`export_account_mail`、`import_account_configs` |
| `cache/*` | `cache/usage`、`cache/release` | `db.cache_usage`、`release_cache_memory` |

> `signature/*` 与 `identity/*` 是两件事：前者是正文签名，后者是发件地址
>（含 send-as 别名与自动抄送）。不要合并。

### 3.7 W4-D 账户深度（自动发现 / 本地邮件 / POP3·JMAP 建号 / Profile / 账户颜色）

| 方法 | 参数 → 返回 | 说明 |
| --- | --- | --- |
| `account/autodiscover` | `{email}` → `{incoming?, outgoing?}` | 对邮箱域名依次请求 `https://autoconfig.<domain>/mail/config-v1.1.xml` 与 `https://<domain>/.well-known/autoconfig/mail/config-v1.1.xml`，解析 `<incomingServer type="imap">`（无 imap 时回退 `type="pop3"`）与 `<outgoingServer type="smtp">`，每步超时 5s。`incoming/outgoing` 形如 `{protocol: "imap"\|"pop3"\|"smtp", host, port, security: "tls"\|"starttls"\|"none", username}`（username 保留 `%EMAILADDRESS%`/`%EMAILLOCALPART%` 占位符，由向替换）。两个来源都不可达时返回可读中文错误（-32000），向导回退手动填写。引擎无关（同 `connection/test` 的纯探测定位）。 |
| `account/localMail` | `{}` → `{accountId}` | flectar：core 库 `repo::local::ensure`（存在即返回 id，否则创建本地账户 + Trash 文件夹）；幂等。legacy：-32004（legacy 无本地邮件账户概念）。 |
| `account/createPop3` | `{email, password, username?, displayName?, pop3Host, pop3Port?, pop3Security?, smtpHost?, smtpPort?, smtpSecurity?, signature?, incomingLogin?, smtpLogin?, smtpUsername?, smtpPassword?, trustedCertificatePem?, receiveOnly?}` → `{account, vault, warnings}` | POP3 密码建号，落 `add_account_password(MailProtocol::Pop3)`（core 建号时会先校验凭据）。仅 flectar；legacy -32004。**不**扩容 `account/add`（其 IMAP/Graph 语义已固定）。W6 起的连接设置透传字段语义见 §3.8。 |
| `account/createJmap` | `{email, jmapUrl, username, password, displayName?}` → `{accountId}` | **W5-B**：JMAP 密码建号，落 `add_account_password(MailProtocol::Jmap)` 带 `jmap_url`（core 的 JMAP 分支把 URL 归一化成会话基址后再建号；JMAP 无独立入站主机/端口，SMTP 提交走 core 的 EmailSubmission）。校验（-32602）：`email` 非空且含 `@`；`jmapUrl` 非空且以 `http(s)://` 开头；`username` 非空；`password` 非空。返回前等首次文件夹发现（≤10s，失败不阻断建号）。仅 flectar；legacy -32004。向导侧 `jmapUrl` 默认按邮箱域名猜 `https://jmap.<domain>/.well-known/jmap`。 |
| `account/color` | `{accountId, color}` → `{ok: true}` | 账户标记色（`#RRGGBB`，大小写归一）。flectar 走 core `set_account_color`（同时把该账户移出所有 Profile——色值归属唯一，core 语义）；`color` 传空串恢复生成色。legacy 复用 `account/update` 的 color 字段。 |
| `profile/list` | `{}` → `{profiles: [{id, name, color, accountIds}]}` | core `settings.mail_profiles` 全集（`MailProfile` camelCase）。legacy -32004。 |
| `profile/save` | `{id?, name, color, accountIds?}` → `{profile}` | 无 `id` 新建（core 生成 id，重名大小写不敏感拒绝 -32000）；有 `id` 改名/改色。`accountIds` 是该 Profile 的完整账户集合，只收「已连接账户」（本地邮件账户与未知 id 静默忽略——core 账户表不含 `mail_protocol='local'`），差量调 core `assign_account_profile`（core 语义为「一个账户至多属于一个 Profile」，集合被据此折算成逐账户指派）。 |
| `profile/delete` | `{id}` → `{deleted: true}` | core `delete_mail_profile`；账户与邮件数据保留。未知 id -32000。 |

> Profile 是纯本地的账户分组（core `settings.mail_profiles`），不映射任何
> 服务商对象；成员只能是已连接账户（本地邮件账户不可入 Profile）。列表页
> 按 Profile 过滤视图不在本批次承诺内，仅做管理面。

### 3.8 W6 连接设置对齐（服务器字段可编辑 / 网络代理 / 纯文本回复）

对齐上游 flectar/mail 的设置对话框：新建与「服务器设置」编辑最终都走 core
的 `add_account_password`——同邮箱再次提交即视为编辑（保留账户 id 与账户
自己的代理、重新连接校验服务器，失败则整次保存回滚）。所有新参数可选，
老调用方行为不变；非法枚举/越界端口报 `-32602` 并点名参数（中文）。
**W9-K6 起**创建路径的端口（`imapPort`/`smtpPort`/`pop3Port`）严格校验：
JSON 整数 1-65535，缺省/null 用默认值；越界（0/65536/负数）或类型不对
（字符串、小数、布尔）一律 `-32602` 点名参数——不再像旧 `param_int().clamp()`
那样静默钳制（`"993"` 等字符串旧实现会静默替换成默认值，现改为显式拒绝，
格式良好的调用方不受影响）。**W9-K4 起**建号/编辑重校验阶段（登录成功后
core 会 `SELECT INBOX`）服务器掐断连接时返回可读中文：「服务器在登录后
断开（打开收件箱失败）：请检查服务器是否正常」（其余错误保持原形状）。

创建透传（`account/add` IMAP 分支与 `account/createPop3`；`createJmap` 不提供）：

| 参数 | 取值 | 语义 |
| --- | --- | --- |
| `incomingLogin` | `automatic` \| `plain` \| `login` | 入站登录方式（入站没有 `none`） |
| `smtpLogin` | `automatic` \| `plain` \| `login` \| `none` | SMTP 登录方式；`none` = 中继无登录，core 会清掉 `smtpUsername` |
| `smtpUsername` | string | SMTP 独立用户名（trim 后非空才生效） |
| `smtpPassword` | string | SMTP 独立密码（空串/缺省不保存；core 在无独立用户名时回落主密码） |
| `trustedCertificatePem` | string | 账户级自签名证书信任锚（trim 后透传，空串保持空串；core 会校验 PEM） |
| `receiveOnly` | bool | `true` = 只收不发：`smtpHost` 强制置空、端口归零，core 随即清掉 SMTP 登录与用户名 |

`account/update` 服务器字段编辑（任一键出现即走编辑路径；全缺省 = 旧行为）：

| 参数 | 取值 | 缺省语义 |
| --- | --- | --- |
| `username` | string | 保留现值 |
| `incomingHost` / `incomingPort` / `incomingSecurity` | string / 1-65535 / `tls`\|`starttls`\|`none` | 各自保留现值 |
| `incomingLogin` | `automatic`\|`plain`\|`login` | 保留现值 |
| `smtpHost` / `smtpPort` / `smtpSecurity` / `smtpLogin` | 同创建 | 各自保留现值（receive-only 账户的 `smtpHost` 现值是空串） |
| `smtpUsername` | string | **缺省保留**现值；显式空串 = 清除独立用户名 |
| `smtpPassword` | string | **缺省保留**已存 SMTP 密码（core 编辑路径回读 `SmtpPassword` 槽）；空串 = 清除；非空 = 覆盖 |
| `trustedCertificatePem` | string | 缺省保留现值；空串 = 清除 |
| `receiveOnly` | bool | `true` = SMTP 一侧清空；`false`/缺省不强制。**W9-K3**：`false` 且落点 SMTP host 为空（现值就空、补丁也没给）报 `-32602「需要填写 SMTP 服务器与端口才能关闭「仅收信」」`——core 由「SMTP host 空」推导仅收信，host 空时该开关静默无效 |
| `password` | string | 缺省从凭据槽 `engine:<id>:password` 回读现有密码（core 拒绝空密码）；非空 = 覆盖 |

前置拒绝（`-32602`）：本地邮件账户（无服务器可编辑）、OAuth/Graph 账户
（凭据由授权流管理，换凭据请 `account/oauthBegin` 重新授权）、无主密码
（无 `password` 参数且凭据槽读不到）、关闭「仅收信」时 SMTP host 为空
（W9-K3，见上表）。编辑成功后继续套用展示项映射
（`displayName`/`color`/间隔/范围/签名），单次调用可混改；响应仍是
`{account}`，字段为更新后的现值。账户代理与服务器超时由 core 编辑路径
保留，不接受本组参数覆盖。

设置侧（v1 `settings/get|set`）：

- `settings.networkProxy`：`{mode: "system"|"direct"|"manual", manual: {kind: "socks5"|"http"|"socks4a", host, port, user, bypass}}`，
  来自 core `network_settings`；`settings/set` 按传入键合并，`manual` 模式下
  主机为空或端口 0 报 `-32602`。
- `networkProxyPasswordSaved`（只读 bool）：手动代理密码是否已存。
- 顶层可选参数 `proxyPassword`（**不在** `settings` 里）：缺省 = 保留已存
  密码，空串 = 清除，非空 = 设为新密码。代理不在 core 全局 Settings 里，
  走独立的 `set_network_settings` API，先于全局设置生效。
- `messageView`（`original` / `reader` / `plainText`，上游 #544）：打开邮件时的
  默认显示方式；`plainTextFixedWidth`（bool）：纯文本是否等宽显示；`corners`
  （`square` / `small` / `default` / `large` / `larger`）：界面圆角。三者读写
  core 全局 Settings，缺省取上游默认值。

`account/settings` v1 视图新增 `plainTextReplies`（bool，缺省 true——纯文本
邮件的回复保持纯文本）；`account/settingsSet` 接受该键，与 `messageFormat`
共用 core 的一个存储字段，合成一次 `set_account_message_format` 写入（两个
键无论先后都不互相覆盖）。另新增 `replyBelowQuote`（bool，缺省 false）：
回复写在被引用原邮件之后（上游 #544），`account/settingsSet` 走
`set_account_reply_below_quote` 单独写入。本地邮件账户在 core 配置列表之外，
读写仍按账户不存在处理。

**W8 补充**：

- `account/networkSet` 的密码指令移到**顶层** `password`（`settings` 只描述
  代理补丁与超时）；旧版放在 `settings.password` 的形状仍兼容，两处都有时
  顶层优先。语义不变：缺省 = 保留已存密码，字符串 = 改写，`null` / 空串 =
  清除。只有密码指令、没有代理补丁时也照常保存（带当前代理值重放）；
  `settings` 与顶层 `password` 都缺省仍报 `-32602`。
- `account/oauthStatus` 的 `done` 载荷只含 `{status:"done"}`，**不再携带
  `refreshToken`**——前端从不消费它；真值仍由服务端 `claim`（`account/add`
  / `account/update` 的 `oauthState`）取走，授权流不受影响。
- 账户视图（`account/list` / `account/add` / `account/update` 回读等 v1
  `Account` 形状）新增可选连接设置回填：`protocol`（`imap`/`pop3`/`jmap`/
  `gmail`/`local`）、`incomingLogin`、`smtpLogin`、`smtpUsername`、
  `trustedCertificatePem`、`receiveOnly`（bool）。缺省/无配置时字段不出现
  （legacy 引擎与宿主连接账户保持旧形状），前端服务器设置页以此显示当前值。

### 3.9 W10 DBX 连接表单（connection-provider）

manifest `io.dbx.mail.connection` 的表单契约（字段 key 全部向后兼容）：

- `kind` 扩为 `imap` / `pop3` / `jmap` / `graph`。imap/pop3 共用
  `host`（binding:host）/`port`（binding:port）/`security` 字段（端口缺省
  993/995，runtime.* 代理端点优先）；jmap 显示 `jmap_url`
  （https:// 开头必填，Fastmail 用 `https://api.fastmail.com/jmap`）、
  以邮箱地址登录、无 SMTP 区；graph 维持 Azure 区（`client_id` /
  `tenant_id` / `auth_mode` / `client_secret` / `user_id`）。
- `provider` select（19 家预设 + `custom`，默认 `custom`）本身不驱动字段，
  是 `connection/action` `prefill-preset` 的输入。
- SMTP 独立凭据：`smtp_username`（config）与 `smtp_password`（secret），
  空值=沿用共享凭据；`smtp_host` 改为**可选**（留空=仅收信账户）。
- 表单动作 `prefill-preset`（`when:"create"`，`requires_valid_form:false`）：
  详见 §3 的 `connection/action` 行。七语字段/动作本地化齐全
  （`scripts/manifest-lint.mjs` 做宿主校验规则的等价本地 lint）。
- 生命周期行为：`connection/test` 见「仍走 legacy」小节；`connection/connect`
  见 §3 表格行；legacy 引擎对 pop3/jmap 的 connect 明确降级为可读错误
  （POP3/JMAP 账户需要默认引擎），spec 解析层两种引擎共用并由单测覆盖。

---

## 4. 错误模型

沿用 v1：`{ code, message, data? }`。新增稳定错误码：

| code | 含义 | 前端行为 |
| --- | --- | --- |
| `unsupported` | 域/方法未启用 | 隐藏入口，不弹错 |
| `notReady` | 引擎启动中/账户尚未同步 | 显示加载态 |
| `needsReauth` | OAuth/token 失效 | 引导重新授权 |
| `offline` | 无网络且本地无缓存 | 离线提示 |
| `conflict` | 乐观操作被服务器拒绝 | 回滚 UI + 提示 |

传输层是 v1 的整数错误码；上表的字符串是语义名，当前映射：

| 语义 | 整数 code |
| --- | --- |
| `unsupported` | `-32004` |
| `invalid`（参数错误；含 W4-E 禁用工具的 mcp/call） | `-32602` |
| `permissionDenied` / `approvalRequired`（W4-E 工具门卫，消息前缀区分） | `-32000` |
| 其它 | 沿用 v1 既有码 |

---

## 5. 兼容与回滚

- **默认引擎是 `flectar`**（vendored core）。`MAIL_ENGINE=legacy` 只是排障/
  回滚开关；只有 core 启动失败时 main 才自动退回旧实现。两套 smoke：
  `npm run engine-check`（默认引擎）与 `npm run sidecar-check`（旧实现 + mock
  Graph，验证回退面）。
- **旧库账户自动迁移**：引擎启动后后台读 `dbx-mail.db`，按邮箱导入 core
  （`import_account_configs`），IMAP 密码写 `Password` 槽、Graph 委托账户把
  `oauth2:<email>` 的 refresh token 写成 `OAuthBundle` v1，然后
  `resume_account` 启动同步。纯后台（`oauth2_app`）账户读旧 client secret
  （`graphsecret:<email>`）调 `add_graph_app_account` 重新登记（联网探测，失败
  记 `failed` 并保留旧行）。宿主连接账户、机密客户端账户跳过并在报告里给原因；
  重复启动幂等，上次失败的会补写凭据/重新登记。
- **Graph 账户两种接入**：①浏览器授权（公共客户端 + PKCE，固定 `common` 租户；
  授权应用 id 来自向导输入或运行时环境 `FLECTAR_MAIL_MS_CLIENT_ID`）；②纯后台
  `client_credentials`（core `MailProtocol::Graph`：Provider Microsoft + Oauth2 +
  Graph 传输，`username` 为目标邮箱 UPN，注册信息 JSON 存 `Slot::GraphApp`，经
  `Core::add_graph_app_account` 探测后建号）。旧库遗留的浏览器授权 Graph 账户不会被
  core 接管，需重新授权一次；`engine/status` 的 `legacyGraphAccounts`/`warning`
  会提示数量。
- `legacy` 下 `capabilities/get` 的 `domains` 只含 `mail: v1`，
  `features` 不含新增项。
- 旧前端（v1）忽略 `event` 通知即可；`capabilities/get` 未实现时回退 `ping`。

## 6. 待确认

1. `mail/import` 的 `mail_import` 模块公开入口签名（本期只承诺 eml/mbox/maildir）。
2. `mail/list` 的 `MailGrouping`（会话/单封）是否在 v2 暴露为参数默认值。
3. ~~`account/add` 的 Graph/OAuth 分支~~ 已决定：统一走 core `start_oauth`。
4. 附件大小上限（v1 为 25MB/30MB）与 core 限制的合并规则。

## 7. 实现现状（默认引擎，2026-11-28）

已路由到 core（默认引擎启动成功时；`MAIL_ENGINE=legacy` 或启动失败才回退）：

| 方法 | 说明 |
| --- | --- |
| `app/bootstrap` | core 账户/文件夹/设置/计数；未读用 `mailbox_badge_counts`，作用域兼容 `accountId`/`connectionId` |
| `account/add` | IMAP/SMTP 密码账户直接建号；带 `oauthState` 时只回读 core 已建好的 Graph 账户；`provider:"graph"` + `clientSecret` + `userId`（+ `tenantId`/`clientId`）为纯后台建号（`add_graph_app_account`，注册信息持久化保管）；graph 缺 secret、或只有 secret 不是 graph 仍 `-32004`；W6 起接受连接设置透传（§3.8） |
| `account/oauthBegin\|Status\|Cancel` | core `start_oauth` / `reauth_account`：插件转发授权 URL、轮询后台结果、取消并唤醒回调 |
| `sync/status` | core 事件（`sync/progress`/`sync/status`/`account/state`）维护的进度快照；`log` 为空 |
| `engine/migration` | 旧库账户/授权迁移报告（`imported`/`repaired`/`skipped`/`failed` + 原因）；`engine/status.migration` 同一份 |
| `account/list` | core 账户（展示字段与 bootstrap 共用） |
| `account/update` | displayName/color/syncInterval/mailHistory/signature；W6 起服务器字段走「同邮箱编辑」路径（§3.8），其余不支持的字段仍忽略但回 ok |
| `account/remove` | core `remove_account` + 清理 `engine:<id>:*` 固定槽位 + 宿主连接绑定；不存在返回 -32000 |
| `account/discover` | 触发一次 core 账户同步（发现文件夹），最多等 30s，超时不报错 |
| `account/byConnection` | `engine/host-links.json` 的 connectionId → core 账户，返回带 `hostBound`/`hostConnectionId` 的 v1 `Account` |
| `connection/connect` | 幂等建号：按邮箱复用 core 账户（刷新凭据/显示名；W10 起端点/加密/用户名/jmap_url/SMTP 任一与 core 现值不同时走 `add_account_password` 同邮箱编辑重应用）或 `add_account_password`；等待文件夹出现并后台首拉。W10 起 `kind=imap/pop3/jmap`（端口缺省 993/995；jmap 必填 `jmap_url`、无 SMTP 区、以邮箱地址登录）；Graph 一律 `-32004`，文案改为引导打开插件工作台完成授权后重试 |
| `connection/disconnect` | 移除内存会话、解除绑定，账户切到 `CheckInterval::Manual` 并关 push；账户与缓存保留 |
| `connection/action` | W10 新增：宿主连接表单的自定义动作，引擎无关纯数据。当前 `prefill-preset`：读 `connection` 里的表单值（`external_config.email/kind/provider`），显式 provider 按 key 匹配、`custom` 按邮箱域名匹配 `accounts::presets()`，返回 `{success, message, fieldValues:{host,port,security,smtp_host,smtp_port,smtp_security,username,jmap_url?}}`（点按即覆盖，label/文案已说明；Graph 预设无服务器字段，返回 `kind:"graph"` 引导切换）。`fieldValues` 键必须是 manifest 已声明字段且值过字段类型校验（binding:port 需 1-65535，null=清除）。未知动作 id 报 -32000。legacy 引擎上 POP3/JMAP 的 connect/test 明确降级（`-32000`/引导文案），spec 解析层单测覆盖 |
| `settings/get\|set` | core 全局设置 + 插件侧 `pageSize` + W6 `networkProxy`/`networkProxyPasswordSaved`（独立代理 API，顶层 `proxyPassword` 控密码，§3.8）；`locale` 值域 = 7 语种 \| `"host"`（W7：跟随 DBX 宿主界面语言，core 侧表达为 `language:"system"`，双向映射）；与 bootstrap 共用 `settings::view`，legacy 独有键按默认值降级 |
| `mailbox/list` | core 文件夹（role `spam` 映射为 v1 的 `junk`）；默认只列可见文件夹，`includeHidden:true` 时返回全部并带 `hidden`/`synced` |
| `mailbox/sync` / `sync/now` | 文件夹级 `check_folder` 或账户级 `sync_accounts`；30s 超时后转后台并写 `report.errors` |
| `mail/list` | core `list_threads`，返回 v1 `ThreadItem`；`labelId` 直接限定标签；`tab`（W4-A）映射 split_id -1/-2（重点/其他） |
| `mail/thread` | core `get_thread`，返回 v1 `MessageSummary` |
| `mail/open` | core `get_body`，正文轮询至 cached（≤30s） |
| `mail/part` | 按 `attachments.id` 顺序把 v1 的附件 index 映射到 core 附件，再 `get_attachment` 取缓存文件；30MB 上限 |
| `mail/flags` | core `perform_action`（已读/未读/星标/取消星标） |
| `mail/move` | core `perform_action`（存档/垃圾/移动/复制），folder id 经 `recent_move_targets` 与 legacy 名回退解析 |
| `mail/markAllRead` | W4-A：core `mark_all_read`（`updated` 先按同 scope 走 `list_threads` 累加 `unread_count`）；legacy 直写 messages 表（`db::mark_all_read`） |
| `mail/routeTab` | W4-A：core `route_thread_to_tab`（target 仅 important/other）；legacy -32004；demo 走 `mailExtraHandlers` |
| `highImportance` | W4-A：`ThreadItem`/`MessageSummary`/`MessageDetail` 补 `highImportance` 位（会话层取 core `ThreadSummary`，消息层经 `repo::messages::importance` 补齐；legacy 恒 false） |
| `mail/labels` | core `perform_action` 的 `add_label`/`remove_label`；按 `threadIds`（优先）或 `messageIds` |
| `account/settings` / `account/settingsSet` | core `AccountConfig.settings`：历史范围、下载策略、检查间隔、推送、已发送副本、订阅文件夹、邮件格式、纯文本回复（W6）、已读回执 |
| `account/autodiscover` | 引擎无关的 Thunderbird autoconfig 探测（`engine/autodiscover.rs`，5s 超时，不可达返回可读中文错误） |
| `account/localMail` / `account/createPop3` / `account/createJmap` / `account/color` | W4-D/W5-B：`repo::local::ensure`（幂等建号）/ `add_account_password(Pop3)` / `add_account_password(Jmap)` / `set_account_color`；legacy 按 §3.7 降级 |
| `profile/list\|save\|delete` | W4-D：core `settings.mail_profiles` 管理（`save_mail_profile` + `assign_account_profile` 差量折算 `accountIds`）；legacy -32004 |
| `search/saved` / `search/save` / `search/delete` | core `Settings.saved_searches`：名称 + 查询串（同一搜索语法），可选 profile 绑定 |
| `rules/list` / `rules/save` / `rules/delete` | core 收件规则表：名称、账户（null=全部）、条件、动作、`stop`；新建 `id=0` |
| `rules/enabled` / `rules/reorder` | core `set_mail_rule_enabled` / `reorder_mail_rules`（`ids` 覆盖全部规则） |
| `rules/matches` / `rules/run` | core `mail_rule_matches` / `run_mail_rule`：预览命中数与立即执行，动作进待同步队列 |
| `label/list\|save\|delete` | core 标签表（含账户标签与自动分类）；自动分类不可删 |
| `identity/list\|save\|delete\|default` | core `sender_identities`：发送身份/别名、每身份自动 Cc/Bcc（provider 身份仅可改 copies）；`default` 写 `default_sender_email` |
| `signature/list\|save\|delete` | core `signatures`：命名签名 + 账户级新邮件/回复默认 |
| `snippet/list\|save\|delete\|use` | core `*_snippets`：模板/快速回复，`use` 计数 |
| `mail/snooze\|unsnooze\|snoozed` | core `perform_action`（Snooze/Unsnooze + `wake_at`）与 `list_threads(View::Snoozed)` |
| `mail/reminderSet\|reminderDismiss\|reminders` | core `set_reply_reminder` / `dismiss_reply_reminder` / repo 列表 |
| `mail/laterCounts` | 已稍后/提醒/已定时三徽标（core 一次拉齐） |
| `outbox/scheduled\|reschedule\|sendNow\|cancelScheduled` | core `scheduled_sends` / `reschedule_send` / `send_now` / `cancel_scheduled_send` |
| `mail/search` | 结构化 `SearchQuery`（camelCase，前后端镜像）编译为 core 语法下推；`applied: 'server'\|'local'` |
| `mail/searchServer` | core `search_server`，每账户每页 25 条，游标透传 |
| `search/savedCounts\|moveSaved` | core `saved_search_counts` / `move_saved_search` |
| `rules/serverStatus\|putOnServer` | core `server_rules` / `put_rules_on_server`（Sieve 状态与上传，`ServerRulesAnswer` 三态） |
| `rules/fromMessage\|fromThread` | core `rule_from_message` / `rule_from_thread`（id=0 规则草稿） |
| `mail/source` | 原始邮件 RFC822（core `raw_path` 有界读取，2MB 截断 + `truncated`） |
| `compose/send` / `draft/save` 增量 | 新增可选 `fromEmail`（逐封 From；缺省用账户默认身份，core 校验授权） |
| `undo/last\|action` | core `undo_last` / `undo_actions`（撤销归档/删除/移动/标签/稍后/发送等手势，30s 窗口） |
| `notify/list\|dismiss\|read` | 应用内通知中心：读 `notification_outbox`（聚合/撤回/已读联动 mail flags） |
| `mail/receiptStatus\|readReceipt` | core 回执请求判定与 `answer_read_receipt`（一次性标记） |
| `account/folderRoles\|folderRoleSet` | core `account_folder_roles` / `set_account_folder_role`（IMAP，sent/drafts/trash/spam/archive） |
| `account/network\|networkSet\|networkCheck` | core `account_network` / `set_account_network` / `set_account_server_timeout` / `check_network`（代理 `{"use":…}` 形状；超时白名单 30/60/120/300；**W8 起** `networkSet` 的密码指令在顶层 `password`，`settings.password` 兼容；**W9-K8 起** `own` 代理未设用户名（user 空白）时提交密码报 `-32602「代理未设置用户名时无需密码」`——core 对空用户静默丢弃，显式拒绝避免误以为已保存） |
| `account/autoReply\|autoReplySet\|autoReplyCheck` | core 自动回复（Gmail/Microsoft/JMAP 服务端直存；IMAP 走 Sieve 可能 `ask` 确认；capability: server/sieve/none） |
| `storage/stats\|snapshot\|cleanup\|cleanupSet\|cleanupRun` | 统计（数据目录+每账户消息体积口径）、core `create_database_snapshot` / `set_folder_cleanup` / `empty_old_mail` |
| `account/exportMail\|importPreview\|import` | core `export_account_mail`（仅 POP3/本地）、`mail_import::scan_folder`+`import_mail`（Thunderbird/Apple/Outlook/mbox/备份，两阶段）、`import_account_configs` |
| `calendar/*`（19 方法） | connections 三源（CalDAV 同步；Google/Microsoft/Teams 复用 oauth begin/poll 形状）、list/save/default、events（core 已展开重复实例）、eventSave/Delete、rsvp/invitationAdd/invitation、sync、settings（邀请策略）；重复规则/事件提醒/日历改名删除为显式降级 |
| `contact/*`（17 方法） | CardDAV 同步（google 两段式 pending+connectStatus）、list/save/delete、suggest/autocomplete、photo、vCard importPreview/import/export、resolve（revision 乐观锁）、addressbooks、clearSuggestions |
| `ai/*` | AI 生成由 **DBX 内置 AI** 完成（前端 `host.ai.listModels` / `host.ai.generateText`，清单权限 `host.ai`）；sidecar 不再保存地址/密钥、不再外发。保留 `ai/status {available,privacy}`、`ai/privacySet {allow}`；生成拆两步：`ai/prepare {kind,...}` → `{prompt,state}`（kind = summarize/quickReplies/draft/rewrite/answer/signature/learnVoice/command/ask/planAutomation），`ai/complete {kind,raw,state}` → 旧 `ai/*` 同形结果（`draft` 额外返回 `subject/to/cc/bcc`，其中地址只保留本地候选白名单内的收件人；`prepare` 接受前端解析后的 `locale`，摘要/起草等生成语言跟随界面语言）。隐私开关为插件侧布尔（`ai-privacy.json`，默认关），关闭时以 `AI_PRIVACY_DISABLED` 前缀 -32000；无模型由前端以 `AI_NOT_CONFIGURED` 提示。`ask` 为单轮 RAG（保留种子检索与引用，不再多轮工具检索）；`usage` 移除（宿主不返回 token）；翻译的 `model` 服务随直连 AI 移除，保留 DeepL / LibreTranslate |
| `translation/*`（6 方法） | 独立翻译域：settings/key（deepl/libretranslate，密钥只写不读；`model` 服务已随直连 AI 移除，设置时返回 -32602）/targets/offer（本地检测零外发）/translate（core 净化管线 HTML） |
| `files/*`（8 方法） | JMAP/WebDAV 存储域（core FilesService）：capabilities/list/search（附件 FTS）/download/upload/offlineSet；-32006 过大、-32007 无链接服务；legacy -32004 |
| `link/*`（3 方法） | core `links`：list/add（Nextcloud 应用密码直连）/remove/share（≤5GB） |
| `agent/*`（7 方法） | core `update_agent_access`/`agent_activity`/`undo_agent_activity`：三开关（readable/writable/draftsOnly，哨兵区分未配置）、工具目录 20 条、活动日志（含 refused）与撤销/清空；W4-E 追加 `agent/config`/`agent/configSet`（见下节） |
| `mailbox/create\|rename\|delete` | core `create_folder`/`rename_folder`/`delete_folder`，系统文件夹由 core 拒绝 |
| `mailbox/hidden\|synced` | core `set_folder_hidden`/`set_folder_synced`（IMAP） |
| `unsubscribe/offer\|run` | core 两阶段退订：offer 只读本地邮件头；run 才发一键请求/退订邮件 |
| `block/offer\|sender\|unblock\|list` | core 黑名单；`block/sender` 会把该地址的收件箱邮件移到垃圾箱 |
| `compose/send` | core `save_draft` + `queue_send`（撤销窗口内可取消） |
| `draft/save\|list\|delete` | core 草稿 API，返回 v1 `Draft` |
| `outbox/list\|cancel\|retry\|delete` | core `scheduled_sends` / `cancel_send` / 重发 |
| `mcp/*` | 工具面 20 个（W4-E 起含 mailbox_folders/contact_lookup/draft_send/calendar_delete）在 flectar 模式下整体切到 core；既有工具名/参数/返回形状与 legacy 一致；逐工具权限门卫见下节 |

### 7.1 `agent/config`：MCP 工具权限模型（W4-E）

逐工具权限快照，持久化在 `<plugin-data>/engine/agent_config.json`
（机制同 `prefs.json`：缺失/损坏回默认，写失败降级为内存态）。
默认值：全部 20 个工具 `enabled=true`；`requiresApproval` 仅
`draft_send` / `calendar_delete` 默认 `true`。

- `agent/config {}` → `{updatedAt: number|null, tools: [{tool, enabled, requiresApproval}]}`；
  `updatedAt=null` 表示从未配置过。
- `agent/configSet {reset:true}`（全部恢复默认）或
  `{tool, enabled?, requiresApproval?}`（单项补丁）或
  `{tools:[{tool, enabled?, requiresApproval?}]}`（批量逐项合并）→
  同 get 形状（另附 `config` 包裹，与 `agent/accessSet` 的返回习惯一致）。
  每个补丁项至少给 `enabled`/`requiresApproval` 之一；未知工具报 `-32602`。

运行时门卫（`mcp/call` 分发处统一执行，legacy 引擎按同一配置文件过滤、
不记活动）：

1. **禁用**：`enabled=false` 的工具调用直接报 `-32602`，消息为
   `工具已被禁用：<tool>（设置 → Agent 访问可重新开启）`，并记一条
   `refused` 活动到 agent 活动日志。
2. **审批**：`requiresApproval=true` 的工具，**生效调用**未带参数
   `approve:true` 时报 `-32000`，消息前缀 `approval required：`，同样记
   `refused` 活动。生效调用判定：两阶段写工具（mail_draft/mail_snooze/
   rules_create/calendar_event_create/contact_save）只在 `execute:true`
   时算生效（预览免审批）；`mail_send` 只在非 `dryRun:true` 时算生效；
   其余工具（只读组与一次性生效的 draft_send/calendar_delete）每次调用
   都算。dry_run 两阶段语义保持不变。
3. `approve` 是全局接受的元参数（与宿主注入的 `connectionId` 同类，只
   消费不透传），不进入各工具的严格参数校验。

W4-E 新增工具（均默认引擎专属，legacy 返回 `-32004`）：

| 工具 | access | 参数 | 语义 |
| --- | --- | --- | --- |
| `mailbox_folders` | read | `accountId?` | 按账户分组的邮箱/文件夹清单（含 unread/total），要求可读 |
| `contact_lookup` | read | `query, accountId?, limit?` | 按姓名/邮箱查联系人（词匹配，默认 8 条上限 50，精简字段），要求可读；数据源是通讯录记录（`contact/save` 的落点） |
| `draft_send` | write | `draftId, approve?` | 发送已有草稿（`mail_draft` execute 的产物），走 compose 发送封装（save_draft+queue_send+撤销窗口）；一次性生效，默认需审批 + 要求可写 + 仅草稿模式开启时拒绝 |
| `calendar_delete` | write | `id, notify?, approve?` | 删除日程（`notify` 默认 false，不通知参会人）；一次性生效，默认需审批 + 要求可写 |
| 事件 | `CoreEvent` → `event` 通知；映射 11 类，日历/联系人/AI 丢弃 |

接口新增字段均为可选、向后兼容：`ThreadItem.labelIds`、`Mailbox.canCreateChildren/canRename/canDelete`；
新域方法（label/mailbox 管理、safety、identity/signature/snippet、snooze/reminder/laterCounts、outbox/scheduled*、search 扩展、source、undo/notify/receipts、account 深度与存储导入、calendar、contact、ai/translation、files/link、agent）在 legacy
模式返回 `-32004`（旧引擎没有对应表/远端能力）。

仍走 legacy（默认引擎下只有明确的边界场景）：

- `contacts/*`（联系人域不在本次范围）、`account/test`（IMAP 探测，两种模式共用）。
- `mail/import` / `mail/export` 在 flectar 模式返回 `-32004`（直接写 legacy 表会产生
  看不见的数据；迁移走 `tools/migrate`）。
- `connection/test` 是引擎无关的 IMAP/SMTP 探测，两种模式共用。W10 起
  `smtp_host` 留空的仅收信账户跳过发信探测，并在 message 注明
  「发信未测试（未配置 SMTP）」；SMTP 独立凭据（`smtp_username` config /
  `smtp_password` secret）非空时用独立凭据探测发信。POP3/JMAP 没有
  IMAP 探测通道，返回引导文案（凭据校验在 `connection/connect` 建号时完成）。
- `connection/connect` 的 Graph 分支：`auth_mode=app`（纯后台）默认走**快速重连**——
  同邮箱已有 Graph 账户且本次读的还是同一个邮箱时，注册只覆盖内存覆盖层并立刻返回，
  联网校验与文件夹发现交给后台（宿主必须等 connect 返回才建工作台 tab，探测会让 tab
  晚 1-2 秒出现；凭据失效以 `account/state` 的 `syncError` 在 tab 里呈现）。首次建号、
  改了读取的邮箱（core 会拒绝指向另一个用户的邮箱）、或同邮箱账户不是 Graph 时才走
  core `add_graph_app_account`（幂等：同邮箱 Graph 账户原地重新登记，保留缓存与已读状态；
  联网探测，secret 错误直接失败且不建账户），client secret 只放内存覆盖层
  （`Slot::GraphApp` 注册 JSON；core 调用被包在「只进内存」写入作用域里，宿主的
  注册信息从不落盘，崩溃/被杀也无副本；复用向导/迁移账户时它们自己持久化的注册
  原样保留，断开后账户回落到自己的注册，所以断开对这类账户**不等于撤销访问**，
  `connection/disconnect` 的响应会带说明）。
  快速重连不等文件夹发现：`connect` 返回后由后台线程等首轮文件夹（上限 10s）再触发
  首拉；首次建号仍等文件夹落地后才返回。
  `auth_mode=browser` 返回 `-32004`——宿主连接生命周期里没有浏览器交互，授权在
  插件工作台里用 `account/oauthBegin` 完成。

已知降级（core 模型不提供或本期未映射）：

| 字段/能力 | 现状 | 影响 |
| --- | --- | --- |
| `inReplyTo` | 空串（core 把 In-Reply-To 并入无序 `message_refs`） | 回复引用头只能靠 `references` 近似 |
| `uid` / `messageId` / `size` / `references` | 已补齐（读 core `messages`/`message_refs`） | — |
| 文件夹 `total` | 会话数近似；限 80 个文件夹 / 2s 预算，超限留 0 | 与 legacy 的“消息数”口径不同 |
| `Settings.pageSize` | 插件侧界面偏好，持久化在 `<plugin-data>/engine/prefs.json`，与 core 设置合并返回 | 重启/重新授权后仍保留 |
| `Settings.groupMailByDate` | 直连 core `group_mail_by_date`；列表按本地日期分节（今天/昨天/月日） | 与上游一致 |
| `Settings.previewLines` / `showAvatars` | 直连 core 的 `preview_lines`（0–3）与 `show_avatars`；列表摘要行数与头像显隐即时生效 | 与上游设置一致 |
| `rules/*` | 只覆盖应用内规则（core `mail_rules`）；core 的 `server_rules`/Sieve 下发未映射 | 服务器规则状态与「App 内运行」说明暂不展示 |
| `RuleAction::copy` | core 仅 JMAP 账户可用；本期账户为 IMAP/Graph，设置页不提供该动作 | 协议层仍接受，core 会拒绝不适用的账户 |
| `Settings.syncScope` / `initialLimit` / `layout` | 只对 legacy 引擎生效；默认引擎返回默认值，设置页不再展示 | 同步范围/回填由 core 按账户管理 |
| `SyncReport.newMessages/updated` | 固定 0（core 无此统计） | 同步报告不精确 |
| `mail/list` 分页 | 按 core 游标逐页行走实现 offset/limit；offset 上限 10000 | 深分页多几次本地查询，不再在 200 条处断裂 |
| `compose/send` 无 SMTP | 立即报错（core 要求账户配置 SMTP）；v1 是先入队后失败 | 用户会立刻看到“发件账户未配置” |
| `outbox/list` | 只含 pending/inflight/failed；取消/发送后立即消失 | v1 会保留 canceled 与 30 天内 sent 行 |
| `mail/flags.answered` | core 无对应动作，忽略 | 前端仅传 seen/flagged |
| 已存在草稿再保存 | core 不更新首次写入的 inReplyTo | 正常首次回复不受影响 |
| 草稿 `references`、发件箱 `createdAt/sentAt/attempts` | 空/0（core 不暴露） | 仅展示层字段 |
| `mail/list` 的 `query` | 走 `search_chronological_page`（时间序，与追加分页一致），忽略 view/folder | 搜索与筛选组合待补 |
| 账户 `signature` 写入 | 写 core 签名表固定 id + 默认签名 | 多签名管理未接 |
| `SecretStore` 槽位清理 | 只清固定槽位；`caldav_password:<id>` 交由 core 处理 | 邮件域无影响 |
| 宿主连接凭据 | 只驻 core `CredentialStore` 的**内存覆盖层**（来源是 DBX 连接存储）；新建宿主账户会删除 add 时落下的持久化副本 | 断开即丢凭据；重启后由 `connection/connect` 重新注入。向导账户的持久化凭据不受影响 |
| 宿主连接 SMTP 独立凭据（W10） | `smtp_username`（binding:config）/`smtp_password`（binding:secret）同「内存覆盖层」语义（core `Slot::SmtpPassword` / legacy 会话表）；空值=沿用共享凭据，且表单无法区分「未填」与「清除」——空值一律不动已存值，清除走插件内服务器设置 | 独立发信凭据不落盘；断开后回落共享凭据 |
| 宿主连接端点重应用（W10） | 复用分支检测端点/加密/用户名/jmap_url/SMTP/协议漂移，有漂移走 `add_account_password` 同邮箱编辑；宿主来源账户（`host-links` 命中）编辑后删除重落的持久化密码副本维持「凭据只在内存」，向导复用账户保留持久化副本（编辑已把它更新为宿主当前值，断开仍可用） | 宿主在表单改服务器/端口后重连即生效，不再需要删号重建 |
| 宿主连接断开 | 置 `CheckInterval::Manual` + `push=false`，丢弃内存凭据，账户/缓存保留 | 重连即恢复自动检查 |
| 旧库迁移失败 | 留在 `engine/migration.failed`，不阻断启动；修复旧库后重启会重试（纯后台账户的联网探测失败也走这里） | 机密客户端 Graph 账户需重新授权 |
| 宿主 Graph 连接（浏览器授权模式） | `connection/connect` 返回 `-32004`（生命周期无浏览器交互） | 在插件工作台里完成授权；或改用 `auth_mode=app` 纯后台 |
| 纯后台 Graph（client_credentials） | 已支持（向导 / 宿主连接 / 旧库迁移）；宿主连接的 secret 只在内存，重启后需宿主重发 `connection/connect` | 重新指向别的目标邮箱需删号重建（已缓存邮件 id 属于旧邮箱） |
| 旧库 Graph 账户 | 不自动迁移；`engine/status.legacyGraphAccounts` 告警 | 重新授权一次即可由新引擎接管 |

验证基线：`cargo test` **133 项全绿**；`npm run engine-check`（默认引擎，26 项）全部通过；
四组 Dovecot 实邮端到端：
- 只读 13 条事件；
- 纵切 2 共 16 项断言（bootstrap/未读徽标/更新/重启持久化/删除）；
- 写链路 16 项断言（flags/move/草稿闭环/发件箱/真实 SMTP 投递/sink 收到 1 封）；
- MCP 10 项断言（工具清单/文件夹/列表/读信/标记已读/dryRun 不入队）；
- 宿主生命周期 26 项断言 + 1 项 SKIP（connect/test 形状、hostBound/byConnection、
  邮件同步、附件 `mail/part`、bootstrap 作用域、幂等重连、重启后链接与设置
  持久化、disconnect 停自动检查、重连复用账户、Graph -32004）。SKIP 的是自签 Dovecot 的
  `connection/test` 正向探测（legacy TLS 按设计不跳过校验），失败形状已断言。
凭据为本地 AES-GCM 密文，未落明文。

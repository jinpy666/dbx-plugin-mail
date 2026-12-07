# vendor 本地补丁

`scripts/vendor-flectar.sh` 在 clone 钉定的上游 commit 之后，按文件名顺序把本目录的
`*.patch` 用 `patch -p1`（相对 `vendor/flectar/`）打上去；任一补丁无法应用就中止，
**不会静默丢补丁**。上游 bump 时先逐个复核补丁是否仍需要、是否仍能干净应用。

| 补丁 | 作用 |
| --- | --- |
| `0001-resume-account-public.patch` | `Core::resume_account` 提升为 `pub`，旧库账户迁移后清 `needs_reauth` 并启动同步（上游无公开等价 API） |
| `0003-graph-app-only-protocol.patch` | Graph 纯后台协议：对**上游已有文件**的改动（19 个文件） |
| `0004-graph-app-only-new-files.patch` | Graph 纯后台协议：**纯新增文件**（`graphmail/`、`sync/graph/`、迁移 `080_graph_app_only.sql`） |

## 新增补丁的流程

1. 在 `vendor/flectar/` 里改源码并验证。
2. 以干净的上游 checkout 为基准生成 `-p1` 补丁（`git diff --no-index --src-prefix=a/ --dst-prefix=b/`），
   顶部写 `Subject:` 与理由。
3. 用 `scripts/vendor-flectar.sh --force` 在临时副本里重放，`diff -r` 应与工作树一致。

## 迁移编号：本地 080 槽位属于我们

`0004` 的 `080_graph_app_only.sql` 已随发布版本走到 `user_version = 80`，**80 这个槽位
永远属于我们**。上游自己也出现 >= 080 的迁移时，把上游文件整体后移一位，映射写在
`scripts/vendor-patches/migrations-shift.txt`：

```
080_server_rule_mirrors.sql 081_server_rule_mirrors.sql
```

脚本的顺序是：clone → 核对上游每个 >= 080 的迁移都在映射里（漏登记直接报错）→
叠补丁 → 按映射改名 → 检查编号无重复。`0003` 里的 `include_str!` 写的是**新名字**
（`081_server_rule_mirrors.sql`），所以改名必须发生在补丁之后、编译之前。

下次上游再加迁移（例如 081）时：加一行 `081_xxx.sql 082_xxx.sql`，把 `0003` 里新增
迁移的注册行从 081 改成 082，重新生成 `0003`，覆盖 `vendor/flectar` 后重跑验证。

## 0003 / 0004：Microsoft Graph 纯后台（client_credentials）邮件协议

给默认引擎（flectar core）加 `MailProtocol::Graph`：租户 + 应用（client id / secret）
直接读写指定邮箱，没有浏览器、没有 refresh token。上游 core 的 Microsoft 邮件只有
IMAP + XOAUTH2（委派令牌），Exchange 的 IMAP/SMTP 不接受应用令牌，只有 Graph REST
能用，所以必须在 core 里新增一条邮件传输，而不是只加一个授权方式。

- `0003`：对**上游已有文件**的改动（19 个文件，含 `search/server.rs` 的 Graph KQL 翻译、
  `db/repo/folders.rs` 的 `graph_id`/`upsert_graph`）。
- `0004`：**纯新增文件**（`graphmail/`、`sync/graph/`、迁移 `080_graph_app_only.sql`）。

`0004` 覆盖的能力：文件夹发现与增量同步、读正文/附件、旗标、移动/归档/垃圾/删除/永久删除、
发信（Sent Items 副本按 Message-ID 认领）、服务端搜索（`$search` 分页）、文件夹增删改、
草稿 MIME 上传/替换/删除（按 Message-ID 幂等）。

重新 vendoring 时最可能冲突、需要人工复核的位置（按风险排序）：

1. **迁移号**：见上一节。080 重建 `accounts` 表（放开 `mail_protocol`/`provider` 约束）：
   上游以后若再改 `accounts` 的列或约束，要把新列补进 `080_graph_app_only.sql` 的重建语句。
   `GraphAppOnly` 应用时若库已含 `graph` 协议只推进 `user_version`、不重建（兼容按旧号
   078 跑过 Graph 的旧库）。
2. **`MailProtocol` 的穷尽 `match`**（`lib.rs` 约 20 处，另有 `agents`、`db/repo/*`、
   `mail_import`、`network`、`queue`、`sender_identities`、`sync/*`、`transfer`、
   `mark_all_read`）：上游新增任何按协议分支的代码，编译器会在这些位置报
   `non-exhaustive patterns: Graph not covered`——这是设计目的，按语义补分支即可。
   注意 `mark_all_read.rs` 和 SQL 里按字符串比较协议的地方（`'imap'`、`"gmail"`）
   编译器**不会**提醒，重新 vendoring 后要 grep 一遍。
3. **`lib.rs` 里的 Graph 账户 API**（`add_graph_app_account` 等）、文件夹三臂
   （新建/重命名/删除）、草稿动作入队（`save_draft` / `delete_draft`）和孤儿原件清扫
   （`DURABLE_ORIGINAL_SUFFIXES` 数组长度与其 SQL 占位符数必须一致，否则 Core 启动即失败）。
4. **`sync/graph/actions/send.rs` 发送前撤掉服务器草稿**：那一步让「发送后本地收尾失败」
   的草稿仍能被 Sent Items 的副本认领（`ingest::unfinished_send` 只认没有 Graph id 的
   草稿）。不要去掉，也不要把服务器草稿的删除挪到 `finish_sent` 之后。
5. **`search/server.rs`**：Graph 表达不了的搜索条件必须**放宽**（`Part::unsearchable`），
   不要为了精确而发 Graph KQL 不支持的属性（`$search` 对未列出的属性行为不定）。

补丁不碰的约束：`graphmail/endpoints.rs` 的端点覆盖仅在 debug 构建且显式设置
`DBX_MAIL_TEST_ENDPOINTS=1` 时生效，release 构建永远只连微软固定端点——不要放宽。

验证补丁完整性的方法（不碰真实目录）：把 `scripts/` 拷到临时目录跑
`vendor-flectar.sh --force`，再 `diff -r` 与 `vendor/flectar`，除 `UPSTREAM.md`
的生成日期外应逐字节一致。网络拉不动 GitHub 时，可按同样方式手工重放：
干净的上游树 → `0001` → `0003` → `0004` → 按 `migrations-shift.txt` 改名，再 `diff -r`。

## 上游已自行吸收的补丁（本次升级删除）

`9d738e3 → 1977d5f2` 之间上游把两个补丁的修复做进了自己的代码，因此删除：

- `0002-find-by-mailbox-null-email.patch`：上游改为
  `SELECT id, email FROM accounts WHERE mail_protocol <> 'local'`，本地邮件行不再进入
  邮箱查找，NULL email 的毒行问题从根上消失（等价行为）。
- `0005-safe-attachment-filename.patch`：上游 `safe_filename` 与我们的回填逐字一致
  （Windows 保留字符/设备名、按字节截断、落盘前 `path.parent()` 断言），
  `safe_filename_tests` 也在上游。

## 本次升级（`9d738e3` → `1977d5f2`）实测结论

- pin 前进 4 天，259 个提交里绝大部分是 ohos / l10n / Slint-blitz UI 噪音；core 实际
  差异 63 改 / 23 增 / 0 删，逐文件按 blob 哈希复核过。
- 补丁冲突只有 4 处，均已手工合并进 `0003`：
  1. `db/migrations.rs`：上游新增自己的 080 → 改为 081（见上节）；
  2. `sync/engine.rs`：上游把 Gmail 拆出（`server_rules::watch`）、JMAP 多一个
     `folder_checks` 参数，Graph 臂并列放在两者之间；
  3. `sync/mod.rs`：上游把 Pop3/Local 草稿规则改成 `Ok(!creating()?)`，Graph 并入同一臂；
  4. `lib.rs`：`graph_token_with_consent` 被上游重构成 `graph_token_with_consents`，
     「应用令牌没有浏览器授权」的守卫挪进新函数（**别让它落进 `delete_event`**：
     旧补丁的上下文会被模糊匹配到那里，编译失败）。
- 上游新公共枚举（Gmail/Outlook 服务端规则）：`ServerRulesState::{Allow,Changed,Alongside}`、
  `RuleHereWhy::{Text,Address,Combined,Size,Order}`、`ServerRulesAnswer::RunAlongside`。
  我们这边已同步 backend `answer_from`、前端 TS union、`RulesPanel` 徽标/确认流程与七语文案。
  这些状态只对 `(Gmail, MailProtocol::Gmail)` / `(Microsoft, MailProtocol::Imap)` 产生；
  我们 Gmail 走 IMAP、微软走 Graph 纯后台，**暂无触发路径**，`Core::allow_rules_on_server`
  未接 RPC（接了也只会返回「该服务器的规则不需要询问」）。
- 其它会真实到达用户的上游变化：日历提醒（`calendar_{007..011}` 迁移、提醒 snooze/dismiss
  跨设备）、单次事件改写（`UpdateEventArgs::{occurrence,series}`，已按参数原样透传）、
  本地邮件首个文件夹与建文件夹、草稿/垃圾箱与定时发送的排队修正、mime 嵌套引用剥离样式表。
- 验证：backend `cargo test` 465 通过；core lib 1939 通过、4 项环境失败（3 项缺 GnuPG、
  1 项要求上游 `.cargo/config.toml` 的 `DEFAULT_PCACHE_INITSZ=0`，与上一批相同）；
  `npm run check`（typecheck + manifest + backend tests）、`npm run build`、
  `sanitize-check` 通过；引擎冒烟全绿（`engine-check`、`graph-app-check` 88/88、
  `graph-app-followups` 33/33、`graph-app-edge-actions` 25/25、`graph-app-edge-sync` 42/42、
  `sidecar-check`）。这些脚本需要 `DBX_MAIL_SECRET_FILE=1`：否则第二个账户的密码写入
  会触发 macOS 钥匙串授权弹窗，无人值守时表现为 `account/add` 超时（环境问题，不是回归）。

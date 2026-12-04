# vendor 本地补丁

`scripts/vendor-flectar.sh` 在 clone 钉定的上游 commit 之后，按文件名顺序把本目录的
`*.patch` 用 `patch -p1`（相对 `vendor/flectar/`）打上去；任一补丁无法应用就中止，
**不会静默丢补丁**。上游 bump 时先逐个复核补丁是否仍需要、是否仍能干净应用。

| 补丁 | 作用 |
| --- | --- |
| `0001-resume-account-public.patch` | `Core::resume_account` 提升为 `pub`，旧库账户迁移后清 `needs_reauth` 并启动同步（上游无公开等价 API） |
| `0002-find-by-mailbox-null-email.patch` | 「本地邮件」账户行 email 为 NULL；`find_by_mailbox` 读 `Option<String>`，避免该行在场时 `add_account_password` 永久失败（W9-K1，dbx-mail#K1） |
| `0005-safe-attachment-filename.patch` | 回填上游 `9bfc88a0`/`2ddc302a`：`safe_filename` 套用 Windows 规则（`:` 盘符、保留设备名）、按字节截断，落盘前断言仍在附件目录内（pin 仍是 9d738e3） |

## 新增补丁的流程

1. 在 `vendor/flectar/` 里改源码并验证。
2. 以干净的上游 checkout 为基准生成 `-p1` 补丁（`git diff --no-index --src-prefix=a/ --dst-prefix=b/`），
   顶部写 `Subject:` 与理由。
3. 用 `scripts/vendor-flectar.sh --force` 在临时副本里重放，`diff -r` 应与工作树一致。

## 核对过、无需补丁的路径

- 建号校验：`check_imap_smtp`（lib.rs:2542）登录后已 `SELECT INBOX` 并传播失败（W9-K4 评审要求的行为上游已有）。
- POP3 `probe` 在 CAPA 未宣告时也已发 `unique_ids()`。
- `account_from_row` / `config_from_row` 等其余 getter 只服务带 `mail_protocol <> 'local'` 过滤的查询，不受 NULL 影响。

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

1. **迁移号 080**（`db/migrations.rs` 注册 + `080_graph_app_only.sql`）：迁移按数组顺序、
   序号即 `user_version`。Graph 迁移始终排在本地列表末尾；上游一旦自己有 ≥080 的迁移，
   两条线会在同一个版本号上分叉，`scripts/vendor-flectar.sh` 在叠补丁**之前**检查并直接
   报错，需要把 Graph 后移并更新守卫。迁移用 `GraphAppOnly` 应用：`accounts` 已含
   `graph` 协议时只推进 `user_version`、不重建。这让按旧号 078 跑过 Graph 的
   `user_version=78` 旧库，在补跑上游 078/079 后能安全跳过重复重建。
   080 重建了 `accounts` 表（放开 `mail_protocol`/`provider` 约束）：上游以后若再改
   `accounts` 的列或约束，要把新列补进 080 的重建语句。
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

## 0005：安全回填（pin 保持 9d738e3）

上游 `v0.1.0-beta.1`（`2e1f2305`）修了两个附件缓存文件名问题，我们只把这一块
回填进 vendor，不整体升级（其余安全修复在它们的 Slint/blitz 渲染器和
`sanitize_html` 里，我们的读者是浏览器 + DOMPurify，不适用）：

- 原 `safe_filename` 只替换 `/ \ NUL`；Windows 上 `dir.join("C:x")` 会丢掉目录，
  发件人可控的名字能写穿附件缓存（`Core::get_attachment` 的落盘路径，上游 high）。
- 名称按 200 字符而非字节截断；CJK 长名在 APFS 255 字节上限下会 `ENAMETOOLONG`。

现在按字节截断（保留 ≤16 字节扩展名）、去首尾点/空格、给 `CON`/`NUL`/`COM1` 等
Windows 保留名加前缀，并在写盘前断言 `path.parent() == dir`（不满足就报错）。
附上游同款 7 个单测（`safe_filename_tests`）。

## 下次整体升级（→ 2e1f2305 / beta.1）的实测结论

- 在 `2e1f2305` 上 `git apply --check`：`0001`/`0002`/`0004` 通过，**`0003` 三处冲突**
  （`db/migrations.rs`、`lib.rs` 的 `graph_token_with_consent` 段——上游把它重构成
  `graph_token_with_consents`、`sync/engine.rs:475`）。
- **迁移号已撞车**：上游 `080_server_rule_mirrors.sql` 与我们 `080_graph_app_only.sql`
  同为 080，正是上面第 1 条预警的情形。已安装库的 `user_version` 停在 80，重排方向应是
  **保留我们的 Graph 迁移在 80、把上游的重命名成 `081_server_rule_mirrors.sql`**
  并同步改 `include_str!` 与注册顺序、更新 `scripts/vendor-flectar.sh` 的守卫；
  否则老库会跳过新迁移（或重复跑 Graph 重建）。
- 上游新增公共 API 只有 `Core::allow_rules_on_server(account_id, open_url)`；它只在
  `(Gmail, MailProtocol::Gmail)` 与 `(Microsoft, MailProtocol::Imap)` 生效，
  我们 Gmail 走 IMAP、微软走 Graph，**暂无触发路径**，升级时可先只同步类型枚举
  （`ServerRulesState::{Allow,Changed,Alongside}`、`RuleHereWhy::{Text,Address,Combined,Size,Order}`、
  `ServerRulesAnswer::RunAlongside`）。

补丁不碰的约束：`graphmail/endpoints.rs` 的端点覆盖仅在 debug 构建且显式设置
`DBX_MAIL_TEST_ENDPOINTS=1` 时生效，release 构建永远只连微软固定端点——不要放宽。

验证补丁完整性的方法（不碰真实目录）：把 `scripts/` 拷到临时目录跑
`vendor-flectar.sh --force`，再 `diff -r` 与 `vendor/flectar`，除 `UPSTREAM.md`
的生成日期外应逐字节一致。

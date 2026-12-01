# vendor 本地补丁

`scripts/vendor-flectar.sh` 在 clone 钉定的上游 commit 之后，按文件名顺序把本目录的
`*.patch` 用 `patch -p1`（相对 `vendor/flectar/`）打上去；任一补丁无法应用就中止，
**不会静默丢补丁**。上游 bump 时先逐个复核补丁是否仍需要、是否仍能干净应用。

| 补丁 | 作用 |
| --- | --- |
| `0001-resume-account-public.patch` | `Core::resume_account` 提升为 `pub`，旧库账户迁移后清 `needs_reauth` 并启动同步（上游无公开等价 API） |
| `0002-find-by-mailbox-null-email.patch` | 「本地邮件」账户行 email 为 NULL；`find_by_mailbox` 读 `Option<String>`，避免该行在场时 `add_account_password` 永久失败（W9-K1，dbx-mail#K1） |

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

- `0003`：对**上游已有文件**的改动（18 个文件）。
- `0004`：**纯新增文件**（`graphmail/`、`sync/graph/`、迁移 `078_graph_app_only.sql`）。

重新 vendoring 时最可能冲突、需要人工复核的位置（按风险排序）：

1. **迁移号 078**（`db/migrations.rs` 注册 + `078_graph_app_only.sql`）：迁移按数组顺序、
   序号即 `user_version`。上游一旦自己有 ≥078 的迁移，两条线会在同一个版本号上分叉；
   `scripts/vendor-flectar.sh` 在叠补丁**之前**检查并直接报错，需要重新编号。
   078 重建了 `accounts` 表（放开 `mail_protocol`/`provider` 约束）：上游以后若再改
   `accounts` 的列或约束，要把新列补进 078 的重建语句。
2. **`MailProtocol` 的穷尽 `match`**（`lib.rs` 约 20 处，另有 `agents`、`db/repo/*`、
   `mail_import`、`network`、`queue`、`sender_identities`、`sync/*`、`transfer`、
   `mark_all_read`）：上游新增任何按协议分支的代码，编译器会在这些位置报
   `non-exhaustive patterns: Graph not covered`——这是设计目的，按语义补分支即可。
   注意 `mark_all_read.rs` 和 SQL 里按字符串比较协议的地方（`'imap'`、`"gmail"`）
   编译器**不会**提醒，重新 vendoring 后要 grep 一遍。
3. **`lib.rs` 里的 Graph 账户 API**（`add_graph_app_account` 等）和孤儿原件清扫
   （`DURABLE_ORIGINAL_SUFFIXES` 数组长度与其 SQL 占位符数必须一致，否则 Core 启动即失败）。

补丁不碰的约束：`graphmail/endpoints.rs` 的端点覆盖仅在 debug 构建且显式设置
`DBX_MAIL_TEST_ENDPOINTS=1` 时生效，release 构建永远只连微软固定端点——不要放宽。

验证补丁完整性的方法（不碰真实目录）：把 `scripts/` 拷到临时目录跑
`vendor-flectar.sh --force`，再 `diff -r` 与 `vendor/flectar`，除 `UPSTREAM.md`
的生成日期外应逐字节一致。

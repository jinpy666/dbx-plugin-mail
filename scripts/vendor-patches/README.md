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

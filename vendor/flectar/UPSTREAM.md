# 上游来源与版本锁定

commit: f825d45cd422284e9ed9dad3e20662157f57f107
date: 2026-11-27T16:44:20Z
upstream: https://github.com/flectar/mail
crates: flectar-mail-core (0.2.29), jmap-client (0.4.2, patched)

由 scripts/vendor-flectar.sh 生成；crates/ 下是上游源码副本，唯一改动是
flectar-mail-core/src/lib.rs 的 resume_account 可见性（pub(crate) → pub），
供旧库账户迁移后清除 needs_reauth。

## 本地补丁清单（相对 pinned commit）

1. `crates/flectar-mail-core/src/db/repo/accounts.rs:114` `find_by_mailbox`：
   email 列读成 `Option<String>`，NULL（「本地邮件」账户行，无地址）永不匹配
   查找值。上游实现整表 `row.get::<_, String>(1)`，local 行在场时任何
   `add_account_password`（同邮箱判定走这里）都会因
   `Invalid column type Null` 永久失败（W9-K1 评审，dbx-mail#K1）。
   附单测 `find_by_mailbox_tolerates_the_local_account_row`（tests 模块内）。
   同文件 `account_from_row`/`config_from_row` 等其余 getter 只服务带
   `mail_protocol <> 'local'` 过滤的查询，不受 NULL 影响，未改动。
2. 建号校验路径无补丁：核对过 `check_imap_smtp`（lib.rs:2542）在登录后
   已 `SELECT INBOX` 并传播失败（W9-K4 评审要求的行为上游已有），POP3
   `probe` 在 CAPA 未宣告时也已发 `unique_ids()`。

# 上游来源与版本锁定

commit: 1977d5f28ce660934e279de92c9eedd1c15e0322
date: 2026-12-07T14:21:05Z
upstream: https://github.com/flectar/mail
crates: flectar-mail-core (0.2.29), jmap-client (0.4.2, patched)

由 scripts/vendor-flectar.sh 生成；crates/ 下是上游源码副本，仅叠加
scripts/vendor-patches/ 下的本地补丁（重新 vendoring 会按序重放；理由写在各补丁头）：

- `0001-resume-account-public.patch`：flectar-mail-core: expose Core::resume_account
- `0003-graph-app-only-protocol.patch`：flectar-mail-core: Microsoft Graph application (client_credentials) mail protocol — changes to upstream files
- `0004-graph-app-only-new-files.patch`：flectar-mail-core: Microsoft Graph application mail — new files (REST client, sync actor, migration 080)

迁移编号：上游 >= 80 的迁移按 `scripts/vendor-patches/migrations-shift.txt`
后移一位（本地 080 槽位属于 0004 的 080_graph_app_only.sql，已发布库停在 user_version 80）。

补丁细节与「核对过但无需补丁」的路径见 `scripts/vendor-patches/README.md`。

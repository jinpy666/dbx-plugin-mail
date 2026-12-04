# 上游来源与版本锁定

commit: 9d738e3910f7531994179f05dc54e84c53260548
date: 2026-12-03T01:14:04Z
upstream: https://github.com/flectar/mail
crates: flectar-mail-core (0.2.29), jmap-client (0.4.2, patched)

由 scripts/vendor-flectar.sh 生成；crates/ 下是上游源码副本，仅叠加
scripts/vendor-patches/ 下的本地补丁（重新 vendoring 会按序重放；理由写在各补丁头）：

- `0001-resume-account-public.patch`：flectar-mail-core: expose Core::resume_account
- `0002-find-by-mailbox-null-email.patch`：flectar-mail-core: find_by_mailbox tolerates the local-mail row (NULL email)
- `0003-graph-app-only-protocol.patch`：flectar-mail-core: Microsoft Graph application (client_credentials) mail protocol — changes to upstream files
- `0004-graph-app-only-new-files.patch`：flectar-mail-core: Microsoft Graph application mail — new files (REST client, sync actor, migration 078)
- `0005-safe-attachment-filename.patch`：flectar-mail-core: attachment cache names stay one safe component（回填上游 9bfc88a0 / 2ddc302a）

补丁细节与「核对过但无需补丁」的路径见 `scripts/vendor-patches/README.md`。

# 上游来源与版本锁定

commit: f825d45cd422284e9ed9dad3e20662157f57f107
date: 2026-11-27T16:44:20Z
upstream: https://github.com/flectar/mail
crates: flectar-mail-core (0.2.29), jmap-client (0.4.2, patched)

由 scripts/vendor-flectar.sh 生成；crates/ 下是上游源码副本，仅叠加
scripts/vendor-patches/ 下的本地补丁（重新 vendoring 会按序重放；理由写在各补丁头）：

- `0001-resume-account-public.patch`：flectar-mail-core: expose Core::resume_account
- `0002-find-by-mailbox-null-email.patch`：flectar-mail-core: find_by_mailbox tolerates the local-mail row (NULL email)

补丁细节与「核对过但无需补丁」的路径见 `scripts/vendor-patches/README.md`。

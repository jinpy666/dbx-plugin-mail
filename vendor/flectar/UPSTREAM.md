# 上游来源与版本锁定

commit: f825d45cd422284e9ed9dad3e20662157f57f107
date: 2026-11-27T16:44:20Z
upstream: https://github.com/flectar/mail
crates: flectar-mail-core (0.2.29), jmap-client (0.4.2, patched)

由 scripts/vendor-flectar.sh 生成；crates/ 下是上游源码副本，唯一改动是
flectar-mail-core/src/lib.rs 的 resume_account 可见性（pub(crate) → pub），
供旧库账户迁移后清除 needs_reauth。

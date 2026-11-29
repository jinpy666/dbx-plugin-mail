#!/usr/bin/env bash
# Vendor the pinned flectar/mail engine crates into vendor/flectar/.
#
# 为什么需要 vendoring：
#   backend 侧车依赖 flectar-mail-core（path 依赖），而 core 还要求
#   1) 补丁版 jmap-client 0.4.2（core 用到了 0.4.4 没有的 ClientBuilder::proxy()），
#   2) 两个钉 rev 的 git 依赖（flectar-mail-sync-client / -crypto）。
#   vendor 子树自带 workspace 根（搬上游 [workspace.dependencies] + 只保留
#   jmap-client 的 [patch.crates-io]），上游源码本身不做任何改动。
#
# 用法：
#   scripts/vendor-flectar.sh          # 已存在且 commit 匹配则跳过
#   scripts/vendor-flectar.sh --force  # 无条件重新 clone + 覆盖
#
# 幂等标记：vendor/flectar/UPSTREAM.md 的 `commit:` 行。
set -euo pipefail

UPSTREAM_URL="https://github.com/flectar/mail"
UPSTREAM_COMMIT="f825d45cd422284e9ed9dad3e20662157f57f107"
JMAP_CLIENT_VERSION="0.4.2"

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VENDOR_DIR="$ROOT/vendor/flectar"
UPSTREAM_MD="$VENDOR_DIR/UPSTREAM.md"

force=0
for arg in "$@"; do
  case "$arg" in
    --force) force=1 ;;
    -h|--help)
      sed -n '2,12p' "${BASH_SOURCE[0]}"
      exit 0
      ;;
    *)
      echo "unknown flag: $arg" >&2
      exit 2
      ;;
  esac
done

# 幂等：vendor 子树存在且记录的上游 commit 一致就跳过（--force 覆盖）。
if [ "$force" -eq 0 ] && [ -d "$VENDOR_DIR/crates/flectar-mail-core" ] && [ -f "$UPSTREAM_MD" ]; then
  recorded="$(sed -n 's/^commit:[[:space:]]*//p' "$UPSTREAM_MD" | head -n1 | tr -d '\r')"
  if [ "$recorded" = "$UPSTREAM_COMMIT" ]; then
    echo "==> vendor: vendor/flectar/ 已是 ${UPSTREAM_COMMIT}，跳过（--force 可重建）"
    exit 0
  fi
  echo "==> vendor: 已存在的 vendor/flectar/ 记录为 ${recorded:-未知}，重新 vendoring"
fi

work="$(mktemp -d "${TMPDIR:-/tmp}/flectar-vendor.XXXXXX")"
cleanup() { rm -rf "$work"; }
trap cleanup EXIT

src="$work/upstream"
echo "==> vendor: clone $UPSTREAM_URL @ $UPSTREAM_COMMIT"
git clone --depth 1 --filter=blob:none --sparse "$UPSTREAM_URL" "$src"
(
  cd "$src"
  # 默认分支 HEAD 未必等于钉定 commit；按 SHA 补一次浅 fetch 再检出。
  if [ "$(git rev-parse HEAD)" != "$UPSTREAM_COMMIT" ]; then
    git fetch --depth 1 --filter=blob:none origin "$UPSTREAM_COMMIT"
    git checkout --detach "$UPSTREAM_COMMIT"
  fi
  git sparse-checkout set --skip-checks \
    crates/flectar-mail-core \
    crates/jmap-client \
    Cargo.toml \
    Cargo.lock \
    LICENSE \
    LICENSING.md \
    THIRD_PARTY_NOTICES.md
)

# 校验上游 jmap-client 版本（core 依赖的 proxy() 只存在于 0.4.2 补丁版）。
jmap_version="$(
  awk '
    /^\[package\]/ { in_package = 1; next }
    /^\[/ { in_package = 0 }
    in_package && /^version[[:space:]]*=/ {
      gsub(/[",[:space:]]/, "", $0)
      sub(/^version=/, "", $0)
      print
      exit
    }
  ' "$src/crates/jmap-client/Cargo.toml"
)"
if [ "$jmap_version" != "$JMAP_CLIENT_VERSION" ]; then
  echo "ERROR: crates/jmap-client 版本是 '${jmap_version}'，期望 '$JMAP_CLIENT_VERSION'" >&2
  exit 1
fi

# 上游根 Cargo.toml 的 [workspace.dependencies] 原样搬过来：两个 crate 用
# `workspace = true` 继承，缺少它 core 无法解析依赖。
workspace_deps="$(
  awk '
    /^\[workspace\.dependencies\]/ { in_deps = 1; next }
    /^\[/ { in_deps = 0 }
    in_deps { print }
  ' "$src/Cargo.toml"
)"
if [ -z "$workspace_deps" ]; then
  echo "ERROR: 上游 Cargo.toml 没有 [workspace.dependencies]" >&2
  exit 1
fi

rm -rf "$VENDOR_DIR"
mkdir -p "$VENDOR_DIR/crates"
cp -R "$src/crates/flectar-mail-core" "$VENDOR_DIR/crates/"
cp -R "$src/crates/jmap-client" "$VENDOR_DIR/crates/"
cp "$src/LICENSE" "$VENDOR_DIR/LICENSE"
cp "$src/LICENSING.md" "$VENDOR_DIR/LICENSING.md"
cp "$src/THIRD_PARTY_NOTICES.md" "$VENDOR_DIR/THIRD_PARTY_NOTICES.md"
# 许可证保留（AGPL 通知完整性）：jmap-client 为 Apache-2.0 OR MIT 双许可，
# crate 级 LICENSE-APACHE/LICENSE-MIT 随 cp -R 一并保留；本项目按 Apache-2.0 使用。

# 迁移补丁（唯一一处源码改动）：把 `resume_account` 从 pub(crate) 提升为
# public。旧库账户导入后需要「凭据已恢复」入口清 needs_reauth 并启动同步，
# 上游没有公开等价 API；行为与内部调用完全一致。
python3 - "$VENDOR_DIR/crates/flectar-mail-core/src/lib.rs" <<'PY'
import pathlib
import sys

path = pathlib.Path(sys.argv[1])
text = path.read_text()
needle = "    pub(crate) async fn resume_account(&self, account_id: i64) -> Result<()> {"
replacement = "    pub async fn resume_account(&self, account_id: i64) -> Result<()> {"
if text.count(needle) != 1:
    raise SystemExit("resume_account 签名已变化，请更新 vendoring 补丁")
path.write_text(text.replace(needle, replacement, 1))
PY

# vendor 子树的 workspace 根。上游其它 [patch]（blitz / slint / vello 等 UI
# crate）一律不搬：我们不依赖也不检出那些 crate。
{
  echo "# 由 scripts/vendor-flectar.sh 生成，请勿手改。"
  echo "# 上游：$UPSTREAM_URL @ $UPSTREAM_COMMIT"
  echo
  echo "[workspace]"
  echo 'members = ["crates/flectar-mail-core", "crates/jmap-client"]'
  echo "exclude = []"
  echo 'resolver = "3"'
  echo
  echo "[workspace.dependencies]"
  printf '%s\n' "$workspace_deps"
  echo
  echo "[patch.crates-io]"
  echo 'jmap-client = { path = "crates/jmap-client" }'
} > "$VENDOR_DIR/Cargo.toml"

{
  echo "# 上游来源与版本锁定"
  echo
  echo "commit: $UPSTREAM_COMMIT"
  echo "date: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "upstream: $UPSTREAM_URL"
  echo "crates: flectar-mail-core (0.2.29), jmap-client ($JMAP_CLIENT_VERSION, patched)"
  echo
  echo "由 scripts/vendor-flectar.sh 生成；crates/ 下是上游源码副本，唯一改动是"
  echo "flectar-mail-core/src/lib.rs 的 resume_account 可见性（pub(crate) → pub），"
  echo "供旧库账户迁移后清除 needs_reauth。"
} > "$UPSTREAM_MD"

echo "==> vendor: 完成 $VENDOR_DIR"
du -sh "$VENDOR_DIR" 2>/dev/null || true

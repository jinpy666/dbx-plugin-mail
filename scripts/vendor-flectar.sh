#!/usr/bin/env bash
# Vendor the pinned flectar/mail engine crates into vendor/flectar/.
#
# 为什么需要 vendoring：
#   backend 侧车依赖 flectar-mail-core（path 依赖），而 core 还要求
#   1) 补丁版 jmap-client 0.4.2（core 用到了 0.4.4 没有的 ClientBuilder::proxy()），
#   2) 两个钉 rev 的 git 依赖（flectar-mail-sync-client / -crypto）。
#   vendor 子树自带 workspace 根（搬上游 [workspace.dependencies] + 只保留
#   jmap-client 的 [patch.crates-io]）；上游源码只叠加 scripts/vendor-patches/
#   下的最小本地补丁。
#
# 用法：
#   scripts/vendor-flectar.sh          # 已存在且 commit 匹配则跳过
#   scripts/vendor-flectar.sh --force  # 无条件重新 clone + 覆盖
#
# 幂等标记：vendor/flectar/UPSTREAM.md 的 `commit:` 行。
set -euo pipefail

UPSTREAM_URL="https://github.com/flectar/mail"
UPSTREAM_COMMIT="1977d5f28ce660934e279de92c9eedd1c15e0322"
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
# 另在 vendor 根放一份，方便打包与合规检查不必深入 crates/。
cp "$src/crates/jmap-client/LICENSE-APACHE" "$VENDOR_DIR/jmap-client-LICENSE-APACHE"
cp "$src/crates/jmap-client/LICENSE-MIT" "$VENDOR_DIR/jmap-client-LICENSE-MIT"

# 迁移号：本地补丁新增的 db/migrations/080_graph_app_only.sql（Graph 纯后台账户：
# 重建 accounts 表放开协议约束 + folders/messages 的 Graph 列）已随发布的库走到
# user_version 80，**80 这个槽位永远属于我们**。上游自己也出现 >= 080 的迁移时，
# 上游编号整体后移一位，映射写在 scripts/vendor-patches/migrations-shift.txt；
# 叠补丁之前先核对上游每个 >= 080 的迁移都在映射里（漏登记就报错，不猜）。
GRAPH_MIGRATION=80
shift_file="$ROOT/scripts/vendor-patches/migrations-shift.txt"
migrations_dir="$VENDOR_DIR/crates/flectar-mail-core/src/db/migrations"
if [ ! -f "$shift_file" ]; then
  echo "ERROR: 缺少 $shift_file（上游 >= $GRAPH_MIGRATION 的迁移如何改名）" >&2
  exit 1
fi
unmapped=""
for file in $(ls "$migrations_dir"); do
  case "$file" in
    [0-9][0-9][0-9]_*.sql) ;;
    *) continue ;;
  esac
  number="${file%%_*}"
  if [ "$((10#$number))" -ge "$GRAPH_MIGRATION" ] \
    && ! grep -qE "^${file}[[:space:]]" "$shift_file"; then
    unmapped="$unmapped $file"
  fi
done
if [ -n "$unmapped" ]; then
  echo "ERROR: 上游迁移未在 $shift_file 登记改名：$unmapped" >&2
  echo "       本地 080 槽位已发布；给每个上游 >= $GRAPH_MIGRATION 的迁移加一行「原名 后移一位的名字」。" >&2
  exit 1
fi

# 本地补丁：scripts/vendor-patches/*.patch，按文件名顺序打在上游源码上
# （-p1，相对 vendor/flectar/）。补丁文件自带 Subject 与理由；上游 bump 时
# 任一补丁 apply 失败就必须人工复核，而不是静默丢掉。
patch_dir="$ROOT/scripts/vendor-patches"
applied_patches=()
for patch in "$patch_dir"/*.patch; do
  [ -e "$patch" ] || continue
  name="$(basename "$patch")"
  # 用 patch(1) 而不是 `git apply`：后者在仓库子目录里运行时会静默跳过子目录之外的
  # 路径（打印成功却什么都没改），vendoring 恰恰发生在子目录里。
  if ! patch -p1 -d "$VENDOR_DIR" --dry-run -s -i "$patch" >/dev/null; then
    echo "vendor: 补丁 $name 无法应用到 ${UPSTREAM_COMMIT}，请更新补丁后重试" >&2
    exit 1
  fi
  patch -p1 -d "$VENDOR_DIR" --no-backup-if-mismatch -s -i "$patch"
  applied_patches+=("$name")
  echo "==> vendor: 已应用 $name"
done

# 迁移后移：数组顺序就是 user_version，上游 >= 080 的迁移改名到 081 起，
# db/migrations.rs 里的 include_str! 由 0003 补丁按新名字写入。
while read -r from to; do
  case "$from" in ''|'#'*) continue ;; esac
  if [ ! -f "$migrations_dir/$from" ]; then
    echo "ERROR: migrations-shift.txt 里的 $from 在上游不存在" >&2
    exit 1
  fi
  if [ -e "$migrations_dir/$to" ]; then
    echo "ERROR: 迁移改名目标 $to 已存在（上游自己用过这个号？）" >&2
    exit 1
  fi
  mv "$migrations_dir/$from" "$migrations_dir/$to"
  echo "==> vendor: 迁移 $from -> $to"
done < "$shift_file"
duplicate_migrations="$(
  ls "$migrations_dir" | sed -n 's/^\([0-9][0-9]*\)_.*\.sql$/\1/p' | sort -n | uniq -d
)"
if [ -n "$duplicate_migrations" ]; then
  echo "ERROR: 迁移编号重复：$duplicate_migrations（user_version 会冲突）" >&2
  exit 1
fi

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
  echo "由 scripts/vendor-flectar.sh 生成；crates/ 下是上游源码副本，仅叠加"
  echo "scripts/vendor-patches/ 下的本地补丁（重新 vendoring 会按序重放；理由写在各补丁头）："
  echo
  for name in "${applied_patches[@]}"; do
    subject="$(sed -n 's/^Subject:[[:space:]]*//p' "$patch_dir/$name" | head -n1)"
    echo "- \`$name\`：${subject:-（无 Subject）}"
  done
  echo
  echo "迁移编号：上游 >= ${GRAPH_MIGRATION} 的迁移按 \`scripts/vendor-patches/migrations-shift.txt\`"
  echo "后移一位（本地 080 槽位属于 0004 的 080_graph_app_only.sql，已发布库停在 user_version 80）。"
  echo
  echo "补丁细节与「核对过但无需补丁」的路径见 \`scripts/vendor-patches/README.md\`。"
} > "$UPSTREAM_MD"

echo "==> vendor: 完成 $VENDOR_DIR"
du -sh "$VENDOR_DIR" 2>/dev/null || true

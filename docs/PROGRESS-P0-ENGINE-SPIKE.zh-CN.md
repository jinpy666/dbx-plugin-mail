# P0 引擎可行性报告：flectar-mail-core → DBX 邮件插件

日期：2026-11-28
上游基线：`flectar/mail` @ `f825d45cd422284e9ed9dad3e20662157f57f107`
（`flectar-mail-core 0.2.29` + 本地补丁 `crates/jmap-client 0.4.2`）
验证机：macOS arm64 / 16 核 / 64 GB / Rust stable 1.98.1

## 0. 结论

**GO（有条件）**。`flectar-mail-core` 可以作为无头引擎被 DBX 侧车直接依赖，
不需要修改上游源码；邮件主链路（启动 → 建号 → IMAP 同步 → 会话归并 →
正文缓存 → 全文搜索 → 乐观操作 → 事件推送）已在本地 Dovecot 上全绿。

条件与代价：

1. vendoring 面比"一个 crate"大：必须连同补丁版 `jmap-client` 和两个
   git 依赖（`flectar-mail-sync-client` / `-crypto`，钉 rev）一起固定。
2. `[patch.crates-io]` 同名包存在版本竞争，必须用 `=0.4.2` 精确钉住，
   否则解析到 crates.io 0.4.4（缺少 core 使用的 `proxy()`），编译失败。
3. 包体与内存显著上升（见 §2），发布策略需接受。
4. 依赖分叉需要一次性收敛（见 §5）。

## 1. 验证方式

- 上游仓库浅克隆 + sparse checkout：`crates/flectar-mail-core`、
  `crates/jmap-client`、根 `Cargo.toml`/`Cargo.lock`。
- 独立 crate `/tmp/fm-spike` 以 `path` 依赖 core（模拟插件侧车），
  不修改上游任何文件。
- 本地 `dovecot/dovecot:latest` 容器（10993/31993）承载真实 IMAP 协议，
  spike 内用 `flectar_mail_core::imap` 写入 3 封邮件（2 封同一会话）。

## 2. 实测数据

| 指标 | 实测值 | 说明 |
| --- | --- | --- |
| release 启动（空闲） | **86 ms** | `Core::start` 到可查询 |
| release 空闲 RSS | **17.2 MB** | 无账户、无同步 |
| debug 启动 | 172–320 ms | 含 tracing 初始化 |
| debug 空闲 RSS | 31.6 MB |  |
| debug 同步后 RSS | 43.3 MB | 3 封邮件、2 会话 |
| 建号（含 IMAP 登录校验） | 125 ms | 本机 Dovecot |
| 首次同步 | 402 ms | 3 封 / 2 会话 |
| 会话归并 | 通过 | `References` 正确合并 2 封 |
| 正文缓存 | ≤ 2 ms | 首轮同步内完成 |
| FTS 搜索 | 通过 | `quarterly`、`from:bob` 各 1 条 |
| 乐观归档 | 通过 | 操作后收件箱立即移除 |
| 事件总线 | 23 条 | sync_status 5、account_state 2 |
| 宿主凭据注入 | 通过 | 自建 `HostSecretStore`，未触系统钥匙串 |
| release 二进制（spike 默认 profile） | **36 MB**（strip 后 29 MB） | 现插件 backend 为 4.2 MB |
| release 二进制（插件 `opt-level="s"+lto+strip`） | **13 MB** | 2026-11-28 集成后实测；`.dbxp` **7.05 MB**（最终包） |
| 依赖数量 | 281 个（含传递） |  |
| 冷编译 | 约 8 分钟 | 16 核，含 git 依赖拉取 |

复现要点（无需改上游）：

```bash
git clone --depth 1 --filter=blob:none --sparse https://github.com/flectar/mail
git sparse-checkout set --skip-checks crates/flectar-mail-core crates/jmap-client Cargo.toml Cargo.lock
# 独立 crate 依赖 core + [patch.crates-io] jmap-client(=0.4.2)
docker run -d --name fm-dovecot -e USER_PASSWORD='{plain}pass' -p 10993:31993 dovecot/dovecot:latest
cargo build --offline   # 首次需在线解析一次
```

## 3. 六项风险核对

| # | 风险 | 结论 | 证据 |
| --- | --- | --- | --- |
| 1 | 凭据必须走宿主 secret binding | **通过** | `CredentialStore` 是公开 trait（`store/load/delete/delete_all` + `check_available` 默认实现），入口 `Core::start_mail_ui_with_credentials(paths, Arc<dyn CredentialStore>)`。spike 用自定义 `HostSecretStore`（内存 Map）完成建号，未触系统钥匙串 |
| 2 | OAuth 回环在 web 部署下断裂 | **通过** | `OAuthRedirectBroker` 可注入；trait 自带 `submit_redirect(uri)`，上游注释明确用于"浏览器与应用不在同一网络命名空间（容器/远程桌面）"；构建期 OAuth client id 可缺省，运行期用 `set_oauth_apps(google, microsoft)` 覆盖 |
| 3 | 桌面依赖导致无头不可用 | **通过** | core 内无 `dirs::` / `keyring` 直接调用；`#[cfg(desktop)]` 只包住 `Paths::default_dirs()`；spike 用 `Paths::for_tests()` 在临时目录启动 |
| 4 | 工具链（Rust 1.95 / edition 2024） | **通过** | stable 1.98.1 编译通过；插件 CI 已用 `rust-toolchain: stable`，无需钉版本 |
| 5 | 与现有依赖冲突 | **有条件** | 见 §5：5 处版本分叉；换引擎后旧 IMAP/SMTP/Graph 模块退役，冲突可收敛 |
| 6 | 包体 / 常驻内存 | **通过** | release 空闲 17.2 MB；debug 全链路 43.3 MB；插件 release profile 下二进制 **13 MB**、`.dbxp` **7.05 MB**（最终包）（原 2.5 MB）。P0 时按 spike 默认 profile 估的 30–35 MB 偏保守 |

## 4. 引入方式（已按此跑通）

```toml
# 插件 backend/Cargo.toml
[dependencies]
flectar-mail-core = { path = "vendor/flectar-mail-core" }   # 或 git+rev
jmap-client = { version = "=0.4.2", default-features = false, features = ["async", "ring"] }

[patch.crates-io]
jmap-client = { path = "vendor/jmap-client" }
```

- git 依赖：`flectar-mail-sync-client`、`flectar-mail-sync-crypto`
  （`rev = f09489df8b9c7c870e95a0421ec1818d0ff1eaf6`）。CI 必须能访问
  GitHub；离线环境需 `cargo vendor` 打包。
- 数据目录：建议 `<plugin-data>/engine/`，core 会生成
  `flectar-mail.db`、`flectar-calendar.db`、`flectar-files.db`；
  与现有 `dbx-mail.db` 并行，互不覆盖。
- 事件：`core.bus.subscribe()` 拿到 `broadcast::Receiver<CoreEvent>`，
  适配成 JSON-RPC 通知 `{"method":"event","params":{type,data}}`；
  manifest 需补 `permissions: ["host.events"]`（当前为空）。
- 启动入口按需选择：
  - `Core::start(paths)` —— 使用系统凭据库；
  - `Core::start_mail_ui_with_credentials(paths, store)` —— 宿主 secret binding；
  - `Core::start_mail_ui_with_platform(paths, store, broker)` —— 再加上自定义
    OAuth 回调代理（DBX web / 容器场景）。

## 5. 依赖分叉与退役清单

| 依赖 | 现插件 | core | 处理 |
| --- | --- | --- | --- |
| `rusqlite` | 0.32 | 0.41 | 升到 0.41；旧库可被新版本直接打开（仅文件格式兼容，schema 各自独立） |
| `mail-builder` | 1.0 | 0.4 | 换引擎后自带撰写链路，删旧用 |
| `base64` | 0.22 | 0.23 | 升 0.23 |
| `rand` | 0.8 | 0.9 | 升 0.9 |
| `reqwest` | 0.12 | 0.13 | 升 0.13（否则双 TLS 栈） |
| `lettre` | 0.11 (`tokio1-rustls-tls`) | 0.11 (`tokio1`) | 统一 feature，避免双份 |
| `keyring` | 3 | 无（注入） | 保留给旧库迁移/回滚，切干净后可删 |

换引擎后应退役的模块：`imap.rs`、`smtp.rs`、`graph.rs`、`sync.rs`、
`mime.rs`、`compose.rs`、`model.rs`（约 6.0k 行）。保留：`main.rs` 协议壳、
`mcp.rs`、`hostconn.rs`、`files.rs`、`secrets.rs`、`net_guard.rs`、`db.rs`
（仅迁移期）。

## 6. 未验证 / 遗留风险

| 项 | 状态 | 说明 |
| --- | --- | --- |
| 5 平台构建 | 未验证 | 本机只跑了 darwin-arm64；上游原生支持 Win/Linux/macOS，CI 需各平台原生 runner 复验 |
| 真实服务商矩阵 | 未验证 | Gmail / QQ / 163 / iCloud / Outlook 需真机账号；P2 闸门 |
| OAuth 真机 | 未验证 | 需要 DBX 自己的 Azure/Google client；先用 `set_oauth_apps` 注入 |
| 10 万封性能 | 未验证 | 上游有 `core_startup_probe` 夹具，P2 用同法压测 |
| 迁移脚本 | 未实现 | 账户/设置/草稿/发件箱→core schema，需 `--dry-run` + 快照 |
| Windows GnuPG / 通知 | 未验证 | PGP 依赖 GnuPG 进程，属可选能力 |
| `mail_import` 公开入口 | 未细读 | 协议文档 §6 已列为 P1 前待确认 |

## 7. 下一步（进入 P1 的条件）

1. 接受 git 依赖与 vendoring 面的供应链管理方式（`UPSTREAM.md` + 月度 rebase）。
2. 以 `docs/PROTOCOL_MAIL_V2.zh-CN.md` 为契约开始 UI 骨架；数据层先 mock。
3. 同步准备迁移器骨架（只读旧库、输出 dry-run 报告），P2 接引擎时启用。

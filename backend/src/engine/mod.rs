//! 邮件引擎壳。
//!
//! 负责「选择哪个后端、怎么把 flectar-mail-core 拉起来、事件转发，以及
//! P2 起逐步接管的方法路由」。`mail/*` 中尚未接管的业务仍由 legacy 模块
//! 实现；接管面见 [`readonly`]。
//!
//! 启动契约（P0 实测）：
//! - 入口 `Core::start_mail_ui_with_credentials(Paths, Arc<dyn CredentialStore>)`；
//! - 凭据后端是 [`credentials::SecretCredentials`]（宿主 secret binding /
//!   本地 AES 加密文件，不落明文）；
//! - core 的事件总线在启动成功后订阅并转发为协议 `event` 通知（见
//!   [`events`]）。

pub mod account_settings;
pub mod activity;
pub mod bootstrap;
pub mod compose;
pub mod convert;
pub mod credentials;
pub mod events;
pub mod folders;
pub mod hostconn;
pub mod labels;
pub mod mcp;
pub mod migrate;
pub mod oauth;
pub mod parts;
pub mod prefs;
pub mod readonly;
pub mod rules;
pub mod safety;
pub mod saved_searches;
pub mod server_edit;
pub mod settings;
pub mod write;

// B5/B6/B8/B9 批次域（集成者预埋空桩，按所有权填充）
pub mod undo;
pub mod notifications;
pub mod receipts;
pub mod auto_reply;
pub mod network;
pub mod storage;
pub mod autodiscover;
pub mod mail_extra;
pub mod pgp;
pub mod import;
pub mod calendar;
pub mod contacts;

// B12：agent/*（访问控制/活动/撤销，本批次独占 engine/agent.rs 的模块声明；
// 纯新增行，不影响其他域的路由）。
pub mod agent;
pub mod ai;
pub mod host_ai;
pub mod cloud;

// B1/B2/B3/B4/B7 批次域（B0 预埋空桩，按所有权填充）
pub mod identities;
pub mod signatures;
pub mod snippets;
pub mod snooze;
pub mod reminders;
pub mod scheduled;
pub mod search;
pub mod server_rules;
pub mod source;

#[cfg(test)]
mod graph_client_tests;
#[cfg(test)]
mod graph_sync_tests;

use std::path::Path;
use std::sync::Arc;

use flectar_mail_core::config::Paths;
use serde_json::{json, Value};

use crate::secrets::SecretStore;
use crate::RpcError;

/// vendor 的上游基线（与 `vendor/flectar/UPSTREAM.md`、P0 报告一致）。
pub const UPSTREAM_COMMIT: &str = "1977d5f28ce660934e279de92c9eedd1c15e0322";
/// `flectar-mail-core` 的 crate 版本（vendor 子树里的 Cargo.toml）。
pub const CORE_VERSION: &str = "0.2.29";
/// 协议 v2 版本号（`capabilities/get` 的 `protocol` 字段）。
const PROTOCOL_V2: i64 = 2;

/// 后端引擎选择。**默认 `flectar`**（vendored 上游引擎），`MAIL_ENGINE=legacy`
/// 只作为排障/回滚开关保留；启动失败时 main 仍会退回 legacy，避免插件整体不可用。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EngineKind {
    /// 旧 IMAP/SMTP/Graph 实现（仅显式 `MAIL_ENGINE=legacy`）。
    Legacy,
    /// vendored `flectar-mail-core`（默认）。
    Flectar,
}

impl EngineKind {
    pub fn as_str(self) -> &'static str {
        match self {
            EngineKind::Legacy => "legacy",
            EngineKind::Flectar => "flectar",
        }
    }

    /// 只有显式 `legacy`（大小写与空白容错）才退回旧实现；缺失、空值或未知
    /// 值一律用新引擎——这是插件的默认行为，不再是灰度开关。
    fn from_value(value: Option<&str>) -> Self {
        match value.map(str::trim) {
            Some(value) if value.eq_ignore_ascii_case("legacy") => EngineKind::Legacy,
            _ => EngineKind::Flectar,
        }
    }

    fn from_env() -> Self {
        Self::from_value(std::env::var("MAIL_ENGINE").ok().as_deref())
    }
}

/// 当前选中的引擎。
pub fn selected() -> EngineKind {
    EngineKind::from_env()
}

/// 引擎数据目录：`<plugin-data>/engine/`，与 `dbx-mail.db` 并行互不覆盖。
pub fn data_dir(plugin_data_dir: &Path) -> std::path::PathBuf {
    plugin_data_dir.join("engine")
}

/// 引擎数据库路径（core 在数据目录下生成 `flectar-mail.db`）。
pub fn db_path(plugin_data_dir: &Path) -> std::path::PathBuf {
    data_dir(plugin_data_dir).join("flectar-mail.db")
}

/// 把「本地邮件」账户兜底补进账户列表（W9-K2，`account/list` 与
/// `app/bootstrap` 共用）：core 的账户列表过滤 local 行（无地址、无服务
/// 器），UI 要在侧栏/账户页看到它就得在这里补一条视图。已存在同 id 时
/// 跳过（防御：core 未来不再过滤时不会重复）。
pub(crate) async fn append_local_account(
    items: &mut Vec<crate::model::Account>,
    core: &flectar_mail_core::Core,
) {
    let local_id = match core.local_mail_account().await {
        Ok(Some(id)) => id,
        _ => return,
    };
    if items.iter().any(|item| item.id == local_id) {
        return;
    }
    items.push(convert::local_account_view(local_id));
}

/// W9-K4：建号/编辑校验失败时，登录后连接被服务器掐断的识别与话术。
/// core 的校验路径（`check_imap_smtp`）登录成功后会 `SELECT INBOX`；服务器
/// 在这一步断开时 core 只回 `imap error: connection lost`（async-imap 的
/// EOF → `Error::ConnectionLost`），用户无从下手，这里换成人话。
pub(crate) fn connection_lost_text(
    context: &str,
    error: &flectar_mail_core::error::CoreError,
) -> Option<String> {
    let lost = match error {
        flectar_mail_core::error::CoreError::Imap(text) => {
            text.contains("connection lost") || text.starts_with("io:")
        }
        _ => false,
    };
    lost.then(|| {
        format!("{context}：服务器在登录后断开（打开收件箱失败）：请检查服务器是否正常")
    })
}

/// 建号路径的 core 失败映射（[`super::readonly`] 与 [`super::hostconn`] 等
/// 建号入口共用）：连接被掐断给专门话术，其余保持 `core_error` 的形状。
pub(crate) fn add_error(context: &str, error: flectar_mail_core::error::CoreError) -> RpcError {
    let message = connection_lost_text(context, &error)
        .unwrap_or_else(|| format!("{context}：{error}"));
    RpcError::internal(message)
}

/// 已启动的引擎。字段私有，业务方法经 [`EngineHandle::core`] 取 `Core`。
///
/// `Core` 是 Arc 语义的克隆（共享同一个数据库与调度器），克隆后即可在
/// 不持有 `App::engine` 锁的情况下执行耗时请求（例如等正文抓取）。
#[derive(Clone)]
pub struct EngineHandle {
    core: flectar_mail_core::Core,
    /// 事件订阅任务是否真的起来了（`engine/status` 用于验证推送链路）。
    events: bool,
    /// 与 core 共用的凭据后端。宿主连接（connection-provider）轮换密码时
    /// 直接更新这里的条目，避免重建账户。
    credentials: Arc<credentials::SecretCredentials>,
    /// 与 core 共用凭据的令牌提供器（Graph 后续标记直推等场景复用内存缓存）。
    tokens: flectar_mail_core::oauth::tokens::TokenProvider,
    /// 事件里维护的同步进度快照（`sync/status` 用）。
    activity: Arc<activity::EngineActivity>,
}

impl EngineHandle {
    /// core 实例（业务方法映射与只读查询入口）。
    pub fn core(&self) -> &flectar_mail_core::Core {
        &self.core
    }

    /// 凭据后端（宿主连接更新密码用）。
    pub fn credentials(&self) -> &Arc<credentials::SecretCredentials> {
        &self.credentials
    }

    /// 令牌提供器（Graph 应用令牌缓存）。
    pub fn tokens(&self) -> &flectar_mail_core::oauth::tokens::TokenProvider {
        &self.tokens
    }

    /// 事件转发是否启用。
    pub fn events_enabled(&self) -> bool {
        self.events
    }

    /// 同步进度快照（`sync/status` 轮询）。
    pub fn activity(&self) -> &Arc<activity::EngineActivity> {
        &self.activity
    }
}

/// 启动引擎。
///
/// `data_dir` 是插件数据目录；core 自己的 data/cache 都落在其 `engine/`
/// 子目录里。凭据交给宿主侧 `SecretStore`（系统凭据库或本地加密文件），
/// 进程重启后账户仍可登录。
pub async fn start(
    plugin_data_dir: &Path,
    secrets: Arc<SecretStore>,
) -> Result<EngineHandle, String> {
    let engine_dir = data_dir(plugin_data_dir);
    let paths = Paths::new(engine_dir.clone(), engine_dir);
    let credentials = Arc::new(credentials::SecretCredentials::new(secrets));
    let store: flectar_mail_core::accounts::credentials::CredentialStoreHandle =
        credentials.clone();
    let tokens = flectar_mail_core::oauth::tokens::TokenProvider::new(
        store.clone(),
        Arc::new(flectar_mail_core::oauth::redirect::LoopbackRedirectBroker::default()),
    );
    let core = flectar_mail_core::Core::start_mail_ui_with_credentials(paths, store)
        .await
        .map_err(|error| format!("flectar-mail-core 启动失败：{error}"))?;
    // 侧车没有窗口/开场动画：立刻放行 core 对既有账户 worker 的延迟拉起（默认
    // 要等 UI ready，或 60 秒兜底），否则重启后账户要等一分钟才开始同步，期间
    // `sync/now` 只会回 "not found: account"。
    core.notify_ui_ready();
    // 代理数据面：装系统源（幂等，main 里更早已调过）+ 按持久化设置重放
    // 全局代理配置（core 启动路径已做过一次；这里走 backend 的刷新通道，
    // 顺带验证该通道可用）。之后设置保存路径走 core 的
    // `set_network_settings`（其内部重放 apply_app_proxy），兜底 tick 见
    // proxy_state::spawn_tick。
    crate::proxy_state::install();
    if let Err(error) = crate::proxy_state::refresh_with(&core, credentials.clone()).await {
        eprintln!("[dbx-mail] 代理配置刷新失败（沿用 core 启动时的重放结果）：{error}");
    }
    // 先订阅再返回，避免启动阶段的账户状态事件被丢掉。订阅任务与响应共用
    // stdout 锁，逐行写出。
    let receiver = core.bus.subscribe();
    let activity = Arc::new(activity::EngineActivity::default());
    events::spawn_forwarder(receiver, activity.clone());
    Ok(EngineHandle {
        core,
        events: true,
        credentials,
        tokens,
        activity,
    })
}

/// 协议 §1 的静态能力表。`protocol` 恒为 2（壳层已说 v2），声明哪些能力
/// 由 [`selected`] 分支决定：legacy 不能谎报 core 才有的 pop3/jmap/sieve 等，
/// 前端据此门控。`features` 是插件能力开关，不代表当前账户已启用。
pub fn capabilities() -> Value {
    capabilities_for(selected())
}

fn capabilities_for(kind: EngineKind) -> Value {
    let (domains, features) = match kind {
        // 回滚档：只有 v1 邮件域与旧实现覆盖的三种协议。
        EngineKind::Legacy => (
            json!({ "mail": { "versions": [1] } }),
            json!(["imap", "smtp", "graph"]),
        ),
        // 引擎档：core 的完整邮件域能力（规则/身份/备份域随 P2 逐步接通）。
        EngineKind::Flectar => (
            json!({
                "mail": { "versions": [1, 2] },
                "rules": { "versions": [1], "server": "sieve" },
                "identity": { "versions": [1] },
                "backup": { "versions": [1] },
            }),
            json!([
                "imap",
                "smtp",
                "graph",
                "pop3",
                "jmap",
                "sieve",
                "pgp",
                "autoReply",
                "readReceipt",
                "unsubscribe",
                "importEml",
                "importMbox",
                "importMaildir",
                "snapshot",
            ]),
        ),
    };
    // legacy 档不要报 flectar 的 name/version：前端据此决定是否显示引擎
    // 专属入口，谎报会让 legacy 用户看到不可用的能力。
    let engine = match kind {
        EngineKind::Legacy => json!({
            "name": "legacy",
            "backend": kind.as_str(),
        }),
        EngineKind::Flectar => json!({
            "name": "flectar-mail-core",
            "version": CORE_VERSION,
            "commit": UPSTREAM_COMMIT,
            "backend": kind.as_str(),
        }),
    };
    json!({
        "protocol": PROTOCOL_V2,
        "engine": engine,
        "domains": domains,
        "features": features,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn capabilities_for_legacy_does_not_overclaim() {
        let value = capabilities_for(EngineKind::Legacy);
        assert_eq!(value["protocol"], 2);
        assert_eq!(value["engine"]["backend"], "legacy");
        assert_eq!(value["engine"]["name"], "legacy");
        assert_eq!(value["domains"]["mail"]["versions"], json!([1]));
        // legacy 档不得出现 core 独有的域/协议（避免前端门控后调用未实现方法）。
        assert!(value["domains"].get("rules").is_none());
        assert_eq!(value["features"], json!(["imap", "smtp", "graph"]));
        for unsupported in ["pop3", "jmap", "sieve", "pgp", "snapshot"] {
            assert!(
                !value["features"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|item| item == unsupported),
                "legacy 不应声明 {unsupported}"
            );
        }
    }

    #[test]
    fn capabilities_for_flectar_reports_full_domain() {
        let value = capabilities_for(EngineKind::Flectar);
        assert_eq!(value["protocol"], 2);
        assert_eq!(value["engine"]["backend"], "flectar");
        assert_eq!(value["engine"]["version"], CORE_VERSION);
        assert_eq!(value["engine"]["commit"], UPSTREAM_COMMIT);
        assert_eq!(value["domains"]["mail"]["versions"], json!([1, 2]));
        assert_eq!(value["domains"]["rules"]["server"], "sieve");
        let features = value["features"].as_array().unwrap();
        assert!(features.iter().any(|item| item == "jmap"));
        assert!(features.iter().any(|item| item == "pop3"));
    }

    #[test]
    fn memory_credentials_roundtrip_and_scope() {
        let store = credentials::MemoryCredentials::default();
        use flectar_mail_core::accounts::credentials::{CredentialStore, Slot};
        store.store(7, Slot::Password, "secret").unwrap();
        assert_eq!(store.load(7, Slot::Password).unwrap(), "secret");
        assert!(store.load(8, Slot::Password).is_err());

        store.store(7, Slot::RefreshToken, "token").unwrap();
        store.delete_all(7).unwrap();
        assert!(store.load(7, Slot::Password).is_err());
        assert!(store.load(7, Slot::RefreshToken).is_err());
    }

    #[test]
    fn engine_kind_is_flectar_by_default_and_legacy_only_on_request() {
        // 纯函数映射，不修改进程级环境变量（并行测试下不安全）。
        assert_eq!(EngineKind::from_value(None), EngineKind::Flectar);
        assert_eq!(EngineKind::from_value(Some("")), EngineKind::Flectar);
        assert_eq!(EngineKind::from_value(Some("flectar")), EngineKind::Flectar);
        assert_eq!(EngineKind::from_value(Some("unknown")), EngineKind::Flectar);
        assert_eq!(EngineKind::from_value(Some(" legacy ")), EngineKind::Legacy);
        assert_eq!(EngineKind::from_value(Some("LEGACY")), EngineKind::Legacy);
        assert_eq!(EngineKind::Legacy.as_str(), "legacy");
        assert_eq!(EngineKind::Flectar.as_str(), "flectar");
    }
}

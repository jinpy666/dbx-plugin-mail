//! flectar 引擎的 DBX 宿主连接（connection-provider）生命周期。
//!
//! 宿主在连接管理器里建的 IMAP 账户，在引擎模式下落到 core：
//!
//! - `connection/test` 仍是引擎无关的 IMAP/SMTP 探测（legacy `hostconn::test`），
//!   不在这里重复实现；
//! - `connection/connect` 幂等：先按邮箱找 core 账户（向导建过的同一邮箱共用
//!   一个账户），找到就刷新凭据，找不到才 `add_account_password`；
//! - `connection/disconnect` 移除内存会话并把账户切到「仅手动检查」，账户与
//!   本地缓存保留，宿主重连后恢复自动同步。
//!
//! 绑定关系（connectionId → core account id）不含凭据，持久化在
//! `<plugin-data>/engine/host-links.json`，供 `account/byConnection` 与
//! `app/bootstrap` 的宿主作用域解析使用。
//!
//! 与 legacy 的已知语义差异：
//! - 宿主连接的密码来自 DBX 连接存储，只放在
//!   [`super::credentials::SecretCredentials`] 的内存覆盖层里：新建的宿主账户
//!   会删掉 core 落过的持久化副本，disconnect 即丢弃；明文不进入 SQLite/日志。
//! - Graph 账户走 core 的浏览器授权（向导内完成），宿主生命周期里的 Graph
//!   连接没有可用的交互式授权，显式返回 `-32004`。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use flectar_mail_core::accounts::credentials::Slot;
use flectar_mail_core::models::{
    AddPasswordAccountArgs, CheckInterval, ConnectionSecurity, MailConnectionSettings, MailProtocol,
};
use serde_json::{json, Value};

use super::{convert, EngineHandle};
use crate::model;
use crate::{param_str, App, RpcError, RpcResult};

/// 等待 core 首次文件夹发现的上限；与 `account/add` 保持一致。
const FOLDER_WAIT: Duration = Duration::from_secs(10);
/// 链接文件名（只有 connectionId → accountId，不含任何凭据）。
const LINKS_FILE: &str = "host-links.json";

/* ---------------- 绑定关系（connectionId ↔ core account id） ---------------- */

fn links_path(data_dir: &Path) -> PathBuf {
    super::data_dir(data_dir).join(LINKS_FILE)
}

/// 启动时读取链接表。文件缺失/损坏都当作空表（不影响引擎启动）。
pub fn load_links(data_dir: &Path) -> HashMap<String, i64> {
    let bytes = match std::fs::read(links_path(data_dir)) {
        Ok(bytes) => bytes,
        Err(_) => return HashMap::new(),
    };
    serde_json::from_slice::<HashMap<String, i64>>(&bytes).unwrap_or_default()
}

fn save_links(data_dir: &Path, links: &HashMap<String, i64>) -> Result<(), String> {
    let dir = super::data_dir(data_dir);
    std::fs::create_dir_all(&dir).map_err(|error| format!("创建引擎目录失败：{error}"))?;
    let target = dir.join(LINKS_FILE);
    let temp = dir.join(format!("{LINKS_FILE}.tmp"));
    let body = serde_json::to_vec_pretty(links).map_err(|error| format!("序列化链接表失败：{error}"))?;
    std::fs::write(&temp, body).map_err(|error| format!("写入链接表失败：{error}"))?;
    std::fs::rename(&temp, &target).map_err(|error| format!("替换链接表失败：{error}"))
}

/// 建立/更新绑定。持久化失败只记 stderr：绑定本身已在内存生效，宿主连接
/// 不应因为一个辅助文件写不进去而失败。
pub fn link_account(app: &App, connection_id: &str, account_id: i64) {
    let snapshot = {
        let mut links = app.engine_links.lock().unwrap_or_else(|e| e.into_inner());
        links.insert(connection_id.to_string(), account_id);
        links.clone()
    };
    if let Err(error) = save_links(&app.data_dir, &snapshot) {
        eprintln!("[dbx-mail] 保存宿主连接绑定失败：{error}");
    }
}

/// 解除某个连接的绑定（连接被宿主断开/移除）。
pub fn unlink_account(app: &App, connection_id: &str) {
    let snapshot = {
        let mut links = app.engine_links.lock().unwrap_or_else(|e| e.into_inner());
        if links.remove(connection_id).is_none() {
            return;
        }
        links.clone()
    };
    if let Err(error) = save_links(&app.data_dir, &snapshot) {
        eprintln!("[dbx-mail] 更新宿主连接绑定失败：{error}");
    }
}

/// 账户被删除后清掉所有指向它的绑定。
pub fn forget_account(app: &App, account_id: i64) {
    let snapshot = {
        let mut links = app.engine_links.lock().unwrap_or_else(|e| e.into_inner());
        let before = links.len();
        links.retain(|_, id| *id != account_id);
        if links.len() == before {
            return;
        }
        links.clone()
    };
    if let Err(error) = save_links(&app.data_dir, &snapshot) {
        eprintln!("[dbx-mail] 更新宿主连接绑定失败：{error}");
    }
}

/// connectionId → core account id
pub fn linked_account(app: &App, connection_id: &str) -> Option<i64> {
    let links = app.engine_links.lock().unwrap_or_else(|e| e.into_inner());
    links.get(connection_id).copied()
}

/// core account id → connectionId（v1 `Account` 的宿主标记用）
pub fn connection_for(app: &App, account_id: i64) -> Option<String> {
    let links = app.engine_links.lock().unwrap_or_else(|e| e.into_inner());
    links
        .iter()
        .find(|(_, id)| **id == account_id)
        .map(|(connection, _)| connection.clone())
}

/// 给 v1 `Account` 补上宿主绑定标记；非宿主账户保持 `false` / 空串。
pub fn decorate(app: &App, account: &mut model::Account) {
    if let Some(connection_id) = connection_for(app, account.id) {
        account.host_bound = true;
        account.host_connection_id = connection_id;
    }
}

/* ---------------- 生命周期 ---------------- */

fn core_error(context: &str, error: flectar_mail_core::error::CoreError) -> RpcError {
    RpcError::internal(format!("{context}：{error}"))
}

fn security(value: &str) -> ConnectionSecurity {
    ConnectionSecurity::parse(value).unwrap_or(ConnectionSecurity::Tls)
}

/// 宿主连接参数 → core 建号参数。`spec` 已经把 runtime 端点、security 与
/// SMTP 配置归一化，这里只做类型映射。
fn account_args(spec: &crate::hostconn::Spec) -> AddPasswordAccountArgs {
    let account = &spec.account;
    AddPasswordAccountArgs {
        email: account.email.clone(),
        display_name: {
            let name = account.display_name.trim();
            (!name.is_empty()).then(|| name.to_string())
        },
        username: account.username.clone(),
        password: spec.password.clone(),
        mail_protocol: MailProtocol::Imap,
        jmap_url: String::new(),
        incoming_host: account.imap_host.clone(),
        incoming_port: account.imap_port,
        smtp_host: account.smtp_host.clone(),
        smtp_port: if account.smtp_host.is_empty() {
            0
        } else {
            account.smtp_port
        },
        smtp_password: None,
        connection: MailConnectionSettings::new(
            security(&account.imap_security),
            security(&account.smtp_security),
        ),
    }
}

/// 同邮箱的 core 账户（忽略大小写；本地账户邮箱为空，不参与匹配）。
fn match_account(accounts: &[flectar_mail_core::models::Account], email: &str) -> Option<i64> {
    matching_id(
        accounts.iter().map(|account| (account.id, account.email.as_str())),
        email,
    )
}

/// `match_account` 的纯逻辑部分，便于单测（不构造 core 的 `Account`）。
fn matching_id<'a>(
    mut accounts: impl Iterator<Item = (i64, &'a str)>,
    email: &str,
) -> Option<i64> {
    accounts
        .find(|(_, candidate)| !candidate.is_empty() && candidate.eq_ignore_ascii_case(email))
        .map(|(id, _)| id)
}

/// 等 core 的首次文件夹发现；超时/失败不阻断连接（后续同步会补）。
fn wait_for_folders(app: &Arc<App>, handle: &EngineHandle, account_id: i64) {
    let core = handle.core();
    let deadline = Instant::now() + FOLDER_WAIT;
    loop {
        let folders = app
            .rt
            .block_on(core.list_folders(Some(account_id)))
            .unwrap_or_default();
        if !folders.is_empty() || Instant::now() >= deadline {
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// `connection/connect`：幂等建号/刷新凭据 + 后台首拉。
pub fn connect(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let spec = crate::hostconn::spec_from_lifecycle(params)?;

    // 宿主生命周期没有浏览器交互，而 Graph 账户必须走授权码流程；上游在
    // 授权成功时才建账户，因此这里不再创建「没有授权」的空壳账户。
    if spec.account.provider == "graph" {
        return Err(RpcError::new(
            -32004,
            "unsupported：Graph 账户需要浏览器授权，请在插件内「添加账户」完成 Microsoft 登录",
        ));
    }

    let core = handle.core();
    let accounts = app
        .rt
        .block_on(core.list_accounts())
        .map_err(|error| core_error("读取账户失败", error))?;

    let (account_id, created) = match match_account(&accounts, &spec.account.email) {
        Some(account_id) => {
            // 宿主可能在两次 connect 之间轮换了密码：刷新凭据但不重建账户
            // （保留本地缓存与已读状态）。凭据只进内存覆盖层——DBX 连接存储
            // 才是它的来源，插件不落盘。
            if !spec.account.display_name.trim().is_empty() {
                let _ = app.rt.block_on(
                    core.set_account_name(account_id, spec.account.display_name.trim()),
                );
            }
            let _ = app
                .rt
                .block_on(core.set_account_check_interval(account_id, CheckInterval::App));
            let _ = app.rt.block_on(core.set_account_push(account_id, true));
            (account_id, false)
        }
        None => {
            let added = app
                .rt
                .block_on(core.add_account_password(account_args(&spec)))
                .map_err(|error| super::add_error("连接失败", error))?;
            (added.id, true)
        }
    };
    // 新建的账户在 add 时已经把密码写进持久化保管，这里移动到内存并删除
    // 副本；复用向导账户时不动持久化凭据（断开后回落到向导保存的那份）。
    handle.credentials().adopt_host(
        account_id,
        Slot::Password,
        &spec.password,
        created,
    );

    // 内存会话仍保留：legacy 兼容查询（`App::load_password`）与
    // disconnect 的幂等语义都依赖它。
    {
        let mut sessions = app
            .host_sessions
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        crate::hostconn::upsert_session(
            &mut sessions,
            crate::hostconn::HostSession {
                connection_id: spec.connection_id.clone(),
                account_id,
                password: spec.password.clone(),
                client_secret: String::new(),
            },
        );
    }
    link_account(app, &spec.connection_id, account_id);
    wait_for_folders(app, handle, account_id);

    // 后台首拉：不阻塞 connect 返回；core 的 actor 负责后续轮询/IDLE。
    {
        let core = core.clone();
        app.rt.spawn(async move {
            let _ = core.sync_accounts(Some(&[account_id])).await;
        });
    }

    Ok(json!({
        "success": true,
        "message": format!("已连接 {}", spec.account.email),
    }))
}

/// `connection/disconnect`：幂等。移除会话、解除绑定并停掉自动检查；账户与
/// 本地缓存保留（离线仍可读），宿主重连时恢复。
pub fn disconnect(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let connection_id = params
        .get("connection")
        .and_then(|connection| connection.get("id"))
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    if connection_id.is_empty() {
        return Err(RpcError::invalid("缺少 connection.id"));
    }

    let removed = {
        let mut sessions = app
            .host_sessions
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        crate::hostconn::remove_session(&mut sessions, &connection_id)
    };
    let account_id = removed
        .map(|session| session.account_id)
        .or_else(|| linked_account(app, &connection_id));

    if let Some(account_id) = account_id {
        let core = handle.core();
        // 断连后只保留「用户手动检查 + 启动时检查」，不再后台轮询/推送；
        // 宿主提供的密码随会话一起从内存丢弃。
        handle.credentials().drop_host(account_id);
        let _ = app
            .rt
            .block_on(core.set_account_check_interval(account_id, CheckInterval::Manual));
        let _ = app.rt.block_on(core.set_account_push(account_id, false));
    }
    unlink_account(app, &connection_id);

    Ok(json!({ "success": true }))
}

/// `account/byConnection`：宿主工作台按连接取账户（v1 形状，带宿主标记）。
pub fn by_connection(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let connection_id = param_str(params, "connectionId").trim().to_string();
    if connection_id.is_empty() {
        return Err(RpcError::invalid("缺少 connectionId"));
    }
    let Some(account_id) = linked_account(app, &connection_id) else {
        return Ok(json!({ "account": null }));
    };

    let core = handle.core();
    let (accounts, configs, settings) = app.rt.block_on(async {
        let accounts = core
            .list_accounts()
            .await
            .map_err(|error| core_error("读取账户失败", error))?;
        let configs = core.list_account_configs().await.unwrap_or_default();
        let settings = core.get_settings().await.unwrap_or_default();
        Ok::<_, RpcError>((accounts, configs, settings))
    })?;

    let Some(account) = accounts.iter().find(|account| account.id == account_id) else {
        // 账户已被删除：顺手清掉悬空绑定，返回 null 而不是报错。
        forget_account(app, account_id);
        return Ok(json!({ "account": null }));
    };
    let config = configs.iter().find(|config| config.id == account.id);
    let extras = convert::account_extras(&settings, account.id);
    let mut converted = convert::account_full(account, config, &extras);
    decorate(app, &mut converted);
    Ok(json!({ "account": converted }))
}

/* ---------------- 单测 ---------------- */

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "dbx-mail-hostlinks-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn lifecycle(connection_id: &str) -> Value {
        json!({
            "provider": { "id": "io.dbx.mail.connection", "databaseType": "mail" },
            "connection": {
                "id": connection_id,
                "name": "工作邮箱",
                "host": "imap.example.com",
                "port": 1993,
                "username": "alice@example.com",
                "external_config": {
                    "email": "alice@example.com",
                    "security": "starttls",
                    "smtp_host": "smtp.example.com",
                    "smtp_port": 1465,
                    "smtp_security": "none"
                },
                "connection_secrets": { "password": "app-password" }
            },
            "runtime": { "host": "127.0.0.1", "port": 44915 }
        })
    }

    #[test]
    fn account_args_follow_the_lifecycle_payload() {
        let mut value = lifecycle("conn-1");
        value["connection"]["external_config"]["security"] = json!("none");
        let spec = crate::hostconn::spec_from_lifecycle(&value).unwrap();
        let args = account_args(&spec);
        assert_eq!(args.email, "alice@example.com");
        assert_eq!(args.username, "alice@example.com");
        assert_eq!(args.password, "app-password");
        assert_eq!(args.incoming_host, "127.0.0.1");
        assert_eq!(args.incoming_port, 44915);
        assert_eq!(args.smtp_host, "smtp.example.com");
        assert_eq!(args.smtp_port, 1465);
        assert_eq!(args.connection.incoming_security, ConnectionSecurity::None);
        assert_eq!(args.connection.smtp_security, ConnectionSecurity::None);
    }

    #[test]
    fn match_account_ignores_case_and_empty_local_account() {
        let accounts = [(3, ""), (7, "Alice@Example.com")];
        let lookup = |email: &str| {
            matching_id(accounts.iter().map(|(id, mail)| (*id, *mail)), email)
        };
        assert_eq!(lookup("alice@example.com"), Some(7));
        assert_eq!(lookup("bob@example.com"), None);
    }

    #[test]
    fn links_round_trip_through_the_engine_directory() {
        let dir = temp_dir("roundtrip");
        let app = test_app(&dir);
        link_account(&app, "conn-a", 11);
        link_account(&app, "conn-b", 12);
        assert_eq!(linked_account(&app, "conn-a"), Some(11));
        assert_eq!(connection_for(&app, 12).as_deref(), Some("conn-b"));

        // 重新读盘（模拟进程重启）
        let reloaded = load_links(&dir);
        assert_eq!(reloaded.get("conn-a"), Some(&11));
        assert_eq!(reloaded.get("conn-b"), Some(&12));

        unlink_account(&app, "conn-a");
        assert_eq!(linked_account(&app, "conn-a"), None);
        forget_account(&app, 12);
        assert_eq!(linked_account(&app, "conn-b"), None);
        assert!(load_links(&dir).is_empty());
    }

    #[test]
    fn graph_lifecycle_is_rejected_with_unsupported() {
        let dir = temp_dir("graph");
        std::env::set_var("DBX_MAIL_SECRET_FILE", "1");
        let app = test_app(&dir);
        let handle = app
            .rt
            .block_on(super::super::start(&dir, Arc::new(app.secrets.clone())))
            .expect("flectar 引擎应能在临时目录启动");
        let mut value = lifecycle("conn-graph");
        value["connection"]["external_config"]["kind"] = json!("graph");
        value["connection"]["external_config"]["client_id"] = json!("client-id");
        let error = connect(&app, &handle, &value).unwrap_err();
        assert_eq!(error.code, -32004);
    }

    /// 只造一个可用的 App，不启动 core（链接表与参数映射单测不碰网络）。
    fn test_app(dir: &Path) -> Arc<App> {
        let conn = crate::db::open(&dir.join("dbx-mail.db")).unwrap();
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .enable_all()
            .build()
            .unwrap();
        Arc::new(App {
            data_dir: dir.to_path_buf(),
            db: std::sync::Mutex::new(conn),
            secrets: crate::secrets::SecretStore::new(dir),
            rt: runtime,
            syncing: crate::SyncRegistry::new(),
            token_cache: std::sync::Mutex::new(HashMap::new()),
            oauth_pending: std::sync::Mutex::new(HashMap::new()),
            host_sessions: std::sync::Mutex::new(HashMap::new()),
            engine_links: std::sync::Mutex::new(load_links(dir)),
            engine_oauth: std::sync::Mutex::new(std::collections::HashMap::new()),
            engine_migration: std::sync::Mutex::new(None),
            engine: std::sync::Mutex::new(None),
            engine_error: std::sync::Mutex::new(None),
        })
    }
}

//! DBX 邮件 —— 原生 Sidecar
//!
//! 职责：
//! 1. IMAP 同步与 SMTP 投递（网络只在这里发生，插件页面处于 `connect-src 'none'` 沙箱）；
//! 2. SQLite 本地缓存：账户、文件夹、邮件头、正文、附件、草稿、发件箱；
//! 3. 文件系统交互：附件落盘、.eml 导入导出、拖入附件暂存。
//!
//! 协议：DBX Plugin Protocol v1，stdin/stdout 上的 JSON-RPC 2.0 逐行消息。
//! `Metadata.version` 必须与 manifest.json 完全一致，否则宿主会拒绝启动。

mod accounts;
mod compose;
mod db;
mod dispatch;
mod engine;
mod files;
mod graph;
mod hostconn;
mod imap;
mod mcp;
mod mime;
mod model;
mod net_guard;
mod oauth;
mod proxy_state;
mod secrets;
mod smtp;
mod stream;
mod sync;
mod sysproxy;
mod tls;

use std::collections::HashMap;
use std::io::{BufRead, Write};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use base64::Engine;
use rusqlite::Connection;
use serde::Serialize;
use serde_json::{json, Value};

use crate::mime::ParseContext;
use crate::model::Settings;

/// 插件标识与版本，必须与 manifest.json 保持一致
const PLUGIN_ID: &str = "io.dbx.mail";
/// 版本号直接取 Cargo 包版本，避免与 package.json / manifest.json 漂移
pub(crate) const PLUGIN_VERSION: &str = env!("CARGO_PKG_VERSION");
/// 协议版本
const PROTOCOL_VERSION: i64 = 1;

/// 运行期共享状态
pub struct App {
    /// 宿主分配的插件数据目录（DBX_PLUGIN_DATA_DIR）
    pub data_dir: PathBuf,
    /// SQLite 连接（单连接 + 互斥锁）
    pub db: Mutex<Connection>,
    /// 密码保管
    pub secrets: secrets::SecretStore,
    /// 网络任务运行时
    pub rt: tokio::runtime::Runtime,
    /// 正在同步的账户与进度，避免重入
    pub syncing: SyncRegistry,
    /// Graph 账户的 access_token 缓存（不落盘）
    pub token_cache: oauth::TokenCache,
    /// 进行中的 OAuth 授权（state → 上下文）
    pub oauth_pending: oauth::PendingMap,
    /// DBX 宿主连接（connection-provider）的活跃会话；密码只在内存，不落盘
    pub host_sessions: Mutex<HashMap<String, hostconn::HostSession>>,
    /// 宿主 connectionId ↔ flectar 账户 id 的绑定（不含凭据，持久化在
    /// `engine/host-links.json`；legacy 路径不写这张表）
    pub engine_links: Mutex<HashMap<String, i64>>,
    /// flectar 引擎的 OAuth 授权任务（state → 后台结果），只在内存
    pub engine_oauth: Mutex<HashMap<String, engine::oauth::OAuthJob>>,
    /// 旧库账户/授权迁移报告；后台线程写入，未跑完为 None
    pub engine_migration: Mutex<Option<Value>>,
    /// flectar 引擎句柄：默认引擎启动成功时为 Some；`MAIL_ENGINE=legacy`
    /// 或启动失败时为 None
    pub engine: Mutex<Option<engine::EngineHandle>>,
    /// 引擎启动失败原因；legacy 路径照常服务，状态见 `engine/status`
    pub engine_error: Mutex<Option<String>>,
}

impl App {
    /// 取数据库连接；锁中毒时继续使用（本地单用户，数据不会因此损坏）
    pub fn db(&self) -> MutexGuard<'_, Connection> {
        self.db.lock().unwrap_or_else(|error| error.into_inner())
    }

    /// 读取账户密码
    pub fn load_password(&self, account_id: i64) -> Result<String, String> {
        // 宿主连接（connection-provider）的密码只在内存会话里，优先于本地密钥库
        if let Some(password) = hostconn::session_password(self, account_id) {
            return Ok(password);
        }
        let reference = {
            let conn = self.db();
            db::account_password_ref(&conn, account_id)
                .map_err(|error| format!("读取账户失败：{error}"))?
        };
        if reference.is_empty() {
            return Err("这个账户没有保存密码，请在账户设置里重新填写".into());
        }
        self.secrets
            .load(&reference)
            .map_err(|error| format!("读取密码失败：{error}"))
    }

    /// 尝试占用同步槽位
    fn begin_sync(&self, account_id: i64) -> bool {
        self.syncing.begin(account_id)
    }

    fn end_sync(&self, account_id: i64) {
        self.syncing.finish(account_id);
    }

    /// 汇报同步进度（当前文件夹 + 已处理/总数）
    pub fn sync_progress(&self, account_id: i64, mailbox: &str, done: i64, total: i64) {
        self.syncing.update(account_id, mailbox, done, total);
    }
}

/// 正在同步的账户与进度（begin 返回 false 表示该账户已在同步中）
pub struct SyncRegistry {
    inner: Mutex<HashMap<i64, model::SyncProgress>>,
}

impl SyncRegistry {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(HashMap::new()),
        }
    }

    pub fn begin(&self, account_id: i64) -> bool {
        let mut map = self.inner.lock().unwrap_or_else(|error| error.into_inner());
        map.insert(
            account_id,
            model::SyncProgress {
                account_id,
                ..Default::default()
            },
        )
        .is_none()
    }

    pub fn finish(&self, account_id: i64) {
        let mut map = self.inner.lock().unwrap_or_else(|error| error.into_inner());
        map.remove(&account_id);
    }

    pub fn update(&self, account_id: i64, mailbox: &str, done: i64, total: i64) {
        let mut map = self.inner.lock().unwrap_or_else(|error| error.into_inner());
        if let Some(progress) = map.get_mut(&account_id) {
            progress.mailbox = mailbox.to_string();
            progress.done = done;
            progress.total = total;
        }
    }

    /// 进度快照（按账户 id 排序）
    pub fn snapshot(&self) -> Vec<model::SyncProgress> {
        let map = self.inner.lock().unwrap_or_else(|error| error.into_inner());
        let mut list: Vec<_> = map.values().cloned().collect();
        list.sort_by_key(|progress| progress.account_id);
        list
    }
}

/// JSON-RPC 错误
#[derive(Debug, Serialize)]
pub struct RpcError {
    pub code: i64,
    pub message: String,
}

impl RpcError {
    pub fn new(code: i64, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    /// 参数非法
    pub fn invalid(message: impl Into<String>) -> Self {
        Self::new(-32602, message)
    }

    /// 业务/系统异常统一 -32000，前端按 message 展示
    pub fn internal(message: impl Into<String>) -> Self {
        Self::new(-32000, message)
    }
}

impl From<rusqlite::Error> for RpcError {
    fn from(value: rusqlite::Error) -> Self {
        RpcError::internal(format!("数据库错误：{value}"))
    }
}

impl From<std::io::Error> for RpcError {
    fn from(value: std::io::Error) -> Self {
        RpcError::internal(format!("文件操作失败：{value}"))
    }
}

impl From<String> for RpcError {
    fn from(value: String) -> Self {
        RpcError::internal(value)
    }
}

pub type RpcResult = Result<Value, RpcError>;

fn main() {
    let data_dir = resolve_data_dir();
    if let Err(error) = std::fs::create_dir_all(&data_dir) {
        eprintln!("[dbx-mail] 创建数据目录失败：{error}");
        std::process::exit(1);
    }

    let conn = match db::open(&data_dir.join("dbx-mail.db")) {
        Ok(conn) => conn,
        Err(error) => {
            eprintln!("[dbx-mail] 打开数据库失败：{error}");
            std::process::exit(1);
        }
    };
    // 上次异常退出可能留下「发送中」状态，重新排队
    let _ = conn.execute(
        "UPDATE outbox SET status = 'queued' WHERE status = 'sending'",
        [],
    );

    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(error) => {
            eprintln!("[dbx-mail] 初始化运行时失败：{error}");
            std::process::exit(1);
        }
    };

    let secrets = secrets::SecretStore::new(&data_dir);

    // 代理数据面：在任何连接建立前装好系统代理源（macOS scutil + 环境变量
    // 兜底）。core 的全局代理配置由引擎启动时从持久化设置重放（见
    // engine::start → proxy_state::refresh_with）。
    proxy_state::install();

    // 默认启动 flectar 引擎；`MAIL_ENGINE=legacy` 只是排障开关。引擎启动失败
    // 只写 stderr 并退回 legacy，避免整个插件不可用；原因见 engine/status。
    let (engine_handle, engine_error) = if engine::selected() == engine::EngineKind::Flectar {
        // 引擎凭据复用同一个保管器（克隆无状态，读写都落到凭据库/加密文件）。
        let engine_secrets = Arc::new(secrets.clone());
        match runtime.block_on(engine::start(&data_dir, engine_secrets)) {
            Ok(handle) => {
                eprintln!(
                    "[dbx-mail] flectar 引擎已启动：{}",
                    engine::db_path(&data_dir).display()
                );
                // 旧库里可能还有 Graph 账户（旧实现建的行）。它们不在 core
                // 的账户表里，提示用户通过向导重新授权一次即可迁移。
                let graph = db::account_list(&conn)
                    .map(|items| {
                        items
                            .iter()
                            .filter(|account| account.provider == "graph")
                            .count()
                    })
                    .unwrap_or(0);
                if graph > 0 {
                    eprintln!(
                        "[dbx-mail] 提示：旧库里有 {graph} 个 Graph 账户，后台迁移会尝试接管；机密客户端/纯后台账户需重新授权（见 engine/status.migration）"
                    );
                }
                (Some(handle), None)
            }
            Err(error) => {
                eprintln!("[dbx-mail] flectar 引擎启动失败，legacy 继续可用：{error}");
                (None, Some(error))
            }
        }
    } else {
        (None, None)
    };

    // 宿主连接绑定表与引擎同目录；legacy 模式读到空表也无副作用。
    let engine_links = engine::hostconn::load_links(&data_dir);

    let app = Arc::new(App {
        data_dir,
        db: Mutex::new(conn),
        secrets,
        rt: runtime,
        syncing: SyncRegistry::new(),
        token_cache: Mutex::new(HashMap::new()),
        oauth_pending: Mutex::new(HashMap::new()),
        host_sessions: Mutex::new(HashMap::new()),
        engine_links: Mutex::new(engine_links),
        engine_oauth: Mutex::new(HashMap::new()),
        engine_migration: Mutex::new(None),
        engine: Mutex::new(engine_handle),
        engine_error: Mutex::new(engine_error),
    });

    // 引擎在跑时旧库里的账户已由引擎接管（迁移后旧行仍留在 legacy 库），
    // legacy 同步循环若继续跑会对同一邮箱重复连接；引擎没起来（回退 legacy）才需要它。
    let legacy_sync = app.engine.lock().map(|engine| engine.is_none()).unwrap_or(true);
    start_workers(app.clone(), legacy_sync);
    // 默认引擎启动后把旧库账户与授权迁进 core（后台，不阻塞首包）。
    engine::migrate::spawn(Arc::clone(&app));
    // 代理配置兜底 tick：每 60s 从 core 重放全局代理配置（值不变零开销）。
    proxy_state::spawn_tick(&app);
    serve(app);
}

/// 数据目录：优先使用宿主下发的 DBX_PLUGIN_DATA_DIR
fn resolve_data_dir() -> PathBuf {
    if let Ok(value) = std::env::var("DBX_PLUGIN_DATA_DIR") {
        let trimmed = value.trim().to_string();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    let base = std::env::var("APPDATA")
        .map(PathBuf::from)
        .or_else(|_| std::env::var("HOME").map(PathBuf::from))
        .unwrap_or_else(|_| std::env::temp_dir());
    base.join("dbx-mail")
}

/* ---------------- 后台任务 ---------------- */

/// `legacy_sync` 为 false（flectar 引擎在跑）时只保留发件箱投递——旧库里迁移前排
/// 队的邮件仍要发出去，但旧库账户的同步归引擎管，不能再跑一遍。
fn start_workers(app: Arc<App>, legacy_sync: bool) {
    // 发件箱投递
    {
        let app = Arc::clone(&app);
        std::thread::spawn(move || loop {
            compose::process_due(Arc::clone(&app));
            std::thread::sleep(Duration::from_secs(2));
        });
    }

    if !legacy_sync {
        return;
    }

    // 定时同步：启动先立即跑一轮（打开即同步），之后每 45s 检查、按间隔触发；
    // 平时只看收件箱与已发送，完整同步由用户手动触发
    {
        let app = Arc::clone(&app);
        std::thread::spawn(move || {
            let mut rounds = 0u64;
            loop {
                let startup_round = rounds == 0;
                if !startup_round {
                    std::thread::sleep(Duration::from_secs(45));
                }
                rounds += 1;
                let (accounts, interval) = {
                    let conn = app.db();
                    let settings = db::load_settings(&conn).unwrap_or_default();
                    (db::account_list(&conn).unwrap_or_default(), settings.sync_interval)
                };
                if interval <= 0 {
                    continue;
                }
                let now = now_ms();
                for account in accounts {
                    if !account.sync_enabled || account.sync_interval <= 0 {
                        continue;
                    }
                    let period = account.sync_interval.max(1) * 60_000;
                    // 启动首轮豁免到期检查，其余轮次按间隔
                    if !startup_round && account.last_sync_at > 0 && now - account.last_sync_at < period {
                        continue;
                    }
                    if !app.begin_sync(account.id) {
                        continue;
                    }
                    let mailbox_ids = {
                        let conn = app.db();
                        accounts::mailbox_ids_for(&conn, account.id, &["inbox", "sent"])
                    };
                    let report = app.rt.block_on(sync::sync_account(
                        Arc::clone(&app),
                        account.id,
                        sync::SyncOptions {
                            mailbox_ids,
                            limit: 30,
                        },
                    ));
                    app.end_sync(account.id);
                    if let Err(error) = report {
                        eprintln!("[dbx-mail] 后台同步失败（账户 {}）：{error}", account.id);
                    }
                }
            }
        });
    }
}

/* ---------------- 协议主循环 ---------------- */

fn serve(app: Arc<App>) {
    let stdin = std::io::stdin();
    let mut workers = Vec::new();

    for line in stdin.lock().lines() {
        let line = match line {
            Ok(line) => line,
            Err(error) => {
                eprintln!("[dbx-mail] 读取 stdin 失败：{error}");
                break;
            }
        };
        let payload = line.trim();
        if payload.is_empty() {
            continue;
        }
        let request: Value = match serde_json::from_str(payload) {
            Ok(value) => value,
            Err(error) => {
                eprintln!("[dbx-mail] 无法解析请求：{error}");
                continue;
            }
        };

        let id = request.get("id").cloned().unwrap_or(Value::Null);
        let method = request
            .get("method")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let params = request.get("params").cloned().unwrap_or(Value::Null);

        if id.is_null() {
            eprintln!("[dbx-mail] 忽略通知：{method}");
            continue;
        }
        if method == "plugin/initialize" {
            let result = initialize(&params);
            write_message(&json!({ "jsonrpc": "2.0", "id": id, "result": result }));
            continue;
        }

        let app = Arc::clone(&app);
        // 已结束的线程句柄及时回收，否则长会话里 workers 会随请求数无限增长。
        workers.retain(|worker: &std::thread::JoinHandle<()>| !worker.is_finished());
        workers.push(std::thread::spawn(move || {
            let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                dispatch(&app, &method, &params)
            }));
            write_message(&outcome_message(id, &method, outcome));
        }));
    }

    for worker in workers {
        let _ = worker.join();
    }
}

/// 把一次分发的结果（含 panic）装成 JSON-RPC 响应。handler panic 也必须回包：
/// 线程悄悄死掉的话，宿主只能干等到请求超时，用户看到的是「卡住」而不是错误。
fn outcome_message(id: Value, method: &str, outcome: std::thread::Result<RpcResult>) -> Value {
    match outcome {
        Ok(Ok(result)) => json!({ "jsonrpc": "2.0", "id": id, "result": result }),
        Ok(Err(error)) => json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": { "code": error.code, "message": error.message }
        }),
        Err(_) => {
            eprintln!("[dbx-mail] 方法 {method} 处理时 panic（已回包为内部错误）");
            let error = RpcError::internal(format!("内部错误：{method} 异常终止，请重试"));
            json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": { "code": error.code, "message": error.message }
            })
        }
    }
}

/// 处理握手
fn initialize(params: &Value) -> Value {
    let versions = params
        .get("host")
        .and_then(|host| host.get("protocolVersions"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let supports = versions.is_empty()
        || versions
            .iter()
            .any(|version| version.as_i64() == Some(PROTOCOL_VERSION));
    if !supports {
        return json!({ "code": -32001, "message": "DBX 与插件没有共同的协议版本" });
    }
    json!({
        "protocolVersion": PROTOCOL_VERSION,
        "capabilities": Vec::<String>::new(),
        "plugin": { "id": PLUGIN_ID, "version": PLUGIN_VERSION }
    })
}

/// 写一行协议消息（stdout 串行化）。响应与引擎事件共用这一把锁，避免行内
/// 字节交错。
pub(crate) fn write_message(value: &Value) {
    let stdout = std::io::stdout();
    let mut lock = stdout.lock();
    if serde_json::to_writer(&mut lock, value).is_ok() {
        let _ = lock.write_all(b"\n");
        let _ = lock.flush();
    }
}

/* ---------------- 方法分发 ---------------- */

/// 方法分发：按域转交给 `dispatch::route`（各域子模块链式尝试），全部
/// 未命中时保持原有的「未知方法」错误。方法体见 `src/dispatch/`。
fn dispatch(app: &Arc<App>, method: &str, params: &Value) -> RpcResult {
    dispatch::route(app, method, params)
        .unwrap_or_else(|| Err(RpcError::new(-32601, format!("未实现的方法：{method}"))))
}

/// 引擎可用时执行路由调用并返回 `Some(result)`；未启动（legacy 档或启动
/// 失败）返回 `None`，调用方回退到原 legacy 实现。
///
/// 句柄先克隆再放锁：`mail/open` 最长要等 30 秒正文抓取，不能堵住其它请求。
pub(crate) fn routed(
    app: &Arc<App>,
    call: impl FnOnce(&engine::EngineHandle) -> RpcResult,
) -> Option<RpcResult> {
    let handle = {
        let guard = app
            .engine
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        guard.clone()
    };
    handle.as_ref().map(call)
}

/// 引擎是否已启动（legacy 专属方法在 flectar 模式下要显式拒绝而不是写错库）。
pub(crate) fn engine_started(app: &Arc<App>) -> bool {
    app.engine
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .is_some()
}

/// 引擎状态：选中项、是否已启动、事件订阅与账户数、数据库路径；启动失败
/// 时带结构化 `error`。
pub(crate) fn engine_status(app: &Arc<App>) -> Value {
    let (started, events, accounts) = {
        let guard = app
            .engine
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        match guard.as_ref() {
            Some(handle) => (
                true,
                handle.events_enabled(),
                app.rt
                    .block_on(handle.core().list_accounts())
                    .map(|items| items.len())
                    .unwrap_or(0),
            ),
            None => (false, false, 0),
        }
    };
    // legacy 库里还有多少账户、其中多少是 Graph。flectar 模式下 Graph 账户
    // 不会出现在 core 的账户表里，灰度前必须让人一眼看到，避免「邮箱凭空消失」。
    let (legacy_accounts, legacy_graph) = {
        let conn = app.db();
        let items = db::account_list(&conn).unwrap_or_default();
        let graph = items.iter().filter(|account| account.provider == "graph").count();
        (items.len(), graph)
    };
    let mut status = json!({
        "selected": engine::selected().as_str(),
        "started": started,
        // 事件订阅任务是否已挂上（flectar 启动成功即 true）。
        "events": events,
        // 引擎库里的账户数，便于灰度时确认路由生效。
        "accounts": accounts,
        // legacy 库的账户统计：Graph 账户在 flectar 模式下仍留在 legacy。
        "legacyAccounts": legacy_accounts,
        "legacyGraphAccounts": legacy_graph,
        "dbPath": engine::db_path(&app.data_dir).to_string_lossy(),
    });
    // 迁移报告：后台线程写；未完成时只标记 pending，不用「Graph 账户数量」
    // 判断（迁移成功后旧行仍保留，数量不会归零）。
    let migration = app
        .engine_migration
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .clone();
    match migration {
        Some(report) => {
            let failed = report["failed"].as_array().map(Vec::len).unwrap_or(0);
            if started && failed > 0 {
                status["warning"] = json!(format!(
                    "{failed} 个旧账户迁移失败；详见 engine/migration，可在旧库修复后重启重试"
                ));
            }
            status["migration"] = report;
        }
        None => {
            if started && legacy_accounts > 0 {
                status["migrationPending"] = json!(true);
            }
        }
    }
    if let Some(error) = app
        .engine_error
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .clone()
    {
        status["error"] = Value::String(error);
    }
    status
}

/* ---------------- 具体处理 ---------------- */

/// 首屏数据：账户、文件夹、设置、计数
pub(crate) fn bootstrap(app: &Arc<App>, params: &Value) -> RpcResult {
    let conn = app.db();
    // 宿主连接作用域：accountId > 0 时只返回该账户的元数据与计数（独立邮箱 tab）
    let scope_account = param_int(params, "accountId", 0);
    let accounts = if scope_account > 0 {
        db::account_get(&conn, scope_account)?
            .into_iter()
            .collect::<Vec<_>>()
    } else {
        db::account_list(&conn)?
    };
    let settings = db::load_settings(&conn)?;
    let mut mailboxes = Vec::new();
    for account in &accounts {
        mailboxes.extend(db::mailbox_list(&conn, account.id)?);
    }
    // 作用域计数：纯后台 scoped 时按账户过滤；多表查询用表别名限定列
    let count = |sql_all: &'static str, sql_scoped: &'static str| -> i64 {
        if scope_account > 0 {
            conn.query_row(sql_scoped, rusqlite::params![scope_account], |row| row.get(0))
                .unwrap_or(0)
        } else {
            conn.query_row(sql_all, [], |row| row.get(0)).unwrap_or(0)
        }
    };
    let inbox_unread: i64 = count(
        "SELECT COALESCE(SUM(unread), 0) FROM mailboxes WHERE role = 'inbox'",
        "SELECT COALESCE(SUM(unread), 0) FROM mailboxes WHERE role = 'inbox' AND mailboxes.account_id = ?1",
    );
    let starred: i64 = count(
        "SELECT COUNT(*) FROM messages m JOIN mailboxes mb ON mb.id = m.mailbox_id
             WHERE m.flagged = 1 AND mb.role NOT IN ('trash','junk')",
        "SELECT COUNT(*) FROM messages m JOIN mailboxes mb ON mb.id = m.mailbox_id
             WHERE m.flagged = 1 AND mb.role NOT IN ('trash','junk') AND m.account_id = ?1",
    );
    let drafts: i64 = count(
        "SELECT COUNT(*) FROM drafts",
        "SELECT COUNT(*) FROM drafts WHERE drafts.account_id = ?1",
    );
    let outbox: i64 = count(
        "SELECT COUNT(*) FROM outbox WHERE status IN ('queued','sending','failed')",
        "SELECT COUNT(*) FROM outbox WHERE status IN ('queued','sending','failed') AND outbox.account_id = ?1",
    );

    Ok(json!({
        "version": PLUGIN_VERSION,
        "dataDir": app.data_dir.to_string_lossy(),
        "vault": app.secrets.backend(),
        "platform": std::env::consts::OS,
        "accounts": accounts,
        "mailboxes": mailboxes,
        "settings": settings,
        "counts": {
            "inboxUnread": inbox_unread,
            "starred": starred,
            "drafts": drafts,
            "outbox": outbox,
            // legacy 标签域不参与 v2（label/* 返回 -32004），保持形状完整。
            "labels": {},
        }
    }))
}

pub(crate) fn mail_list(app: &Arc<App>, params: &Value) -> RpcResult {
    let settings = {
        let conn = app.db();
        db::load_settings(&conn).unwrap_or_default()
    };
    let filter = db::ThreadFilter {
        mailbox_id: params.get("mailboxId").and_then(Value::as_i64),
        role: params
            .get("role")
            .and_then(Value::as_str)
            .map(|value| value.to_string()),
        account_id: params.get("accountId").and_then(Value::as_i64),
        query: param_str(params, "query"),
        kind: {
            let value = param_str(params, "kind");
            if value.is_empty() {
                "all".into()
            } else {
                value
            }
        },
        limit: param_int(params, "limit", settings.page_size).clamp(1, 300),
        offset: param_int(params, "offset", 0).max(0),
    };
    let conn = app.db();
    let items = db::thread_list(&conn, &filter)?;
    Ok(json!({
        "items": items,
        "offset": filter.offset,
        "limit": filter.limit,
    }))
}

pub(crate) fn mail_thread(app: &Arc<App>, params: &Value) -> RpcResult {
    let account_id = param_int(params, "accountId", 0);
    let thread_id = param_str(params, "threadId");
    if thread_id.is_empty() {
        return Err(RpcError::invalid("缺少会话 ID"));
    }
    let conn = app.db();
    let items = db::message_thread(&conn, account_id, &thread_id)?;
    Ok(json!({ "items": items }))
}

/// W4-A：`mail/markAllRead` legacy 实现（flectar 路径在 engine::mail_extra）。
/// 直写 messages 表把该范围内 unread 清零，返回 updated 数。未知 view 在
/// 这里拦截（db::mark_all_read 不再判断，防止整库误清零）。
pub(crate) fn mail_mark_all_read(app: &Arc<App>, params: &Value) -> RpcResult {
    let raw = param_str(params, "view");
    let view = if raw.trim().is_empty() {
        "inbox".to_string()
    } else {
        raw
    };
    if !matches!(
        view.as_str(),
        "all" | "starred" | "inbox" | "sent" | "drafts" | "archive" | "junk" | "trash"
    ) {
        return Err(RpcError::invalid(format!("view 无效：{view}")));
    }
    let account_id = params.get("accountId").and_then(Value::as_i64);
    // 协议里是 folderId，对应 legacy 的 mailbox
    let mailbox_id = params.get("folderId").and_then(Value::as_i64);
    let conn = app.db();
    let updated = db::mark_all_read(&conn, &view, account_id, mailbox_id)?;
    Ok(json!({ "updated": updated as i64 }))
}

pub(crate) fn mail_part(app: &Arc<App>, params: &Value) -> RpcResult {
    let message_id = param_int(params, "id", 0);
    let index = param_int(params, "index", 0);
    let raw_path = {
        let conn = app.db();
        db::message_raw_path(&conn, message_id)?.unwrap_or_default()
    };
    if raw_path.is_empty() || !std::path::Path::new(&raw_path).is_file() {
        app.rt
            .block_on(sync::ensure_body(Arc::clone(app), message_id, true))?;
    }
    let raw_path = {
        let conn = app.db();
        db::message_raw_path(&conn, message_id)?.unwrap_or_default()
    };
    if raw_path.is_empty() {
        return Err(RpcError::internal("本机没有这封邮件的副本"));
    }
    let raw = std::fs::read(&raw_path)?;
    let (name, bytes, mime) =
        mime::part_bytes(&raw, index).ok_or_else(|| RpcError::internal("找不到该附件"))?;
    if bytes.len() > 30 * 1024 * 1024 {
        return Err(RpcError::internal("附件超过 30 MB，请直接保存到磁盘"));
    }
    Ok(json!({
        "name": name,
        "mime": mime,
        "size": bytes.len(),
        "dataBase64": base64::engine::general_purpose::STANDARD.encode(bytes),
    }))
}

pub(crate) fn mail_export(app: &Arc<App>, params: &Value) -> RpcResult {
    let ids = param_i64_array(params, "ids");
    let dir = {
        let value = param_str(params, "dir");
        if value.is_empty() {
            files::default_output_dir(&app.data_dir)
        } else {
            value
        }
    };
    let mut paths = Vec::new();
    for id in ids {
        app.rt
            .block_on(sync::ensure_body(Arc::clone(app), id, true))?;
        let (raw_path, summary) = {
            let conn = app.db();
            let raw = db::message_raw_path(&conn, id)?.unwrap_or_default();
            let summary = db::message_get(&conn, id)?;
            (raw, summary)
        };
        let Some(summary) = summary else { continue };
        if raw_path.is_empty() {
            continue;
        }
        let raw = std::fs::read(&raw_path)?;
        let suggested = format!(
            "{}-{}.eml",
            summary.subject.chars().take(40).collect::<String>(),
            summary.date
        );
        paths.push(files::export_eml(&raw, &dir, &suggested)?);
    }
    Ok(json!({ "paths": paths, "dir": dir }))
}

pub(crate) fn mail_import(app: &Arc<App>, params: &Value) -> RpcResult {
    let account_id = param_int(params, "accountId", 0);
    let mailbox_id = param_int(params, "mailboxId", 0);
    let path = param_str(params, "path");
    if mailbox_id <= 0 {
        return Err(RpcError::invalid("请选择要导入的文件夹"));
    }
    let bytes = files::read_eml(&path)?;
    let now = now_ms();
    let ctx = ParseContext {
        account_id,
        mailbox_id,
        uid: None,
        internal_date: now,
        seen: true,
        flagged: false,
        answered: false,
        draft: false,
        size: bytes.len() as i64,
    };
    let parsed = mime::parse(&bytes, &ctx).ok_or_else(|| RpcError::internal("无法解析这封 .eml"))?;
    let key = format!("local-{}", uuid::Uuid::new_v4());
    let raw_path = files::raw_path(&app.data_dir, account_id, mailbox_id, &key);
    files::write_raw(&raw_path, &bytes)?;
    let conn = app.db();
    let id = db::message_insert_local(&conn, &parsed.header, &raw_path.to_string_lossy())?;
    db::body_save(&conn, id, &parsed.text, &parsed.html, &parsed.calendar)?;
    db::attachments_replace(&conn, id, &parsed.attachments)?;
    db::message_mark_body_loaded(&conn, id)?;
    Ok(json!({ "id": id }))
}

pub(crate) fn sync_now(app: &Arc<App>, params: &Value) -> RpcResult {
    let mailbox_id = params.get("mailboxId").and_then(Value::as_i64);
    let mut account_id = params.get("accountId").and_then(Value::as_i64);
    // 指定了文件夹就只同步它所属的账户：否则每个账户都会跑一遍 list + status，白等一轮
    if account_id.is_none() {
        if let Some(id) = mailbox_id {
            let conn = app.db();
            if let Some(mailbox) = db::mailbox_get(&conn, id)? {
                account_id = Some(mailbox.account_id);
            }
        }
    }
    let accounts = {
        let conn = app.db();
        match account_id {
            Some(id) => db::account_get(&conn, id)?.into_iter().collect::<Vec<_>>(),
            None => db::account_list(&conn)?,
        }
    };
    if accounts.is_empty() {
        return Err(RpcError::internal("还没有添加账户"));
    }
    let mut reports = Vec::new();
    let mut errors = Vec::new();
    for account in accounts {
        if !app.begin_sync(account.id) {
            errors.push(format!("{} 正在同步中", account.email));
            continue;
        }
        let options = sync::SyncOptions {
            mailbox_ids: mailbox_id.into_iter().collect(),
            limit: param_int(params, "limit", 0).max(0) as usize,
        };
        let result = app
            .rt
            .block_on(sync::sync_account(Arc::clone(app), account.id, options));
        app.end_sync(account.id);
        match result {
            Ok(report) => reports.push(serde_json::to_value(report).unwrap_or(Value::Null)),
            Err(error) => errors.push(format!("{}：{error}", account.email)),
        }
    }
    if reports.is_empty() && !errors.is_empty() {
        return Err(RpcError::internal(errors.join("；")));
    }
    Ok(json!({ "reports": reports, "errors": errors }))
}

pub(crate) fn settings_set(app: &Arc<App>, params: &Value) -> RpcResult {
    let conn = app.db();
    let mut settings: Settings = db::load_settings(&conn)?;
    let patch = params.get("settings").cloned().unwrap_or_else(|| params.clone());
    if let Some(value) = patch.get("theme").and_then(Value::as_str) {
        settings.theme = value.to_string();
    }
    if let Some(value) = patch.get("locale").and_then(Value::as_str) {
        settings.locale = value.to_string();
    }
    if let Some(value) = patch.get("density").and_then(Value::as_str) {
        settings.density = value.to_string();
    }
    if let Some(value) = patch.get("remoteImages").and_then(Value::as_bool) {
        settings.remote_images = value;
    }
    if let Some(value) = patch.get("markReadOnOpen").and_then(Value::as_bool) {
        settings.mark_read_on_open = value;
    }
    if let Some(value) = patch.get("undoDelay").and_then(Value::as_i64) {
        settings.undo_delay = value.clamp(0, 120);
    }
    if let Some(value) = patch.get("syncInterval").and_then(Value::as_i64) {
        settings.sync_interval = value.clamp(0, 240);
    }
    if let Some(value) = patch.get("syncScope").and_then(Value::as_str) {
        settings.sync_scope = value.to_string();
    }
    if let Some(value) = patch.get("initialLimit").and_then(Value::as_i64) {
        settings.initial_limit = value.clamp(20, 2000);
    }
    if let Some(value) = patch.get("layout").and_then(Value::as_str) {
        settings.layout = value.to_string();
    }
    if let Some(value) = patch.get("conversations").and_then(Value::as_bool) {
        settings.conversations = value;
    }
    if let Some(value) = patch.get("pageSize").and_then(Value::as_i64) {
        settings.page_size = value.clamp(10, 300);
    }
    if let Some(value) = patch.get("previewLines").and_then(Value::as_i64) {
        settings.preview_lines = value.clamp(0, 3);
    }
    if let Some(value) = patch.get("showAvatars").and_then(Value::as_bool) {
        settings.show_avatars = value;
    }
    if let Some(value) = patch.get("groupMailByDate").and_then(Value::as_bool) {
        settings.group_mail_by_date = value;
    }
    db::save_settings(&conn, &settings)?;
    Ok(json!({ "settings": settings }))
}

/// 远程图片代理：沙箱里无法直接请求，且要防止打内网
pub(crate) fn mail_fetch_image(app: &Arc<App>, params: &Value) -> RpcResult {
    let url = param_str(params, "url");
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err(RpcError::invalid("图片地址非法"));
    }
    let parsed = reqwest::Url::parse(&url).map_err(|_| RpcError::invalid("图片地址非法"))?;
    let host = parsed
        .host_str()
        .ok_or_else(|| RpcError::invalid("图片地址缺少主机名"))?;
    // 首个 URL 与每一跳重定向都要过白名单，否则 302 一跳就能进内网
    net_guard::check_host(host).map_err(|reason| RpcError::invalid(reason.message()))?;

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .redirect(net_guard::redirect_policy())
        // W8-B8：远程图片固定直连（显式禁代理，含 HTTP_PROXY 等环境变量兜
        // 底）。net_guard 的主机校验只看本机 DNS 视角；走代理时代理侧解析
        // 可能不同（SSRF 降级），因此本客户端不接 core 代理数据面——
        // 开代理的用户与 W6 之前一样直连取图，net_guard 仍逐跳把关。
        .no_proxy()
        .build()
        .map_err(|error| RpcError::internal(format!("创建请求失败：{error}")))?;
    let result = app.rt.block_on(async {
        let response = client
            .get(parsed)
            .header("User-Agent", "DBX-Mail/0.1")
            .header("Accept", "image/*")
            .send()
            .await
            .map_err(|error| format!("下载图片失败：{error}"))?;
        if !response.status().is_success() {
            return Err(format!("服务器返回 {}", response.status()));
        }
        let mime = response
            .headers()
            .get("content-type")
            .and_then(|value| value.to_str().ok())
            .unwrap_or("application/octet-stream")
            .split(';')
            .next()
            .unwrap_or("application/octet-stream")
            .to_string();
        if !mime.starts_with("image/") {
            return Err("目标不是图片".into());
        }
        let bytes = response
            .bytes()
            .await
            .map_err(|error| format!("读取图片失败：{error}"))?;
        if bytes.len() > 8 * 1024 * 1024 {
            return Err("图片超过 8 MB".into());
        }
        Ok::<_, String>((
            mime,
            base64::engine::general_purpose::STANDARD.encode(bytes),
        ))
    })?;
    Ok(json!({
        "mime": result.0,
        "dataUrl": format!("data:{};base64,{}", result.0, result.1),
    }))
}

/* ---------------- 参数工具 ---------------- */

/// 取字符串参数
pub fn param_str(params: &Value, key: &str) -> String {
    params
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string()
}

/// 取整型参数
pub fn param_int(params: &Value, key: &str, fallback: i64) -> i64 {
    params.get(key).and_then(Value::as_i64).unwrap_or(fallback)
}

/// 取布尔参数
pub fn param_bool(params: &Value, key: &str, fallback: bool) -> bool {
    params.get(key).and_then(Value::as_bool).unwrap_or(fallback)
}

/// 取字符串数组（兼容单个字符串，按逗号/分号拆分）
pub fn param_str_array(params: &Value, key: &str) -> Vec<String> {
    match params.get(key) {
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(|item| item.as_str())
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
            .collect(),
        Some(Value::String(value)) => value
            .split([',', ';'])
            .map(|item| item.trim().to_string())
            .filter(|item| !item.is_empty())
            .collect(),
        _ => Vec::new(),
    }
}

/// 取 i64 数组
pub(crate) fn param_i64_array(params: &Value, key: &str) -> Vec<i64> {
    params
        .get(key)
        .and_then(Value::as_array)
        .map(|items| items.iter().filter_map(Value::as_i64).collect())
        .unwrap_or_default()
}

/// 当前毫秒时间戳
pub fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

#[cfg(test)]
mod sync_registry_tests {
    use super::*;

    #[test]
    fn registry_begin_guards_and_finish_frees_slot() {
        let registry = SyncRegistry::new();
        assert!(registry.begin(1));
        assert!(!registry.begin(1));
        registry.update(1, "收件箱", 10, 100);
        registry.finish(1);
        assert!(registry.begin(1));
    }

    #[test]
    fn registry_snapshot_reports_progress() {
        let registry = SyncRegistry::new();
        registry.begin(7);
        registry.update(7, "Inbox", 3, 50);
        let snapshot = registry.snapshot();
        assert_eq!(snapshot.len(), 1);
        assert_eq!(snapshot[0].account_id, 7);
        assert_eq!(snapshot[0].mailbox, "Inbox");
        assert_eq!(snapshot[0].done, 3);
        assert_eq!(snapshot[0].total, 50);
        registry.finish(7);
        assert!(registry.snapshot().is_empty());
    }
}

#[cfg(test)]
mod engine_routing_tests {
    use super::*;
    use std::path::Path;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "dbx-mail-engine-routing-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// 只建 legacy 状态、不启动 flectar 的 App，用于验证回退路径不变。
    fn legacy_app(data_dir: &Path) -> Arc<App> {
        let conn = db::open(&data_dir.join("dbx-mail.db")).unwrap();
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .enable_all()
            .build()
            .unwrap();
        Arc::new(App {
            data_dir: data_dir.to_path_buf(),
            db: Mutex::new(conn),
            secrets: secrets::SecretStore::new(data_dir),
            rt: runtime,
            syncing: SyncRegistry::new(),
            token_cache: Mutex::new(HashMap::new()),
            oauth_pending: Mutex::new(HashMap::new()),
            host_sessions: Mutex::new(HashMap::new()),
            engine_links: Mutex::new(HashMap::new()),
            engine_oauth: Mutex::new(HashMap::new()),
            engine_migration: Mutex::new(None),
            engine: Mutex::new(None),
            engine_error: Mutex::new(None),
        })
    }

    /// 启动 flectar 引擎（临时目录、无账户、不上网）。
    fn flectar_app(data_dir: &Path) -> Arc<App> {
        std::env::set_var("MAIL_ENGINE", "flectar");
        std::env::set_var("DBX_MAIL_SECRET_FILE", "1");
        let conn = db::open(&data_dir.join("dbx-mail.db")).unwrap();
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .unwrap();
        let secrets = secrets::SecretStore::new(data_dir);
        let handle = runtime
            .block_on(engine::start(data_dir, Arc::new(secrets.clone())))
            .expect("flectar 引擎应能在临时目录启动");
        Arc::new(App {
            data_dir: data_dir.to_path_buf(),
            db: Mutex::new(conn),
            secrets,
            rt: runtime,
            syncing: SyncRegistry::new(),
            token_cache: Mutex::new(HashMap::new()),
            oauth_pending: Mutex::new(HashMap::new()),
            host_sessions: Mutex::new(HashMap::new()),
            engine_links: Mutex::new(engine::hostconn::load_links(data_dir)),
            engine_oauth: Mutex::new(HashMap::new()),
            engine_migration: Mutex::new(None),
            engine: Mutex::new(Some(handle)),
            engine_error: Mutex::new(None),
        })
    }

    #[test]
    fn engine_status_reports_started_events_and_accounts() {
        let dir = temp_dir("status");
        let app = flectar_app(&dir);
        let status = dispatch(&app, "engine/status", &json!({})).unwrap();
        assert_eq!(status["selected"], "flectar");
        assert_eq!(status["started"], true);
        assert_eq!(status["events"], true);
        assert_eq!(status["accounts"], 0);
        assert_eq!(status["legacyAccounts"], 0);
        assert_eq!(status["legacyGraphAccounts"], 0);
        assert!(status.get("warning").is_none());
        assert!(status.get("error").is_none());
    }

    #[test]
    fn routed_bootstrap_returns_complete_v1_shape_without_legacy_data() {
        let dir = temp_dir("bootstrap");
        let app = flectar_app(&dir);

        let boot = dispatch(&app, "app/bootstrap", &json!({})).unwrap();
        assert_eq!(boot["accounts"], json!([]));
        assert_eq!(boot["mailboxes"], json!([]));
        assert!(boot["version"].is_string());
        assert!(boot["dataDir"].is_string());
        assert!(boot["vault"].is_string());
        assert!(boot["platform"].is_string());

        // Settings 的键必须一个不少（未知键用 v1 默认值，不能是 undefined）。
        for key in [
            "theme",
            "locale",
            "density",
            "remoteImages",
            "markReadOnOpen",
            "undoDelay",
            "syncInterval",
            "syncScope",
            "initialLimit",
            "layout",
            "conversations",
            "pageSize",
        ] {
            assert!(
                boot["settings"].get(key).is_some(),
                "settings 缺字段 {key}"
            );
        }
        for key in ["inboxUnread", "starred", "drafts", "outbox"] {
            assert!(boot["counts"].get(key).is_some(), "counts 缺字段 {key}");
        }

        // 作用域账户不存在时同样返回完整空结构（不回落 legacy 数据）。
        let scoped = dispatch(&app, "app/bootstrap", &json!({ "accountId": 999 })).unwrap();
        assert_eq!(scoped["accounts"], json!([]));
        assert_eq!(scoped["mailboxes"], json!([]));
        assert!(scoped["settings"].get("pageSize").is_some());
    }

    #[test]
    fn engine_oauth_begins_polls_and_cancels_without_a_browser() {
        let dir = temp_dir("oauth");
        let app = flectar_app(&dir);

        // 缺 client id：参数错误，不启动任务。
        let missing = dispatch(&app, "account/oauthBegin", &json!({})).unwrap_err();
        assert_eq!(missing.code, -32602);

        // 合法 GUID：core 建好回环监听并给出 common 授权 URL。
        let begin_params =
            json!({ "tenantId": "common", "clientId": "11111111-2222-3333-4444-555555555555" });
        let mut attempts = 0;
        let begin = loop {
            match dispatch(&app, "account/oauthBegin", &begin_params) {
                Ok(value) => break value,
                // core 的 OAuth 应用凭据是进程级全局：同进程并行的其它测试启动引擎或保存
                // 设置时会把它覆盖成空值（生产里一个进程只有一个引擎，没有这个竞争）。
                // begin 每次都会重新登记 client id，有限次重试即可越过这个窗口；真正的
                // 回归（始终登记不上）会把重试耗尽并让测试失败。
                Err(error) if error.message.contains("no app keys") && attempts < 50 => {
                    attempts += 1;
                    std::thread::sleep(Duration::from_millis(20));
                }
                Err(error) => panic!("account/oauthBegin 失败：{error:?}"),
            }
        };
        let url = begin["authorizeUrl"].as_str().unwrap_or_default();
        let state = begin["state"].as_str().unwrap_or_default();
        assert!(url.contains("login.microsoftonline.com/common/oauth2/v2.0/authorize"), "{url}");
        assert!(url.contains("code_challenge_method=S256"), "{url}");
        assert!(!state.is_empty());

        // 还在等浏览器回调 → pending；此时 account/add 不得重复建号。
        let pending = dispatch(&app, "account/oauthStatus", &json!({ "state": state })).unwrap();
        assert_eq!(pending["status"], "pending");
        let early = dispatch(
            &app,
            "account/add",
            &json!({ "provider": "graph", "oauthState": state, "email": "x@example.com" }),
        )
        .unwrap_err();
        assert!(early.message.contains("授权尚未完成"), "{}", early.message);

        // 取消后任务消失，轮询按过期处理。
        let cancelled = dispatch(&app, "account/oauthCancel", &json!({ "state": state })).unwrap();
        assert_eq!(cancelled["ok"], true);
        let expired = dispatch(&app, "account/oauthStatus", &json!({ "state": state })).unwrap();
        assert_eq!(expired["status"], "expired");

        // 未知 state 也是 expired（与 v1 一致）。
        let unknown = dispatch(&app, "account/oauthStatus", &json!({ "state": "nope" })).unwrap();
        assert_eq!(unknown["status"], "expired");
    }

    #[test]
    fn routed_account_ops_reject_unknown_ids() {
        let dir = temp_dir("account-ops");
        let app = flectar_app(&dir);

        let removed = dispatch(&app, "account/remove", &json!({ "id": 4242 })).unwrap_err();
        assert_eq!(removed.code, -32000);
        assert!(removed.message.contains("账户不存在"));

        let updated = dispatch(&app, "account/update", &json!({ "id": 4242 })).unwrap_err();
        assert_eq!(updated.code, -32000);
        assert!(updated.message.contains("账户不存在"));

        // 参数缺失是参数错误，而不是业务错误。
        let missing = dispatch(&app, "account/remove", &json!({})).unwrap_err();
        assert_eq!(missing.code, -32602);
    }

    #[test]
    fn routed_readonly_methods_return_empty_v1_shapes() {
        let dir = temp_dir("readonly");
        let app = flectar_app(&dir);

        let accounts = dispatch(&app, "account/list", &json!({})).unwrap();
        assert_eq!(accounts["items"], json!([]));

        let mailboxes = dispatch(&app, "mailbox/list", &json!({})).unwrap();
        assert_eq!(mailboxes["items"], json!([]));

        let list = dispatch(&app, "mail/list", &json!({ "role": "inbox" })).unwrap();
        assert_eq!(list["items"], json!([]));
        assert_eq!(list["offset"], 0);
        assert!(list["limit"].as_i64().unwrap() >= 1);

        // sync/status 由 core 事件快照提供（空引擎时为空）。
        let status = dispatch(&app, "sync/status", &json!({})).unwrap();
        assert_eq!(status["running"], json!([]));
        assert_eq!(status["progress"], json!([]));
        assert_eq!(status["log"], json!([]));

        // 不存在的会话：core 返回 NotFound → JSON-RPC 错误，而不是崩溃。
        let error = dispatch(&app, "mail/thread", &json!({ "threadId": "999" })).unwrap_err();
        assert_eq!(error.code, -32000);
        // 非数字会话 ID 是参数错误。
        let invalid = dispatch(&app, "mail/thread", &json!({ "threadId": "abc" })).unwrap_err();
        assert_eq!(invalid.code, -32602);
    }

    #[test]
    fn routed_settings_by_connection_and_legacy_only_methods() {
        let dir = temp_dir("settings-host");
        let app = flectar_app(&dir);

        // settings/get|set 都落 core，重启前即可读回。
        let saved = dispatch(
            &app,
            "settings/set",
            &json!({ "settings": { "theme": "dark", "locale": "pt", "syncInterval": 15 } }),
        )
        .unwrap();
        assert_eq!(saved["settings"]["theme"], "dark");
        assert_eq!(saved["settings"]["locale"], "pt");
        assert_eq!(saved["settings"]["syncInterval"], 15);
        let read = dispatch(&app, "settings/get", &json!({})).unwrap();
        assert_eq!(read["settings"]["theme"], "dark");

        // 未建立的连接返回 null，而不是报错。
        let by_connection =
            dispatch(&app, "account/byConnection", &json!({ "connectionId": "nope" })).unwrap();
        assert_eq!(by_connection["account"], Value::Null);
        let missing = dispatch(&app, "account/byConnection", &json!({})).unwrap_err();
        assert_eq!(missing.code, -32602);

        // legacy 专属的导入/导出在 flectar 模式下显式 unsupported。
        for method in ["mail/import", "mail/export"] {
            let error = dispatch(&app, method, &json!({ "ids": [1] })).unwrap_err();
            assert_eq!(error.code, -32004, "{method}");
            assert!(error.message.contains("unsupported"), "{method}");
        }

        // 不存在的账户：discover 报业务错误（与 legacy 一致）。
        let discover = dispatch(&app, "account/discover", &json!({ "id": 99 })).unwrap_err();
        assert_eq!(discover.code, -32000);
    }

    #[test]
    fn without_engine_every_method_stays_on_legacy() {
        let dir = temp_dir("legacy");
        let app = legacy_app(&dir);
        assert!(routed(&app, |_| Ok(Value::Null)).is_none());
        let list = dispatch(&app, "mail/list", &json!({})).unwrap();
        assert_eq!(list["items"], json!([]));
        let status = dispatch(&app, "engine/status", &json!({})).unwrap();
        assert_eq!(status["started"], false);
        assert_eq!(status["events"], false);
        assert_eq!(status["accounts"], 0);
    }
}

#[cfg(test)]
mod outcome_message_tests {
    use super::*;

    #[test]
    fn success_and_rpc_error_keep_their_shape() {
        let ok = outcome_message(json!(7), "mail/list", Ok(Ok(json!({ "n": 1 }))));
        assert_eq!(ok["id"], 7);
        assert_eq!(ok["result"]["n"], 1);
        assert!(ok.get("error").is_none());

        let err = outcome_message(json!("a"), "mail/list", Ok(Err(RpcError::invalid("bad"))));
        assert_eq!(err["id"], "a");
        assert_eq!(err["error"]["code"], -32602);
        assert_eq!(err["error"]["message"], "bad");
    }

    #[test]
    fn a_panicking_handler_still_gets_an_error_reply() {
        let outcome = std::panic::catch_unwind(|| -> RpcResult { panic!("boom") });
        let message = outcome_message(json!(9), "mail/get", outcome);
        // 回包必须带上原请求 id，宿主才能把它配对到挂起的调用上。
        assert_eq!(message["id"], 9);
        assert_eq!(message["error"]["code"], -32000);
        assert!(message["error"]["message"].as_str().unwrap().contains("mail/get"));
        assert!(message.get("result").is_none());
    }
}

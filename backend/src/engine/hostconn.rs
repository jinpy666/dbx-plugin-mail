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
//! - Graph 双模式：`auth_mode=app`（client credentials，无浏览器）走 core 的
//!   `add_graph_app_account`，client secret 同样只放内存覆盖层
//!   （`Slot::GraphApp` 应用注册 JSON）：core 调用被包在
//!   [`super::credentials::SecretCredentials::graph_scope`] 的「只进内存」作用域里，
//!   注册信息从不经过持久化保管（不是落盘后再删）；`auth_mode=browser` 的授权在
//!   插件工作台里完成，宿主生命周期里没有交互式授权，显式返回 `-32004`。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use flectar_mail_core::accounts::credentials::{CredentialStore, Slot};
use flectar_mail_core::models::{
    AddGraphAppAccountArgs, AddPasswordAccountArgs, CheckInterval, ConnectionSecurity,
    MailConnectionSettings, MailProtocol,
};
use flectar_mail_core::oauth::tokens::GraphAppRegistration;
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

/// spec.kind → core 协议与 JMAP 会话地址（W10：pop3/jmap 落各自语义）。
fn protocol_of(spec: &crate::hostconn::Spec) -> (MailProtocol, String) {
    match spec.kind.as_str() {
        "pop3" => (MailProtocol::Pop3, String::new()),
        "jmap" => (MailProtocol::Jmap, spec.jmap_url.clone()),
        _ => (MailProtocol::Imap, String::new()),
    }
}

/// 宿主连接参数 → core 建号参数。`spec` 已经把 runtime 端点、security 与
/// SMTP 配置归一化，这里只做类型映射。W10 起 kind=pop3/jmap 分别建
/// POP3/JMAP 账户（JMAP 无收信主机/端口，走 jmap_url 会话发现，与向导
/// createJmap 同款）；SMTP 独立凭据透传（smtp_username 走连接设置，
/// smtp_password 走 add 的独立密码位，空 = 沿用账户密码）。
fn account_args(spec: &crate::hostconn::Spec) -> AddPasswordAccountArgs {
    let account = &spec.account;
    let (mail_protocol, jmap_url) = protocol_of(spec);
    let mut connection = MailConnectionSettings::new(
        security(&account.imap_security),
        security(&account.smtp_security),
    );
    // SMTP 独立用户名：空 = 沿用账户用户名（core 语义 None）
    connection.smtp_username =
        (!spec.smtp_username.is_empty()).then(|| spec.smtp_username.clone());
    AddPasswordAccountArgs {
        email: account.email.clone(),
        display_name: {
            let name = account.display_name.trim();
            (!name.is_empty()).then(|| name.to_string())
        },
        username: account.username.clone(),
        password: spec.password.clone(),
        mail_protocol,
        jmap_url,
        incoming_host: account.imap_host.clone(),
        incoming_port: account.imap_port,
        smtp_host: account.smtp_host.clone(),
        smtp_port: if account.smtp_host.is_empty() {
            0
        } else {
            account.smtp_port
        },
        // SMTP 独立密码：Some=设置（随后进内存覆盖层）；None=保留/沿用账户密码
        smtp_password: (!spec.smtp_password.is_empty()).then(|| spec.smtp_password.clone()),
        connection,
    }
}

/// 宿主连接的端点变更判定（W10）：spec 与 core 现值在协议 / jmap_url /
/// 收发端点 / 加密方式 / 用户名 / SMTP 独立用户名任一不同 → 需要走
/// `add_account_password` 的同邮箱编辑。只对密码账户有意义（Graph 在
/// connect 入口已分流到 [`connect_graph`]；向导 OAuth 账户不会被宿主连接复用成
/// 密码编辑对象）。
fn endpoint_changed(
    spec: &crate::hostconn::Spec,
    config: &flectar_mail_core::models::AccountConfig,
) -> bool {
    let account = &spec.account;
    let (protocol, jmap_url) = protocol_of(spec);
    let smtp_port = if account.smtp_host.is_empty() {
        0
    } else {
        account.smtp_port
    };
    let smtp_username = (!spec.smtp_username.is_empty()).then(|| spec.smtp_username.clone());
    config.mail_protocol != protocol
        || config.jmap_url != jmap_url
        || config.incoming_host != account.imap_host
        || config.incoming_port != account.imap_port
        || config.settings.connection.incoming_security != security(&account.imap_security)
        || config.username != account.username
        || config.smtp_host != account.smtp_host
        || config.smtp_port != smtp_port
        || config.settings.connection.smtp_security != security(&account.smtp_security)
        || config.settings.connection.smtp_username != smtp_username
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
pub(super) fn wait_for_folders(app: &Arc<App>, handle: &EngineHandle, account_id: i64) {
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

/// connect 之后的后台启动：等首次文件夹发现（上限 [`FOLDER_WAIT`]），再做首拉。
///
/// 只用于**快速重连**：宿主在 `connection/connect` 返回后才建工作台 tab
/// （`openPluginConnection` 先 `ensureConnected` 再 `openPluginWorkbench`），
/// 这条路上一旦等网络，tab 就晚出现。本地缓存里账户的文件夹已经在了，发现与
/// 首拉完全可以晚一步；状态经 core 事件回流，tab 自己会补上。
fn kick_after_connect(app: &Arc<App>, handle: &EngineHandle, account_id: i64) {
    let app = Arc::clone(app);
    let handle = handle.clone();
    let core = handle.core().clone();
    // 普通线程而非 `app.rt.spawn`：`wait_for_folders` 内部要 `block_on` 同一个
    // 运行时，在运行时任务里再 block_on 会 panic。
    std::thread::spawn(move || {
        wait_for_folders(&app, &handle, account_id);
        let _ = app.rt.block_on(core.sync_accounts(Some(&[account_id])));
    });
}

/// 宿主重连 Graph 账户时，本轮请求是否仍读**同一个邮箱**、且账户确实是
/// Graph 账户。只有两者都成立才允许跳过 core 的联网探测：换邮箱必须走
/// `add_graph_app_account`（它拒绝把已有账户改指到另一个用户的邮箱），
/// 同邮箱但换成密码账户则不能拿 Graph 注册去覆盖它的配置。
fn graph_same_mailbox(
    app: &Arc<App>,
    core: &flectar_mail_core::Core,
    account_id: i64,
    args: &AddGraphAppAccountArgs,
) -> bool {
    let requested = requested_graph_mailbox(args);
    let configs = match app.rt.block_on(core.list_account_configs()) {
        Ok(configs) => configs,
        // 读不到配置就按老路走：宁可慢一次，也不猜账户归属。
        Err(_) => return false,
    };
    configs
        .iter()
        .find(|config| config.id == account_id)
        .is_some_and(|config| graph_mailbox_matches(config.mail_protocol, &config.username, requested))
}

/// 本次请求要读的邮箱：`user_id` 留空按邮箱地址（core 同款兜底）。
fn requested_graph_mailbox(args: &AddGraphAppAccountArgs) -> &str {
    let mailbox = args.mailbox.trim();
    if mailbox.is_empty() {
        args.email.trim()
    } else {
        mailbox
    }
}

/// 快速重连的纯判定：账户必须是 Graph，且配置里的 mailbox 与本次请求一致
/// （忽略大小写）。同邮箱的 IMAP/POP3 账户不能被 Graph 注册覆盖成别的协议。
fn graph_mailbox_matches(protocol: MailProtocol, current: &str, requested: &str) -> bool {
    protocol == MailProtocol::Graph && current.trim().eq_ignore_ascii_case(requested)
}

/// 宿主送来的注册（tenant / client id / secret）是否换过。
///
/// 只比内存覆盖层里 core 上一次存下的那份：宿主来源的 secret 从不落盘，覆盖层
/// 为空说明是进程重启后的重连（持久化里的注册属于向导/迁移账户），此时无法也
/// 不该联网验证，仍走快速重连。同一进程内 secret 变了就必须联网探测——否则错误
/// secret 被静默接受，宿主以为连上了，要等第一次同步才暴露。
fn graph_registration_changed(
    handle: &EngineHandle,
    account_id: i64,
    registration: &str,
) -> bool {
    registration_differs(
        handle
            .credentials()
            .overlay_get(account_id, Slot::GraphApp)
            .as_deref(),
        registration,
    )
}

/// 覆盖层里有旧注册且与本次不同才算「换了」；没有旧注册（进程刚重启，或账户
/// 从来没有宿主注册）时无法判断，按未变处理，保持快速重连。
fn registration_differs(current: Option<&str>, incoming: &str) -> bool {
    current.is_some_and(|current| current != incoming)
}

/// 宿主连接参数 → core 的 Graph 纯后台建号参数。邮箱即 UPN 的常见形态兜底：
/// `user_id` 留空时 `mailbox` 为空，由 core 按邮箱地址处理。
fn graph_app_args(spec: &crate::hostconn::Spec) -> AddGraphAppAccountArgs {
    let account = &spec.account;
    AddGraphAppAccountArgs {
        email: account.email.clone(),
        display_name: {
            let name = account.display_name.trim();
            (!name.is_empty()).then(|| name.to_string())
        },
        mailbox: account.user_id.trim().to_string(),
        tenant_id: account.tenant_id.trim().to_string(),
        client_id: account.client_id.trim().to_string(),
        client_secret: spec.client_secret.trim().to_string(),
    }
}

/// Graph 应用注册的凭据槽位内容（camelCase JSON，与 core 的
/// `Slot::GraphApp` 同形）。只在 core 没有把注册写进内存覆盖层时作兜底，
/// 不进日志。
fn graph_registration_json(args: &AddGraphAppAccountArgs) -> String {
    serde_json::to_string(&GraphAppRegistration {
        tenant_id: args.tenant_id.clone(),
        client_id: args.client_id.clone(),
        client_secret: args.client_secret.clone(),
    })
    .unwrap_or_default()
}

/// 宿主连接的 Graph 账户：只接纯后台（`auth_mode=app`，client credentials，
/// 无浏览器交互）。流程与密码账户同构：
///
/// 1. 已有同邮箱账户、且本次仍读同一个邮箱**且 secret 没变**时走**快速重连**：
///    注册只覆盖内存覆盖层，不联网探测，connect 立刻返回。宿主必须等 connect
///    返回才建工作台 tab，所以这里省下的 1-2 秒直接变成 tab 的打开速度；凭据/
///    租户是否仍然可用交给 core 的同步 worker，失败以账户状态（`syncError`）
///    在 tab 里呈现；
/// 2. 首次建号、换了读取的邮箱，或宿主送来了**不同的 secret**（编辑连接）时
///    `add_graph_app_account` 幂等建号/重新登记（它会联网探测租户与邮箱，secret
///    错误或租户不可达在这里直接失败，不建「空壳」账户）。换了 secret 必须联网：
///    否则错误 secret 会被静默接受，宿主以为连上了，实际要等第一次同步才暴露；
/// 3. client secret **从不落盘**：调用被包在 `graph_scope(true)`（只进内存）里，
///    core 对 `Slot::GraphApp` 的 `store` 只写内存覆盖层，持久化保管里不会出现
///    宿主的注册信息——不存在「先落盘、事后删除」的窗口，进程被杀也不留副本；
/// 4. 会话表 + 绑定；快速重连接着就返回（文件夹发现与首拉交给后台），
///    新账户仍先等文件夹出现再返回。
///
/// 复用向导/迁移账户（同邮箱已有账户、持久化保管里本来就有它自己的注册）时，
/// 宿主的 secret 只覆盖在内存层，用户自己持久化的那份原样保留；`disconnect`
/// 丢掉内存层后账户回落到自己的持久化注册——它本来就是用户自己建的，继续可用
/// 是合法的，但这意味着断开**不等于撤销访问**，见 [`disconnect`]。
///
/// 浏览器授权（`auth_mode=browser`）的账户在插件工作台里完成 Microsoft
/// 登录，宿主生命周期里没有这一步，显式 `-32004`。
fn connect_graph(app: &Arc<App>, handle: &EngineHandle, spec: &crate::hostconn::Spec) -> RpcResult {
    if spec.account.auth_type != model::AUTH_TYPE_APP_ONLY || spec.client_secret.trim().is_empty() {
        return Err(RpcError::new(
            -32004,
            "unsupported：浏览器授权的 Microsoft 365 账户需要在插件工作台里完成 Microsoft 登录；\
             要在连接管理器里直接连接，请把授权方式改为「纯后台（应用）」并填写 Client Secret",
        ));
    }

    let core = handle.core();
    let accounts = app
        .rt
        .block_on(core.list_accounts())
        .map_err(|error| core_error("读取账户失败", error))?;
    let existing = match_account(&accounts, &spec.account.email);

    let args = graph_app_args(spec);
    let registration = graph_registration_json(&args);
    // 快速重连判定必须赶在 `args` 被移动前算完（要读 core 的账户配置）。
    // secret/租户/应用登记与内存里的不同（宿主编辑了连接）时不能走快速重连：
    // 换过的错误 secret 必须由 core 联网探测当场拒掉，账户保持原样。
    let reconnect = existing.filter(|id| {
        graph_same_mailbox(app, core, *id, &args)
            && !graph_registration_changed(handle, *id, &registration)
    });

    let account_id = match reconnect {
        Some(account_id) => {
            // 宿主重新打开已有连接：注册只进内存覆盖层，不联网探测——宿主在
            // connect 返回后才建 tab，这一步的联网成本会原样变成 tab 延迟。
            handle
                .credentials()
                .adopt_host(account_id, Slot::GraphApp, &registration, false);
            // 断开时被切到「仅手动检查」；重连恢复自动同步。
            let _ = app
                .rt
                .block_on(core.set_account_check_interval(account_id, CheckInterval::App));
            account_id
        }
        None => {
            // 重新登记前的内存覆盖项：登记失败时还原，不让失败的尝试改动现有状态。
            let previous_overlay =
                existing.and_then(|id| handle.credentials().overlay_get(id, Slot::GraphApp));
            let added = {
                // 作用域只包住 core 调用（探测 + 登记），返回即释放闸门。
                let _scope = handle.credentials().graph_scope(true);
                app.rt.block_on(core.add_graph_app_account(args))
            };
            let account = match added {
                Ok(account) => account,
                Err(error) => {
                    if let Some(id) = existing {
                        handle
                            .credentials()
                            .restore_overlay(id, Slot::GraphApp, previous_overlay);
                    }
                    return Err(super::add_error("连接失败", error));
                }
            };
            let account_id = account.id;
            // 正常情况下 core 的 store 已经把注册放进了覆盖层；万一没有（core 改了
            // 存储时机），兜底放一份——只进内存，不删也不写持久化。
            if !handle.credentials().has_overlay(account_id, Slot::GraphApp) {
                handle
                    .credentials()
                    .adopt_host(account_id, Slot::GraphApp, &registration, false);
            }
            if existing.is_some() {
                // 断开时被切到「仅手动检查」；重连恢复自动同步。
                let _ = app
                    .rt
                    .block_on(core.set_account_check_interval(account_id, CheckInterval::App));
            }
            account_id
        }
    };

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
                password: String::new(),
                client_secret: spec.client_secret.trim().to_string(),
                smtp_username: String::new(),
                smtp_password: String::new(),
            },
        );
    }
    link_account(app, &spec.connection_id, account_id);
    if reconnect.is_some() {
        // 快速重连：本地已有文件夹，发现与首拉都交给后台，connect 不等网络。
        kick_after_connect(app, handle, account_id);
    } else {
        // 新账户：先等文件夹落地再返回，tab 一打开就能看到收件箱结构。
        wait_for_folders(app, handle, account_id);
        // 后台首拉：不阻塞 connect 返回；core 的 actor 负责后续轮询。
        let core = handle.core().clone();
        app.rt.spawn(async move {
            let _ = core.sync_accounts(Some(&[account_id])).await;
        });
    }

    Ok(json!({
        "success": true,
        "message": format!("已连接 {}（Microsoft 365 纯后台）", spec.account.email),
    }))
}

/// 把 `account/update` 给出的注册字段合并到当前注册上：缺的字段沿用旧值
/// （只轮换 client secret 时前端不会重发 tenant / client id）。
fn merge_graph_registration(
    current: Option<GraphAppRegistration>,
    tenant_id: &str,
    client_id: &str,
    client_secret: &str,
) -> Result<GraphAppRegistration, String> {
    let pick = |given: &str, old: Option<&str>| {
        let given = given.trim();
        if given.is_empty() {
            old.unwrap_or_default().trim().to_string()
        } else {
            given.to_string()
        }
    };
    let merged = GraphAppRegistration {
        tenant_id: pick(tenant_id, current.as_ref().map(|item| item.tenant_id.as_str())),
        client_id: pick(client_id, current.as_ref().map(|item| item.client_id.as_str())),
        client_secret: pick(client_secret, current.as_ref().map(|item| item.client_secret.as_str())),
    };
    if merged.tenant_id.is_empty() {
        return Err("请填写租户 ID".into());
    }
    if merged.client_id.is_empty() {
        return Err("请填写 Azure 应用的 Client ID".into());
    }
    if merged.client_secret.is_empty() {
        return Err("请填写 Client Secret".into());
    }
    Ok(merged)
}

/// `account/update` 里的 Graph 纯后台注册更新：请求带 `clientSecret` /
/// `tenantId` / `clientId` 任一且账户是 Graph 账户时，用 core 的
/// `update_graph_app_registration` 换注册信息（联网探测目标邮箱，失败不改任何
/// 东西；成功后 core 重启该账户的 worker）。缺的字段沿用当前注册（先读内存
/// 覆盖层，再读持久化保管）。
///
/// 宿主连接的账户（有绑定）保持「secret 只在内存」：core 调用被包在
/// `graph_scope(true)` 里，新注册只写内存覆盖层、不碰持久化保管（若账户另有
/// 向导/迁移持久化的注册，它原样保留），并同步更新会话表里的 client secret。
/// 非宿主账户走 `graph_scope(false)`：照常持久化，且 `store` 会同步更新已有
/// 的覆盖项，worker 重启后读到的就是新注册。
///
/// 返回 `Ok(true)` = 已处理；`Ok(false)` = 请求没有注册字段，或账户不是
/// Graph 账户（调用方继续既有流程）。由 `write::account_update` 在读到账户
/// 存在之后调用。
pub fn update_graph_registration(
    app: &Arc<App>,
    handle: &EngineHandle,
    account_id: i64,
    params: &Value,
) -> Result<bool, RpcError> {
    let secret = param_str(params, "clientSecret");
    let tenant = param_str(params, "tenantId");
    let client = param_str(params, "clientId");
    if secret.trim().is_empty() && tenant.trim().is_empty() && client.trim().is_empty() {
        return Ok(false);
    }
    let core = handle.core();
    let configs = app
        .rt
        .block_on(core.list_account_configs())
        .map_err(|error| core_error("读取账户失败", error))?;
    let is_graph = configs
        .iter()
        .find(|config| config.id == account_id)
        .is_some_and(|config| config.mail_protocol == MailProtocol::Graph);
    if !is_graph {
        return Ok(false);
    }

    let current = handle
        .credentials()
        .load(account_id, Slot::GraphApp)
        .ok()
        .and_then(|text| serde_json::from_str::<GraphAppRegistration>(&text).ok());
    let registration = merge_graph_registration(current, &tenant, &client, &secret)
        .map_err(RpcError::invalid)?;
    let host_bound = connection_for(app, account_id).is_some();
    let previous_overlay = handle.credentials().overlay_get(account_id, Slot::GraphApp);
    let updated = {
        let _scope = handle.credentials().graph_scope(host_bound);
        app.rt.block_on(core.update_graph_app_registration(
            account_id,
            &registration.tenant_id,
            &registration.client_id,
            &registration.client_secret,
        ))
    };
    if let Err(error) = updated {
        if host_bound {
            handle
                .credentials()
                .restore_overlay(account_id, Slot::GraphApp, previous_overlay);
        }
        return Err(super::add_error("保存账户失败", error));
    }

    if host_bound {
        // 兜底：core 没把新注册放进覆盖层时补一份（只进内存）。
        if !handle.credentials().has_overlay(account_id, Slot::GraphApp) {
            let encoded = serde_json::to_string(&registration).unwrap_or_default();
            handle
                .credentials()
                .adopt_host(account_id, Slot::GraphApp, &encoded, false);
        }
        let mut sessions = app
            .host_sessions
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        for session in sessions.values_mut().filter(|item| item.account_id == account_id) {
            session.client_secret = registration.client_secret.clone();
        }
    }
    Ok(true)
}

/// `connection/connect`：幂等建号/刷新凭据 + 后台首拉。
pub fn connect(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let spec = crate::hostconn::spec_from_lifecycle(params)?;

    // Graph：宿主生命周期没有浏览器交互，只接纯后台（client credentials）；
    // 浏览器授权的账户在插件工作台里建，见 [`connect_graph`]。
    if spec.account.provider == "graph" {
        return connect_graph(app, handle, &spec);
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
            // W10：宿主编辑表单后会对同一连接重发 connect。端点 / 加密方式 /
            // 用户名 / jmap_url 任一与 core 现值不同时，走与新建同款的
            // `add_account_password`（同邮箱 = 编辑：保留 id 与账户代理，
            // 重新连接校验——`server_edit` 同款语义）；完全一致时维持轻刷。
            let configs = app
                .rt
                .block_on(core.list_account_configs())
                .map_err(|error| core_error("读取账户失败", error))?;
            let endpoint_changed = configs
                .iter()
                .find(|config| config.id == account_id)
                .is_some_and(|config| endpoint_changed(&spec, config));
            if endpoint_changed {
                app.rt
                    .block_on(core.add_account_password(account_args(&spec)))
                    .map_err(|error| super::add_error("连接失败", error))?;
            }
            // 编辑路径会把密码重新落进持久化保管。宿主来源的账户要保持
            // 「凭据只在内存」不变式：编辑后删除持久化副本（同新建）。
            // 复用向导账户时不动持久化凭据（编辑已把它更新为宿主当前值，
            // 断开后回落这份，账户不至于失联）。
            let host_linked = linked_account(app, &spec.connection_id) == Some(account_id);
            (account_id, endpoint_changed && host_linked)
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
    // SMTP 独立密码（W10）：非空进内存覆盖层（forget 语义同主密码——宿主
    // 来源的账户编辑/新建后删除持久化副本）；空则不动已存值——宿主表单
    // 无法区分「没填」与「清除」，清除请在插件内服务器设置操作。
    if !spec.smtp_password.is_empty() {
        handle.credentials().adopt_host(
            account_id,
            Slot::SmtpPassword,
            &spec.smtp_password,
            created,
        );
    }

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
                // W10：SMTP 独立凭据同会话语义（legacy 兼容查询用）
                smtp_username: spec.smtp_username.clone(),
                smtp_password: spec.smtp_password.clone(),
            },
        );
    }
    link_account(app, &spec.connection_id, account_id);
    wait_for_folders(app, handle, account_id);

    // 后台首拉：不阻塞 connect 返回；core 的 actor 负责后续轮询/IDLE。
    {
        let core = handle.core().clone();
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

    // 账户另有自己持久化的 Graph 注册（向导/迁移建的）：断开只丢宿主那份。
    let mut own_registration = false;
    if let Some(account_id) = account_id {
        let core = handle.core();
        // 断连后只保留「用户手动检查 + 启动时检查」，不再后台轮询/推送；
        // 宿主提供的密码随会话一起从内存丢弃。
        handle.credentials().drop_host(account_id);
        // 纯后台 Graph 账户：core 里缓存的应用令牌（最长约 1 小时）也一并作废，
        // 宿主这一份凭据（内存里的注册 + 缓存的令牌）到此为止。对其它账户是空操作。
        // 注意这不等于撤销：复用向导/迁移账户时，账户自己持久化的注册仍在，
        // 插件自己之后还能凭它取令牌（见下面 `own_registration`）；只有纯宿主
        // 建的账户在断开后才真的没有凭据可用。
        app.rt.block_on(core.forget_graph_app_token(account_id));
        own_registration = handle.credentials().has_persisted(account_id, Slot::GraphApp);
        let _ = app
            .rt
            .block_on(core.set_account_check_interval(account_id, CheckInterval::Manual));
        let _ = app.rt.block_on(core.set_account_push(account_id, false));
    }
    unlink_account(app, &connection_id);

    if own_registration {
        // 不声称「已撤销」：这个账户有它自己保存的应用凭据，断开后仍可由插件
        // 手动检查；要彻底收回访问请在插件里删除该账户或更换其凭据。
        return Ok(json!({
            "success": true,
            "message": "已断开宿主连接；该账户另有插件内保存的应用凭据，断开不会撤销它对邮箱的访问",
        }));
    }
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
    fn account_args_map_pop3_jmap_and_smtp_credentials() {
        // POP3：协议落 POP3，端点/security 沿 spec（端口默认在 spec 层完成）
        let mut value = lifecycle("conn-pop3");
        value["connection"]["external_config"]["kind"] = json!("pop3");
        let spec = crate::hostconn::spec_from_lifecycle(&value).unwrap();
        let args = account_args(&spec);
        assert_eq!(args.mail_protocol, MailProtocol::Pop3);
        assert_eq!(args.jmap_url, "");
        assert_eq!(args.incoming_host, "127.0.0.1");
        assert_eq!(args.incoming_port, 44915);
        assert_eq!(args.smtp_host, "smtp.example.com");
        assert_eq!(args.smtp_port, 1465);
        assert_eq!(args.smtp_password, None);
        assert_eq!(args.connection.smtp_username, None);

        // JMAP：协议落 JMAP + jmap_url 透传；无收发主机（与向导 createJmap 同款）
        let params = json!({
            "connection": {
                "id": "conn-jmap",
                "external_config": {
                    "kind": "jmap",
                    "email": "user@fastmail.com",
                    "jmap_url": "https://api.fastmail.com/jmap"
                },
                "connection_secrets": { "password": "app-password" }
            },
            "runtime": { "host": "", "port": 0 }
        });
        let spec = crate::hostconn::spec_from_lifecycle(&params).unwrap();
        let args = account_args(&spec);
        assert_eq!(args.mail_protocol, MailProtocol::Jmap);
        assert_eq!(args.jmap_url, "https://api.fastmail.com/jmap");
        assert_eq!(args.incoming_host, "");
        assert_eq!(args.incoming_port, 0);
        assert_eq!(args.smtp_host, "");
        assert_eq!(args.smtp_port, 0);

        // SMTP 独立凭据：用户名进连接设置、密码进 add 的独立位
        let mut value = lifecycle("conn-smtp-own");
        value["connection"]["external_config"]["smtp_username"] = json!("relay-user");
        value["connection"]["connection_secrets"]["smtp_password"] = json!("relay-pass");
        let spec = crate::hostconn::spec_from_lifecycle(&value).unwrap();
        let args = account_args(&spec);
        assert_eq!(args.connection.smtp_username.as_deref(), Some("relay-user"));
        assert_eq!(args.smtp_password.as_deref(), Some("relay-pass"));
    }

    #[test]
    fn endpoint_changed_detects_drift_only_when_relevant() {
        use flectar_mail_core::models::{AccountConfig, AccountSettings, AuthKind, Provider};
        // lifecycle("conn-1")：runtime 127.0.0.1:44915，security=starttls，
        // SMTP smtp.example.com:1465/none，smtp_username 空
        let spec = crate::hostconn::spec_from_lifecycle(&lifecycle("conn-1")).unwrap();
        let config_of = |mutator: &dyn Fn(&mut AccountConfig)| {
            let settings: AccountSettings =
                serde_json::from_value(json!({
                    "connection": {
                        "incomingSecurity": "starttls",
                        "smtpSecurity": "none",
                        "incomingLogin": "automatic",
                        "smtpLogin": "automatic"
                    }
                }))
                .expect("默认账户设置应可反序列化");
            let mut config = AccountConfig {
                id: 1,
                email: "alice@example.com".into(),
                display_name: None,
                name: None,
                avatar_url: None,
                provider: Provider::Generic,
                auth_kind: AuthKind::Password,
                mail_protocol: MailProtocol::Imap,
                username: "alice@example.com".into(),
                jmap_url: String::new(),
                jmap_account_id: None,
                incoming_host: "127.0.0.1".into(),
                incoming_port: 44915,
                smtp_host: "smtp.example.com".into(),
                smtp_port: 1465,
                settings,
            };
            mutator(&mut config);
            config
        };

        // 与 spec 完全一致：不需要编辑（轻刷即可）
        let same = config_of(&|_| {});
        assert!(!endpoint_changed(&spec, &same));

        // 收信端口漂移
        let port_drift = config_of(&|config| config.incoming_port = 9993);
        assert!(endpoint_changed(&spec, &port_drift));

        // 用户名漂移
        let user_drift = config_of(&|config| config.username = "relay@".into());
        assert!(endpoint_changed(&spec, &user_drift));

        // SMTP 区清空（仅收信）也是变更
        let smtp_cleared = config_of(&|config| {
            config.smtp_host = String::new();
            config.smtp_port = 0;
        });
        assert!(endpoint_changed(&spec, &smtp_cleared));

        // SMTP 独立用户名出现
        let mut relay = config_of(&|_| {});
        relay.settings.connection.smtp_username = Some("relay-user".into());
        assert!(endpoint_changed(&spec, &relay));

        // 协议漂移（core 是 IMAP，spec 落 JMAP）
        let mut value = lifecycle("conn-jmap");
        value["connection"]["external_config"]["kind"] = json!("jmap");
        value["connection"]["external_config"]["jmap_url"] =
            json!("https://api.fastmail.com/jmap");
        let jmap_spec = crate::hostconn::spec_from_lifecycle(&value).unwrap();
        assert!(endpoint_changed(&jmap_spec, &same));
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
    fn graph_reconnect_fast_path_needs_graph_and_the_same_mailbox() {
        let account = "Owner.Mailbox";
        // 大小写不同的同一邮箱算同一个邮箱（宿主表单不保证大小写一致）
        assert!(graph_mailbox_matches(
            MailProtocol::Graph,
            account,
            "owner.mailbox"
        ));
        // 换了邮箱：必须走 add（core 会拦下指向另一个用户的邮箱）
        assert!(!graph_mailbox_matches(
            MailProtocol::Graph,
            account,
            "another.mailbox"
        ));
        // 同邮箱的 IMAP 账户不能被 Graph 注册覆盖
        assert!(!graph_mailbox_matches(
            MailProtocol::Imap,
            account,
            "owner.mailbox"
        ));
    }

    #[test]
    fn requested_graph_mailbox_falls_back_to_the_email() {
        let address = "owner.mailbox";
        let mut args = AddGraphAppAccountArgs {
            email: address.into(),
            display_name: None,
            mailbox: String::new(),
            tenant_id: "common".into(),
            client_id: "client".into(),
            client_secret: "secret".into(),
        };
        assert_eq!(requested_graph_mailbox(&args), address);
        // 填了 mailbox 就按它（去掉两侧空白）
        args.mailbox = "  shared.mailbox  ".into();
        assert_eq!(requested_graph_mailbox(&args), "shared.mailbox");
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

    /// 纯后台 Graph 的宿主生命周期（kind=graph / auth_mode=app）。
    fn graph_app_lifecycle(connection_id: &str) -> Value {
        json!({
            "provider": { "id": "io.dbx.mail.connection", "databaseType": "mail" },
            "connection": {
                "id": connection_id,
                "name": "M365 邮箱",
                "username": "graph-user@contoso.example",
                "external_config": {
                    "email": "graph-user@contoso.example",
                    "kind": "graph",
                    "auth_mode": "app",
                    "client_id": "client-id-1",
                    "tenant_id": "tenant-1",
                    "user_id": "graph-upn@contoso.example"
                },
                "connection_secrets": { "client_secret": "  s3cret-value  " }
            },
            "runtime": {}
        })
    }

    #[test]
    fn graph_app_args_follow_the_lifecycle_payload() {
        let spec = crate::hostconn::spec_from_lifecycle(&graph_app_lifecycle("conn-g")).unwrap();
        assert_eq!(spec.account.auth_type, model::AUTH_TYPE_APP_ONLY);
        let args = graph_app_args(&spec);
        assert_eq!(args.email, "graph-user@contoso.example");
        assert_eq!(args.mailbox, "graph-upn@contoso.example");
        assert_eq!(args.tenant_id, "tenant-1");
        assert_eq!(args.client_id, "client-id-1");
        // secret 前后空白会被裁掉（宿主表单粘贴常见）
        assert_eq!(args.client_secret, "s3cret-value");

        // user_id 留空：规格层回落到邮箱，mailbox 即邮箱
        let mut value = graph_app_lifecycle("conn-g2");
        value["connection"]["external_config"]["user_id"] = json!("");
        let spec = crate::hostconn::spec_from_lifecycle(&value).unwrap();
        assert_eq!(graph_app_args(&spec).mailbox, "graph-user@contoso.example");
    }

    #[test]
    fn graph_registration_json_matches_the_core_slot_shape() {
        let spec = crate::hostconn::spec_from_lifecycle(&graph_app_lifecycle("conn-g")).unwrap();
        let json_text = graph_registration_json(&graph_app_args(&spec));
        let value: Value = serde_json::from_str(&json_text).unwrap();
        assert_eq!(value["tenantId"], "tenant-1");
        assert_eq!(value["clientId"], "client-id-1");
        assert_eq!(value["clientSecret"], "s3cret-value");
        // core 能原样解析回来（camelCase 契约）
        let parsed: GraphAppRegistration = serde_json::from_str(&json_text).unwrap();
        assert_eq!(parsed.client_secret, "s3cret-value");
    }

    /// 「换了 secret 就不再走快速重连」的纯判定：没有内存注册（进程重启）时保持
    /// 快速重连；有权重时只有内容不同才算换过。
    #[test]
    fn registration_differs_only_when_a_previous_registration_is_replaced() {
        let registration = graph_registration_json(&graph_app_args(
            &crate::hostconn::spec_from_lifecycle(&graph_app_lifecycle("conn-g")).unwrap(),
        ));
        assert!(!registration_differs(None, &registration));
        assert!(!registration_differs(Some(&registration), &registration));

        let wrong = {
            let mut payload = graph_app_lifecycle("conn-g");
            payload["connection"]["connection_secrets"]["client_secret"] = json!("wrong-secret");
            graph_registration_json(&graph_app_args(
                &crate::hostconn::spec_from_lifecycle(&payload).unwrap(),
            ))
        };
        assert!(registration_differs(Some(&registration), &wrong));
        // 同一份注册换成另一个租户/应用同样要联网复核。
        let other = registration.replace("tenant-1", "tenant-2");
        assert!(registration_differs(Some(&registration), &other));
    }

    #[test]
    fn merge_graph_registration_keeps_old_fields_the_update_leaves_out() {
        let current = || GraphAppRegistration {
            tenant_id: "t-old".into(),
            client_id: "c-old".into(),
            client_secret: "s-old".into(),
        };
        // 只轮换 secret：tenant / client id 沿用
        let merged = merge_graph_registration(Some(current()), "", "  ", " s-new ").unwrap();
        assert_eq!(
            (merged.tenant_id.as_str(), merged.client_id.as_str(), merged.client_secret.as_str()),
            ("t-old", "c-old", "s-new")
        );
        // 换应用：给什么换什么
        let merged = merge_graph_registration(Some(current()), "t-new", "c-new", "").unwrap();
        assert_eq!(
            (merged.tenant_id.as_str(), merged.client_id.as_str(), merged.client_secret.as_str()),
            ("t-new", "c-new", "s-old")
        );
        // 当前注册读不到（宿主账户重启后未重连）：缺任何一项都要报错
        assert!(merge_graph_registration(None, "t", "c", "").is_err());
        assert!(merge_graph_registration(None, "", "c", "s").err().unwrap().contains("租户"));
        assert!(merge_graph_registration(None, "t", "", "s").err().unwrap().contains("Client ID"));
        assert!(merge_graph_registration(None, "t", "c", "s").is_ok());
    }

    #[test]
    fn graph_browser_lifecycle_is_rejected_with_unsupported() {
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
        assert!(
            error.message.contains("插件工作台") && error.message.contains("纯后台"),
            "话术应指向工作台授权与纯后台模式：{}",
            error.message
        );
        // 没有建任何账户，也没有会话残留
        assert!(app
            .host_sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_empty());
    }

    /// 宿主 Graph 连接的 client secret 只能留在内存覆盖层：新建账户后落过盘的
    /// 注册信息被删掉，内存仍可读；断开后连内存也没有。
    #[test]
    fn graph_registration_overlay_is_memory_only_for_host_accounts() {
        std::env::set_var("DBX_MAIL_SECRET_FILE", "1");
        let dir = temp_dir("graph-overlay");
        let store = Arc::new(crate::secrets::SecretStore::new(&dir));
        let credentials = super::super::credentials::SecretCredentials::new(Arc::clone(&store));
        let persisted = r#"{"tenantId":"t","clientId":"c","clientSecret":"persisted"}"#;
        let overlay = r#"{"tenantId":"t","clientId":"c","clientSecret":"host-secret"}"#;
        use flectar_mail_core::accounts::credentials::CredentialStore;
        credentials.store(5, Slot::GraphApp, persisted).unwrap();
        assert!(credentials.has_persisted(5, Slot::GraphApp));

        credentials.adopt_host(5, Slot::GraphApp, overlay, true);
        assert_eq!(credentials.load(5, Slot::GraphApp).unwrap(), overlay);
        // has_persisted 不看内存覆盖层：持久化副本已删就是没有
        assert!(!credentials.has_persisted(5, Slot::GraphApp));
        // 持久化副本已删：换一个只读持久化的实例读不到
        let reopened = super::super::credentials::SecretCredentials::new(Arc::new(
            crate::secrets::SecretStore::new(&dir),
        ));
        assert!(reopened.load(5, Slot::GraphApp).is_err());
        // 磁盘上任何文件里都不应出现 host secret 明文
        for entry in std::fs::read_dir(&dir).unwrap().flatten() {
            let bytes = std::fs::read(entry.path()).unwrap_or_default();
            assert!(
                !String::from_utf8_lossy(&bytes).contains("host-secret"),
                "secret 不应落盘：{:?}",
                entry.path()
            );
        }

        credentials.drop_host(5);
        assert!(credentials.load(5, Slot::GraphApp).is_err());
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

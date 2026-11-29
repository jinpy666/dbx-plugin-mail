//! B11：云端文件域引擎（core `files` + `links` 映射）。
//!
//! 本文件挂在 `dispatch/filesbox.rs` 下（`#[path]` 引入）：本批次不得改
//! `engine/mod.rs`，集成时若在其声明 `pub mod cloud;`，删除 filesbox 里的
//! `#[path]` 行即可，函数签名不变。
//!
//! core 能力映射（对照 `vendor/flectar/crates/flectar-mail-core/src/files/`
//! 与 `src/links/` 的真实公开面）：
//! - 连接与浏览：`Core::file_connection_settings` / `connect_files`
//!   （仅 Password 账户；JMAP 或 WebDAV），列表/分页/目录导航复用 core 的
//!   `files::service::FilesService`（上游为原生宿主设计的一等状态机：
//!   connect、refresh、分页、离线回退都在 core 内完成）。本模块按账户各持
//!   一个服务实例（`files/<账户id>`），每次调用锁实例执行动作后读
//!   `entries/history/next/quota/can_create/offline` 生成响应。
//! - 附件搜索：`Core::attachment_files`（本地缓存附件表 + FTS 文件名/文本
//!   索引），经 FilesService 的 attachments 模式执行；类型/大小过滤在本层
//!   对当前页后置过滤（core 无此参数，分页游标仍是 core 的 before）。
//! - 下载/预览：动作 `preview` → `Output::Preview`；`Preview::Data` 转回
//!   `{dataBase64,mime,name}`，`Preview::Text`（过大等提示）映射 -32006。
//!   附件走 `Core::get_attachment`（既有附件单飞缓存，返回本地路径后读字节，
//!   与 `engine::parts` 同一通道语义）。
//! - 离线：动作 `keep-offline` / `release-offline` → core `files::cache::pin`
//!   （pin 状态本身在 core files 库里，外部读不到）；本层在引擎数据目录
//!   `files-offline.json` 记录标记，`files/list` 据此给出 `offline:true`。
//! - 上传：动作 `upload`，dataBase64 先落到引擎数据目录 staging 临时文件
//!   （core 按本地文件流式上传，限 MAX_TRANSFER）。
//! - 链接服务：`Core::link_services` / `add_link_service`（Nextcloud 应用
//!   密码直连）/ `remove_link_service` / `share_by_link`（≤5 GB，返回
//!   `SharedLink.url`）。Google Drive / OneDrive 的账户级链接服务由 core
//!   在按账户发送时派生（`add_cloud_link_service` 需要浏览器授权回调桥，
//!   本批次不做，见模块尾部「显式降级」）。
//!
//! core v1 没有的能力（显式降级，不假装支持）：
//! - OAuth（Gmail/Microsoft）邮箱账户没有 JMAP/WebDAV 文件存储，只有
//!   「按链接发送」的 Drive/OneDrive 服务（link 域）；`files/capabilities`
//!   如实返回 `available:false` 或不含该账户。
//! - core 未公开「读 pin 状态」的 API：`offline` 标记是本层记录，重装插件
//!   数据目录后会丢（core 侧 pin 不受影响）。
//! - `link/add` 只支持 Nextcloud 应用密码；core 的浏览器登录
//!   （`start_link_service_login`）需要 `open_url` 回调桥，未接入。

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

use flectar_mail_core::files::service::{Entry, FilesService, Output, Preview};
use flectar_mail_core::files::{AttachmentFile, FileNode};
use flectar_mail_core::links::LinkServiceKind;
use flectar_mail_core::models::{AuthKind, MailProtocol};
use serde_json::{json, Value};

use crate::engine::EngineHandle;
use crate::{param_int, param_str, App, RpcError, RpcResult};

/// 单文件预览/下载回传上限：超过时 core 返回文字说明（`Preview::Text`），
/// 协议映射为 -32006，前端保持「用外部通道下载」。
const PREVIEW_TOO_LARGE: i64 = -32006;
/// 没有可用的链接服务（`link/share` 需要先 `link/add`）。
const NO_LINK_SERVICE: i64 = -32007;

/* ---------------- 账户级 FilesService 状态 ---------------- */

/// 每个账户一个 FilesService（core 要求连接与分页状态跨动作保留）。
fn services() -> &'static Mutex<HashMap<i64, Arc<tokio::sync::Mutex<FilesService>>>> {
    static SERVICES: OnceLock<Mutex<HashMap<i64, Arc<tokio::sync::Mutex<FilesService>>>>> =
        OnceLock::new();
    SERVICES.get_or_init(|| Mutex::new(HashMap::new()))
}

fn service_for(account: i64) -> Arc<tokio::sync::Mutex<FilesService>> {
    services()
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .entry(account)
        .or_default()
        .clone()
}

type SvcResult<T> = std::result::Result<T, RpcError>;

/// core 动作执行：`FilesService::execute` 的错误是 `String`，统一转 -32000。
async fn run(
    svc: &mut FilesService,
    core: &flectar_mail_core::Core,
    action: &str,
    a: &str,
    b: &str,
    selected: i32,
    local_path: Option<PathBuf>,
    local_name: Option<&str>,
) -> SvcResult<Output> {
    svc.execute(core, action, a, b, selected, local_path, local_name)
        .await
        .map_err(|error| RpcError::internal(format!("文件存储：{error}")))
}

/// 新服务实例先 `load`（core 的 init：拉账户表 + 读连接设置），否则
/// `account-id` 会因 accounts 为空报 "Account no longer exists."。
async fn ensure_init(svc: &mut FilesService, core: &flectar_mail_core::Core) -> SvcResult<()> {
    if svc.accounts.is_empty() {
        run(svc, core, "load", "", "", -1, None, None).await?;
    }
    Ok(())
}

/* ---------------- 纯参数归一化（可单测） ---------------- */

/// 账户是否具备云端文件存储及其类别（`files/capabilities.accounts[].kinds`）。
/// 规则与 `Core::connect_files` 一致：Password 认证是硬前提；JMAP 协议账户
/// 直接具备 jmap 存储；任何 Password 账户保存过 WebDAV 设置（endpoint 非空）
/// 即具备 webdav 存储。
pub(crate) fn storage_kind(
    auth: AuthKind,
    protocol: MailProtocol,
    settings: Option<&(bool, String)>,
) -> Option<&'static str> {
    if auth != AuthKind::Password {
        return None;
    }
    let webdav = settings.is_some_and(|(webdav, endpoint)| *webdav && !endpoint.is_empty());
    if protocol == MailProtocol::Jmap {
        Some("jmap")
    } else if webdav {
        Some("webdav")
    } else {
        None
    }
}

/// 协议 `path` → 目录段。空与 `/` 都是根；拒绝 `.`/`..` 与反斜杠
/// （core 只接受叶子名，目录段由本层逐级 `enter`，不允许路径穿越）。
pub(crate) fn normalize_path(path: &str) -> Result<Vec<String>, RpcError> {
    let mut segments = Vec::new();
    for part in path.split('/') {
        let part = part.trim();
        if part.is_empty() {
            continue;
        }
        if part == "." || part == ".." {
            return Err(RpcError::invalid(format!("非法目录路径：{path}")));
        }
        if part.contains('\\') || part.len() > 255 {
            return Err(RpcError::invalid(format!("非法目录路径：{path}")));
        }
        segments.push(part.to_string());
    }
    Ok(segments)
}

/// 目录段拼回协议 path（面包屑导航用）。
pub(crate) fn join_path(parent: &str, name: &str) -> String {
    let mut out = String::new();
    for part in normalize_path(parent).unwrap_or_default() {
        out.push('/');
        out.push_str(&part);
    }
    out.push('/');
    out.push_str(name);
    out
}

/// 分页游标：本域只有「继续」一种（core 的位置由 FilesService 保存）。
pub(crate) fn parse_cursor(params: &Value) -> Result<Option<()>, RpcError> {
    match params.get("cursor") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(text)) if text.is_empty() => Ok(None),
        Some(_) => Ok(Some(())),
    }
}

/// 存储节点 → 协议 item。`path` 是完整协议路径，供目录导航与面包屑；
/// `offline` 来自本层标记（core 未公开 pin 状态读取）。
pub(crate) fn node_item(parent: &str, node: &FileNode, offline: bool) -> Value {
    let directory = node.is_directory();
    let path = join_path(parent, &node.name);
    json!({
        "id": node.id,
        "name": node.name,
        "kind": if directory { "dir" } else { "file" },
        "size": node.size.unwrap_or(0),
        "mime": node.media_type,
        "modifiedAt": node.modified,
        "path": path,
        "offline": offline,
        "mayWrite": node.my_rights.add() || node.my_rights.modify(),
        "mayShare": node.my_rights.may_share,
    })
}

/// 附件条目过滤（`files/search` 的可选 mime/minSize/maxSize 后置过滤）。
pub(crate) fn passes_filters(item: &AttachmentFile, filters: &SearchFilters) -> bool {
    if let Some(prefix) = &filters.mime_prefix {
        if !item.media_type.to_ascii_lowercase().starts_with(prefix) {
            return false;
        }
    }
    if let Some(min) = filters.min_size {
        if (item.size as i64) < min {
            return false;
        }
    }
    if let Some(max) = filters.max_size {
        if (item.size as i64) > max {
            return false;
        }
    }
    true
}

/// `files/search` 的可选后置过滤参数。
#[derive(Debug, Default, Clone)]
pub(crate) struct SearchFilters {
    pub mime_prefix: Option<String>,
    pub min_size: Option<i64>,
    pub max_size: Option<i64>,
}

pub(crate) fn parse_filters(params: &Value) -> SearchFilters {
    SearchFilters {
        mime_prefix: params
            .get("mime")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(|value| value.trim_end_matches('*').to_ascii_lowercase()),
        min_size: params.get("minSize").and_then(Value::as_i64),
        max_size: params.get("maxSize").and_then(Value::as_i64),
    }
}

/// 附件条目 → 协议 item（数据源=本地缓存附件表，`source:"attachment"`）。
pub(crate) fn attachment_item(item: &AttachmentFile) -> Value {
    json!({
        "id": item.id.to_string(),
        "source": "attachment",
        "accountId": item.account_id,
        "threadId": item.thread_id,
        "name": item.filename,
        "kind": "file",
        "size": item.size,
        "mime": item.media_type,
        "modifiedAt": item.date,
        "sender": item.sender,
        "subject": item.subject,
        "cached": item.cached,
    })
}

/// 链接服务类别词表（core `LinkServiceKind` 没有公开 as_str，本层映射）。
pub(crate) fn link_kind(kind: &LinkServiceKind) -> &'static str {
    match kind {
        LinkServiceKind::Nextcloud => "nextcloud",
        LinkServiceKind::GoogleDrive => "googleDrive",
        LinkServiceKind::OneDrive => "oneDrive",
    }
}

/* ---------------- 离线标记（引擎数据目录内持久化） ---------------- */

fn marks_path(app: &App) -> PathBuf {
    crate::engine::data_dir(&app.data_dir).join("files-offline.json")
}

type Marks = HashMap<i64, HashSet<String>>;

fn load_marks(path: &Path) -> Marks {
    let Ok(text) = std::fs::read_to_string(path) else {
        return Marks::new();
    };
    serde_json::from_str(&text).unwrap_or_default()
}

fn save_marks(path: &Path, marks: &Marks) -> SvcResult<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let text = serde_json::to_string(marks).unwrap_or_else(|_| "{}".into());
    std::fs::write(path, text)?;
    Ok(())
}

fn mark_node(marks: &mut Marks, account: i64, node: &str, offline: bool) {
    let entry = marks.entry(account).or_default();
    if offline {
        entry.insert(node.to_string());
    } else {
        entry.remove(node);
    }
}

/* ---------------- 能力探测 ---------------- */

/// `files/capabilities`：账户逐个探测（Password + JMAP/WebDAV 设置），
/// 无一具备时 `available:false` 并带原因。链接服务独立于存储能力，
/// 无论 available 都会列出。
pub fn capabilities(app: &Arc<App>, handle: &EngineHandle) -> RpcResult {
    let core = handle.core();
    let configs = app
        .rt
        .block_on(core.list_account_configs())
        .map_err(|error| RpcError::internal(format!("读取账户失败：{error}")))?;
    let mut accounts = Vec::new();
    for config in &configs {
        if config.id <= 0 {
            continue; // 尚未保存完成的账户
        }
        let settings = app.rt.block_on(core.file_connection_settings(config.id)).ok();
        let shape = settings
            .as_ref()
            .map(|settings| (settings.webdav, settings.endpoint.clone()));
        let kinds: Vec<&str> = storage_kind(config.auth_kind, config.mail_protocol, shape.as_ref())
            .into_iter()
            .collect();
        if kinds.is_empty() {
            continue;
        }
        accounts.push(json!({
            "accountId": config.id,
            "email": config.email,
            "displayName": config.name.clone().or(config.display_name.clone()),
            "kinds": kinds,
        }));
    }
    let link_services = app
        .rt
        .block_on(core.link_services())
        .map_err(|error| RpcError::internal(format!("读取链接服务失败：{error}")))?;
    let available = !accounts.is_empty();
    let reason = if available {
        None
    } else {
        Some(match configs.is_empty() {
            true => "没有已配置的邮件账户".to_string(),
            false => "当前账户协议不支持文件存储（需要 JMAP 或已配置 WebDAV）".to_string(),
        })
    };
    Ok(json!({
        "available": available,
        "reason": reason,
        "kinds": accounts
            .iter()
            .flat_map(|account| account["kinds"].as_array().cloned().unwrap_or_default())
            .collect::<Vec<_>>(),
        "accounts": accounts,
        "linkServices": link_services
            .iter()
            .map(|service| link_service_item(service))
            .collect::<Vec<_>>(),
    }))
}

fn link_service_item(service: &flectar_mail_core::links::LinkService) -> Value {
    json!({
        "id": service.id,
        "kind": link_kind(&service.kind),
        "accountId": service.account_id,
        "serverUrl": service.server_url,
        "loginName": service.login_name,
        "displayName": service.display_name,
    })
}

/* ---------------- 目录浏览 ---------------- */

/// `files/list {accountId, path?, cursor?}`。
///
/// 每次都从根重新走 path（`account-id` 复位 + 逐段 `enter`），不依赖前端
/// 记住 service 状态；分页（cursor）在当前目录上继续 `more`。
pub fn list(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let account = param_int(params, "accountId", 0);
    if account <= 0 {
        return Err(RpcError::invalid("缺少 accountId"));
    }
    let path = param_str(params, "path");
    let more = parse_cursor(params)?;
    let segments = normalize_path(&path)?;
    let core = handle.core();
    app.rt.block_on(async {
        let service = service_for(account);
        let mut svc = service.lock().await;
        if more.is_none() {
            // 复位到根并逐级进入目标目录（refresh 在每个动作后自动执行）
            ensure_init(&mut svc, core).await?;
            run(&mut svc, core, "account-id", &account.to_string(), "storage", -1, None, None).await?;
            for segment in &segments {
                let index = svc.entries.iter().position(|entry| matches!(entry,
                    Entry::Remote(node) if node.is_directory() && node.name == *segment));
                let Some(index) = index else {
                    return Err(RpcError::invalid(format!("目录不存在：{path}")));
                };
                run(&mut svc, core, "enter", "", "", index as i32, None, None).await?;
            }
        } else {
            run(&mut svc, core, "more", "", "", -1, None, None).await?;
        }
        // 当前协议路径：cursor 模式下沿用请求里的 path
        let current = if more.is_some() {
            path.clone()
        } else {
            segments
                .iter()
                .fold(String::new(), |parent, segment| join_path(&parent, segment))
        };
        let marks = load_marks(&marks_path(app));
        let marked = marks.get(&account).cloned().unwrap_or_default();
        let items: Vec<Value> = svc
            .entries
            .iter()
            .filter_map(|entry| match entry {
                Entry::Remote(node) => {
                    Some(node_item(&current, node, marked.contains(&node.id)))
                }
                Entry::Attachment(_) => None,
            })
            .collect();
        let breadcrumb: Vec<String> = svc.history.iter().map(|node| node.name.clone()).collect();
        Ok(json!({
            "items": items,
            "cursor": svc.next.map(|_| "more"),
            "path": current,
            "breadcrumb": breadcrumb,
            "offlineView": svc.offline,
            "quota": svc.quota,
            "canCreate": svc.can_create,
        }))
    })
}

/* ---------------- 附件搜索 ---------------- */

fn capable_accounts(app: &Arc<App>, handle: &EngineHandle, account: i64) -> Result<Vec<i64>, RpcError> {
    if account > 0 {
        return Ok(vec![account]);
    }
    let core = handle.core();
    let configs = app
        .rt
        .block_on(core.list_account_configs())
        .map_err(|error| RpcError::internal(format!("读取账户失败：{error}")))?;
    Ok(configs
        .into_iter()
        .filter(|config| config.id > 0)
        .map(|config| config.id)
        .collect())
}

/// `files/search {query, accountId?, mime?, minSize?, maxSize?}`。
///
/// 附件搜索走 core 的本地缓存附件表（FTS：文件名 + 正文文本索引）；
/// 空 query 列最近的附件页。mime/大小是本层对当前页的后置过滤。
pub fn search(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let query = param_str(params, "query").trim().to_string();
    if query.len() > 1024 {
        return Err(RpcError::invalid("搜索词过长（上限 1024 字节）"));
    }
    let account = param_int(params, "accountId", 0);
    let filters = parse_filters(params);
    let accounts = capable_accounts(app, handle, account)?;
    let core = handle.core();
    app.rt.block_on(async {
        let mut items = Vec::new();
        let mut has_more = false;
        for account in accounts {
            let service = service_for(account);
            let mut svc = service.lock().await;
            ensure_init(&mut svc, core).await?;
            run(&mut svc, core, "account-id", &account.to_string(), "attachments", -1, None, None).await?;
            run(&mut svc, core, "search", &query, "", -1, None, None).await?;
            for entry in &svc.entries {
                if let Entry::Attachment(attachment) = entry {
                    if passes_filters(attachment, &filters) {
                        items.push(attachment_item(attachment));
                    }
                }
            }
            has_more |= svc.next.is_some();
        }
        Ok(json!({
            "items": items,
            "cursor": has_more.then_some("more"),
        }))
    })
}

/* ---------------- 下载 / 离线 ---------------- */

fn find_remote(svc: &FilesService, id: &str) -> Option<usize> {
    svc.entries
        .iter()
        .position(|entry| matches!(entry, Entry::Remote(node) if node.id == id))
}

/// `files/download {id, source?, accountId?, serviceId?}`。
///
/// - `source:"storage"`（默认）：当前目录树里的节点，动作 `preview` 取字节。
/// - `source:"attachment"`：`files/search` 结果，走 `Core::get_attachment`
///   的既有附件通道（单飞缓存 → 本地路径 → 字节）。mime/name 前端从搜索
///   条目已知，这里不重复解析（响应里为空字符串时前端回退条目字段）。
pub fn download(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let source = param_str(params, "source");
    match source.as_str() {
        "attachment" => {
            let id = params
                .get("id")
                .and_then(Value::as_i64)
                .or_else(|| {
                    params
                        .get("id")
                        .and_then(Value::as_str)
                        .and_then(|text| text.parse::<i64>().ok())
                })
                .filter(|id| *id > 0)
                .ok_or_else(|| RpcError::invalid("缺少附件 id"))?;
            let core = handle.core();
            let path = app
                .rt
                .block_on(core.get_attachment(id))
                .map_err(|error| RpcError::internal(format!("附件读取失败：{error}")))?;
            let bytes = std::fs::read(path)?;
            Ok(json!({
                "dataBase64": base64_encode(&bytes),
                "mime": "",
                "name": "",
            }))
        }
        _ => {
            let id = param_str(params, "id");
            if id.is_empty() {
                return Err(RpcError::invalid("缺少文件 id"));
            }
            let account = param_int(params, "accountId", 0);
            if account <= 0 {
                return Err(RpcError::invalid("缺少 accountId"));
            }
            let core = handle.core();
            app.rt.block_on(async {
                let service = service_for(account);
                let mut svc = service.lock().await;
                let index = find_remote(&svc, &id)
                    .ok_or_else(|| RpcError::invalid("文件不在当前目录，请刷新后重试"))?;
                match run(&mut svc, core, "preview", "", "", index as i32, None, None).await? {
                    Output::Preview(Preview::Data { data, media, name }) => Ok(json!({
                        "dataBase64": base64_encode(&data),
                        "mime": media,
                        "name": name,
                    })),
                    Output::Preview(Preview::Text(text)) => Err(RpcError::new(
                        PREVIEW_TOO_LARGE,
                        format!("文件无法直接预览：{text}"),
                    )),
                    _ => Err(RpcError::internal("文件存储：意外的动作结果")),
                }
            })
        }
    }
}

/// `files/offlineSet {id, offline, accountId}`：动作 `keep-offline` /
/// `release-offline`（core 内部经 `files::cache::pin` 固定/释放缓存副本，
/// keep 会顺带下载内容）。标记持久化到引擎数据目录。
pub fn offline_set(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let account = param_int(params, "accountId", 0);
    if account <= 0 {
        return Err(RpcError::invalid("缺少 accountId"));
    }
    let id = param_str(params, "id");
    if id.is_empty() {
        return Err(RpcError::invalid("缺少文件 id"));
    }
    let offline = params
        .get("offline")
        .and_then(Value::as_bool)
        .ok_or_else(|| RpcError::invalid("缺少 offline"))?;
    let core = handle.core();
    app.rt.block_on(async {
        let service = service_for(account);
        let mut svc = service.lock().await;
        let index = find_remote(&svc, &id)
            .ok_or_else(|| RpcError::invalid("文件不在当前目录，请刷新后重试"))?;
        let action = if offline { "keep-offline" } else { "release-offline" };
        run(&mut svc, core, action, "", "", index as i32, None, None).await
    })?;
    let path = marks_path(app);
    let mut marks = load_marks(&path);
    mark_node(&mut marks, account, &id, offline);
    save_marks(&path, &marks)?;
    Ok(json!({ "ok": true, "id": id, "offline": offline }))
}

/* ---------------- 上传 ---------------- */

fn staging_dir(app: &App) -> PathBuf {
    crate::engine::data_dir(&app.data_dir).join("staging")
}

/// `files/upload {accountId, path, name, dataBase64}`：先按目标目录逐级
/// `enter`，再经 core 动作 `upload` 从本地 staging 流式上传（冲突策略默认
/// Reject，同名直接报错）。响应 `item` 为上传后目录里的实际条目（未找到
/// 时为 null）。
pub fn upload(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let account = param_int(params, "accountId", 0);
    if account <= 0 {
        return Err(RpcError::invalid("缺少 accountId"));
    }
    let path = param_str(params, "path");
    let name = param_str(params, "name");
    flectar_mail_core::files::validate_name(&name)
        .map_err(|error| RpcError::invalid(format!("{error}")))?;
    let data = params
        .get("dataBase64")
        .and_then(Value::as_str)
        .ok_or_else(|| RpcError::invalid("缺少 dataBase64"))?;
    let bytes = base64_decode(data).ok_or_else(|| RpcError::invalid("dataBase64 不是合法的 Base64"))?;

    let staging = staging_dir(app);
    std::fs::create_dir_all(&staging)?;
    let safe = name.replace('/', "_");
    let target = staging.join(format!("{}-{}", uuid::Uuid::new_v4().simple(), safe));
    std::fs::write(&target, &bytes)?;

    let segments = normalize_path(&path)?;
    let core = handle.core();
    let result = app.rt.block_on(async {
        let service = service_for(account);
        let mut svc = service.lock().await;
        ensure_init(&mut svc, core).await?;
        run(&mut svc, core, "account-id", &account.to_string(), "storage", -1, None, None).await?;
        for segment in &segments {
            let index = svc.entries.iter().position(|entry| matches!(entry,
                Entry::Remote(node) if node.is_directory() && node.name == *segment));
            let Some(index) = index else {
                return Err(RpcError::invalid(format!("目录不存在：{path}")));
            };
            run(&mut svc, core, "enter", "", "", index as i32, None, None).await?;
        }
        run(
            &mut svc,
            core,
            "upload",
            "",
            "",
            -1,
            Some(target.clone()),
            Some(name.as_str()),
        )
        .await?;
        let item = svc
            .entries
            .iter()
            .find_map(|entry| match entry {
                Entry::Remote(node) if node.name == name => Some(node_item("", node, false)),
                _ => None,
            })
            .unwrap_or(Value::Null);
        Ok(item)
    });
    let _ = std::fs::remove_file(&target);
    result.map(|item| json!({ "item": item }))
}

/* ---------------- 链接服务 ---------------- */

/// `link/list {}`：core 里登记的链接服务（Nextcloud 应用密码 / 账户级
/// Google Drive / OneDrive）。
pub fn link_list(app: &Arc<App>, handle: &EngineHandle) -> RpcResult {
    let core = handle.core();
    let services = app
        .rt
        .block_on(core.link_services())
        .map_err(|error| RpcError::internal(format!("读取链接服务失败：{error}")))?;
    Ok(json!({
        "items": services.iter().map(link_service_item).collect::<Vec<_>>(),
    }))
}

/// `link/add {config: {serverUrl, loginName, appPassword}}`：Nextcloud
/// 应用密码直连（core 会验证服务器能力并要求允许公开链接）。
pub fn link_add(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let config = params
        .get("config")
        .filter(|value| value.is_object())
        .ok_or_else(|| RpcError::invalid("缺少 config"))?;
    let server_url = param_str(config, "serverUrl").trim().to_string();
    let login_name = param_str(config, "loginName").trim().to_string();
    let app_password = param_str(config, "appPassword").trim().to_string();
    if server_url.is_empty() || login_name.is_empty() || app_password.is_empty() {
        return Err(RpcError::invalid(
            "需要 serverUrl、loginName 与 appPassword",
        ));
    }
    let core = handle.core();
    let service = app.rt.block_on(core.add_link_service(&server_url, &login_name, &app_password));
    match service {
        Ok(service) => Ok(json!({ "ok": true, "service": link_service_item(&service) })),
        Err(error) => Err(RpcError::internal(format!("添加链接服务失败：{error}"))),
    }
}

/// `link/remove {id}`。
pub fn link_remove(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let id = param_int(params, "id", 0);
    if id <= 0 {
        return Err(RpcError::invalid("缺少 id"));
    }
    let core = handle.core();
    app.rt
        .block_on(core.remove_link_service(id))
        .map_err(|error| RpcError::internal(format!("移除链接服务失败：{error}")))?;
    Ok(json!({ "ok": true }))
}

/// `link/share {fileId, source?, accountId?, serviceId?}`：把文件经
/// `share_by_link` 上传到链接服务并取公开链接。存储文件先经 core 缓存
/// （`files::cache::content`）落到本地；附件走既有附件通道。
pub fn link_share(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let source = param_str(params, "source");
    let service_id = param_int(params, "serviceId", 0);
    let core = handle.core();

    let (local_path, name) = match source.as_str() {
        "attachment" => {
            let id = params
                .get("fileId")
                .and_then(Value::as_i64)
                .or_else(|| {
                    params
                        .get("fileId")
                        .and_then(Value::as_str)
                        .and_then(|text| text.parse::<i64>().ok())
                })
                .filter(|id| *id > 0)
                .ok_or_else(|| RpcError::invalid("缺少附件 fileId"))?;
            let path = app
                .rt
                .block_on(core.get_attachment(id))
                .map_err(|error| RpcError::internal(format!("附件读取失败：{error}")))?;
            let path = PathBuf::from(path);
            let name = path
                .file_name()
                .map(|value| value.to_string_lossy().to_string())
                .unwrap_or_else(|| "attachment".into());
            (path, name)
        }
        _ => {
            let id = param_str(params, "fileId");
            if id.is_empty() {
                return Err(RpcError::invalid("缺少 fileId"));
            }
            let account = param_int(params, "accountId", 0);
            if account <= 0 {
                return Err(RpcError::invalid("缺少 accountId"));
            }
            app.rt.block_on(async {
                let service = service_for(account);
                let svc = service.lock().await;
                let index = find_remote(&svc, &id)
                    .ok_or_else(|| RpcError::invalid("文件不在当前目录，请刷新后重试"))?;
                let Entry::Remote(node) = svc.entries[index].clone() else {
                    return Err(RpcError::invalid("fileId 不是存储文件"));
                };
                let space = svc
                    .cached_space
                    .ok_or_else(|| RpcError::internal("文件存储：请先刷新目录"))?;
                let path = flectar_mail_core::files::cache::content(
                    core,
                    account,
                    space,
                    &node,
                    svc.client.as_ref(),
                    false,
                )
                .await
                .map_err(|error| RpcError::internal(format!("文件下载失败：{error}")))?;
                SvcResult::Ok((path, node.name))
            })?
        }
    };

    let resolved = if service_id > 0 {
        service_id
    } else {
        let services = app
            .rt
            .block_on(core.link_services())
            .map_err(|error| RpcError::internal(format!("读取链接服务失败：{error}")))?;
        services
            .first()
            .map(|service| service.id)
            .ok_or_else(|| {
                RpcError::new(NO_LINK_SERVICE, "没有可用的链接服务，请先在链接服务里添加")
            })?
    };
    let link = app
        .rt
        .block_on(core.share_by_link(resolved, &local_path, &name))
        .map_err(|error| RpcError::internal(format!("生成链接失败：{error}")))?;
    Ok(json!({
        "url": link.url,
        "name": link.name,
        "size": link.size,
        "serviceId": link.service_id,
    }))
}

/* ---------------- 编码辅助 ---------------- */

fn base64_encode(bytes: &[u8]) -> String {
    use base64::Engine as _;
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

fn base64_decode(text: &str) -> Option<Vec<u8>> {
    use base64::Engine as _;
    base64::engine::general_purpose::STANDARD
        .decode(text.trim())
        .ok()
}

/* ---------------- 单元测试（纯归一化，不触网络/引擎） ---------------- */

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn storage_kind_follows_connect_files_rules() {
        // JMAP + Password：jmap 存储（有无 WebDAV 设置都不影响）
        assert_eq!(
            storage_kind(AuthKind::Password, MailProtocol::Jmap, None),
            Some("jmap")
        );
        // OAuth 账户没有文件存储
        assert_eq!(
            storage_kind(AuthKind::Oauth2, MailProtocol::Gmail, None),
            None
        );
        // IMAP + Password：只有保存过 WebDAV endpoint 才有存储
        assert_eq!(
            storage_kind(
                AuthKind::Password,
                MailProtocol::Imap,
                Some(&(true, "https://cloud.example/remote.php/dav".into())),
            ),
            Some("webdav")
        );
        assert_eq!(
            storage_kind(
                AuthKind::Password,
                MailProtocol::Imap,
                Some(&(false, "https://x".into())),
            ),
            None
        );
        assert_eq!(
            storage_kind(
                AuthKind::Password,
                MailProtocol::Imap,
                Some(&(true, String::new())),
            ),
            None
        );
        // POP3 + Password 无设置：无存储
        assert_eq!(
            storage_kind(AuthKind::Password, MailProtocol::Pop3, None),
            None
        );
    }

    #[test]
    fn normalize_path_rejects_traversal_and_strips_empty() {
        assert_eq!(normalize_path("").unwrap(), Vec::<String>::new());
        assert_eq!(normalize_path("/").unwrap(), Vec::<String>::new());
        assert_eq!(
            normalize_path("/相册//旅行/").unwrap(),
            vec!["相册".to_string(), "旅行".to_string()]
        );
        assert!(normalize_path("/a/../b").is_err());
        assert!(normalize_path("..").is_err());
        assert!(normalize_path("/a\\b").is_err());
    }

    #[test]
    fn join_path_keeps_protocol_shape() {
        assert_eq!(join_path("", "Docs"), "/Docs");
        assert_eq!(join_path("/Docs", "2026"), "/Docs/2026");
    }

    #[test]
    fn parse_cursor_accepts_any_non_empty_value() {
        let none = serde_json::json!({});
        assert!(parse_cursor(&none).unwrap().is_none());
        let empty = serde_json::json!({ "cursor": "" });
        assert!(parse_cursor(&empty).unwrap().is_none());
        let more = serde_json::json!({ "cursor": "more" });
        assert!(parse_cursor(&more).unwrap().is_some());
    }

    #[test]
    fn node_item_maps_directory_and_file() {
        use flectar_mail_core::files::Rights;
        let mut node = FileNode {
            id: "n-1".into(),
            name: "报告.pdf".into(),
            blob_id: Some("blob-9".into()),
            size: Some(2048),
            media_type: Some("application/pdf".into()),
            node_type: None, // blob 存在 → 文件
            modified: Some("2026-01-02T03:04:05Z".into()),
            ..Default::default()
        };
        let item = node_item("/Docs", &node, false);
        assert_eq!(item["kind"], "file");
        assert_eq!(item["size"], 2048);
        assert_eq!(item["path"], "/Docs/报告.pdf");
        assert_eq!(item["offline"], false);
        assert_eq!(item["mayShare"], false);

        node.node_type = Some("directory".into());
        node.blob_id = None;
        let item = node_item("", &node, true);
        assert_eq!(item["kind"], "dir");
        assert_eq!(item["path"], "/报告.pdf");
        assert_eq!(item["offline"], true);

        let mut rights = Rights::default();
        rights.may_share = true;
        node.my_rights = rights;
        assert_eq!(node_item("", &node, false)["mayShare"], true);
    }

    #[test]
    fn attachment_filters_apply_to_page_items() {
        let mut item = AttachmentFile {
            remote: None,
            id: 7,
            account_id: 1,
            thread_id: Some(3),
            filename: "photo.png".into(),
            media_type: "image/png".into(),
            size: 800,
            sender: "alice@example.com".into(),
            subject: "周报".into(),
            date: 1_760_000_000_000,
            cached: false,
        };
        assert!(passes_filters(&item, &SearchFilters::default()));

        let filters = SearchFilters {
            mime_prefix: Some("image/".into()),
            min_size: Some(1000),
            max_size: None,
        };
        assert!(!passes_filters(&item, &filters)); // 大小不足

        item.size = 2000;
        assert!(passes_filters(&item, &filters));

        let filters = SearchFilters {
            mime_prefix: Some("application/pdf".into()),
            min_size: None,
            max_size: None,
        };
        assert!(!passes_filters(&item, &filters));

        let shape = attachment_item(&item);
        assert_eq!(shape["source"], "attachment");
        assert_eq!(shape["id"], "7");
        assert_eq!(shape["kind"], "file");
        assert_eq!(shape["mime"], "image/png");
        assert_eq!(shape["threadId"], 3);
    }

    #[test]
    fn link_kind_uses_protocol_words() {
        assert_eq!(link_kind(&LinkServiceKind::Nextcloud), "nextcloud");
        assert_eq!(link_kind(&LinkServiceKind::GoogleDrive), "googleDrive");
        assert_eq!(link_kind(&LinkServiceKind::OneDrive), "oneDrive");
    }

    #[test]
    fn offline_marks_round_trip_and_toggle() {
        let dir = std::env::temp_dir().join(format!("dbx-mail-cloud-test-{}", std::process::id()));
        let path = dir.join("files-offline.json");
        let _ = std::fs::remove_file(&path);

        let mut marks = load_marks(&path);
        assert!(marks.is_empty());
        mark_node(&mut marks, 1, "node-a", true);
        mark_node(&mut marks, 1, "node-b", true);
        mark_node(&mut marks, 2, "node-c", true);
        mark_node(&mut marks, 1, "node-b", false);
        save_marks(&path, &marks).unwrap();

        let loaded = load_marks(&path);
        let first = loaded.get(&1).unwrap();
        assert!(first.contains("node-a"));
        assert!(!first.contains("node-b"));
        assert!(loaded.get(&2).unwrap().contains("node-c"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn base64_helpers_round_trip() {
        let bytes = b"\xff\x00report-\xe6\x8a\xa5".to_vec();
        let encoded = base64_encode(&bytes);
        assert_eq!(base64_decode(&encoded).unwrap(), bytes);
        assert!(base64_decode("not base64!!").is_none());
    }

    #[test]
    fn upload_name_is_validated_against_core_rules() {
        assert!(flectar_mail_core::files::validate_name("报告 v2.pdf").is_ok());
        assert!(flectar_mail_core::files::validate_name("a/b").is_err());
        assert!(flectar_mail_core::files::validate_name("..").is_err());
        assert!(flectar_mail_core::files::validate_name("").is_err());
    }
}

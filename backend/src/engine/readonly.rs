//! flectar 只读方法路由（P2 第一条纵切）。
//!
//! 默认引擎启动成功时，main 的 dispatch 会调用这里；只有 `MAIL_ENGINE=legacy`
//! 或引擎启动失败才走旧实现。所有返回都经 [`super::convert`] 落到 v1 形状。
//!
//! 覆盖：`account/list`、`mailbox/list`、`mail/list`、`mail/thread`、
//! `mail/open`、`account/add`（仅 IMAP/SMTP 密码账户）。

use std::sync::Arc;
use std::time::{Duration, Instant};

use flectar_mail_core::error::Result as CoreResult;
use flectar_mail_core::models::{
    ListOrder, LoginMethod, MailConnectionSettings, MailProtocol, SearchCursor, SearchPage,
    ThreadCursor, ThreadPage, ThreadSummary, View,
};
use flectar_mail_core::net::proxy::AccountProxy;
use flectar_mail_core::ThreadPageRequest;
use serde_json::{json, Value};

use super::convert;
use super::EngineHandle;
use crate::{param_bool, param_int, param_str, App, RpcError, RpcResult};

/// core 错误 → JSON-RPC 业务错误。消息只带 core 的错误文本（不含凭据）。
fn core_error(context: &str, error: flectar_mail_core::error::CoreError) -> RpcError {
    RpcError::internal(format!("{context}：{error}"))
}

/// 账户列表。core 的账户摘要有同步状态，主机/端口/安全方式在配置里，
/// 两者按 id 合并成 v1 `Account`。
pub fn account_list(app: &Arc<App>, handle: &EngineHandle) -> RpcResult {
    let core = handle.core();
    let (accounts, configs, settings) = app.rt.block_on(async {
        let accounts = core
            .list_accounts()
            .await
            .map_err(|error| core_error("读取账户失败", error))?;
        // 配置缺失不影响账户列表，只是主机字段留空。
        let configs = core.list_account_configs().await.unwrap_or_default();
        let settings = core.get_settings().await.unwrap_or_default();
        Ok::<_, RpcError>((accounts, configs, settings))
    })?;
    let mut items: Vec<_> = accounts
        .iter()
        .map(|account| {
            let config = configs.iter().find(|config| config.id == account.id);
            // 签名/颜色在 core 的全局 Settings 里；列表与 bootstrap 用同一
            // 映射，重启后两边字段一致。
            let extras = convert::account_extras(&settings, account.id);
            let mut converted = convert::account_full(account, config, &extras);
            super::hostconn::decorate(app, &mut converted);
            converted
        })
        .collect();
    // W9-K2：「本地邮件」账户兜底可见（core 列表过滤 local 行）。
    app.rt.block_on(super::append_local_account(&mut items, core));
    Ok(json!({ "items": items }))
}

/// 文件夹列表。`accountId` 为空时返回所有账户的文件夹（与 legacy 一致）。
pub fn mailbox_list(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let account_id = params.get("accountId").and_then(Value::as_i64);
    let include_hidden = param_bool(params, "includeHidden", false);
    let (folders, configs) = app.rt.block_on(async {
        let folders = if include_hidden {
            handle.core().list_folders(account_id).await
        } else {
            handle.core().list_shown_folders(account_id).await
        }
        .map_err(|error| core_error("读取文件夹失败", error))?;
        let configs = handle.core().list_account_configs().await.unwrap_or_default();
        Ok::<_, RpcError>((folders, configs))
    })?;
    let items: Vec<_> = folders
        .iter()
        .enumerate()
        .map(|(index, folder)| {
            let config = configs.iter().find(|config| config.id == folder.account_id);
            let hidden = config
                .map(|config| config.settings.hidden_folders.contains(&folder.path))
                .unwrap_or(false);
            let synced = config
                .map(|config| !config.settings.unsynced_folders.contains(&folder.path))
                .unwrap_or(true);
            convert::mailbox_with_state(folder, index as i64, 0, 0, hidden, synced)
        })
        .collect();
    Ok(json!({ "items": items }))
}

/// 视图参数。`role` 决定 core 的 `View`；`mailboxId` 进一步限定到具体文件夹。
fn view_params(params: &Value) -> (View, Option<i64>) {
    let role = param_str(params, "role");
    let mailbox_id = params.get("mailboxId").and_then(Value::as_i64);
    let view = convert::view_for_role(&role).unwrap_or(View::All);
    (view, mailbox_id)
}

/// 未指定 `limit` 时的默认页大小（与 legacy 默认一致）。
const DEFAULT_LIMIT: i64 = 60;
/// 游标行走的每次取数：小于 core 的 200 上限，兼顾首屏延迟与往返次数。
const WALK_PAGE: i64 = 100;
/// offset 上限：约 100 次取数，超过就当作末页，避免客户端触发无界扫描。
const MAX_OFFSET: i64 = 10_000;

/// core 的两种游标分页（会话列表 / 搜索）提取公共形状。
trait Paged<T> {
    type Cursor;
    fn into_parts(self) -> (Vec<T>, Option<Self::Cursor>);
}

impl Paged<ThreadSummary> for ThreadPage {
    type Cursor = ThreadCursor;
    fn into_parts(self) -> (Vec<ThreadSummary>, Option<ThreadCursor>) {
        (self.threads, self.next_cursor)
    }
}

impl Paged<ThreadSummary> for SearchPage {
    type Cursor = SearchCursor;
    fn into_parts(self) -> (Vec<ThreadSummary>, Option<SearchCursor>) {
        (self.threads, self.next_cursor)
    }
}

/// 在 core 的游标分页上实现 v1 的 offset/limit：从 `offset` 起取 `limit` 条。
///
/// 每页最多取 [`WALK_PAGE`] 条，按 `next_cursor` 前进，直到跳过 `offset` 条
/// 并收满 `limit` 条；没有下一页就提前结束。
async fn page_slice<T, P, F, Fut>(offset: i64, limit: i64, mut fetch: F) -> CoreResult<Vec<T>>
where
    P: Paged<T>,
    F: FnMut(Option<P::Cursor>, i64) -> Fut,
    Fut: std::future::Future<Output = CoreResult<P>>,
{
    let offset = offset.clamp(0, MAX_OFFSET);
    let target = offset + limit;
    let mut fetched = 0i64;
    let mut cursor = None;
    let mut collected: Vec<T> = Vec::with_capacity(limit as usize);
    while fetched < target {
        let take = (target - fetched).min(WALK_PAGE).max(1);
        let page = fetch(cursor.take(), take).await?;
        let (items, next) = page.into_parts();
        // 空页或没有下一页：已经到了列表末尾。
        if items.is_empty() {
            break;
        }
        fetched += items.len() as i64;
        collected.extend(items);
        match next {
            Some(next) => cursor = Some(next),
            None => break,
        }
    }
    Ok(collected
        .into_iter()
        .skip(offset as usize)
        .take(limit as usize)
        .collect())
}

/// 会话列表。v1 用 offset/limit，core 只有游标分页；这里按页行走，offset
/// 不再受单页 200 条限制（上限 [`MAX_OFFSET`]，防止无界扫描）。
pub fn mail_list(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let limit = param_int(params, "limit", DEFAULT_LIMIT).clamp(1, 300);
    let offset = param_int(params, "offset", 0).clamp(0, MAX_OFFSET);
    let account_id = params.get("accountId").and_then(Value::as_i64);
    let label_id = params.get("labelId").and_then(Value::as_i64).filter(|id| *id > 0);
    // W4-A 分栏：tab=important/other → split_id -1/-2（重点/其他）；缺省不过滤
    let split_id = super::mail_extra::split_id_for_tab(params);
    let query = param_str(params, "query");
    let (view, folder_id) = view_params(params);
    let core = handle.core();

    // W5-A Profile 过滤：profileId → core settings.mail_profiles 的账户集合
    // （'default'/空/未知 id = 全部账户，保持现有语义；已知名册空集合直接回
    // 空列表；非空集合走 for_accounts）。与 accountId 同时出现时取交集。
    // 搜索路径用 core 的 search_chronological_page_for_accounts（core 原生
    // 支持，比拉全量后过滤省读；search.rs 的 mail_search 同款先例）。
    let profile_ids = app
        .rt
        .block_on(super::mail_extra::resolve_profile_account_ids(
            core,
            super::mail_extra::profile_id_param(params).as_deref(),
        ))
        .map_err(|error| core_error("解析 Profile 失败", error))?;
    if matches!(&profile_ids, Some(ids) if ids.is_empty()) {
        return Ok(json!({ "items": Vec::<Value>::new(), "offset": offset, "limit": limit }));
    }
    let scoped = super::mail_extra::scope_account_ids(account_id, profile_ids);

    // 列表按时间倒序，与 v1 的「最新在前 + offset 追加」语义一致；搜索也用
    // 时间序而不是相关度序，否则追加分页会重复/漏项。
    let threads = app.rt.block_on(async {
        if !query.trim().is_empty() {
            let query = query.trim().to_string();
            match &scoped {
                Some(ids) => {
                    page_slice::<ThreadSummary, SearchPage, _, _>(offset, limit, |cursor, take| {
                        core.search_chronological_page_for_accounts(query.clone(), ids.clone(), cursor, take)
                    })
                    .await
                    .map_err(|error| core_error("搜索邮件失败", error))
                }
                None => {
                    page_slice::<ThreadSummary, SearchPage, _, _>(offset, limit, |cursor, take| {
                        core.search_chronological_page(query.clone(), None, cursor, take)
                    })
                    .await
                    .map_err(|error| core_error("搜索邮件失败", error))
                }
            }
        } else {
            match &scoped {
                Some(ids) => {
                    page_slice::<ThreadSummary, ThreadPage, _, _>(offset, limit, |cursor, take| {
                        core.list_threads_for_accounts(
                            view,
                            split_id,
                            ids.clone(),
                            label_id,
                            folder_id,
                            ThreadPageRequest {
                                cursor,
                                limit: take,
                                order: ListOrder::NewestFirst,
                            },
                        )
                    })
                    .await
                    .map_err(|error| core_error("读取邮件列表失败", error))
                }
                None => {
                    page_slice::<ThreadSummary, ThreadPage, _, _>(offset, limit, |cursor, take| {
                        core.list_threads(
                            view,
                            split_id,
                            None,
                            label_id,
                            folder_id,
                            ThreadPageRequest {
                                cursor,
                                limit: take,
                                order: ListOrder::NewestFirst,
                            },
                        )
                    })
                    .await
                    .map_err(|error| core_error("读取邮件列表失败", error))
                }
            }
        }
    })?;

    let role = param_str(params, "role");

    // 每个会话补一封最新消息：v1 的 from/latestId 只能从消息层拿。
    // outline 不触发正文抓取，纯本地读。
    let mut items = app.rt.block_on(async {
        let mut items = Vec::with_capacity(threads.len());
        for summary in &threads {
            let latest = core
                .get_thread_outline(summary.id)
                .await
                .ok()
                .and_then(|detail| {
                    detail
                        .messages
                        .into_iter()
                        .max_by_key(|message| (message.date, message.id))
                });
            items.push(convert::thread_item(
                summary,
                latest.as_ref(),
                "",
                folder_id.unwrap_or(0),
                &role,
            ));
        }
        items
    });
    {
        let conn = app.db();
        crate::db::flag_meta_decorate_threads(&conn, &mut items);
    }
    Ok(json!({ "items": items, "offset": offset, "limit": limit }))
}

/// 会话内的邮件摘要（不含正文，正文走 `mail/open`）。
pub fn mail_thread(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let thread_id = param_str(params, "threadId");
    let thread_id = thread_id
        .trim()
        .parse::<i64>()
        .map_err(|_| RpcError::invalid("会话 ID 无效"))?;
    let detail = app
        .rt
        .block_on(handle.core().get_thread_outline(thread_id))
        .map_err(|error| core_error("读取会话失败", error))?;
    let mut messages = detail.messages;
    messages.sort_by_key(|message| (message.date, message.id));
    let ids: Vec<i64> = messages.iter().map(|message| message.id).collect();
    let headers = app.rt.block_on(convert::headers(handle.core(), &ids));
    let mut items: Vec<_> = messages
        .iter()
        .map(|message| {
            convert::message_summary_with_header(message, 0, "", headers.get(&message.id))
        })
        .collect();
    {
        let conn = app.db();
        crate::db::flag_meta_decorate_summaries(&conn, &mut items);
    }
    Ok(json!({ "items": items }))
}

/// 正文。core 的 `get_body` 会在未缓存时发起抓取并立即返回空正文，这里按
/// legacy `ensure_body` 的语义轮询到 `cached`（最多约 30 秒）。
pub fn mail_open(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let id = param_int(params, "id", 0);
    if id <= 0 {
        return Err(RpcError::invalid("缺少邮件 ID"));
    }
    let network = param_bool(params, "network", true);
    let core = handle.core();

    let (detail, account_email, account_name, headers) = app.rt.block_on(async {
        let mut detail = core
            .get_body(id)
            .await
            .map_err(|error| core_error("读取邮件正文失败", error))?;
        if network && detail.body_state != "cached" {
            let deadline = Instant::now() + Duration::from_secs(30);
            while detail.body_state != "cached" && Instant::now() < deadline {
                tokio::time::sleep(Duration::from_millis(250)).await;
                detail = core
                    .get_body(id)
                    .await
                    .map_err(|error| core_error("读取邮件正文失败", error))?;
            }
        }
        let accounts = core.list_accounts().await.unwrap_or_default();
        let account = accounts
            .iter()
            .find(|account| account.id == detail.account_id);
        // 摘要层缺的 RFC 头（uid/messageId/size/references）从 core 的
        // messages 表补齐；拿不到就按空值返回。
        let header = convert::headers(core, &[detail.id]).await;
        Ok::<_, RpcError>((
            detail,
            account.map(|item| item.email.clone()).unwrap_or_default(),
            account
                .and_then(|item| item.display_name.clone())
                .unwrap_or_default(),
            header,
        ))
    })?;

    let header = headers.get(&detail.id);
    let mut converted = convert::message_detail_with_header(
        &detail,
        &account_email,
        &account_name,
        0,
        "",
        header,
    );
    {
        let conn = app.db();
        crate::db::flag_meta_decorate_summary(&conn, &mut converted.summary);
    }
    Ok(serde_json::to_value(converted).unwrap_or(Value::Null))
}

/// 新增账户。IMAP/SMTP 密码账户，以及 Graph 纯后台（`provider=graph` +
/// `clientSecret`，client credentials）账户；Graph 浏览器授权走
/// `account/oauthBegin` 并在 `oauthState` 完成后回读，这里不重复建号，
/// 避免把 OAuth 凭据误存进密码槽。
///
/// 与 legacy 的差异：`smtpHost` 可以为空（只收不发，或本机 Dovecot 没有
/// relay）；此时 core 会把 SMTP 端口归零并跳过 SMTP 校验。
///
/// W6 连接设置透传（全部可选，老调用方不受影响）：`incomingLogin`/
/// `smtpLogin`/`smtpUsername`/`smtpPassword`/`trustedCertificatePem`/
/// `receiveOnly`，映射与校验见 [`super::server_edit`]。
pub fn account_add(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    // 上游的 Microsoft 授权在建号时已经落库；向导在 `oauthStatus=done` 之后
    // 仍会调一次 `account/add`，这里只回读该账户，不重复建号。
    let oauth_state = param_str(params, "oauthState");
    if !oauth_state.trim().is_empty() {
        return super::oauth::account_from_state(app, handle, oauth_state.trim());
    }
    let provider = param_str(params, "provider");
    let client_secret = param_str(params, "clientSecret");
    // Graph 纯后台（client credentials，无浏览器）：无 oauthState 且给了
    // clientSecret。向导路径，注册信息按 core 的常规方式持久化保管
    // （宿主连接才是只放内存的，见 [`super::hostconn`]）。
    if provider == "graph" && !client_secret.trim().is_empty() {
        return account_add_graph_app(app, handle, params, client_secret.trim());
    }
    // 其余 Graph 请求、或只给了 clientSecret 却不是 Graph：浏览器授权走
    // account/oauthBegin，这里不把 OAuth 凭据误存进密码槽。
    if provider == "graph" || !client_secret.trim().is_empty() {
        return Err(RpcError::new(
            -32004,
            "unsupported：Graph 账户请先完成浏览器授权（account/oauthBegin），或填入 Client Secret 与目标邮箱做纯后台接入（仅 provider=graph）",
        ));
    }
    let email = param_str(params, "email").trim().to_string();
    if email.is_empty() || !email.contains('@') {
        return Err(RpcError::invalid("请填写完整的邮箱地址"));
    }
    let imap_host = param_str(params, "imapHost").trim().to_string();
    if imap_host.is_empty() {
        return Err(RpcError::invalid("请填写 IMAP 服务器地址"));
    }
    let password = param_str(params, "password");
    if password.trim().is_empty() {
        return Err(RpcError::invalid("请填写邮箱密码或授权码"));
    }
    let smtp_host = param_str(params, "smtpHost").trim().to_string();
    let username = {
        let value = param_str(params, "username").trim().to_string();
        if value.is_empty() {
            email.clone()
        } else {
            value
        }
    };
    let display_name = {
        let value = param_str(params, "displayName").trim().to_string();
        (!value.is_empty()).then_some(value)
    };
    let security = |key: &str| {
        flectar_mail_core::models::ConnectionSecurity::parse(&param_str(params, key))
            .unwrap_or(flectar_mail_core::models::ConnectionSecurity::Tls)
    };
    // W6：连接设置透传——登录方式、SMTP 独立账号/密码、自签名证书、只收
    // 不发。新参数的非法枚举直接报 -32602 点名参数（不像 imapSecurity/
    // smtpSecurity 那样静默回落默认）。
    let incoming_login = super::server_edit::login_param(params, "incomingLogin", false)?;
    let smtp_login = super::server_edit::login_param(params, "smtpLogin", true)?;
    let smtp_username = super::server_edit::smtp_username_param(params)?;
    let smtp_password = super::server_edit::secret_param(params, "smtpPassword");
    let trusted_certificate_pem = super::server_edit::trusted_certificate_param(params)?;
    // 只收不发：SMTP 一侧清空，core 会把端口归零并跳过 SMTP 校验（#252）。
    let (smtp_host, smtp_port) = if super::server_edit::bool_param(params, "receiveOnly")? {
        (String::new(), 0_u16)
    } else {
        let port = if smtp_host.is_empty() {
            0
        } else {
            // W9-K6：端口严格校验，越界/类型错报 -32602，不静默钳制。
            super::server_edit::port_param(params, "smtpPort", 587)?
        };
        (smtp_host, port)
    };
    let args = flectar_mail_core::models::AddPasswordAccountArgs {
        email,
        display_name,
        username,
        password,
        mail_protocol: MailProtocol::Imap,
        jmap_url: String::new(),
        incoming_host: imap_host,
        incoming_port: super::server_edit::port_param(params, "imapPort", 993)?,
        smtp_host,
        smtp_port,
        smtp_password,
        connection: MailConnectionSettings {
            incoming_security: security("imapSecurity"),
            smtp_security: security("smtpSecurity"),
            trusted_certificate_pem,
            proxy: AccountProxy::App,
            incoming_login: incoming_login.unwrap_or(LoginMethod::Automatic),
            smtp_login: smtp_login.unwrap_or(LoginMethod::Automatic),
            smtp_username,
            server_timeout_secs: None,
        },
    };

    let core = handle.core();
    let added = app
        .rt
        .block_on(core.add_account_password(args))
        // W9-K4：登录后 SELECT INBOX 阶段被掐断给专门话术。
        .map_err(|error| super::add_error("添加账户失败", error))?;
    // legacy 的 `accounts::add` 会同步发现文件夹（列表）后才返回；core 的
    // 文件夹发现跑在同步 actor 里，这里等它出现再返回，保证紧接着的
    // `app/bootstrap` 就能拿到文件夹（上限 10 秒，失败不阻断添加）。
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let folders = app
            .rt
            .block_on(core.list_folders(Some(added.id)))
            .unwrap_or_default();
        if !folders.is_empty() || Instant::now() >= deadline {
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    let converted = {
        let configs = app
            .rt
            .block_on(core.list_account_configs())
            .unwrap_or_default();
        let config = configs.iter().find(|config| config.id == added.id);
        convert::account(&added, config)
    };
    Ok(json!({
        "account": converted,
        "vault": app.secrets.backend(),
        "warnings": Vec::<String>::new(),
    }))
}

/// 向导的 Graph 纯后台建号：校验参数 → `add_graph_app_account`（联网探测
/// 租户/应用/邮箱，失败不建账户；同邮箱已存在则重新登记）→ 等首次文件夹
/// 发现 → 回读账户。校验话术与 legacy `accounts::add` 一致。
fn account_add_graph_app(
    app: &Arc<App>,
    handle: &EngineHandle,
    params: &Value,
    client_secret: &str,
) -> RpcResult {
    let email = param_str(params, "email").trim().to_string();
    if email.is_empty() || !email.contains('@') {
        return Err(RpcError::invalid("请填写完整的邮箱地址"));
    }
    let client_id = param_str(params, "clientId").trim().to_string();
    if client_id.is_empty() {
        return Err(RpcError::invalid("请填写 Azure 应用的 Client ID"));
    }
    let tenant_id = param_str(params, "tenantId").trim().to_string();
    if tenant_id.is_empty() {
        return Err(RpcError::invalid("请填写租户 ID（纯后台接入需要具体的租户，不能用 common）"));
    }
    let mailbox = param_str(params, "userId").trim().to_string();
    if mailbox.is_empty() {
        return Err(RpcError::invalid("纯后台接入需要填写目标邮箱（userId）"));
    }
    let display_name = {
        let value = param_str(params, "displayName").trim().to_string();
        (!value.is_empty()).then_some(value)
    };
    let args = flectar_mail_core::models::AddGraphAppAccountArgs {
        email,
        display_name,
        mailbox,
        tenant_id,
        client_id,
        client_secret: client_secret.to_string(),
    };
    let core = handle.core();
    let added = {
        // 向导账户的注册照常持久化；持久化作用域只用来与宿主连接的「只进内存」
        // 作用域互斥（同一时刻一个 Graph 建号在飞），并让 core 的 store 在该
        // 账户正被宿主连接时同步更新内存覆盖项。
        let _scope = handle.credentials().graph_scope(false);
        app.rt.block_on(core.add_graph_app_account(args))
    }
    .map_err(|error| super::add_error("添加账户失败", error))?;
    super::hostconn::wait_for_folders(app, handle, added.id);
    let converted = {
        let configs = app
            .rt
            .block_on(core.list_account_configs())
            .unwrap_or_default();
        let config = configs.iter().find(|config| config.id == added.id);
        convert::account(&added, config)
    };
    Ok(json!({
        "account": converted,
        "vault": app.secrets.backend(),
        "warnings": Vec::<String>::new(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 测试用的游标分页：游标就是下一条的起始下标。
    struct VecPage {
        items: Vec<u64>,
        next: Option<usize>,
    }

    impl Paged<u64> for VecPage {
        type Cursor = usize;
        fn into_parts(self) -> (Vec<u64>, Option<usize>) {
            (self.items, self.next)
        }
    }

    fn slice_of(all: &[u64], cursor: Option<usize>, take: i64) -> VecPage {
        let start = cursor.unwrap_or(0).min(all.len());
        let end = (start + take.max(0) as usize).min(all.len());
        VecPage {
            items: all[start..end].to_vec(),
            next: (end < all.len()).then_some(end),
        }
    }

    async fn walk(all: &[u64], offset: i64, limit: i64) -> (Vec<u64>, Vec<i64>) {
        let takes = std::cell::RefCell::new(Vec::new());
        let page = page_slice::<u64, VecPage, _, _>(offset, limit, |cursor, take| {
            takes.borrow_mut().push(take);
            let page = slice_of(all, cursor, take);
            async move { Ok::<_, flectar_mail_core::error::CoreError>(page) }
        })
        .await
        .expect("翻页不应失败");
        (page, takes.into_inner())
    }

    #[tokio::test]
    async fn offset_within_first_page_makes_one_request() {
        let all: Vec<u64> = (0..250).collect();
        let (page, takes) = walk(&all, 0, 60).await;
        assert_eq!(page, (0..60).collect::<Vec<_>>());
        assert_eq!(takes, vec![60]);
    }

    #[tokio::test]
    async fn offset_beyond_one_page_walks_cursors() {
        let all: Vec<u64> = (0..250).collect();
        // 旧实现取 offset+limit=210 条后被 200 上限截断；这里必须走三段游标。
        let (page, takes) = walk(&all, 150, 60).await;
        assert_eq!(page, (150..210).collect::<Vec<_>>());
        assert_eq!(takes, vec![100, 100, 10]);
    }

    #[tokio::test]
    async fn offset_past_the_end_returns_empty() {
        let all: Vec<u64> = (0..10).collect();
        let (page, _) = walk(&all, 50, 20).await;
        assert!(page.is_empty());
    }

    #[tokio::test]
    async fn stops_when_a_page_has_no_next_cursor() {
        let all: Vec<u64> = (0..10).collect();
        let (page, takes) = walk(&all, 5, 100).await;
        assert_eq!(page, (5..10).collect::<Vec<_>>());
        // 一次取完后没有下一页，不再空转。
        assert_eq!(takes, vec![100]);
    }

    #[tokio::test]
    async fn offset_is_capped_so_a_huge_offset_is_a_single_walk() {
        let all: Vec<u64> = (0..50).collect();
        let (page, takes) = walk(&all, 1_000_000, 20).await;
        assert!(page.is_empty());
        // 从 0 空走到列表末尾即停，不会真的尝试一百万条。
        assert_eq!(takes, vec![100]);
    }
}

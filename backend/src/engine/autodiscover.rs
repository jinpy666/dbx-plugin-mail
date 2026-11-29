//! W4-D：账户深度（自动发现 / 本地邮件 / POP3 建号 / Profile / 账户颜色）。
//!
//! 本文件是 W4-D 批次的引擎侧独占模块（`engine/mod.rs` 的模块表不归本批次
//! 所有，全部实现塞进这一个已注册文件）：
//!
//! - `account/autodiscover`：Thunderbird autoconfig / well-known 自动发现。
//!   纯网络探测，**引擎无关**（dispatch 不经 `routed()`，legacy 模式同样可用），
//!   与 `connection/test` 的定位一致。域名依次尝试
//!   `https://autoconfig.<domain>/mail/config-v1.1.xml` 与
//!   `https://<domain>/.well-known/autoconfig/mail/config-v1.1.xml`，每步 5s
//!   超时；解析 `<incomingServer type="imap">`（无 imap 回退 pop3）与
//!   `<outgoingServer type="smtp">`，不可达时返回可读中文错误，向导回退手动填写。
//! - `account/localMail`：core 库 `repo::local::ensure`——本地邮件账户存在即
//!   返回 id，否则创建（含 Trash 文件夹）；幂等。legacy 无对应概念（-32004）。
//! - `account/createPop3`：`add_account_password(MailProtocol::Pop3)` 密码建号。
//!   core 建号前会先校验凭据，服务器不可达时把上游错误转成可读中文。
//!   不扩容 `account/add`（其 IMAP/Graph 语义已固定，readonly.rs 不归本批次）。
//! - `account/createJmap`（W5-B）：与 createPop3 同款，落
//!   `add_account_password(MailProtocol::Jmap)` 带 `jmap_url`（core 的 JMAP
//!   分支会把 URL 归一化成会话基址再建号）。legacy 按 -32004 降级。
//! - `profile/list|save|delete`：core `settings.mail_profiles` 管理。core 的
//!   `save_mail_profile` 只管名字/颜色，「账户集合列」按 core「一个账户至多
//!   属于一个 Profile」的语义用 `assign_account_profile` 差量折算。
//! - `account/color`：core `set_account_color`（core 会同时把账户移出所有
//!   Profile——色值归属唯一）；`color` 为空串表示恢复生成色。

use std::sync::Arc;
use std::time::Duration;

use flectar_mail_core::models::{
    AddPasswordAccountArgs, ConnectionSecurity, MailConnectionSettings, MailProtocol,
};
use serde_json::{json, Value};

use super::EngineHandle;
use crate::{param_int, param_str, App, RpcError, RpcResult};

fn core_error(context: &str, error: flectar_mail_core::error::CoreError) -> RpcError {
    RpcError::internal(format!("{context}：{error}"))
}

/* ---------------- account/autodiscover ---------------- */

/// 每个配置源的网络超时。
const FETCH_TIMEOUT: Duration = Duration::from_secs(5);

/// 自动发现要依次尝试的配置源（Thunderbird autoconfig 约定）。
fn autodiscover_urls(domain: &str) -> Vec<String> {
    let domain = domain
        .trim()
        .trim_end_matches('.')
        .trim_start_matches('.')
        .to_ascii_lowercase();
    if domain.is_empty() {
        return Vec::new();
    }
    vec![
        format!("https://autoconfig.{domain}/mail/config-v1.1.xml"),
        format!("https://{domain}/.well-known/autoconfig/mail/config-v1.1.xml"),
    ]
}

/// 从邮箱地址取自动发现用的域名；不是可用的邮箱地址时返回 `None`。
fn domain_of(email: &str) -> Option<String> {
    let email = email.trim();
    let (_, domain) = email.rsplit_once('@')?;
    let domain = domain.trim().trim_end_matches('.').to_ascii_lowercase();
    (!domain.is_empty() && domain.contains('.')).then_some(domain)
}

/// 取一段 XML 里第一个名字为 `tag` 且属性含 `type="<ty>"` 的元素正文
/// （`<tag …>…</tag>`）。属性顺序与引号风格不敏感；找不到返回 `None`。
fn block_with_type(xml: &str, tag: &str, ty: &str) -> Option<String> {
    let wanted = format!("type=\"{ty}\"");
    let wanted_single = format!("type='{ty}'");
    let mut rest = xml;
    while let Some(start) = find_tag_start(rest, tag) {
        let after_tag = &rest[start..];
        let tag_end = after_tag.find('>')?;
        let open_tag = &after_tag[..=tag_end];
        let close = format!("</{tag}>");
        let body_start = tag_end + 1;
        let body_len = after_tag[body_start..].find(&close)?;
        let block = &after_tag[body_start..body_start + body_len];
        if open_tag.contains(&wanted) || open_tag.contains(&wanted_single) {
            return Some(block.to_owned());
        }
        rest = &after_tag[body_start + body_len..];
    }
    None
}

/// 找 `<tag`（带词边界：不能是 `<tagx`）的下一次出现位置。
fn find_tag_start(haystack: &str, tag: &str) -> Option<usize> {
    let mut from = 0;
    loop {
        let needle = format!("<{tag}");
        let at = haystack[from..].find(&needle)? + from;
        let next = haystack[at + needle.len()..].chars().next();
        let boundary = match next {
            None => true,
            Some(' ') | Some('\t') | Some('\n') | Some('\r') | Some('>') | Some('/') => true,
            Some(_) => false,
        };
        if boundary {
            return Some(at);
        }
        from = at + needle.len();
    }
}

/// 取块内第一个 `<tag>…</tag>` 的文本（未闭合/缺失返回 `None`）。
fn tag_value(block: &str, tag: &str) -> Option<String> {
    let start = find_tag_start(block, tag)?;
    let open_end = block[start..].find('>')? + start;
    if block[..=open_end].ends_with("/>") {
        return Some(String::new());
    }
    let close = format!("</{tag}>");
    let body_start = open_end + 1;
    let body_end = block[body_start..].find(&close)? + body_start;
    Some(block[body_start..body_end].trim().to_owned())
}

/// `socketType` → 协议安全方式（v1 的 `tls` / `starttls` / `none`）。
fn security_of(socket_type: Option<&str>) -> String {
    match socket_type.unwrap_or("").trim() {
        "SSL" | "ssl" | "TLS" | "tls" => "tls".into(),
        "STARTTLS" | "starttls" => "starttls".into(),
        _ => "none".into(),
    }
}

/// 缺省端口：入站按协议与安全方式，出站按安全方式；显式端口优先。
fn default_port(incoming: bool, protocol: &str, security: &str) -> u16 {
    match (incoming, security) {
        (true, "tls") => if protocol == "pop3" { 995 } else { 993 },
        (true, "starttls") => if protocol == "pop3" { 110 } else { 143 },
        (true, _) => if protocol == "pop3" { 110 } else { 143 },
        (false, "tls") => 465,
        (false, "starttls") => 587,
        (false, _) => 25,
    }
}

/// 一台推荐服务器的 v1 视图。
fn server_view(incoming: bool, protocol: &str, block: &str) -> Value {
    let security = security_of(tag_value(block, "socketType").as_deref());
    let port = tag_value(block, "port")
        .and_then(|value| value.trim().parse::<u16>().ok())
        .filter(|port| *port > 0)
        .unwrap_or_else(|| default_port(incoming, protocol, &security));
    json!({
        "protocol": protocol,
        "host": tag_value(block, "hostname").unwrap_or_default(),
        "port": port,
        "security": security,
        "username": tag_value(block, "username").unwrap_or_default(),
    })
}

/// 解析 autoconfig XML：`(incoming, outgoing)`。入站优先 `type="imap"`，
/// 没有就回退 `type="pop3"`；出站取第一个 `type="smtp"`。
fn parse_autoconfig(xml: &str) -> (Option<Value>, Option<Value>) {
    let incoming = block_with_type(xml, "incomingServer", "imap")
        .map(|block| server_view(true, "imap", &block))
        .or_else(|| {
            block_with_type(xml, "incomingServer", "pop3")
                .map(|block| server_view(true, "pop3", &block))
        });
    let outgoing = block_with_type(xml, "outgoingServer", "smtp")
        .map(|block| server_view(false, "smtp", &block));
    (incoming, outgoing)
}

/// 拉取一个配置源；失败带简短原因（供可读错误聚合）。
async fn fetch_autoconfig(url: &str) -> Result<String, String> {
    let client = reqwest::Client::builder()
        .timeout(FETCH_TIMEOUT)
        .user_agent("dbx-mail autodiscover")
        // W8-B6：先显式禁代理（堵 HTTP_PROXY 等环境变量兜底），再挂代理
        // 数据面——逐请求问 core 全局配置（Direct 模式不会被环境变量旁路）。
        .no_proxy()
        .proxy(crate::proxy_state::client_proxy())
        .build()
        .map_err(|error| format!("HTTP 客户端初始化失败：{error}"))?;
    let response = client
        .get(url)
        .send()
        .await
        .map_err(|error| format!("请求失败（{url}）：{error}"))?;
    if !response.status().is_success() {
        return Err(format!("HTTP {}", response.status()));
    }
    response
        .text()
        .await
        .map_err(|error| format!("读取响应失败：{error}"))
}

/// `account/autodiscover`：`{email}` → `{incoming?, outgoing?}`。
///
/// 引擎无关：不读账户状态，两种引擎行为一致。
pub fn autodiscover(app: &Arc<App>, params: &Value) -> RpcResult {
    let email = param_str(params, "email").trim().to_string();
    let domain = domain_of(&email).ok_or_else(|| {
        RpcError::invalid("请填写有效的邮箱地址（自动发现需要域名）")
    })?;
    let urls = autodiscover_urls(&domain);
    let xml = app.rt.block_on(async {
        let mut last_error = String::from("没有可用的配置源");
        for url in &urls {
            match fetch_autoconfig(url).await {
                Ok(xml) => return Ok(xml),
                Err(error) => last_error = error,
            }
        }
        Err(last_error)
    })
    .map_err(|error| {
        RpcError::new(
            -32000,
            format!("自动发现失败：无法获取 {domain} 的邮件服务器配置（{error}）。请改用手动填写"),
        )
    })?;
    let (incoming, outgoing) = parse_autoconfig(&xml);
    if incoming.is_none() && outgoing.is_none() {
        return Err(RpcError::new(
            -32000,
            format!(
                "自动发现失败：{domain} 的配置里没有可用的邮件服务器（未找到 IMAP/SMTP 推荐）。请改用手动填写"
            ),
        ));
    }
    let mut result = json!({});
    if let Some(incoming) = incoming {
        result["incoming"] = incoming;
    }
    if let Some(outgoing) = outgoing {
        result["outgoing"] = outgoing;
    }
    Ok(result)
}

/* ---------------- account/localMail ---------------- */

/// `account/localMail`：`{}` → `{accountId}`。幂等：已有本地邮件账户直接返回。
pub fn local_mail(app: &Arc<App>, handle: &EngineHandle) -> RpcResult {
    let account_id = app
        .rt
        .block_on(handle.core().db.write(|conn| {
            flectar_mail_core::db::repo::local::ensure(conn)
        }))
        .map_err(|error| core_error("创建本地邮件账户失败", error))?;
    Ok(json!({ "accountId": account_id }))
}

/* ---------------- account/createPop3 ---------------- */

/// `account/createPop3`：POP3 密码建号。参数形状对齐 `account/add` 的
/// IMAP 分支，服务器字段用 `pop3Host/pop3Port/pop3Security` 显式区分协议。
/// W6 起与 `account/add` 同样接受连接设置透传（`incomingLogin`/`smtpLogin`/
/// `smtpUsername`/`smtpPassword`/`trustedCertificatePem`/`receiveOnly`）。
pub fn create_pop3(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let email = param_str(params, "email").trim().to_string();
    if email.is_empty() || !email.contains('@') {
        return Err(RpcError::invalid("请填写完整的邮箱地址"));
    }
    let pop3_host = param_str(params, "pop3Host").trim().to_string();
    if pop3_host.is_empty() {
        return Err(RpcError::invalid("请填写 POP3 服务器地址"));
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
        ConnectionSecurity::parse(&param_str(params, key)).unwrap_or(ConnectionSecurity::Tls)
    };
    // W6：连接设置透传（与 `account/add` 的 IMAP 分支同款，见
    // `engine::server_edit`）；非法枚举报 -32602 点名参数。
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
    let args = AddPasswordAccountArgs {
        email,
        display_name,
        username,
        password,
        mail_protocol: MailProtocol::Pop3,
        jmap_url: String::new(),
        incoming_host: pop3_host,
        incoming_port: super::server_edit::port_param(params, "pop3Port", 995)?,
        smtp_host,
        smtp_port,
        smtp_password,
        connection: MailConnectionSettings {
            incoming_security: security("pop3Security"),
            smtp_security: security("smtpSecurity"),
            trusted_certificate_pem,
            proxy: flectar_mail_core::net::proxy::AccountProxy::App,
            incoming_login: incoming_login
                .unwrap_or(flectar_mail_core::models::LoginMethod::Automatic),
            smtp_login: smtp_login.unwrap_or(flectar_mail_core::models::LoginMethod::Automatic),
            smtp_username,
            server_timeout_secs: None,
        },
    };

    let core = handle.core();
    let added = app
        .rt
        .block_on(core.add_account_password(args))
        .map_err(|error| {
            // W9-K4：登录后被掐断给专门话术，其余保持原提示。
            let text = super::connection_lost_text("POP3 建号失败", &error).unwrap_or_else(|| {
                format!("POP3 建号失败：{error}（请检查服务器地址、端口与密码/授权码）")
            });
            RpcError::new(-32000, text)
        })?;
    // 与 account/add 一致：等首次文件夹发现出现再返回（失败不阻断建号）。
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    loop {
        let folders = app
            .rt
            .block_on(core.list_folders(Some(added.id)))
            .unwrap_or_default();
        if !folders.is_empty() || std::time::Instant::now() >= deadline {
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    let converted = {
        let configs = app.rt.block_on(core.list_account_configs()).unwrap_or_default();
        let config = configs.iter().find(|config| config.id == added.id);
        super::convert::account(&added, config)
    };
    Ok(json!({
        "account": converted,
        "vault": app.secrets.backend(),
        "warnings": Vec::<String>::new(),
    }))
}

/* ---------------- account/createJmap ---------------- */

/// JMAP 建号参数解析（离线纯函数：只做校验与形状组装，不触网络）。
/// 校验顺序：email → jmapUrl（非空且 http(s)）→ username → password。
fn jmap_password_args(params: &Value) -> Result<AddPasswordAccountArgs, RpcError> {
    let email = param_str(params, "email").trim().to_string();
    if email.is_empty() || !email.contains('@') {
        return Err(RpcError::invalid("请填写完整的邮箱地址"));
    }
    let jmap_url = param_str(params, "jmapUrl").trim().to_string();
    if jmap_url.is_empty() {
        return Err(RpcError::invalid("请填写 JMAP 服务地址"));
    }
    if !(jmap_url.starts_with("https://") || jmap_url.starts_with("http://")) {
        return Err(RpcError::invalid("JMAP 服务地址需以 http(s):// 开头"));
    }
    let username = param_str(params, "username").trim().to_string();
    if username.is_empty() {
        return Err(RpcError::invalid("请填写 JMAP 用户名"));
    }
    let password = param_str(params, "password");
    if password.trim().is_empty() {
        return Err(RpcError::invalid("请填写邮箱密码或授权码"));
    }
    let display_name = {
        let value = param_str(params, "displayName").trim().to_string();
        (!value.is_empty()).then_some(value)
    };
    Ok(AddPasswordAccountArgs {
        email,
        display_name,
        username,
        password,
        mail_protocol: MailProtocol::Jmap,
        jmap_url,
        // JMAP 无独立入站主机/端口（会话发现走 jmap_url）；SMTP 提交由
        // core 的 JMAP EmailSubmission 处理，这里保持空。
        incoming_host: String::new(),
        incoming_port: 0,
        smtp_host: String::new(),
        smtp_port: 0,
        smtp_password: None,
        connection: MailConnectionSettings::new(ConnectionSecurity::Tls, ConnectionSecurity::Tls),
    })
}

/// `account/createJmap`：JMAP 密码建号。与 `account/createPop3` 同款落
/// `add_account_password(MailProtocol::Jmap)` 带 `jmap_url`；core 建号前会
/// 先归一化 URL 并校验凭据，不可达时把上游错误转成可读中文。
pub fn create_jmap(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let args = jmap_password_args(params)?;
    let core = handle.core();
    let added = app
        .rt
        .block_on(core.add_account_password(args))
        .map_err(|error| {
            // W9-K4：登录后被掐断给专门话术，其余保持原提示。
            let text = super::connection_lost_text("JMAP 建号失败", &error).unwrap_or_else(|| {
                format!("JMAP 建号失败：{error}（请检查服务地址、用户名与密码/授权码）")
            });
            RpcError::new(-32000, text)
        })?;
    // 与 account/add / createPop3 一致：等首次文件夹发现出现再返回（失败不阻断建号）。
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    loop {
        let folders = app
            .rt
            .block_on(core.list_folders(Some(added.id)))
            .unwrap_or_default();
        if !folders.is_empty() || std::time::Instant::now() >= deadline {
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    Ok(json!({ "accountId": added.id }))
}

/* ---------------- profile/list|save|delete ---------------- */

fn profile_view(profile: &flectar_mail_core::models::MailProfile) -> Value {
    json!({
        "id": profile.id,
        "name": profile.name,
        "color": profile.color,
        "accountIds": profile.account_ids,
    })
}

fn profile_name(params: &Value) -> Result<String, RpcError> {
    let name = param_str(params, "name").trim().to_string();
    if name.is_empty() {
        return Err(RpcError::invalid("请填写 Profile 名称"));
    }
    if name.chars().count() > 48 {
        return Err(RpcError::invalid("Profile 名称过长（最多 48 个字符）"));
    }
    Ok(name)
}

fn profile_color(params: &Value) -> Result<String, RpcError> {
    let color = param_str(params, "color").trim().to_string();
    let valid = color.len() == 7
        && color.starts_with('#')
        && color[1..].bytes().all(|byte| byte.is_ascii_hexdigit());
    if !valid {
        return Err(RpcError::invalid("颜色需使用 #RRGGBB 格式"));
    }
    Ok(color.to_ascii_uppercase())
}

/// `profile/list`：core `settings.mail_profiles` 全集。
pub fn profile_list(app: &Arc<App>, handle: &EngineHandle) -> RpcResult {
    let settings = app
        .rt
        .block_on(handle.core().get_settings())
        .map_err(|error| core_error("读取 Profile 失败", error))?;
    let profiles: Vec<Value> = settings
        .mail_profiles
        .iter()
        .map(profile_view)
        .collect();
    Ok(json!({ "profiles": profiles }))
}

/// `profile/save`：`{id?, name, color, accountIds?}` → `{profile}`。
///
/// 账户集合列按 core 语义差量折算：只对变化的账户调
/// `assign_account_profile`（账户从其它 Profile 挪过来时 core 自己清理旧归属）。
/// `accountIds` 只收「已连接账户」（core 的账户表不含本地邮件账户）：
/// 本地账户/未知 id 静默忽略，避免脏引用让整个保存失败。
pub fn profile_save(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let name = profile_name(params)?;
    let color = profile_color(params)?;
    let profile_id = {
        let value = param_str(params, "id").trim().to_string();
        (!value.is_empty()).then_some(value)
    };
    let requested_ids: Option<Vec<i64>> = params.get("accountIds").and_then(|value| {
        value.as_array().map(|items| {
            items
                .iter()
                .filter_map(|item| item.as_i64())
                .filter(|id| *id > 0)
                .collect()
        })
    });

    let core = handle.core();
    let (_, mut profile) = app
        .rt
        .block_on(core.save_mail_profile(profile_id, name, color))
        .map_err(|error| core_error("保存 Profile 失败", error))?;

    if let Some(requested) = &requested_ids {
        let connected: std::collections::HashSet<i64> = app
            .rt
            .block_on(core.list_accounts())
            .map_err(|error| core_error("读取账户失败", error))?
            .into_iter()
            .map(|account| account.id)
            .collect();
        let desired: std::collections::HashSet<i64> = requested
            .iter()
            .copied()
            .filter(|id| connected.contains(id))
            .collect();
        let current: std::collections::HashSet<i64> = profile.account_ids.iter().copied().collect();
        for account_id in current.difference(&desired) {
            app.rt
                .block_on(core.assign_account_profile(*account_id, None))
                .map_err(|error| core_error("更新 Profile 成员失败", error))?;
        }
        for account_id in desired.difference(&current) {
            app.rt
                .block_on(core.assign_account_profile(*account_id, Some(profile.id.clone())))
                .map_err(|error| core_error("更新 Profile 成员失败", error))?;
        }
        let mut final_ids: Vec<i64> = desired.into_iter().collect();
        final_ids.sort_unstable();
        profile.account_ids = final_ids;
    }
    Ok(json!({ "profile": profile_view(&profile) }))
}

/// `profile/delete`：`{id}` → `{deleted: true}`。账户与邮件数据保留。
pub fn profile_delete(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let profile_id = param_str(params, "id").trim().to_string();
    if profile_id.is_empty() {
        return Err(RpcError::invalid("缺少 Profile id"));
    }
    app.rt
        .block_on(handle.core().delete_mail_profile(profile_id))
        .map_err(|error| core_error("删除 Profile 失败", error))?;
    Ok(json!({ "deleted": true }))
}

/* ---------------- account/color ---------------- */

fn parse_color(params: &Value) -> Result<Option<String>, RpcError> {
    let color = param_str(params, "color").trim().to_string();
    if color.is_empty() {
        return Ok(None); // 恢复生成色
    }
    let valid = color.len() == 7
        && color.starts_with('#')
        && color[1..].bytes().all(|byte| byte.is_ascii_hexdigit());
    if !valid {
        return Err(RpcError::invalid("颜色需使用 #RRGGBB 格式"));
    }
    Ok(Some(color.to_ascii_uppercase()))
}

/// `account/color`：`{accountId, color}` → `{ok: true}`。`color` 空串恢复生成色。
pub fn account_color(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let account_id = param_int(params, "accountId", 0);
    if account_id <= 0 {
        return Err(RpcError::invalid("缺少 accountId"));
    }
    let color = parse_color(params)?;
    app.rt
        .block_on(handle.core().set_account_color(account_id, color))
        .map_err(|error| core_error("设置账户颜色失败", error))?;
    Ok(json!({ "ok": true }))
}

/* ---------------- 单测（离线：只测解析与参数形状，不打外网） ---------------- */

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = r#"<?xml version="1.0"?>
<clientConfig version="1.1">
  <emailProvider id="example.net">
    <incomingServer type="imap">
      <hostname>imap.example.net</hostname>
      <port>993</port>
      <socketType>SSL</socketType>
      <username>%EMAILADDRESS%</username>
    </incomingServer>
    <outgoingServer type="smtp">
      <hostname>smtp.example.net</hostname>
      <port>465</port>
      <socketType>SSL</socketType>
      <username>%EMAILLOCALPART%</username>
    </outgoingServer>
  </emailProvider>
</clientConfig>"#;

    #[test]
    fn parse_returns_imap_and_smtp_servers() {
        let (incoming, outgoing) = parse_autoconfig(SAMPLE);
        let incoming = incoming.expect("应有 imap 入站");
        assert_eq!(incoming["protocol"], "imap");
        assert_eq!(incoming["host"], "imap.example.net");
        assert_eq!(incoming["port"], 993);
        assert_eq!(incoming["security"], "tls");
        assert_eq!(incoming["username"], "%EMAILADDRESS%");
        let outgoing = outgoing.expect("应有 smtp 出站");
        assert_eq!(outgoing["protocol"], "smtp");
        assert_eq!(outgoing["host"], "smtp.example.net");
        assert_eq!(outgoing["port"], 465);
        assert_eq!(outgoing["security"], "tls");
        assert_eq!(outgoing["username"], "%EMAILLOCALPART%");
    }

    #[test]
    fn parse_falls_back_to_pop3_and_maps_starttls() {
        let xml = r#"
<clientConfig>
  <incomingServer id="a"><hostname>pop.example.net</hostname><port>110</port>
    <socketType>STARTTLS</socketType></incomingServer>
  <incomingServer type='pop3'><hostname>pop.example.net</hostname>
    <socketType>STARTTLS</socketType><username>%EMAILLOCALPART%</username></incomingServer>
  <outgoingServer type="smtp"><hostname>smtp.example.net</hostname>
    <socketType>none</socketType></outgoingServer>
</clientConfig>"#;
        let (incoming, outgoing) = parse_autoconfig(xml);
        let incoming = incoming.expect("无 imap 时应回退 pop3");
        assert_eq!(incoming["protocol"], "pop3");
        assert_eq!(incoming["host"], "pop.example.net");
        // 无显式端口时按协议+安全方式给缺省：pop3+starttls → 110。
        assert_eq!(incoming["port"], 110);
        assert_eq!(incoming["security"], "starttls");
        let outgoing = outgoing.expect("应有 smtp 出站");
        assert_eq!(outgoing["security"], "none");
        assert_eq!(outgoing["port"], 25);
    }

    #[test]
    fn parse_prefers_imap_over_pop3() {
        let xml = r#"
<clientConfig>
  <incomingServer type="pop3"><hostname>pop.example.net</hostname></incomingServer>
  <incomingServer type="imap"><hostname>imap.example.net</hostname></incomingServer>
</clientConfig>"#;
        let (incoming, _) = parse_autoconfig(xml);
        assert_eq!(incoming.expect("应有入站")["protocol"], "imap");
    }

    #[test]
    fn parse_garbage_yields_none() {
        assert_eq!(parse_autoconfig(""), (None, None));
        assert_eq!(parse_autoconfig("<html>404</html>"), (None, None));
        let stripped = SAMPLE
            .replace("incomingServer", "xxServer")
            .replace("outgoingServer", "yyServer");
        assert_eq!(parse_autoconfig(&stripped), (None, None));
    }

    #[test]
    fn urls_are_wellknown_pair() {
        assert_eq!(
            autodiscover_urls("Example.COM."),
            vec![
                "https://autoconfig.example.com/mail/config-v1.1.xml".to_owned(),
                "https://example.com/.well-known/autoconfig/mail/config-v1.1.xml".to_owned(),
            ]
        );
        assert!(autodiscover_urls("").is_empty());
    }

    #[test]
    fn domain_requires_dot() {
        assert_eq!(domain_of(" user@example.net "), Some("example.net".into()));
        assert_eq!(domain_of("user@localhost"), None);
        assert_eq!(domain_of("not-an-email"), None);
        assert_eq!(domain_of(""), None);
    }

    #[test]
    fn tag_with_type_matches_any_attribute_order() {
        let xml = r#"<a><incomingServer socketType="SSL" type="imap"><hostname>h</hostname></incomingServer></a>"#;
        assert_eq!(
            block_with_type(xml, "incomingServer", "imap").as_deref(),
            Some("<hostname>h</hostname>")
        );
        assert_eq!(block_with_type(xml, "incomingServer", "pop3"), None);
    }

    #[test]
    fn tag_boundary_not_confused_by_prefix() {
        // `incomingServerX` 不能被当作 `incomingServer`。
        let xml = "<incomingServerX type=\"imap\"><hostname>bad</hostname></incomingServerX>\
                   <incomingServer type=\"imap\"><hostname>good</hostname></incomingServer>";
        let block = block_with_type(xml, "incomingServer", "imap").expect("应跳过前缀相似标签");
        assert!(block.contains("good"));
        assert!(!block.contains("bad"));
    }

    /* ---------------- account/createJmap 参数校验 ---------------- */

    fn jmap_params(jmap_url: &str, username: &str, password: &str) -> Value {
        json!({
            "email": "user@example.test",
            "jmapUrl": jmap_url,
            "username": username,
            "password": password,
        })
    }

    #[test]
    fn jmap_args_accept_minimal_valid_shape() {
        let args = jmap_password_args(&jmap_params(
            " https://jmap.example.test/.well-known/jmap ",
            "user@example.test",
            "pw",
        ))
        .expect("合法参数应通过校验");
        assert_eq!(args.mail_protocol, MailProtocol::Jmap);
        assert_eq!(args.jmap_url, "https://jmap.example.test/.well-known/jmap");
        assert_eq!(args.email, "user@example.test");
        assert_eq!(args.username, "user@example.test");
        assert_eq!(args.password, "pw");
        assert!(args.display_name.is_none());
        // JMAP 无独立入站主机：保持空，core 只归一化 jmap_url。
        assert!(args.incoming_host.is_empty());
        assert_eq!(args.incoming_port, 0);
    }

    #[test]
    fn jmap_args_keep_optional_display_name() {
        let mut params = jmap_params(
            "https://jmap.example.test/.well-known/jmap",
            "user@example.test",
            "pw",
        );
        params["displayName"] = json!("测试用户");
        let args = jmap_password_args(&params).expect("displayName 可选但合法时应通过");
        assert_eq!(args.display_name.as_deref(), Some("测试用户"));
    }

    #[test]
    fn jmap_args_reject_empty_url() {
        // AddPasswordAccountArgs 没实现 Debug，错误路径用 .err() 断言。
        let error = jmap_password_args(&jmap_params("   ", "user@example.test", "pw"))
            .err()
            .expect("空 jmapUrl 应被拒绝");
        assert_eq!(error.code, -32602);
        assert!(error.message.contains("JMAP"), "{}", error.message);
    }

    #[test]
    fn jmap_args_reject_non_http_url() {
        for url in ["jmap.example.test/.well-known/jmap", "ftp://jmap.example.test"] {
            let error = jmap_password_args(&jmap_params(url, "user@example.test", "pw"))
                .err()
                .expect("非 http(s) 的 jmapUrl 应被拒绝");
            assert_eq!(error.code, -32602);
            assert!(error.message.contains("http"), "{}", error.message);
        }
    }

    #[test]
    fn jmap_args_reject_empty_username() {
        let error = jmap_password_args(&jmap_params(
            "https://jmap.example.test/.well-known/jmap",
            "  ",
            "pw",
        ))
        .err()
        .expect("空 username 应被拒绝");
        assert_eq!(error.code, -32602);
        assert!(error.message.contains("用户名"), "{}", error.message);
    }

    #[test]
    fn jmap_args_reject_empty_password() {
        let error = jmap_password_args(&jmap_params(
            "https://jmap.example.test/.well-known/jmap",
            "user@example.test",
            "",
        ))
        .err()
        .expect("空 password 应被拒绝");
        assert_eq!(error.code, -32602);
        assert!(error.message.contains("密码"), "{}", error.message);
    }

    #[test]
    fn jmap_args_reject_bad_email_first() {
        let mut params = jmap_params(
            "https://jmap.example.test/.well-known/jmap",
            "user@example.test",
            "pw",
        );
        params["email"] = json!("not-an-email");
        let error = jmap_password_args(&params)
            .err()
            .expect("缺 @ 的 email 应被拒绝");
        assert_eq!(error.code, -32602);
        assert!(error.message.contains("邮箱地址"), "{}", error.message);
    }
}

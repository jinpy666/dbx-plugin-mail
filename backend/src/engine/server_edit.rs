//! W6：连接设置对齐上游（服务器字段可编辑）。
//!
//! 上游 flectar 的设置对话框保存时把全部服务器字段重走
//! [`flectar_mail_core::Core::add_account_password`]：同邮箱再次提交即视为
//! 编辑——保留账户 id 与账户自己的代理、重新连接校验服务器。本模块承接
//! 两侧纯逻辑：
//!
//! - 创建透传（`account/add` / `account/createPop3` 的新可选参数）：枚举
//!   解析与归一（非法值报 -32602 并点名参数，不像 `imapSecurity` 那样静默
//!   回落默认）；
//! - `account/update` 服务器字段补丁：解析成 [`ServerPatch`]，再叠加在
//!   `AccountConfig` 现值上产出 [`AddPasswordAccountArgs`]（缺省键保留现值）。
//!
//! 密码语义（对齐 core 编辑路径）：
//! - `password` 缺省 → 从凭据槽 `engine:<id>:password` 回读现有密码
//!   （core 拒绝空密码）；传参则覆盖；
//! - `smtpPassword` 缺省 → 传 `None`，core 编辑路径自己回读已存的 SMTP
//!   独立密码（缺省 = 保留）；空串 = 清除（core 的 add 无清除语义，先删
//!   `Slot::SmtpPassword` 槽位再交 core；删除失败中止保存，删除成功而
//!   core 编辑失败时尽力回存旧值，不让凭据丢）；
//! - `receiveOnly: true` → SMTP 一侧清空（host=""、port=0），其余归一化
//!   由 core 完成（smtpUsername/SMTP 登录一并清掉）。
//!
//! core 编辑路径会保留账户的代理与服务器超时，本模块不碰这两项。

use flectar_mail_core::accounts::credentials::{CredentialStore, Slot};
use flectar_mail_core::models::{
    AccountConfig, AddPasswordAccountArgs, AuthKind, ConnectionSecurity, LoginMethod,
    MailConnectionSettings, MailProtocol, Provider,
};
use flectar_mail_core::net::proxy::AccountProxy;
use serde_json::Value;

use super::EngineHandle;
use crate::{param_str, RpcError};

fn core_error(context: &str, error: flectar_mail_core::error::CoreError) -> RpcError {
    RpcError::internal(format!("{context}：{error}"))
}

/* ---------------- 参数解析（创建与更新共用） ---------------- */

/// 登录方式：`automatic`/`plain`/`login`（`allow_none` 时再加 `none`，
/// 仅 SMTP 有「无登录」的语义）。
pub(crate) fn parse_login(value: &str, allow_none: bool) -> Option<LoginMethod> {
    match LoginMethod::parse(value) {
        Some(LoginMethod::None) if !allow_none => None,
        other => other,
    }
}

/// 连接安全方式：`tls`/`starttls`/`none`。
pub(crate) fn parse_security(value: &str) -> Option<ConnectionSecurity> {
    ConnectionSecurity::parse(value)
}

/// 登录方式参数：缺省/null/空白返回 `None`（未提供）；非法值报 -32602
/// 并点名参数。
pub(crate) fn login_param(
    params: &Value,
    key: &str,
    allow_none: bool,
) -> Result<Option<LoginMethod>, RpcError> {
    let Some(value) = params.get(key).filter(|value| !value.is_null()) else {
        return Ok(None);
    };
    let text = value
        .as_str()
        .ok_or_else(|| RpcError::invalid(format!("{key} 需要是字符串")))?
        .trim();
    if text.is_empty() {
        return Ok(None);
    }
    match parse_login(text, allow_none) {
        Some(login) => Ok(Some(login)),
        None => Err(RpcError::invalid(format!(
            "{key} 只支持 {}",
            if allow_none {
                "automatic/plain/login/none"
            } else {
                "automatic/plain/login"
            }
        ))),
    }
}

/// 安全方式参数：缺省/null/空白返回 `None`；非法值报 -32602 并点名参数。
pub(crate) fn security_param(
    params: &Value,
    key: &str,
) -> Result<Option<ConnectionSecurity>, RpcError> {
    let Some(value) = params.get(key).filter(|value| !value.is_null()) else {
        return Ok(None);
    };
    let text = value
        .as_str()
        .ok_or_else(|| RpcError::invalid(format!("{key} 需要是字符串")))?
        .trim();
    if text.is_empty() {
        return Ok(None);
    }
    parse_security(text)
        .map(Some)
        .ok_or_else(|| RpcError::invalid(format!("{key} 只支持 tls/starttls/none")))
}

/// 字符串参数：缺省/null 返回 `None`；非字符串报 -32602。
fn opt_string(params: &Value, key: &str) -> Result<Option<String>, RpcError> {
    match params.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(value) => value
            .as_str()
            .map(|text| Some(text.to_string()))
            .ok_or_else(|| RpcError::invalid(format!("{key} 需要是字符串"))),
    }
}

/// 端口参数：1-65535 之外的值报 -32602。
fn opt_port(params: &Value, key: &str) -> Result<Option<u16>, RpcError> {
    match params.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(value) => {
            let invalid = || RpcError::invalid(format!("{key} 需要是 1-65535 之间的整数"));
            let port = value.as_u64().ok_or_else(invalid)?;
            let port = u16::try_from(port)
                .ok()
                .filter(|port| *port >= 1)
                .ok_or_else(invalid)?;
            Ok(Some(port))
        }
    }
}

/// 布尔参数（三态）：缺省/null 返回 `None`；非布尔报 -32602。
fn opt_bool(params: &Value, key: &str) -> Result<Option<bool>, RpcError> {
    match params.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(value) => value
            .as_bool()
            .map(Some)
            .ok_or_else(|| RpcError::invalid(format!("{key} 需要是布尔值"))),
    }
}

/// 布尔参数（两态，创建路径用）：缺省视为 false；非布尔报 -32602。
pub(crate) fn bool_param(params: &Value, key: &str) -> Result<bool, RpcError> {
    opt_bool(params, key).map(|value| value.unwrap_or(false))
}

/// 创建路径的端口参数（W9-K6）：JSON 整数 1-65535；缺省/null 用 fallback；
/// 越界或类型不对（字符串、小数、负数）报 -32602 点名参数——不再像
/// `param_int().clamp()` 那样把 0/65536/-1/"993" 静默钳制或替换成默认值。
pub(crate) fn port_param(params: &Value, key: &str, fallback: u16) -> Result<u16, RpcError> {
    match params.get(key) {
        None | Some(Value::Null) => Ok(fallback),
        Some(value) => {
            let invalid = || RpcError::invalid(format!("{key} 需要是 1-65535 之间的整数"));
            let port = value.as_u64().ok_or_else(invalid)?;
            u16::try_from(port)
                .ok()
                .filter(|port| *port >= 1)
                .ok_or_else(invalid)
        }
    }
}

/* ---------------- 创建路径的小助手 ---------------- */

/// 口令类参数（创建路径的 `smtpPassword`）：空白视为未提供。
pub(crate) fn secret_param(params: &Value, key: &str) -> Option<String> {
    let value = param_str(params, key);
    (!value.trim().is_empty()).then_some(value)
}

/// SMTP 独立用户名（创建路径）：trim 后非空才有值。
pub(crate) fn smtp_username_param(params: &Value) -> Result<Option<String>, RpcError> {
    match params.get("smtpUsername") {
        None | Some(Value::Null) => Ok(None),
        Some(value) => {
            let text = value
                .as_str()
                .ok_or_else(|| RpcError::invalid("smtpUsername 需要是字符串"))?
                .trim();
            Ok((!text.is_empty()).then(|| text.to_string()))
        }
    }
}

/// 自签名证书 PEM（创建路径）：trim 后透传（空串保持空串，core 会校验）。
pub(crate) fn trusted_certificate_param(params: &Value) -> Result<String, RpcError> {
    match params.get("trustedCertificatePem") {
        None | Some(Value::Null) => Ok(String::new()),
        Some(value) => value
            .as_str()
            .map(|text| text.trim().to_string())
            .ok_or_else(|| RpcError::invalid("trustedCertificatePem 需要是字符串")),
    }
}

/* ---------------- account/update 的服务器字段补丁 ---------------- */

/// `account/update` 的服务器字段补丁。任一键出现即走「编辑」路径；
/// `None` 键保留账户现值。`smtp_username` 例外：`Some("")` 表示清除。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ServerPatch {
    pub username: Option<String>,
    pub incoming_host: Option<String>,
    pub incoming_port: Option<u16>,
    pub incoming_security: Option<ConnectionSecurity>,
    pub incoming_login: Option<LoginMethod>,
    pub smtp_host: Option<String>,
    pub smtp_port: Option<u16>,
    pub smtp_security: Option<ConnectionSecurity>,
    pub smtp_login: Option<LoginMethod>,
    /// Some("") = 清除独立 SMTP 用户名；Some(非空) = 覆盖；None = 保留。
    pub smtp_username: Option<String>,
    /// Some(非空) = 新密码；Some(空) = 清除（调用方先删槽位）；None = 保留。
    pub smtp_password: Option<String>,
    pub trusted_certificate_pem: Option<String>,
    pub receive_only: Option<bool>,
    pub password: Option<String>,
}

/// 出现任一键即视为服务器字段编辑（null 不算）。
const SERVER_KEYS: [&str; 14] = [
    "username",
    "incomingHost",
    "incomingPort",
    "incomingSecurity",
    "incomingLogin",
    "smtpHost",
    "smtpPort",
    "smtpSecurity",
    "smtpLogin",
    "smtpUsername",
    "smtpPassword",
    "trustedCertificatePem",
    "receiveOnly",
    "password",
];

/// 解析 `account/update` 参数里的服务器字段。没有任何服务器字段时返回
/// `None`（保持既有「只改展示项」的行为，不进入编辑路径）。
pub(crate) fn parse_server_patch(params: &Value) -> Result<Option<ServerPatch>, RpcError> {
    let present = SERVER_KEYS
        .iter()
        .any(|key| params.get(key).is_some_and(|value| !value.is_null()));
    if !present {
        return Ok(None);
    }
    Ok(Some(ServerPatch {
        username: opt_string(params, "username")?.map(|value| value.trim().to_string()),
        incoming_host: opt_string(params, "incomingHost")?.map(|value| value.trim().to_string()),
        incoming_port: opt_port(params, "incomingPort")?,
        incoming_security: security_param(params, "incomingSecurity")?,
        incoming_login: login_param(params, "incomingLogin", false)?,
        smtp_host: opt_string(params, "smtpHost")?.map(|value| value.trim().to_string()),
        smtp_port: opt_port(params, "smtpPort")?,
        smtp_security: security_param(params, "smtpSecurity")?,
        smtp_login: login_param(params, "smtpLogin", true)?,
        smtp_username: opt_string(params, "smtpUsername")?.map(|value| value.trim().to_string()),
        smtp_password: opt_string(params, "smtpPassword")?,
        trusted_certificate_pem: opt_string(params, "trustedCertificatePem")?
            .map(|value| value.trim().to_string()),
        receive_only: opt_bool(params, "receiveOnly")?,
        password: opt_string(params, "password")?,
    }))
}

/// 叠加：补丁缺省的键保留 `config` 现值，产出 core 编辑入口要的完整参数。
/// 账户代理与服务器超时由 core 的编辑路径自己保留（这里给占位/现值）。
pub(crate) fn overlay(
    patch: &ServerPatch,
    config: &AccountConfig,
    password: String,
    smtp_password: Option<String>,
) -> AddPasswordAccountArgs {
    let connection = &config.settings.connection;
    // 只收不发：SMTP 一侧清空，core 会把端口归零并清掉 SMTP 登录（#252）。
    let (smtp_host, smtp_port) = if patch.receive_only == Some(true) {
        (String::new(), 0)
    } else {
        (
            patch
                .smtp_host
                .clone()
                .unwrap_or_else(|| config.smtp_host.clone()),
            patch.smtp_port.unwrap_or(config.smtp_port),
        )
    };
    let smtp_username = match &patch.smtp_username {
        // 显式空串 = 清除独立 SMTP 用户名（core 随即清掉 SMTP 密码）。
        Some(value) => (!value.is_empty()).then(|| value.clone()),
        None => connection.smtp_username.clone(),
    };
    AddPasswordAccountArgs {
        email: config.email.clone(),
        display_name: config.display_name.clone(),
        username: patch
            .username
            .clone()
            .unwrap_or_else(|| config.username.clone()),
        password,
        mail_protocol: config.mail_protocol,
        jmap_url: config.jmap_url.clone(),
        incoming_host: patch
            .incoming_host
            .clone()
            .unwrap_or_else(|| config.incoming_host.clone()),
        incoming_port: patch.incoming_port.unwrap_or(config.incoming_port),
        smtp_host,
        smtp_port,
        smtp_password,
        connection: MailConnectionSettings {
            incoming_security: patch
                .incoming_security
                .unwrap_or(connection.incoming_security),
            smtp_security: patch.smtp_security.unwrap_or(connection.smtp_security),
            trusted_certificate_pem: patch
                .trusted_certificate_pem
                .clone()
                .unwrap_or_else(|| connection.trusted_certificate_pem.clone()),
            // 编辑路径由 core 保留账户自己的代理；这里给默认值占位。
            proxy: AccountProxy::App,
            incoming_login: patch.incoming_login.unwrap_or(connection.incoming_login),
            smtp_login: patch.smtp_login.unwrap_or(connection.smtp_login),
            smtp_username,
            server_timeout_secs: connection.server_timeout_secs,
        },
    }
}

/// `account/update` 的服务器字段编辑：叠加补丁后走 core 的
/// `add_account_password`（同邮箱 = 编辑：保留 id 与账户代理，重新连接
/// W9-K3：关闭「仅收信」需要落点 SMTP 服务器非空。`receiveOnly:false` 且
/// 结果 smtp host 为空（现值就没有，补丁也没给）→ -32602；host 非空时
/// 正常放行（core 会按补丁字段重设端口/登录）。
fn ensure_receive_only_closeable(
    patch: &ServerPatch,
    config: &AccountConfig,
) -> Result<(), RpcError> {
    if patch.receive_only != Some(false) {
        return Ok(());
    }
    let smtp_host = patch
        .smtp_host
        .as_deref()
        .map(str::trim)
        .unwrap_or_else(|| config.smtp_host.trim());
    if smtp_host.is_empty() {
        return Err(RpcError::invalid(
            "需要填写 SMTP 服务器与端口才能关闭「仅收信」",
        ));
    }
    Ok(())
}

/// 校验服务器——上游设置对话框保存就是这个行为）。成功后调用方继续套用
/// 展示项映射（displayName/color/间隔/范围/签名），单次调用可两者混改。
pub(crate) async fn apply_server_edit(
    handle: &EngineHandle,
    id: i64,
    patch: &ServerPatch,
) -> Result<(), RpcError> {
    let core = handle.core();
    let config = core
        .list_account_configs()
        .await
        .map_err(|error| core_error("读取账户失败", error))?
        .into_iter()
        .find(|config| config.id == id)
        .ok_or_else(|| RpcError::internal("账户不存在"))?;
    if config.mail_protocol == MailProtocol::Local {
        return Err(RpcError::invalid("本地邮件保存在本机，没有服务器设置可编辑"));
    }
    // OAuth/Graph 账户的凭据由授权流管理；编辑路径只对密码账户有意义
    // （换凭据请重新授权 account/oauthBegin）。
    if config.provider != Provider::Generic || config.auth_kind == AuthKind::Oauth2 {
        return Err(RpcError::invalid(
            "该账户走 OAuth 授权登录，服务器设置由授权流管理；如需更换凭据请重新授权",
        ));
    }
    // W9-K3：关闭「仅收信」时 SMTP 一侧必须有服务器。core 由「SMTP host
    // 为空」推导仅收信（#252），host 空时 receiveOnly:false 会静默无效
    // （账户保持只收不发）；与前端 F13 的行内校验同一文案，显式拒绝。
    ensure_receive_only_closeable(patch, &config)?;
    // 主密码：优先参数；缺省回读已存凭据（core 拒绝空密码）。
    let password = match &patch.password {
        Some(password) if !password.trim().is_empty() => password.clone(),
        Some(_) => return Err(RpcError::invalid("password 不能为空")),
        None => handle.credentials().load(id, Slot::Password).map_err(|_| {
            RpcError::invalid("需要密码：请在「服务器设置」的「修改密码」中填入当前密码后保存")
        })?,
    };
    // SMTP 独立密码：缺省传 None，core 编辑路径回读已存值（保留）；
    // 空串 = 清除（core 的 add 无清除语义）。清除必须先删槽位再交 core：
    // 槽位还在时 core 会把旧密码回读出来重新签入，「清空」就不成立。
    // 删除失败要中止整个保存（旧密码残留会让这次保存静默失真）；删除成功
    // 但 core 编辑失败时，密码已不可恢复——尽力回存旧值再报错，避免凭据
    // 丢失（W8-B5 / AR-3）。
    let mut cleared_smtp_password: Option<String> = None;
    let smtp_password = match &patch.smtp_password {
        Some(value) if value.trim().is_empty() => {
            // 读取失败不静默：拿不到旧值就无法在 core 编辑失败后回存，与
            // 「删除失败中止保存」同一保护语义（W8 复审 nit）。
            cleared_smtp_password = Some(
                handle
                    .credentials()
                    .load(id, Slot::SmtpPassword)
                    .map_err(|error| RpcError::internal(format!("读取 SMTP 独立密码失败：{error}")))?,
            );
            handle
                .credentials()
                .delete(id, Slot::SmtpPassword)
                .map_err(|error| RpcError::internal(format!("清除 SMTP 独立密码失败：{error}")))?;
            None
        }
        Some(value) => Some(value.clone()),
        None => None,
    };
    let args = overlay(patch, &config, password, smtp_password);
    if let Err(error) = core.add_account_password(args).await {
        if let Some(stored) = &cleared_smtp_password {
            if let Err(restore_error) = handle.credentials().store(id, Slot::SmtpPassword, stored) {
                eprintln!(
                    "[dbx-mail] 保存失败后回存 SMTP 独立密码失败（凭据可能丢失）：{restore_error}"
                );
                // 回存也失败 = 凭据真丢了，错误文案必须让用户知道要重填。
                return Err(super::add_error(
                    "保存服务器设置失败（且 SMTP 独立密码未能恢复，需重新填写）",
                    error,
                ));
            }
        }
        // W9-K4：登录后校验被掐断给专门话术，其余保持原形状。
        return Err(super::add_error("保存服务器设置失败", error));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// 用 serde 字段默认值构造 IMAP 配置（`AccountSettings` 没有 Default，
    /// `connection` 是必填项，其余键走 serde default）。
    fn imap_config() -> AccountConfig {
        let settings: flectar_mail_core::models::AccountSettings = serde_json::from_value(json!({
            "connection": {
                "incomingSecurity": "tls",
                "smtpSecurity": "starttls",
                "incomingLogin": "automatic",
                "smtpLogin": "login",
                "smtpUsername": "smtp-user",
                "trustedCertificatePem": "old-cert"
            }
        }))
        .expect("默认账户设置应可反序列化");
        AccountConfig {
            id: 7,
            email: "user@example.test".into(),
            display_name: Some("User".into()),
            name: None,
            avatar_url: None,
            provider: Provider::Generic,
            auth_kind: AuthKind::Password,
            mail_protocol: MailProtocol::Imap,
            username: "user@example.test".into(),
            jmap_url: String::new(),
            jmap_account_id: None,
            incoming_host: "imap.example.test".into(),
            incoming_port: 993,
            smtp_host: "smtp.example.test".into(),
            smtp_port: 587,
            settings,
        }
    }

    fn patch_from(params: Value) -> ServerPatch {
        parse_server_patch(&params).expect("参数应可解析").expect("应有补丁")
    }

    /// W9-K6：创建路径端口严格校验——越界/类型错报 -32602 点名参数，
    /// 合法值与缺省行为不变。
    #[test]
    fn port_param_is_strict() {
        let params = |value: Value| json!({ "port": value });
        assert_eq!(port_param(&params(json!(993)), "port", 995).unwrap(), 993);
        assert_eq!(port_param(&params(json!(1)), "port", 995).unwrap(), 1);
        assert_eq!(port_param(&params(json!(65535)), "port", 995).unwrap(), 65535);
        // 缺省与显式 null 用默认值（与旧行为一致）。
        assert_eq!(port_param(&json!({}), "port", 995).unwrap(), 995);
        assert_eq!(port_param(&json!({ "port": null }), "port", 995).unwrap(), 995);
        // 越界：点名参数报错，不静默钳制。
        for bad in [json!(0), json!(65536), json!(-1), json!("993"), json!(1.5), json!(true)] {
            let error = port_param(&params(bad.clone()), "port", 995)
                .expect_err("越界/类型错应报错");
            assert!(error.message.contains("port"), "{}", error.message);
            assert!(error.message.contains("1-65535"), "{}", error.message);
        }
    }

    #[test]
    fn no_server_keys_keeps_legacy_path() {
        // 只带展示项：与旧行为一致，不进入编辑路径。
        assert!(parse_server_patch(&json!({ "id": 1, "displayName": "x" })).unwrap().is_none());
        assert!(parse_server_patch(&json!({ "id": 1 })).unwrap().is_none());
    }

    #[test]
    fn every_server_key_triggers_edit_path() {
        // 各键的合法样本：任一键出现即触发编辑路径。
        let samples: [(&str, Value); 14] = [
            ("username", json!("user")),
            ("incomingHost", json!("imap.example.test")),
            ("incomingPort", json!(993)),
            ("incomingSecurity", json!("tls")),
            ("incomingLogin", json!("plain")),
            ("smtpHost", json!("smtp.example.test")),
            ("smtpPort", json!(587)),
            ("smtpSecurity", json!("starttls")),
            ("smtpLogin", json!("none")),
            ("smtpUsername", json!("smtp-user")),
            ("smtpPassword", json!("pw")),
            ("trustedCertificatePem", json!("cert")),
            ("receiveOnly", json!(true)),
            ("password", json!("pw")),
        ];
        for (key, value) in samples {
            assert!(
                parse_server_patch(&json!({ "id": 1, key: value }))
                    .unwrap()
                    .is_some(),
                "{key} 应触发编辑路径"
            );
        }
        // null 视为未提供。
        assert!(parse_server_patch(&json!({ "id": 1, "smtpHost": null })).unwrap().is_none());
    }

    #[test]
    fn login_parsing_and_errors() {
        assert_eq!(parse_login("automatic", false), Some(LoginMethod::Automatic));
        assert_eq!(parse_login("login", false), Some(LoginMethod::Login));
        assert_eq!(parse_login("plain", false), Some(LoginMethod::Plain));
        // 入站登录没有「无登录」。
        assert_eq!(parse_login("none", false), None);
        assert_eq!(parse_login("none", true), Some(LoginMethod::None));
        assert_eq!(parse_login("bogus", true), None);

        let error = parse_server_patch(&json!({ "incomingLogin": "bogus" }))
            .expect_err("非法入站登录应报错");
        assert_eq!(error.code, -32602);
        assert!(error.message.contains("incomingLogin"), "{}", error.message);
        let error = parse_server_patch(&json!({ "smtpLogin": "bogus" })).expect_err("非法 SMTP 登录应报错");
        assert_eq!(error.code, -32602);
        assert!(error.message.contains("smtpLogin"), "{}", error.message);
        // smtpLogin 接受 none；入站登录拒绝 none。
        assert_eq!(
            patch_from(json!({ "smtpLogin": "none" })).smtp_login,
            Some(LoginMethod::None)
        );
        let error = parse_server_patch(&json!({ "incomingLogin": "none" })).expect_err("入站 none 应报错");
        assert!(error.message.contains("incomingLogin"), "{}", error.message);
    }

    #[test]
    fn security_parsing_and_errors() {
        assert_eq!(
            patch_from(json!({ "incomingSecurity": "starttls" })).incoming_security,
            Some(ConnectionSecurity::Starttls)
        );
        assert_eq!(
            patch_from(json!({ "smtpSecurity": "none" })).smtp_security,
            Some(ConnectionSecurity::None)
        );
        let error = parse_server_patch(&json!({ "incomingSecurity": "bogus" }))
            .expect_err("非法安全方式应报错");
        assert_eq!(error.code, -32602);
        assert!(error.message.contains("incomingSecurity"), "{}", error.message);
    }

    #[test]
    fn port_bounds_and_types() {
        assert_eq!(patch_from(json!({ "incomingPort": 1 })).incoming_port, Some(1));
        assert_eq!(patch_from(json!({ "smtpPort": 65535 })).smtp_port, Some(65535));
        for bad in [0, 65536, -1] {
            let error = parse_server_patch(&json!({ "incomingPort": bad }))
                .expect_err("越界端口应报错");
            assert_eq!(error.code, -32602);
            assert!(error.message.contains("incomingPort"), "{}", error.message);
        }
        let error = parse_server_patch(&json!({ "smtpPort": "587" })).expect_err("字符串端口应报错");
        assert!(error.message.contains("smtpPort"), "{}", error.message);
        let error = parse_server_patch(&json!({ "receiveOnly": "yes" })).expect_err("字符串布尔应报错");
        assert!(error.message.contains("receiveOnly"), "{}", error.message);
    }

    #[test]
    fn overlay_defaults_preserved_when_params_absent() {
        let config = imap_config();
        let patch = patch_from(json!({ "password": "pw" }));
        let args = overlay(&patch, &config, "pw".into(), None);
        assert_eq!(args.email, "user@example.test");
        assert_eq!(args.username, "user@example.test");
        assert_eq!(args.incoming_host, "imap.example.test");
        assert_eq!(args.incoming_port, 993);
        assert_eq!(args.smtp_host, "smtp.example.test");
        assert_eq!(args.smtp_port, 587);
        assert_eq!(args.connection.incoming_security, ConnectionSecurity::Tls);
        assert_eq!(args.connection.smtp_security, ConnectionSecurity::Starttls);
        assert_eq!(args.connection.incoming_login, LoginMethod::Automatic);
        assert_eq!(args.connection.smtp_login, LoginMethod::Login);
        assert_eq!(args.connection.smtp_username.as_deref(), Some("smtp-user"));
        assert_eq!(args.connection.trusted_certificate_pem, "old-cert");
    }

    #[test]
    fn overlay_overrides_present_params() {
        let config = imap_config();
        let patch = patch_from(json!({
            "username": "other@example.test",
            "incomingHost": " imap2.example.test ",
            "incomingPort": 143,
            "incomingSecurity": "starttls",
            "incomingLogin": "plain",
            "smtpHost": "smtp2.example.test",
            "smtpPort": 465,
            "smtpSecurity": "tls",
            "smtpLogin": "automatic",
            "trustedCertificatePem": "  new-cert  ",
        }));
        let args = overlay(&patch, &config, "pw".into(), Some("smtp-pw".into()));
        assert_eq!(args.username, "other@example.test");
        assert_eq!(args.incoming_host, "imap2.example.test");
        assert_eq!(args.incoming_port, 143);
        assert_eq!(args.connection.incoming_security, ConnectionSecurity::Starttls);
        assert_eq!(args.connection.incoming_login, LoginMethod::Plain);
        assert_eq!(args.smtp_host, "smtp2.example.test");
        assert_eq!(args.smtp_port, 465);
        assert_eq!(args.connection.smtp_security, ConnectionSecurity::Tls);
        assert_eq!(args.connection.smtp_login, LoginMethod::Automatic);
        assert_eq!(args.connection.trusted_certificate_pem, "new-cert");
        assert_eq!(args.smtp_password.as_deref(), Some("smtp-pw"));
    }

    #[test]
    fn overlay_receive_only_forces_empty_smtp() {
        let config = imap_config();
        let patch = patch_from(json!({ "receiveOnly": true }));
        let args = overlay(&patch, &config, "pw".into(), None);
        assert_eq!(args.smtp_host, "");
        assert_eq!(args.smtp_port, 0);
        // receiveOnly=false 不动现值；缺省也不动。
        let patch = patch_from(json!({ "receiveOnly": false }));
        let args = overlay(&patch, &config, "pw".into(), None);
        assert_eq!(args.smtp_host, "smtp.example.test");
        assert_eq!(args.smtp_port, 587);
    }

    /// W9-K3：关闭「仅收信」必须有 SMTP 服务器——现值没有、补丁也没给时
    /// 拒绝（否则 core 按「SMTP host 为空」推导仅收信，开关静默无效）。
    #[test]
    fn receive_only_off_requires_a_smtp_host() {
        let config = imap_config();
        // 现值有 smtp host：关闭照常放行。
        assert!(ensure_receive_only_closeable(&patch_from(json!({ "receiveOnly": false })), &config).is_ok());
        // 现值有 host，补丁显式换新 host：放行。
        assert!(ensure_receive_only_closeable(
            &patch_from(json!({ "receiveOnly": false, "smtpHost": "smtp2.example.test" })),
            &config
        )
        .is_ok());
        // 现值空（仅收信账户）：不带 host 关闭 → 拒绝。
        let mut receive_only_config = imap_config();
        receive_only_config.smtp_host = String::new();
        receive_only_config.smtp_port = 0;
        let error =
            ensure_receive_only_closeable(&patch_from(json!({ "receiveOnly": false })), &receive_only_config)
                .expect_err("host 为空时应拒绝关闭仅收信");
        assert!(error.message.contains("需要填写 SMTP 服务器与端口"), "{}", error.message);
        // 空白 host 同样拒绝；补丁给了非空 host 则放行。
        assert!(ensure_receive_only_closeable(
            &patch_from(json!({ "receiveOnly": false, "smtpHost": "  " })),
            &receive_only_config
        )
        .is_err());
        assert!(ensure_receive_only_closeable(
            &patch_from(json!({ "receiveOnly": false, "smtpHost": " smtp.example.test " })),
            &receive_only_config
        )
        .is_ok());
    }

    #[test]
    fn overlay_smtp_username_semantics() {
        let config = imap_config();
        // 缺省保留现值；空串清除；非空覆盖。
        let patch = patch_from(json!({ "password": "pw" }));
        let args = overlay(&patch, &config, "pw".into(), None);
        assert_eq!(args.connection.smtp_username.as_deref(), Some("smtp-user"));
        let patch = patch_from(json!({ "smtpUsername": "" }));
        let args = overlay(&patch, &config, "pw".into(), None);
        assert_eq!(args.connection.smtp_username, None);
        let patch = patch_from(json!({ "smtpUsername": " relay-user " }));
        let args = overlay(&patch, &config, "pw".into(), None);
        assert_eq!(args.connection.smtp_username.as_deref(), Some("relay-user"));
    }

    /// W8-B5（AR-3）：清除 SMTP 独立密码要先删槽位；core 编辑失败时旧值
    /// 必须回存，不能白删。用 127.0.0.1:1（立刻拒连）让 core 编辑稳定失败。
    #[test]
    fn smtp_password_clear_restores_slot_when_edit_fails() {
        let dir = crate::engine::write::temp_dir("server-edit-clear");
        let app = crate::engine::write::test_app(&dir);
        let handle = app
            .engine
            .lock()
            .unwrap()
            .clone()
            .expect("flectar 引擎应已启动");
        let core = handle.core();

        let settings: flectar_mail_core::models::AccountSettings = serde_json::from_value(json!({
            "connection": {
                "incomingSecurity": "tls",
                "smtpSecurity": "none",
                "incomingLogin": "automatic",
                "smtpLogin": "plain",
                "smtpUsername": "smtp-user",
            }
        }))
        .expect("settings 应可解析");
        let portable = flectar_mail_core::models::PortableAccountConfig::from(&AccountConfig {
            id: 0,
            email: "clear@example.test".into(),
            display_name: Some("Clear".into()),
            name: None,
            avatar_url: None,
            provider: Provider::Generic,
            auth_kind: AuthKind::Password,
            mail_protocol: MailProtocol::Imap,
            username: "clear@example.test".into(),
            jmap_url: String::new(),
            jmap_account_id: None,
            incoming_host: "127.0.0.1".into(),
            incoming_port: 1,
            smtp_host: "127.0.0.1".into(),
            smtp_port: 1,
            settings,
        });
        let imported = app
            .rt
            .block_on(core.import_account_configs(vec![portable]))
            .expect("离线导入应成功");
        assert_eq!(imported, 1);
        let id = app
            .rt
            .block_on(core.list_account_configs())
            .expect("应能读到账户配置")[0]
            .id;

        let credentials = handle.credentials();
        credentials.store(id, Slot::Password, "main-pass").unwrap();
        credentials
            .store(id, Slot::SmtpPassword, "old-smtp-pass")
            .unwrap();

        // 清除 smtpPassword：core 重连 127.0.0.1:1 失败 → 保存报错，但已删
        // 的槽位要回存。
        let patch = patch_from(json!({ "id": id, "smtpPassword": "" }));
        let outcome = app.rt.block_on(apply_server_edit(&handle, id, &patch));
        assert!(outcome.is_err(), "拒连主机的编辑应失败");
        assert_eq!(
            credentials.load(id, Slot::SmtpPassword).unwrap(),
            "old-smtp-pass",
            "编辑失败后旧 SMTP 密码应已回存"
        );
    }
}

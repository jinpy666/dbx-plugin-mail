//! B6：账户网络与文件夹角色。
//!
//! - `account/folderRoles` / `account/folderRoleSet`：core
//!   `account_folder_roles` / `set_account_folder_role`（IMAP 账户的
//!   Sent/Drafts/Trash/Spam/Archive 特殊文件夹映射，`CHOOSABLE_ROLES` 全集）。
//! - `account/network` / `account/networkSet` / `account/networkCheck`：
//!   core `account_network` / `set_account_network` /
//!   `set_account_server_timeout` / `check_network`（代理形状直接用 core 的
//!   serde：`{"use":"app"}` / `{"use":"direct"}` / `{"use":"own",…}`）。
//!
//! 说明：文件夹角色映射实现放在本文件而不新建 `engine/folder_roles.rs`——
//! `engine/mod.rs` 的模块表不归本批次所有（并行批次纪律），角色与网络同属
//! 「账户深度」设置域。

use std::sync::Arc;

use flectar_mail_core::models::MailProtocol;
use flectar_mail_core::net::proxy::AccountProxy;
use flectar_mail_core::ProxyPassword;
use serde_json::{json, Value};

use super::EngineHandle;
use crate::{param_int, param_str, App, RpcError, RpcResult};

fn core_error(context: &str, error: flectar_mail_core::error::CoreError) -> RpcError {
    RpcError::internal(format!("{context}：{error}"))
}

/// 账户的连接设置视图：代理 + 服务器超时（`account/network` 的 `settings`）。
fn account_network_view(
    proxy: &AccountProxy,
    password_saved: bool,
    timeout_secs: Option<u32>,
) -> Value {
    json!({
        "proxy": proxy,
        "passwordSaved": password_saved,
        "serverTimeoutSeconds": timeout_secs,
    })
}

/// 服务器超时的可选值，与 core `net::timeouts::CHOICES` 一致；30 / null 都
/// 表示恢复标准值 30。
const TIMEOUT_CHOICES: [u64; 4] = [30, 60, 120, 300];

/// 文件夹角色的完整列表：`items` 是每个文件夹一行（含它当前承担的角色，
/// 反查自手工选择），`roles` 是可选角色的选择状态，`options` 是全部候选
/// 文件夹。Inbox 由 core 保留自身角色，不参与选择。
pub fn folder_roles(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let account_id = param_int(params, "accountId", 0);
    if account_id <= 0 {
        return Err(RpcError::invalid("缺少 accountId"));
    }
    let core = handle.core();
    let roles = app
        .rt
        .block_on(core.account_folder_roles(account_id))
        .map_err(|error| core_error("读取文件夹角色失败", error))?;

    // 反查：folder_id → 手工选中的角色（一个文件夹只承担一个角色）。
    let mut by_folder: Vec<(i64, &str)> = Vec::new();
    for choice in &roles.roles {
        if let Some(folder_id) = choice.chosen {
            by_folder.push((folder_id, &choice.role));
        }
    }
    let item_role = |folder_id: i64| -> Option<&str> {
        by_folder
            .iter()
            .find(|(id, _)| *id == folder_id)
            .map(|(_, role)| *role)
    };
    let items: Vec<Value> = roles
        .folders
        .iter()
        .map(|folder| {
            json!({
                "mailboxId": folder.id,
                "name": folder.names.join("/"),
                "role": item_role(folder.id),
            })
        })
        .collect();
    let role_items: Vec<Value> = roles
        .roles
        .iter()
        .map(|choice| {
            json!({
                "role": choice.role,
                "mailboxId": choice.chosen,
                "chosenMailboxId": choice.chosen,
                "suggestedMailboxId": choice.suggested,
            })
        })
        .collect();
    let options: Vec<Value> = roles
        .folders
        .iter()
        .map(|folder| json!({ "mailboxId": folder.id, "name": folder.names.join("/") }))
        .collect();
    Ok(json!({ "items": items, "roles": role_items, "options": options }))
}

/// 给角色指定文件夹（`{mailboxId, role}`；也接受显式 `{accountId}` 免去反查）。
/// `mailboxId` 为 null 表示恢复服务器建议（core 传 None）。
pub fn folder_role_set(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let role = param_str(params, "role");
    if role.is_empty() {
        return Err(RpcError::invalid("缺少 role"));
    }
    let core = handle.core();
    let mailbox_id = params.get("mailboxId").and_then(Value::as_i64);
    let account_id = match params.get("accountId").and_then(Value::as_i64) {
        Some(id) if id > 0 => id,
        _ => {
            let mailbox_id =
                mailbox_id.ok_or_else(|| RpcError::invalid("缺少 accountId 或 mailboxId"))?;
            let folders = app
                .rt
                .block_on(core.list_folders(None))
                .map_err(|error| core_error("查找文件夹失败", error))?;
            folders
                .iter()
                .find(|folder| folder.id == mailbox_id)
                .map(|folder| folder.account_id)
                .ok_or_else(|| RpcError::invalid(format!("文件夹 {mailbox_id} 不存在")))?
        }
    };
    app.rt
        .block_on(core.set_account_folder_role(account_id, role.clone(), mailbox_id))
        .map_err(|error| core_error("设置文件夹角色失败", error))?;
    Ok(json!({ "ok": true, "accountId": account_id, "role": role, "mailboxId": mailbox_id }))
}

/// 一个账户的代理与超时。超时来自账户连接设置（`serverTimeoutSeconds`，
/// core `CHOICES` = 30/60/120/300，null 表示用标准值 30）。
pub fn account_network(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let account_id = param_int(params, "accountId", 0);
    if account_id <= 0 {
        return Err(RpcError::invalid("缺少 accountId"));
    }
    let core = handle.core();
    let (network, timeout) = read_network(app, core, account_id)?;
    Ok(json!({ "settings": account_network_view(&network.proxy, network.password_saved, timeout) }))
}

/// 读账户代理 + 超时（`account/network` 与保存后的回读共用）。
fn read_network(
    app: &Arc<App>,
    core: &flectar_mail_core::Core,
    account_id: i64,
) -> Result<(flectar_mail_core::AccountNetwork, Option<u32>), RpcError> {
    let (network, configs) = app.rt.block_on(async {
        let network = core
            .account_network(account_id)
            .await
            .map_err(|error| core_error("读取网络设置失败", error))?;
        let configs = core.list_account_configs().await.unwrap_or_default();
        Ok::<_, RpcError>((network, configs))
    })?;
    let timeout = configs
        .iter()
        .find(|config| config.id == account_id)
        .and_then(|config| config.settings.connection.server_timeout_secs);
    Ok((network, timeout))
}

/// 保存一个账户的代理与/或超时。`settings.proxy` 缺省不改；密码指令取
/// 顶层 `password`（前端 v2 形状），旧版客户端的 `settings.password` 兼容
/// ——缺省保持已存密码（Keep），字符串为改写（Set），null / 空串为清除
/// （Remove）。只有密码指令、没有代理补丁时也照常保存（带当前代理值重放）。
/// `settings.serverTimeoutSeconds` ∈ {30, 60, 120, 300} 或 null（标准）。
pub fn account_network_set(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let account_id = param_int(params, "accountId", 0);
    if account_id <= 0 {
        return Err(RpcError::invalid("缺少 accountId"));
    }
    let settings = params.get("settings").filter(|value| value.is_object());
    // 密码指令：顶层 `password` 优先，`settings.password` 为旧版兼容；
    // 顶层显式 null 也算指令（清除），不会回落到 settings。
    let password = password_directive(
        params
            .get("password")
            .or_else(|| settings.and_then(|value| value.get("password"))),
    )?;
    if settings.is_none() && password.is_none() {
        return Err(RpcError::invalid("缺少 settings"));
    }
    let settings = settings.unwrap_or(&Value::Null);
    let core = handle.core();

    if let Some(value) = settings.get("serverTimeoutSeconds") {
        let seconds = if value.is_null() {
            30
        } else {
            value
                .as_u64()
                .filter(|seconds| TIMEOUT_CHOICES.contains(seconds))
                .ok_or_else(|| RpcError::invalid("serverTimeoutSeconds 必须是 30/60/120/300 或 null"))?
                as u32
        };
        app.rt
            .block_on(core.set_account_server_timeout(account_id, seconds))
            .map_err(|error| core_error("设置服务器超时失败", error))?;
    }

    match settings.get("proxy") {
        Some(value) => {
            let proxy = parse_account_proxy(value)?;
            apply_account_network(app, core, account_id, proxy, password)?;
        }
        // 没有代理补丁但有密码指令（如失焦清空密码框）：带当前代理值
        // 重放，core 的保存路径只改密码槽。
        None if password.is_some() => {
            let current = read_network(app, core, account_id)?.0;
            apply_account_network(app, core, account_id, current.proxy, password)?;
        }
        None => {}
    }

    // 回读保存后的形状，前端以此为准。
    let (network, timeout) = read_network(app, core, account_id)?;
    Ok(json!({ "settings": account_network_view(&network.proxy, network.password_saved, timeout) }))
}

/// 应用一次账户代理 + 密码指令（代理补丁与纯密码保存共用）。
fn apply_account_network(
    app: &Arc<App>,
    core: &flectar_mail_core::Core,
    account_id: i64,
    proxy: AccountProxy,
    password: Option<ProxyPassword>,
) -> Result<(), RpcError> {
    // W9-K8：代理没有用户名时密码没有意义（core 会静默丢弃），显式拒绝
    // 避免用户以为密码已保存。
    if let (AccountProxy::Own(manual), Some(ProxyPassword::Set(_))) = (&proxy, &password) {
        if manual.user.trim().is_empty() {
            return Err(RpcError::invalid("代理未设置用户名时无需密码"));
        }
    }
    app.rt
        .block_on(core.set_account_network(account_id, proxy, password.unwrap_or(ProxyPassword::Keep)))
        .map_err(|error| core_error("设置代理失败", error))
}

/// 解析密码指令：None = 保持已存密码（Keep），字符串为改写（Set），
/// null / 空串为清除（Remove）。
fn password_directive(value: Option<&Value>) -> Result<Option<ProxyPassword>, RpcError> {
    match value {
        None => Ok(None),
        Some(Value::Null) => Ok(Some(ProxyPassword::Remove)),
        Some(Value::String(text)) if text.is_empty() => Ok(Some(ProxyPassword::Remove)),
        Some(Value::String(text)) => Ok(Some(ProxyPassword::Set(text.clone()))),
        Some(_) => Err(RpcError::invalid("password 必须是字符串或 null")),
    }
}

/// 探测一条账户邮件路由：`{accountId?}` 缺省挑一个跟随应用代理的账户。
pub fn account_network_check(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let account_id = params.get("accountId").and_then(Value::as_i64);
    let core = handle.core();
    let check = app
        .rt
        .block_on(core.check_network(account_id))
        .map_err(|error| core_error("网络探测失败", error))?;
    let mut body = json!({});
    match check {
        flectar_mail_core::NetworkCheck::Answered(host) => {
            body["status"] = json!("answered");
            body["host"] = json!(host);
        }
        flectar_mail_core::NetworkCheck::NoServer => {
            body["status"] = json!("noServer");
        }
        flectar_mail_core::NetworkCheck::Proxy(error) => {
            body["status"] = json!("proxy");
            body["error"] = json!(error.to_string());
        }
        flectar_mail_core::NetworkCheck::Failed(message) => {
            body["status"] = json!("failed");
            body["error"] = json!(message);
        }
    }
    Ok(body)
}

/// 前端传来的账户代理值：core 的 serde 形状（`{"use":"app"|"direct"|"own"}`），
/// 兼容简写字符串 `"app"` / `"direct"`。
fn parse_account_proxy(value: &Value) -> Result<AccountProxy, RpcError> {
    if let Some(text) = value.as_str() {
        return match text {
            "app" | "system" => Ok(AccountProxy::App),
            "direct" => Ok(AccountProxy::Direct),
            _ => Err(RpcError::invalid(format!("未知代理选择：{text}"))),
        };
    }
    serde_json::from_value(value.clone())
        .map_err(|error| RpcError::invalid(format!("proxy 形状不合法：{error}")))
}

/// 账户能否在服务端设置自动回复（`account/autoReply` 的能力标注）：
/// Gmail/Microsoft/JMAP 是真服务端；IMAP 走应用自管的 Sieve 脚本；POP3/
/// 本地账户没有服务端能力。
pub(crate) fn server_auto_reply_kind(provider: &str, protocol: MailProtocol) -> &'static str {
    // 纯后台 Graph 账户：core 的自动回复走委派令牌的 /me/mailboxSettings，
    // 应用令牌没有 /me 语义，不对外声明该能力。
    if protocol == MailProtocol::Graph {
        return "none";
    }
    match provider {
        "gmail" | "microsoft" => "server",
        _ => match protocol {
            MailProtocol::Jmap => "server",
            MailProtocol::Gmail => "server",
            MailProtocol::Imap => "sieve",
            MailProtocol::Graph | MailProtocol::Pop3 | MailProtocol::Local => "none",
        },
    }
}

/// 按 id 查账户并给出它的自动回复能力标注；账户缺失时也返回 "none"。
pub(crate) async fn auto_reply_capability(
    core: &flectar_mail_core::Core,
    account_id: i64,
) -> &'static str {
    let configs = core.list_account_configs().await.unwrap_or_default();
    match configs.iter().find(|config| config.id == account_id) {
        Some(config) => server_auto_reply_kind(config.provider.as_str(), config.mail_protocol),
        None => "none",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use flectar_mail_core::net::proxy::{ManualProxy, ProxyKind};
    use serde_json::json;

    #[test]
    fn proxy_shapes_round_trip_through_core_serde() {
        // 简写字符串
        assert_eq!(parse_account_proxy(&json!("app")).unwrap(), AccountProxy::App);
        assert_eq!(parse_account_proxy(&json!("direct")).unwrap(), AccountProxy::Direct);
        assert!(parse_account_proxy(&json!("mystery")).is_err());
        // core 的对象形状（camelCase，tag = use）
        let own = json!({
            "use": "own", "kind": "http", "host": "proxy.example",
            "port": 3128, "user": "ana", "bypass": ""
        });
        let parsed = parse_account_proxy(&own).unwrap();
        assert!(
            matches!(parsed, AccountProxy::Own(ref manual) if manual.host == "proxy.example" && manual.port == 3128),
            "own 代理应按 core 形状解析"
        );
        assert!(parse_account_proxy(&json!({"use": "unknown"})).is_err());
    }

    #[test]
    fn timeout_choices_are_the_core_set() {
        // 与 core `net::timeouts::CHOICES`（30/60/120/300）一致；其它值拒绝。
        assert_eq!(TIMEOUT_CHOICES, [30, 60, 120, 300]);
        for seconds in TIMEOUT_CHOICES {
            let value = json!({ "serverTimeoutSeconds": seconds })["serverTimeoutSeconds"]
                .as_u64()
                .unwrap();
            assert!(TIMEOUT_CHOICES.contains(&value));
        }
        assert!(
            json!({"serverTimeoutSeconds": 45})["serverTimeoutSeconds"]
                .as_u64()
                .filter(|seconds| TIMEOUT_CHOICES.contains(seconds))
                .is_none(),
            "45 秒不在 CHOICES 里"
        );
    }

    #[test]
    fn own_proxy_serializes_with_core_field_names() {
        let manual = ManualProxy {
            kind: ProxyKind::Http,
            host: "proxy.example".into(),
            port: 3128,
            user: "ana".into(),
            bypass: String::new(),
        };
        let stored = serde_json::to_value(AccountProxy::Own(manual)).unwrap();
        assert_eq!(stored["use"], json!("own"));
        assert_eq!(stored["kind"], json!("http"));
        assert_eq!(stored["port"], json!(3128));
        assert_eq!(
            serde_json::from_value::<AccountProxy>(stored).unwrap(),
            AccountProxy::Own(ManualProxy {
                kind: ProxyKind::Http,
                host: "proxy.example".into(),
                port: 3128,
                user: "ana".into(),
                bypass: String::new(),
            })
        );
    }

    #[test]
    fn account_network_view_keeps_v1_shape() {
        let view = account_network_view(&AccountProxy::App, true, Some(60));
        assert_eq!(view["passwordSaved"], json!(true));
        assert_eq!(view["serverTimeoutSeconds"], json!(60));
        assert_eq!(view["proxy"]["use"], json!("app"));
        let standard = account_network_view(&AccountProxy::App, false, None);
        assert_eq!(standard["serverTimeoutSeconds"], json!(null));
    }

    #[test]
    fn server_auto_reply_kinds_follow_provider_and_protocol() {
        assert_eq!(server_auto_reply_kind("gmail", MailProtocol::Gmail), "server");
        assert_eq!(server_auto_reply_kind("microsoft", MailProtocol::Gmail), "server");
        assert_eq!(server_auto_reply_kind("generic", MailProtocol::Jmap), "server");
        assert_eq!(server_auto_reply_kind("generic", MailProtocol::Imap), "sieve");
        assert_eq!(server_auto_reply_kind("generic", MailProtocol::Pop3), "none");
        assert_eq!(server_auto_reply_kind("generic", MailProtocol::Local), "none");
    }

    #[test]
    fn password_directive_matches_keep_set_remove() {
        // W8-B2：缺省 = 保留；字符串 = 改写；null / 空串 = 清除。
        assert_eq!(password_directive(None).unwrap(), None);
        assert_eq!(
            password_directive(Some(&json!("pw"))).unwrap(),
            Some(ProxyPassword::Set("pw".into()))
        );
        assert_eq!(
            password_directive(Some(&Value::Null)).unwrap(),
            Some(ProxyPassword::Remove)
        );
        assert_eq!(
            password_directive(Some(&json!(""))).unwrap(),
            Some(ProxyPassword::Remove)
        );
        assert!(password_directive(Some(&json!(3))).is_err());
    }
}

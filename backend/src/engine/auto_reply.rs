//! B6：自动回复/休假（core `auto_reply` / `auto_replies` / `set_auto_reply` /
//! `check_auto_reply`，#239）。
//!
//! core 把回复设置保存在服务端（Gmail 休假响应、Microsoft、JMAP
//! VacationResponse、IMAP 的应用自管 Sieve 脚本），并从不自己发信。v1 映射：
//!
//! - `account/autoReply {accountId}` → `{settings, capability}`；
//! - `account/autoReplySet {accountId, settings, allow?}` → `{settings}` 或
//!   `{ask}`（IMAP Sieve 服务器在覆写前要用户确认）；
//! - `account/autoReplyCheck {accountId}` → `{settings}`（从服务器读回）。
//!
//! 「能力标注」：Gmail/Microsoft/JMAP 是服务端能力；IMAP 是 Sieve（保存时
//! 可能要求确认）；POP3/本地账户没有服务端能力，core 会拒绝保存。

use std::sync::Arc;

use flectar_mail_core::models::{AutoReply, AutoReplyQuestion, AutoReplySaved};
use serde_json::{json, Value};

use super::EngineHandle;
use crate::{param_int, App, RpcError, RpcResult};

fn core_error(context: &str, error: flectar_mail_core::error::CoreError) -> RpcError {
    RpcError::internal(format!("{context}：{error}"))
}

/// `AutoReply` → v1（serde camelCase：startsAt/endsAt/contactsOnly/domainOnly）。
fn reply_view(reply: &AutoReply) -> Value {
    json!({
        "enabled": reply.enabled,
        "subject": reply.subject,
        "text": reply.text,
        "startsAt": reply.starts_at,
        "endsAt": reply.ends_at,
        "contactsOnly": reply.contacts_only,
        "domainOnly": reply.domain_only,
    })
}

/// v1 `settings` 对象 → core `AutoReply`。core 的字段没有 serde 默认值，
/// 这里先把缺省字段补齐（全部关闭/空文本），再交给 serde。
fn parse_reply(value: &Value) -> Result<AutoReply, RpcError> {
    if !value.is_object() {
        return Err(RpcError::invalid("自动回复 settings 必须是对象"));
    }
    let mut base = json!({
        "enabled": false,
        "subject": "",
        "text": "",
        "contactsOnly": false,
        "domainOnly": false,
    });
    if let (Some(base_obj), Some(obj)) = (base.as_object_mut(), value.as_object()) {
        for (key, val) in obj {
            base_obj.insert(key.clone(), val.clone());
        }
    }
    serde_json::from_value(base)
        .map_err(|error| RpcError::invalid(format!("自动回复 settings 形状不合法：{error}")))
}

/// 前端传来的确认（`allow`）→ core 的 `AutoReplyQuestion`：
/// `{kind: "runBefore", script}` / `{kind: "replaceChanges"}`。
fn parse_allow(value: Option<&Value>) -> Result<Option<AutoReplyQuestion>, RpcError> {
    let Some(value) = value else {
        return Ok(None);
    };
    if value.is_null() {
        return Ok(None);
    }
    match value.get("kind").and_then(Value::as_str) {
        Some("runBefore") => Ok(Some(AutoReplyQuestion::RunBefore(
            value
                .get("script")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
        ))),
        Some("replaceChanges") => Ok(Some(AutoReplyQuestion::ReplaceChanges)),
        other => Err(RpcError::invalid(format!(
            "未知 allow.kind：{}",
            other.unwrap_or("缺省")
        ))),
    }
}

/// 读取一个账户的自动回复与能力标注。`settings` 为 null 表示从未设置。
pub fn auto_reply(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let account_id = param_int(params, "accountId", 0);
    if account_id <= 0 {
        return Err(RpcError::invalid("缺少 accountId"));
    }
    let core = handle.core();
    let (reply, capability) = app.rt.block_on(async {
        let reply = core
            .auto_reply(account_id)
            .await
            .map_err(|error| core_error("读取自动回复失败", error))?;
        let capability = super::network::auto_reply_capability(core, account_id).await;
        Ok::<_, RpcError>((reply, capability))
    })?;
    Ok(json!({
        "settings": reply.as_ref().map(reply_view),
        "capability": capability,
    }))
}

/// 从服务器现在读回（IMAP 账户重读 Sieve 脚本；其它账户读缓存）。
pub fn auto_reply_check(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let account_id = param_int(params, "accountId", 0);
    if account_id <= 0 {
        return Err(RpcError::invalid("缺少 accountId"));
    }
    let core = handle.core();
    let reply = app
        .rt
        .block_on(core.check_auto_reply(account_id))
        .map_err(|error| core_error("从服务器读取自动回复失败", error))?;
    Ok(json!({ "settings": reply.as_ref().map(reply_view) }))
}

/// 保存自动回复。需要浏览器授权（Gmail/Microsoft 首次）时用系统浏览器
/// 打开授权页；IMAP Sieve 服务器要确认时返回 `{ask}`，前端带
/// `allow` 再调一次。
pub fn auto_reply_set(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let account_id = param_int(params, "accountId", 0);
    if account_id <= 0 {
        return Err(RpcError::invalid("缺少 accountId"));
    }
    let reply = parse_reply(
        params
            .get("settings")
            .filter(|value| value.is_object())
            .ok_or_else(|| RpcError::invalid("缺少 settings"))?,
    )?;
    let allowed = parse_allow(params.get("allow"))?;
    let core = handle.core();
    let (saved, capability) = app.rt.block_on(async {
        let saved = core
            .set_auto_reply(account_id, reply, allowed, open_url_with_browser)
            .await
            .map_err(|error| core_error("保存自动回复失败", error))?;
        let capability = super::network::auto_reply_capability(core, account_id).await;
        Ok::<_, RpcError>((saved, capability))
    })?;
    match saved {
        AutoReplySaved::Done(reply) => Ok(json!({
            "settings": reply_view(&reply),
            "capability": capability,
        })),
        AutoReplySaved::Ask(question) => {
            let ask = match question {
                AutoReplyQuestion::RunBefore(script) => json!({
                    "kind": "runBefore",
                    "script": script,
                }),
                AutoReplyQuestion::ReplaceChanges => json!({ "kind": "replaceChanges" }),
            };
            Ok(json!({ "ask": ask }))
        }
    }
}

/// 用系统浏览器打开授权 URL（macOS `open` / Linux `xdg-open` / Windows
/// `cmd /c start`）。打不开时把 URL 放进错误信息，前端展示给用户。
fn open_url_with_browser(url: String) -> std::result::Result<(), String> {
    #[cfg(target_os = "macos")]
    let program = "open";
    #[cfg(all(unix, not(target_os = "macos")))]
    let program = "xdg-open";
    #[cfg(windows)]
    let program = "cmd";
    let mut command = std::process::Command::new(program);
    #[cfg(windows)]
    let command = command.args(["/C", "start", "", &url]);
    #[cfg(not(windows))]
    let command = command.arg(&url);
    match command.output() {
        Ok(_) => Ok(()),
        Err(error) => Err(format!("无法打开浏览器（{error}）。请手动打开：{url}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn reply() -> AutoReply {
        AutoReply {
            enabled: true,
            subject: "外出".into(),
            text: "休假中".into(),
            starts_at: Some(1_000),
            ends_at: Some(2_000),
            contacts_only: false,
            domain_only: true,
        }
    }

    #[test]
    fn reply_view_keeps_v1_camel_case() {
        let view = reply_view(&reply());
        assert_eq!(view["enabled"], json!(true));
        assert_eq!(view["startsAt"], json!(1_000));
        assert_eq!(view["endsAt"], json!(2_000));
        assert_eq!(view["domainOnly"], json!(true));
        assert_eq!(view["subject"], json!("外出"));
    }

    #[test]
    fn settings_round_trip() {
        // serde 形状与 view 一致：v1 传什么 core 收什么。
        let parsed = parse_reply(&reply_view(&reply())).unwrap();
        assert_eq!(parsed, reply());
        // 缺省字段用 core 默认（enabled=false）。
        let minimal = parse_reply(&json!({})).unwrap();
        assert!(!minimal.enabled);
        // 非对象形状拒绝。
        assert!(parse_reply(&json!("nope")).is_err());
    }

    #[test]
    fn allow_maps_to_core_questions() {
        assert!(parse_allow(None).unwrap().is_none());
        assert!(parse_allow(Some(&json!(null))).unwrap().is_none());
        assert!(parse_allow(Some(&json!({}))).is_err());
        match parse_allow(Some(&json!({"kind": "runBefore", "script": "managesieve"})))
            .unwrap()
            .unwrap()
        {
            AutoReplyQuestion::RunBefore(script) => assert_eq!(script, "managesieve"),
            _ => panic!("应为 RunBefore"),
        }
        assert!(matches!(
            parse_allow(Some(&json!({"kind": "replaceChanges"}))).unwrap().unwrap(),
            AutoReplyQuestion::ReplaceChanges
        ));
        assert!(parse_allow(Some(&json!({"kind": "other"}))).is_err());
    }

    #[test]
    fn reply_on_at_follows_core_window() {
        // 时间窗语义随 core：enabled 且未过 endsAt 才算在发。
        let mut away = reply();
        assert!(away.on_at(1_500));
        assert!(!away.on_at(2_500), "过期后不发");
        away.enabled = false;
        assert!(!away.on_at(1_500));
    }
}

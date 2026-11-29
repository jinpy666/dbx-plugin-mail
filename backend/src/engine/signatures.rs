//! 命名签名：core 的 `save_signature` / `delete_signature` /
//! `set_signature_defaults`（Gmail 风格：每账户「新邮件」「回复/转发」各一
//! 个默认签名，`None` 表示不加签名）。
//!
//! 协议（v2，camelCase）：
//! - `signature/list {accountId}` → `{ items, defaults }`
//! - `signature/save {accountId, id?, name, body, isDefaultNew?, isDefaultReply?}`
//!   → `{ signature, defaults }`
//! - `signature/delete {accountId, id}` → `{ deleted }`
//!
//! HTML 的净化（去活动内容/外链图片）、名字 1–100 字节、正文 ≤256 KiB、
//! 单账户 ≤20 条都由 core 把关。仅默认引擎支持；legacy 返回 `-32004`。
//!
//! 兼容性：v1 `account/update { signature }`（write.rs）以固定 id
//! `dbx-plugin-signature-<id>` 存的纯文本签名也会出现在 `items` 里，UI 无需
//! 特判；两条路径共享 core 的签名表与默认值。

use std::sync::Arc;

use flectar_mail_core::models::{Signature, SignatureDefaults};
use serde_json::{json, Value};

use super::EngineHandle;
use crate::{param_int, param_str, App, RpcError, RpcResult};

fn core_error(context: &str, error: flectar_mail_core::error::CoreError) -> RpcError {
    RpcError::internal(format!("{context}：{error}"))
}

fn account_id(params: &Value) -> Result<i64, RpcError> {
    let id = param_int(params, "accountId", 0);
    if id <= 0 {
        return Err(RpcError::invalid("缺少账户 ID"));
    }
    Ok(id)
}

/// `signature/save` 的签名字段：既接受 `{ signature: {...} }`，也接受平铺
/// `{ name, body, ... }`（`body` 是富文本 HTML，等同 core 的 `html`）。
fn signature_from(params: &Value, account_id: i64) -> Result<Signature, RpcError> {
    let value = params.get("signature").cloned().unwrap_or_else(|| params.clone());
    let object = value
        .as_object()
        .ok_or_else(|| RpcError::invalid("signature 应为对象"))?;
    let name = object
        .get("name")
        .and_then(Value::as_str)
        .ok_or_else(|| RpcError::invalid("缺少签名名称"))?
        .to_owned();
    let body = object
        .get("body")
        .or_else(|| object.get("html"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let id = object
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    Ok(Signature {
        id,
        account_id,
        name,
        html: body,
    })
}

/// 每账户默认签名的布尔开关（可选，未出现的键不动既有值）：
/// `true` 设为该模式默认；`false` 且当前默认正是本签名时，清除该默认（回退到
/// 「无默认签名」），否则保持不动。
pub(crate) fn apply_default_change(
    mut defaults: SignatureDefaults,
    id: &str,
    is_default_new: Option<bool>,
    is_default_reply: Option<bool>,
) -> SignatureDefaults {
    match is_default_new {
        Some(true) => defaults.new_id = Some(id.to_owned()),
        Some(false) if defaults.new_id.as_deref() == Some(id) => defaults.new_id = None,
        _ => {}
    }
    match is_default_reply {
        Some(true) => defaults.reply_id = Some(id.to_owned()),
        Some(false) if defaults.reply_id.as_deref() == Some(id) => defaults.reply_id = None,
        _ => {}
    }
    defaults
}

fn defaults_of(settings: &flectar_mail_core::models::Settings, account_id: i64) -> SignatureDefaults {
    settings
        .signature_defaults
        .get(&account_id.to_string())
        .cloned()
        .unwrap_or_default()
}

fn defaults_view(defaults: &SignatureDefaults) -> Value {
    json!({
        "newId": defaults.new_id,
        "replyId": defaults.reply_id,
    })
}

/// `signature/list`：`{ accountId }` → `{ items, defaults }`（该账户名下的
/// 签名，按 core 保存顺序）。
pub fn list(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let id = account_id(params)?;
    let core = handle.core();
    let settings = app
        .rt
        .block_on(core.get_settings())
        .map_err(|error| core_error("读取签名失败", error))?;
    let items: Vec<&Signature> = settings
        .signature_list
        .iter()
        .filter(|signature| signature.account_id == id)
        .collect();
    Ok(json!({
        "items": items,
        "defaults": defaults_view(&defaults_of(&settings, id)),
    }))
}

/// `signature/save`：新建（`id` 缺省或空）或修改；可选的 `isDefaultNew` /
/// `isDefaultReply` 在保存成功后落到该账户的默认值上。返回保存后的签名与
/// （可能被净化的）HTML。
pub fn save(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let id = account_id(params)?;
    let signature = signature_from(params, id)?;
    let is_default_new = params.get("isDefaultNew").and_then(Value::as_bool);
    let is_default_reply = params.get("isDefaultReply").and_then(Value::as_bool);

    let core = handle.core();
    let saved = app
        .rt
        .block_on(core.save_signature(signature))
        .map_err(|error| core_error("保存签名失败", error))?;

    if is_default_new.is_some() || is_default_reply.is_some() {
        let settings = app
            .rt
            .block_on(core.get_settings())
            .map_err(|error| core_error("读取签名默认值失败", error))?;
        let next = apply_default_change(
            defaults_of(&settings, id),
            &saved.id,
            is_default_new,
            is_default_reply,
        );
        app.rt
            .block_on(core.set_signature_defaults(id, next))
            .map_err(|error| core_error("保存签名默认值失败", error))?;
    }

    let settings = app
        .rt
        .block_on(core.get_settings())
        .map_err(|error| core_error("读取签名默认值失败", error))?;
    Ok(json!({
        "signature": saved,
        "defaults": defaults_view(&defaults_of(&settings, id)),
    }))
}

/// `signature/delete`：删除该账户名下的一条签名；默认值指向它时 core 会
/// 清理引用。
pub fn delete(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let id = account_id(params)?;
    let signature_id = param_str(params, "id");
    if signature_id.trim().is_empty() {
        return Err(RpcError::invalid("缺少签名 ID"));
    }
    app.rt
        .block_on(handle.core().delete_signature(id, signature_id))
        .map_err(|error| core_error("删除签名失败", error))?;
    Ok(json!({ "deleted": true }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn signature_parses_flat_and_nested() {
        let flat = signature_from(
            &serde_json::json!({ "name": "Work", "body": "<div>Hi</div>" }),
            7,
        )
        .unwrap();
        assert_eq!(flat.name, "Work");
        assert_eq!(flat.html, "<div>Hi</div>");
        assert_eq!(flat.account_id, 7);
        assert!(flat.id.is_empty());

        let nested = signature_from(
            &serde_json::json!({
                "signature": { "id": "sig-1", "name": "N", "html": "<b>N</b>" }
            }),
            3,
        )
        .unwrap();
        assert_eq!(nested.id, "sig-1");
        assert_eq!(nested.account_id, 3);
        assert!(signature_from(&serde_json::json!({ "body": "x" }), 1).is_err());
        assert!(signature_from(&serde_json::json!("nope"), 1).is_err());
    }

    #[test]
    fn default_change_sets_and_clears() {
        let id = "sig-1";
        let base = SignatureDefaults::default();

        // true：设为默认。
        let on = apply_default_change(base.clone(), id, Some(true), Some(true));
        assert_eq!(on.new_id.as_deref(), Some(id));
        assert_eq!(on.reply_id.as_deref(), Some(id));

        // false 且当前默认是本签名：清除。
        let off = apply_default_change(on, id, Some(false), Some(false));
        assert!(off.new_id.is_none() && off.reply_id.is_none());

        // false 但默认是别的签名：不动。
        let other = SignatureDefaults {
            new_id: Some("sig-2".into()),
            reply_id: None,
        };
        let kept = apply_default_change(other, id, Some(false), Some(false));
        assert_eq!(kept.new_id.as_deref(), Some("sig-2"));

        // 未出现的键：完全不动。
        let untouched = apply_default_change(base, id, None, None);
        assert!(untouched.new_id.is_none() && untouched.reply_id.is_none());
    }

    #[test]
    fn defaults_view_matches_defaults_of() {
        let mut settings = flectar_mail_core::models::Settings::default();
        settings.signature_defaults.insert(
            "9".into(),
            SignatureDefaults {
                new_id: Some("sig-9".into()),
                reply_id: Some("sig-10".into()),
            },
        );
        let defaults = defaults_of(&settings, 9);
        let view = defaults_view(&defaults);
        assert_eq!(view.get("newId").and_then(Value::as_str), Some("sig-9"));
        assert_eq!(view.get("replyId").and_then(Value::as_str), Some("sig-10"));
        // 其它账户 / 字符串化键不匹配时为空默认。
        let empty = defaults_of(&settings, 10);
        assert!(empty.new_id.is_none() && empty.reply_id.is_none());
    }

    #[test]
    fn account_id_requires_positive() {
        let params: Value = serde_json::json!({ "accountId": 2 });
        assert_eq!(account_id(&params).unwrap(), 2);
        assert!(account_id(&serde_json::json!({})).is_err());
    }
}

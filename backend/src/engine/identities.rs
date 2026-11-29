//! 发送身份/别名：core 的 `sender_identities` 一等对象。
//!
//! 协议（v2，camelCase）：
//! - `identity/list {accountId}` → `{ items, defaultEmail?, accountCopies }`
//! - `identity/save {accountId, identity:{email, displayName?, replyTo?, cc?, bcc?}}`
//!   → `{ identity }`（cc/bcc 走 core 的 automatic copies，逐身份存储）
//! - `identity/delete {accountId, email}`
//! - `identity/default {accountId, email}`
//!
//! 仅默认引擎支持；legacy 无对应存储，dispatch 返回 `-32004`。
//! 身份的来源（provider/manual）、验证状态与删除限制都由 core 裁定，本模块
//! 只做协议映射；cc/bcc 的地址合法性（`*@domain` 拒绝、去重、50 上限）也由
//! core 的 `checked_copies` 把关。

use std::sync::Arc;

use flectar_mail_core::models::{Address, AutomaticCopies};
use serde_json::{json, Map, Value};

use super::EngineHandle;
use crate::{param_int, param_str, App, RpcError, RpcResult};

fn core_error(context: &str, error: flectar_mail_core::error::CoreError) -> RpcError {
    RpcError::internal(format!("{context}：{error}"))
}

/// 参数里的 `cc`/`bcc` 字符串数组 → core `Address` 列表。
/// 这里只接受朴素地址（与前端输入一致），显示名留空；合法性（是否邮箱、
/// 是否 `*@domain`、数量上限）交给 core 的 `checked_copies` 校验。
fn addresses_from(params: &Value, key: &str) -> Result<Vec<Address>, RpcError> {
    let Some(value) = params.get(key) else {
        return Ok(Vec::new());
    };
    let Some(items) = value.as_array() else {
        return Err(RpcError::invalid(format!("{key} 应为地址数组")));
    };
    let mut addresses = Vec::with_capacity(items.len());
    for item in items {
        let raw = item
            .as_str()
            .ok_or_else(|| RpcError::invalid(format!("{key} 应为地址数组")))?;
        let email = raw.trim();
        if email.is_empty() {
            continue;
        }
        addresses.push(Address {
            name: None,
            email: email.to_owned(),
        });
    }
    Ok(addresses)
}

/// `identity/save` 的 identity 对象：既接受 `{ identity: {...} }`，也接受平铺。
fn identity_object(params: &Value) -> Result<Map<String, Value>, RpcError> {
    let value = params.get("identity").cloned().unwrap_or_else(|| params.clone());
    let object = value
        .as_object()
        .ok_or_else(|| RpcError::invalid("identity 应为对象"))?
        .clone();
    Ok(object)
}

fn account_id(params: &Value) -> Result<i64, RpcError> {
    let id = param_int(params, "accountId", 0);
    if id <= 0 {
        return Err(RpcError::invalid("缺少账户 ID"));
    }
    Ok(id)
}

/// `identity/save` 的 cc/bcc 映射：请求里出现的键写入 core 的 automatic
/// copies（空数组 = 清除），未出现的键沿用既有值，一次 `set_automatic_copies`
/// 落库。
async fn save_copies(
    core: &flectar_mail_core::Core,
    account_id: i64,
    object: &Map<String, Value>,
    email: &str,
) -> Result<(), RpcError> {
    let current = current_copies(core, account_id, email).await;
    let cc = if object.contains_key("cc") {
        addresses_from(&Value::Object(object.clone()), "cc")?
    } else {
        current.cc
    };
    let bcc = if object.contains_key("bcc") {
        addresses_from(&Value::Object(object.clone()), "bcc")?
    } else {
        current.bcc
    };
    if object.contains_key("cc") || object.contains_key("bcc") {
        core.set_automatic_copies(
            account_id,
            Some(email.to_owned()),
            AutomaticCopies { cc, bcc },
        )
        .await
        .map_err(|error| core_error("保存身份自动抄送失败", error))?;
    }
    Ok(())
}

async fn current_copies(
    core: &flectar_mail_core::Core,
    account_id: i64,
    email: &str,
) -> AutomaticCopies {
    let key = email.trim().to_lowercase();
    core.list_account_configs()
        .await
        .ok()
        .and_then(|configs| configs.into_iter().find(|config| config.id == account_id))
        .map(|config| {
            config
                .settings
                .identity_copies
                .get(&key)
                .cloned()
                .unwrap_or_default()
        })
        .unwrap_or_default()
}

/// 单个身份 → v2 视图。core 的 `SenderIdentity` 本身是 camelCase 序列化；
/// 这里再叠加 `cc`（身份级自动抄送）字段。
fn identity_view(
    identity: &flectar_mail_core::models::SenderIdentity,
    copies: &AutomaticCopies,
) -> Value {
    let mut value = serde_json::to_value(identity).unwrap_or_else(|_| json!({}));
    if let Some(object) = value.as_object_mut() {
        object.insert("cc".into(), json!(copies.cc));
    }
    value
}

/// `identity/list`：`{ accountId }` → `{ items, defaultEmail, accountCopies }`。
pub fn list(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let id = account_id(params)?;
    let core = handle.core();
    let identities = app
        .rt
        .block_on(core.list_sender_identities(id))
        .map_err(|error| core_error("读取发件身份失败", error))?;
    let config = app
        .rt
        .block_on(core.list_account_configs())
        .map_err(|error| core_error("读取账户配置失败", error))?
        .into_iter()
        .find(|config| config.id == id);
    let default_email = app
        .rt
        .block_on(core.default_sender_identity(id))
        .ok()
        .map(|identity| identity.email);
    let account_copies = config
        .as_ref()
        .map(|config| config.settings.copies.clone())
        .unwrap_or_default();
    let items: Vec<Value> = identities
        .iter()
        .map(|identity| {
            let copies = config
                .as_ref()
                .and_then(|config| config.settings.identity_copies.get(&identity.email.to_lowercase()))
                .cloned()
                .unwrap_or_default();
            identity_view(identity, &copies)
        })
        .collect();
    Ok(json!({
        "items": items,
        "defaultEmail": default_email,
        "accountCopies": account_copies,
    }))
}

/// `identity/save`：新增/编辑手动身份 + 可选的逐身份自动抄送。
/// provider 身份（Gmail/JMAP 列出的地址）由 core 拒绝手动保存，错误原样上抛。
pub fn save(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let id = account_id(params)?;
    let object = identity_object(params)?;
    let email = object
        .get("email")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|email| !email.is_empty())
        .ok_or_else(|| RpcError::invalid("缺少身份邮箱地址"))?
        .to_owned();
    let display_name = object
        .get("displayName")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(str::to_owned);
    let reply_to = object
        .get("replyTo")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|reply| !reply.is_empty())
        .map(str::to_owned);

    let core = handle.core();
    // 手动身份：新建/修改由 core 保存；provider 身份（Gmail/JMAP 列出的地址）
    // 不允许本地改写，但它的自动 Cc/Bcc 仍要可配——core 会报
    // "already a sender identity provided by this account"，这种情况放行，
    // 只写 copies。
    let saved = match app
        .rt
        .block_on(core.save_sender_identity(id, email.clone(), display_name, reply_to))
    {
        Ok(identity) => Some(identity),
        Err(error) => {
            let text = error.to_string();
            if text.contains("provided by this account") {
                None
            } else {
                return Err(core_error("保存发件身份失败", error));
            }
        }
    };
    let identity_email = saved
        .as_ref()
        .map(|identity| identity.email.clone())
        .unwrap_or_else(|| email.clone());
    app.rt.block_on(save_copies(core, id, &object, &identity_email))?;

    // 回读合并后的 cc（保存抄送可能只改了其中一边）。
    let copies = app.rt.block_on(current_copies(core, id, &identity_email));
    let view_source = match saved {
        Some(identity) => identity,
        // provider 身份：从列表里取服务端侧的最新状态。
        None => app
            .rt
            .block_on(core.list_sender_identities(id))
            .ok()
            .and_then(|items| {
                items
                    .into_iter()
                    .find(|item| item.email.eq_ignore_ascii_case(&identity_email))
            })
            .ok_or_else(|| RpcError::internal("身份不存在"))?,
    };
    Ok(json!({ "identity": identity_view(&view_source, &copies) }))
}

/// `identity/delete`：只允许删除手动身份（provider 身份由 core 拒绝）。
pub fn delete(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let id = account_id(params)?;
    let email = param_str(params, "email");
    if email.trim().is_empty() {
        return Err(RpcError::invalid("缺少身份邮箱地址"));
    }
    app.rt
        .block_on(handle.core().remove_sender_identity(id, email))
        .map_err(|error| core_error("删除发件身份失败", error))?;
    Ok(json!({ "deleted": true }))
}

/// `identity/default`：设为该账户新建邮件的默认 From。
pub fn set_default(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let id = account_id(params)?;
    let email = param_str(params, "email");
    if email.trim().is_empty() {
        return Err(RpcError::invalid("缺少身份邮箱地址"));
    }
    app.rt
        .block_on(handle.core().set_default_sender_identity(id, email))
        .map_err(|error| core_error("设置默认发件身份失败", error))?;
    Ok(json!({ "ok": true }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn account_id_requires_positive() {
        assert_eq!(account_id(&json!({ "accountId": 3 })).unwrap(), 3);
        assert!(account_id(&json!({})).is_err());
        assert!(account_id(&json!({ "accountId": 0 })).is_err());
        assert!(account_id(&json!({ "accountId": -1 })).is_err());
    }

    #[test]
    fn identity_object_accepts_nested_and_flat() {
        let nested = identity_object(&json!({ "identity": { "email": "a@b.test" } })).unwrap();
        assert_eq!(nested.get("email").and_then(Value::as_str), Some("a@b.test"));
        let flat = identity_object(&json!({ "email": "a@b.test", "displayName": "A" })).unwrap();
        assert_eq!(flat.get("displayName").and_then(Value::as_str), Some("A"));
        assert!(identity_object(&json!({ "identity": 5 })).is_err());
    }

    #[test]
    fn addresses_parse_and_skip_blank() {
        let params = json!({ "cc": [" x@y.test ", "", "z@w.test"] });
        let parsed = addresses_from(&params, "cc").unwrap();
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].email, "x@y.test");
        assert_eq!(parsed[1].email, "z@w.test");
        assert!(parsed.iter().all(|address| address.name.is_none()));
        // 字段缺失 = 不改既有值（空列表仅当显式传空数组）。
        assert_eq!(addresses_from(&json!({}), "cc").unwrap().len(), 0);
        assert!(addresses_from(&json!({ "cc": "x@y.test" }), "cc").is_err());
        assert!(addresses_from(&json!({ "cc": [3] }), "cc").is_err());
    }

    #[test]
    fn identity_view_appends_cc_and_keeps_core_fields() {
        let identity = flectar_mail_core::models::SenderIdentity {
            account_id: 1,
            email: "me@test.dev".into(),
            display_name: Some("Me".into()),
            reply_to_email: None,
            is_primary: true,
            is_provider_default: true,
            verification_status: "accepted".into(),
            last_synced_at: 0,
            source: flectar_mail_core::models::SenderIdentitySource::Provider,
            delivery_status: flectar_mail_core::models::SenderDeliveryStatus::Unknown,
            delivery_error: None,
            bcc: Vec::new(),
        };
        let copies = AutomaticCopies {
            cc: vec![Address { name: None, email: "team@test.dev".into() }],
            bcc: Vec::new(),
        };
        let view = identity_view(&identity, &copies);
        assert_eq!(view.get("email").and_then(Value::as_str), Some("me@test.dev"));
        assert_eq!(view.get("isPrimary").and_then(Value::as_bool), Some(true));
        let cc = view.get("cc").and_then(Value::as_array).unwrap();
        assert_eq!(cc.len(), 1);
        assert_eq!(cc[0].get("email").and_then(Value::as_str), Some("team@test.dev"));
    }

    #[test]
    fn empty_name_and_reply_to_become_none() {
        // save() 前置过滤的等价逻辑：空白 displayName/replyTo 视为未提供。
        let clean = |raw: Option<&str>| -> Option<String> {
            raw.map(str::trim).filter(|value| !value.is_empty()).map(str::to_owned)
        };
        assert_eq!(clean(Some("  ")), None);
        assert_eq!(clean(Some(" Name ")), Some("Name".to_string()));
        assert_eq!(clean(None), None);
    }
}

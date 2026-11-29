//! 模板/快速回复：core 的 `list_snippets` / `save_snippet` / `delete_snippet`
//! / `use_snippet`（全局对象，不分账户；列表按使用次数降序，插入时计一次）。
//!
//! 协议（v2，camelCase）：
//! - `snippet/list` → `{ items }`（`Snippet`：`id`/`name`/`shortcut`/`subject`
//!   /`bodyText`/`usageCount`）
//! - `snippet/save {id?, name, body, shortcut?, subject?}` → `{ snippet }`
//! - `snippet/delete {id}` → `{ deleted }`
//! - `snippet/use {id}` → `{ ok }`（core 计数）
//!
//! 仅默认引擎支持；legacy 无 snippets 表，dispatch 返回 `-32004`。

use std::sync::Arc;

use serde_json::{json, Value};

use super::EngineHandle;
use crate::{param_int, App, RpcError, RpcResult};

fn core_error(context: &str, error: flectar_mail_core::error::CoreError) -> RpcError {
    RpcError::internal(format!("{context}：{error}"))
}

/// core 对模板名没有约束，这里补最小校验：trim 后 1–100 字符，避免存进
/// 空名/超长名导致列表不可读。
fn checked_name(raw: &Value) -> Result<String, RpcError> {
    let name = raw
        .as_str()
        .ok_or_else(|| RpcError::invalid("缺少模板名称"))?
        .trim();
    let len = name.chars().count();
    if len == 0 || len > 100 {
        return Err(RpcError::invalid("模板名称需为 1–100 个字符"));
    }
    Ok(name.to_owned())
}

fn optional_str(object: &Value, key: &str) -> Option<String> {
    object
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
}

/// `snippet/save` 的字段：既接受 `{ snippet: {...} }`，也接受平铺
/// `{ name, body, ... }`（`body` 即 core 的 `bodyText`）。
fn snippet_args(params: &Value) -> Result<(Option<i64>, String, Option<String>, Option<String>, String), RpcError> {
    let value = params.get("snippet").cloned().unwrap_or_else(|| params.clone());
    let id = value.get("id").and_then(Value::as_i64);
    let id = match id {
        Some(0) | None => None,
        Some(id) => Some(id),
    };
    let name = checked_name(
        value
            .get("name")
            .ok_or_else(|| RpcError::invalid("缺少模板名称"))?,
    )?;
    let body = value
        .get("body")
        .or_else(|| value.get("bodyText"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    Ok((id, name, optional_str(&value, "shortcut"), optional_str(&value, "subject"), body))
}

fn snippet_id(params: &Value) -> Result<i64, RpcError> {
    let id = param_int(params, "id", 0);
    if id <= 0 {
        return Err(RpcError::invalid("缺少模板 ID"));
    }
    Ok(id)
}

/// `snippet/list`：全部模板，使用次数降序。
pub fn list(app: &Arc<App>, handle: &EngineHandle) -> RpcResult {
    let items = app
        .rt
        .block_on(handle.core().list_snippets())
        .map_err(|error| core_error("读取模板失败", error))?;
    Ok(json!({ "items": items }))
}

/// `snippet/save`：新建（`id` 缺省或 0）或修改，返回保存后的模板。
pub fn save(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let (id, name, shortcut, subject, body) = snippet_args(params)?;
    let saved = app
        .rt
        .block_on(handle.core().save_snippet(id, name, shortcut, subject, body))
        .map_err(|error| core_error("保存模板失败", error))?;
    Ok(json!({ "snippet": saved }))
}

/// `snippet/delete`。
pub fn delete(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let id = snippet_id(params)?;
    app.rt
        .block_on(handle.core().delete_snippet(id))
        .map_err(|error| core_error("删除模板失败", error))?;
    Ok(json!({ "deleted": true }))
}

/// `snippet/use`：插入时调用，core 累加使用计数（影响列表排序）。
pub fn use_snippet(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let id = snippet_id(params)?;
    app.rt
        .block_on(handle.core().use_snippet(id))
        .map_err(|error| core_error("记录模板使用失败", error))?;
    Ok(json!({ "ok": true }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn snippet_args_accepts_flat_and_nested() {
        let flat = snippet_args(&json!({ "name": "  Intro ", "body": "Hi" })).unwrap();
        assert_eq!(flat.0, None);
        assert_eq!(flat.1, "Intro");
        assert_eq!(flat.2, None);
        assert_eq!(flat.3, None);
        assert_eq!(flat.4, "Hi");

        let nested = snippet_args(&json!({
            "snippet": { "id": 5, "name": "N", "bodyText": "B", "shortcut": ";n", "subject": "S" }
        }))
        .unwrap();
        assert_eq!(nested.0, Some(5));
        assert_eq!(nested.1, "N");
        assert_eq!(nested.2.as_deref(), Some(";n"));
        assert_eq!(nested.3.as_deref(), Some("S"));
        assert_eq!(nested.4, "B");
    }

    #[test]
    fn id_zero_means_new() {
        let zero = snippet_args(&json!({ "id": 0, "name": "N", "body": "B" })).unwrap();
        assert_eq!(zero.0, None);
        let real = snippet_args(&json!({ "id": 12, "name": "N", "body": "B" })).unwrap();
        assert_eq!(real.0, Some(12));
    }

    #[test]
    fn name_must_be_present_and_short() {
        assert!(snippet_args(&json!({ "body": "B" })).is_err());
        assert!(snippet_args(&json!({ "name": "   ", "body": "B" })).is_err());
        assert!(snippet_args(&json!({ "name": 3, "body": "B" })).is_err());
        let long = "名".repeat(101);
        assert!(snippet_args(&json!({ "name": long, "body": "B" })).is_err());
        let ok = "名".repeat(100);
        assert!(snippet_args(&json!({ "name": ok, "body": "B" })).is_ok());
    }

    #[test]
    fn optional_fields_ignore_blank() {
        assert_eq!(optional_str(&json!({ "shortcut": "  " }), "shortcut"), None);
        assert_eq!(
            optional_str(&json!({ "shortcut": ";go" }), "shortcut"),
            Some(";go".to_string())
        );
        assert_eq!(optional_str(&json!({}), "shortcut"), None);
    }

    #[test]
    fn snippet_id_requires_positive() {
        assert_eq!(snippet_id(&json!({ "id": 4 })).unwrap(), 4);
        assert!(snippet_id(&json!({ "id": 0 })).is_err());
        assert!(snippet_id(&json!({})).is_err());
        assert!(snippet_id(&json!({ "id": -2 })).is_err());
    }
}

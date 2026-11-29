//! 收件规则：core 的 `mail_rules` / `save_mail_rule` / `run_mail_rule`。
//!
//! 规则在 core 里是一等对象：新邮件进收件箱时按顺序尝试，命中的动作落
//! 待同步队列（离线同样生效）。本模块只做协议映射，条件的合法性、动作
//! 目标是否存在都由 core 校验，避免前后端两套规则语义。
//!
//! 与上游一致：`accountId` 为 null 表示对所有账户生效；一封邮件只能被
//! 「移走」一次（move/archive/trash/junk 互斥，由 core 拒绝）。
//!
//! 仅默认引擎支持；legacy 没有规则表，dispatch 返回 `-32004`。

use std::sync::Arc;

use flectar_mail_core::models::MailRule;
use serde_json::{json, Value};

use super::EngineHandle;
use crate::{param_int, App, RpcError, RpcResult};

fn core_error(context: &str, error: flectar_mail_core::error::CoreError) -> RpcError {
    RpcError::internal(format!("{context}：{error}"))
}

/// 从参数里取规则对象：既接受 `{ rule: {...} }`，也接受平铺字段。
///
/// `MailRule` 的 `id`/`enabled`/`matchAll`/`stop` 在 core 里不是 `Option`，
/// 但新建规则时界面只会给出有意义的部分，这里补齐默认值（新规则 id=0）。
fn rule_from(params: &Value) -> Result<MailRule, RpcError> {
    let mut value = params.get("rule").cloned().unwrap_or_else(|| params.clone());
    if let Some(object) = value.as_object_mut() {
        object.entry("id").or_insert(json!(0));
        object.entry("enabled").or_insert(json!(true));
        object.entry("matchAll").or_insert(json!(true));
        object.entry("conditions").or_insert(json!([]));
        object.entry("actions").or_insert(json!([]));
        object.entry("stop").or_insert(json!(false));
    }
    serde_json::from_value::<MailRule>(value)
        .map_err(|error| RpcError::invalid(format!("规则格式不正确：{error}")))
}

/// `rules/list`：按尝试顺序返回全部规则。
pub fn list(app: &Arc<App>, handle: &EngineHandle) -> RpcResult {
    let items = app
        .rt
        .block_on(handle.core().mail_rules())
        .map_err(|error| core_error("读取规则失败", error))?;
    Ok(json!({ "items": items }))
}

/// `rules/save`：新建（`id` 缺省或 0）或修改，返回保存后的规则。
pub fn save(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let rule = rule_from(params)?;
    let saved = app
        .rt
        .block_on(handle.core().save_mail_rule(rule))
        .map_err(|error| core_error("保存规则失败", error))?;
    Ok(json!({ "rule": saved }))
}

/// `rules/delete`：`{ id }`。
pub fn delete(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let id = param_int(params, "id", 0);
    if id <= 0 {
        return Err(RpcError::invalid("缺少规则 ID"));
    }
    app.rt
        .block_on(handle.core().delete_mail_rule(id))
        .map_err(|error| core_error("删除规则失败", error))?;
    Ok(json!({ "deleted": true }))
}

/// `rules/enabled`：`{ id, enabled }`，只切换开关不改规则内容。
pub fn enabled(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let id = param_int(params, "id", 0);
    if id <= 0 {
        return Err(RpcError::invalid("缺少规则 ID"));
    }
    let enabled = params
        .get("enabled")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    app.rt
        .block_on(handle.core().set_mail_rule_enabled(id, enabled))
        .map_err(|error| core_error("更新规则开关失败", error))?;
    Ok(json!({ "ok": true, "enabled": enabled }))
}

/// `rules/reorder`：`{ ids }`，按传入顺序重排（core 要求覆盖全部规则）。
pub fn reorder(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let ids: Vec<i64> = params
        .get("ids")
        .and_then(Value::as_array)
        .map(|items| items.iter().filter_map(Value::as_i64).collect())
        .unwrap_or_default();
    if ids.is_empty() {
        return Err(RpcError::invalid("缺少规则顺序"));
    }
    app.rt
        .block_on(handle.core().reorder_mail_rules(ids))
        .map_err(|error| core_error("调整规则顺序失败", error))?;
    Ok(json!({ "ok": true }))
}

/// `rules/matches`：预览一条规则当前会命中多少收件箱邮件。
pub fn matches(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let rule = rule_from(params)?;
    let found = app
        .rt
        .block_on(handle.core().mail_rule_matches(rule))
        .map_err(|error| core_error("统计规则命中失败", error))?;
    Ok(json!({
        "count": found.message_ids.len(),
        "messageIds": found.message_ids,
        "unknown": found.unknown,
    }))
}

/// `rules/run`：立即对当前命中的收件箱邮件执行，返回动作 ID 与命中数。
pub fn run(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let rule = rule_from(params)?;
    let core = handle.core();
    let (matched, action_ids) = app.rt.block_on(async {
        let found = core
            .mail_rule_matches(rule.clone())
            .await
            .map_err(|error| core_error("统计规则命中失败", error))?;
        let action_ids = core
            .run_mail_rule(rule)
            .await
            .map_err(|error| core_error("执行规则失败", error))?;
        Ok::<_, RpcError>((found.message_ids.len(), action_ids))
    })?;
    Ok(json!({ "matched": matched, "actionIds": action_ids }))
}

/// `threadId` 在协议里是数字字符串（与 `mail/thread` 一致），也接受数字。
fn thread_id_from(params: &Value) -> Result<i64, RpcError> {
    if let Some(id) = params.get("threadId").and_then(Value::as_i64) {
        return Ok(id);
    }
    params
        .get("threadId")
        .and_then(Value::as_str)
        .map(str::trim)
        .and_then(|text| text.parse::<i64>().ok())
        .ok_or_else(|| RpcError::invalid("会话 ID 无效"))
}

/// `rules/fromMessage` `{messageId}`：据一封邮件拟一条新规则（未保存）。
/// 来自邮件列表的邮件按列表建，否则按发件人建。
pub fn from_message(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let message_id = param_int(params, "messageId", 0);
    if message_id <= 0 {
        return Err(RpcError::invalid("缺少邮件 ID"));
    }
    let rule = app
        .rt
        .block_on(handle.core().rule_from_message(message_id))
        .map_err(|error| core_error("据邮件建规则失败", error))?;
    Ok(json!({ "rule": rule }))
}

/// `rules/fromThread` `{threadId}`：据会话里最新的外人来信拟一条新规则。
pub fn from_thread(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let thread_id = thread_id_from(params)?;
    let rule = app
        .rt
        .block_on(handle.core().rule_from_thread(thread_id))
        .map_err(|error| core_error("据会话建规则失败", error))?;
    Ok(json!({ "rule": rule }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rule_from_accepts_wrapped_and_flat_payloads() {
        let wrapped = json!({
            "rule": {
                "name": "Newsletter",
                "enabled": true,
                "matchAll": true,
                "conditions": [{ "field": "subject", "op": "contains", "value": "news" }],
                "actions": [{ "kind": "markRead" }],
                "stop": false
            }
        });
        let flat = json!({
            "name": "Newsletter",
            "enabled": true,
            "matchAll": true,
            "conditions": [{ "field": "subject", "op": "contains", "value": "news" }],
            "actions": [{ "kind": "markRead" }],
            "stop": false
        });
        let from_wrapped = rule_from(&wrapped).expect("包裹形式应可解析");
        let from_flat = rule_from(&flat).expect("平铺形式应可解析");
        assert_eq!(from_wrapped, from_flat);
        assert_eq!(from_flat.id, 0);
        assert_eq!(from_flat.account_id, None);
        assert_eq!(from_flat.conditions.len(), 1);
    }

    #[test]
    fn rule_from_rejects_unknown_action() {
        let bad = json!({
            "name": "Bad",
            "enabled": true,
            "matchAll": true,
            "conditions": [{ "field": "subject", "op": "contains", "value": "x" }],
            "actions": [{ "kind": "teleport" }],
            "stop": false
        });
        let error = rule_from(&bad).expect_err("未知动作应解析失败");
        assert_eq!(error.code, -32602);
    }

    #[test]
    fn thread_id_from_accepts_number_and_numeric_string() {
        let by_number = thread_id_from(&json!({ "threadId": 42 })).expect("数字应可解析");
        assert_eq!(by_number, 42);
        let by_string = thread_id_from(&json!({ "threadId": " 42 " })).expect("数字字符串应可解析");
        assert_eq!(by_string, 42);
        assert!(thread_id_from(&json!({})).is_err(), "缺 threadId 应拒绝");
        assert!(thread_id_from(&json!({ "threadId": "abc" })).is_err(), "非数字应拒绝");
        assert!(thread_id_from(&json!({ "threadId": 0 })).is_ok(), "0 由调用方按缺 ID 拒绝");
    }
}

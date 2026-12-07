//! B4：服务器规则/Sieve（core `server_rules` / `put_rules_on_server`）。
//!
//! 支持的账户（IMAP + ManageSieve / JMAP）可以把收件规则放到服务器上，
//! 应用关闭时也照常整理新邮件；core 负责脚本镜像、冲突问答与重试，
//! 本模块只做协议映射与参数解析。
//!
//! 协议：
//! - `rules/serverStatus` `{accountId?}` → `{ items }`：core `server_rules()`
//!   原样透出（accountId/state/onServer/here/checkedAt，camelCase）。
//!   没查过或服务器不支持的账户不在 items 里，前端按「仅在应用内运行」渲染。
//! - `rules/putOnServer` `{accountId, answer?}` → 单个状态对象（字段同上）。
//!   `answer` 是对上一次尝试所提问题的回答，线格式为带 kind 的对象：
//!   `{"kind":"runBefore","name":"..."}` / `{"kind":"replaceChanges"}` /
//!   `{"kind":"replaceOthers"}`，映射到 core `ServerRulesAnswer` 的
//!   `RunBefore(String)` / `ReplaceChanges` / `ReplaceOthers`（以 core 枚举
//!   为准）；缺省/`null` 表示没有待回答的问题。
//!   服务器不支持时 core 返回 `None`，这里回退为 `state.kind = "unavailable"`
//!   的占位条目（checkedAt 为 null），前端可直接合并。

use std::sync::Arc;

use flectar_mail_core::models::{ServerRules, ServerRulesAnswer};
use serde_json::{json, Value};

use super::EngineHandle;
use crate::{param_int, App, RpcError, RpcResult};

fn core_error(context: &str, error: flectar_mail_core::error::CoreError) -> RpcError {
    RpcError::internal(format!("{context}：{error}"))
}

/// 从参数解析 `answer`（对服务器脚本问题的回答），映射到 core 枚举。
///
/// 接受带 `kind` 的对象（首选），也接受裸字符串简写；缺省或 `null` 表示
/// 没有待回答的问题。`runBefore` 必须带非空 `name`（要排在其前的脚本名）。
fn answer_from(params: &Value) -> Result<Option<ServerRulesAnswer>, RpcError> {
    let value = match params.get("answer") {
        None | Some(Value::Null) => return Ok(None),
        Some(value) => value,
    };
    if let Some(kind) = value.as_str() {
        return match kind {
            "replaceChanges" => Ok(Some(ServerRulesAnswer::ReplaceChanges)),
            "replaceOthers" => Ok(Some(ServerRulesAnswer::ReplaceOthers)),
            "runAlongside" => Ok(Some(ServerRulesAnswer::RunAlongside)),
            _ => Err(RpcError::invalid("服务器规则回答无效")),
        };
    }
    let kind = value.get("kind").and_then(Value::as_str).unwrap_or_default();
    match kind {
        "replaceChanges" => Ok(Some(ServerRulesAnswer::ReplaceChanges)),
        "replaceOthers" => Ok(Some(ServerRulesAnswer::ReplaceOthers)),
        // Gmail/Outlook：允许应用改账户邮件设置（或在用户自有过滤器旁并行）。
        "runAlongside" => Ok(Some(ServerRulesAnswer::RunAlongside)),
        "runBefore" => {
            let name = value
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .trim()
                .to_string();
            if name.is_empty() {
                return Err(RpcError::invalid("缺少服务器脚本名称"));
            }
            Ok(Some(ServerRulesAnswer::RunBefore(name)))
        }
        _ => Err(RpcError::invalid("服务器规则回答无效")),
    }
}

/// 服务器跑不了规则时（core 返回 `None`）的占位条目，字段与
/// `rules/serverStatus` 的 items 一致，便于前端直接按账户合并。
fn unavailable_item(account_id: i64) -> Value {
    json!({
        "accountId": account_id,
        "state": { "kind": "unavailable" },
        "onServer": [],
        "here": [],
        "checkedAt": Value::Null,
    })
}

/// `rules/serverStatus` `{accountId?}`：各账户服务器规则的上次检查状态。
pub fn status(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let account_id = param_int(params, "accountId", 0);
    let filter = (account_id > 0).then_some(account_id);
    let items = app
        .rt
        .block_on(handle.core().server_rules())
        .map_err(|error| core_error("读取服务器规则状态失败", error))?;
    let items: Vec<Value> = items
        .into_iter()
        .filter(|item| filter.is_none_or(|id| item.account_id == id))
        .map(|item| serde_json::to_value(item).unwrap_or(Value::Null))
        .collect();
    Ok(json!({ "items": items }))
}

/// `rules/putOnServer` `{accountId, answer?}`：立即把账户规则放到服务器上。
pub fn put(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let account_id = param_int(params, "accountId", 0);
    if account_id <= 0 {
        return Err(RpcError::invalid("缺少账户 ID"));
    }
    let answer = answer_from(params)?;
    let rules = app
        .rt
        .block_on(handle.core().put_rules_on_server(account_id, answer))
        .map_err(|error| core_error("把规则放到服务器失败", error))?;
    Ok(rules.map_or_else(
        || unavailable_item(account_id),
        |item: ServerRules| serde_json::to_value(item).unwrap_or_else(|_| unavailable_item(account_id)),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn answer_from_maps_tagged_objects_to_core_enum() {
        let run_before = answer_from(&json!({ "answer": { "kind": "runBefore", "name": " spam.sieve " } }))
            .expect("runBefore 应可解析");
        assert_eq!(run_before, Some(ServerRulesAnswer::RunBefore("spam.sieve".into())));

        let replace_changes = answer_from(&json!({ "answer": { "kind": "replaceChanges" } }))
            .expect("replaceChanges 应可解析");
        assert_eq!(replace_changes, Some(ServerRulesAnswer::ReplaceChanges));

        let replace_others = answer_from(&json!({ "answer": { "kind": "replaceOthers" } }))
            .expect("replaceOthers 应可解析");
        assert_eq!(replace_others, Some(ServerRulesAnswer::ReplaceOthers));
    }

    #[test]
    fn answer_from_accepts_bare_string_shorthand() {
        assert_eq!(
            answer_from(&json!({ "answer": "replaceChanges" })).expect("简写应可解析"),
            Some(ServerRulesAnswer::ReplaceChanges)
        );
        assert_eq!(
            answer_from(&json!({ "answer": "replaceOthers" })).expect("简写应可解析"),
            Some(ServerRulesAnswer::ReplaceOthers)
        );
    }

    #[test]
    fn answer_from_missing_or_null_means_no_answer() {
        assert_eq!(answer_from(&json!({})).expect("缺省应无回答"), None);
        assert_eq!(answer_from(&json!({ "answer": null })).expect("null 应无回答"), None);
    }

    #[test]
    fn answer_from_rejects_bad_shapes() {
        assert!(answer_from(&json!({ "answer": "runBefore" })).is_err(), "简写 runBefore 缺脚本名应拒绝");
        assert!(answer_from(&json!({ "answer": { "kind": "runBefore", "name": "  " } })).is_err());
        assert!(answer_from(&json!({ "answer": { "kind": "whatever" } })).is_err());
        assert!(answer_from(&json!({ "answer": 3 })).is_err());
    }

    #[test]
    fn unavailable_item_matches_status_shape() {
        let item = unavailable_item(7);
        assert_eq!(item["accountId"], 7);
        assert_eq!(item["state"]["kind"], "unavailable");
        assert_eq!(item["onServer"], json!([]));
        assert_eq!(item["here"], json!([]));
        assert!(item["checkedAt"].is_null());
    }
}

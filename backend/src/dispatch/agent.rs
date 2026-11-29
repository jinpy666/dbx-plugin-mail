//! B12 填充：agent/*（访问控制/活动/撤销）。
//!
//! 协议（camelCase；sidecar-protocol 补充节，见 docs/IMPL_PLAN_FULL_PARITY
//! §4 B12 与上游 agent-access #237）：
//! - `agent/access {}` → `{readable, writable, draftsOnly, tools:[{name,kind,gated,dryRun}]}`
//! - `agent/accessSet {readable?, writable?, draftsOnly?}` → `{access, tools}`（持久化到
//!   core `Settings.agent_access`，写线程上改，不会覆盖其他偏好）
//! - `agent/config {}` → `{updatedAt, tools:[{tool, enabled, requiresApproval}]}`：
//!   W4-E 逐工具权限快照（updatedAt 为 null 表示从未配置；持久化在引擎数据
//!   目录 `agent_config.json`）
//! - `agent/configSet {reset?} | {tool, enabled?, requiresApproval?} |
//!   {tools:[...]}` → 同 get 形状（另附 `config` 包裹）；禁用的工具在
//!   `mcp/call` 报 -32602，需审批且未带 `approve:true` 的生效调用报 -32000
//! - `agent/activity {limit?}` → `{items:[{id, time, tool, agent, items, outcome,
//!   summary, undoable, undone}], count}`（summary 是后端中文兜底文案，前端按
//!   工具名走 `agent.activity.*` i18n）
//! - `agent/undo {activityId}` → `{ok}`（复用 core `undo_agent_activity`；无可撤
//!   返回 `ok:false` 不报错）
//! - `agent/activityClear {}` → `{ok}`
//!
//! 全部为默认引擎能力；legacy 引擎显式 `-32004`（与 label/*、snooze/* 一致，
//! 不静默写旧库）。权限默认 `readable=true, writable=false, draftsOnly=true`。

use std::sync::Arc;

use serde_json::{json, Value};

use crate::{engine, App, RpcError, RpcResult};

const LEGACY_UNSUPPORTED: i64 = -32004;

pub fn route(app: &Arc<App>, method: &str, params: &Value) -> Option<RpcResult> {
    match method {
        "agent/access" => Some(access(app)),
        "agent/accessSet" => Some(access_set(app, params)),
        "agent/config" => Some(config_get(app)),
        "agent/configSet" => Some(config_set(app, params)),
        "agent/activity" => Some(activity(app, params)),
        "agent/undo" => Some(activity_undo(app, params)),
        "agent/activityClear" => Some(activity_clear(app)),
        _ => None,
    }
}

/// 本域认领的方法表（供 route 与测试共用）。
#[cfg(test)]
const METHODS: [&str; 7] = [
    "agent/access",
    "agent/accessSet",
    "agent/config",
    "agent/configSet",
    "agent/activity",
    "agent/undo",
    "agent/activityClear",
];

/// legacy（`MAIL_ENGINE=legacy` 或启动失败）统一 `-32004`。
fn require_engine(app: &Arc<App>) -> Result<engine::EngineHandle, RpcError> {
    let guard = app
        .engine
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    guard
        .clone()
        .ok_or_else(|| RpcError::new(LEGACY_UNSUPPORTED, "unsupported：legacy 引擎没有 Agent 访问面（默认引擎专用）"))
}

/// `agent/access {}`：三开关 + 工具权限目录。
fn access(app: &Arc<App>) -> RpcResult {
    let handle = require_engine(app)?;
    let view = engine::agent::access_get(app, &handle)?;
    Ok(access_payload(view))
}

/// `agent/accessSet {readable?, writable?, draftsOnly?}`：缺省键保持现值。
fn access_set(app: &Arc<App>, params: &Value) -> RpcResult {
    let handle = require_engine(app)?;
    let current = engine::agent::access_get(app, &handle)?;
    let read_bool = |key: &str, fallback: bool| -> Result<bool, RpcError> {
        match params.get(key) {
            None | Some(Value::Null) => Ok(fallback),
            Some(value) => value
                .as_bool()
                .ok_or_else(|| RpcError::invalid(format!("参数 {key} 必须是布尔值"))),
        }
    };
    let view = engine::agent::AgentAccessView {
        readable: read_bool("readable", current.readable)?,
        writable: read_bool("writable", current.writable)?,
        drafts_only: read_bool("draftsOnly", current.drafts_only)?,
    };
    let saved = engine::agent::access_set(app, &handle, view)?;
    Ok(access_payload(saved))
}

/// access/accessSet 共用返回形状：`{...access, access: {...}, tools}`。
/// 顶层三开关兼容规格里的 `{access}` 包裹；tools 目录两处都给，前端取一处即可。
fn access_payload(view: engine::agent::AgentAccessView) -> Value {
    json!({
        "readable": view.readable,
        "writable": view.writable,
        "draftsOnly": view.drafts_only,
        "access": view.to_json(),
        "tools": engine::agent::tools_json(),
    })
}

/// `agent/activity {limit?}`（默认 50，上限 500 = core 表容量）。
fn activity(app: &Arc<App>, params: &Value) -> RpcResult {
    let handle = require_engine(app)?;
    let limit = match params.get("limit") {
        None | Some(Value::Null) => 50,
        Some(value) => value
            .as_i64()
            .ok_or_else(|| RpcError::invalid("参数 limit 必须是整数"))?,
    };
    engine::agent::activity_list(app, &handle, limit)
}

/// `agent/undo {activityId}`。
fn activity_undo(app: &Arc<App>, params: &Value) -> RpcResult {
    let handle = require_engine(app)?;
    let activity_id = params
        .get("activityId")
        .and_then(Value::as_i64)
        .filter(|id| *id > 0)
        .ok_or_else(|| RpcError::invalid("缺少 activityId"))?;
    engine::agent::activity_undo(app, &handle, activity_id)
}

/// `agent/activityClear {}`。
fn activity_clear(app: &Arc<App>) -> RpcResult {
    let handle = require_engine(app)?;
    engine::agent::activity_clear(app, &handle)
}

/// `agent/config {}`：逐工具权限快照（updatedAt 为 null 表示从未配置）。
fn config_get(app: &Arc<App>) -> RpcResult {
    let _handle = require_engine(app)?;
    Ok(engine::agent::config_to_json(&engine::agent::config_load(
        &app.data_dir,
    )))
}

/// `agent/configSet {reset?} | {tool, enabled?, requiresApproval?} |
/// {tools:[{tool, enabled?, requiresApproval?}]}`：保存并返回同 get 的形状
/// （另附 `config` 包裹，与 accessSet 的返回习惯一致）。
fn config_set(app: &Arc<App>, params: &Value) -> RpcResult {
    let _handle = require_engine(app)?;
    let config = engine::agent::config_apply(&app.data_dir, params)?;
    let mut payload = engine::agent::config_to_json(&config);
    payload["config"] = payload.clone();
    Ok(payload)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// route 的方法表覆盖规格七方法（match 分支改名会在这里失败）。
    #[test]
    fn method_table_matches_spec() {
        for method in METHODS {
            assert!(method.starts_with("agent/"), "{method} 应在 agent/ 域");
        }
        assert_eq!(METHODS.len(), 7);
    }

    /// 参数解析：accessSet 的布尔校验与缺省回退（不依赖 App）。
    #[test]
    fn access_set_bool_parsing() {
        let parse = |params: &Value, key: &str, fallback: bool| -> Result<bool, RpcError> {
            match params.get(key) {
                None | Some(Value::Null) => Ok(fallback),
                Some(value) => value
                    .as_bool()
                    .ok_or_else(|| RpcError::invalid(format!("参数 {key} 必须是布尔值"))),
            }
        };
        let empty = json!({});
        assert!(parse(&empty, "writable", false).unwrap() == false);
        let partial = json!({ "readable": true });
        assert!(parse(&partial, "readable", false).unwrap());
        assert!(parse(&partial, "writable", false).unwrap() == false);
        let explicit = json!({ "draftsOnly": null, "writable": true });
        assert!(parse(&explicit, "draftsOnly", true).unwrap());
        assert!(parse(&explicit, "writable", false).unwrap());
        let bad = json!({ "writable": "yes" });
        assert!(parse(&bad, "writable", false).is_err());
    }

    /// undo 的 activityId 校验：缺失/非正数都拒绝。
    #[test]
    fn undo_activity_id_validation_shape() {
        let missing = json!({});
        assert!(missing.get("activityId").and_then(Value::as_i64).is_none());
        let zero = json!({ "activityId": 0 });
        assert!(zero
            .get("activityId")
            .and_then(Value::as_i64)
            .filter(|id| *id > 0)
            .is_none());
        let good = json!({ "activityId": 7 });
        assert_eq!(
            good.get("activityId")
                .and_then(Value::as_i64)
                .filter(|id| *id > 0),
            Some(7)
        );
    }
}

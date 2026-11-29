//! 收件规则域：`rules/*`（默认引擎）。

use std::sync::Arc;

use serde_json::Value;

use crate::{App, RpcError, RpcResult, engine, routed};

pub fn route(app: &Arc<App>, method: &str, params: &Value) -> Option<RpcResult> {
    match method {
        // 收件规则（默认引擎）
        "rules/list" => Some(rules_list(app)),
        "rules/save" => Some(rules_save(app, params)),
        "rules/delete" => Some(rules_delete(app, params)),
        "rules/enabled" => Some(rules_enabled(app, params)),
        "rules/reorder" => Some(rules_reorder(app, params)),
        "rules/matches" => Some(rules_matches(app, params)),
        "rules/run" => Some(rules_run(app, params)),
        // B4：服务器规则（Sieve）与据邮件/会话建规则
        "rules/serverStatus" => Some(rules_server_status(app, params)),
        "rules/putOnServer" => Some(rules_put_on_server(app, params)),
        "rules/fromMessage" => Some(rules_from_message(app, params)),
        "rules/fromThread" => Some(rules_from_thread(app, params)),
        _ => None,
    }
}

fn rules_list(app: &Arc<App>) -> RpcResult {
    routed(app, |handle| engine::rules::list(app, handle))
        .ok_or_else(|| RpcError::new(-32004, "unsupported：legacy 引擎没有收件规则"))?
}

fn rules_save(app: &Arc<App>, params: &Value) -> RpcResult {
    routed(app, |handle| engine::rules::save(app, handle, params))
        .ok_or_else(|| RpcError::new(-32004, "unsupported：legacy 引擎没有收件规则"))?
}

fn rules_delete(app: &Arc<App>, params: &Value) -> RpcResult {
    routed(app, |handle| engine::rules::delete(app, handle, params))
        .ok_or_else(|| RpcError::new(-32004, "unsupported：legacy 引擎没有收件规则"))?
}

fn rules_enabled(app: &Arc<App>, params: &Value) -> RpcResult {
    routed(app, |handle| engine::rules::enabled(app, handle, params))
        .ok_or_else(|| RpcError::new(-32004, "unsupported：legacy 引擎没有收件规则"))?
}

fn rules_reorder(app: &Arc<App>, params: &Value) -> RpcResult {
    routed(app, |handle| engine::rules::reorder(app, handle, params))
        .ok_or_else(|| RpcError::new(-32004, "unsupported：legacy 引擎没有收件规则"))?
}

fn rules_matches(app: &Arc<App>, params: &Value) -> RpcResult {
    routed(app, |handle| engine::rules::matches(app, handle, params))
        .ok_or_else(|| RpcError::new(-32004, "unsupported：legacy 引擎没有收件规则"))?
}

fn rules_run(app: &Arc<App>, params: &Value) -> RpcResult {
    routed(app, |handle| engine::rules::run(app, handle, params))
        .ok_or_else(|| RpcError::new(-32004, "unsupported：legacy 引擎没有收件规则"))?
}

fn rules_server_status(app: &Arc<App>, params: &Value) -> RpcResult {
    routed(app, |handle| engine::server_rules::status(app, handle, params))
        .ok_or_else(|| RpcError::new(-32004, "unsupported：legacy 引擎没有服务器规则状态"))?
}

fn rules_put_on_server(app: &Arc<App>, params: &Value) -> RpcResult {
    routed(app, |handle| engine::server_rules::put(app, handle, params))
        .ok_or_else(|| RpcError::new(-32004, "unsupported：legacy 引擎不支持放到服务器"))?
}

fn rules_from_message(app: &Arc<App>, params: &Value) -> RpcResult {
    routed(app, |handle| engine::rules::from_message(app, handle, params))
        .ok_or_else(|| RpcError::new(-32004, "unsupported：legacy 引擎不支持据邮件建规则"))?
}

fn rules_from_thread(app: &Arc<App>, params: &Value) -> RpcResult {
    routed(app, |handle| engine::rules::from_thread(app, handle, params))
        .ok_or_else(|| RpcError::new(-32004, "unsupported：legacy 引擎不支持据会话建规则"))?
}

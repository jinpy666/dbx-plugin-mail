//! B3 填充：搜索域 RPC 路由。
//!
//! - `mail/search`：flectar 引擎走结构化编译 + `search_chronological_page`
//!   （`applied: 'server'`）；legacy 引擎回落 `mail/list` 的查询串语义
//!   （`applied: 'local'`，legacy 只支持子串/子集过滤）。
//! - `mail/searchServer`、`search/savedCounts`、`search/moveSaved`：只在
//!   flectar 引擎上有实现，legacy 统一 `-32004`。

use std::sync::Arc;

use serde_json::{json, Value};

use crate::{App, RpcError, RpcResult, engine, routed};

pub fn route(app: &Arc<App>, method: &str, params: &Value) -> Option<RpcResult> {
    match method {
        "mail/search" => Some(mail_search(app, params)),
        "mail/searchServer" => Some(routed(app, |handle| engine::search::search_server(app, handle, params)).unwrap_or_else(|| Err(unsupported("服务器搜索")))),
        "search/savedCounts" => Some(routed(app, |handle| engine::search::saved_counts(app, handle, params)).unwrap_or_else(|| Err(unsupported("保存搜索计数")))),
        "search/moveSaved" => Some(routed(app, |handle| engine::search::move_saved(app, handle, params)).unwrap_or_else(|| Err(unsupported("保存搜索排序")))),
        _ => None,
    }
}

fn unsupported(what: &str) -> RpcError {
    RpcError::new(-32004, format!("unsupported：legacy 引擎没有{what}"))
}

/// legacy 回落：把结构化条件编译成查询串，走 legacy `mail_list` 的 search
/// 语义；没有结构化条件时原样透传。`applied: 'local'` 告知前端这是本地子集。
fn mail_search(app: &Arc<App>, params: &Value) -> RpcResult {
    if let Some(result) = routed(app, |handle| engine::search::mail_search(app, handle, params)) {
        return result;
    }
    let mut legacy_params = params.clone();
    if let Ok(input) = engine::search::QueryInput::parse(params) {
        legacy_params["query"] = json!(input.to_core_string());
    }
    let mut response = crate::mail_list(app, &legacy_params)?;
    if let Some(object) = response.as_object_mut() {
        object.insert("applied".to_owned(), json!("local"));
    }
    Ok(response)
}

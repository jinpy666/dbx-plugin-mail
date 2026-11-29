//! 保存的搜索：core 存在全局 `Settings.saved_searches` 里。
//!
//! 一条保存搜索只有名称与查询串（与搜索框同一语法），可选绑定 mail profile。
//! 列表、保存、删除都走 core；legacy 引擎没有对应存储，dispatch 返回 `-32004`。

use std::sync::Arc;

use serde_json::{json, Value};

use super::EngineHandle;
use crate::{param_int, param_str, App, RpcError, RpcResult};

fn core_error(context: &str, error: flectar_mail_core::error::CoreError) -> RpcError {
    RpcError::internal(format!("{context}：{error}"))
}

/// `search/saved`：`{ items }`。
pub fn list(app: &Arc<App>, handle: &EngineHandle) -> RpcResult {
    let settings = app
        .rt
        .block_on(handle.core().get_settings())
        .map_err(|error| core_error("读取保存搜索失败", error))?;
    Ok(json!({ "items": settings.saved_searches }))
}

/// `search/save`：`{ id?, name, query, profileId? }` → `{ search }`。
pub fn save(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let id = params.get("id").and_then(Value::as_i64).filter(|id| *id > 0);
    let name = param_str(params, "name").trim().to_string();
    if name.is_empty() {
        return Err(RpcError::invalid("搜索名称不能为空"));
    }
    let query = param_str(params, "query").trim().to_string();
    if query.is_empty() {
        return Err(RpcError::invalid("搜索内容不能为空"));
    }
    let profile_id = params
        .get("profileId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned);
    let (_settings, search) = app
        .rt
        .block_on(
            handle
                .core()
                .save_search(id, name, query, profile_id),
        )
        .map_err(|error| core_error("保存搜索失败", error))?;
    Ok(json!({ "search": search }))
}

/// `search/delete`：`{ id }`。
pub fn delete(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let id = param_int(params, "id", 0);
    if id <= 0 {
        return Err(RpcError::invalid("缺少搜索 ID"));
    }
    app.rt
        .block_on(handle.core().delete_saved_search(id))
        .map_err(|error| core_error("删除保存搜索失败", error))?;
    Ok(json!({ "deleted": true }))
}

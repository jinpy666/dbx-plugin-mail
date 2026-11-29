//! B11 填充：`files/*` 与 `link/*`（云端文件存储域，与本地 `fs/*` 无关）。
//!
//! 方法体在 [`cloud`]（`#[path]` 挂载：本批次不得改 `engine/mod.rs`；集成
//! 时若在 engine/mod.rs 声明 `pub mod cloud;`，删除下面的 `#[path]` 行即可，
//! 函数签名不变）。
//!
//! 全部为 flectar 引擎能力；legacy 引擎下显式返回 `-32004`（标签/日历域同款）。
//!
//! 方法语义（camelCase，详见 `engine/cloud.rs` 模块注释）：
//! - `files/capabilities {}` → `{available, reason?, kinds, accounts, linkServices}`
//! - `files/list {accountId, path?, cursor?}` → `{items, cursor?, path, breadcrumb, offlineView, quota, canCreate}`
//! - `files/search {query, accountId?, mime?, minSize?, maxSize?}` → `{items, cursor?}`
//!   （数据源=本地缓存附件表；条目带 `source:"attachment"`）
//! - `files/download {id, source?, accountId?}` → `{dataBase64, mime, name}`
//!   （过大/不可预览时 -32006）
//! - `files/offlineSet {id, offline, accountId}` → `{ok}`
//! - `files/upload {accountId, path, name, dataBase64}` → `{item}`
//! - `link/list {}` → `{items}`；`link/add {config:{serverUrl, loginName, appPassword}}`
//!   → `{ok, service}`；`link/remove {id}` → `{ok}`
//! - `link/share {fileId, source?, accountId?, serviceId?}` → `{url, name, size, serviceId}`
//!   （无可用链接服务时 -32007）

use std::sync::Arc;

use serde_json::Value;

use crate::{App, RpcError, RpcResult, routed};

use crate::engine::cloud;

/// 非 flectar 引擎的统一拒绝（标签/日历域同款文案形状）。
fn unsupported() -> RpcError {
    RpcError::new(-32004, "unsupported：legacy 引擎没有云端文件存储")
}

macro_rules! engine_call {
    ($app:expr, $call:expr) => {
        routed($app, $call).ok_or_else(unsupported)?
    };
}

fn files_capabilities(app: &Arc<App>) -> RpcResult {
    engine_call!(app, |handle| cloud::capabilities(app, handle))
}

fn files_list(app: &Arc<App>, params: &Value) -> RpcResult {
    engine_call!(app, |handle| cloud::list(app, handle, params))
}

fn files_search(app: &Arc<App>, params: &Value) -> RpcResult {
    engine_call!(app, |handle| cloud::search(app, handle, params))
}

fn files_download(app: &Arc<App>, params: &Value) -> RpcResult {
    engine_call!(app, |handle| cloud::download(app, handle, params))
}

fn files_offline_set(app: &Arc<App>, params: &Value) -> RpcResult {
    engine_call!(app, |handle| cloud::offline_set(app, handle, params))
}

fn files_upload(app: &Arc<App>, params: &Value) -> RpcResult {
    engine_call!(app, |handle| cloud::upload(app, handle, params))
}

fn link_list(app: &Arc<App>) -> RpcResult {
    engine_call!(app, |handle| cloud::link_list(app, handle))
}

fn link_add(app: &Arc<App>, params: &Value) -> RpcResult {
    engine_call!(app, |handle| cloud::link_add(app, handle, params))
}

fn link_remove(app: &Arc<App>, params: &Value) -> RpcResult {
    engine_call!(app, |handle| cloud::link_remove(app, handle, params))
}

fn link_share(app: &Arc<App>, params: &Value) -> RpcResult {
    engine_call!(app, |handle| cloud::link_share(app, handle, params))
}

pub fn route(app: &Arc<App>, method: &str, params: &Value) -> Option<RpcResult> {
    match method {
        "files/capabilities" => Some(files_capabilities(app)),
        "files/list" => Some(files_list(app, params)),
        "files/search" => Some(files_search(app, params)),
        "files/download" => Some(files_download(app, params)),
        "files/offlineSet" => Some(files_offline_set(app, params)),
        "files/upload" => Some(files_upload(app, params)),
        "link/list" => Some(link_list(app)),
        "link/add" => Some(link_add(app, params)),
        "link/remove" => Some(link_remove(app, params)),
        "link/share" => Some(link_share(app, params)),
        _ => None,
    }
}

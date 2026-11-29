//! 标签域：`label/list|save|delete` 与 `mail/labels`（默认引擎）。

use std::sync::Arc;

use serde_json::Value;

use crate::{App, RpcError, RpcResult, engine, routed};

pub fn route(app: &Arc<App>, method: &str, params: &Value) -> Option<RpcResult> {
    match method {
        // 标签（默认引擎）
        "label/list" => Some(label_list(app)),
        "label/save" => Some(label_save(app, params)),
        "label/delete" => Some(label_delete(app, params)),
        "mail/labels" => Some(mail_labels(app, params)),
        _ => None,
    }
}

fn label_list(app: &Arc<App>) -> RpcResult {
    routed(app, |handle| engine::labels::list(app, handle))
        .ok_or_else(|| RpcError::new(-32004, "unsupported：legacy 引擎没有标签"))?
}

fn label_save(app: &Arc<App>, params: &Value) -> RpcResult {
    routed(app, |handle| engine::labels::save(app, handle, params))
        .ok_or_else(|| RpcError::new(-32004, "unsupported：legacy 引擎没有标签"))?
}

fn label_delete(app: &Arc<App>, params: &Value) -> RpcResult {
    routed(app, |handle| engine::labels::delete(app, handle, params))
        .ok_or_else(|| RpcError::new(-32004, "unsupported：legacy 引擎没有标签"))?
}

fn mail_labels(app: &Arc<App>, params: &Value) -> RpcResult {
    routed(app, |handle| engine::labels::assign(app, handle, params))
        .ok_or_else(|| RpcError::new(-32004, "unsupported：legacy 引擎没有标签"))?
}

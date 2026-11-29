//! 身份域：`identity/*`、`signature/*`、`snippet/*`（默认引擎）。
//!
//! 三族方法都只在 flectar 引擎上有存储；legacy 引擎统一返回 `-32004`
//! （unsupported），与 rules 域的处理一致。

use std::sync::Arc;

use serde_json::Value;

use crate::{App, RpcError, RpcResult, engine, routed};

pub fn route(app: &Arc<App>, method: &str, params: &Value) -> Option<RpcResult> {
    match method {
        // 发送身份/别名
        "identity/list" => Some(identity_list(app, params)),
        "identity/save" => Some(identity_save(app, params)),
        "identity/delete" => Some(identity_delete(app, params)),
        "identity/default" => Some(identity_default(app, params)),
        // 命名签名
        "signature/list" => Some(signature_list(app, params)),
        "signature/save" => Some(signature_save(app, params)),
        "signature/delete" => Some(signature_delete(app, params)),
        // 模板/快速回复
        "snippet/list" => Some(snippet_list(app)),
        "snippet/save" => Some(snippet_save(app, params)),
        "snippet/delete" => Some(snippet_delete(app, params)),
        "snippet/use" => Some(snippet_use(app, params)),
        _ => None,
    }
}

fn identity_list(app: &Arc<App>, params: &Value) -> RpcResult {
    routed(app, |handle| engine::identities::list(app, handle, params))
        .ok_or_else(|| RpcError::new(-32004, "unsupported：legacy 引擎没有发件身份"))?
}

fn identity_save(app: &Arc<App>, params: &Value) -> RpcResult {
    routed(app, |handle| engine::identities::save(app, handle, params))
        .ok_or_else(|| RpcError::new(-32004, "unsupported：legacy 引擎没有发件身份"))?
}

fn identity_delete(app: &Arc<App>, params: &Value) -> RpcResult {
    routed(app, |handle| engine::identities::delete(app, handle, params))
        .ok_or_else(|| RpcError::new(-32004, "unsupported：legacy 引擎没有发件身份"))?
}

fn identity_default(app: &Arc<App>, params: &Value) -> RpcResult {
    routed(app, |handle| engine::identities::set_default(app, handle, params))
        .ok_or_else(|| RpcError::new(-32004, "unsupported：legacy 引擎没有发件身份"))?
}

fn signature_list(app: &Arc<App>, params: &Value) -> RpcResult {
    routed(app, |handle| engine::signatures::list(app, handle, params))
        .ok_or_else(|| RpcError::new(-32004, "unsupported：legacy 引擎没有命名签名"))?
}

fn signature_save(app: &Arc<App>, params: &Value) -> RpcResult {
    routed(app, |handle| engine::signatures::save(app, handle, params))
        .ok_or_else(|| RpcError::new(-32004, "unsupported：legacy 引擎没有命名签名"))?
}

fn signature_delete(app: &Arc<App>, params: &Value) -> RpcResult {
    routed(app, |handle| engine::signatures::delete(app, handle, params))
        .ok_or_else(|| RpcError::new(-32004, "unsupported：legacy 引擎没有命名签名"))?
}

fn snippet_list(app: &Arc<App>) -> RpcResult {
    routed(app, |handle| engine::snippets::list(app, handle))
        .ok_or_else(|| RpcError::new(-32004, "unsupported：legacy 引擎没有模板"))?
}

fn snippet_save(app: &Arc<App>, params: &Value) -> RpcResult {
    routed(app, |handle| engine::snippets::save(app, handle, params))
        .ok_or_else(|| RpcError::new(-32004, "unsupported：legacy 引擎没有模板"))?
}

fn snippet_delete(app: &Arc<App>, params: &Value) -> RpcResult {
    routed(app, |handle| engine::snippets::delete(app, handle, params))
        .ok_or_else(|| RpcError::new(-32004, "unsupported：legacy 引擎没有模板"))?
}

fn snippet_use(app: &Arc<App>, params: &Value) -> RpcResult {
    routed(app, |handle| engine::snippets::use_snippet(app, handle, params))
        .ok_or_else(|| RpcError::new(-32004, "unsupported：legacy 引擎没有模板"))?
}

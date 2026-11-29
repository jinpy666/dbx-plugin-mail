//! 退订 / 拉黑域：`unsubscribe/*` 与 `block/*`（默认引擎）。

use std::sync::Arc;

use serde_json::Value;

use crate::{App, RpcError, RpcResult, engine, routed};

pub fn route(app: &Arc<App>, method: &str, params: &Value) -> Option<RpcResult> {
    match method {
        // 退订 / 拉黑（默认引擎）
        "unsubscribe/offer" => Some(unsubscribe_offer(app, params)),
        "unsubscribe/run" => Some(unsubscribe_run(app, params)),
        "block/offer" => Some(block_offer(app, params)),
        "block/sender" => Some(block_sender(app, params)),
        "block/unblock" => Some(block_unblock(app, params)),
        "block/list" => Some(block_list(app)),
        _ => None,
    }
}

fn unsubscribe_offer(app: &Arc<App>, params: &Value) -> RpcResult {
    routed(app, |handle| engine::safety::offer(app, handle, params))
        .ok_or_else(|| RpcError::new(-32004, "unsupported：legacy 引擎不支持退订"))?
}

fn unsubscribe_run(app: &Arc<App>, params: &Value) -> RpcResult {
    routed(app, |handle| engine::safety::run(app, handle, params))
        .ok_or_else(|| RpcError::new(-32004, "unsupported：legacy 引擎不支持退订"))?
}

fn block_offer(app: &Arc<App>, params: &Value) -> RpcResult {
    routed(app, |handle| engine::safety::block_offer(app, handle, params))
        .ok_or_else(|| RpcError::new(-32004, "unsupported：legacy 引擎不支持拉黑"))?
}

fn block_sender(app: &Arc<App>, params: &Value) -> RpcResult {
    routed(app, |handle| engine::safety::block(app, handle, params))
        .ok_or_else(|| RpcError::new(-32004, "unsupported：legacy 引擎不支持拉黑"))?
}

fn block_unblock(app: &Arc<App>, params: &Value) -> RpcResult {
    routed(app, |handle| engine::safety::unblock(app, handle, params))
        .ok_or_else(|| RpcError::new(-32004, "unsupported：legacy 引擎不支持拉黑"))?
}

fn block_list(app: &Arc<App>) -> RpcResult {
    routed(app, |handle| engine::safety::blocked(app, handle))
        .ok_or_else(|| RpcError::new(-32004, "unsupported：legacy 引擎不支持拉黑"))?
}

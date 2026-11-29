//! 撰写域：`compose/send`、草稿 `draft/list|save|delete` 与发件箱
//! `outbox/list|cancel|retry|delete`。

use std::sync::Arc;

use serde_json::Value;

use crate::{App, RpcResult, compose, engine, routed};

pub fn route(app: &Arc<App>, method: &str, params: &Value) -> Option<RpcResult> {
    match method {
        // 撰写
        "compose/send" => Some(compose_send(app, params)),
        "draft/list" => Some(draft_list(app, params)),
        "draft/save" => Some(draft_save(app, params)),
        "draft/delete" => Some(draft_delete(app, params)),
        "outbox/list" => Some(outbox_list(app, params)),
        "outbox/cancel" => Some(outbox_cancel(app, params)),
        "outbox/retry" => Some(outbox_retry(app, params)),
        "outbox/delete" => Some(outbox_delete(app, params)),
        _ => None,
    }
}

fn compose_send(app: &Arc<App>, params: &Value) -> RpcResult {
    if let Some(result) =
        routed(app, |handle| engine::compose::send(app, handle, params))
    {
        result
    } else {
        Ok(compose::send(Arc::clone(app), params)?)
    }
}

fn draft_list(app: &Arc<App>, params: &Value) -> RpcResult {
    if let Some(result) =
        routed(app, |handle| engine::compose::draft_list(app, handle, params))
    {
        result
    } else {
        Ok(compose::draft_list(app)?)
    }
}

fn draft_save(app: &Arc<App>, params: &Value) -> RpcResult {
    if let Some(result) =
        routed(app, |handle| engine::compose::draft_save(app, handle, params))
    {
        result
    } else {
        Ok(compose::draft_save(app, params)?)
    }
}

fn draft_delete(app: &Arc<App>, params: &Value) -> RpcResult {
    if let Some(result) =
        routed(app, |handle| engine::compose::draft_delete(app, handle, params))
    {
        result
    } else {
        Ok(compose::draft_delete(app, params)?)
    }
}

fn outbox_list(app: &Arc<App>, params: &Value) -> RpcResult {
    if let Some(result) =
        routed(app, |handle| engine::compose::outbox_list(app, handle, params))
    {
        result
    } else {
        Ok(compose::list(app)?)
    }
}

fn outbox_cancel(app: &Arc<App>, params: &Value) -> RpcResult {
    if let Some(result) =
        routed(app, |handle| engine::compose::outbox_cancel(app, handle, params))
    {
        result
    } else {
        Ok(compose::cancel(app, params)?)
    }
}

fn outbox_retry(app: &Arc<App>, params: &Value) -> RpcResult {
    if let Some(result) =
        routed(app, |handle| engine::compose::outbox_retry(app, handle, params))
    {
        result
    } else {
        Ok(compose::retry(app, params)?)
    }
}

fn outbox_delete(app: &Arc<App>, params: &Value) -> RpcResult {
    if let Some(result) =
        routed(app, |handle| engine::compose::outbox_delete(app, handle, params))
    {
        result
    } else {
        Ok(compose::delete(app, params)?)
    }
}

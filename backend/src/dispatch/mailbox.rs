//! 邮箱与同步域：`mailbox/list`、`sync/now`、`sync/status`、`mailbox/sync`，
//! 以及默认引擎的文件夹管理 `mailbox/create|rename|delete|hidden|synced`。

use std::sync::Arc;

use serde_json::{json, Value};

use crate::{App, RpcError, RpcResult, db, engine, routed};

pub fn route(app: &Arc<App>, method: &str, params: &Value) -> Option<RpcResult> {
    match method {
        // 文件夹
        "mailbox/list" => Some(mailbox_list(app, params)),

        // 同步（UI 用 sync/now，协议里 mailbox/sync 等价；flectar 下同一个实现）
        "sync/now" => Some(mailbox_sync(app, params)),
        "sync/status" => Some(sync_status(app)),
        "mailbox/sync" => Some(mailbox_sync(app, params)),

        // 文件夹管理（默认引擎）
        "mailbox/create" => Some(folder_create(app, params)),
        "mailbox/rename" => Some(folder_rename(app, params)),
        "mailbox/delete" => Some(folder_delete(app, params)),
        "mailbox/hidden" => Some(folder_hidden(app, params)),
        "mailbox/synced" => Some(folder_synced(app, params)),
        _ => None,
    }
}

fn mailbox_list(app: &Arc<App>, params: &Value) -> RpcResult {
    if let Some(result) =
        routed(app, |handle| engine::readonly::mailbox_list(app, handle, params))
    {
        result
    } else {
        let conn = app.db();
        let accounts = db::account_list(&conn)?;
        let mut items = Vec::new();
        for account in accounts {
            for mailbox in db::mailbox_list(&conn, account.id)? {
                items.push(mailbox);
            }
        }
        Ok(json!({ "items": items }))
    }
}

fn mailbox_sync(app: &Arc<App>, params: &Value) -> RpcResult {
    if let Some(result) =
        routed(app, |handle| engine::write::mailbox_sync(app, handle, params))
    {
        result
    } else {
        crate::sync_now(app, params)
    }
}

fn sync_status(app: &Arc<App>) -> RpcResult {
    if let Some(result) = routed(app, |handle| engine::write::sync_status(handle)) {
        return result;
    }
    let progress = app.syncing.snapshot();
    let running: Vec<i64> = progress.iter().map(|item| item.account_id).collect();
    let conn = app.db();
    Ok(json!({
        "running": running,
        "progress": progress,
        "log": db::sync_log_list(&conn, 40)?,
    }))
}

fn folder_create(app: &Arc<App>, params: &Value) -> RpcResult {
    routed(app, |handle| engine::folders::create(app, handle, params))
        .ok_or_else(|| RpcError::new(-32004, "unsupported：legacy 引擎不支持新建文件夹"))?
}

fn folder_rename(app: &Arc<App>, params: &Value) -> RpcResult {
    routed(app, |handle| engine::folders::rename(app, handle, params))
        .ok_or_else(|| RpcError::new(-32004, "unsupported：legacy 引擎不支持重命名文件夹"))?
}

fn folder_delete(app: &Arc<App>, params: &Value) -> RpcResult {
    routed(app, |handle| engine::folders::delete(app, handle, params))
        .ok_or_else(|| RpcError::new(-32004, "unsupported：legacy 引擎不支持删除文件夹"))?
}

fn folder_hidden(app: &Arc<App>, params: &Value) -> RpcResult {
    routed(app, |handle| engine::folders::hidden(app, handle, params))
        .ok_or_else(|| RpcError::new(-32004, "unsupported：legacy 引擎不支持隐藏文件夹"))?
}

fn folder_synced(app: &Arc<App>, params: &Value) -> RpcResult {
    routed(app, |handle| engine::folders::synced(app, handle, params))
        .ok_or_else(|| RpcError::new(-32004, "unsupported：legacy 引擎不支持文件夹同步开关"))?
}

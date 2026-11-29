//! B5 填充：`undo/*`、`notify/*`、`mail/readReceipt`、`mail/receiptStatus`。
//!
//! 全部为默认引擎能力：legacy（`MAIL_ENGINE=legacy` 或引擎启动失败）下显式
//! 返回 `-32004`，与 snooze/label 域的处理一致，不静默写旧库。实现见
//! `engine/undo.rs`、`engine/notifications.rs`、`engine/receipts.rs`。

use std::sync::Arc;

use serde_json::Value;

use crate::{App, RpcError, RpcResult, engine, routed};

const LEGACY_UNSUPPORTED: i64 = -32004;

pub fn route(app: &Arc<App>, method: &str, params: &Value) -> Option<RpcResult> {
    match method {
        // 通用撤销
        "undo/last" => Some(with_engine(app, engine::undo::undo_last)),
        "undo/action" => Some(with_engine(app, |app, handle| {
            engine::undo::undo_action(app, handle, params)
        })),
        // 应用内通知中心（插件只取数据，不自派发系统通知）
        "notify/list" => Some(with_engine(app, |app, handle| {
            engine::notifications::notify_list(app, handle, params)
        })),
        "notify/dismiss" => Some(with_engine(app, |app, handle| {
            engine::notifications::notify_dismiss(app, handle, params)
        })),
        "notify/read" => Some(with_engine(app, |app, handle| {
            engine::notifications::notify_read(app, handle, params)
        })),
        // 已读回执（RFC 8098）：状态查询 + 一次性应答
        "mail/receiptStatus" => Some(with_engine(app, |app, handle| {
            engine::receipts::status(app, handle, params)
        })),
        "mail/readReceipt" => Some(with_engine(app, |app, handle| {
            engine::receipts::answer(app, handle, params)
        })),
        _ => None,
    }
}

/// 引擎可用时执行；legacy 档显式拒绝（这些能力没有旧实现可回退）。
fn with_engine(
    app: &Arc<App>,
    call: impl FnOnce(&Arc<App>, &engine::EngineHandle) -> RpcResult,
) -> RpcResult {
    routed(app, |handle| call(app, handle))
        .ok_or_else(|| RpcError::new(LEGACY_UNSUPPORTED, "unsupported：legacy 引擎没有撤销/通知/回执能力"))?
}

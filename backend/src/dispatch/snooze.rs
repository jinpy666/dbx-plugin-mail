//! B2 填充：mail/snooze|unsnooze|snoozed|reminder* 与 outbox/scheduled|reschedule|sendNow|cancelScheduled。
//!
//! 全部为默认引擎能力：legacy（`MAIL_ENGINE=legacy` 或引擎启动失败）下
//! 显式返回 `-32004`，与 label/* 的处理一致，不静默写旧库。

use std::sync::Arc;

use serde_json::Value;

use crate::{App, RpcError, RpcResult, engine, routed};

const LEGACY_UNSUPPORTED: i64 = -32004;

pub fn route(app: &Arc<App>, method: &str, params: &Value) -> Option<RpcResult> {
    match method {
        // 稍后处理（Snooze）
        "mail/snooze" => Some(with_engine(app, |app, handle| engine::snooze::snooze(app, handle, params))),
        "mail/unsnooze" => Some(with_engine(app, |app, handle| engine::snooze::unsnooze(app, handle, params))),
        "mail/snoozed" => Some(with_engine(app, |app, handle| engine::snooze::snoozed_list(app, handle, params))),
        // 回复提醒
        "mail/reminderSet" => Some(with_engine(app, |app, handle| engine::reminders::reminder_set(app, handle, params))),
        "mail/reminderDismiss" => Some(with_engine(app, |app, handle| engine::reminders::reminder_dismiss(app, handle, params))),
        "mail/reminders" => Some(with_engine(app, engine::reminders::reminders_list)),
        // 定时发送
        "outbox/scheduled" => Some(with_engine(app, engine::scheduled::scheduled_list)),
        "outbox/reschedule" => Some(with_engine(app, |app, handle| engine::scheduled::reschedule(app, handle, params))),
        "outbox/sendNow" => Some(with_engine(app, |app, handle| engine::scheduled::send_now(app, handle, params))),
        "outbox/cancelScheduled" => Some(with_engine(app, |app, handle| engine::scheduled::cancel(app, handle, params))),
        // 侧栏三个区块的徽标计数（一次调用取齐）
        "mail/laterCounts" => Some(with_engine(app, later_counts)),
        _ => None,
    }
}

/// `mail/laterCounts`：已稍后 / 提醒 / 已定时三条计数，侧栏一次拉齐。
fn later_counts(app: &Arc<App>, handle: &engine::EngineHandle) -> RpcResult {
    let snoozed = engine::snooze::snoozed_count(app, handle)?;
    let reminders = engine::reminders::reminders_count(app, handle)?;
    let scheduled = engine::scheduled::scheduled_count(app, handle)?;
    let take = |value: Value, key: &str| value.get(key).and_then(Value::as_i64).unwrap_or(0);
    Ok(serde_json::json!({
        "snoozed": take(snoozed, "count"),
        "reminders": take(reminders, "count"),
        "scheduled": take(scheduled, "count"),
    }))
}

/// 引擎可用时执行；legacy 档显式拒绝（这些能力没有旧实现可回退）。
fn with_engine(
    app: &Arc<App>,
    call: impl FnOnce(&Arc<App>, &engine::EngineHandle) -> RpcResult,
) -> RpcResult {
    routed(app, |handle| call(app, handle))
        .ok_or_else(|| RpcError::new(LEGACY_UNSUPPORTED, "unsupported：legacy 引擎没有稍后处理能力"))?
}

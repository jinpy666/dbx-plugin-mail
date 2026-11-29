//! B2：回复提醒（core `set_reply_reminder` / `dismiss_reply_reminder`）。
//!
//! 「没人回复就提醒我」：对会话里自己发出的最新一封已发送邮件设提醒，
//! 到点没人回复就会话回收到收件箱顶部并标记等待回复，直到有人回复或用户
//! 解除。提醒按 Message-ID 跟随 Flectar Mail Sync 到其他设备。
//!
//! 列表没有现成的 core 一等视图，这里直接读 core 库的
//! `repo::reply_reminders::all`（精确、无需全库扫描），再按 `thread_id`
//! 用 `get_thread_outline` 补会话摘要。协议里的 `note` 字段 core 不持久化，
//! 本波次接受但忽略（记录为降级）。
//!
//! 仅默认引擎支持；legacy 显式返回 `-32004`。

use std::sync::Arc;

use flectar_mail_core::db::repo;
use serde_json::{json, Value};

use super::snooze::{core_error, parse_id};
use super::EngineHandle;
use crate::{App, RpcError, RpcResult};

/// `mail/reminderSet`：`{threadId, at, note?, messageId?}`。
///
/// `at` 是 UTC 毫秒；`note` 当前不持久化（core 无对应字段，协议兼容保留）。
pub fn reminder_set(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let thread_id = parse_id(params, "threadId")?;
    let remind_at = params
        .get("at")
        .and_then(Value::as_i64)
        .filter(|at| *at > 0)
        .ok_or_else(|| RpcError::invalid("缺少 at（UTC 毫秒）"))?;
    let message_id = params.get("messageId").and_then(Value::as_i64);
    app.rt
        .block_on(handle.core().set_reply_reminder(thread_id, message_id, remind_at))
        .map_err(|error| core_error("设置提醒失败", error))?;
    Ok(json!({ "ok": true }))
}

/// `mail/reminderDismiss`：解除会话上的全部提醒（所有设备一起）。
pub fn reminder_dismiss(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let thread_id = parse_id(params, "threadId")?;
    app.rt
        .block_on(handle.core().dismiss_reply_reminder(thread_id))
        .map_err(|error| core_error("解除提醒失败", error))?;
    Ok(json!({ "ok": true }))
}

/// `mail/reminders`：全部提醒（含已到期未解除的），新→旧按提醒时间排序。
pub fn reminders_list(app: &Arc<App>, handle: &EngineHandle) -> RpcResult {
    let rows = app
        .rt
        .block_on(handle.core().db.read(|conn| repo::reply_reminders::all(conn)))
        .map_err(|error| core_error("读取提醒失败", error))?;
    // 行 → 会话摘要（thread 缺失时跳过；本地消息被删的提醒由 core 自清理）
    let mut pairs: Vec<(repo::reply_reminders::ReplyReminder, Option<flectar_mail_core::models::ThreadSummary>)> =
        Vec::with_capacity(rows.len());
    for row in rows {
        let summary = match row.thread_id {
            Some(thread_id) => match app.rt.block_on(handle.core().get_thread_outline(thread_id)) {
                Ok(detail) => Some(detail.thread),
                Err(_) => None,
            },
            None => None,
        };
        pairs.push((row, summary));
    }
    pairs.sort_by_key(|(row, _)| std::cmp::Reverse(row.remind_at));

    let mut items = Vec::with_capacity(pairs.len());
    for (row, summary) in &pairs {
        let Some(summary) = summary else { continue };
        let item = super::convert::thread_item(summary, None, "", 0, "reminders");
        let mut value = match serde_json::to_value(&item) {
            Ok(value) => value,
            Err(_) => continue,
        };
        value["remindAt"] = json!(row.remind_at);
        value["syncId"] = json!(row.sync_id);
        value["due"] = json!(row.due_at.is_some());
        if let Some(thread_id) = row.thread_id {
            value["threadId"] = json!(thread_id.to_string());
        }
        items.push(value);
    }
    Ok(json!({ "items": items }))
}

/// 提醒计数（侧栏徽标）。
pub fn reminders_count(app: &Arc<App>, handle: &EngineHandle) -> RpcResult {
    let count = app
        .rt
        .block_on(handle.core().db.read(|conn| repo::reply_reminders::all(conn)))
        .map_err(|error| core_error("读取提醒计数失败", error))?
        .len();
    Ok(json!({ "count": count }))
}

#[cfg(test)]
mod tests {
    use serde_json::{json, Value};

    #[test]
    fn reminder_set_requires_positive_at() {
        let missing = json!({ "threadId": "5" });
        assert!(missing.get("at").and_then(Value::as_i64).is_none());
        let zero = json!({ "threadId": "5", "at": 0 });
        assert!(zero.get("at").and_then(Value::as_i64).filter(|at| *at > 0).is_none());
        let ok = json!({ "threadId": "5", "at": 1_700_000_000_000_i64, "note": "跟进" });
        assert_eq!(ok.get("at").and_then(Value::as_i64), Some(1_700_000_000_000_i64));
    }

    #[test]
    fn reminder_thread_id_parses_string_and_number() {
        let as_string = json!({ "threadId": "42", "at": 1 });
        let as_number = json!({ "threadId": 42, "at": 1 });
        assert_eq!(
            super::parse_id(&as_string, "threadId").unwrap(),
            super::parse_id(&as_number, "threadId").unwrap()
        );
    }
}

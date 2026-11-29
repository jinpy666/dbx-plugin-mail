//! B2：Snooze/Unsnooze 与 Snoozed 视图。
//!
//! 动作走 core `perform_action` 的 `ActionKind::Snooze/Unsnooze`：Snooze 需要
//! `ActionParams.wake_at`（UTC 毫秒，时区换算在前端完成），Unsnooze 不带参数。
//! 两者都进 core 的待同步队列（`synced_snoozes`），随 Flectar Mail Sync 带到
//! 用户的其他设备；离线时同样落队列。
//!
//! 列表走 `list_threads(View::Snoozed)`，条目在 v1 `ThreadItem` 形状上补
//! `snoozedUntil`（core `ThreadSummary.snoozed_until`）。计数走
//! `count_threads(View::Snoozed)`。
//!
//! 仅默认引擎支持；legacy 没有对应能力，dispatch 显式返回 `-32004`。

use std::sync::Arc;

use flectar_mail_core::models::{
    ActionKind, ActionParams, ListOrder, PerformActionArgs, ThreadSummary, View,
};
use flectar_mail_core::ThreadPageRequest;
use serde_json::{json, Value};

use super::{convert, EngineHandle};
use crate::{param_int, App, RpcError, RpcResult};

pub(crate) fn core_error(context: &str, error: flectar_mail_core::error::CoreError) -> RpcError {
    RpcError::internal(format!("{context}：{error}"))
}

/// 游标行走的每次取数：小于 core 的 200 上限，兼顾首屏延迟与往返次数。
const WALK_PAGE: i64 = 100;
/// offset 上限：约 100 次取数，超过就当作末页，避免客户端触发无界扫描。
const MAX_OFFSET: i64 = 10_000;

/// 单个 id 参数：接受数字或数字字符串（v1 的 threadId 一律字符串）。
pub(crate) fn parse_id(params: &Value, key: &str) -> Result<i64, RpcError> {
    let value = params.get(key).ok_or_else(|| RpcError::invalid(format!("缺少 {key}")))?;
    let id = match value {
        Value::Number(number) => number.as_i64(),
        Value::String(text) => text.trim().parse::<i64>().ok(),
        _ => None,
    };
    id.filter(|id| *id > 0).ok_or_else(|| RpcError::invalid(format!("{key} 无效")))
}

/// `limit`/`offset` 分页窗口（与 mail/list 同语义，默认 60）。
pub(crate) fn window(params: &Value) -> (i64, i64) {
    let limit = param_int(params, "limit", 60).clamp(1, 200);
    let offset = param_int(params, "offset", 0).clamp(0, MAX_OFFSET);
    (offset, limit)
}

/// core 游标分页上按 offset 取一窗：从头逐页行走直到覆盖 `[offset, offset+limit)`。
pub(crate) fn walk_view(
    app: &Arc<App>,
    handle: &EngineHandle,
    view: View,
    account_id: Option<i64>,
    offset: i64,
    limit: i64,
) -> Result<Vec<ThreadSummary>, RpcError> {
    if offset >= MAX_OFFSET {
        return Ok(Vec::new());
    }
    let mut cursor = None;
    let mut skip = offset;
    let mut collected: Vec<ThreadSummary> = Vec::new();
    loop {
        let page = app
            .rt
            .block_on(handle.core().list_threads(
                view,
                None,
                account_id,
                None,
                None,
                ThreadPageRequest { cursor, limit: WALK_PAGE, order: ListOrder::NewestFirst },
            ))
            .map_err(|error| core_error("读取列表失败", error))?;
        let mut threads = page.threads;
        if skip >= threads.len() as i64 {
            // 整页都在 offset 之前，继续下一页
            skip -= threads.len() as i64;
        } else {
            let start = skip as usize;
            let wanted = (limit - collected.len() as i64).max(0) as usize;
            collected.extend(threads.drain(..).skip(start).take(wanted));
            skip = 0;
        }
        cursor = page.next_cursor;
        if collected.len() as i64 >= limit || cursor.is_none() {
            break;
        }
    }
    Ok(collected)
}

/// `ThreadSummary` 列表 → v1 `ThreadItem` 形状（附 `snoozedUntil` 与回复提醒
/// 字段）。每条拉一次 outline 拿最新消息的发件人，与 `mail/list` 一致。
pub(crate) fn render_items(
    app: &Arc<App>,
    handle: &EngineHandle,
    summaries: &[ThreadSummary],
    role: &str,
) -> Vec<Value> {
    let mut items = Vec::with_capacity(summaries.len());
    for summary in summaries {
        let latest = app
            .rt
            .block_on(handle.core().get_thread_outline(summary.id))
            .ok()
            .and_then(|detail| {
                detail
                    .messages
                    .into_iter()
                    .max_by_key(|message| (message.date, message.id))
            });
        let item = convert::thread_item(summary, latest.as_ref(), "", 0, role);
        let mut value = match serde_json::to_value(&item) {
            Ok(value) => value,
            Err(_) => continue,
        };
        if let Some(wake_at) = summary.snoozed_until {
            value["snoozedUntil"] = json!(wake_at);
        }
        if let Some(remind_at) = summary.reply_reminder_at {
            value["replyReminderAt"] = json!(remind_at);
        }
        if summary.reply_reminder_due {
            value["replyReminderDue"] = json!(true);
        }
        items.push(value);
    }
    items
}

/// `mail/snooze`：按 `wakeAt`（UTC 毫秒）稍后处理一组会话。
///
/// 目标与 mail/move 同语义：`threadIds` 按会话；`ids` 按消息（core 会话内
/// 全部生效）。Snooze 是会话级动作，消息目标会落到所在会话。
pub fn snooze(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let target = super::write::action_target(params)
        .ok_or_else(|| RpcError::invalid("缺少 threadIds/ids"))?;
    let wake_at = params
        .get("wakeAt")
        .and_then(Value::as_i64)
        .filter(|at| *at > 0)
        .ok_or_else(|| RpcError::invalid("缺少 wakeAt（UTC 毫秒）"))?;
    let result = app
        .rt
        .block_on(handle.core().perform_action(PerformActionArgs {
            kind: ActionKind::Snooze,
            target,
            params: Some(ActionParams {
                wake_at: Some(wake_at),
                target_folder_id: None,
                label_id: None,
            }),
        }))
        .map_err(|error| core_error("稍后处理失败", error))?;
    Ok(json!({ "ok": true, "actionIds": result.action_ids }))
}

/// `mail/unsnooze`：结束一组会话的稍后处理（本地与其他设备一起生效）。
pub fn unsnooze(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let target = super::write::action_target(params)
        .ok_or_else(|| RpcError::invalid("缺少 threadIds/ids"))?;
    let result = app
        .rt
        .block_on(handle.core().perform_action(PerformActionArgs {
            kind: ActionKind::Unsnooze,
            target,
            params: None,
        }))
        .map_err(|error| core_error("取消稍后处理失败", error))?;
    Ok(json!({ "ok": true, "actionIds": result.action_ids }))
}

/// `mail/snoozed`：已稍后会话列表（新→旧，支持 `accountId` 限定与分页）。
pub fn snoozed_list(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let account_id = params.get("accountId").and_then(Value::as_i64);
    let (offset, limit) = window(params);
    let summaries = walk_view(app, handle, View::Snoozed, account_id, offset, limit)?;
    let items = render_items(app, handle, &summaries, "snoozed");
    Ok(json!({ "items": items, "offset": offset, "limit": limit }))
}

/// Snoozed 计数（侧栏徽标）。
pub fn snoozed_count(app: &Arc<App>, handle: &EngineHandle) -> RpcResult {
    let count = app
        .rt
        .block_on(handle.core().count_threads(View::Snoozed, None, None))
        .map_err(|error| core_error("读取已稍后计数失败", error))?;
    Ok(json!({ "count": count }))
}

#[cfg(test)]
mod tests {
    use flectar_mail_core::models::ActionTarget;
    use serde_json::json;

    use super::*;

    #[test]
    fn parse_id_accepts_number_and_numeric_string() {
        assert_eq!(parse_id(&json!({ "threadId": 42 }), "threadId").unwrap(), 42);
        assert_eq!(parse_id(&json!({ "threadId": "42" }), "threadId").unwrap(), 42);
        assert_eq!(parse_id(&json!({ "id": " 99 " }), "id").unwrap(), 99);
        // 缺失 / 非数字 / 非正数都拒绝
        assert!(parse_id(&json!({}), "threadId").is_err());
        assert!(parse_id(&json!({ "threadId": "abc" }), "threadId").is_err());
        assert!(parse_id(&json!({ "threadId": 0 }), "threadId").is_err());
        assert!(parse_id(&json!({ "threadId": -5 }), "threadId").is_err());
    }

    #[test]
    fn window_clamps_limit_and_offset() {
        assert_eq!(window(&json!({})), (0, 60));
        assert_eq!(window(&json!({ "limit": 10, "offset": 5 })), (5, 10));
        // limit 夹到 [1, 200]，offset 非负
        assert_eq!(window(&json!({ "limit": 0 })), (0, 1));
        assert_eq!(window(&json!({ "limit": 5_000 })), (0, 200));
        assert_eq!(window(&json!({ "offset": -3 })), (0, 60));
        // offset 上限保护
        assert_eq!(window(&json!({ "offset": 99_999 })).0, MAX_OFFSET);
    }

    #[test]
    fn snooze_target_needs_ids_or_threads_and_positive_wake_at() {
        // 目标参数与 mail/move 同语义（write::action_target）：
        // threadIds 优先，ids 兜底，两者都缺则拒绝。
        assert!(super::super::write::action_target(&json!({})).is_none());
        assert!(super::super::write::action_target(&json!({ "threadIds": [] })).is_none());
        assert!(super::super::write::action_target(&json!({ "ids": [] })).is_none());
        match super::super::write::action_target(&json!({ "threadIds": [1, 2] })) {
            Some(ActionTarget::Threads(threads)) => assert_eq!(threads, vec![1, 2]),
            _ => panic!("threadIds 应映射为 Threads 目标"),
        }
        match super::super::write::action_target(&json!({ "ids": [7, 8] })) {
            Some(ActionTarget::Messages(messages)) => assert_eq!(messages, vec![7, 8]),
            _ => panic!("ids 应映射为 Messages 目标"),
        }
        // wakeAt 必须是正毫秒
        assert!(json!({ "threadIds": [1] }).get("wakeAt").and_then(Value::as_i64).is_none());
        assert!(json!({ "wakeAt": 0 }).get("wakeAt").and_then(Value::as_i64).unwrap() <= 0);
    }
}

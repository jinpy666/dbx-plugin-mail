//! B2：定时发送视图（core `scheduled_sends` / `reschedule_send` / `send_now`
//! / `cancel_scheduled_send`）。
//!
//! 定时发送的草稿进 core 的 Scheduled 视图（`View::Scheduled`）；这里的四个
//! 方法是视图数据与三个运维动作：
//! - `outbox/scheduled`：全部定时发送（附草稿主题/收件人，便于列表展示）；
//! - `outbox/reschedule {id, sendAt}`：`id` 是 `actionId`，core 需要成对的
//!   `draftId`，缺省时从 `scheduled_sends()` 反查；
//! - `outbox/sendNow {id}`：立即发送，返回是否已开始投递；
//! - `outbox/cancelScheduled {id}`：停止定时，邮件回到草稿（core 语义）。
//!   `outbox/cancel` 已被 legacy 发件箱占用，故用独立方法名。
//!
//! 仅默认引擎支持；legacy 显式返回 `-32004`。

use std::sync::Arc;

use serde_json::{json, Value};

use super::snooze::{core_error, parse_id};
use super::EngineHandle;
use crate::{App, RpcError, RpcResult};

/// `outbox/scheduled`：定时发送列表（新→旧按 sendAt），条目附草稿摘要。
pub fn scheduled_list(app: &Arc<App>, handle: &EngineHandle) -> RpcResult {
    let sends = app
        .rt
        .block_on(handle.core().scheduled_sends())
        .map_err(|error| core_error("读取定时发送失败", error))?;
    let mut items = Vec::with_capacity(sends.len());
    for send in sends {
        // 草稿摘要拿不到（已发出/已删除）不阻塞列表，只是主题/收件人留空。
        let draft = app
            .rt
            .block_on(handle.core().get_draft(send.draft_id))
            .ok();
        let to_emails: Vec<String> = draft
            .as_ref()
            .map(|d| d.to.iter().map(|addr| addr.email.clone()).collect())
            .unwrap_or_default();
        let item = json!({
            "actionId": send.action_id,
            "draftId": send.draft_id,
            "threadId": send.thread_id.map(|id| id.to_string()).unwrap_or_default(),
            "accountId": send.account_id,
            "sendAt": send.send_at,
            "state": send.state,
            "error": send.error.unwrap_or_default(),
            "subject": draft.as_ref().map(|d| d.subject.clone()).unwrap_or_default(),
            "to": to_emails,
        });
        items.push(item);
    }
    items.sort_by_key(|item| {
        let send_at = item.get("sendAt").and_then(Value::as_i64).unwrap_or(0);
        std::cmp::Reverse(send_at)
    });
    Ok(json!({ "items": items }))
}

/// 从定时发送列表反查 action id 对应的 draft id（运维动作都要成对的 id）。
fn draft_id_of(
    app: &Arc<App>,
    handle: &EngineHandle,
    action_id: i64,
) -> Result<Option<i64>, RpcError> {
    let sends = app
        .rt
        .block_on(handle.core().scheduled_sends())
        .map_err(|error| core_error("读取定时发送失败", error))?;
    Ok(sends
        .iter()
        .find(|send| send.action_id == action_id)
        .map(|send| send.draft_id))
}

/// 运维动作的 id 解析：协议传 `id`（actionId），可选 `draftId` 直传免反查。
fn action_and_draft(
    app: &Arc<App>,
    handle: &EngineHandle,
    params: &Value,
) -> Result<(i64, i64), RpcError> {
    let action_id = parse_id(params, "id")?;
    let draft_id = match params.get("draftId") {
        Some(Value::Number(_)) | Some(Value::String(_)) => parse_id(params, "draftId")?,
        _ => draft_id_of(app, handle, action_id)?
            .ok_or_else(|| RpcError::invalid("定时发送不存在或已结束"))?,
    };
    Ok((action_id, draft_id))
}

/// `outbox/reschedule {id, sendAt}`：把定时发送挪到新时间。
pub fn reschedule(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let send_at = params
        .get("sendAt")
        .and_then(Value::as_i64)
        .filter(|at| *at > 0)
        .ok_or_else(|| RpcError::invalid("缺少 sendAt（UTC 毫秒）"))?;
    let (action_id, draft_id) = action_and_draft(app, handle, params)?;
    app.rt
        .block_on(handle.core().reschedule_send(action_id, draft_id, send_at))
        .map_err(|error| core_error("改期失败", error))?;
    Ok(json!({ "ok": true }))
}

/// `outbox/sendNow {id}`：立即发送。`started=false` 表示发送已不在等待
/// （可能已发出或已被取消），前端按失败提示而不是谎称成功。
pub fn send_now(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let (action_id, _draft_id) = action_and_draft(app, handle, params)?;
    let started = app
        .rt
        .block_on(handle.core().send_now(action_id))
        .map_err(|error| core_error("立即发送失败", error))?;
    Ok(json!({ "ok": started, "started": started }))
}

/// `outbox/cancelScheduled {id}`：停止定时发送，邮件回到草稿。
/// `status`：`cancelled` / `mayStillGoOut`（另一设备可能仍会发出）/ 
/// `notScheduled`（本就没有等待的发送）。
pub fn cancel(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let (_action_id, draft_id) = action_and_draft(app, handle, params)?;
    let outcome = app
        .rt
        .block_on(handle.core().cancel_scheduled_send(draft_id))
        .map_err(|error| core_error("取消定时发送失败", error))?;
    let status = match outcome {
        flectar_mail_core::models::CancelledSend::Cancelled => "cancelled",
        flectar_mail_core::models::CancelledSend::MayStillGoOut => "mayStillGoOut",
        flectar_mail_core::models::CancelledSend::NotScheduled => "notScheduled",
    };
    Ok(json!({ "ok": status != "notScheduled", "status": status }))
}

/// 定时发送计数（侧栏徽标）。
pub fn scheduled_count(app: &Arc<App>, handle: &EngineHandle) -> RpcResult {
    let count = app
        .rt
        .block_on(handle.core().scheduled_sends())
        .map_err(|error| core_error("读取定时发送计数失败", error))?
        .len();
    Ok(json!({ "count": count }))
}

#[cfg(test)]
mod tests {
    use serde_json::{json, Value};

    #[test]
    fn reschedule_requires_positive_send_at() {
        let missing = json!({ "id": 1 });
        assert!(missing.get("sendAt").and_then(Value::as_i64).is_none());
        let ok = json!({ "id": 1, "sendAt": 1_800_000_000_000_i64 });
        assert_eq!(ok.get("sendAt").and_then(Value::as_i64), Some(1_800_000_000_000_i64));
    }

    #[test]
    fn draft_id_param_accepts_number_and_string() {
        // 显式传 draftId（数字或字符串）时不需要反查
        for value in [json!({ "id": 7, "draftId": 99 }), json!({ "id": "7", "draftId": "99" })] {
            let parsed = super::parse_id(&value, "draftId").unwrap();
            assert_eq!(parsed, 99);
        }
        // 缺省走反查路径：这里只验证「缺了不误读成 0」
        let none = json!({ "id": 7 });
        assert!(none.get("draftId").is_none());
    }
}

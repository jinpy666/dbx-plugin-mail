//! B5：已读回执应答（core `answer_read_receipt`，RFC 8098 / MDN）。
//!
//! 发件人请求已读回执（`Disposition-Notification-To`）时，core 在入库时把
//! 请求解析成 `MessageDetail.receipt_request`（`receipt_to` + 是否必须用户
//! 确认 `needs_confirmation`）。应答是**一次性**的：core `mark_receipt_handled`
//! 写 `receipt_handled=1` 后 `receipt_request` 变为 `None`，且应答动作进
//! pending_actions（`read_receipt`），随 Flectar Mail Sync 到服务器与其他设备，
//! 不会重复询问。
//!
//! 协议：
//! - `mail/receiptStatus {messageId}` → `{ok, requested, answered,
//!   needsConfirmation, to}`：`requested` 是「现在还可以应答」（core 的
//!   answerable 判定：未处理过、非草稿/外发、不在垃圾邮件/废纸篓、发件人
//!   未被拉黑等）；`answered` 是本地库的 `receipt_handled` 标记（供前端
//!   「只应答一次」的本地记录兜底）。
//! - `mail/readReceipt {messageId, answer: 'send'|'decline'}` → `{ok}`：
//!   `send` 以用户同意（`user_agreed: true`）发出回执；`decline` 拒绝且不再
//!   询问。core 对必须确认的请求会校验 user_agreed，这里 UI 只有两个显式
//!   按钮，用户点「发送」即同意，恒为 true。
//!
//! 仅默认引擎支持；legacy 显式返回 `-32004`（见 dispatch/feedback.rs）。

use std::sync::Arc;

use flectar_mail_core::db::repo;
use flectar_mail_core::models::ReceiptAnswer;
use serde_json::{json, Value};

use super::snooze::{core_error, parse_id};
use super::EngineHandle;
use crate::{App, RpcError, RpcResult};

/// `mail/receiptStatus {messageId}` → `{ok, requested, answered, ...}`。
pub fn status(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let message_id = parse_id(params, "messageId")?;
    let core = handle.core();
    let (request, answered) = app
        .rt
        .block_on(core.db.read(move |conn| receipt_state(conn, message_id)))
        .map_err(|error| core_error("读取回执状态失败", error))?;
    let Some(request) = request else {
        return Ok(json!({
            "ok": true, "requested": false, "answered": answered,
            "needsConfirmation": false, "to": [],
        }));
    };
    Ok(json!({
        "ok": true,
        "requested": true,
        "answered": answered,
        "needsConfirmation": request.needs_confirmation,
        "to": request.to.iter().map(|address| address.email.clone()).collect::<Vec<_>>(),
    }))
}

/// `mail/readReceipt {messageId, answer}` → `{ok}`。
pub fn answer(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let message_id = parse_id(params, "messageId")?;
    let answer = parse_answer(params)?;
    app.rt
        .block_on(handle.core().answer_read_receipt(message_id, answer))
        .map_err(|error| core_error("应答回执失败", error))?;
    Ok(json!({ "ok": true }))
}

/// `answer` 参数：`'send' | 'decline'`（大小写容错）。send 恒带用户同意
/// （UI 的两个按钮都是显式选择）。
fn parse_answer(params: &Value) -> Result<ReceiptAnswer, RpcError> {
    let raw = params
        .get("answer")
        .and_then(Value::as_str)
        .map(str::trim)
        .map(str::to_ascii_lowercase)
        .ok_or_else(|| RpcError::invalid("缺少 answer（send | decline）"))?;
    match raw.as_str() {
        "send" | "send_receipt" | "yes" => Ok(ReceiptAnswer::Send { user_agreed: true }),
        "decline" | "no" => Ok(ReceiptAnswer::Decline),
        _ => Err(RpcError::invalid(format!("answer 无效：{raw}"))),
    }
}

/// (现在还可应答的请求, 本地已处理标记)。
type ReceiptState = (
    Option<flectar_mail_core::models::ReceiptRequest>,
    bool,
);

/// core 的 answerable 判定（`repo::messages::detail` 的 `receipt_request`）
/// + 本地 `receipt_handled` 标记。消息不存在时两者都是否。
fn receipt_state(
    conn: &rusqlite::Connection,
    message_id: i64,
) -> flectar_mail_core::error::Result<ReceiptState> {
    use rusqlite::OptionalExtension;
    let exists = conn
        .query_row(
            "SELECT 1 FROM messages WHERE id = ?1",
            rusqlite::params![message_id],
            |row| row.get::<_, i64>(0),
        )
        .optional()
        .map_err(flectar_mail_core::error::CoreError::from)?
        .is_some();
    if !exists {
        return Ok((None, false));
    }
    let detail = repo::messages::detail(conn, message_id)?;
    let answered = conn
        .query_row(
            "SELECT receipt_to IS NOT NULL AND receipt_handled = 1 FROM messages WHERE id = ?1",
            rusqlite::params![message_id],
            |row| row.get::<_, i64>(0),
        )
        .map(|flag| flag != 0)
        .unwrap_or(false);
    Ok((detail.receipt_request, answered))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_answer_accepts_canonical_forms() {
        assert!(matches!(
            parse_answer(&json!({ "answer": "send" })).unwrap(),
            ReceiptAnswer::Send { user_agreed: true }
        ));
        assert!(matches!(
            parse_answer(&json!({ "answer": "Send" })).unwrap(),
            ReceiptAnswer::Send { user_agreed: true }
        ));
        assert!(matches!(
            parse_answer(&json!({ "answer": "decline" })).unwrap(),
            ReceiptAnswer::Decline
        ));
    }

    #[test]
    fn parse_answer_rejects_unknown_and_missing() {
        assert!(parse_answer(&json!({ "answer": "maybe" })).is_err());
        assert!(parse_answer(&json!({})).is_err());
        assert!(parse_answer(&json!({ "answer": 1 })).is_err());
    }

    #[test]
    fn receipt_state_missing_message_is_empty() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE messages (id INTEGER PRIMARY KEY);").unwrap();
        let state = receipt_state(&conn, 404).unwrap();
        assert_eq!(state, (None, false), "消息不存在：不可应答、未答过");
    }
}

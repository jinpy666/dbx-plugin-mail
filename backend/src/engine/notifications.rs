//! B5：应用内通知中心（core `notification_outbox` 的插件侧读取面）。
//!
//! core 的通知链路是「同步入队 → `dispatch_notifications` 交给宿主系统通知 →
//! `stale_notifications` / `shown_notifications` 撤回 → `prune_notifications`
//! 清理」。宿主端系统通知的分发归 core/宿主；**插件只取数据、不自派发**：
//! 本模块不调用 `dispatch_notifications`（它的 `publish` 闭包语义是「向宿主
//! 提升系统通知」，插件页面沙箱里没有这个出口），仅从 `notification_outbox`
//! 读「新邮件通知」给应用内通知中心。`recover_notification_deliveries` /
//! `stale_notifications` / `prune_notifications` 的清理由 core 自身的分发循环
//! 负责，插件侧只在读取时反映其结果（state / withdrawn_at / messages.is_read）。
//!
//! 协议：
//! - `notify/list {since?}` → `{items, unread}`：窗口内（默认 7 天，与 core
//!   `KEEP_MS` 一致）的新邮件通知，新→旧。条目含 `read`（消息已读）与
//!   `withdrawn`（通知已撤回）状态；`unread` 是其中仍未读的条数。
//! - `notify/dismiss {ids}` → `{ok, dismissed}`：按 outbox id 撤回通知
//!   （core `mark_withdrawn`，同宿主「清掉这条通知」语义）。
//! - `notify/read {ids}` → `{ok}`：按 outbox id 把对应消息标为已读
//!   （复用 `engine::write::mail_flags` 的 MarkRead 动作链路），并撤回对应
//!   通知行——已读即不再「still new」，与 core 的撤回条件保持一致。
//!
//! 仅默认引擎支持；legacy 显式返回 `-32004`（见 dispatch/feedback.rs）。

use std::sync::Arc;

use flectar_mail_core::db::repo;
use serde_json::{json, Value};

use super::snooze::core_error;
use super::{write, EngineHandle};
use crate::{App, RpcError, RpcResult};

/// 与 core `repo::notifications::KEEP_MS` 一致的默认查询窗口（7 天）。
const KEEP_MS: i64 = 7 * 24 * 60 * 60 * 1000;
/// 单次返回上限：通知中心不需要无限列表。
const MAX_ITEMS: i64 = 200;

/// `notify/list {since?}` → `{items, unread}`。
pub fn notify_list(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let since = params
        .get("since")
        .and_then(Value::as_i64)
        .filter(|since| *since >= 0)
        .unwrap_or_else(|| flectar_mail_core::models::now_ms() - KEEP_MS);
    let items = app
        .rt
        .block_on(handle.core().db.read(move |conn| list_rows(conn, since)))
        .map_err(|error| core_error("读取通知失败", error))?;
    let unread = items
        .iter()
        .filter(|item| !item["read"].as_bool().unwrap_or(false) && !item["withdrawn"].as_bool().unwrap_or(false))
        .count();
    Ok(json!({ "ok": true, "items": items, "unread": unread }))
}

/// outbox 行 → 通知中心条目（字段 camelCase）。
///
/// 读状态取自 messages（消息被删时 `read=false`、`date` 回退入队时间，
/// sender/subject 用 outbox 快照，悬空行仍可见可清理）。
fn list_rows(
    conn: &rusqlite::Connection,
    since: i64,
) -> flectar_mail_core::error::Result<Vec<Value>> {
    let mut stmt = conn.prepare(
        "SELECT o.id, o.account_id, o.message_id, o.thread_id,
                COALESCE(NULLIF(o.sender_name, ''), o.sender_addr, '') AS sender,
                o.subject, COALESCE(m.date, o.created_at) AS date,
                COALESCE(m.is_read, 0) AS is_read,
                (o.state = 'withdrawn' OR o.withdrawn_at IS NOT NULL) AS withdrawn,
                o.audible, o.created_at
         FROM notification_outbox o
         LEFT JOIN messages m ON m.id = o.message_id
         WHERE o.created_at >= ?1
         ORDER BY o.created_at DESC, o.id DESC
         LIMIT ?2",
    )?;
    let rows = stmt
        .query_map(rusqlite::params![since, MAX_ITEMS], |row| {
            Ok(json!({
                "id": row.get::<_, i64>("id")?,
                "accountId": row.get::<_, i64>("account_id")?,
                "messageId": row.get::<_, Option<i64>>("message_id")?,
                "threadId": row.get::<_, Option<i64>>("thread_id")?,
                "sender": row.get::<_, String>("sender")?,
                "subject": row.get::<_, String>("subject")?,
                "date": row.get::<_, i64>("date")?,
                "read": row.get::<_, i64>("is_read")? != 0,
                "withdrawn": row.get::<_, i64>("withdrawn")? != 0,
                "audible": row.get::<_, i64>("audible")? != 0,
                "createdAt": row.get::<_, i64>("created_at")?,
            }))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

/// `notify/dismiss {ids}` → `{ok, dismissed}`。
pub fn notify_dismiss(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let ids = outbox_ids(params)?;
    let dismissed = app
        .rt
        .block_on(handle.core().db.write(move |conn| {
            repo::notifications::mark_withdrawn(conn, &ids, flectar_mail_core::models::now_ms())
        }))
        .map_err(|error| core_error("撤回通知失败", error))?;
    Ok(json!({ "ok": true, "dismissed": dismissed }))
}

/// `notify/read {ids}` → `{ok}`：消息标已读 + 通知撤回。
pub fn notify_read(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let ids = outbox_ids(params)?;
    // outbox id → 消息 id（去重；消息被删的行自动跳过）。
    let lookup_ids = ids.clone();
    let message_ids = app
        .rt
        .block_on(handle.core().db.read(move |conn| {
            let mut stmt = conn.prepare(
                "SELECT DISTINCT message_id FROM notification_outbox
                 WHERE id IN (SELECT value FROM json_each(?1)) AND message_id IS NOT NULL",
            )?;
            let rows = stmt
                .query_map(
                    rusqlite::params![serde_json::to_string(&lookup_ids).unwrap_or_default()],
                    |row| row.get::<_, i64>(0),
                )?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(rows)
        }))
        .map_err(|error| core_error("读取通知消息失败", error))?;

    // 已读走既有 flags 动作链路（进 core 待同步队列，其他设备跟随）。
    if !message_ids.is_empty() {
        write::mail_flags(app, handle, &json!({ "ids": message_ids, "seen": true }))?;
    }
    // 已读即不再 still new：对应通知行撤回，与 core 撤回条件一致。
    app.rt
        .block_on(handle.core().db.write(move |conn| {
            repo::notifications::mark_withdrawn(conn, &ids, flectar_mail_core::models::now_ms())
        }))
        .map_err(|error| core_error("撤回通知失败", error))?;
    Ok(json!({ "ok": true }))
}

/// `ids` 参数：outbox id 数组（数字或数字字符串），至少一条。
fn outbox_ids(params: &Value) -> Result<Vec<i64>, RpcError> {
    let ids = crate::param_i64_array(params, "ids");
    if ids.is_empty() {
        return Err(RpcError::invalid("缺少 ids"));
    }
    Ok(ids)
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;

    /// 测试用最小 outbox + messages 表（与 core 同名列）。
    fn conn() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE notification_outbox (
                id INTEGER PRIMARY KEY,
                account_id INTEGER NOT NULL,
                message_id INTEGER,
                notified_message_id INTEGER NOT NULL,
                thread_id INTEGER,
                sender_name TEXT,
                sender_addr TEXT,
                subject TEXT NOT NULL DEFAULT '',
                audible INTEGER NOT NULL DEFAULT 0,
                state TEXT NOT NULL DEFAULT 'pending',
                in_summary INTEGER NOT NULL DEFAULT 0,
                attempts INTEGER NOT NULL DEFAULT 0,
                not_before INTEGER,
                created_at INTEGER NOT NULL,
                claimed_at INTEGER,
                delivered_at INTEGER,
                suppressed_at INTEGER,
                suppression_reason TEXT,
                withdrawn_at INTEGER,
                last_error TEXT
            );
            CREATE TABLE messages (
                id INTEGER PRIMARY KEY,
                account_id INTEGER NOT NULL,
                thread_id INTEGER NOT NULL,
                date INTEGER NOT NULL,
                is_read INTEGER NOT NULL DEFAULT 0
            );",
        )
        .unwrap();
        conn
    }

    fn outbox_row(conn: &Connection, id: i64, message_id: i64, created_at: i64, state: &str) {
        conn.execute(
            "INSERT INTO notification_outbox
                (id, account_id, message_id, notified_message_id, thread_id, sender_name,
                 sender_addr, subject, state, created_at)
             VALUES (?1, 1, ?2, ?2, 42, 'Ada', 'ada@example.com', 'Hello', ?3, ?4)",
            rusqlite::params![id, message_id, state, created_at],
        )
        .unwrap();
    }

    fn message_row(conn: &Connection, id: i64, is_read: bool, date: i64) {
        conn.execute(
            "INSERT INTO messages (id, account_id, thread_id, date, is_read)
             VALUES (?1, 1, 42, ?2, ?3)",
            rusqlite::params![id, date, is_read as i64],
        )
        .unwrap();
    }

    #[test]
    fn list_rows_orders_newest_first_and_carries_read_state() {
        let conn = conn();
        let now: i64 = 1_700_000_000_000;
        message_row(&conn, 1, false, now - 500);
        message_row(&conn, 2, true, now - 300);
        outbox_row(&conn, 100, 1, now - 500, "delivered");
        outbox_row(&conn, 101, 2, now - 300, "delivered");
        outbox_row(&conn, 102, 3, now - 100, "withdrawn"); // 消息已删：message_id 悬空
        let items = list_rows(&conn, now - KEEP_MS).unwrap();
        assert_eq!(items.len(), 3, "窗口内全部可见（含 withdrawn）");
        assert_eq!(items[0]["id"], 102, "新→旧");
        assert_eq!(items[0]["withdrawn"], true);
        assert_eq!(items[1]["read"], true, "消息已读反映在 read 字段");
        assert_eq!(items[2]["read"], false);
        assert_eq!(items[2]["sender"], "Ada", "快照 sender 兜底");
        assert_eq!(
            items[0]["date"],
            now - 100,
            "消息被删时 date 回退入队时间"
        );
    }

    #[test]
    fn since_window_filters_rows() {
        let conn = conn();
        let now: i64 = 1_700_000_000_000;
        outbox_row(&conn, 1, 10, now - 90_000, "delivered");
        outbox_row(&conn, 2, 11, now - 10_000, "delivered");
        let items = list_rows(&conn, now - 60_000).unwrap();
        assert_eq!(items.len(), 1, "since 之前的行不进列表");
        assert_eq!(items[0]["id"], 2);
    }

    #[test]
    fn outbox_ids_parses_numbers_and_requires_non_empty() {
        // 与 mail/flags 的 ids 一致：数字数组（非数字项忽略）。
        assert_eq!(outbox_ids(&json!({ "ids": [7, 9, 12] })).unwrap(), vec![7, 9, 12]);
        assert!(outbox_ids(&json!({})).is_err());
        assert!(outbox_ids(&json!({ "ids": [] })).is_err());
        assert!(outbox_ids(&json!({ "ids": ["x"] })).is_err());
    }
}

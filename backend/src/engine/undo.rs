//! B5：通用撤销（core `undo_last` / `undo_actions`）。
//!
//! 撤销覆盖 core `last_undoable` 的全部可撤销动作：archive / trash / spam /
//! mark_read / mark_unread / star / unstar / snooze / send / move /
//! add_label / remove_label。core 的撤销窗口是 30 秒（`undo_last` 内部
//! `now_ms() - 30_000`），同一「手势」（同 kind、created_at 相差 ≤150ms 的
//! 批量动作）会被整体撤销；发送类动作只在 core 的发送撤销窗口内可撤。
//!
//! 协议：
//! - `undo/last {}` → `{ok, undone: {kind, label, actionIds} | null}`：撤销
//!   最近一次可撤销手势。`actionIds` 是该手势包含的 core pending_actions id
//!   （撤销前快照，`undo/action` 可按 id 精确重做撤销）。
//! - `undo/action {actionId}` → `{ok, undone}`：按 id 撤销单个动作（send 与
//!   非 pending/inflight/done 状态的动作 core 会跳过，`undone=false`）。
//!
//! `label` 是后端给的中文兜底文案；前端按 `kind` 走 i18n（`undo.kind.*`），
//! 拿不到键时再用后端 label。
//!
//! 仅默认引擎支持；legacy 显式返回 `-32004`（见 dispatch/feedback.rs）。

use std::sync::Arc;

use flectar_mail_core::db::repo;
use serde_json::{json, Value};

use super::snooze::{core_error, parse_id};
use super::EngineHandle;
use crate::{App, RpcError, RpcResult};

/// 与 core `undo_last` 一致的撤销窗口（毫秒）。
const UNDO_WINDOW_MS: i64 = 30_000;
/// 同一手势的判定窗口（毫秒）：同 kind 且 created_at 相差不超过这个值。
const GESTURE_WINDOW_MS: i64 = 150;

/// kind → 中文兜底文案（协议 `undo.kind.*` 的前端映射缺省时的回退）。
pub(crate) fn undo_label(kind: &str) -> &'static str {
    match kind {
        "archive" => "已归档",
        "trash" => "已移到废纸篓",
        "spam" => "已标为垃圾邮件",
        "not_spam" => "已移出垃圾邮件",
        "mark_read" => "已标为已读",
        "mark_unread" => "已标为未读",
        "star" => "已加星标",
        "unstar" => "已移除星标",
        "snooze" => "已稍后处理",
        "send" => "已发送",
        "move" => "已移动",
        "add_label" => "已添加标签",
        "remove_label" => "已移除标签",
        _ => "已完成",
    }
}

/// 撤销前快照：最近一条可撤销动作 + 同手势的全部动作 id。
struct UndoSnapshot {
    kind: String,
    action_ids: Vec<i64>,
}

fn read_snapshot(app: &Arc<App>, handle: &EngineHandle) -> Result<Option<UndoSnapshot>, RpcError> {
    app.rt
        .block_on(handle.core().db.read(move |conn| {
            let cutoff = flectar_mail_core::models::now_ms() - UNDO_WINDOW_MS;
            let Some(last) = repo::actions::last_undoable(conn, cutoff)? else {
                return Ok(None);
            };
            // 撤销整个手势：与 core `undo_last` 同一 SQL，保证报告的
            // actionIds 与 core 实际撤销的集合一致。
            let mut stmt = conn.prepare(
                "SELECT id FROM pending_actions
                 WHERE kind = ?1 AND ABS(created_at - ?2) <= ?3
                   AND state IN ('pending','inflight','done')
                 ORDER BY id",
            )?;
            let ids = stmt
                .query_map(
                    rusqlite::params![last.kind, last.created_at, GESTURE_WINDOW_MS],
                    |row| row.get::<_, i64>(0),
                )?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(Some(UndoSnapshot {
                kind: last.kind,
                action_ids: ids,
            }))
        }))
        .map_err(|error| core_error("读取撤销快照失败", error))
}

/// `undo/last {}` → `{ok, undone}`。
pub fn undo_last(app: &Arc<App>, handle: &EngineHandle) -> RpcResult {
    let snapshot = read_snapshot(app, handle)?;
    let Some(snapshot) = snapshot else {
        return Ok(json!({ "ok": true, "undone": Value::Null }));
    };
    let label = undo_label(&snapshot.kind);
    let undone = app
        .rt
        .block_on(handle.core().undo_last())
        .map_err(|error| core_error("撤销失败", error))?;
    if !undone {
        // 窗口边缘被并发清掉的竞态：照实报「没有可撤销项」。
        return Ok(json!({ "ok": true, "undone": Value::Null }));
    }
    Ok(json!({
        "ok": true,
        "undone": {
            "kind": snapshot.kind,
            "label": label,
            "actionIds": snapshot.action_ids,
        },
    }))
}

/// `undo/action {actionId}` → `{ok, undone}`。
pub fn undo_action(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let action_id = parse_id(params, "actionId")?;
    let undone = app
        .rt
        .block_on(handle.core().undo_actions(vec![action_id]))
        .map_err(|error| core_error("撤销动作失败", error))?;
    Ok(json!({ "ok": true, "undone": undone }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;

    /// 测试用最小 `pending_actions` 表（与 core 001_init.sql 同名列）。
    fn actions_conn() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE pending_actions (
                id INTEGER PRIMARY KEY,
                account_id INTEGER NOT NULL,
                kind TEXT NOT NULL,
                message_id INTEGER,
                thread_id INTEGER,
                payload TEXT NOT NULL DEFAULT '{}',
                state TEXT NOT NULL DEFAULT 'pending',
                attempts INTEGER NOT NULL DEFAULT 0,
                not_before INTEGER,
                created_at INTEGER NOT NULL
            );",
        )
        .unwrap();
        conn
    }

    fn insert_action(conn: &Connection, id: i64, kind: &str, created_at: i64, state: &str) {
        conn.execute(
            "INSERT INTO pending_actions (id, account_id, kind, created_at, state)
             VALUES (?1, 1, ?2, ?3, ?4)",
            rusqlite::params![id, kind, created_at, state],
        )
        .unwrap();
    }

    #[test]
    fn undo_label_maps_core_kinds() {
        assert_eq!(undo_label("archive"), "已归档");
        assert_eq!(undo_label("trash"), "已移到废纸篓");
        assert_eq!(undo_label("send"), "已发送");
        assert_eq!(undo_label("add_label"), "已添加标签");
        // 未知 kind 也有兜底，不 panic。
        assert!(!undo_label("mystery").is_empty());
    }

    #[test]
    fn last_undoable_ignores_stale_and_unsupported_kinds() {
        let conn = actions_conn();
        let now: i64 = 1_700_000_000_000;
        insert_action(&conn, 1, "archive", now - 60_000, "done"); // 窗口外
        insert_action(&conn, 2, "empty_trash", now - 1_000, "pending"); // 不可撤销 kind
        let cutoff = now - UNDO_WINDOW_MS;
        assert!(repo::actions::last_undoable(&conn, cutoff).unwrap().is_none());
    }

    #[test]
    fn gesture_ids_group_same_kind_within_window() {
        let conn = actions_conn();
        let now: i64 = 1_700_000_000_000;
        // 一批归档：三个动作 100ms 内 + 一个不同 kind + 一个 5 秒前的旧动作。
        insert_action(&conn, 10, "archive", now - 1_000, "pending");
        insert_action(&conn, 11, "archive", now - 950, "done");
        insert_action(&conn, 12, "archive", now - 900, "inflight");
        insert_action(&conn, 13, "trash", now - 950, "pending");
        insert_action(&conn, 9, "archive", now - 6_000, "done");
        let last = repo::actions::last_undoable(&conn, now - UNDO_WINDOW_MS)
            .unwrap()
            .expect("最近可撤销动作应存在");
        assert_eq!(last.kind, "archive");
        let mut stmt = conn
            .prepare(
                "SELECT id FROM pending_actions
                 WHERE kind = ?1 AND ABS(created_at - ?2) <= ?3
                   AND state IN ('pending','inflight','done')
                 ORDER BY id",
            )
            .unwrap();
        let ids = stmt
            .query_map(
                rusqlite::params![last.kind, last.created_at, GESTURE_WINDOW_MS],
                |row| row.get::<_, i64>(0),
            )
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap();
        assert_eq!(ids, vec![10, 11, 12]);
    }

    #[test]
    fn last_undoable_keeps_reverted_state_rows_out_of_snapshot() {
        let conn = actions_conn();
        let now: i64 = 1_700_000_000_000;
        insert_action(&conn, 1, "archive", now - 500, "reverted");
        assert!(repo::actions::last_undoable(&conn, now - UNDO_WINDOW_MS)
            .unwrap()
            .is_none());
    }
}

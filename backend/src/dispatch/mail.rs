//! 邮件域：`mail/*`（列表、会话、正文、标记、移动、附件分节、导入导出、
//! 远程图片代理）与保存的搜索 `search/*`（默认引擎）。

use std::sync::Arc;

use serde_json::{json, Value};

use crate::{App, RpcError, RpcResult, engine, engine_started, param_bool, param_i64_array, param_int, routed, sync};

pub fn route(app: &Arc<App>, method: &str, params: &Value) -> Option<RpcResult> {
    match method {
        // 邮件列表与阅读
        "mail/list" => Some(mail_list(app, params)),
        "mail/thread" => Some(mail_thread(app, params)),
        "mail/open" => Some(mail_open(app, params)),
        "mail/flags" => Some(mail_flags(app, params)),
        // W4-A：标记全部已读 / 分栏移动（flectar 专属；legacy 只有 markAllRead）
        "mail/markAllRead" => Some(mail_mark_all_read(app, params)),
        "mail/routeTab" => Some(mail_route_tab(app, params)),
        "mail/move" => Some(mail_move(app, params)),
        "mail/part" => Some(mail_part(app, params)),
        "mail/source" => Some(mail_source(app, params)),
        // 导入/导出直接读写 legacy 的 messages/bodies 表；flectar 模式下账户
        // 与邮件都在 core，落 legacy 会造成看不见、也删不掉的数据。
        "mail/export" => Some(mail_export(app, params)),
        "mail/import" => Some(mail_import(app, params)),
        "mail/fetchImage" => Some(crate::mail_fetch_image(app, params)),

        // 保存的搜索（默认引擎）
        "search/saved" => Some(search_saved(app)),
        "search/save" => Some(search_save(app, params)),
        "search/delete" => Some(search_delete(app, params)),
        _ => None,
    }
}

fn mail_list(app: &Arc<App>, params: &Value) -> RpcResult {
    if let Some(result) =
        routed(app, |handle| engine::readonly::mail_list(app, handle, params))
    {
        result
    } else {
        crate::mail_list(app, params)
    }
}

fn mail_thread(app: &Arc<App>, params: &Value) -> RpcResult {
    if let Some(result) =
        routed(app, |handle| engine::readonly::mail_thread(app, handle, params))
    {
        result
    } else {
        crate::mail_thread(app, params)
    }
}

fn mail_open(app: &Arc<App>, params: &Value) -> RpcResult {
    if let Some(result) =
        routed(app, |handle| engine::readonly::mail_open(app, handle, params))
    {
        result
    } else {
        let id = param_int(params, "id", 0);
        let network = param_bool(params, "network", true);
        let detail = app
            .rt
            .block_on(sync::ensure_body(Arc::clone(app), id, network))?;
        Ok(serde_json::to_value(detail).unwrap_or(Value::Null))
    }
}

fn mail_flags(app: &Arc<App>, params: &Value) -> RpcResult {
    if let Some(result) =
        routed(app, |handle| engine::write::mail_flags(app, handle, params))
    {
        result
    } else {
        let ids = param_i64_array(params, "ids");
        let seen = params.get("seen").and_then(Value::as_bool);
        let flag_status = params
            .get("flagStatus")
            .and_then(Value::as_str)
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let has_due_at_key = params.get("flagDueAt").is_some();
        let flag_due_at = params.get("flagDueAt").and_then(Value::as_i64);
        let explicit_flagged = params.get("flagged").and_then(Value::as_bool);
        let flagged = explicit_flagged.or_else(|| match flag_status.as_deref() {
            Some("flagged") => Some(true),
            Some("notFlagged") | Some("complete") => Some(false),
            _ => None,
        });
        let answered = params.get("answered").and_then(Value::as_bool);
        let thread_id_hint = params.get("threadId").and_then(Value::as_str);
        let thread_ids = param_i64_array(params, "threadIds");
        let has_thread_scope =
            thread_id_hint.is_some_and(|s| !s.trim().is_empty()) || !thread_ids.is_empty();
        let effective_ids = if has_thread_scope {
            let conn = app.db();
            crate::db::expand_thread_message_ids(&conn, &ids, thread_id_hint)
        } else {
            ids.clone()
        };
        if !ids.is_empty() {
            if let Some(ref status) = flag_status {
                let conn = app.db();
                let _ = crate::db::flag_meta_set(
                    &conn,
                    &ids,
                    thread_id_hint,
                    status,
                    flag_due_at,
                    !has_due_at_key,
                );
            } else if let Some(flag_bool) = explicit_flagged {
                let conn = app.db();
                let status = if flag_bool { "flagged" } else { "notFlagged" };
                let _ = crate::db::flag_meta_set(
                    &conn,
                    &ids,
                    thread_id_hint,
                    status,
                    flag_due_at,
                    !has_due_at_key,
                );
            }
        }
        app.rt
            .block_on(sync::set_flags(
                Arc::clone(app),
                &effective_ids,
                seen,
                flagged,
                answered,
            ))?;
        Ok(json!({ "ok": true }))
    }
}

/// `mail/markAllRead`：flectar 走 core，legacy 直写 messages 表（W4-A）。
fn mail_mark_all_read(app: &Arc<App>, params: &Value) -> RpcResult {
    if let Some(result) =
        routed(app, |handle| engine::mail_extra::mark_all_read(app, handle, params))
    {
        result
    } else {
        crate::mail_mark_all_read(app, params)
    }
}

const LEGACY_UNSUPPORTED: i64 = -32004;

/// `mail/routeTab`：分栏是 flectar 引擎能力；legacy 显式返回 -32004（与
/// snooze 等降级一致），demo 侧另有 handler。
fn mail_route_tab(app: &Arc<App>, params: &Value) -> RpcResult {
    if let Some(result) =
        routed(app, |handle| engine::mail_extra::route_tab(app, handle, params))
    {
        result
    } else {
        Err(RpcError::new(
            LEGACY_UNSUPPORTED,
            "unsupported：分栏（重点/其他）只有默认引擎支持",
        ))
    }
}

fn mail_move(app: &Arc<App>, params: &Value) -> RpcResult {
    if let Some(result) =
        routed(app, |handle| engine::write::mail_move(app, handle, params))
    {
        result
    } else {
        let ids = param_i64_array(params, "ids");
        let destination = params.get("destination").cloned().unwrap_or(Value::Null);
        let kind = destination
            .get("kind")
            .and_then(Value::as_str)
            .unwrap_or("archive");
        let target = match kind {
            "trash" => sync::Destination::Trash,
            "junk" => sync::Destination::Junk,
            "mailbox" => sync::Destination::Mailbox(
                destination.get("mailboxId").and_then(Value::as_i64).unwrap_or(0),
            ),
            _ => sync::Destination::Archive,
        };
        app.rt.block_on(sync::move_messages(Arc::clone(app), &ids, target))?;
        Ok(json!({ "ok": true }))
    }
}

fn mail_part(app: &Arc<App>, params: &Value) -> RpcResult {
    if let Some(result) =
        routed(app, |handle| engine::parts::mail_part(app, handle, params))
    {
        result
    } else {
        crate::mail_part(app, params)
    }
}

fn mail_export(app: &Arc<App>, params: &Value) -> RpcResult {
    if engine_started(app) {
        Err(RpcError::new(
            -32004,
            "unsupported：flectar 引擎暂不支持按邮件导出 .eml（上游无该接口）",
        ))
    } else {
        crate::mail_export(app, params)
    }
}

fn mail_import(app: &Arc<App>, params: &Value) -> RpcResult {
    if engine_started(app) {
        Err(RpcError::new(
            -32004,
            "unsupported：flectar 引擎暂不支持导入 eml/mbox（迁移工具见 tools/migrate）",
        ))
    } else {
        crate::mail_import(app, params)
    }
}

fn search_saved(app: &Arc<App>) -> RpcResult {
    routed(app, |handle| engine::saved_searches::list(app, handle))
        .ok_or_else(|| RpcError::new(-32004, "unsupported：legacy 引擎没有保存搜索"))?
}

fn search_save(app: &Arc<App>, params: &Value) -> RpcResult {
    routed(app, |handle| engine::saved_searches::save(app, handle, params))
        .ok_or_else(|| RpcError::new(-32004, "unsupported：legacy 引擎没有保存搜索"))?
}

fn search_delete(app: &Arc<App>, params: &Value) -> RpcResult {
    routed(app, |handle| engine::saved_searches::delete(app, handle, params))
        .ok_or_else(|| RpcError::new(-32004, "unsupported：legacy 引擎没有保存搜索"))?
}

/// B7：消息源码。引擎态读 core 的 `messages.raw_path`；legacy 态走
/// `sync::ensure_body` 兜底后读 legacy 库（实现都在 engine::source）。
fn mail_source(app: &Arc<App>, params: &Value) -> RpcResult {
    if let Some(result) =
        routed(app, |handle| engine::source::mail_source(app, handle, params))
    {
        result
    } else {
        engine::source::mail_source_legacy(app, params)
    }
}

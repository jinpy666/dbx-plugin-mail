//! MCP 工具面的 core 适配（P2 纵切 3）。
//!
//! `mcp/tools` 的清单是静态的，两种引擎共用 [`crate::mcp::tool_definitions`]；
//! 这里只实现 `mcp/call` 的六个工具，保证工具名、参数、返回字段与错误语义
//! 和 legacy 实现逐项一致（见 `src/mcp.rs`）。
//!
//! 映射要点：
//! - 文件夹计数直接按 core 的 `messages` 表聚合（`total`/`unread` 与 legacy
//!   的 mailbox 计数同口径）；
//! - 会话列表经 [`super::convert::thread_item`] 落到 v1 `ThreadItem`，最新
//!   一封的文件夹/角色从本地行补齐；
//! - 已读/星标/归档/垃圾/移动走 `Core::perform_action`；发送走
//!   `save_draft` + `queue_send`（先草稿、再按撤销窗口排队），dryRun 只读；
//! - core 没有 `answered` 标记（它由「会话里有外发邮件」推导），显式传入时
//!   返回 -32004 unsupported，而不是静默忽略或谎报成功。

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use flectar_mail_core::db::repo::messages::{self as message_repo, MessageRow};
use flectar_mail_core::error::CoreError;
use flectar_mail_core::models::{
    ActionKind, ActionParams, ActionTarget, Address, Importance, ListOrder, MessageDetail,
    PerformActionArgs, QueueSendArgs, SaveDraftArgs, ThreadSummary, View,
};
use flectar_mail_core::ThreadPageRequest;
use serde_json::{json, Map, Value};

use super::{convert, EngineHandle};
use crate::mcp::{
    body_to_html, check_keys, format_time, html_to_text, opt_bool, opt_i64, opt_str,
    opt_str_array, parse_cursor, preview_text,
};
use crate::{App, RpcError, RpcResult};

/// 正文按需抓取的应答上限（与 UI `mail/open` 一致）。
const BODY_TIMEOUT: Duration = Duration::from_secs(30);

fn core_error(context: &str, error: CoreError) -> RpcError {
    RpcError::internal(format!("{context}：{error}"))
}

/// 工具分发。与 legacy 的 `match tool` 一一对应；未知工具错误文本相同。
pub fn dispatch(
    app: &Arc<App>,
    handle: &EngineHandle,
    tool: &str,
    map: &Map<String, Value>,
) -> RpcResult {
    // W4-E 逐工具权限门卫：禁用 → -32602；需审批且未带 approve:true 的
    // 生效调用 → -32000；拒绝都记 agent_activity（见 engine::agent）。
    super::agent::gate_tool(app, handle, tool, map)?;
    match tool {
        "folder_list" => folder_list(app, handle, map),
        "mail_list" => mail_list(app, handle, map),
        "mail_read" => mail_read(app, handle, map),
        "mail_flag" => mail_flag(app, handle, map),
        "mail_move" => mail_move(app, handle, map),
        "mail_send" => mail_send(app, handle, map),
        // B12 新增只读组（受 agent 可读权限门卫）
        "mail_search" => mail_search(app, handle, map),
        "mail_thread" => mail_thread(app, handle, map),
        "calendar_list" => calendar_list(app, handle, map),
        "calendar_events" => calendar_events(app, handle, map),
        "contacts_search" => contacts_search(app, handle, map),
        // B12 新增写组（默认 dryRun，execute:true 才落库；受 agent 写权限门卫；
        // 动作记入 agent 活动日志）
        "mail_draft" => mail_draft(app, handle, map),
        "mail_snooze" => mail_snooze(app, handle, map),
        "rules_create" => rules_create(app, handle, map),
        "calendar_event_create" => calendar_event_create(app, handle, map),
        "contact_save" => contact_save(app, handle, map),
        // W4-E 新增（逐工具配置 + 审批；一次性写工具无 dryRun）
        "mailbox_folders" => mailbox_folders(app, handle, map),
        "contact_lookup" => contact_lookup(app, handle, map),
        "draft_send" => draft_send(app, handle, map),
        "calendar_delete" => calendar_delete(app, handle, map),
        other => Err(RpcError::invalid(format!("未知工具：{other}"))),
    }
}

/* ---------------- 只读工具 ---------------- */

/// 每个文件夹的 `(unread, total)`。与 legacy mailbox 计数同口径：按消息行。
async fn folder_counts(core: &flectar_mail_core::Core) -> HashMap<i64, (i64, i64)> {
    core.db
        .read(|conn| {
            let mut statement = conn.prepare(
                "SELECT folder_id, COUNT(*),
                        COALESCE(SUM(CASE WHEN is_read = 0 THEN 1 ELSE 0 END), 0)
                 FROM messages
                 WHERE folder_id IS NOT NULL
                 GROUP BY folder_id",
            )?;
            let rows = statement.query_map([], |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, i64>(2)?,
                ))
            })?;
            let mut counts = HashMap::new();
            for row in rows {
                let (folder_id, total, unread) = row?;
                counts.insert(folder_id, (unread, total));
            }
            Ok::<_, CoreError>(counts)
        })
        .await
        .unwrap_or_default()
}

fn folder_list(app: &Arc<App>, handle: &EngineHandle, map: &Map<String, Value>) -> RpcResult {
    check_keys(map, &["accountId"])?;
    let wanted = opt_i64(map, "accountId")?.unwrap_or(0);
    let core = handle.core();
    let (accounts, folders, counts) = app.rt.block_on(async {
        let accounts = core
            .list_accounts()
            .await
            .map_err(|error| core_error("读取账户失败", error))?;
        let folders = core
            .list_folders(None)
            .await
            .map_err(|error| core_error("读取文件夹失败", error))?;
        let counts = folder_counts(core).await;
        Ok::<_, RpcError>((accounts, folders, counts))
    })?;

    let mut items = Vec::new();
    for account in accounts
        .iter()
        .filter(|account| wanted <= 0 || account.id == wanted)
    {
        for folder in folders.iter().filter(|folder| folder.account_id == account.id) {
            let (unread, total) = counts.get(&folder.id).copied().unwrap_or((0, 0));
            let mailbox = convert::mailbox_with_counts(folder, folder.id, unread, total);
            items.push(json!({
                "accountId": account.id,
                "accountEmail": account.email,
                "folderId": mailbox.id,
                "name": mailbox.name,
                "role": mailbox.role,
                "unread": mailbox.unread,
                "total": mailbox.total,
                "selectable": mailbox.selectable,
            }));
        }
    }
    Ok(json!({ "items": items, "count": items.len() }))
}

/// 每封消息所在文件夹 id（用于把 v1 的 mailboxId/mailboxRole 补成最新一封的）。
async fn message_folders(core: &flectar_mail_core::Core, ids: Vec<i64>) -> HashMap<i64, i64> {
    if ids.is_empty() {
        return HashMap::new();
    }
    core.db
        .read(move |conn| {
            let mut out = HashMap::new();
            for id in ids {
                if let Some(row) = message_repo::get_row(conn, id)? {
                    if let Some(folder_id) = row.folder_id {
                        out.insert(id, folder_id);
                    }
                }
            }
            Ok::<_, CoreError>(out)
        })
        .await
        .unwrap_or_default()
}

/// 按游标连续取到 `need` 条（core 单页上限 200），让 legacy 的 `o<offset>`
/// 深分页在 core 上同样可用。
async fn collect_threads(
    core: &flectar_mail_core::Core,
    view: View,
    account_id: Option<i64>,
    folder_id: Option<i64>,
    need: usize,
) -> Result<Vec<ThreadSummary>, CoreError> {
    let mut threads = Vec::with_capacity(need.min(200));
    let mut cursor = None;
    while threads.len() < need {
        let page = core
            .list_threads(
                view,
                None,
                account_id,
                None,
                folder_id,
                ThreadPageRequest {
                    cursor,
                    limit: (need - threads.len()).clamp(1, 200) as i64,
                    order: ListOrder::NewestFirst,
                },
            )
            .await?;
        if page.threads.is_empty() {
            break;
        }
        threads.extend(page.threads);
        match page.next_cursor {
            Some(next) => cursor = Some(next),
            None => break,
        }
    }
    Ok(threads)
}

fn mail_list(app: &Arc<App>, handle: &EngineHandle, map: &Map<String, Value>) -> RpcResult {
    check_keys(
        map,
        &["accountId", "folder", "folderId", "query", "cursor", "limit"],
    )?;
    let offset = parse_cursor(map)?;
    let limit = opt_i64(map, "limit")?.unwrap_or(20).clamp(1, 50);
    // folder 兼容两种写法：role 名，或直接给数字文件夹 id（与 legacy 一致）。
    let folder_raw = opt_str(map, "folder")?;
    let folder_id_param = opt_i64(map, "folderId")?;
    let mailbox_id = folder_id_param.or_else(|| {
        folder_raw.as_deref().and_then(|name| {
            if !name.is_empty() && name.chars().all(|c| c.is_ascii_digit()) {
                name.parse::<i64>().ok()
            } else {
                None
            }
        })
    });
    let role = if mailbox_id.is_some() {
        None
    } else {
        folder_raw.clone()
    };
    let account_id = opt_i64(map, "accountId")?.filter(|value| *value > 0);
    let query = opt_str(map, "query")?.unwrap_or_default();
    let core = handle.core();

    let (threads, folders, settings, latest, folder_of) = app.rt.block_on(async {
        let threads = if !query.trim().is_empty() {
            // core 的搜索没有文件夹/视图参数，与 legacy 的 LIKE 搜索一样先按
            // 账户收敛，再在本地分页（上限同 core search）。
            core.search(query.trim().to_string(), account_id, (offset + limit).clamp(1, 100))
                .await
                .map_err(|error| core_error("搜索邮件失败", error))?
        } else {
            let view = role
                .as_deref()
                .and_then(convert::view_for_role)
                .unwrap_or(View::All);
            collect_threads(
                core,
                view,
                account_id,
                mailbox_id,
                (offset + limit).max(1) as usize,
            )
            .await
            .map_err(|error| core_error("读取邮件列表失败", error))?
        };
        let folders = core.list_folders(None).await.unwrap_or_default();
        let settings = core.get_settings().await.unwrap_or_default();

        let skipped: Vec<_> = threads.into_iter().skip(offset.max(0) as usize).collect();
        let mut latest = HashMap::new();
        for summary in &skipped {
            // outline 不触发正文抓取，纯本地读。
            if let Ok(detail) = core.get_thread_outline(summary.id).await {
                if let Some(message) = detail
                    .messages
                    .into_iter()
                    .max_by_key(|message| (message.date, message.id))
                {
                    latest.insert(summary.id, message);
                }
            }
        }
        let ids: Vec<i64> = latest.values().map(|message| message.id).collect();
        let folder_of = message_folders(core, ids).await;
        Ok::<_, RpcError>((skipped, folders, settings, latest, folder_of))
    })?;

    let folder_role: HashMap<i64, String> = folders
        .iter()
        .map(|folder| (folder.id, convert::role_for_folder(folder.role.as_deref())))
        .collect();

    let items: Vec<_> = threads
        .iter()
        .map(|summary| {
            let latest_message = latest.get(&summary.id);
            let item_folder = latest_message
                .and_then(|message| folder_of.get(&message.id).copied())
                .or(mailbox_id)
                .unwrap_or(0);
            let item_role = folder_role.get(&item_folder).cloned().unwrap_or_else(|| {
                match role.as_deref() {
                    Some(value) if value != "all" && value != "starred" => value.to_string(),
                    _ => String::new(),
                }
            });
            let color = convert::account_extras(&settings, summary.account_id).color;
            convert::thread_item(
                summary,
                latest_message,
                &color,
                item_folder,
                &item_role,
            )
        })
        .collect();

    let mut payload = json!({
        "items": items,
        "count": items.len(),
        "offset": offset,
        "limit": limit,
    });
    if items.len() as i64 == limit {
        payload["nextCursor"] = json!(format!("o{}", offset + limit));
    }
    Ok(payload)
}

/* ---------------- 邮件定位辅助 ---------------- */

fn message_row(
    app: &Arc<App>,
    core: &flectar_mail_core::Core,
    id: i64,
) -> Result<Option<MessageRow>, RpcError> {
    app.rt
        .block_on(core.db.read(move |conn| message_repo::get_row(conn, id)))
        .map_err(|error| core_error("读取邮件失败", error))
}

fn thread_not_found(thread: &str) -> RpcError {
    RpcError::invalid(format!("会话不存在：{thread}"))
}

/// 会话的所有消息 id，附带账户校验（与 legacy 的 resolve_thread_account 同语义）。
fn thread_message_ids(
    app: &Arc<App>,
    core: &flectar_mail_core::Core,
    thread: &str,
    requested_account: Option<i64>,
) -> Result<Vec<i64>, RpcError> {
    let thread_id = thread
        .trim()
        .parse::<i64>()
        .map_err(|_| thread_not_found(thread))?;
    let detail = app
        .rt
        .block_on(core.get_thread(thread_id))
        .map_err(|_| thread_not_found(thread))?;
    if let Some(account_id) = requested_account.filter(|value| *value > 0) {
        if account_id != detail.thread.account_id {
            return Err(thread_not_found(thread));
        }
    }
    if detail.messages.is_empty() {
        return Err(thread_not_found(thread));
    }
    Ok(detail.messages.iter().map(|message| message.id).collect())
}

/// 写工具的目标消息：messageId 优先，其次整条 threadId 会话（同 legacy）。
fn resolve_targets(
    app: &Arc<App>,
    handle: &EngineHandle,
    map: &Map<String, Value>,
) -> Result<Vec<i64>, RpcError> {
    let core = handle.core();
    if let Some(id) = opt_i64(map, "messageId")? {
        if message_row(app, core, id)?.is_none() {
            return Err(RpcError::invalid(format!("邮件不存在：{id}")));
        }
        return Ok(vec![id]);
    }
    let thread = opt_str(map, "threadId")?
        .filter(|value| !value.is_empty())
        .ok_or_else(|| RpcError::invalid("需要 messageId 或 threadId 之一"))?;
    thread_message_ids(app, core, &thread, opt_i64(map, "accountId")?)
}

/// 按需把正文拉到 `cached`；网络失败/超时返回 `None`（调用方转 pending）。
async fn cached_body(core: &flectar_mail_core::Core, message_id: i64) -> Option<MessageDetail> {
    let mut detail = core.get_body(message_id).await.ok()?;
    if detail.body_state == "cached" {
        return Some(detail);
    }
    let deadline = Instant::now() + BODY_TIMEOUT;
    while detail.body_state != "cached" && Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(250)).await;
        match core.get_body(message_id).await {
            Ok(next) => detail = next,
            Err(_) => return None,
        }
    }
    (detail.body_state == "cached").then_some(detail)
}

/// 正文展示文本：优先纯文本，空则把 HTML 降级为文本（legacy `mail_read` 口径）。
fn body_text(text_body: Option<&str>, html_body: Option<&str>) -> String {
    let text = text_body.unwrap_or_default();
    if text.trim().is_empty() {
        html_to_text(html_body.unwrap_or_default())
    } else {
        text.to_string()
    }
}

fn mail_read(app: &Arc<App>, handle: &EngineHandle, map: &Map<String, Value>) -> RpcResult {
    check_keys(map, &["threadId", "messageId", "accountId", "network"])?;
    let thread_id = opt_str(map, "threadId")?;
    let message_id = opt_i64(map, "messageId")?;
    if thread_id.is_none() && message_id.is_none() {
        return Err(RpcError::invalid("需要 threadId 或 messageId 之一"));
    }
    if thread_id.is_some() && message_id.is_some() {
        return Err(RpcError::invalid("threadId 与 messageId 只能给一个"));
    }
    let network = opt_bool(map, "network")?.unwrap_or(true);
    let core = handle.core();

    // 定位消息集合与所属账户（与 legacy 的 messageId / threadId 分支一致）。
    let (output_thread, subject, account_id, mut messages) = match message_id {
        Some(id) => {
            let row = message_row(app, core, id)?
                .ok_or_else(|| RpcError::invalid(format!("邮件不存在：{id}")))?;
            let subject = row.subject.clone();
            let mut messages = Vec::new();
            if let Some(thread_id) = row.thread_id {
                if let Ok(detail) = app.rt.block_on(core.get_thread(thread_id)) {
                    messages = detail
                        .messages
                        .into_iter()
                        .filter(|message| message.id == id)
                        .collect();
                }
            }
            if messages.is_empty() {
                return Err(RpcError::invalid(format!("邮件不存在：{id}")));
            }
            (None, subject, row.account_id, messages)
        }
        None => {
            let thread = thread_id.clone().unwrap_or_default();
            let ids =
                thread_message_ids(app, core, &thread, opt_i64(map, "accountId")?)?;
            let thread_number = thread
                .trim()
                .parse::<i64>()
                .map_err(|_| thread_not_found(&thread))?;
            let detail = app
                .rt
                .block_on(core.get_thread(thread_number))
                .map_err(|_| thread_not_found(&thread))?;
            let subject = detail
                .messages
                .first()
                .map(|message| message.subject.clone())
                .unwrap_or_default();
            let mut messages = detail.messages;
            messages.sort_by_key(|message| (message.date, message.id));
            // 保持和 legacy 相同的 messageIds 顺序。
            messages.retain(|message| ids.contains(&message.id));
            (Some(thread), subject, detail.thread.account_id, messages)
        }
    };
    messages.sort_by_key(|message| (message.date, message.id));

    let accounts = app
        .rt
        .block_on(core.list_accounts())
        .map_err(|error| core_error("读取账户失败", error))?;
    let account_email = accounts
        .iter()
        .find(|account| account.id == account_id)
        .map(|account| account.email.clone())
        .ok_or_else(|| RpcError::invalid("账户不存在"))?;

    let total = messages.len();
    let (sections, message_ids, pending_bodies) = app.rt.block_on(async {
        let mut sections = Vec::with_capacity(total);
        let mut message_ids = Vec::with_capacity(total);
        let mut pending = 0usize;
        for (index, mut message) in messages.into_iter().enumerate() {
            message_ids.push(message.id);
            let mut ready = message.body_state == "cached";
            if !ready && network {
                if let Some(fetched) = cached_body(core, message.id).await {
                    message = fetched;
                    ready = true;
                }
            }
            let header = format!(
                "[{}/{}] id={} {}",
                index + 1,
                total,
                message.id,
                format_time(message.date),
            );
            let mut section = format!(
                "{header}\n发件人：{} <{}>\n收件人：{}",
                message.from.name.clone().unwrap_or_default(),
                message.from.email,
                convert::emails(&message.to).join(", "),
            );
            let cc = convert::emails(&message.cc);
            if !cc.is_empty() {
                section.push_str(&format!("\n抄送：{}", cc.join(", ")));
            }
            if !message.attachments.is_empty() {
                section.push_str("\n（有附件，MCP 不展示附件内容）");
            }
            if ready {
                let text = body_text(
                    message.text_body.as_deref(),
                    message.html_body.as_deref(),
                );
                if text.trim().is_empty() {
                    section.push_str(&format!("\n正文：（空）\n摘要：{}", message.snippet));
                } else {
                    section.push_str(&format!("\n正文：\n{}", text.trim()));
                }
            } else {
                pending += 1;
                section.push_str(&format!(
                    "\n正文：（未缓存，本次未能获取）\n摘要：{}",
                    message.snippet
                ));
            }
            sections.push(section);
        }
        (sections, message_ids, pending)
    });

    let mut text = format!(
        "会话「{}」（{} 封，账户 {}）\n{}",
        subject,
        total,
        account_email,
        sections.join("\n\n----\n\n"),
    );
    if pending_bodies > 0 {
        text.push_str(&format!(
            "\n\n注意：{pending_bodies} 封正文未取到（离线或服务器不可达）。",
        ));
    }
    Ok(json!({
        "format": "plain",
        "text": text,
        "threadId": output_thread,
        "accountId": account_id,
        "subject": subject,
        "messageIds": message_ids,
    }))
}

/* ---------------- 写工具 ---------------- */

fn mail_flag(app: &Arc<App>, handle: &EngineHandle, map: &Map<String, Value>) -> RpcResult {
    check_keys(
        map,
        &["messageId", "threadId", "accountId", "seen", "flagged", "answered"],
    )?;
    let seen = opt_bool(map, "seen")?;
    let flagged = opt_bool(map, "flagged")?;
    let answered = opt_bool(map, "answered")?;
    if seen.is_none() && flagged.is_none() && answered.is_none() {
        return Err(RpcError::invalid("至少要给 seen / flagged / answered 之一"));
    }
    if answered.is_some() {
        // core 不存单封的 answered 位（会话的「已回复」由外发邮件推导）。
        return Err(RpcError::new(
            -32004,
            "unsupported：flectar 引擎不跟踪 answered 标记",
        ));
    }
    let ids = resolve_targets(app, handle, map)?;
    let count = ids.len();
    let core = handle.core();
    app.rt.block_on(async {
        if let Some(value) = seen {
            let kind = if value {
                ActionKind::MarkRead
            } else {
                ActionKind::MarkUnread
            };
            core.perform_action(PerformActionArgs {
                kind,
                target: ActionTarget::Messages(ids.clone()),
                params: None,
            })
            .await
            .map_err(|error| core_error("更新已读状态失败", error))?;
        }
        if let Some(value) = flagged {
            let kind = if value {
                ActionKind::Star
            } else {
                ActionKind::Unstar
            };
            core.perform_action(PerformActionArgs {
                kind,
                target: ActionTarget::Messages(ids.clone()),
                params: None,
            })
            .await
            .map_err(|error| core_error("更新星标状态失败", error))?;
        }
        Ok::<_, RpcError>(())
    })?;
    Ok(json!({
        "ok": true,
        "updated": count,
        "sync": "deferred",
        "note": "本地已生效；服务器推送为尽力而为，失败会留在待同步队列随下次同步重试",
    }))
}

/// 移动目标：三种内置角色或显式文件夹 id。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MoveTarget {
    Archive,
    Trash,
    Spam,
    Folder(i64),
}

fn move_target(
    destination: Option<&str>,
    folder_id: Option<i64>,
) -> Result<MoveTarget, RpcError> {
    if destination.is_some() && folder_id.is_some() {
        return Err(RpcError::invalid("destination 与 folderId 只能给一个"));
    }
    match (folder_id, destination) {
        (Some(id), _) => Ok(MoveTarget::Folder(id)),
        (None, Some("trash")) => Ok(MoveTarget::Trash),
        (None, Some("junk")) => Ok(MoveTarget::Spam),
        (None, Some("archive")) | (None, None) => Ok(MoveTarget::Archive),
        (None, Some(other)) => Err(RpcError::invalid(format!(
            "destination 只支持 archive / trash / junk，收到：{other}"
        ))),
    }
}

fn mail_move(app: &Arc<App>, handle: &EngineHandle, map: &Map<String, Value>) -> RpcResult {
    check_keys(
        map,
        &["messageId", "threadId", "accountId", "destination", "folderId"],
    )?;
    let destination = opt_str(map, "destination")?;
    let folder_id = opt_i64(map, "folderId")?;
    let target = move_target(destination.as_deref(), folder_id)?;
    if let MoveTarget::Folder(id) = target {
        let folders = app
            .rt
            .block_on(handle.core().list_folders(None))
            .map_err(|error| core_error("读取文件夹失败", error))?;
        if !folders.iter().any(|folder| folder.id == id) {
            return Err(RpcError::invalid(format!("目标文件夹不存在：{id}")));
        }
    }
    let ids = resolve_targets(app, handle, map)?;
    let count = ids.len();
    let (kind, params) = match target {
        MoveTarget::Archive => (ActionKind::Archive, None),
        MoveTarget::Trash => (ActionKind::Trash, None),
        MoveTarget::Spam => (ActionKind::Spam, None),
        MoveTarget::Folder(id) => (
            ActionKind::Move,
            Some(ActionParams {
                wake_at: None,
                target_folder_id: Some(id),
                label_id: None,
            }),
        ),
    };
    app.rt
        .block_on(handle.core().perform_action(PerformActionArgs {
            kind,
            target: ActionTarget::Messages(ids),
            params,
        }))
        .map_err(|error| core_error("移动邮件失败", error))?;
    Ok(json!({
        "ok": true,
        "moved": count,
        "destination": folder_id.map(|id| json!(format!("folder:{id}"))).unwrap_or_else(|| json!(destination.unwrap_or_else(|| "archive".into()))),
        "sync": "deferred",
    }))
}

fn mail_send(app: &Arc<App>, handle: &EngineHandle, map: &Map<String, Value>) -> RpcResult {
    check_keys(
        map,
        &["accountId", "to", "cc", "bcc", "subject", "body", "dryRun"],
    )?;
    let account_id = opt_i64(map, "accountId")?
        .ok_or_else(|| RpcError::invalid("缺少参数 accountId"))?;
    if account_id <= 0 {
        return Err(RpcError::invalid("accountId 必须是插件账户 id（正整数）"));
    }
    let to = opt_str_array(map, "to")?;
    let cc = opt_str_array(map, "cc")?;
    let bcc = opt_str_array(map, "bcc")?;
    if to.is_empty() && cc.is_empty() && bcc.is_empty() {
        return Err(RpcError::invalid("请至少填写一个收件人（to / cc / bcc）"));
    }
    let subject = opt_str(map, "subject")?.unwrap_or_default();
    let body = opt_str(map, "body")?.unwrap_or_default();
    let dry_run = opt_bool(map, "dryRun")?.unwrap_or(false);
    let core = handle.core();

    let accounts = app
        .rt
        .block_on(core.list_accounts())
        .map_err(|error| core_error("读取账户失败", error))?;
    let account = accounts
        .iter()
        .find(|account| account.id == account_id)
        .ok_or_else(|| RpcError::invalid(format!("账户不存在：{account_id}")))?;
    let undo_seconds = app
        .rt
        .block_on(core.get_settings())
        .unwrap_or_default()
        .undo_send_seconds;

    if dry_run {
        let display_name = account
            .display_name
            .clone()
            .or_else(|| account.name.clone())
            .unwrap_or_default();
        return Ok(json!({
            "dryRun": true,
            "from": format!("{} <{}>", display_name, account.email),
            "to": to,
            "cc": cc,
            "bcc": bcc,
            "subject": if subject.trim().is_empty() { "(无主题)" } else { subject.as_str() },
            "bodyPreview": preview_text(&body),
            "undoSeconds": undo_seconds,
            "note": "预览模式：未写发件箱、未联网。去掉 dryRun 或设为 false 再次调用才会真正排队发送",
        }));
    }

    let addresses = |items: &[String]| -> Vec<Address> {
        items
            .iter()
            .map(|email| Address {
                name: None,
                email: email.clone(),
            })
            .collect()
    };

    // B12：agent 权限模型的「仅草稿」扩展。默认配置（writable=false）不进此
    // 分支，既有「排队发送」行为不变；用户显式授予写权且保持仅草稿时，发送
    // 转为落草稿（上游语义：agent 永远不直接发信），并记入活动日志。
    let access = super::agent::access_get(app, handle)?;
    if access.writable && access.drafts_only {
        let subject = if subject.trim().is_empty() {
            "(无主题)".to_string()
        } else {
            subject
        };
        let (body_text, body_html) = if body.contains('<') {
            (html_to_text(&body), body.clone())
        } else {
            (body.clone(), body_to_html(&body))
        };
        let draft_id = app
            .rt
            .block_on(core.save_draft(SaveDraftArgs {
                draft_id: None,
                account_id,
                from: None,
                to: addresses(&to),
                cc: addresses(&cc),
                bcc: addresses(&bcc),
                subject,
                body_text,
                body_html: Some(body_html),
                mode: "new".into(),
                in_reply_to_message_id: None,
                in_reply_to_header: None,
                attachments: Vec::new(),
                request_read_receipt: false,
                importance: Importance::default(),
            }))
            .map_err(|error| core_error("保存草稿失败", error))?;
        super::agent::record_activity(
            app,
            handle,
            "mail_send",
            Some(account_id),
            1,
            flectar_mail_core::models::AgentOutcome::Done,
            Vec::new(),
        );
        return Ok(json!({
            "draftsOnly": true,
            "draftId": draft_id,
            "note": "仅草稿模式：已保存草稿、未排队发送；由用户审阅后自行发送（关闭「仅草稿」后才会进入发件箱）",
        }));
    }

    let subject = if subject.trim().is_empty() {
        "(无主题)".to_string()
    } else {
        subject
    };
    let (body_text, body_html) = if body.contains('<') {
        (html_to_text(&body), body.clone())
    } else {
        (body.clone(), body_to_html(&body))
    };
    let draft_id = app
        .rt
        .block_on(core.save_draft(SaveDraftArgs {
            draft_id: None,
            account_id,
            from: None,
            to: addresses(&to),
            cc: addresses(&cc),
            bcc: addresses(&bcc),
            subject,
            body_text,
            body_html: Some(body_html),
            mode: "new".into(),
            in_reply_to_message_id: None,
            in_reply_to_header: None,
            attachments: Vec::new(),
            request_read_receipt: false,
            importance: Importance::default(),
        }))
        .map_err(|error| core_error("保存草稿失败", error))?;
    let queued = app
        .rt
        .block_on(core.queue_send(QueueSendArgs {
            draft_id,
            send_at: None,
            remind_at: None,
        }))
        .map_err(|error| core_error("加入发件箱失败", error))?;
    Ok(json!({
        "queued": true,
        "outboxId": queued.action_id,
        "scheduledAt": queued.dispatch_at,
        "undoSeconds": undo_seconds,
        "note": "已进入发件箱（撤销窗口内可在界面撤销）；投递是异步的，本响应不代表服务器已接收",
    }))
}

/* ---------------- B12 新增工具（flectar 实现） ---------------- */

/// execute 解析：B12 写组的两阶段开关（缺省 false = 只预览）。
fn execute_flag(map: &Map<String, Value>) -> Result<bool, RpcError> {
    Ok(opt_bool(map, "execute")?.unwrap_or(false))
}

fn mail_search(app: &Arc<App>, handle: &EngineHandle, map: &Map<String, Value>) -> RpcResult {
    check_keys(map, &["query", "accountId", "cursor", "limit"])?;
    super::agent::gate_read(app, handle, "mail_search")?;
    let query = opt_str(map, "query")?.unwrap_or_default();
    if query.trim().is_empty() {
        return Err(RpcError::invalid("参数 query 必须是非空文本"));
    }
    // 复用 mail_list 的检索/分页/形状（core.search + ThreadItem JSON）。
    let mut patched = map.clone();
    patched.insert("query".into(), json!(query));
    mail_list(app, handle, &patched)
}

fn mail_thread(app: &Arc<App>, handle: &EngineHandle, map: &Map<String, Value>) -> RpcResult {
    check_keys(map, &["threadId", "accountId", "network"])?;
    super::agent::gate_read(app, handle, "mail_thread")?;
    let thread = opt_str(map, "threadId")?
        .filter(|value| !value.is_empty())
        .ok_or_else(|| RpcError::invalid("需要 threadId"))?;
    let network = opt_bool(map, "network")?.unwrap_or(true);
    let thread_id = thread
        .trim()
        .parse::<i64>()
        .map_err(|_| RpcError::invalid(format!("会话不存在：{thread}")))?;
    let core = handle.core();
    let detail = app
        .rt
        .block_on(core.get_thread(thread_id))
        .map_err(|_| RpcError::invalid(format!("会话不存在：{thread}")))?;
    if let Some(account_id) = opt_i64(map, "accountId")?.filter(|value| *value > 0) {
        if account_id != detail.thread.account_id {
            return Err(RpcError::invalid(format!("会话不存在：{thread}")));
        }
    }
    let mut messages = Vec::with_capacity(detail.messages.len());
    let mut missing_bodies = 0usize;
    for message in &detail.messages {
        // 与 mail_read 同口径：正文未缓存且允许联网时按需抓取（30s 上限）。
        let loaded = if message.body_state == "cached" {
            Some(message.clone())
        } else if network {
            app.rt.block_on(cached_body(core, message.id))
        } else {
            None
        };
        let (body_state, text) = match &loaded {
            Some(full) => (
                "cached".to_string(),
                body_text(full.text_body.as_deref(), full.html_body.as_deref()),
            ),
            None => {
                missing_bodies += 1;
                (message.body_state.clone(), message.snippet.clone())
            }
        };
        messages.push(json!({
            "id": message.id,
            "from": { "name": message.from.name, "email": message.from.email },
            "to": message.to.iter().map(|a| json!({ "name": a.name, "email": a.email })).collect::<Vec<_>>(),
            "cc": message.cc.iter().map(|a| json!({ "name": a.name, "email": a.email })).collect::<Vec<_>>(),
            "date": message.date,
            "unread": !message.is_read,
            "flagged": message.is_starred,
            "isDraft": message.is_draft,
            "isOutgoing": message.is_outgoing,
            "hasAttachments": !message.attachments.is_empty(),
            "bodyState": body_state,
            "bodyText": text,
        }));
    }
    Ok(json!({
        "threadId": thread_id.to_string(),
        "accountId": detail.thread.account_id,
        "subject": detail.thread.subject,
        "count": messages.len(),
        "messages": messages,
        "missingBodies": missing_bodies,
        "note": "未标已读；bodyState!=cached 表示正文未缓存且本次未能获取，返回的是摘要",
    }))
}

fn calendar_list(app: &Arc<App>, handle: &EngineHandle, map: &Map<String, Value>) -> RpcResult {
    check_keys(map, &["accountId"])?;
    super::agent::gate_read(app, handle, "calendar_list")?;
    let params = Value::Object(map.clone());
    super::calendar::list(app, handle, &params)
}

fn calendar_events(app: &Arc<App>, handle: &EngineHandle, map: &Map<String, Value>) -> RpcResult {
    check_keys(map, &["from", "to", "calendarIds"])?;
    super::agent::gate_read(app, handle, "calendar_events")?;
    let params = Value::Object(map.clone());
    super::calendar::events(app, handle, &params)
}

fn contacts_search(app: &Arc<App>, handle: &EngineHandle, map: &Map<String, Value>) -> RpcResult {
    check_keys(map, &["query", "limit"])?;
    super::agent::gate_read(app, handle, "contacts_search")?;
    let mut params = Value::Object(map.clone());
    if let Some(limit) = params.get("limit").and_then(Value::as_i64) {
        // MCP 上限 50，比协议层（100）更保守
        if limit > 50 {
            params
                .as_object_mut()
                .unwrap()
                .insert("limit".into(), json!(50));
        }
    }
    super::contacts::list(app, handle, &params)
}

fn mail_draft(app: &Arc<App>, handle: &EngineHandle, map: &Map<String, Value>) -> RpcResult {
    check_keys(map, &["accountId", "to", "cc", "bcc", "subject", "body", "execute"])?;
    let execute = execute_flag(map)?;
    super::agent::gate_write(app, handle, "mail_draft", execute)?;
    let account_id = opt_i64(map, "accountId")?
        .filter(|value| *value > 0)
        .ok_or_else(|| RpcError::invalid("需要 accountId"))?;
    let to = opt_str_array(map, "to")?;
    let cc = opt_str_array(map, "cc")?;
    let bcc = opt_str_array(map, "bcc")?;
    if to.is_empty() && cc.is_empty() && bcc.is_empty() {
        return Err(RpcError::invalid("to/cc/bcc 至少需要一个收件人"));
    }
    let subject = opt_str(map, "subject")?.unwrap_or_default();
    let body = opt_str(map, "body")?.unwrap_or_default();
    if !execute {
        let core = handle.core();
        let accounts = app
            .rt
            .block_on(core.list_accounts())
            .map_err(|error| core_error("读取账户失败", error))?;
        let account = accounts
            .iter()
            .find(|account| account.id == account_id)
            .ok_or_else(|| RpcError::invalid(format!("账户不存在：{account_id}")))?;
        let display_name = account
            .display_name
            .clone()
            .or_else(|| account.name.clone())
            .unwrap_or_default();
        return Ok(json!({
            "dryRun": true,
            "accountId": account_id,
            "from": format!("{} <{}>", display_name, account.email),
            "to": to,
            "cc": cc,
            "bcc": bcc,
            "subject": if subject.trim().is_empty() { "(无主题)" } else { subject.as_str() },
            "bodyPreview": preview_text(&body),
            "note": "预览模式：未写草稿箱。加 execute:true 再次调用才会真正保存草稿",
        }));
    }
    // execute：复用协议层 draft/save（core.save_draft，先草稿箱；不发信）
    let params = json!({
        "accountId": account_id,
        "toAddrs": to,
        "ccAddrs": cc,
        "bccAddrs": bcc,
        "subject": if subject.trim().is_empty() { "(无主题)".to_string() } else { subject },
        "bodyHtml": body.contains('<').then_some(body.clone()).unwrap_or_else(|| body_to_html(&body)),
        "attachments": [],
        "inReplyTo": "",
    });
    let result = super::compose::draft_save(app, handle, &params)?;
    super::agent::record_activity(
        app,
        handle,
        "mail_draft",
        Some(account_id),
        1,
        flectar_mail_core::models::AgentOutcome::Done,
        Vec::new(),
    );
    Ok(json!({
        "ok": true,
        "draftId": result.get("id"),
        "updatedAt": result.get("updatedAt"),
        "note": "草稿已保存到草稿箱；由用户审阅后自行发送",
    }))
}

fn mail_snooze(app: &Arc<App>, handle: &EngineHandle, map: &Map<String, Value>) -> RpcResult {
    check_keys(map, &["messageId", "threadId", "accountId", "wakeAt", "execute"])?;
    let execute = execute_flag(map)?;
    super::agent::gate_write(app, handle, "mail_snooze", execute)?;
    let wake_at = opt_i64(map, "wakeAt")?
        .filter(|value| *value > 0)
        .ok_or_else(|| RpcError::invalid("需要 wakeAt（UTC 毫秒）"))?;
    let ids = resolve_targets(app, handle, map)?;
    if !execute {
        return Ok(json!({
            "dryRun": true,
            "wakeAt": wake_at,
            "messages": ids.len(),
            "note": "预览模式：未改动邮件。加 execute:true 再次调用才会真正稍后处理",
        }));
    }
    let params = json!({ "ids": ids, "wakeAt": wake_at });
    let result = super::snooze::snooze(app, handle, &params)?;
    let action_ids: Vec<i64> = result
        .get("actionIds")
        .and_then(Value::as_array)
        .map(|items| items.iter().filter_map(Value::as_i64).collect())
        .unwrap_or_default();
    // snooze 是 core pending 动作：带 actionIds 记录，活动日志可一键撤销。
    super::agent::record_activity(
        app,
        handle,
        "mail_snooze",
        None,
        ids.len() as i64,
        flectar_mail_core::models::AgentOutcome::Done,
        action_ids,
    );
    Ok(json!({
        "ok": true,
        "snoozed": ids.len(),
        "wakeAt": wake_at,
        "undoable": true,
        "note": "已稍后处理；可在设置 → Agent 访问的活动日志撤销",
    }))
}

/// 规则动作覆盖：`action` 简名 → core RuleAction（kind 内部 tag，camelCase）。
fn rule_action_override(
    action: &str,
    folder_id: Option<i64>,
    label_id: Option<i64>,
) -> Result<Value, RpcError> {
    match action {
        "move" => {
            let folder = folder_id.ok_or_else(|| RpcError::invalid("action=move 需要 folderId"))?;
            Ok(json!({ "kind": "move", "folder": folder }))
        }
        "archive" => Ok(json!({ "kind": "archive" })),
        "trash" => Ok(json!({ "kind": "trash" })),
        "junk" => Ok(json!({ "kind": "junk" })),
        "markRead" => Ok(json!({ "kind": "markRead" })),
        "star" => Ok(json!({ "kind": "star" })),
        "addLabel" => {
            let label = label_id.ok_or_else(|| RpcError::invalid("action=addLabel 需要 labelId"))?;
            Ok(json!({ "kind": "label", "label": label }))
        }
        other => Err(RpcError::invalid(format!(
            "action 只支持 move/archive/trash/junk/markRead/star/addLabel，收到：{other}"
        ))),
    }
}

fn rules_create(app: &Arc<App>, handle: &EngineHandle, map: &Map<String, Value>) -> RpcResult {
    check_keys(
        map,
        &["messageId", "threadId", "name", "action", "folderId", "labelId", "accountId", "execute"],
    )?;
    let execute = execute_flag(map)?;
    super::agent::gate_write(app, handle, "rules_create", execute)?;
    let message_id = opt_i64(map, "messageId")?;
    let thread_id = opt_str(map, "threadId")?;
    // 拟规则：据邮件（或会话里最新的外人来信）
    let rule = if let Some(message_id) = message_id.filter(|value| *value > 0) {
        super::rules::from_message(app, handle, &json!({ "messageId": message_id }))?
    } else if let Some(thread) = thread_id.as_deref().filter(|value| !value.is_empty()) {
        super::rules::from_thread(app, handle, &json!({ "threadId": thread }))?
    } else {
        return Err(RpcError::invalid("需要 messageId 或 threadId 之一"));
    };
    let mut rule = rule
        .get("rule")
        .cloned()
        .ok_or_else(|| RpcError::internal("规则拟稿缺失"))?;
    let override_account = opt_i64(map, "accountId")?.filter(|value| *value > 0);
    if let Some(object) = rule.as_object_mut() {
        if let Some(name) = opt_str(map, "name")?.filter(|value| !value.is_empty()) {
            object.insert("name".into(), json!(name));
        }
        if let Some(account_id) = override_account {
            object.insert("accountId".into(), json!(account_id));
        }
        if let Some(action) = opt_str(map, "action")?.filter(|value| !value.is_empty()) {
            let action = rule_action_override(&action, opt_i64(map, "folderId")?, opt_i64(map, "labelId")?)?;
            object.insert("actions".into(), json!([action.clone()]));
            // 移走类动作默认止步（与 UI 建规则的默认一致）
            if matches!(
                action.get("kind").and_then(Value::as_str),
                Some("move") | Some("archive") | Some("trash") | Some("junk")
            ) {
                object.insert("stop".into(), json!(true));
            }
        }
    }
    if !execute {
        return Ok(json!({
            "dryRun": true,
            "rule": rule,
            "note": "预览模式：未保存规则。加 execute:true 再次调用才会真正创建",
        }));
    }
    let saved = super::rules::save(app, handle, &json!({ "rule": rule }))?;
    super::agent::record_activity(
        app,
        handle,
        "rules_create",
        override_account,
        1,
        flectar_mail_core::models::AgentOutcome::Done,
        Vec::new(),
    );
    Ok(json!({
        "ok": true,
        "rule": saved.get("rule"),
        "note": "规则已创建；对新进邮件生效",
    }))
}

fn calendar_event_create(
    app: &Arc<App>,
    handle: &EngineHandle,
    map: &Map<String, Value>,
) -> RpcResult {
    check_keys(
        map,
        &["calendarId", "accountId", "title", "startsAt", "endsAt", "location", "description", "attendees", "execute"],
    )?;
    let execute = execute_flag(map)?;
    super::agent::gate_write(app, handle, "calendar_event_create", execute)?;
    let title = opt_str(map, "title")?
        .filter(|value| !value.is_empty())
        .ok_or_else(|| RpcError::invalid("需要 title"))?;
    let starts_at = opt_i64(map, "startsAt")?
        .filter(|value| *value > 0)
        .ok_or_else(|| RpcError::invalid("需要 startsAt（UTC 毫秒）"))?;
    let ends_at = opt_i64(map, "endsAt")?.filter(|value| *value > starts_at);
    let attendees: Vec<Value> = opt_str_array(map, "attendees")?
        .into_iter()
        .map(|email| json!({ "email": email }))
        .collect();
    let mut event = json!({
        "title": title,
        "startsAt": starts_at,
        "description": opt_str(map, "description")?,
        "location": opt_str(map, "location")?,
    });
    if let Some(ends_at) = ends_at {
        event["endsAt"] = json!(ends_at);
    } else {
        // core 要求结束晚于开始；未给结束时间按全天事件处理（+1 天）
        event["allDay"] = json!(true);
    }
    if !attendees.is_empty() {
        event["attendees"] = Value::Array(attendees);
    }
    let mut params = Map::new();
    if let Some(calendar_id) = opt_i64(map, "calendarId")?.filter(|value| *value > 0) {
        params.insert("calendarId".into(), json!(calendar_id));
    }
    if let Some(account_id) = opt_i64(map, "accountId")?.filter(|value| *value > 0) {
        params.insert("accountId".into(), json!(account_id));
    }
    params.insert("event".into(), event.clone());
    let params = Value::Object(params);
    if !execute {
        return Ok(json!({
            "dryRun": true,
            "event": event,
            "note": "预览模式：未创建日程。加 execute:true 再次调用才会真正创建",
        }));
    }
    let result = super::calendar::event_save(app, handle, &params)?;
    super::agent::record_activity(
        app,
        handle,
        "calendar_event_create",
        opt_i64(map, "accountId")?,
        1,
        flectar_mail_core::models::AgentOutcome::Done,
        Vec::new(),
    );
    Ok(json!({
        "ok": true,
        "event": result.get("event"),
        "note": "日程已创建",
    }))
}

fn contact_save(app: &Arc<App>, handle: &EngineHandle, map: &Map<String, Value>) -> RpcResult {
    check_keys(map, &["contact", "execute"])?;
    let execute = execute_flag(map)?;
    super::agent::gate_write(app, handle, "contact_save", execute)?;
    let contact = map
        .get("contact")
        .filter(|node| node.is_object())
        .ok_or_else(|| RpcError::invalid("需要 contact 对象"))?;
    // core 只按 details.emails 值列表落库（`email` 字段仅用于展示），简写
    // 形状 {name, email} 若不回填 emails 会静默丢地址。
    let contact = normalize_contact_emails(contact);
    let params = json!({ "contact": contact });
    if !execute {
        return Ok(json!({
            "dryRun": true,
            "contact": contact,
            "note": "预览模式：未保存联系人。加 execute:true 再次调用才会真正保存",
        }));
    }
    let result = super::contacts::save(app, handle, &params)?;
    super::agent::record_activity(
        app,
        handle,
        "contact_save",
        None,
        1,
        flectar_mail_core::models::AgentOutcome::Done,
        Vec::new(),
    );
    Ok(json!({
        "ok": true,
        "contact": result.get("contact"),
        "note": "联系人已保存",
    }))
}

/// 简写联系人形状归一化：`emails` 缺失且 `email` 非空时，用 `email` 合成
/// 单条首选值列表；已有 `emails` 列表时原样透传。
fn normalize_contact_emails(contact: &Value) -> Value {
    let Some(node) = contact.as_object() else {
        return contact.clone();
    };
    let has_emails = node
        .get("emails")
        .and_then(Value::as_array)
        .is_some_and(|items| {
            items
                .iter()
                .any(|item| !item.get("value").and_then(Value::as_str).unwrap_or_default().trim().is_empty())
        });
    if has_emails {
        return contact.clone();
    }
    let email = node
        .get("email")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or_default();
    if email.is_empty() {
        return contact.clone();
    }
    let mut out = node.clone();
    out.insert(
        "emails".into(),
        json!([{ "key": "", "value": email, "label": "", "preference": 1 }]),
    );
    Value::Object(out)
}

/* ---------------- W4-E 新增工具（逐工具配置 + 审批） ---------------- */

/// `mailbox_folders`：按账户分组的邮箱/文件夹清单（含计数）。只读。
fn mailbox_folders(app: &Arc<App>, handle: &EngineHandle, map: &Map<String, Value>) -> RpcResult {
    check_keys(map, &["accountId"])?;
    super::agent::gate_read(app, handle, "mailbox_folders")?;
    let wanted = opt_i64(map, "accountId")?.unwrap_or(0);
    let core = handle.core();
    let (accounts, folders, counts) = app.rt.block_on(async {
        let accounts = core
            .list_accounts()
            .await
            .map_err(|error| core_error("读取账户失败", error))?;
        let folders = core
            .list_folders(None)
            .await
            .map_err(|error| core_error("读取文件夹失败", error))?;
        let counts = folder_counts(core).await;
        Ok::<_, RpcError>((accounts, folders, counts))
    })?;

    let mut items = Vec::new();
    for account in accounts
        .iter()
        .filter(|account| wanted <= 0 || account.id == wanted)
    {
        let folders_json: Vec<Value> = folders
            .iter()
            .filter(|folder| folder.account_id == account.id)
            .map(|folder| {
                let (unread, total) = counts.get(&folder.id).copied().unwrap_or((0, 0));
                let mailbox = convert::mailbox_with_counts(folder, folder.id, unread, total);
                json!({
                    "id": mailbox.id,
                    "name": mailbox.name,
                    "role": mailbox.role,
                    "unread": mailbox.unread,
                    "total": mailbox.total,
                    "selectable": mailbox.selectable,
                })
            })
            .collect();
        items.push(json!({
            "accountId": account.id,
            "accountEmail": account.email,
            "folders": folders_json,
            "folderCount": folders_json.len(),
        }));
    }
    Ok(json!({ "items": items, "count": items.len() }))
}

/// `contact_lookup`：按姓名/邮箱查联系人（默认前 8 条）。只读。
///
/// W5-A：主路径改走 core `suggest_contacts`——多词全匹配（重音不敏感）、
/// 搜索算子先剥离、按互动频率排名，agent 拿到的就是「用户最常联系的」，
/// 而不是通讯录词匹配的任意顺序。suggest 取不到（空结果或 core 报错）时
/// 回退 contacts::list（通讯录记录词匹配，带 accountId 过滤）。返回形状
/// 不变：id/name/email 精简三条；suggest 层没有联系人 id（学习联系人无
/// 落库记录），该路径 id 恒为 null。accountId 是 v1 形状的历史参数，仅
/// 回退路径使用。
fn contact_lookup(app: &Arc<App>, handle: &EngineHandle, map: &Map<String, Value>) -> RpcResult {
    check_keys(map, &["query", "accountId", "limit"])?;
    super::agent::gate_read(app, handle, "contact_lookup")?;
    let query = opt_str(map, "query")?
        .filter(|value| !value.is_empty())
        .ok_or_else(|| RpcError::invalid("需要 query（姓名或邮箱）"))?;
    let account_id = opt_i64(map, "accountId")?.filter(|value| *value > 0);
    let limit = opt_i64(map, "limit")?.filter(|value| *value > 0).unwrap_or(8).min(50);
    let core = handle.core();

    // 主路径：core suggest_contacts。报错按「取不到」处理，走回退而不是失败。
    let suggestions = app
        .rt
        .block_on(core.suggest_contacts(query.clone(), limit))
        .unwrap_or_default();
    let items: Vec<Value> = if suggestions.is_empty() {
        // 回退：contacts::list 词匹配（与改造前的行为一致，兼容空建议库）。
        let mut params = Map::new();
        params.insert("query".into(), json!(query));
        if let Some(account_id) = account_id {
            params.insert("accountId".into(), json!(account_id));
        }
        params.insert("limit".into(), json!(limit));
        let result = super::contacts::list(app, handle, &Value::Object(params))?;
        // 主 email 可能为空（地址存在 details.emails 里），此时取第一个邮箱。
        let primary_or_first = |item: &Value| -> Value {
            let email = item.get("email").and_then(Value::as_str).unwrap_or("");
            if !email.is_empty() {
                return json!(email);
            }
            item.get("emails")
                .and_then(Value::as_array)
                .and_then(|emails| emails.first())
                .and_then(|entry| entry.get("value").cloned())
                .unwrap_or_else(|| json!(""))
        };
        result
            .get("items")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .map(|item| {
                        json!({
                            "id": item.get("id"),
                            "name": item.get("name"),
                            "email": primary_or_first(item),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default()
    } else {
        suggestions
            .iter()
            .map(|item| {
                json!({
                    "id": Value::Null,
                    "name": item.name,
                    "email": item.email,
                })
            })
            .collect()
    };
    let count = items.len();
    Ok(json!({
        "query": query,
        "items": items,
        "count": count,
    }))
}

/// `draft_send`：发送一份已有草稿（mail_draft 的 execute 产物）。一次性生效
/// （无 dryRun），默认 requiresApproval=true；还需 `writable` 开且关掉
/// 「仅草稿」（上游语义：agent 永不直接发信，draftsOnly 开启时拒绝）。
/// 走 compose 域发送封装（save_draft + queue_send + 撤销窗口），不绕过。
fn draft_send(app: &Arc<App>, handle: &EngineHandle, map: &Map<String, Value>) -> RpcResult {
    check_keys(map, &["draftId"])?;
    super::agent::gate_write(app, handle, "draft_send", true)?;
    let view = super::agent::access_get(app, handle)?;
    if view.drafts_only {
        super::agent::record_activity(
            app,
            handle,
            "draft_send",
            None,
            0,
            flectar_mail_core::models::AgentOutcome::Refused,
            Vec::new(),
        );
        return Err(RpcError::new(
            -32000,
            "permission denied：仅草稿模式开启时 Agent 不能发送（设置 → Agent 访问 → 关闭“仅草稿”）",
        ));
    }
    let draft_id = opt_i64(map, "draftId")?
        .filter(|value| *value > 0)
        .ok_or_else(|| RpcError::invalid("需要 draftId（mail_draft execute 返回的草稿 id）"))?;
    let core = handle.core();
    let args = app
        .rt
        .block_on(core.get_draft(draft_id))
        .map_err(|error| RpcError::invalid(format!("草稿不存在或不可读：{draft_id}（{error}）")))?;
    if args.to.is_empty() && args.cc.is_empty() && args.bcc.is_empty() {
        return Err(RpcError::invalid(format!(
            "草稿 {draft_id} 没有收件人，请先用 mail_draft 补全"
        )));
    }
    // 草稿原样入队：把存量内容映射回 compose/send 参数（含附件），重存草稿
    // 与入队都走引擎既有路径。
    let emails = |addrs: &[flectar_mail_core::models::Address]| -> Vec<String> {
        addrs.iter().map(|address| address.email.clone()).collect()
    };
    let attachments: Vec<Value> = args
        .attachments
        .iter()
        .map(|attachment| {
            json!({
                "name": attachment.filename,
                "path": attachment.file_path,
                "mime": attachment.mime_type.clone().unwrap_or_default(),
                "size": 0,
            })
        })
        .collect();
    let params = json!({
        "accountId": args.account_id,
        "to": emails(&args.to),
        "cc": emails(&args.cc),
        "bcc": emails(&args.bcc),
        "subject": args.subject,
        "html": args.body_html.clone().unwrap_or_else(|| args.body_text.clone()),
        "draftId": draft_id,
        "inReplyTo": args.in_reply_to_header.clone().unwrap_or_default(),
        "attachments": attachments,
    });
    let result = super::compose::send(app, handle, &params)?;
    super::agent::record_activity(
        app,
        handle,
        "draft_send",
        Some(args.account_id),
        1,
        flectar_mail_core::models::AgentOutcome::Done,
        Vec::new(),
    );
    Ok(json!({
        "ok": true,
        "queued": true,
        "draftId": draft_id,
        "outboxId": result.get("outboxId"),
        "scheduledAt": result.get("scheduledAt"),
        "undoSeconds": result.get("undoSeconds"),
        "note": "草稿已进入发件箱（撤销窗口内可在界面撤销）；投递是异步的，本响应不代表服务器已接收",
    }))
}

/// `calendar_delete`：删除一个日程。一次性生效（无 dryRun），默认
/// requiresApproval=true；还需 `writable` 开。MCP 默认不通知参会人
/// （notify 需显式 true），避免 agent 误发取消邮件。
fn calendar_delete(app: &Arc<App>, handle: &EngineHandle, map: &Map<String, Value>) -> RpcResult {
    check_keys(map, &["id", "notify"])?;
    super::agent::gate_write(app, handle, "calendar_delete", true)?;
    let id = opt_i64(map, "id")?
        .filter(|value| *value > 0)
        .ok_or_else(|| RpcError::invalid("需要 id（calendar_events 返回的日程 id）"))?;
    let notify = opt_bool(map, "notify")?.unwrap_or(false);
    super::calendar::event_delete(app, handle, &json!({ "id": id, "notify": notify }))?;
    super::agent::record_activity(
        app,
        handle,
        "calendar_delete",
        None,
        1,
        flectar_mail_core::models::AgentOutcome::Done,
        Vec::new(),
    );
    Ok(json!({
        "ok": true,
        "deleted": true,
        "id": id,
        "notify": notify,
        "note": if notify { "日程已删除并通知参会人" } else { "日程已删除（未通知参会人）" },
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn contact_shorthand_email_backfills_emails_list() {
        let contact = serde_json::json!({ "name": "Ada", "email": "ada@example.com" });
        let fixed = normalize_contact_emails(&contact);
        let emails = fixed.get("emails").and_then(Value::as_array).unwrap();
        assert_eq!(emails.len(), 1);
        assert_eq!(emails[0].get("value").and_then(Value::as_str), Some("ada@example.com"));
        assert_eq!(emails[0].get("preference").and_then(Value::as_u64), Some(1));
    }

    #[test]
    fn contact_with_emails_list_passes_through() {
        let contact = serde_json::json!({
            "name": "Ada",
            "email": "ada@example.com",
            "emails": [{ "value": "ada@example.com", "preference": 1 }]
        });
        assert_eq!(normalize_contact_emails(&contact), contact);
    }

    #[test]
    fn contact_without_any_email_is_untouched() {
        let contact = serde_json::json!({ "name": "Ada" });
        assert_eq!(normalize_contact_emails(&contact), contact);
    }
    use crate::secrets::SecretStore;
    use std::path::PathBuf;
    use std::sync::Mutex;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "dbx-mail-engine-mcp-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// 临时目录启动 core（无账户、不上网），App 的 legacy DB 保持空。
    fn flectar_app(data_dir: &std::path::Path) -> Arc<App> {
        std::env::set_var("DBX_MAIL_SECRET_FILE", "1");
        let conn = crate::db::open(&data_dir.join("dbx-mail.db")).unwrap();
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .unwrap();
        let secrets = SecretStore::new(data_dir);
        let handle = runtime
            .block_on(super::super::start(data_dir, Arc::new(secrets.clone())))
            .expect("flectar 引擎应能在临时目录启动");
        Arc::new(App {
            data_dir: data_dir.to_path_buf(),
            db: Mutex::new(conn),
            secrets,
            rt: runtime,
            syncing: crate::SyncRegistry::new(),
            token_cache: Mutex::new(HashMap::new()),
            oauth_pending: Mutex::new(HashMap::new()),
            host_sessions: Mutex::new(HashMap::new()),
            engine_links: Mutex::new(crate::engine::hostconn::load_links(data_dir)),
            engine_oauth: Mutex::new(HashMap::new()),
            engine_migration: Mutex::new(None),
            engine: Mutex::new(Some(handle)),
            engine_error: Mutex::new(None),
        })
    }

    fn call(app: &Arc<App>, tool: &str, arguments: Value) -> Result<Value, RpcError> {
        crate::mcp::call(app, &json!({ "tool": tool, "arguments": arguments }))
    }

    fn payload(result: Value) -> Value {
        serde_json::from_str(result["content"][0]["text"].as_str().unwrap()).unwrap()
    }

    #[test]
    fn move_target_mapping_matches_legacy() {
        assert_eq!(move_target(None, None).unwrap(), MoveTarget::Archive);
        assert_eq!(
            move_target(Some("archive"), None).unwrap(),
            MoveTarget::Archive
        );
        assert_eq!(move_target(Some("trash"), None).unwrap(), MoveTarget::Trash);
        assert_eq!(move_target(Some("junk"), None).unwrap(), MoveTarget::Spam);
        assert_eq!(
            move_target(None, Some(7)).unwrap(),
            MoveTarget::Folder(7)
        );
        let error = move_target(Some("archive"), Some(7)).unwrap_err();
        assert!(error.message.contains("只能给一个"));
        let error = move_target(Some("archive2"), None).unwrap_err();
        assert!(error.message.contains("只支持 archive / trash / junk"));
    }

    #[test]
    fn body_text_prefers_plain_then_html() {
        assert_eq!(body_text(Some("纯文本"), Some("<p>HTML</p>")), "纯文本");
        assert_eq!(body_text(Some("   "), Some("<p>你好</p>")), "你好");
        assert_eq!(body_text(None, None), "");
    }

    #[test]
    fn tool_surface_matches_legacy_and_empty_mailbox_is_empty() {
        let dir = temp_dir("tools");
        let app = flectar_app(&dir);

        let definitions = crate::mcp::tool_definitions();
        let names: Vec<&str> = definitions["tools"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|tool| tool["name"].as_str())
            .collect();
        assert_eq!(
            names,
            vec![
                // 既有六工具（B12 前上线，顺序不变）
                "folder_list",
                "mail_list",
                "mail_read",
                "mail_flag",
                "mail_move",
                "mail_send",
                // B12 只读组
                "mail_search",
                "mail_thread",
                "calendar_list",
                "calendar_events",
                "contacts_search",
                // B12 写组（默认 dryRun）
                "mail_draft",
                "mail_snooze",
                "rules_create",
                "calendar_event_create",
                "contact_save",
                // W4-E 只读组
                "mailbox_folders",
                "contact_lookup",
                // W4-E 写组（一次性生效，默认 requiresApproval）
                "draft_send",
                "calendar_delete",
            ]
        );
        // 只读组带 readOnlyHint 注记；写组沿用既有写工具的注记风格（无注记）
        for tool in definitions["tools"].as_array().unwrap() {
            let name = tool["name"].as_str().unwrap();
            let read_only = tool
                .get("annotations")
                .and_then(|annotations| annotations.get("readOnlyHint"))
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let schema = tool.get("inputSchema");
            assert!(schema.and_then(Value::as_object).is_some(), "{name} 缺 inputSchema");
            assert!(
                tool.get("description").and_then(Value::as_str).is_some(),
                "{name} 缺 description"
            );
            if matches!(
                name,
                "mail_search" | "mail_thread" | "calendar_list" | "calendar_events" | "contacts_search"
            ) {
                assert!(read_only, "{name} 应带 readOnlyHint");
            }
        }
        // 每个已声明的工具都必须由 core 分支认识（不是「未知工具」）。
        for name in &names {
            if let Err(error) = call(&app, name, json!({})) {
                assert!(
                    !error.message.contains(&format!("未知工具：{name}")),
                    "{name} 未被 core 分支实现：{}",
                    error.message
                );
            }
        }

        let listed = payload(call(&app, "mail_list", json!({})).unwrap());
        assert_eq!(listed["items"], json!([]));
        assert_eq!(listed["count"], json!(0));
        assert_eq!(listed["offset"], json!(0));

        let folder = payload(call(&app, "folder_list", json!({})).unwrap());
        assert_eq!(folder["items"], json!([]));

        let error = call(&app, "mail_read", json!({ "messageId": 987654 })).unwrap_err();
        assert_eq!(error.code, -32602);
        assert!(error.message.contains("邮件不存在：987654"));

        let error = call(&app, "mail_flag", json!({ "messageId": 42, "seen": true }))
            .unwrap_err();
        assert!(error.message.contains("邮件不存在：42"));

        let error = call(&app, "mail_move", json!({ "destination": "nope" })).unwrap_err();
        assert!(error.message.contains("只支持 archive / trash / junk"));

        let error = call(&app, "mail_move", json!({})).unwrap_err();
        assert!(error.message.contains("需要 messageId 或 threadId 之一"));

        let error = call(&app, "mail_send", json!({ "to": ["bob@example.com"] })).unwrap_err();
        assert!(error.message.contains("缺少参数 accountId"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn folder_list_and_send_dry_run_use_core_engine() {
        let dir = temp_dir("send");
        let app = flectar_app(&dir);
        let core = app.engine.lock().unwrap().as_ref().unwrap().core().clone();

        // 账户只存在于 core（legacy DB 为空）；下面的 dryRun 能识别它，
        // 说明 mcp/call 确实走了引擎分支。导入便携配置不联网。
        let imported = app
            .rt
            .block_on(core.import_account_configs(vec![
                flectar_mail_core::models::PortableAccountConfig {
                    email: "alice@example.com".into(),
                    display_name: Some("Alice".into()),
                    name: None,
                    provider: flectar_mail_core::models::Provider::Generic,
                    auth_kind: flectar_mail_core::models::AuthKind::Password,
                    mail_protocol: flectar_mail_core::models::MailProtocol::Imap,
                    username: "alice".into(),
                    jmap_url: String::new(),
                    incoming_host: "127.0.0.1".into(),
                    incoming_port: 1,
                    smtp_host: String::new(),
                    smtp_port: 0,
                    settings: flectar_mail_core::models::AccountSettings::new(
                        flectar_mail_core::models::MailConnectionSettings::new(
                            flectar_mail_core::models::ConnectionSecurity::Tls,
                            flectar_mail_core::models::ConnectionSecurity::Tls,
                        ),
                    ),
                },
            ]))
            .unwrap();
        assert_eq!(imported, 1);
        let account = app
            .rt
            .block_on(core.list_accounts())
            .unwrap()
            .into_iter()
            .find(|account| account.email == "alice@example.com")
            .unwrap();

        // 与 legacy 一致：folder_list 只列文件夹，账户没有文件夹就没有条目。
        let folder = payload(call(&app, "folder_list", json!({})).unwrap());
        assert_eq!(folder["items"], json!([]));

        // dryRun 只预览：草稿/待发动作数量不变。
        let before = app
            .rt
            .block_on(core.db.read(|conn| {
                let messages: i64 =
                    conn.query_row("SELECT COUNT(*) FROM messages", [], |row| row.get(0))?;
                let actions: i64 =
                    conn.query_row("SELECT COUNT(*) FROM pending_actions", [], |row| row.get(0))?;
                Ok::<_, CoreError>((messages, actions))
            }))
            .unwrap();
        let preview = payload(
            call(
                &app,
                "mail_send",
                json!({
                    "accountId": account.id,
                    "to": ["bob@example.com"],
                    "subject": "预览",
                    "body": "hello",
                    "dryRun": true,
                }),
            )
            .unwrap(),
        );
        assert_eq!(preview["dryRun"], json!(true));
        assert_eq!(preview["to"], json!(["bob@example.com"]));
        assert!(preview["from"].as_str().unwrap().contains("alice@example.com"));
        let after = app
            .rt
            .block_on(core.db.read(|conn| {
                let messages: i64 =
                    conn.query_row("SELECT COUNT(*) FROM messages", [], |row| row.get(0))?;
                let actions: i64 =
                    conn.query_row("SELECT COUNT(*) FROM pending_actions", [], |row| row.get(0))?;
                Ok::<_, CoreError>((messages, actions))
            }))
            .unwrap();
        assert_eq!(before, after, "dryRun 不得写草稿或排队");
        assert!(app.rt.block_on(core.scheduled_sends()).unwrap().is_empty());

        let _ = std::fs::remove_dir_all(&dir);
    }

    /* ---------------- B12：agent 权限 / dryRun / 活动日志 ---------------- */

    /// agent/* 的快捷入口（走 dispatch::route 域链，与真实分发一致）。
    fn agent_call(
        app: &Arc<App>,
        method: &str,
        params: Value,
    ) -> Result<Value, RpcError> {
        crate::dispatch::route(app, method, &params)
            .unwrap_or_else(|| panic!("{method} 应由 agent 域认领"))
    }

    #[test]
    fn agent_access_defaults_and_round_trip() {
        let dir = temp_dir("b12-access");
        let app = flectar_app(&dir);

        // 默认：readable=true / writable=false / draftsOnly=true，带工具目录
        let access = agent_call(&app, "agent/access", json!({})).unwrap();
        assert_eq!(access["readable"], json!(true));
        assert_eq!(access["writable"], json!(false));
        assert_eq!(access["draftsOnly"], json!(true));
        let tools = access["tools"].as_array().unwrap();
        assert_eq!(tools.len(), 20, "W4-E 后工具面应为 20 个");

        // accessSet：局部补丁（只给 writable），返回与再次读取一致
        let set = agent_call(&app, "agent/accessSet", json!({ "writable": true })).unwrap();
        assert_eq!(set["writable"], json!(true));
        assert_eq!(set["readable"], json!(true));
        assert_eq!(set["draftsOnly"], json!(true));
        let access = agent_call(&app, "agent/access", json!({})).unwrap();
        assert_eq!(access["writable"], json!(true));

        // 关掉读，恢复默认写
        let set = agent_call(
            &app,
            "agent/accessSet",
            json!({ "readable": false, "writable": false }),
        )
        .unwrap();
        assert_eq!(set["readable"], json!(false));
        assert_eq!(set["writable"], json!(false));

        // 非布尔值拒绝
        let error = agent_call(&app, "agent/accessSet", json!({ "writable": "yes" })).unwrap_err();
        assert_eq!(error.code, -32602);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn agent_gate_denies_writes_by_default_and_dry_run_stays_allowed() {
        let dir = temp_dir("b12-gate");
        let app = flectar_app(&dir);

        // 默认 writable=false：execute:true 拒绝（-32000 permission denied）
        let error = call(&app, "contact_save", json!({ "contact": { "name": "A", "email": "a@x.y" }, "execute": true })).unwrap_err();
        assert_eq!(error.code, -32000);
        assert!(error.message.contains("permission denied"), "{}", error.message);

        // dryRun（缺省）不受写门卫限制：纯预览、不落库
        let result = call(&app, "contact_save", json!({ "contact": { "name": "A", "email": "a@x.y" } })).unwrap();
        let preview = payload(result);
        assert_eq!(preview["dryRun"], json!(true));
        let core = app.engine.lock().unwrap().as_ref().unwrap().core().clone();
        let contacts: i64 = app
            .rt
            .block_on(core.db.read(|conn| {
                let count: i64 =
                    conn.query_row("SELECT COUNT(*) FROM contact_entries", [], |row| row.get(0))?;
                Ok::<_, CoreError>(count)
            }))
            .unwrap();
        assert_eq!(contacts, 0, "dryRun 不得写联系人");

        // 拒绝会被记为 refused 活动
        let activity = agent_call(&app, "agent/activity", json!({})).unwrap();
        let items = activity["items"].as_array().unwrap();
        assert!(
            items
                .iter()
                .any(|item| item["tool"] == json!("contact_save")
                    && item["outcome"] == json!("refused")
                    && item["undoable"] == json!(false)),
            "拒绝应记 refused 活动：{:?}",
            items
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn agent_gate_denies_reads_when_readable_off() {
        let dir = temp_dir("b12-read-gate");
        let app = flectar_app(&dir);
        agent_call(&app, "agent/accessSet", json!({ "readable": false })).unwrap();
        let error = call(&app, "mail_search", json!({ "query": "x" })).unwrap_err();
        assert_eq!(error.code, -32000);
        assert!(error.message.contains("permission denied"));
        // 拒绝记录 refused 活动
        let activity = agent_call(&app, "agent/activity", json!({})).unwrap();
        assert!(activity["items"].as_array().unwrap().iter().any(|item| item["tool"] == json!("mail_search") && item["outcome"] == json!("refused")));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn agent_activity_undo_and_clear_round_trip() {
        let dir = temp_dir("b12-activity");
        let app = flectar_app(&dir);

        // 制造一条 refused（默认无写权；execute:true 才过写门卫）
        let _ = call(&app, "rules_create", json!({ "messageId": 1, "execute": true }));

        let activity = agent_call(&app, "agent/activity", json!({ "limit": 10 })).unwrap();
        let items = activity["items"].as_array().unwrap();
        assert!(!items.is_empty());
        let first = &items[0];
        assert!(first["id"].as_i64().unwrap() > 0);
        assert_eq!(first["outcome"], json!("refused"));
        assert_eq!(first["undoable"], json!(false));
        // summary 不含邮件内容（只有工具名/条数）
        let summary = first["summary"].as_str().unwrap();
        assert!(!summary.is_empty());

        // 无可撤的活动 undo 返回 ok:false（不报错）
        let undo = agent_call(&app, "agent/undo", json!({ "activityId": first["id"] })).unwrap();
        assert_eq!(undo["ok"], json!(false));

        // 清空后活动列表为空
        let cleared = agent_call(&app, "agent/activityClear", json!({})).unwrap();
        assert_eq!(cleared["ok"], json!(true));
        let activity = agent_call(&app, "agent/activity", json!({})).unwrap();
        assert_eq!(activity["items"], json!([]));

        // undo 参数校验
        let error = agent_call(&app, "agent/undo", json!({})).unwrap_err();
        assert_eq!(error.code, -32602);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn b12_mail_thread_and_reads_have_agent_summaries_not_content() {
        let dir = temp_dir("b12-shape");
        let app = flectar_app(&dir);

        // 空库下只读工具的形状：错误为参数错误而不是未知工具
        let error = call(&app, "mail_thread", json!({ "threadId": "nope" })).unwrap_err();
        assert!(error.message.contains("会话不存在"));
        let result = call(&app, "calendar_list", json!({})).unwrap();
        let listed = payload(result);
        assert_eq!(listed["items"], json!([]));
        let result = call(&app, "calendar_events", json!({})).unwrap();
        assert_eq!(payload(result)["items"], json!([]));
        let result = call(&app, "contacts_search", json!({})).unwrap();
        let items = payload(result)["items"].clone();
        assert_eq!(items, json!([]));

        // 活动摘要生成：条数与撤销态
        assert!(crate::engine::agent::summary_for("mail_snooze", 3, false).contains('3'));
        assert!(crate::engine::agent::summary_for("contact_save", 1, true).starts_with("已撤销"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    /* ---------------- W4-E：agent/config / 禁用 / 审批 / 新工具 ---------------- */

    #[test]
    fn agent_config_gate_disables_tools_and_records_activity() {
        let dir = temp_dir("w4-config");
        let app = flectar_app(&dir);

        // 默认：updatedAt=null（从未配置）、20 个工具全启用、审批只默认给
        // draft_send / calendar_delete
        let config = agent_call(&app, "agent/config", json!({})).unwrap();
        assert_eq!(config["updatedAt"], Value::Null);
        let tools = config["tools"].as_array().unwrap();
        assert_eq!(tools.len(), 20);
        for item in tools {
            let name = item["tool"].as_str().unwrap();
            assert_eq!(item["enabled"], json!(true), "{name} 默认应启用");
            let expected = matches!(name, "draft_send" | "calendar_delete");
            assert_eq!(
                item["requiresApproval"], json!(expected),
                "{name} 审批默认值不符"
            );
        }

        // 禁用 mail_list → mcp/call 报 -32602「工具已被禁用」，并记 refused 活动
        let set = agent_call(
            &app,
            "agent/configSet",
            json!({ "tool": "mail_list", "enabled": false }),
        )
        .unwrap();
        assert_eq!(set["tools"].as_array().unwrap().len(), 20);
        assert!(set["updatedAt"].as_i64().is_some());
        assert_eq!(set["config"]["tools"].as_array().unwrap().len(), 20);
        let error = call(&app, "mail_list", json!({})).unwrap_err();
        assert_eq!(error.code, -32602);
        assert!(error.message.contains("工具已被禁用"), "{}", error.message);
        let log = agent_call(&app, "agent/activity", json!({})).unwrap();
        let refused = log["items"].as_array().unwrap();
        assert!(
            refused
                .iter()
                .any(|item| item["tool"] == json!("mail_list")
                    && item["outcome"] == json!("refused")),
            "禁用拒绝应记活动：{refused:?}"
        );

        // configSet 落盘后回读一致（模拟重启后的新 config_load）
        let reloaded = crate::engine::agent::config_load(&app.data_dir);
        assert!(!reloaded.tools["mail_list"].enabled);

        // 重新启用 → 工具恢复可用
        agent_call(
            &app,
            "agent/configSet",
            json!({ "tools": [{ "tool": "mail_list", "enabled": true }] }),
        )
        .unwrap();
        let result = call(&app, "mail_list", json!({ "limit": 1 })).unwrap();
        assert!(payload(result)["items"].is_array());

        // 未知工具的配置被拒绝；未知工具调用仍是未知工具错误
        let error = agent_call(
            &app,
            "agent/configSet",
            json!({ "tool": "nope", "enabled": false }),
        )
        .unwrap_err();
        assert_eq!(error.code, -32602);
        let error = call(&app, "nope", json!({})).unwrap_err();
        assert!(error.message.contains("未知工具"));

        // reset 恢复默认（mail_list 保持启用、审批值回默认）
        let reset = agent_call(&app, "agent/configSet", json!({ "reset": true })).unwrap();
        let reset_tools = reset["tools"].as_array().unwrap();
        assert!(reset_tools
            .iter()
            .all(|item| item["enabled"] == json!(true)));

        // 两阶段工具预览不受审批影响（contact_save 无 approve 也出预览）
        let result = call(
            &app,
            "contact_save",
            json!({ "contact": { "name": "A", "email": "a@x.y" } }),
        )
        .unwrap();
        assert_eq!(payload(result)["dryRun"], json!(true));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn draft_send_requires_approval_writable_and_not_drafts_only() {
        let dir = temp_dir("w4-draft-send");
        let app = flectar_app(&dir);
        let core = app.engine.lock().unwrap().as_ref().unwrap().core().clone();
        let imported = app
            .rt
            .block_on(core.import_account_configs(vec![
                flectar_mail_core::models::PortableAccountConfig {
                    email: "alice@example.com".into(),
                    display_name: Some("Alice".into()),
                    name: None,
                    provider: flectar_mail_core::models::Provider::Generic,
                    auth_kind: flectar_mail_core::models::AuthKind::Password,
                    mail_protocol: flectar_mail_core::models::MailProtocol::Imap,
                    username: "alice".into(),
                    jmap_url: String::new(),
                    incoming_host: "127.0.0.1".into(),
                    incoming_port: 1,
                    smtp_host: "127.0.0.1".into(),
                    smtp_port: 2525,
                    settings: flectar_mail_core::models::AccountSettings::new(
                        flectar_mail_core::models::MailConnectionSettings::new(
                            flectar_mail_core::models::ConnectionSecurity::Tls,
                            flectar_mail_core::models::ConnectionSecurity::Tls,
                        ),
                    ),
                },
            ]))
            .unwrap();
        assert_eq!(imported, 1);
        let account = app
            .rt
            .block_on(core.list_accounts())
            .unwrap()
            .into_iter()
            .find(|account| account.email == "alice@example.com")
            .unwrap();

        // 草稿：mail_draft execute（默认 writable=false 也会被拒，先开写）
        let error = call(
            &app,
            "mail_draft",
            json!({
                "accountId": account.id,
                "to": ["bob@example.com"],
                "subject": "草稿发送",
                "body": "hello draft",
                "execute": true,
            }),
        )
        .unwrap_err();
        assert_eq!(error.code, -32000);
        agent_call(&app, "agent/accessSet", json!({ "writable": true })).unwrap();
        let result = call(
            &app,
            "mail_draft",
            json!({
                "accountId": account.id,
                "to": ["bob@example.com"],
                "subject": "草稿发送",
                "body": "hello draft",
                "execute": true,
            }),
        )
        .unwrap();
        let draft_id = payload(result)["draftId"].as_i64().unwrap();

        // draft_send 默认 requiresApproval=true：不带 approve → -32000（审批）
        let error = call(&app, "draft_send", json!({ "draftId": draft_id })).unwrap_err();
        assert_eq!(error.code, -32000);
        assert!(error.message.contains("approval required"), "{}", error.message);

        // approve:true 过审批关，但仅草稿模式默认开着 → 拒绝直接发信
        let error = call(
            &app,
            "draft_send",
            json!({ "draftId": draft_id, "approve": true }),
        )
        .unwrap_err();
        assert_eq!(error.code, -32000);
        assert!(error.message.contains("仅草稿"), "{}", error.message);

        // 关掉仅草稿 → 真正入队（走 compose 发送封装：撤销窗口 + 发件箱）
        agent_call(
            &app,
            "agent/accessSet",
            json!({ "draftsOnly": false }),
        )
        .unwrap();
        let result = call(
            &app,
            "draft_send",
            json!({ "draftId": draft_id, "approve": true }),
        )
        .unwrap();
        let sent = payload(result);
        assert_eq!(sent["queued"], json!(true));
        assert!(sent["outboxId"].as_i64().unwrap() > 0);
        let scheduled = app.rt.block_on(core.scheduled_sends()).unwrap();
        assert_eq!(scheduled.len(), 1, "draft_send 应经发件箱排队");

        // 活动日志有 done 的 draft_send 记录
        let log = agent_call(&app, "agent/activity", json!({})).unwrap();
        assert!(log["items"].as_array().unwrap().iter().any(|item| {
            item["tool"] == json!("draft_send") && item["outcome"] == json!("done")
        }));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn w4_read_tools_list_shapes_and_calendar_delete_gate() {
        let dir = temp_dir("w4-read");
        let app = flectar_app(&dir);

        // mailbox_folders：空库返回空分组列表
        let result = call(&app, "mailbox_folders", json!({})).unwrap();
        assert_eq!(payload(result)["items"], json!([]));
        let result = call(&app, "contact_lookup", json!({ "query": "alice" })).unwrap();
        let lookup = payload(result);
        assert_eq!(lookup["query"], json!("alice"));
        assert_eq!(lookup["items"], json!([]));

        // contact_lookup 参数校验：query 必填
        let error = call(&app, "contact_lookup", json!({})).unwrap_err();
        assert_eq!(error.code, -32602);
        assert!(error.message.contains("query"));

        // calendar_delete 默认审批：不带 approve → -32000；approve:true 但
        // writable 关 → -32000 permission denied
        let error = call(&app, "calendar_delete", json!({ "id": 1 })).unwrap_err();
        assert_eq!(error.code, -32000);
        assert!(error.message.contains("approval required"), "{}", error.message);
        let error = call(
            &app,
            "calendar_delete",
            json!({ "id": 1, "approve": true }),
        )
        .unwrap_err();
        assert_eq!(error.code, -32000);
        assert!(error.message.contains("permission denied"), "{}", error.message);
        // id 校验在审批之后仍会到达（开写后缺 id 报参数错）
        agent_call(&app, "agent/accessSet", json!({ "writable": true })).unwrap();
        let error = call(
            &app,
            "calendar_delete",
            json!({ "approve": true }),
        )
        .unwrap_err();
        assert_eq!(error.code, -32602);
        assert!(error.message.contains("需要 id"));

        let _ = std::fs::remove_dir_all(&dir);
    }
}

//! 撰写/草稿/发件箱的 core 适配（P2 纵切 3）。
//!
//! 覆盖 `compose/send`、`draft/save`、`draft/list`、`draft/delete`、
//! `outbox/list`、`outbox/cancel`、`outbox/retry`、`outbox/delete`。返回形状
//! 与 v1 完全一致：草稿仍是 `Draft`、发件箱仍是 `OutboxItem`，前端（
//! `src/lib/rpc.ts`、`src/stores/composer.ts`）无需改动。
//!
//! 语义映射：
//! - v1 的「立即发送」也是先入发件箱（撤销窗口后才投递）；core 用
//!   `queue_send` + `sendAt` 表达同一件事，所以三种模式都走 `queue_send`，
//!   只有发件箱「重试」才用 `send_now`。
//! - v1 的草稿正文只有 HTML；core 要求 `bodyText` 兜底，这里从 HTML 提取。
//! - v1 用纯字符串 message-id 表示 `inReplyTo`；core 的
//!   `inReplyToMessageId` 是本地 message id，本插件用 `inReplyToHeader`。

use std::sync::Arc;

use flectar_mail_core::models::{
    Address, DraftAttachmentIn, Importance, ListOrder, MessageSummary, QueueSendArgs,
    SaveDraftArgs, ScheduledSend, View,
};
use flectar_mail_core::MessagePageRequest;
use serde_json::{json, Value};

use super::EngineHandle;
use crate::model;
use crate::{param_int, param_str, param_str_array, App, RpcError, RpcResult};

/// 立即发送时的最小调度延迟（毫秒），与 v1 一致，给撤销留出余量。
const MIN_SCHEDULE_DELAY: i64 = 800;
/// 延迟发送的最长窗口（秒），与 v1 一致。
const MAX_DELAY_SECONDS: i64 = 60 * 24 * 30;
/// 草稿列表一次取多少（core 单页上限 200，草稿量远小于此）。
const DRAFT_PAGE_LIMIT: i64 = 200;

fn core_error(context: &str, error: flectar_mail_core::error::CoreError) -> RpcError {
    RpcError::internal(format!("{context}：{error}"))
}

/// HTML → 纯文本兜底。core 的 `bodyText` 是必填项，v1 只存 HTML，这里做一
/// 个不引入依赖的最小转换：去标签、解常见实体、压缩空白。
pub(crate) fn html_to_text(html: &str) -> String {
    let mut text = String::with_capacity(html.len());
    let mut in_tag = false;
    let mut chars = html.chars().peekable();
    while let Some(ch) = chars.next() {
        match ch {
            '<' => {
                in_tag = true;
                // 块级标签在纯文本里保留一个分隔。
                let tag: String = chars
                    .clone()
                    .take_while(|ch| *ch != '>')
                    .collect::<String>()
                    .to_ascii_lowercase();
                if tag.starts_with("br")
                    || tag.starts_with("/p")
                    || tag.starts_with("/div")
                    || tag.starts_with("/li")
                    || tag.starts_with("/tr")
                {
                    text.push('\n');
                }
            }
            '>' if in_tag => in_tag = false,
            _ if in_tag => {}
            '&' => {
                let entity: String = chars
                    .clone()
                    .take_while(|ch| *ch != ';')
                    .take(8)
                    .collect::<String>();
                let decoded = match entity.as_str() {
                    "nbsp" => Some(' '),
                    "amp" => Some('&'),
                    "lt" => Some('<'),
                    "gt" => Some('>'),
                    "quot" => Some('"'),
                    "apos" | "#39" => Some('\''),
                    _ => None,
                };
                if let (Some(value), true) = (decoded, chars.clone().nth(entity.len()) == Some(';')) {
                    text.push(value);
                    for _ in 0..=entity.len() {
                        chars.next();
                    }
                } else {
                    text.push('&');
                }
            }
            _ => text.push(ch),
        }
    }
    let lines: Vec<String> = text
        .lines()
        .map(|line| line.split_whitespace().collect::<Vec<_>>().join(" "))
        .filter(|line| !line.is_empty())
        .collect();
    lines.join("\n")
}

/// 纯文本 → HTML 兜底（仅用于 core 侧创建的纯文本草稿）。
fn text_to_html(text: &str) -> String {
    let mut html = String::with_capacity(text.len());
    for (index, line) in text.lines().enumerate() {
        if index > 0 {
            html.push_str("<br>");
        }
        html.push_str(&line.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;"));
    }
    html
}

/// v1 的字符串地址数组 → core `Address`（无显示名）。
pub(crate) fn addresses(values: &[String]) -> Vec<Address> {
    values
        .iter()
        .map(|value| value.trim())
        .filter(|value| !value.is_empty())
        .map(|value| Address {
            name: None,
            email: value.to_string(),
        })
        .collect()
}

/// v1 附件（本地路径）→ core 草稿附件。core 会自己把文件复制进应用目录，
/// 所以这里只传路径与元数据。
pub(crate) fn draft_attachments(values: &[model::DraftAttachment]) -> Vec<DraftAttachmentIn> {
    values
        .iter()
        .map(|attachment| DraftAttachmentIn {
            file_path: attachment.path.clone(),
            filename: attachment.name.clone(),
            mime_type: (!attachment.mime.trim().is_empty()).then(|| attachment.mime.clone()),
        })
        .collect()
}

fn file_size(path: &str) -> i64 {
    std::fs::metadata(path)
        .map(|meta| meta.len() as i64)
        .unwrap_or(0)
}

/// 组装 core 草稿参数。`in_reply_to` 是 v1 的 message-id 头字符串。
#[allow(clippy::too_many_arguments)]
pub(crate) fn draft_args(
    account_id: i64,
    draft_id: Option<i64>,
    from_email: Option<&str>,
    to: &[String],
    cc: &[String],
    bcc: &[String],
    subject: &str,
    html: &str,
    attachments: &[model::DraftAttachment],
    in_reply_to: &str,
) -> SaveDraftArgs {
    let html = html.trim();
    SaveDraftArgs {
        draft_id,
        account_id,
        from: from_email
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(|email| Address {
                name: None,
                email: email.to_string(),
            }),
        to: addresses(to),
        cc: addresses(cc),
        bcc: addresses(bcc),
        subject: subject.to_string(),
        body_text: html_to_text(html),
        body_html: (!html.is_empty()).then(|| html.to_string()),
        mode: if in_reply_to.trim().is_empty() {
            "new".into()
        } else {
            "reply".into()
        },
        in_reply_to_message_id: None,
        in_reply_to_header: (!in_reply_to.trim().is_empty())
            .then(|| in_reply_to.trim().to_string()),
        attachments: draft_attachments(attachments),
        request_read_receipt: false,
        importance: Importance::Normal,
    }
}

/// v1 `compose/send` 的 `mode` → 调度时间（毫秒）。
///
/// 与 v1 `crate::compose::send` 的算法一致：`now` 走撤销窗口；`delay` 取
/// `delaySeconds`；`schedule` 取 `scheduledAt`；未知模式按 `now`。
pub(crate) fn scheduled_at(mode: &str, params: &Value, now: i64, undo_seconds: i64) -> i64 {
    match mode {
        "delay" => {
            let seconds = param_int(params, "delaySeconds", 0).clamp(0, MAX_DELAY_SECONDS);
            now + seconds * 1000
        }
        "schedule" => param_int(params, "scheduledAt", now).max(now + MIN_SCHEDULE_DELAY),
        _ => now + undo_seconds.clamp(0, 120) * 1000 + MIN_SCHEDULE_DELAY,
    }
}

/// core 的发件状态 → v1 发件箱状态（`queued`/`sending`/`failed`/`sent`/
/// `canceled`，W9-K7 起透传 `paused`/`retrying`）。
///
/// 当前 vendored core 的 `scheduled_sends` 只回 `pending`/`inflight`/`failed`
/// /`uncertain`（重试等待表现为带 `error` 的 pending）；这里仍把上游可能的
/// `paused`/`retrying` 直接透传，避免它们被默认臂抹成 queued（前端有对应
/// 标签，见 i18n `outbox.paused`/`outbox.retrying`）。
pub(crate) fn status_for_state(state: &str) -> &'static str {
    match state {
        "inflight" => "sending",
        "paused" => "paused",
        "retrying" => "retrying",
        "failed" | "uncertain" => "failed",
        "done" => "sent",
        "canceled" | "cancelled" => "canceled",
        _ => "queued",
    }
}

/// core 草稿 → v1 `Draft`。`SaveDraftArgs` 来自 `save_draft`/`get_draft`。
pub(crate) fn draft_from_core(message: &MessageSummary, args: &SaveDraftArgs) -> model::Draft {
    let attachments: Vec<model::DraftAttachment> = args
        .attachments
        .iter()
        .map(|attachment| model::DraftAttachment {
            name: attachment.filename.clone(),
            mime: attachment.mime_type.clone().unwrap_or_default(),
            size: file_size(&attachment.file_path),
            path: attachment.file_path.clone(),
        })
        .collect();
    model::Draft {
        id: message.id,
        account_id: args.account_id,
        to_addrs: args.to.iter().map(|address| address.email.clone()).collect(),
        cc_addrs: args.cc.iter().map(|address| address.email.clone()).collect(),
        bcc_addrs: args.bcc.iter().map(|address| address.email.clone()).collect(),
        subject: args.subject.clone(),
        body_html: args
            .body_html
            .clone()
            .unwrap_or_else(|| text_to_html(&args.body_text)),
        attachments,
        in_reply_to: args.in_reply_to_header.clone().unwrap_or_default(),
        // core 把引用链合并存进 message_refs，草稿 API 不返回；v1 的
        // `references` 用于回信头，core 发信时自行补 References。
        references: Vec::new(),
        updated_at: message.date,
        created_at: message.date,
    }
}

/// core 待发邮件 → v1 `OutboxItem`。
pub(crate) fn outbox_from_core(
    send: &ScheduledSend,
    account_email: &str,
    args: &SaveDraftArgs,
) -> model::OutboxItem {
    let attachments: Vec<model::DraftAttachment> = args
        .attachments
        .iter()
        .map(|attachment| model::DraftAttachment {
            name: attachment.filename.clone(),
            mime: attachment.mime_type.clone().unwrap_or_default(),
            size: file_size(&attachment.file_path),
            path: attachment.file_path.clone(),
        })
        .collect();
    model::OutboxItem {
        id: send.action_id,
        account_id: send.account_id,
        account_email: account_email.to_string(),
        to_addrs: args.to.iter().map(|address| address.email.clone()).collect(),
        cc_addrs: args.cc.iter().map(|address| address.email.clone()).collect(),
        bcc_addrs: args.bcc.iter().map(|address| address.email.clone()).collect(),
        subject: args.subject.clone(),
        body_html: args
            .body_html
            .clone()
            .unwrap_or_else(|| text_to_html(&args.body_text)),
        attachments,
        scheduled_at: send.send_at,
        status: status_for_state(&send.state).to_string(),
        error: send.error.clone().unwrap_or_default(),
        // core 不暴露发送尝试次数；失败会带 error，前端只展示文本。
        attempts: 0,
        created_at: 0,
        sent_at: 0,
        in_reply_to: args.in_reply_to_header.clone().unwrap_or_default(),
        references: Vec::new(),
    }
}

/// 从 v1 参数解析附件（`compose/send` 与 `draft/save` 共用）。
fn attachments_from_params(params: &Value) -> Result<Vec<model::DraftAttachment>, RpcError> {
    params
        .get("attachments")
        .cloned()
        .map(serde_json::from_value)
        .transpose()
        .map_err(|error| RpcError::invalid(format!("附件参数非法：{error}")))
        .map(|items| items.unwrap_or_default())
}

/// `compose/send`：v1 语义（总是先入发件箱）→ core `save_draft` +
/// `queue_send`。返回 `{outboxId, scheduledAt, undoSeconds}`。
pub fn send(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let account_id = param_int(params, "accountId", 0);
    if account_id <= 0 {
        return Err(RpcError::invalid("请选择发件账户"));
    }
    let to_addrs = param_str_array(params, "to");
    let cc_addrs = param_str_array(params, "cc");
    let bcc_addrs = param_str_array(params, "bcc");
    if to_addrs.is_empty() && cc_addrs.is_empty() && bcc_addrs.is_empty() {
        return Err(RpcError::invalid("请至少填写一个收件人"));
    }
    let attachments = attachments_from_params(params)?;
    for attachment in &attachments {
        if !std::path::Path::new(&attachment.path).is_file() {
            return Err(RpcError::internal(format!(
                "附件「{}」已不存在，请重新添加",
                attachment.name
            )));
        }
    }

    let subject = {
        let value = param_str(params, "subject");
        if value.trim().is_empty() {
            "(无主题)".to_string()
        } else {
            value
        }
    };
    let html = param_str(params, "html");
    let in_reply_to = param_str(params, "inReplyTo");
    let draft_id = param_int(params, "draftId", 0);
    let now = crate::now_ms();
    let core = handle.core();

    let (undo_seconds, scheduled_at) = app.rt.block_on(async {
        let exists = core
            .list_accounts()
            .await
            .map_err(|error| core_error("读取账户失败", error))?
            .iter()
            .any(|account| account.id == account_id);
        if !exists {
            return Err(RpcError::internal("账户不存在"));
        }
        let settings = core
            .get_settings()
            .await
            .map_err(|error| core_error("读取设置失败", error))?;
        let undo = settings.undo_send_seconds.clamp(0, 120);
        let at = scheduled_at(&param_str(params, "mode"), params, now, undo);
        Ok::<_, RpcError>((undo, at))
    })?;

    let from_email = {
        let value = param_str(params, "fromEmail");
        (!value.trim().is_empty()).then_some(value)
    };
    let args = draft_args(
        account_id,
        (draft_id > 0).then_some(draft_id),
        from_email.as_deref(),
        &to_addrs,
        &cc_addrs,
        &bcc_addrs,
        &subject,
        &html,
        &attachments,
        &in_reply_to,
    );
    let result = app.rt.block_on(async {
        let draft_id = core
            .save_draft(args)
            .await
            .map_err(|error| core_error("保存草稿失败", error))?;
        core.queue_send(QueueSendArgs {
            draft_id,
            send_at: Some(scheduled_at),
            remind_at: None,
        })
        .await
        .map_err(|error| core_error("写入发件箱失败", error))
    })?;

    Ok(json!({
        "outboxId": result.action_id,
        "scheduledAt": result.dispatch_at,
        "undoSeconds": undo_seconds,
    }))
}

/// `draft/save`：v1 `Draft` 载荷 → core 草稿，返回 `{id, updatedAt}`。
pub fn draft_save(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let account_id = param_int(params, "accountId", 0);
    if account_id <= 0 {
        return Err(RpcError::invalid("草稿缺少账户"));
    }
    let attachments = attachments_from_params(params)?;
    let from_email = {
        let value = param_str(params, "fromEmail");
        (!value.trim().is_empty()).then_some(value)
    };
    let args = draft_args(
        account_id,
        (param_int(params, "id", 0) > 0).then(|| param_int(params, "id", 0)),
        from_email.as_deref(),
        &param_str_array(params, "toAddrs"),
        &param_str_array(params, "ccAddrs"),
        &param_str_array(params, "bccAddrs"),
        &param_str(params, "subject"),
        &param_str(params, "bodyHtml"),
        &attachments,
        &param_str(params, "inReplyTo"),
    );
    let core = handle.core();
    let id = app.rt.block_on(async {
        let exists = core
            .list_accounts()
            .await
            .map_err(|error| core_error("读取账户失败", error))?
            .iter()
            .any(|account| account.id == account_id);
        if !exists {
            return Err(RpcError::internal("账户不存在"));
        }
        core.save_draft(args)
            .await
            .map_err(|error| core_error("保存草稿失败", error))
    })?;
    Ok(json!({ "id": id, "updatedAt": crate::now_ms() }))
}

/// `draft/list`：core `Drafts` 视图的每封草稿都取一次完整内容（附件/正文
/// 在 `get_draft` 里，摘要只够列表字段）。
pub fn draft_list(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let account_id = params.get("accountId").and_then(Value::as_i64);
    let core = handle.core();
    let page = app.rt.block_on(async {
        let page = core
            .list_messages(
                View::Drafts,
                None,
                account_id,
                None,
                None,
                MessagePageRequest {
                    cursor: None,
                    limit: DRAFT_PAGE_LIMIT,
                    order: ListOrder::NewestFirst,
                },
            )
            .await
            .map_err(|error| core_error("读取草稿失败", error))?;
        let mut items = Vec::with_capacity(page.messages.len());
        for message in page.messages {
            let args = core.get_draft(message.id).await.ok();
            match args {
                Some(args) => items.push(draft_from_core(&message, &args)),
                // 远端草稿的附件取不到时仍返回列表项，正文用摘要兜底。
                None => {
                    let args = SaveDraftArgs {
                        draft_id: Some(message.id),
                        account_id: message.account_id,
                        from: None,
                        to: message.to.clone(),
                        cc: Vec::new(),
                        bcc: Vec::new(),
                        subject: message.subject.clone(),
                        body_text: message.snippet.clone(),
                        body_html: None,
                        mode: "new".into(),
                        in_reply_to_message_id: None,
                        in_reply_to_header: None,
                        attachments: Vec::new(),
                        request_read_receipt: false,
                        importance: Importance::Normal,
                    };
                    items.push(draft_from_core(&message, &args));
                }
            }
        }
        Ok::<_, RpcError>(items)
    })?;
    Ok(json!({ "items": page }))
}

/// `draft/delete`：core 删草稿（同时取消它的待发）。
/// v1 对不存在的 id 静默成功，这里保持。
pub fn draft_delete(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let id = param_int(params, "id", 0);
    if id <= 0 {
        return Ok(json!({ "ok": true }));
    }
    let result = app.rt.block_on(handle.core().delete_draft(id));
    match result {
        Ok(_) => Ok(json!({ "ok": true })),
        Err(flectar_mail_core::error::CoreError::NotFound(_)) => Ok(json!({ "ok": true })),
        Err(error) => Err(core_error("删除草稿失败", error)),
    }
}

/// `outbox/list`：core 的 `scheduled_sends`（只含 pending/inflight/failed）。
/// 注：v1 会把 canceled 条目继续留在列表里；core 取消后立即消失，语义差异
/// 记在协议文档与 P1 进展里。
pub fn outbox_list(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let _ = params;
    let core = handle.core();
    let items = app.rt.block_on(async {
        let sends = core
            .scheduled_sends()
            .await
            .map_err(|error| core_error("读取发件箱失败", error))?;
        let accounts = core
            .list_accounts()
            .await
            .map_err(|error| core_error("读取账户失败", error))?;
        let mut items = Vec::with_capacity(sends.len());
        for send in sends {
            let email = accounts
                .iter()
                .find(|account| account.id == send.account_id)
                .map(|account| account.email.clone())
                .unwrap_or_default();
            let args = core.get_draft(send.draft_id).await.ok();
            match args {
                Some(args) => items.push(outbox_from_core(&send, &email, &args)),
                None => {
                    let args = SaveDraftArgs {
                        draft_id: Some(send.draft_id),
                        account_id: send.account_id,
                        from: None,
                        to: Vec::new(),
                        cc: Vec::new(),
                        bcc: Vec::new(),
                        subject: String::new(),
                        body_text: String::new(),
                        body_html: None,
                        mode: "new".into(),
                        in_reply_to_message_id: None,
                        in_reply_to_header: None,
                        attachments: Vec::new(),
                        request_read_receipt: false,
                        importance: Importance::Normal,
                    };
                    items.push(outbox_from_core(&send, &email, &args));
                }
            }
        }
        Ok::<_, RpcError>(items)
    })?;
    Ok(json!({ "items": items }))
}

/// `outbox/cancel`：v1 撤销发送 → core `cancel_send`（草稿保留）。
pub fn outbox_cancel(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let id = param_int(params, "id", 0);
    if id <= 0 {
        return Err(RpcError::invalid("缺少发件箱 ID"));
    }
    let core = handle.core();
    let (scheduled, cancelled) = app.rt.block_on(async {
        let scheduled = core
            .scheduled_sends()
            .await
            .map_err(|error| core_error("读取发件箱失败", error))?
            .iter()
            .any(|send| send.action_id == id);
        let cancelled = core
            .cancel_send(id)
            .await
            .map_err(|error| core_error("撤销失败", error))?;
        Ok::<_, RpcError>((scheduled, cancelled))
    })?;
    if !scheduled {
        return Err(RpcError::internal("邮件不存在"));
    }
    if !cancelled {
        return Err(RpcError::internal("邮件已经发出，无法撤销"));
    }
    Ok(json!({ "canceled": true }))
}

/// `outbox/retry`：v1 重试失败邮件 → core `send_now`（失败的重新入队，未到
/// 点的立即投递）。
pub fn outbox_retry(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let id = param_int(params, "id", 0);
    if id <= 0 {
        return Err(RpcError::invalid("缺少发件箱 ID"));
    }
    app.rt
        .block_on(handle.core().send_now(id))
        .map_err(|error| core_error("重试失败", error))?;
    Ok(json!({ "ok": true }))
}

/// `outbox/delete`：v1 删除发件箱记录 → core 删除草稿（同时取消待发）。
/// 已发出的邮件在 core 里是 Sent 里的一封，v1 的「删记录」对它没有等价操作，
/// 保持 no-op。
pub fn outbox_delete(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let id = param_int(params, "id", 0);
    if id <= 0 {
        return Ok(json!({ "ok": true }));
    }
    let core = handle.core();
    let result = app.rt.block_on(async {
        let send = core
            .scheduled_sends()
            .await
            .map_err(|error| core_error("读取发件箱失败", error))?
            .into_iter()
            .find(|send| send.action_id == id);
        match send {
            Some(send) => match core.delete_draft(send.draft_id).await {
                Ok(_) => Ok::<_, RpcError>(()),
                Err(flectar_mail_core::error::CoreError::NotFound(_)) => Ok(()),
                Err(error) => Err(core_error("删除失败", error)),
            },
            None => Ok(()),
        }
    });
    result.map(|_| json!({ "ok": true }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use flectar_mail_core::models::{
        AccountSettings, Address as CoreAddress, AuthKind, ConnectionSecurity,
        MailConnectionSettings, MailProtocol, PortableAccountConfig, Provider,
    };

    /// 在 core 里种一个不上网的账户（导入配置，状态 needs_reauth）。
    fn seed_account(app: &Arc<App>, email: &str) -> i64 {
        let handle = {
            let guard = app
                .engine
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            guard.clone().expect("测试应已启动引擎")
        };
        let config = PortableAccountConfig {
            email: email.to_string(),
            display_name: Some("Tester".into()),
            name: None,
            provider: Provider::Generic,
            auth_kind: AuthKind::Password,
            mail_protocol: MailProtocol::Imap,
            username: email.to_string(),
            jmap_url: String::new(),
            incoming_host: "127.0.0.1".into(),
            incoming_port: 1,
            smtp_host: "127.0.0.1".into(),
            smtp_port: 1,
            settings: AccountSettings::new(MailConnectionSettings::new(
                ConnectionSecurity::Tls,
                ConnectionSecurity::Starttls,
            )),
        };
        let core = handle.core();
        app.rt.block_on(async {
            core.import_account_configs(vec![config])
                .await
                .expect("导入账户配置");
            core.list_accounts()
                .await
                .expect("读取账户")
                .into_iter()
                .find(|account| account.email == email)
                .expect("导入的账户应可见")
                .id
        })
    }

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        crate::engine::write::temp_dir(tag)
    }

    fn test_app(dir: &std::path::Path) -> Arc<App> {
        crate::engine::write::test_app(dir)
    }

    fn core_message(id: i64, account_id: i64, subject: &str) -> MessageSummary {
        MessageSummary {
            id,
            thread_id: 1,
            account_id,
            account_email: None,
            account_addresses: Vec::new(),
            subject: subject.into(),
            snippet: String::new(),
            from: CoreAddress {
                name: None,
                email: "me@example.com".into(),
            },
            to: Vec::new(),
            date: 1_700_000_000_000,
            is_read: false,
            is_starred: false,
            is_draft: true,
            is_outgoing: false,
            has_attachments: false,
            has_replied: false,
            high_importance: false,
            snoozed_until: None,
            reply_reminder_at: None,
            reply_reminder_due: false,
            labels: Vec::new(),
            verification_code: None,
            first_attachment: None,
            attachment_total: 0,
        }
    }

    #[test]
    fn html_to_text_strips_tags_and_decodes_entities() {
        assert_eq!(
            html_to_text("<p>Hello&nbsp;<b>world</b></p><p>line 2 &amp; more</p>"),
            "Hello world\nline 2 & more"
        );
        assert_eq!(html_to_text("plain text"), "plain text");
        assert_eq!(html_to_text("<div>a<br>b</div>"), "a\nb");
        assert_eq!(html_to_text(""), "");
    }

    #[test]
    fn draft_args_derive_text_mode_and_header() {
        let args = draft_args(
            3,
            None,
            None,
            &["a@example.com".into()],
            &[],
            &[],
            "Hi",
            "<p>Body</p>",
            &[],
            "<abc@example.com>",
        );
        assert_eq!(args.account_id, 3);
        assert_eq!(args.to.len(), 1);
        assert_eq!(args.body_text, "Body");
        assert_eq!(args.body_html.as_deref(), Some("<p>Body</p>"));
        assert_eq!(args.mode, "reply");
        assert_eq!(
            args.in_reply_to_header.as_deref(),
            Some("<abc@example.com>")
        );
        assert!(args.in_reply_to_message_id.is_none());

        let plain = draft_args(3, None, None, &[], &[], &[], "s", "", &[], "");
        assert_eq!(plain.mode, "new");
        assert!(plain.body_html.is_none());
        assert!(plain.in_reply_to_header.is_none());
    }

    #[test]
    fn scheduled_at_matches_v1_modes() {
        let now = 1_000_000;
        assert_eq!(
            scheduled_at("now", &json!({}), now, 10),
            now + 10_000 + MIN_SCHEDULE_DELAY
        );
        assert_eq!(
            scheduled_at("delay", &json!({ "delaySeconds": 30 }), now, 10),
            now + 30_000
        );
        assert_eq!(
            scheduled_at("schedule", &json!({ "scheduledAt": now + 60_000 }), now, 10),
            now + 60_000
        );
        // 过去的 scheduledAt 至少推迟一个最小窗口。
        assert_eq!(
            scheduled_at("schedule", &json!({ "scheduledAt": now - 1 }), now, 10),
            now + MIN_SCHEDULE_DELAY
        );
        // 未知模式按立即发送处理。
        assert_eq!(
            scheduled_at("bogus", &json!({}), now, 3),
            now + 3_000 + MIN_SCHEDULE_DELAY
        );
    }

    #[test]
    fn status_maps_core_states_to_v1_labels() {
        assert_eq!(status_for_state("pending"), "queued");
        assert_eq!(status_for_state("inflight"), "sending");
        assert_eq!(status_for_state("failed"), "failed");
        assert_eq!(status_for_state("uncertain"), "failed");
        assert_eq!(status_for_state("done"), "sent");
        assert_eq!(status_for_state("canceled"), "canceled");
        // W9-K7：上游可能的等待/重试状态透传，不再抹成 queued。
        assert_eq!(status_for_state("paused"), "paused");
        assert_eq!(status_for_state("retrying"), "retrying");
    }

    #[test]
    fn draft_from_core_keeps_v1_shape() {
        let message = core_message(9, 4, "Draft subject");
        let args = draft_args(
            4,
            Some(9),
            None,
            &["to@example.com".into()],
            &["cc@example.com".into()],
            &[],
            "Draft subject",
            "<p>Hello <b>there</b></p>",
            &[model::DraftAttachment {
                name: "a.txt".into(),
                path: "/tmp/definitely-missing-attachment.txt".into(),
                mime: "text/plain".into(),
                size: 1,
            }],
            "",
        );
        let draft = draft_from_core(&message, &args);
        assert_eq!(draft.id, 9);
        assert_eq!(draft.account_id, 4);
        assert_eq!(draft.to_addrs, vec!["to@example.com"]);
        assert_eq!(draft.cc_addrs, vec!["cc@example.com"]);
        assert_eq!(draft.body_html, "<p>Hello <b>there</b></p>");
        assert_eq!(draft.attachments.len(), 1);
        assert_eq!(draft.attachments[0].name, "a.txt");
        assert_eq!(draft.attachments[0].mime, "text/plain");
        // 文件不存在时 size 为 0，而不是 panic。
        assert_eq!(draft.attachments[0].size, 0);
        assert_eq!(draft.updated_at, message.date);
        assert_eq!(draft.created_at, message.date);
    }

    #[test]
    fn draft_from_core_falls_back_to_text_body() {
        let message = core_message(5, 2, "s");
        let mut args = draft_args(2, Some(5), None, &[], &[], &[], "s", "", &[], "");
        args.body_text = "a\nb".into();
        assert_eq!(draft_from_core(&message, &args).body_html, "a<br>b");
    }

    #[test]
    fn outbox_from_core_keeps_v1_shape() {
        let args = draft_args(
            7,
            Some(11),
            None,
            &["to@example.com".into()],
            &[],
            &["bcc@example.com".into()],
            "queued",
            "<p>hi</p>",
            &[],
            "<mid@example.com>",
        );
        let send = ScheduledSend {
            action_id: 21,
            draft_id: 11,
            thread_id: Some(1),
            account_id: 7,
            send_at: 1_700_000_100_000,
            state: "failed".into(),
            error: Some("smtp down".into()),
        };
        let item = outbox_from_core(&send, "me@example.com", &args);
        assert_eq!(item.id, 21);
        assert_eq!(item.account_id, 7);
        assert_eq!(item.account_email, "me@example.com");
        assert_eq!(item.to_addrs, vec!["to@example.com"]);
        assert_eq!(item.bcc_addrs, vec!["bcc@example.com"]);
        assert_eq!(item.subject, "queued");
        assert_eq!(item.body_html, "<p>hi</p>");
        assert_eq!(item.scheduled_at, send.send_at);
        assert_eq!(item.status, "failed");
        assert_eq!(item.error, "smtp down");
        assert_eq!(item.in_reply_to, "<mid@example.com>");
    }

    #[test]
    fn draft_save_list_delete_roundtrip() {
        let dir = temp_dir("draft-roundtrip");
        let app = test_app(&dir);
        let account_id = seed_account(&app, "tester@example.com");

        let saved = crate::dispatch(
            &app,
            "draft/save",
            &json!({
                "id": 0,
                "accountId": account_id,
                "toAddrs": ["to@example.com"],
                "ccAddrs": ["cc@example.com"],
                "bccAddrs": [],
                "subject": "草稿主题",
                "bodyHtml": "<p>你好 <b>world</b></p>",
                "attachments": [],
                "inReplyTo": "<parent@example.com>",
                "references": ["<parent@example.com>"],
                "updatedAt": 0,
                "createdAt": 0
            }),
        )
        .unwrap();
        let draft_id = saved["id"].as_i64().unwrap();
        assert!(draft_id > 0, "保存草稿应返回 id：{saved}");
        assert!(saved["updatedAt"].as_i64().unwrap() > 0);

        let listed = crate::dispatch(&app, "draft/list", &json!({})).unwrap();
        let items = listed["items"].as_array().unwrap();
        assert_eq!(items.len(), 1, "草稿列表应有一项：{listed}");
        let draft = &items[0];
        assert_eq!(draft["id"], draft_id);
        assert_eq!(draft["accountId"], account_id);
        assert_eq!(draft["toAddrs"], json!(["to@example.com"]));
        assert_eq!(draft["ccAddrs"], json!(["cc@example.com"]));
        assert_eq!(draft["bccAddrs"], json!([]));
        assert_eq!(draft["subject"], "草稿主题");
        assert_eq!(draft["bodyHtml"], "<p>你好 <b>world</b></p>");
        assert_eq!(draft["attachments"], json!([]));
        // core 会把 message-id 的尖括号去掉（语义等价）。
        assert_eq!(draft["inReplyTo"], "parent@example.com");
        assert!(draft["updatedAt"].as_i64().unwrap() > 0);
        assert!(draft["createdAt"].as_i64().unwrap() > 0);

        // 同一个 id 再存一次是更新，不新增。
        let updated = crate::dispatch(
            &app,
            "draft/save",
            &json!({
                "id": draft_id,
                "accountId": account_id,
                "toAddrs": ["to@example.com"],
                "ccAddrs": [],
                "bccAddrs": [],
                "subject": "改过的主题",
                "bodyHtml": "<p>新正文</p>",
                "attachments": [],
                "inReplyTo": "<parent@example.com>",
                "references": ["<parent@example.com>"],
                "updatedAt": 0,
                "createdAt": 0
            }),
        )
        .unwrap();
        assert_eq!(updated["id"], draft_id);
        let listed = crate::dispatch(&app, "draft/list", &json!({})).unwrap();
        let items = listed["items"].as_array().unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["subject"], "改过的主题");
        assert_eq!(items[0]["bodyHtml"], "<p>新正文</p>");
        assert_eq!(items[0]["inReplyTo"], "parent@example.com");

        // 删除闭环；再删一次沿用 v1 的静默成功。
        assert_eq!(
            crate::dispatch(&app, "draft/delete", &json!({ "id": draft_id })).unwrap(),
            json!({ "ok": true })
        );
        let listed = crate::dispatch(&app, "draft/list", &json!({})).unwrap();
        assert_eq!(listed["items"], json!([]));
        assert_eq!(
            crate::dispatch(&app, "draft/delete", &json!({ "id": draft_id })).unwrap(),
            json!({ "ok": true })
        );

        drop(app);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn empty_outbox_shape_and_cancel_unknown_id() {
        let dir = temp_dir("outbox-empty");
        let app = test_app(&dir);

        assert_eq!(
            crate::dispatch(&app, "outbox/list", &json!({})).unwrap(),
            json!({ "items": [] })
        );
        let error = crate::dispatch(&app, "outbox/cancel", &json!({ "id": 424242 })).unwrap_err();
        assert_eq!(error.code, -32000);
        assert_eq!(error.message, "邮件不存在");
        // v1 的重试对不存在的 id 也是静默成功（UPDATE 影响 0 行）。
        assert_eq!(
            crate::dispatch(&app, "outbox/retry", &json!({ "id": 424242 })).unwrap(),
            json!({ "ok": true })
        );

        drop(app);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn compose_send_enqueues_then_cancel_removes_it() {
        let dir = temp_dir("compose-send");
        let app = test_app(&dir);
        let account_id = seed_account(&app, "sender@example.com");

        let now = crate::now_ms();
        let sent = crate::dispatch(
            &app,
            "compose/send",
            &json!({
                "accountId": account_id,
                "to": ["to@example.com"],
                "cc": [],
                "bcc": [],
                "subject": "发送主题",
                "html": "<p>正文</p>",
                "attachments": [],
                "mode": "now"
            }),
        )
        .unwrap();
        let outbox_id = sent["outboxId"].as_i64().unwrap();
        assert!(outbox_id > 0, "入队应返回 outboxId：{sent}");
        assert!(sent["scheduledAt"].as_i64().unwrap() >= now + MIN_SCHEDULE_DELAY);
        assert!(sent["undoSeconds"].as_i64().unwrap() >= 0);

        let outbox = crate::dispatch(&app, "outbox/list", &json!({})).unwrap();
        let items = outbox["items"].as_array().unwrap();
        assert_eq!(items.len(), 1, "发件箱应有一项：{outbox}");
        let item = &items[0];
        assert_eq!(item["id"], outbox_id);
        assert_eq!(item["accountId"], account_id);
        assert_eq!(item["accountEmail"], "sender@example.com");
        assert_eq!(item["toAddrs"], json!(["to@example.com"]));
        assert_eq!(item["subject"], "发送主题");
        assert_eq!(item["bodyHtml"], "<p>正文</p>");
        assert_eq!(item["scheduledAt"], sent["scheduledAt"]);
        assert_eq!(item["status"], "queued");
        assert_eq!(item["error"], "");
        assert_eq!(item["attachments"], json!([]));

        // 撤销后不再出现在发件箱；草稿仍在（与 v1 一致，撤销不删草稿）。
        assert_eq!(
            crate::dispatch(&app, "outbox/cancel", &json!({ "id": outbox_id })).unwrap(),
            json!({ "canceled": true })
        );
        let outbox = crate::dispatch(&app, "outbox/list", &json!({})).unwrap();
        assert_eq!(outbox["items"], json!([]));
        let drafts = crate::dispatch(&app, "draft/list", &json!({})).unwrap();
        assert_eq!(drafts["items"].as_array().unwrap().len(), 1);

        drop(app);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn compose_send_rejects_bad_input_like_v1() {
        let dir = temp_dir("compose-send-bad");
        let app = test_app(&dir);

        let error = crate::dispatch(
            &app,
            "compose/send",
            &json!({ "accountId": 0, "to": ["to@example.com"] }),
        )
        .unwrap_err();
        assert_eq!(error.message, "请选择发件账户");

        let error = crate::dispatch(
            &app,
            "compose/send",
            &json!({ "accountId": 1, "to": [], "cc": [], "bcc": [] }),
        )
        .unwrap_err();
        assert_eq!(error.message, "请至少填写一个收件人");

        let error = crate::dispatch(
            &app,
            "compose/send",
            &json!({
                "accountId": 1,
                "to": ["to@example.com"],
                "attachments": [{ "name": "x", "path": "/tmp/no-such-file-xyz", "mime": "", "size": 0 }]
            }),
        )
        .unwrap_err();
        assert!(error.message.contains("已不存在"), "{}", error.message);

        drop(app);
        let _ = std::fs::remove_dir_all(&dir);
    }
}

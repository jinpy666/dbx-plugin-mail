//! flectar 模式的写/运维方法（P2 第二条纵切）。
//!
//! 覆盖 `mailbox/sync`（`sync/now` 共用）、`account/update`、`account/remove`、
//! `mail/flags`、`mail/move`。
//! 返回值保持 v1 形状；core 不支持的字段按「忽略但返回 ok」处理。W6 起
//! `account/update` 的服务器字段（主机/端口/安全方式/登录方式/密码等）
//! 经 [`server_edit`] 走 core 的「同邮箱编辑」路径，不再忽略（见其模块说明）。
//!
//! 同步有 30 秒应答上限：超时后 core 的同步任务仍在后台跑，这里只把
//! 「超过 30 秒」写进 report.errors，不把请求永久挂住。

use std::sync::Arc;
use std::time::Duration;

use flectar_mail_core::models::{
    Account, ActionKind, ActionParams, ActionTarget, CheckInterval, MailHistory, PerformActionArgs,
    Signature, SignatureDefaults,
};
use serde_json::{json, Value};

use super::convert;
use super::{credentials, EngineHandle};
use crate::model;
use crate::{db, param_int, param_str, App, RpcError, RpcResult};

/// `mailbox/sync` / `sync/now` 的应答上限。
const SYNC_TIMEOUT: Duration = Duration::from_secs(30);
/// 插件写入 core 的签名 id（每账户一条，v1 只支持一个签名）。
const PLUGIN_SIGNATURE_ID: &str = "dbx-plugin-signature";

fn core_error(context: &str, error: flectar_mail_core::error::CoreError) -> RpcError {
    RpcError::internal(format!("{context}：{error}"))
}

/// v1 `syncInterval`（分钟）/ `checkInterval`（`app`/`manual`/分钟）→ core
/// 的检查间隔。core 只接受 1/5/15/30/60 分钟，其它值返回 `None` 表示忽略。
pub(crate) fn check_interval(params: &Value) -> Option<CheckInterval> {
    if let Some(value) = params.get("checkInterval") {
        match value {
            Value::String(label) => {
                let label = label.trim().to_ascii_lowercase();
                match label.as_str() {
                    "app" | "default" => return Some(CheckInterval::App),
                    "manual" | "off" | "never" | "none" => return Some(CheckInterval::Manual),
                    "" => {}
                    _ => {
                        if let Ok(minutes) = label.parse::<i64>() {
                            return minutes_interval(minutes);
                        }
                    }
                }
            }
            Value::Number(number) => {
                if let Some(minutes) = number.as_i64() {
                    return minutes_interval(minutes);
                }
            }
            _ => {}
        }
    }
    let minutes = params.get("syncInterval").and_then(Value::as_i64)?;
    minutes_interval(minutes)
}

fn minutes_interval(minutes: i64) -> Option<CheckInterval> {
    if minutes <= 0 {
        return Some(CheckInterval::Manual);
    }
    let minutes = u32::try_from(minutes).ok()?;
    CheckInterval::MINUTES
        .contains(&minutes)
        .then_some(CheckInterval::Minutes(minutes))
}

/// v1 `syncRange` / `mailHistory` → core 的历史窗口。接受 core 的存储值
/// （`oneMonth` 等）与常见的短写（`1m`/`3m`/`6m`/`1y`/`all`）。
pub(crate) fn mail_history(value: &str) -> Option<MailHistory> {
    let value = value.trim();
    if let Some(history) = MailHistory::from_storage(value) {
        return Some(history);
    }
    match value.to_ascii_lowercase().as_str() {
        "1m" | "1month" | "one_month" | "one-month" | "30d" => Some(MailHistory::OneMonth),
        "3m" | "3months" | "three_months" | "three-months" | "90d" => {
            Some(MailHistory::ThreeMonths)
        }
        "6m" | "6months" | "six_months" | "six-months" | "180d" => Some(MailHistory::SixMonths),
        "1y" | "1year" | "one_year" | "one-year" | "365d" => Some(MailHistory::OneYear),
        "all" | "forever" | "0" => Some(MailHistory::All),
        _ => None,
    }
}

fn signature_id(account_id: i64) -> String {
    format!("{PLUGIN_SIGNATURE_ID}-{account_id}")
}

/// 把 v1 的纯文本签名映射到 core 的签名表：非空就保存一条固定 id 的签名
/// 并设为默认；空就删除这条（没有就什么都不做，避免碰 core 原生配置）。
async fn apply_signature(
    core: &flectar_mail_core::Core,
    account_id: i64,
    text: &str,
) -> Result<(), RpcError> {
    let id = signature_id(account_id);
    let settings = core.get_settings().await.unwrap_or_default();
    let exists = settings
        .signature_list
        .iter()
        .any(|signature| signature.account_id == account_id && signature.id == id);
    if text.trim().is_empty() {
        if exists {
            core.delete_signature(account_id, id)
                .await
                .map_err(|error| core_error("删除签名失败", error))?;
        }
        return Ok(());
    }
    core.save_signature(Signature {
        id: id.clone(),
        account_id,
        name: "dbx-mail".into(),
        html: flectar_mail_core::signatures::text_html(text),
    })
    .await
    .map_err(|error| core_error("保存签名失败", error))?;
    core.set_signature_defaults(
        account_id,
        SignatureDefaults {
            new_id: Some(id.clone()),
            reply_id: Some(id),
        },
    )
    .await
    .map_err(|error| core_error("保存签名默认值失败", error))?;
    Ok(())
}

/// 按账户拼出 v1 `Account`（签名/颜色/全局间隔在 Settings 里）。
async fn account_view(
    core: &flectar_mail_core::Core,
    account_id: i64,
) -> Result<model::Account, RpcError> {
    let account = core
        .list_accounts()
        .await
        .map_err(|error| core_error("读取账户失败", error))?
        .into_iter()
        .find(|account| account.id == account_id)
        .ok_or_else(|| RpcError::internal("账户不存在"))?;
    let config = core
        .list_account_configs()
        .await
        .unwrap_or_default()
        .into_iter()
        .find(|config| config.id == account_id);
    let settings = core.get_settings().await.unwrap_or_default();
    let extras = convert::account_extras(&settings, account_id);
    Ok(convert::account_full(&account, config.as_ref(), &extras))
}

/// `mailbox/sync` / `sync/now`：core 的账户级或文件夹级同步。
///
/// 参数语义与 legacy 一致：`mailboxId` 优先（只同步该文件夹），否则
/// `accountId`（该账户），都没有就所有账户。返回 `{reports, errors}`。
pub fn mailbox_sync(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let mailbox_id = params.get("mailboxId").and_then(Value::as_i64);
    let requested_account = params.get("accountId").and_then(Value::as_i64);
    let core = handle.core();

    let (account_ids, accounts) = app.rt.block_on(async {
        let accounts: Vec<Account> = core
            .list_accounts()
            .await
            .map_err(|error| core_error("读取账户失败", error))?;
        // 指定文件夹时先解析它属于哪个账户；解析不到也继续按文件夹同步。
        let account_id = match (requested_account, mailbox_id) {
            (Some(id), _) if id > 0 => Some(id),
            (_, Some(folder_id)) => core
                .list_folders(None)
                .await
                .unwrap_or_default()
                .into_iter()
                .find(|folder| folder.id == folder_id)
                .map(|folder| folder.account_id),
            _ => None,
        };
        let scoped: Vec<Account> = match account_id {
            Some(id) => accounts
                .into_iter()
                .filter(|account| account.id == id)
                .collect(),
            None => accounts,
        };
        let ids: Vec<i64> = scoped.iter().map(|account| account.id).collect();
        Ok::<_, RpcError>((ids, scoped))
    })?;

    if accounts.is_empty() {
        return Err(RpcError::internal("还没有添加账户"));
    }

    let outcome = app.rt.block_on(async {
        match mailbox_id {
            Some(folder_id) => tokio::time::timeout(SYNC_TIMEOUT, core.check_folder(folder_id))
                .await
                .map_err(|_| "timeout".to_string())
                .and_then(|result| result.map_err(|error| error.to_string())),
            None => tokio::time::timeout(
                SYNC_TIMEOUT,
                core.sync_accounts(Some(account_ids.as_slice())),
            )
            .await
            .map_err(|_| "timeout".to_string())
            .and_then(|result| result.map_err(|error| error.to_string())),
        }
    });

    let mut reports = Vec::new();
    let mut errors = Vec::new();
    let mut hard_failures = 0;
    for account in &accounts {
        let mut report = model::SyncReport {
            account_id: account.id,
            mailboxes: 0,
            new_messages: 0,
            updated: 0,
            errors: Vec::new(),
            synced_at: crate::now_ms(),
        };
        // mailboxes 只是展示用的数量：core 的同步结果没有逐文件夹统计。
        report.mailboxes = app
            .rt
            .block_on(core.list_folders(Some(account.id)))
            .map(|folders| folders.len() as i64)
            .unwrap_or(0);
        if mailbox_id.is_some() {
            report.mailboxes = report.mailboxes.min(1);
        }
        if let Err(message) = &outcome {
            if message == "timeout" {
                let warning = format!("同步超过 {} 秒，已转入后台继续", SYNC_TIMEOUT.as_secs());
                report.errors.push(warning.clone());
                errors.push(format!("{}：{}", account.email, warning));
            } else {
                let failure = format!("{}：{}", account.email, message);
                report.errors.push(failure.clone());
                errors.push(failure);
                hard_failures += 1;
            }
        }
        reports.push(report);
    }
    if hard_failures == accounts.len() {
        return Err(RpcError::internal(errors.join("；")));
    }
    Ok(json!({
        "reports": reports,
        "errors": errors,
    }))
}

/// `account/update`：`displayName`/`color`/`syncInterval`(或
/// `checkInterval`)/`syncRange`(或 `mailHistory`)/`signature` 按既有映射
/// 生效。W6 起，带任一服务器字段（username/incoming*/smtp*/receiveOnly/
/// password 等，见 [`super::server_edit`]）时先走 core 的「同邮箱编辑」
/// 路径（`add_account_password`：保留 id 与账户代理，重新连接校验服务器；
/// OAuth/Graph 与本地账户拒绝），成功后再套用展示项映射，单次调用可混改。
pub fn account_update(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let id = param_int(params, "id", 0);
    if id <= 0 {
        return Err(RpcError::invalid("缺少账户 ID"));
    }
    // W6：服务器字段补丁解析放在最前——解析错误（-32602）在碰 core 之前
    // 就报出来；没有服务器字段时保持既有行为不变。
    let server_patch = super::server_edit::parse_server_patch(params)?;
    // 纯后台 Graph 账户的应用注册（clientId/tenantId/clientSecret）轮换；
    // helper 内部 block_on，必须放在下面的异步块之外。非 Graph 账户或没带
    // 注册字段时返回 false，走既有流程。
    super::hostconn::update_graph_registration(app, handle, id, params)?;
    let core = handle.core();
    let account = app.rt.block_on(async {
        let exists = core
            .list_accounts()
            .await
            .map_err(|error| core_error("读取账户失败", error))?
            .iter()
            .any(|account| account.id == id);
        if !exists {
            return Err(RpcError::internal("账户不存在"));
        }
        // W6：带服务器字段时先走编辑路径（重新连接校验服务器），成功后
        // 继续套用下面的展示项映射。
        if let Some(patch) = server_patch.as_ref() {
            super::server_edit::apply_server_edit(handle, id, patch).await?;
        }
        if params.get("displayName").is_some() {
            let name = param_str(params, "displayName").trim().to_string();
            core.set_account_name(id, &name)
                .await
                .map_err(|error| core_error("保存账户失败", error))?;
        }
        if let Some(color) = params.get("color") {
            let color = color.as_str().unwrap_or_default().trim().to_string();
            core.set_account_color(id, (!color.is_empty()).then_some(color))
                .await
                .map_err(|error| core_error("保存账户颜色失败", error))?;
        }
        if let Some(interval) = check_interval(params) {
            core.set_account_check_interval(id, interval)
                .await
                .map_err(|error| core_error("保存同步间隔失败", error))?;
        }
        let range = if params.get("syncRange").is_some() {
            Some(param_str(params, "syncRange"))
        } else if params.get("mailHistory").is_some() {
            Some(param_str(params, "mailHistory"))
        } else {
            None
        };
        if let Some(range) = range {
            // 不认识的范围值按「忽略」处理，不把更新整体判失败。
            if let Some(history) = mail_history(&range) {
                core.set_account_mail_history(id, history)
                    .await
                    .map_err(|error| core_error("保存同步范围失败", error))?;
            }
        }
        if params.get("signature").is_some() {
            apply_signature(core, id, &param_str(params, "signature")).await?;
        }
        account_view(core, id).await
    })?;
    Ok(json!({ "account": account }))
}

/// `account/remove`：core 删账户 + 清掉 SecretStore 里该账户的 `engine:`
/// 固定槽位（带连接 id 的 CalDAV 槽位 core 删连接时自行处理）。同邮箱的 legacy
/// 旧行/旧凭据也要一并清，否则下次启动 `migrate::run` 会把已删除的账户导回来。
pub fn account_remove(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let id = param_int(params, "id", 0);
    if id <= 0 {
        return Err(RpcError::invalid("缺少账户 ID"));
    }
    let core = handle.core();
    let removed_email = app.rt.block_on(async {
        let listed_email = core
            .list_accounts()
            .await
            .map_err(|error| core_error("读取账户失败", error))?
            .iter()
            .find(|account| account.id == id)
            .map(|account| account.email.clone());
        let exists = listed_email.is_some()
            // 「本地邮件」不在账户列表里（core 过滤 local 行），按 id 兜底：
            // K1 评审的毒行（local 与真实账户共存）要能按 localMail 返回的
            // id 删除。
            || core.local_mail_account().await.ok().flatten() == Some(id);
        if !exists {
            return Err(RpcError::internal("账户不存在"));
        }
        core.remove_account(id)
            .await
            .map_err(|error| core_error("删除账户失败", error))?;
        Ok::<_, RpcError>(listed_email)
    })?;
    for slot in credentials::fixed_slots() {
        app.secrets.delete(&credentials::reference(id, slot));
    }
    if let Some(email) = removed_email {
        crate::accounts::remove_by_email(app, &email);
    }
    // 账户没了，宿主连接绑定也不能留着（否则 byConnection 会指向空号）。
    super::hostconn::forget_account(app, id);
    Ok(json!({ "deleted": true }))
}

/// `sync/status`：core 事件快照（事件转发器实时维护）。v1 的 `log` 来自
/// legacy 的 sync_log 表，core 没有等价物，返回空数组而不是旧数据。
pub fn sync_status(handle: &EngineHandle) -> RpcResult {
    let (running, progress) = handle.activity().snapshot();
    Ok(json!({ "running": running, "progress": progress, "log": [] }))
}

/// `account/discover`：v1 用它重新发现文件夹。core 的发现跑在同步 actor 里，
/// 这里触发一次账户同步并最多等 30 秒；超时不算失败（后台继续）。
pub fn account_discover(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let id = param_int(params, "id", 0);
    if id <= 0 {
        return Err(RpcError::invalid("缺少账户 ID"));
    }
    let core = handle.core();
    app.rt.block_on(async {
        let exists = core
            .list_accounts()
            .await
            .map_err(|error| core_error("读取账户失败", error))?
            .iter()
            .any(|account| account.id == id);
        if !exists {
            return Err(RpcError::internal("账户不存在"));
        }
        let _ = tokio::time::timeout(SYNC_TIMEOUT, core.sync_accounts(Some(&[id]))).await;
        Ok::<_, RpcError>(())
    })?;
    Ok(json!({ "ok": true }))
}

/// v1 `mail/flags` → core 动作序列（按顺序执行）。
///
/// v1 用一个调用同时表达读状态与星标；core 每种状态是一个独立动作，故拆成
/// 一到两条。`answered` 在 core 没有对应动作（\Answered 只由发信同步维护），
/// 这里忽略——v1 的前端只传 `seen`/`flagged`。
pub(crate) fn flag_actions(seen: Option<bool>, flagged: Option<bool>) -> Vec<ActionKind> {
    let mut actions = Vec::new();
    match seen {
        Some(true) => actions.push(ActionKind::MarkRead),
        Some(false) => actions.push(ActionKind::MarkUnread),
        None => {}
    }
    match flagged {
        Some(true) => actions.push(ActionKind::Star),
        Some(false) => actions.push(ActionKind::Unstar),
        None => {}
    }
    actions
}

/// 动作目标：v1 的 `ids` 是消息 id（`Messages`）；另接受 `threadIds`，
/// 显式指明按会话操作。两者都为空时返回 `None`（no-op）。
pub(crate) fn action_target(params: &Value) -> Option<ActionTarget> {
    let threads = params
        .get("threadIds")
        .and_then(Value::as_array)
        .map(|items| items.iter().filter_map(Value::as_i64).collect::<Vec<_>>())
        .unwrap_or_default();
    if !threads.is_empty() {
        return Some(ActionTarget::Threads(threads));
    }
    let messages = crate::param_i64_array(params, "ids");
    (!messages.is_empty()).then_some(ActionTarget::Messages(messages))
}

/// v1 `destination.kind` → core 动作。`mailbox` 是移动、`copy` 是复制，二者
/// 还需要目标文件夹；未知 kind 按 v1 的默认值当作 `archive`。
pub(crate) fn move_kind(kind: &str) -> ActionKind {
    match kind.trim().to_ascii_lowercase().as_str() {
        "trash" | "delete" => ActionKind::Trash,
        "junk" | "spam" => ActionKind::Spam,
        "notjunk" | "notjunk_spam" | "notspam" | "not_spam" | "not-junk" | "not-spam" => {
            ActionKind::NotSpam
        }
        "unarchive" => ActionKind::Unarchive,
        "copy" => ActionKind::Copy,
        "mailbox" | "move" => ActionKind::Move,
        _ => ActionKind::Archive,
    }
}

/// 带目标文件夹的动作。
fn needs_folder(kind: ActionKind) -> bool {
    matches!(kind, ActionKind::Move | ActionKind::Copy)
}

/// 执行一个动作，返回 core 排队的 action id（`MailUpdated` 事件由 core 自己
/// 广播）。
fn perform(
    app: &Arc<App>,
    handle: &EngineHandle,
    kind: ActionKind,
    target: ActionTarget,
    target_folder_id: Option<i64>,
) -> Result<Vec<i64>, RpcError> {
    let args = PerformActionArgs {
        kind,
        target,
        params: target_folder_id.map(|id| ActionParams {
            wake_at: None,
            target_folder_id: Some(id),
            label_id: None,
        }),
    };
    app.rt
        .block_on(handle.core().perform_action(args))
        .map(|result| result.action_ids)
        .map_err(|error| core_error("执行邮件操作失败", error))
}

/// `mail/flags`：`{"ids": [...], "seen": bool?, "flagged": bool?}` → ok。
pub fn mail_flags(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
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

    let ids = crate::param_i64_array(params, "ids");
    let thread_ids = crate::param_i64_array(params, "threadIds");
    let resolved_ids = resolve_flag_message_ids(app, &ids, &thread_ids);
    let thread_id_hint = params.get("threadId").and_then(Value::as_str);
    if !resolved_ids.is_empty() {
        if let Some(ref status) = flag_status {
            let conn = app.db();
            let _ = db::flag_meta_set(
                &conn,
                &resolved_ids,
                thread_id_hint,
                status,
                flag_due_at,
                !has_due_at_key,
            );
        } else if let Some(flag_bool) = explicit_flagged {
            let conn = app.db();
            let status = if flag_bool { "flagged" } else { "notFlagged" };
            let _ = db::flag_meta_set(
                &conn,
                &resolved_ids,
                thread_id_hint,
                status,
                flag_due_at,
                !has_due_at_key,
            );
        }
    }

    let actions = flag_actions(seen, flagged);
    let mut star_action_ids = Vec::new();
    if !actions.is_empty() {
        if let Some(target) = action_target(params) {
            for kind in actions {
                let queued = perform(app, handle, kind, target.clone(), None)?;
                if matches!(kind, ActionKind::Star | ActionKind::Unstar) {
                    star_action_ids.extend(queued);
                }
            }
        }
    }

    if (flag_status.is_some() || has_due_at_key) && !resolved_ids.is_empty() {
        sync_graph_followup_flags(app, handle, &resolved_ids, &star_action_ids);
    }

    Ok(json!({ "ok": true }))
}

/// 汇总 `ids` 与 `threadIds` 对应的 core 消息 ID。
fn resolve_flag_message_ids(app: &Arc<App>, ids: &[i64], thread_ids: &[i64]) -> Vec<i64> {
    let mut out: Vec<i64> = ids.iter().copied().filter(|id| *id > 0).collect();
    if thread_ids.is_empty() {
        return out;
    }
    let db_path = super::db_path(&app.data_dir);
    let Ok(conn) = rusqlite::Connection::open(db_path) else {
        return out;
    };
    let _ = conn.busy_timeout(Duration::from_secs(5));
    if let Ok(mut stmt) = conn.prepare("SELECT id FROM messages WHERE thread_id = ?1") {
        for tid in thread_ids {
            if let Ok(rows) = stmt.query_map(rusqlite::params![tid], |row| row.get::<_, i64>(0)) {
                for id in rows.flatten() {
                    if id > 0 && !out.contains(&id) {
                        out.push(id);
                    }
                }
            }
        }
    }
    out
}

/// 默认引擎下，将 Graph 账户的 Follow-up Flag 三态（`notFlagged` / `flagged` / `complete`）
/// 与 `dueDateTime` 直接推送到 Microsoft Graph，并移除 core 布尔 `star`/`unstar` 排队动作，
/// 防止后台 worker 用布尔星标覆盖 `complete` 状态或丢失 `dueDateTime`。
fn sync_graph_followup_flags(
    app: &Arc<App>,
    handle: &EngineHandle,
    message_ids: &[i64],
    star_action_ids: &[i64],
) {
    let db_path = super::db_path(&app.data_dir);
    let Ok(core_conn) = rusqlite::Connection::open(&db_path) else {
        return;
    };
    let _ = core_conn.busy_timeout(Duration::from_secs(5));

    let mut targets: Vec<(i64, i64, String, String)> = Vec::new();
    if let Ok(mut stmt) = core_conn.prepare(
        "SELECT m.id, m.account_id, COALESCE(m.graph_id, ''),
                COALESCE(NULLIF(TRIM(a.username), ''), a.email, '')
         FROM messages m
         JOIN accounts a ON a.id = m.account_id
         WHERE m.id = ?1 AND a.mail_protocol = 'graph'",
    ) {
        for &mid in message_ids {
            if let Ok(mut rows) = stmt.query(rusqlite::params![mid]) {
                if let Ok(Some(row)) = rows.next() {
                    let msg_id: i64 = row.get(0).unwrap_or(0);
                    let account_id: i64 = row.get(1).unwrap_or(0);
                    let graph_id: String = row.get(2).unwrap_or_default();
                    let mailbox: String = row.get(3).unwrap_or_default();
                    if msg_id > 0 && account_id > 0 && !graph_id.trim().is_empty() {
                        targets.push((msg_id, account_id, graph_id, mailbox));
                    }
                }
            }
        }
    }
    if targets.is_empty() {
        return;
    }

    // 先把本轮为 Graph 账户入队的 star/unstar 动作推迟，避免后台 worker 并发抢跑发布尔星标
    let defer_until = crate::now_ms().saturating_add(60_000);
    for &action_id in star_action_ids {
        let _ = core_conn.execute(
            "UPDATE pending_actions SET not_before = ?2
             WHERE id = ?1 AND kind IN ('star', 'unstar')
               AND account_id IN (SELECT id FROM accounts WHERE mail_protocol = 'graph')",
            rusqlite::params![action_id, defer_until],
        );
    }
    drop(core_conn);

    let meta_by_msg: Vec<(i64, i64, String, String, String, Option<i64>)> = {
        let conn = app.db();
        targets
            .into_iter()
            .map(|(msg_id, account_id, graph_id, mailbox)| {
                let (status, due_at) = db::flag_meta_get(&conn, msg_id)
                    .unwrap_or_else(|| ("notFlagged".to_string(), None));
                (msg_id, account_id, graph_id, mailbox, status, due_at)
            })
            .collect()
    };

    let mut succeeded_accounts = Vec::new();
    app.rt.block_on(async {
        for (_msg_id, account_id, graph_id, mailbox, status, due_at) in &meta_by_msg {
            let Ok(token) = handle.tokens().graph_app_token(*account_id).await else {
                continue;
            };
            let client = crate::graph::GraphClient::new(token, mailbox);
            if client
                .set_followup_flag(graph_id, status, *due_at)
                .await
                .is_ok()
                && !succeeded_accounts.contains(account_id)
            {
                succeeded_accounts.push(*account_id);
            }
        }
    });

    // 直推成功或目标状态为 complete（布尔 unstar 会把 complete 误改为 notFlagged）时移除排队项
    let has_complete = meta_by_msg
        .iter()
        .any(|(_, _, _, _, status, _)| status == "complete");
    if (!succeeded_accounts.is_empty() || has_complete) && !star_action_ids.is_empty() {
        if let Ok(core_conn) = rusqlite::Connection::open(&db_path) {
            let _ = core_conn.busy_timeout(Duration::from_secs(5));
            for &action_id in star_action_ids {
                let _ = core_conn.execute(
                    "DELETE FROM pending_actions
                     WHERE id = ?1 AND kind IN ('star', 'unstar')
                       AND account_id IN (SELECT id FROM accounts WHERE mail_protocol = 'graph')",
                    rusqlite::params![action_id],
                );
            }
        }
    }
}

/// 把 v1 的 `mailboxId` 解析成 core 的文件夹 id。
///
/// flectar 模式下 `mailbox/list` 返回的就是 core folder id，直接命中；未命中
/// 时按 v1 legacy 的 mailbox id 在 legacy 库里找同名文件夹（迁移期 UI 可能还
/// 持有旧 id），再退到 `recent_move_targets` 校验（core 保证最近目标存在）。
fn resolve_folder(
    app: &Arc<App>,
    handle: &EngineHandle,
    mailbox_id: i64,
) -> Result<i64, RpcError> {
    if mailbox_id <= 0 {
        return Err(RpcError::invalid("请选择目标文件夹"));
    }
    let core = handle.core();
    let (folders, recent) = app.rt.block_on(async {
        let folders = core
            .list_folders(None)
            .await
            .map_err(|error| core_error("读取文件夹失败", error))?;
        let recent = core.recent_move_targets(50).await.unwrap_or_default();
        Ok::<_, RpcError>((folders, recent))
    })?;
    if folders.iter().any(|folder| folder.id == mailbox_id) {
        return Ok(mailbox_id);
    }
    if recent.contains(&mailbox_id) {
        return Ok(mailbox_id);
    }
    let legacy = {
        let conn = app.db();
        db::mailbox_get(&conn, mailbox_id).unwrap_or(None)
    };
    if let Some(legacy) = legacy {
        let name = legacy.name.trim();
        let matched = folders.iter().find(|folder| {
            folder.account_id == legacy.account_id
                && (folder.display_name.eq_ignore_ascii_case(name) || folder.path == name)
        });
        if let Some(folder) = matched {
            return Ok(folder.id);
        }
    }
    Err(RpcError::internal(format!("目标文件夹不存在：{mailbox_id}")))
}

/// `mail/move`：`{"ids": [...], "destination": {"kind", "mailboxId"?}}` → ok。
pub fn mail_move(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let destination = params.get("destination").cloned().unwrap_or(Value::Null);
    let kind_label = destination
        .get("kind")
        .and_then(Value::as_str)
        .unwrap_or("archive");
    let kind = move_kind(kind_label);
    let Some(target) = action_target(params) else {
        return Ok(json!({ "ok": true }));
    };
    let folder_id = if needs_folder(kind) {
        let mailbox_id = destination
            .get("mailboxId")
            .and_then(Value::as_i64)
            .unwrap_or(0);
        Some(resolve_folder(app, handle, mailbox_id)?)
    } else {
        None
    };
    perform(app, handle, kind, target, folder_id)?;
    Ok(json!({ "ok": true }))
}

/// 测试用 App：临时目录 + 已启动引擎（无账户、不上网）。
#[cfg(test)]
pub(crate) fn test_app(data_dir: &std::path::Path) -> Arc<App> {
    use std::collections::HashMap;
    use std::sync::Mutex;

    std::env::set_var("MAIL_ENGINE", "flectar");
    std::env::set_var("DBX_MAIL_SECRET_FILE", "1");
    let conn = crate::db::open(&data_dir.join("dbx-mail.db")).unwrap();
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .unwrap();
    let secrets = crate::secrets::SecretStore::new(data_dir);
    let handle = runtime
        .block_on(super::start(data_dir, Arc::new(secrets.clone())))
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

#[cfg(test)]
pub(crate) fn temp_dir(tag: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "dbx-mail-engine-write-{tag}-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn check_interval_accepts_v1_minutes_and_labels() {
        assert_eq!(
            check_interval(&json!({ "syncInterval": 5 })),
            Some(CheckInterval::Minutes(5))
        );
        assert_eq!(
            check_interval(&json!({ "syncInterval": 0 })),
            Some(CheckInterval::Manual)
        );
        // core 只支持固定档位，其它分钟数忽略。
        assert_eq!(check_interval(&json!({ "syncInterval": 7 })), None);
        assert_eq!(
            check_interval(&json!({ "checkInterval": "app" })),
            Some(CheckInterval::App)
        );
        assert_eq!(
            check_interval(&json!({ "checkInterval": "off" })),
            Some(CheckInterval::Manual)
        );
        assert_eq!(
            check_interval(&json!({ "checkInterval": "30" })),
            Some(CheckInterval::Minutes(30))
        );
        assert_eq!(check_interval(&json!({})), None);
    }

    #[test]
    fn mail_history_accepts_core_and_short_forms() {
        assert_eq!(mail_history("oneMonth"), Some(MailHistory::OneMonth));
        assert_eq!(mail_history("3m"), Some(MailHistory::ThreeMonths));
        assert_eq!(mail_history("6months"), Some(MailHistory::SixMonths));
        assert_eq!(mail_history("1y"), Some(MailHistory::OneYear));
        assert_eq!(mail_history("all"), Some(MailHistory::All));
        assert_eq!(mail_history("forever"), Some(MailHistory::All));
        assert_eq!(mail_history("banana"), None);
    }

    #[test]
    fn signature_id_is_per_account_and_stable() {
        assert_eq!(signature_id(42), "dbx-plugin-signature-42");
        assert_ne!(signature_id(42), signature_id(43));
    }

    #[test]
    fn flag_actions_split_read_and_star() {
        assert_eq!(
            flag_actions(Some(true), None),
            vec![ActionKind::MarkRead]
        );
        assert_eq!(
            flag_actions(Some(false), None),
            vec![ActionKind::MarkUnread]
        );
        assert_eq!(flag_actions(None, Some(true)), vec![ActionKind::Star]);
        assert_eq!(flag_actions(None, Some(false)), vec![ActionKind::Unstar]);
        // 读状态先于星标，且两者都要执行。
        assert_eq!(
            flag_actions(Some(true), Some(false)),
            vec![ActionKind::MarkRead, ActionKind::Unstar]
        );
        assert!(flag_actions(None, None).is_empty());
    }

    #[test]
    fn action_target_prefers_threads_and_uses_message_ids_by_default() {
        assert_eq!(
            action_target(&json!({ "ids": [1, 2] })),
            Some(ActionTarget::Messages(vec![1, 2]))
        );
        assert_eq!(
            action_target(&json!({ "ids": [1], "threadIds": [7, 8] })),
            Some(ActionTarget::Threads(vec![7, 8]))
        );
        assert_eq!(action_target(&json!({ "ids": [] })), None);
    }

    #[test]
    fn move_kind_maps_v1_destination_kinds() {
        assert_eq!(move_kind("archive"), ActionKind::Archive);
        assert_eq!(move_kind("trash"), ActionKind::Trash);
        assert_eq!(move_kind("junk"), ActionKind::Spam);
        assert_eq!(move_kind("spam"), ActionKind::Spam);
        assert_eq!(move_kind("notSpam"), ActionKind::NotSpam);
        assert_eq!(move_kind("not-spam"), ActionKind::NotSpam);
        assert_eq!(move_kind("mailbox"), ActionKind::Move);
        assert_eq!(move_kind("copy"), ActionKind::Copy);
        assert_eq!(move_kind("unarchive"), ActionKind::Unarchive);
        // v1 对未知 kind 的默认值。
        assert_eq!(move_kind("whatever"), ActionKind::Archive);
        assert!(needs_folder(ActionKind::Move));
        assert!(needs_folder(ActionKind::Copy));
        assert!(!needs_folder(ActionKind::Archive));
    }

    #[test]
    fn flags_and_move_on_missing_ids_are_noops() {
        let dir = temp_dir("flags-move");
        let app = test_app(&dir);

        // 空库：不存在的消息 id 被 core 跳过，按 v1 返回 ok。
        assert_eq!(
            crate::dispatch(
                &app,
                "mail/flags",
                &json!({ "ids": [9001, 9002], "seen": true })
            )
            .unwrap(),
            json!({ "ok": true })
        );
        assert_eq!(
            crate::dispatch(
                &app,
                "mail/flags",
                &json!({ "ids": [9001], "seen": false, "flagged": true })
            )
            .unwrap(),
            json!({ "ok": true })
        );
        // 没有任何标志位时也是 no-op。
        assert_eq!(
            crate::dispatch(&app, "mail/flags", &json!({ "ids": [9001] })).unwrap(),
            json!({ "ok": true })
        );
        // archive/trash/spam 不需要目标文件夹。
        for kind in ["archive", "trash", "junk"] {
            assert_eq!(
                crate::dispatch(
                    &app,
                    "mail/move",
                    &json!({ "ids": [9001], "destination": { "kind": kind } })
                )
                .unwrap(),
                json!({ "ok": true })
            );
        }
        // mailbox 目标在空库里不存在：报错而不是静默成功。
        let error = crate::dispatch(
            &app,
            "mail/move",
            &json!({ "ids": [9001], "destination": { "kind": "mailbox", "mailboxId": 12345 } }),
        )
        .unwrap_err();
        assert!(error.message.contains("目标文件夹不存在"), "{}", error.message);

        drop(app);
        let _ = std::fs::remove_dir_all(&dir);
    }
}

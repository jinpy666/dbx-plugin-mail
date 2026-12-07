//! B8：日历（core calendar/CalDAV/Google/Microsoft 连接与事件）。
//!
//! 全部走 flectar-mail-core 的一等日历 API（`Core` 方法），本模块只做三件事：
//! 参数归一化（协议 camelCase）、core 错误转 RPC 错误、Google/Microsoft 与
//! Teams 会议的「授权 URL → 轮询」桥（core 的连接流程会阻塞到浏览器授权
//! 完成，插件没有弹窗能力，沿用 `engine::oauth` 的 begin/poll 形状）。
//!
//! core 能力映射（对照 `vendor/flectar` 上游）：
//! - `list_calendars` / `list_events`（重复展开在 core 内完成：实例保留主行
//!   id 并带 `recurrenceId`）/ `create_event` / `update_event` / `delete_event`
//! - `connect_caldav`（同步发现）；`connect_google_calendar` /
//!   `connect_microsoft_calendar`（浏览器授权，begin/poll）
//! - `rsvp_event` 经 `answer_invitation(messageId)` 包装，答复前先把邀请加进
//!   日历（RFC 9671 的 Spam/Trash/屏蔽发件人隔离由 core 完成）
//! - `calendar_sync_now`（后台推送/拉取，fire-and-forget）
//! - `remove_calendar_connection` / `set_calendar_connection_enabled`
//! - `set_calendar_enabled` / `set_calendar_color` / `set_default_calendar`
//! - `create_teams_meeting`（Graph onlineMeetings scope；未同意时走授权轮询）
//! - 邀请策略：core `Settings.add_invitations`（everyone/known/answered）
//! - 邀请卡数据：`invitation_card(messageId)`（时间/地点/组织者/与会者/
//!   冲突/更新或取消，见 core `invitation_card.rs`）
//!
//! core v1 没有的能力（显式降级，协议层不假装支持）：
//! - 本地事件无法写入重复规则（core 只读服务器/邀请带来的 RRULE）——
//!   `eventSave` 的 `recurrence` 仅回显，不落库；
//! - 日历集合不可改名/删除（名称来自服务器）；`calendar/delete` 返回
//!   `-32005`，前端不提供删除入口；
//! - 事件级提醒（core 事件无 reminder 字段）。

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use flectar_mail_core::models::{
    AddInvitations, Address, CalendarConnection, ConnectCaldavArgs, CreateEventArgs,
    UpdateEventArgs,
};
use serde_json::{json, Value};

use super::EngineHandle;
use crate::{param_bool, param_int, param_str, App, RpcError, RpcResult};

/// 等 core 交出授权 URL 的上限（正常是毫秒级；超时说明授权没起来或已同意）。
const URL_WAIT: Duration = Duration::from_secs(15);
/// 授权任务在内存里保留的时长，超过就回收（与 core 的回调等待一致，15 分钟）。
const JOB_TTL: Duration = Duration::from_secs(15 * 60);

/// 一次浏览器授权任务（连接 Google/Microsoft 日历或创建 Teams 会议）。
pub struct ConnectJob {
    pub started: Instant,
    /// 授权 URL（core 调 open_url 时交出）；无需授权时保持 None。
    pub authorize_url: Arc<Mutex<Option<String>>>,
    /// `None` = 还在跑；`Some(Ok)` = 完成的应答载荷；`Some(Err)` = 失败。
    pub result: Arc<Mutex<Option<Result<Value, String>>>>,
    /// 持有接收端，让 core 后续的 open_url 仍能送达（channel 断开会让
    /// 授权流程立刻失败）。
    #[allow(dead_code)]
    rx: std::sync::mpsc::Receiver<String>,
    task: tokio::task::JoinHandle<()>,
}

impl ConnectJob {
    fn outcome(&self) -> Option<Result<Value, String>> {
        self.result
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clone()
    }
}

/// 连接任务表（模块私有，不经 App 结构——并行批次不得互相改字段）。
fn jobs() -> &'static Mutex<HashMap<String, ConnectJob>> {
    static JOBS: OnceLock<Mutex<HashMap<String, ConnectJob>>> = OnceLock::new();
    JOBS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 轮询标识（进程内唯一即可，与 engine::oauth 同型）。
fn new_state() -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static SEQ: AtomicU64 = AtomicU64::new(0);
    format!(
        "cal-{:x}-{:x}",
        std::process::id(),
        SEQ.fetch_add(1, Ordering::Relaxed)
    )
}

fn core_error(context: &str, error: flectar_mail_core::error::CoreError) -> RpcError {
    RpcError::internal(format!("{context}：{error}"))
}

/* ---------------- 纯参数归一化（可单测） ---------------- */

/// 协议 RSVP 答案 → core 的 response 词表。
pub(crate) fn map_answer(answer: &str) -> Option<&'static str> {
    match answer {
        "accept" => Some("accepted"),
        "maybe" => Some("tentative"),
        "decline" => Some("declined"),
        _ => None,
    }
}

/// 连接类别：协议用 `caldav`，core 的通用 CalDAV 叫 `generic`。
pub(crate) fn normalize_kind(kind: &str) -> Option<&'static str> {
    match kind {
        "caldav" | "generic" => Some("generic"),
        "google" => Some("google"),
        "microsoft" => Some("microsoft"),
        _ => None,
    }
}

/// 邀请策略词表校验。
pub(crate) fn parse_policy(value: &str) -> Option<AddInvitations> {
    AddInvitations::parse(value)
}

/// 协议事件补丁 → core 的字段；`recurrence` 只回显不落库（见模块注释）。
#[derive(Debug)]
pub(crate) struct EventPatch {
    pub title: String,
    pub description: Option<String>,
    pub location: Option<String>,
    pub join_url: Option<String>,
    pub starts_at: i64,
    pub ends_at: i64,
    pub all_day: bool,
    pub attendees: Vec<Address>,
    pub recurrence: Option<String>,
    pub notify: bool,
}

pub(crate) fn parse_event_patch(event: &Value) -> Result<EventPatch, RpcError> {
    let title = event
        .get("title")
        .and_then(Value::as_str)
        .or_else(|| event.get("summary").and_then(Value::as_str))
        .unwrap_or("")
        .trim()
        .to_string();
    if title.is_empty() {
        return Err(RpcError::invalid("事件标题不能为空"));
    }
    let starts_at = event.get("startsAt").and_then(Value::as_i64).unwrap_or(0);
    let ends_at = event.get("endsAt").and_then(Value::as_i64).unwrap_or(0);
    if starts_at <= 0 {
        return Err(RpcError::invalid("缺少开始时间"));
    }
    // core 要求结束晚于开始；全天事件没有结束时间时补一天。
    let ends_at = if ends_at > starts_at {
        ends_at
    } else if event.get("allDay").and_then(Value::as_bool).unwrap_or(false) {
        starts_at + 24 * 60 * 60_000
    } else {
        return Err(RpcError::invalid("结束时间必须晚于开始时间"));
    };
    let attendees = event
        .get("attendees")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(|item| {
                    let email = item.get("email").and_then(Value::as_str)?.trim().to_string();
                    if email.is_empty() {
                        return None;
                    }
                    Some(Address {
                        name: item
                            .get("name")
                            .and_then(Value::as_str)
                            .map(str::to_string),
                        email,
                    })
                })
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    Ok(EventPatch {
        title,
        description: event
            .get("description")
            .and_then(Value::as_str)
            .map(str::to_string),
        location: event
            .get("location")
            .and_then(Value::as_str)
            .map(str::to_string),
        join_url: event
            .get("joinUrl")
            .and_then(Value::as_str)
            .map(str::to_string),
        starts_at,
        ends_at,
        all_day: event.get("allDay").and_then(Value::as_bool).unwrap_or(false),
        attendees,
        recurrence: event
            .get("recurrence")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty() && *value != "none")
            .map(str::to_string),
        notify: event.get("notify").and_then(Value::as_bool).unwrap_or(true),
    })
}

/* ---------------- 授权桥（Google/Microsoft/Teams） ---------------- */

/// 起「会阻塞到浏览器授权完成」的 core 调用：15 秒内等 open_url 交出授权
/// URL，拿到就登记任务让前端轮询；没拿到但任务已完成就直接应答；还在跑也
/// 登记任务（授权已存在、正在枚举/建会），由 `calendar/connectStatus` 收尾。
fn spawn_auth_flow<F, Fut>(app: &Arc<App>, start: F, context: &str) -> RpcResult
where
    F: FnOnce(Box<dyn FnOnce(String) -> Result<(), String> + Send>) -> Fut + Send + 'static,
    Fut: std::future::Future<Output = Result<Value, String>> + Send + 'static,
{
    let (tx, rx) = std::sync::mpsc::channel::<String>();
    let url_slot: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    let url_slot_task = url_slot.clone();
    let open = move |url: String| {
        url_slot_task
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .replace(url.clone());
        tx.send(url).map_err(|_| "插件已关闭，授权窗口不可用".to_string())
    };
    let result: Arc<Mutex<Option<Result<Value, String>>>> = Arc::new(Mutex::new(None));
    let slot = result.clone();
    let task = app.rt.spawn(async move {
        let outcome = start(Box::new(open)).await;
        *slot.lock().unwrap_or_else(|error| error.into_inner()) = Some(outcome);
    });
    // core 先建好回环监听再调用 open_url，所以这里要么很快拿到 URL，要么
    // 任务已经结束（失败或授权已存在）。
    let deadline = Instant::now() + URL_WAIT;
    let mut url = None;
    while Instant::now() < deadline {
        if let Ok(received) = rx.try_recv() {
            url = Some(received);
            break;
        }
        if task.is_finished() {
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    let state = new_state();
    if let Some(url) = url {
        jobs().lock().unwrap_or_else(|error| error.into_inner()).insert(
            state.clone(),
            ConnectJob {
                started: Instant::now(),
                authorize_url: Arc::new(Mutex::new(Some(url.clone()))),
                result,
                rx,
                task,
            },
        );
        // UI 轮询上限 5 分钟；core 回调等待 15 分钟。
        return Ok(json!({
            "pending": true, "authorizeUrl": url, "state": state, "expiresIn": 900,
        }));
    }
    if task.is_finished() {
        return match take_result(&result) {
            Ok(value) => Ok(value),
            Err(message) => Err(RpcError::internal(format!("{context}：{message}"))),
        };
    }
    jobs().lock().unwrap_or_else(|error| error.into_inner()).insert(
        state.clone(),
        ConnectJob {
            started: Instant::now(),
            authorize_url: url_slot,
            result,
            rx,
            task,
        },
    );
    Ok(json!({ "pending": true, "state": state }))
}

/// 读取并清掉已完成任务的载荷。
fn take_result(result: &Arc<Mutex<Option<Result<Value, String>>>>) -> Result<Value, String> {
    result
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .take()
        .unwrap_or_else(|| Err("授权任务已结束但没有结果".into()))
}

fn prune_jobs() {
    let mut table = jobs().lock().unwrap_or_else(|error| error.into_inner());
    table.retain(|_, job| {
        let keep = job.started.elapsed() < JOB_TTL;
        if !keep {
            job.task.abort();
        }
        keep
    });
}

/* ---------------- 引擎方法 ---------------- */

/// `calendar/connections`：全部日历连接。
pub fn connections(app: &Arc<App>, handle: &EngineHandle) -> RpcResult {
    let items = app
        .rt
        .block_on(handle.core().list_calendar_connections())
        .map_err(|error| core_error("读取日历连接失败", error))?;
    Ok(json!({ "items": items }))
}

/// `calendar/connect`：接入 CalDAV（同步）或 Google/Microsoft（授权轮询）。
pub fn connect(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let kind = normalize_kind(&param_str(params, "kind"));
    let Some(kind) = kind else {
        return Err(RpcError::invalid("kind 必须是 caldav/google/microsoft"));
    };
    let account_id = param_int(params, "accountId", 0);
    if account_id <= 0 {
        return Err(RpcError::invalid("缺少 accountId"));
    }
    let core = handle.core().clone();
    match kind {
        // CalDAV：服务器发现是纯网络调用，一次 RPC 内完成。
        "generic" => {
            let url = param_str(params, "url").trim().to_string();
            if url.is_empty() {
                return Err(RpcError::invalid("缺少 CalDAV 服务器地址"));
            }
            let args = ConnectCaldavArgs {
                account_id,
                connection_id: match params.get("connectionId").and_then(Value::as_i64) {
                    Some(id) if id > 0 => Some(id),
                    _ => None,
                },
                url,
                username: param_str(params, "username").trim().to_string(),
                password: params
                    .get("password")
                    .and_then(Value::as_str)
                    .map(str::to_string),
            };
            let connection: CalendarConnection = app
                .rt
                .block_on(core.connect_caldav(args))
                .map_err(|error| core_error("接入 CalDAV 失败", error))?;
            Ok(json!({ "connection": connection, "pending": false }))
        }
        // Google/Microsoft：先授权后枚举日历，走 begin/poll。
        _ => {
            let core = core.clone();
            spawn_auth_flow(
                app,
                move |open| async move {
                    let outcome = if kind == "google" {
                        core.connect_google_calendar(account_id, open).await
                    } else {
                        core.connect_microsoft_calendar(account_id, open).await
                    };
                    outcome
                        .map(|calendars| json!({ "pending": false, "calendars": calendars }))
                        .map_err(|error| error.to_string())
                },
                "接入日历失败",
            )
        }
    }
}

/// `calendar/disconnect {connectionId}`。
pub fn disconnect(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let connection_id = param_int(params, "connectionId", 0);
    if connection_id <= 0 {
        return Err(RpcError::invalid("缺少 connectionId"));
    }
    app.rt
        .block_on(handle.core().remove_calendar_connection(connection_id))
        .map_err(|error| core_error("断开日历连接失败", error))?;
    Ok(json!({ "ok": true }))
}

/// `calendar/connectionSet {connectionId, enabled}`。
pub fn connection_set(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let connection_id = param_int(params, "connectionId", 0);
    if connection_id <= 0 {
        return Err(RpcError::invalid("缺少 connectionId"));
    }
    let enabled = param_bool(params, "enabled", true);
    app.rt
        .block_on(handle.core().set_calendar_connection_enabled(connection_id, enabled))
        .map_err(|error| core_error("切换日历连接失败", error))?;
    Ok(json!({ "ok": true }))
}

/// `calendar/list {accountId?}`：账户的日历集合。
pub fn list(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let account_id = match param_int(params, "accountId", 0) {
        0 => None,
        id => Some(id),
    };
    let items = app
        .rt
        .block_on(handle.core().list_calendars(account_id))
        .map_err(|error| core_error("读取日历列表失败", error))?;
    Ok(json!({ "items": items }))
}

/// `calendar/save {id, color?, enabled?}`：core 只支持改颜色与启用；
/// 改名/删除集合是服务器资产，显式降级。
pub fn save(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let id = param_int(params, "id", 0);
    if id <= 0 {
        return Err(RpcError::invalid("缺少日历 id"));
    }
    if let Some(color) = params.get("color").and_then(Value::as_str) {
        let color = if color.trim().is_empty() {
            None
        } else {
            Some(color.to_string())
        };
        app.rt
            .block_on(handle.core().set_calendar_color(id, color))
            .map_err(|error| core_error("保存日历颜色失败", error))?;
    }
    if let Some(enabled) = params.get("enabled").and_then(Value::as_bool) {
        app.rt
            .block_on(handle.core().set_calendar_enabled(id, enabled))
            .map_err(|error| core_error("切换日历启用失败", error))?;
    }
    let calendars = app
        .rt
        .block_on(handle.core().list_calendars(None))
        .map_err(|error| core_error("读取日历列表失败", error))?;
    let calendar = calendars.into_iter().find(|item| item.id == id);
    Ok(json!({ "calendar": calendar }))
}

/// `calendar/delete {id}`：core 不支持删除日历集合（服务器资产），显式拒绝。
pub fn delete(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let _ = (app, handle, param_int(params, "id", 0));
    Err(RpcError::new(-32005, "引擎不支持删除日历集合（随连接管理）"))
}

/// `calendar/default {id}`。
pub fn default(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let id = param_int(params, "id", 0);
    if id <= 0 {
        return Err(RpcError::invalid("缺少日历 id"));
    }
    app.rt
        .block_on(handle.core().set_default_calendar(id))
        .map_err(|error| core_error("设置默认日历失败", error))?;
    Ok(json!({ "ok": true }))
}

/// `calendar/events {calendarIds?, from, to}`：core `list_events`，重复实例
/// 已由 core 展开（实例带主行 id 与 recurrenceId）；calendarIds 在本层过滤。
pub fn events(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let now = chrono::Utc::now().timestamp_millis();
    let from = match param_int(params, "from", 0) {
        0 => now - 7 * 24 * 60 * 60_000,
        value => value,
    };
    let to = match param_int(params, "to", 0) {
        0 => now + 8 * 7 * 24 * 60 * 60_000,
        value => value,
    };
    if to <= from {
        return Err(RpcError::invalid("时间范围无效（to 必须晚于 from）"));
    }
    let mut items = app
        .rt
        .block_on(handle.core().list_events(from, to))
        .map_err(|error| core_error("读取日程失败", error))?;
    if let Some(ids) = params.get("calendarIds").and_then(Value::as_array) {
        let wanted: Vec<i64> = ids.iter().filter_map(Value::as_i64).collect();
        if !wanted.is_empty() {
            items.retain(|event| event.calendar_id.is_some_and(|id| wanted.contains(&id)));
        }
    }
    Ok(json!({ "items": items }))
}

/// 目标日历归属的账户；没有 calendarId 时取第一个可用日历的账户。
fn account_for_calendar(
    app: &Arc<App>,
    handle: &EngineHandle,
    calendar_id: i64,
) -> Result<i64, RpcError> {
    let calendars = app
        .rt
        .block_on(handle.core().list_calendars(None))
        .map_err(|error| core_error("读取日历列表失败", error))?;
    calendars
        .iter()
        .find(|item| item.id == calendar_id)
        .or_else(|| calendars.first())
        .map(|item| item.account_id)
        .ok_or_else(|| RpcError::invalid("没有可用的日历，无法确定组织者账户"))
}

/// `calendar/eventSave {calendarId?, event}`：创建或更新（core 限制：只能
/// 编辑自己组织的本地事件；重复规则只回显）。
pub fn event_save(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let event = params
        .get("event")
        .filter(|value| value.is_object())
        .ok_or_else(|| RpcError::invalid("缺少 event"))?;
    let patch = parse_event_patch(event)?;
    let recurrence = patch.recurrence.clone();
    let core = handle.core().clone();
    let id = event.get("id").and_then(Value::as_i64).unwrap_or(0);
    let result = if id > 0 {
        let args = UpdateEventArgs {
            event_id: id,
            summary: patch.title,
            description: patch.description,
            location: patch.location,
            join_url: patch.join_url,
            starts_at: patch.starts_at,
            ends_at: patch.ends_at,
            all_day: patch.all_day,
            attendees: patch.attendees,
            notify: patch.notify,
            // 单次事件改写（上游 calendar/edit.rs）：「只改这一次 / 改整个系列」
            // 的参数原样透传；前端暂未提供入口，缺省即整条事件更新。
            occurrence: event.get("occurrence").and_then(Value::as_i64),
            series: event
                .get("series")
                .and_then(Value::as_bool)
                .unwrap_or(false),
        };
        app.rt
            .block_on(core.update_event(args))
            .map_err(|error| core_error("保存日程失败", error))?
    } else {
        let account_id = match param_int(params, "accountId", 0) {
            0 => account_for_calendar(app, handle, param_int(params, "calendarId", 0))?,
            id => id,
        };
        if account_id <= 0 {
            return Err(RpcError::invalid("缺少 accountId（无法确定组织者）"));
        }
        let args = CreateEventArgs {
            account_id,
            calendar_id: match param_int(params, "calendarId", 0) {
                0 => None,
                id => Some(id),
            },
            summary: patch.title,
            description: patch.description,
            location: patch.location,
            join_url: patch.join_url,
            starts_at: patch.starts_at,
            ends_at: patch.ends_at,
            all_day: patch.all_day,
            attendees: patch.attendees,
        };
        app.rt
            .block_on(core.create_event(args))
            .map_err(|error| core_error("创建日程失败", error))?
    };
    // core 事件没有 recurrence 字段；回显请求值让 UI 状态一致。
    let mut payload = serde_json::to_value(&result)
        .map_err(|error| RpcError::internal(format!("序列化日程失败：{error}")))?;
    if let Some(rule) = recurrence {
        if let Some(obj) = payload.as_object_mut() {
            obj.insert("recurrence".into(), Value::String(rule));
        }
    }
    Ok(json!({ "event": payload }))
}

/// `calendar/eventDelete {id}`。
pub fn event_delete(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let id = param_int(params, "id", 0);
    if id <= 0 {
        return Err(RpcError::invalid("缺少日程 id"));
    }
    let notify = param_bool(params, "notify", true);
    app.rt
        .block_on(handle.core().delete_event(id, notify))
        .map_err(|error| core_error("删除日程失败", error))?;
    Ok(json!({ "deleted": true }))
}

/// `calendar/rsvp {messageId, answer, occurrence?}`：先入日历再答复（core
/// `answer_invitation`），组织者默认会收到 ICS REPLY 邮件。
pub fn rsvp(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let message_id = param_int(params, "messageId", 0);
    if message_id <= 0 {
        return Err(RpcError::invalid("缺少 messageId"));
    }
    let response = map_answer(&param_str(params, "answer"))
        .ok_or_else(|| RpcError::invalid("answer 必须是 accept/maybe/decline"))?;
    let occurrence = match params.get("occurrence").and_then(Value::as_i64) {
        Some(id) if id > 0 => Some(id),
        _ => None,
    };
    let event = app
        .rt
        .block_on(handle.core().answer_invitation(message_id, response, occurrence))
        .map_err(|error| core_error("答复邀请失败", error))?;
    Ok(json!({ "ok": true, "response": event }))
}

/// `calendar/sync {accountId?}`：后台推送/拉取，立即返回。
pub fn sync(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let account_id = match param_int(params, "accountId", 0) {
        0 => None,
        id => Some(id),
    };
    app.rt
        .block_on(handle.core().calendar_sync_now(account_id));
    Ok(json!({ "ok": true }))
}

/// `calendar/settings {accountId?}`：邀请策略（core `add_invitations`）。
pub fn settings(app: &Arc<App>, handle: &EngineHandle) -> RpcResult {
    let policy = app
        .rt
        .block_on(handle.core().get_settings())
        .map_err(|error| core_error("读取设置失败", error))?
        .add_invitations
        .as_str()
        .to_string();
    Ok(json!({ "policy": policy }))
}

/// `calendar/settingsSet {policy}`。
pub fn settings_set(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let value = param_str(params, "policy");
    let policy = parse_policy(&value)
        .ok_or_else(|| RpcError::invalid("policy 必须是 everyone/known/answered"))?;
    let core = handle.core().clone();
    let mut settings = app
        .rt
        .block_on(core.get_settings())
        .map_err(|error| core_error("读取设置失败", error))?;
    settings.add_invitations = policy;
    app.rt
        .block_on(core.set_settings(settings))
        .map_err(|error| core_error("保存设置失败", error))?;
    Ok(json!({ "ok": true, "policy": policy.as_str() }))
}

/// `calendar/invitation {messageId}`：邮件内邀请卡数据（core
/// `invitation_card`，含冲突/更新/取消/答复状态）。
pub fn invitation(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let message_id = param_int(params, "messageId", 0);
    if message_id <= 0 {
        return Err(RpcError::invalid("缺少 messageId"));
    }
    let card = app
        .rt
        .block_on(handle.core().invitation_card(message_id))
        .map_err(|error| core_error("解析邀请卡失败", error))?;
    Ok(json!({ "card": card }))
}

/// `calendar/invitationAdd {messageId}`：不答复、只把邀请加入日历（core
/// `add_invitation`；已删除过的会重新加回）。
pub fn invitation_add(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let message_id = param_int(params, "messageId", 0);
    if message_id <= 0 {
        return Err(RpcError::invalid("缺少 messageId"));
    }
    let event_id = app
        .rt
        .block_on(handle.core().add_invitation(message_id))
        .map_err(|error| core_error("加入日历失败", error))?;
    Ok(json!({ "ok": true, "eventId": event_id }))
}

/// `calendar/teamsMeeting {accountId, subject, startsAt, endsAt}`：创建
/// Teams 会议并返回 joinUrl；需要新同意时走授权轮询。
pub fn teams_meeting(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let account_id = param_int(params, "accountId", 0);
    if account_id <= 0 {
        return Err(RpcError::invalid("缺少 accountId"));
    }
    let subject = param_str(params, "subject").trim().to_string();
    let starts_at = param_int(params, "startsAt", 0);
    let ends_at = param_int(params, "endsAt", 0);
    if starts_at <= 0 || ends_at <= starts_at {
        return Err(RpcError::invalid("会议时间无效"));
    }
    let core = handle.core().clone();
    spawn_auth_flow(
        app,
        move |open| async move {
            core.create_teams_meeting(account_id, &subject, starts_at, ends_at, open)
                .await
                .map(|meeting| json!({ "pending": false, "joinUrl": meeting.join_url }))
                .map_err(|error| error.to_string())
        },
        "创建 Teams 会议失败",
    )
}

/// `calendar/connectStatus {state}`：连接/Teams 会议任务轮询。完成返回载荷
/// （`pending:false` + 各自字段），未完成返回 `pending:true`（带待打开的
/// 授权 URL），失败以 RPC 错误返回。
pub fn connect_status(params: &Value) -> RpcResult {
    let state = param_str(params, "state").trim().to_string();
    if state.is_empty() {
        return Err(RpcError::invalid("缺少 state"));
    }
    prune_jobs();
    let outcome = {
        let table = jobs().lock().unwrap_or_else(|error| error.into_inner());
        table.get(&state).map(ConnectJob::outcome)
    };
    match outcome {
        None => Err(RpcError::invalid("state 已过期，请重新发起连接")),
        Some(Some(Ok(value))) => {
            jobs().lock().unwrap_or_else(|error| error.into_inner()).remove(&state);
            Ok(value)
        }
        Some(Some(Err(message))) => {
            jobs().lock().unwrap_or_else(|error| error.into_inner()).remove(&state);
            Err(RpcError::internal(message))
        }
        Some(None) => {
            let url = jobs()
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .get(&state)
                .and_then(|job| {
                    job.authorize_url
                        .lock()
                        .unwrap_or_else(|error| error.into_inner())
                        .clone()
                });
            match url {
                Some(url) => Ok(json!({ "pending": true, "authorizeUrl": url })),
                None => Ok(json!({ "pending": true })),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn answer_maps_protocol_words_to_core_responses() {
        assert_eq!(map_answer("accept"), Some("accepted"));
        assert_eq!(map_answer("maybe"), Some("tentative"));
        assert_eq!(map_answer("decline"), Some("declined"));
        assert_eq!(map_answer("wait"), None);
        assert_eq!(map_answer(""), None);
    }

    #[test]
    fn kind_normalizes_caldav_to_generic() {
        assert_eq!(normalize_kind("caldav"), Some("generic"));
        assert_eq!(normalize_kind("generic"), Some("generic"));
        assert_eq!(normalize_kind("google"), Some("google"));
        assert_eq!(normalize_kind("microsoft"), Some("microsoft"));
        assert_eq!(normalize_kind("exchange"), None);
    }

    #[test]
    fn policy_accepts_core_vocabulary_only() {
        assert!(parse_policy("everyone").is_some());
        assert!(parse_policy("known").is_some());
        assert!(parse_policy("answered").is_some());
        assert!(parse_policy("all").is_none());
    }

    #[test]
    fn event_patch_requires_title_and_valid_range() {
        let error = parse_event_patch(&json!({ "title": "  " })).unwrap_err();
        assert_eq!(error.code, -32602);
        let error = parse_event_patch(&json!({ "title": "x" })).unwrap_err();
        assert_eq!(error.code, -32602);
        let error = parse_event_patch(&json!({ "title": "x", "startsAt": 100, "endsAt": 50 }))
            .unwrap_err();
        assert_eq!(error.code, -32602);
    }

    #[test]
    fn event_patch_fills_all_day_end_and_keeps_recurrence_as_echo() {
        let patch = parse_event_patch(&json!({
            "title": "x", "startsAt": 1_000, "allDay": true,
            "recurrence": "FREQ=DAILY;COUNT=3",
            "attendees": [{ "email": "a@b.c" }, { "email": " " }, { "name": "n" }],
        }))
        .unwrap();
        assert_eq!(patch.ends_at - patch.starts_at, 24 * 60 * 60_000);
        assert_eq!(patch.recurrence.as_deref(), Some("FREQ=DAILY;COUNT=3"));
        assert_eq!(patch.attendees.len(), 1);
        assert_eq!(patch.attendees[0].email, "a@b.c");
        assert!(patch.notify);

        let patch = parse_event_patch(&json!({
            "title": "x", "startsAt": 1_000, "endsAt": 2_000,
            "recurrence": "none", "notify": false,
        }))
        .unwrap();
        assert!(patch.recurrence.is_none());
        assert!(!patch.notify);
    }

    #[tokio::test]
    async fn connect_jobs_round_trip() {
        let state = new_state();
        jobs().lock().unwrap().insert(
            state.clone(),
            ConnectJob {
                started: Instant::now(),
                authorize_url: Arc::new(Mutex::new(Some("https://example.com/auth".into()))),
                result: Arc::new(Mutex::new(None)),
                rx: std::sync::mpsc::channel().1,
                task: tokio::task::spawn_blocking(|| {}),
            },
        );
        {
            let table = jobs().lock().unwrap();
            assert!(table.contains_key(&state));
            let job = table.get(&state).unwrap();
            assert_eq!(
                job.authorize_url.lock().unwrap().as_deref(),
                Some("https://example.com/auth")
            );
        }
        jobs().lock().unwrap().remove(&state);
        assert!(!jobs().lock().unwrap().contains_key(&state));
    }

    #[test]
    fn take_result_consumes_payload_once() {
        let result: Arc<Mutex<Option<Result<Value, String>>>> =
            Arc::new(Mutex::new(Some(Ok(json!({ "ok": true })))));
        let value = take_result(&result).unwrap();
        assert_eq!(value, json!({ "ok": true }));
        assert!(take_result(&result).is_err());
    }
}

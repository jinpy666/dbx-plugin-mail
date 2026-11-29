//! B8 填充：calendar/*（日历连接、集合、事件、邀请卡与策略）。
//! 全部为 flectar 引擎能力；legacy 引擎下显式返回 `-32004`。
//!
//! 方法语义见 `engine/calendar.rs` 的模块注释；Google/Microsoft 连接与
//! Teams 会议需要浏览器授权，`calendar/connect` / `calendar/teamsMeeting`
//! 返回 `{pending, authorizeUrl?, state}`，前端轮询 `calendar/connectStatus`。

use std::sync::Arc;

use serde_json::Value;

use crate::{App, RpcError, RpcResult, engine, routed};

pub fn route(app: &Arc<App>, method: &str, params: &Value) -> Option<RpcResult> {
    match method {
        // 连接管理
        "calendar/connections" => Some(calendar_connections(app)),
        "calendar/connect" => Some(calendar_connect(app, params)),
        "calendar/connectStatus" => Some(calendar_connect_status(app, params)),
        "calendar/disconnect" => Some(calendar_disconnect(app, params)),
        "calendar/connectionSet" => Some(calendar_connection_set(app, params)),
        // 日历集合
        "calendar/list" => Some(calendar_list(app, params)),
        "calendar/save" => Some(calendar_save(app, params)),
        "calendar/delete" => Some(calendar_delete(app, params)),
        "calendar/default" => Some(calendar_default(app, params)),
        // 事件
        "calendar/events" => Some(calendar_events(app, params)),
        "calendar/eventSave" => Some(calendar_event_save(app, params)),
        "calendar/eventDelete" => Some(calendar_event_delete(app, params)),
        // 邀请与同步
        "calendar/rsvp" => Some(calendar_rsvp(app, params)),
        "calendar/sync" => Some(calendar_sync(app, params)),
        "calendar/settings" => Some(calendar_settings(app)),
        "calendar/settingsSet" => Some(calendar_settings_set(app, params)),
        "calendar/invitation" => Some(calendar_invitation(app, params)),
        "calendar/invitationAdd" => Some(calendar_invitation_add(app, params)),
        "calendar/teamsMeeting" => Some(calendar_teams_meeting(app, params)),
        _ => None,
    }
}

/// 非 flectar 引擎的统一拒绝（标签域同款文案形状）。
fn unsupported() -> RpcError {
    RpcError::new(-32004, "unsupported：legacy 引擎没有日历")
}

macro_rules! engine_call {
    ($app:expr, $call:expr) => {
        routed($app, $call).ok_or_else(unsupported)?
    };
}

fn calendar_connections(app: &Arc<App>) -> RpcResult {
    engine_call!(app, |handle| engine::calendar::connections(app, handle))
}

fn calendar_connect(app: &Arc<App>, params: &Value) -> RpcResult {
    engine_call!(app, |handle| engine::calendar::connect(app, handle, params))
}

fn calendar_connect_status(app: &Arc<App>, params: &Value) -> RpcResult {
    // connectStatus 与引擎是否在跑无关：任务表在本进程内存里，
    // 但 legacy 模式下从来不会登记过任务，统一拒绝。
    if crate::engine_started(app) {
        engine::calendar::connect_status(params)
    } else {
        Err(unsupported())
    }
}

fn calendar_disconnect(app: &Arc<App>, params: &Value) -> RpcResult {
    engine_call!(app, |handle| engine::calendar::disconnect(app, handle, params))
}

fn calendar_connection_set(app: &Arc<App>, params: &Value) -> RpcResult {
    engine_call!(app, |handle| engine::calendar::connection_set(app, handle, params))
}

fn calendar_list(app: &Arc<App>, params: &Value) -> RpcResult {
    engine_call!(app, |handle| engine::calendar::list(app, handle, params))
}

fn calendar_save(app: &Arc<App>, params: &Value) -> RpcResult {
    engine_call!(app, |handle| engine::calendar::save(app, handle, params))
}

fn calendar_delete(app: &Arc<App>, params: &Value) -> RpcResult {
    engine_call!(app, |handle| engine::calendar::delete(app, handle, params))
}

fn calendar_default(app: &Arc<App>, params: &Value) -> RpcResult {
    engine_call!(app, |handle| engine::calendar::default(app, handle, params))
}

fn calendar_events(app: &Arc<App>, params: &Value) -> RpcResult {
    engine_call!(app, |handle| engine::calendar::events(app, handle, params))
}

fn calendar_event_save(app: &Arc<App>, params: &Value) -> RpcResult {
    engine_call!(app, |handle| engine::calendar::event_save(app, handle, params))
}

fn calendar_event_delete(app: &Arc<App>, params: &Value) -> RpcResult {
    engine_call!(app, |handle| engine::calendar::event_delete(app, handle, params))
}

fn calendar_rsvp(app: &Arc<App>, params: &Value) -> RpcResult {
    engine_call!(app, |handle| engine::calendar::rsvp(app, handle, params))
}

fn calendar_sync(app: &Arc<App>, params: &Value) -> RpcResult {
    engine_call!(app, |handle| engine::calendar::sync(app, handle, params))
}

fn calendar_settings(app: &Arc<App>) -> RpcResult {
    engine_call!(app, |handle| engine::calendar::settings(app, handle))
}

fn calendar_settings_set(app: &Arc<App>, params: &Value) -> RpcResult {
    engine_call!(app, |handle| engine::calendar::settings_set(app, handle, params))
}

fn calendar_invitation(app: &Arc<App>, params: &Value) -> RpcResult {
    engine_call!(app, |handle| engine::calendar::invitation(app, handle, params))
}

fn calendar_invitation_add(app: &Arc<App>, params: &Value) -> RpcResult {
    engine_call!(app, |handle| engine::calendar::invitation_add(app, handle, params))
}

fn calendar_teams_meeting(app: &Arc<App>, params: &Value) -> RpcResult {
    engine_call!(app, |handle| engine::calendar::teams_meeting(app, handle, params))
}

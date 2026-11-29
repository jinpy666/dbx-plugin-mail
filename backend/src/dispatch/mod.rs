//! RPC 分发按域拆分：每个域文件提供 `route(app, method, params)`，未命中
//! 返回 `None`。`main.rs` 的 `dispatch` 依次尝试各域，全部 `None` 时回落到
//! 原有的「未知方法」错误（-32601）。方法体逐条搬移，不改语义、错误码与
//! 返回形状。

mod account;
mod agent;
mod app;
mod compose;
mod calendar;
mod contacts;
mod engine;
mod identity;
mod feedback;
mod filesbox;
mod fs;
mod ai;
mod labels;
mod mail;
mod mailbox;
mod mcp;
mod rules;
mod search;
mod safety;
mod snooze;
mod settings;
mod pgp;

use std::sync::Arc;

use serde_json::Value;

use crate::{App, RpcResult};

/// 依次尝试各域的 route；全部未命中返回 `None`（由 main.rs 回落 -32601）。
pub fn route(app: &Arc<App>, method: &str, params: &Value) -> Option<RpcResult> {
    engine::route(app, method, params)
        .or_else(|| app::route(app, method, params))
        .or_else(|| account::route(app, method, params))
        .or_else(|| mailbox::route(app, method, params))
        .or_else(|| mail::route(app, method, params))
        .or_else(|| labels::route(app, method, params))
        .or_else(|| compose::route(app, method, params))
        .or_else(|| safety::route(app, method, params))
        .or_else(|| rules::route(app, method, params))
        .or_else(|| contacts::route(app, method, params))
        .or_else(|| settings::route(app, method, params))
        .or_else(|| fs::route(app, method, params))
        .or_else(|| mcp::route(app, method, params))
        .or_else(|| identity::route(app, method, params))
        .or_else(|| snooze::route(app, method, params))
        .or_else(|| search::route(app, method, params))
        .or_else(|| feedback::route(app, method, params))
        .or_else(|| calendar::route(app, method, params))
        .or_else(|| ai::route(app, method, params))
        .or_else(|| filesbox::route(app, method, params))
        .or_else(|| agent::route(app, method, params))
        .or_else(|| pgp::route(app, method, params))
}

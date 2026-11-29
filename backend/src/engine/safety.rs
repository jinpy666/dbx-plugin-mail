//! 退订与发件人拉黑：core 的 `unsubscribe_*` / `block_*`。
//!
//! 都是「先看 offer 再执行」的两阶段语义：offer 只读本地邮件头，执行才会
//! 发请求（一键退订 POST / 移除收件箱里的邮件）。UI 必须先展示确认，不能
//! 直接执行；失败时也不谎称已退订。

use std::sync::Arc;

use serde_json::{json, Value};

use super::EngineHandle;
use crate::{param_int, param_str, App, RpcError, RpcResult};

fn core_error(context: &str, error: flectar_mail_core::error::CoreError) -> RpcError {
    RpcError::internal(format!("{context}：{error}"))
}

/// `unsubscribe/offer`：`{ messageId }` → `{ offer: null | {...} }`。
pub fn offer(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let message_id = param_int(params, "messageId", 0);
    if message_id <= 0 {
        return Err(RpcError::invalid("缺少邮件 ID"));
    }
    let offer = app
        .rt
        .block_on(handle.core().unsubscribe_offer(message_id))
        .map_err(|error| core_error("读取退订方式失败", error))?;
    Ok(json!({ "offer": offer }))
}

/// `unsubscribe/run`：`{ messageId }` → `{ outcome }`。
pub fn run(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let message_id = param_int(params, "messageId", 0);
    if message_id <= 0 {
        return Err(RpcError::invalid("缺少邮件 ID"));
    }
    let outcome = app
        .rt
        .block_on(handle.core().unsubscribe_message(message_id))
        .map_err(|error| core_error("退订失败", error))?;
    Ok(json!({ "outcome": outcome }))
}

/// `block/offer`：`{ address }` → `{ offer: null | { address, inboxCount } }`。
pub fn block_offer(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let address = param_str(params, "address");
    let offer = app
        .rt
        .block_on(handle.core().block_offer(&address))
        .map_err(|error| core_error("读取拉黑信息失败", error))?;
    Ok(json!({ "offer": offer }))
}

/// `block/sender`：`{ address }` → `{ result }`。
pub fn block(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let address = param_str(params, "address");
    let result = app
        .rt
        .block_on(handle.core().block_sender(&address))
        .map_err(|error| core_error("拉黑发件人失败", error))?;
    Ok(json!({ "result": result }))
}

/// `block/unblock`：`{ address }`。
pub fn unblock(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let address = param_str(params, "address");
    app.rt
        .block_on(handle.core().unblock_sender(&address))
        .map_err(|error| core_error("取消拉黑失败", error))?;
    Ok(json!({ "ok": true }))
}

/// `block/list`：已拉黑地址。
pub fn blocked(app: &Arc<App>, handle: &EngineHandle) -> RpcResult {
    let items = app
        .rt
        .block_on(handle.core().blocked_senders())
        .map_err(|error| core_error("读取黑名单失败", error))?;
    Ok(json!({ "items": items }))
}

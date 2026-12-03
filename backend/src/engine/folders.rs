//! core 文件夹管理：新建、重命名、删除、隐藏、暂停同步。
//!
//! core 的 `create_folder` / `rename_folder` / `delete_folder` 会同时改远端
//! 与本地缓存；`set_folder_hidden` 只影响 `list_shown_folders`，`set_folder_synced`
//! 控制该文件夹是否进入同步。前端操作成功后重新拉一次 bootstrap 即可。
//!
//! 仅默认引擎支持；legacy 的文件夹来自发现流程，构造方法不同。

use std::sync::Arc;

use serde_json::{json, Value};

use super::EngineHandle;
use crate::{param_int, param_str, App, RpcError, RpcResult};

fn core_error(context: &str, error: flectar_mail_core::error::CoreError) -> RpcError {
    RpcError::internal(format!("{context}：{error}"))
}

/// `mailbox/create`：`{ accountId, name, parentId? }`。
pub fn create(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let account_id = param_int(params, "accountId", 0);
    if account_id <= 0 {
        return Err(RpcError::invalid("缺少账户 ID"));
    }
    let name = param_str(params, "name").trim().to_string();
    if name.is_empty() {
        return Err(RpcError::invalid("文件夹名不能为空"));
    }
    let parent_id = params
        .get("parentId")
        .and_then(Value::as_i64)
        .filter(|id| *id > 0);
    app.rt
        .block_on(handle.core().create_folder(account_id, parent_id, name))
        .map_err(|error| core_error("新建文件夹失败", error))?;
    Ok(json!({ "ok": true }))
}

/// `mailbox/rename`：`{ mailboxId, name }`。
pub fn rename(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let mailbox_id = param_int(params, "mailboxId", 0);
    if mailbox_id <= 0 {
        return Err(RpcError::invalid("缺少文件夹 ID"));
    }
    let name = param_str(params, "name").trim().to_string();
    if name.is_empty() {
        return Err(RpcError::invalid("文件夹名不能为空"));
    }
    app.rt
        .block_on(handle.core().rename_folder(mailbox_id, name))
        .map_err(|error| core_error("重命名文件夹失败", error))?;
    Ok(json!({ "ok": true }))
}

/// `mailbox/delete`：`{ mailboxId }`。core 会拒绝有子文件夹/系统角色的删除。
pub fn delete(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let mailbox_id = param_int(params, "mailboxId", 0);
    if mailbox_id <= 0 {
        return Err(RpcError::invalid("缺少文件夹 ID"));
    }
    app.rt
        .block_on(handle.core().delete_folder(mailbox_id))
        .map_err(|error| core_error("删除文件夹失败", error))?;
    Ok(json!({ "ok": true }))
}

/// `mailbox/hidden`：`{ mailboxId, hidden }`。Inbox/已发送等系统文件夹不可隐藏。
pub fn hidden(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let mailbox_id = param_int(params, "mailboxId", 0);
    if mailbox_id <= 0 {
        return Err(RpcError::invalid("缺少文件夹 ID"));
    }
    let hidden = params
        .get("hidden")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    app.rt
        .block_on(handle.core().set_folder_hidden(mailbox_id, hidden))
        .map_err(|error| core_error("更新文件夹可见性失败", error))?;
    Ok(json!({ "ok": true }))
}

/// `mailbox/synced`：`{ mailboxId, synced }`（IMAP / JMAP；IMAP 与 JMAP 均按
/// 文件夹选择是否后台同步，上游 #253 已扩到 JMAP）。
pub fn synced(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let mailbox_id = param_int(params, "mailboxId", 0);
    if mailbox_id <= 0 {
        return Err(RpcError::invalid("缺少文件夹 ID"));
    }
    let synced = params
        .get("synced")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    app.rt
        .block_on(handle.core().set_folder_synced(mailbox_id, synced))
        .map_err(|error| core_error("更新文件夹同步状态失败", error))?;
    Ok(json!({ "ok": true }))
}

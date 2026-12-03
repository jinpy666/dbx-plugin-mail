//! core 标签：列表、创建/修改、删除、给会话打标签。
//!
//! 标签是 core 的一等对象（`list_labels`/`save_label`/`delete_label`），
//! 会话与消息都带 `labels: Vec<i64>`。打标签走 `perform_action` 的
//! `add_label`/`remove_label`，因此离线时同样落 core 的待同步队列。
//!
//! 仅默认引擎支持；legacy 回退没有标签表，dispatch 会显式返回 `-32004`。

use std::sync::Arc;

use flectar_mail_core::models::{
    ActionKind, ActionParams, ActionTarget, Label, LabelListVisibility, PerformActionArgs,
};
use serde_json::{json, Value};

use super::EngineHandle;
use crate::{param_int, param_str, App, RpcError, RpcResult};

fn core_error(context: &str, error: flectar_mail_core::error::CoreError) -> RpcError {
    RpcError::internal(format!("{context}：{error}"))
}

/// `label/list`：全部标签（含账户标签与自动分类）。
pub fn list(app: &Arc<App>, handle: &EngineHandle) -> RpcResult {
    let labels = app
        .rt
        .block_on(handle.core().list_labels())
        .map_err(|error| core_error("读取标签失败", error))?;
    Ok(json!({ "items": labels }))
}

/// `label/save`：创建（无 `id`）或修改标签。
pub fn save(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let id = params.get("id").and_then(Value::as_i64);
    let name = param_str(params, "name").trim().to_string();
    if name.is_empty() {
        return Err(RpcError::invalid("标签名不能为空"));
    }
    let color = {
        let value = param_str(params, "color");
        if value.trim().is_empty() {
            "#6b7280".to_string()
        } else {
            value
        }
    };
    let position = param_int(params, "position", 0);
    let owner_account_id = params
        .get("ownerAccountId")
        .and_then(Value::as_i64)
        .filter(|id| *id > 0);

    // Gmail 的「在标签列表中显示」：show / showIfUnread / hide（上游 #253）。
    let list_visibility = match params.get("listVisibility").and_then(Value::as_str) {
        Some("show") => Some(LabelListVisibility::Show),
        Some("showIfUnread") => Some(LabelListVisibility::ShowIfUnread),
        Some("hide") => Some(LabelListVisibility::Hide),
        Some(_) => return Err(RpcError::invalid("未知的标签可见性")),
        None => None,
    };
    let mut label: Label = app
        .rt
        .block_on(handle.core().save_label(id, name, color, position, owner_account_id))
        .map_err(|error| core_error("保存标签失败", error))?;
    if let Some(visibility) = list_visibility {
        app.rt
            .block_on(handle.core().set_label_list_visibility(label.id, visibility))
            .map_err(|error| core_error("保存标签可见性失败", error))?;
        label.list_visibility = visibility;
    }
    Ok(json!({ "label": label }))
}

/// `label/delete`：删除标签（自动分类不可删，由 core 拒绝）。
pub fn delete(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let id = param_int(params, "id", 0);
    if id <= 0 {
        return Err(RpcError::invalid("缺少标签 ID"));
    }
    app.rt
        .block_on(handle.core().delete_label(id))
        .map_err(|error| core_error("删除标签失败", error))?;
    Ok(json!({ "deleted": true }))
}

/// `mail/labels`：给会话或单封邮件加/去标签。
///
/// 入参：`{ threadIds?: number[], messageIds?: number[], labelId, assigned }`。
/// 两者都传时以 `threadIds` 为准（v1 的界面以会话为单位）。
pub fn assign(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let label_id = param_int(params, "labelId", 0);
    if label_id <= 0 {
        return Err(RpcError::invalid("缺少标签 ID"));
    }
    let assigned = params
        .get("assigned")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let threads: Vec<i64> = params
        .get("threadIds")
        .and_then(Value::as_array)
        .map(|items| items.iter().filter_map(Value::as_i64).collect())
        .unwrap_or_default();
    let messages: Vec<i64> = params
        .get("messageIds")
        .and_then(Value::as_array)
        .map(|items| items.iter().filter_map(Value::as_i64).collect())
        .unwrap_or_default();
    let target = if !threads.is_empty() {
        ActionTarget::Threads(threads)
    } else if !messages.is_empty() {
        ActionTarget::Messages(messages)
    } else {
        return Err(RpcError::invalid("缺少会话或邮件 ID"));
    };

    let result = app
        .rt
        .block_on(handle.core().perform_action(PerformActionArgs {
            kind: if assigned {
                ActionKind::AddLabel
            } else {
                ActionKind::RemoveLabel
            },
            target,
            params: Some(ActionParams {
                wake_at: None,
                target_folder_id: None,
                label_id: Some(label_id),
            }),
        }))
        .map_err(|error| core_error("更新标签失败", error))?;
    Ok(json!({ "ok": true, "actionIds": result.action_ids }))
}

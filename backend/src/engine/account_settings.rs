//! 账户级同步/存储设置：core 的 `AccountSettings` 读写。
//!
//! core 把这些设置放在每个账户的 `settings_json`（`AccountConfig.settings`）：
//! 历史范围、预下载策略、检查间隔、服务器推送、已发送副本、订阅文件夹、
//! 新邮件格式、纯文本回复、回复位置与已读回执。legacy 引擎没有对应存储，
//! dispatch 返回 `-32004`。

use std::sync::Arc;

use flectar_mail_core::models::{
    CheckInterval, DownloadPolicy, KeepOnServer, MailHistory, MessageFormat, SentCopyPolicy,
};
use serde_json::{json, Value};

use super::EngineHandle;
use crate::{param_int, App, RpcError, RpcResult};

fn core_error(context: &str, error: flectar_mail_core::error::CoreError) -> RpcError {
    RpcError::internal(format!("{context}：{error}"))
}

fn interval_label(interval: CheckInterval) -> String {
    match interval {
        CheckInterval::App => "app".into(),
        CheckInterval::Manual => "manual".into(),
        CheckInterval::Minutes(minutes) => format!("minutes:{minutes}"),
    }
}

/// 当前账户的设置 → v1 camelCase。
fn view(settings: &flectar_mail_core::models::AccountSettings) -> Value {
    json!({
        "mailHistory": settings.mail_history.as_str(),
        "downloadPolicy": settings.download.as_str(),
        "checkInterval": interval_label(settings.check_interval),
        "push": settings.push,
        "keepOnServer": settings.keep_on_server.as_str(),
        "sentCopyPolicy": settings.sent_copy_policy.as_str(),
        "subscribedFoldersOnly": settings.subscribed_folders_only,
        "messageFormat": settings.message_format.as_str(),
        "plainTextReplies": settings.plain_text_replies,
        "replyBelowQuote": settings.reply_below_quote,
        "requestReadReceipts": settings.request_read_receipts,
    })
}

fn account_id(params: &Value) -> Result<i64, RpcError> {
    let id = param_int(params, "id", 0);
    if id <= 0 {
        return Err(RpcError::invalid("缺少账户 ID"));
    }
    Ok(id)
}

async fn load_settings(
    core: &flectar_mail_core::Core,
    id: i64,
) -> Result<flectar_mail_core::models::AccountSettings, RpcError> {
    core.list_account_configs()
        .await
        .map_err(|error| core_error("读取账户设置失败", error))?
        .into_iter()
        .find(|config| config.id == id)
        .map(|config| config.settings)
        .ok_or_else(|| RpcError::internal("账户不存在"))
}

/// `account/settings`：`{ id }` → `{ settings }`。
pub fn get(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let id = account_id(params)?;
    let settings = app
        .rt
        .block_on(load_settings(handle.core(), id))?;
    Ok(json!({ "settings": view(&settings) }))
}

/// `account/settingsSet`：按传入键逐项写 core，返回写入后的完整设置。
pub fn set(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let id = account_id(params)?;
    let patch = params.get("settings").cloned().unwrap_or_else(|| params.clone());
    let core = handle.core();
    let updated = app.rt.block_on(async {
        let current = load_settings(core, id).await?;

        if let Some(value) = patch.get("mailHistory").and_then(Value::as_str) {
            if let Some(history) = MailHistory::from_storage(value) {
                core.set_account_mail_history(id, history)
                    .await
                    .map_err(|error| core_error("保存历史范围失败", error))?;
            }
        }
        if let Some(value) = patch.get("downloadPolicy").and_then(Value::as_str) {
            if let Some(policy) = DownloadPolicy::from_storage(value) {
                core.set_account_download(id, policy)
                    .await
                    .map_err(|error| core_error("保存下载策略失败", error))?;
            }
        }
        if patch.get("checkInterval").is_some() {
            if let Some(interval) = super::write::check_interval(&patch) {
                core.set_account_check_interval(id, interval)
                    .await
                    .map_err(|error| core_error("保存检查间隔失败", error))?;
            }
        }
        if let Some(value) = patch.get("replyBelowQuote").and_then(Value::as_bool) {
            core.set_account_reply_below_quote(id, value)
                .await
                .map_err(|error| core_error("保存回复位置失败", error))?;
        }
        if let Some(value) = patch.get("push").and_then(Value::as_bool) {
            core.set_account_push(id, value)
                .await
                .map_err(|error| core_error("保存推送设置失败", error))?;
        }
        if let Some(value) = patch.get("keepOnServer").and_then(Value::as_str) {
            if let Some(keep) = KeepOnServer::from_storage(value) {
                core.set_account_keep_on_server(id, keep)
                    .await
                    .map_err(|error| core_error("保存服务器保留策略失败", error))?;
            }
        }
        if let Some(value) = patch.get("sentCopyPolicy").and_then(Value::as_str) {
            if let Some(policy) = SentCopyPolicy::from_storage(value) {
                core.set_account_sent_copy_policy(id, policy)
                    .await
                    .map_err(|error| core_error("保存已发送副本策略失败", error))?;
            }
        }
        if let Some(value) = patch.get("subscribedFoldersOnly").and_then(Value::as_bool) {
            core.set_account_subscribed_folders_only(id, value)
                .await
                .map_err(|error| core_error("保存订阅文件夹设置失败", error))?;
        }
        // W6：messageFormat 与 plainTextReplies 落在 core 同一个存储字段，
        // 合成一次 set_account_message_format 写入，两个键无论先后都不互相
        // 覆盖（各自缺省时保留 core 现值）。
        let mut message_format = current.message_format;
        let mut plain_text_replies = current.plain_text_replies;
        let mut message_format_dirty = false;
        if let Some(value) = patch.get("messageFormat").and_then(Value::as_str) {
            if let Some(format) = MessageFormat::from_storage(value) {
                message_format = format;
                message_format_dirty = true;
            }
        }
        if let Some(value) = patch.get("plainTextReplies").and_then(Value::as_bool) {
            plain_text_replies = value;
            message_format_dirty = true;
        }
        if message_format_dirty {
            core.set_account_message_format(id, message_format, plain_text_replies)
                .await
                .map_err(|error| core_error("保存邮件格式失败", error))?;
        }
        if let Some(value) = patch.get("requestReadReceipts").and_then(Value::as_bool) {
            core.set_account_read_receipt_requests(id, value)
                .await
                .map_err(|error| core_error("保存已读回执设置失败", error))?;
        }
        load_settings(core, id).await
    })?;
    Ok(json!({ "settings": view(&updated) }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn interval_labels_round_trip_core_values() {
        assert_eq!(interval_label(CheckInterval::App), "app");
        assert_eq!(interval_label(CheckInterval::Manual), "manual");
        assert_eq!(interval_label(CheckInterval::Minutes(15)), "minutes:15");
    }

    #[test]
    fn view_exposes_every_setting_in_camel_case() {
        // AccountSettings 没有 Default；用 serde 的字段默认值构造，
        // 只显式给出要断言的项（connection 是必填项）。
        let mut settings: flectar_mail_core::models::AccountSettings =
            serde_json::from_value(serde_json::json!({
                "mailHistory": "oneYear",
                "download": "everything",
                "sentCopyPolicy": "client",
                "subscribedFoldersOnly": true,
                "messageFormat": "plainText",
                "requestReadReceipts": true,
                "connection": { "incomingSecurity": "tls", "smtpSecurity": "tls" }
            }))
            .expect("默认连接设置应可反序列化");
        settings.check_interval = CheckInterval::Minutes(15);
        settings.push = false;
        settings.reply_below_quote = true;
        let value = view(&settings);
        assert_eq!(value["mailHistory"], "oneYear");
        assert_eq!(value["downloadPolicy"], "everything");
        assert_eq!(value["checkInterval"], "minutes:15");
        assert_eq!(value["push"], false);
        assert_eq!(value["sentCopyPolicy"], "client");
        assert_eq!(value["subscribedFoldersOnly"], true);
        assert_eq!(value["messageFormat"], "plainText");
        // W6：纯文本回复进视图。serde 默认值是 true（上游语义：纯文本邮件
        // 的回复保持纯文本），本地账户同样在视图里出现该键。
        assert_eq!(value["plainTextReplies"], true);
        assert_eq!(value["replyBelowQuote"], true);
        assert_eq!(value["requestReadReceipts"], true);
    }
}

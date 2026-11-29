//! core 事件 → 协议 v2 通知（`method: "event"`）。
//!
//! 只转发 [协议 §2] 列出的邮件域事件；日历/联系人/AI 事件即使订阅到了也
//! 丢弃，避免把未实现的域提前暴露给前端。事件与响应共用
//! [`crate::write_message`] 的 stdout 锁，逐行写出，不会与响应交错。
//!
//! 订阅任务在 core 启动成功时创建（默认引擎，见 [`super::start`]）。

use flectar_mail_core::events::CoreEvent;
use serde_json::{json, Value};
use tokio::sync::broadcast::Receiver;

/// 一个 core 事件对应的 `(type, data)`；未承诺的类型返回 `None`。
pub fn event_params(event: &CoreEvent) -> Option<Value> {
    let (kind, data) = match event {
        CoreEvent::SyncProgress(progress) => (
            "sync/progress",
            json!({
                "accountId": progress.account_id,
                "folder": progress.folder,
                "done": progress.done,
                "total": progress.total,
            }),
        ),
        CoreEvent::SyncStatus(status) => (
            "sync/status",
            serde_json::to_value(status.as_ref()).unwrap_or(Value::Null),
        ),
        CoreEvent::MailNew {
            account_id,
            thread_ids,
        } => (
            "mail/new",
            json!({ "accountId": account_id, "threadIds": thread_ids }),
        ),
        CoreEvent::MailUpdated { thread_ids } => {
            ("mail/updated", json!({ "threadIds": thread_ids }))
        }
        CoreEvent::AccountState {
            account_id,
            sync_state,
            sync_error,
            sync_retry_at,
        } => (
            "account/state",
            json!({
                "accountId": account_id,
                "syncState": sync_state,
                "syncError": sync_error,
                "syncRetryAt": sync_retry_at,
            }),
        ),
        CoreEvent::ActionState {
            action_id,
            state,
            error,
        } => (
            "action/state",
            json!({ "actionId": action_id, "state": state, "error": error }),
        ),
        CoreEvent::NetworkState { online } => ("network/state", json!({ "online": online })),
        CoreEvent::AutoReplyChanged { account_id } => (
            "rules/changed",
            json!({ "accountId": account_id, "scope": "autoReply" }),
        ),
        CoreEvent::ServerRulesChanged { account_id } => (
            "rules/changed",
            json!({ "accountId": account_id, "scope": "server" }),
        ),
        CoreEvent::SettingsChanged => ("settings/changed", json!({})),
        CoreEvent::AccountsChanged => ("accounts/changed", json!({})),
        CoreEvent::TransfersFinished(report) => (
            "transfer/finished",
            json!({
                "copied": report.copied,
                "moved": report.moved,
                "present": report.present,
                "failed": report.failed,
                "error": report.error,
            }),
        ),
        // 日历/联系人/AI/设备同步等不在本期邮件域转发范围。
        _ => return None,
    };
    Some(json!({ "type": kind, "data": data }))
}

/// 完整通知对象（无 `id` 的 JSON-RPC notification）。
pub fn notification(event: &CoreEvent) -> Option<Value> {
    let params = event_params(event)?;
    Some(json!({ "jsonrpc": "2.0", "method": "event", "params": params }))
}

/// 订阅 core 总线并把事件写成协议通知。调用方必须在 tokio 运行时上下文里
/// 调用（`Core::start` 之后、runtime 存活期内）。
pub fn spawn_forwarder(
    mut receiver: Receiver<CoreEvent>,
    activity: std::sync::Arc<super::activity::EngineActivity>,
) {
    tokio::spawn(async move {
        loop {
            match receiver.recv().await {
                Ok(event) => {
                    // 顺手维护 sync/status 的快照，再转发给前端。
                    activity.record(&event);
                    if let Some(message) = notification(&event) {
                        crate::write_message(&message);
                    }
                }
                // 慢读者丢掉的最旧事件不影响后续转发。
                Err(tokio::sync::broadcast::error::RecvError::Lagged(skipped)) => {
                    eprintln!("[dbx-mail] 事件总线滞后，跳过 {skipped} 条");
                }
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use flectar_mail_core::events::{SyncProgress, TransferReport};
    use flectar_mail_core::models::{SyncBackgroundProgress, SyncStatus};

    fn params(event: &CoreEvent) -> Value {
        event_params(event).expect("应转发的事件")
    }

    #[test]
    fn sync_progress_maps_to_contract_data() {
        let value = params(&CoreEvent::SyncProgress(SyncProgress {
            account_id: 3,
            folder: "INBOX".into(),
            phase: "headers".into(),
            done: 7,
            total: 42,
        }));
        assert_eq!(value["type"], "sync/progress");
        assert_eq!(
            value["data"],
            json!({ "accountId": 3, "folder": "INBOX", "done": 7, "total": 42 })
        );
        // 协议没有承诺 phase，不要偷偷加上。
        assert!(value["data"].get("phase").is_none());
    }

    #[test]
    fn sync_status_keeps_camel_case_shape() {
        let value = params(&CoreEvent::SyncStatus(Box::new(SyncStatus {
            account_id: 1,
            state: "syncing".into(),
            foreground_phase: "headers".into(),
            background: Some(SyncBackgroundProgress {
                phase: "bodies".into(),
                done: 2,
                total: 5,
                failed: 1,
            }),
        })));
        assert_eq!(value["type"], "sync/status");
        assert_eq!(value["data"]["accountId"], 1);
        assert_eq!(value["data"]["state"], "syncing");
        assert_eq!(value["data"]["foregroundPhase"], "headers");
        assert_eq!(value["data"]["background"]["done"], 2);
        assert_eq!(value["data"]["background"]["failed"], 1);
    }

    #[test]
    fn mail_and_account_events() {
        let new = params(&CoreEvent::MailNew {
            account_id: 2,
            thread_ids: vec![10, 11],
        });
        assert_eq!(new["type"], "mail/new");
        assert_eq!(
            new["data"],
            json!({ "accountId": 2, "threadIds": [10, 11] })
        );

        let updated = params(&CoreEvent::MailUpdated {
            thread_ids: vec![11],
        });
        assert_eq!(updated["type"], "mail/updated");
        assert_eq!(updated["data"], json!({ "threadIds": [11] }));

        let account = params(&CoreEvent::AccountState {
            account_id: 5,
            sync_state: "error".into(),
            sync_error: Some("auth failed".into()),
            sync_retry_at: Some(1234),
        });
        assert_eq!(account["type"], "account/state");
        assert_eq!(account["data"]["syncState"], "error");
        assert_eq!(account["data"]["syncError"], "auth failed");
        assert_eq!(account["data"]["syncRetryAt"], 1234);
    }

    #[test]
    fn action_network_settings_and_transfer_events() {
        let action = params(&CoreEvent::ActionState {
            action_id: 9,
            state: "done".into(),
            error: None,
        });
        assert_eq!(action["type"], "action/state");
        assert_eq!(action["data"]["actionId"], 9);
        assert_eq!(action["data"]["state"], "done");

        let network = params(&CoreEvent::NetworkState { online: false });
        assert_eq!(network["type"], "network/state");
        assert_eq!(network["data"], json!({ "online": false }));

        let settings = params(&CoreEvent::SettingsChanged);
        assert_eq!(settings["type"], "settings/changed");
        assert_eq!(settings["data"], json!({}));

        let accounts = params(&CoreEvent::AccountsChanged);
        assert_eq!(accounts["type"], "accounts/changed");

        let rules = params(&CoreEvent::ServerRulesChanged { account_id: 4 });
        assert_eq!(rules["type"], "rules/changed");
        assert_eq!(rules["data"], json!({ "accountId": 4, "scope": "server" }));

        let transfer = params(&CoreEvent::TransfersFinished(TransferReport {
            copied: 1,
            moved: 2,
            present: 3,
            failed: 4,
            error: Some("nope".into()),
        }));
        assert_eq!(transfer["type"], "transfer/finished");
        assert_eq!(transfer["data"]["copied"], 1);
        assert_eq!(transfer["data"]["error"], "nope");
    }

    #[test]
    fn notification_is_jsonrpc_and_ignores_unscoped_events() {
        let message = notification(&CoreEvent::AccountsChanged).unwrap();
        assert_eq!(message["jsonrpc"], "2.0");
        assert_eq!(message["method"], "event");
        assert!(message.get("id").is_none());
        assert_eq!(message["params"]["type"], "accounts/changed");

        assert!(notification(&CoreEvent::CalendarUpdated { account_id: 1 }).is_none());
        assert!(notification(&CoreEvent::ContactsUpdated { account_id: 1 }).is_none());
    }
}

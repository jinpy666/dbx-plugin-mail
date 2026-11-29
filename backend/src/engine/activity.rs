//! 从 core 事件里维护一份「当前同步进度」，供 v1 的 `sync/status` 轮询。
//!
//! 前端在手动同步期间每 600 ms 调一次 `sync/status`，只读第一条进度做
//! 「N/M」展示；core 的进度是事件（`SyncProgress` / `SyncStatus`），所以这里
//! 在事件转发器里顺手记录，不额外查询数据库。

use std::collections::HashMap;
use std::sync::Mutex;

use flectar_mail_core::events::CoreEvent;

use crate::model;

#[derive(Default)]
struct Inner {
    /// accountId → 是否正在同步
    running: HashMap<i64, bool>,
    /// accountId → (文件夹, done, total)
    progress: HashMap<i64, (String, i64, i64)>,
}

/// 线程安全的活动快照；由事件转发任务写、`sync/status` 读。
#[derive(Default)]
pub struct EngineActivity {
    inner: Mutex<Inner>,
}

impl EngineActivity {
    /// 事件 → 视图状态。只关心同步相关事件，其余原样透传给前端。
    pub fn record(&self, event: &CoreEvent) {
        let mut inner = self.inner.lock().unwrap_or_else(|error| error.into_inner());
        match event {
            CoreEvent::SyncProgress(progress) => {
                inner.running.insert(progress.account_id, true);
                inner.progress.insert(
                    progress.account_id,
                    (
                        folder_label(&progress.folder, &progress.phase),
                        progress.done as i64,
                        progress.total as i64,
                    ),
                );
            }
            CoreEvent::SyncStatus(status) => {
                let active = status.state == "syncing";
                inner.running.insert(status.account_id, active);
                if !active {
                    inner.progress.remove(&status.account_id);
                }
            }
            CoreEvent::AccountState {
                account_id,
                sync_state,
                ..
            } => {
                let active = sync_state == "syncing";
                inner.running.insert(*account_id, active);
                if !active {
                    inner.progress.remove(account_id);
                }
            }
            _ => {}
        }
    }

    /// `(running, progress)`，按账户 id 排序，形状与 legacy 的
    /// [`crate::model::SyncProgress`] 一致。
    pub fn snapshot(&self) -> (Vec<i64>, Vec<model::SyncProgress>) {
        let inner = self.inner.lock().unwrap_or_else(|error| error.into_inner());
        let mut running: Vec<i64> = inner
            .running
            .iter()
            .filter(|(_, active)| **active)
            .map(|(account_id, _)| *account_id)
            .collect();
        running.sort_unstable();
        let mut progress: Vec<_> = inner
            .progress
            .iter()
            .map(|(account_id, (mailbox, done, total))| model::SyncProgress {
                account_id: *account_id,
                mailbox: mailbox.clone(),
                done: *done,
                total: *total,
            })
            .collect();
        progress.sort_by_key(|item| item.account_id);
        (running, progress)
    }
}

/// 文件夹名 + 阶段。v1 只展示一个字符串，阶段排在后面更易读。
fn folder_label(folder: &str, phase: &str) -> String {
    let folder = if folder.trim().is_empty() {
        "INBOX"
    } else {
        folder
    };
    if phase.trim().is_empty() {
        folder.to_string()
    } else {
        format!("{folder} · {phase}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use flectar_mail_core::events::{CoreEvent, SyncProgress};
    use flectar_mail_core::models::SyncStatus;

    fn status(account_id: i64, state: &str) -> CoreEvent {
        CoreEvent::SyncStatus(Box::new(SyncStatus {
            account_id,
            state: state.into(),
            foreground_phase: String::new(),
            background: None,
        }))
    }

    #[test]
    fn progress_is_recorded_and_cleared() {
        let activity = EngineActivity::default();
        activity.record(&CoreEvent::SyncProgress(SyncProgress {
            account_id: 3,
            folder: "INBOX".into(),
            phase: "headers".into(),
            done: 12,
            total: 40,
        }));
        let (running, progress) = activity.snapshot();
        assert_eq!(running, vec![3]);
        assert_eq!(progress.len(), 1);
        assert_eq!(progress[0].mailbox, "INBOX · headers");
        assert_eq!((progress[0].done, progress[0].total), (12, 40));

        activity.record(&status(3, "idle"));
        let (running, progress) = activity.snapshot();
        assert!(running.is_empty());
        assert!(progress.is_empty());
    }

    #[test]
    fn empty_folder_falls_back_to_inbox() {
        let activity = EngineActivity::default();
        activity.record(&CoreEvent::SyncProgress(SyncProgress {
            account_id: 1,
            folder: String::new(),
            phase: String::new(),
            done: 0,
            total: 0,
        }));
        let (_, progress) = activity.snapshot();
        assert_eq!(progress[0].mailbox, "INBOX");
    }
}

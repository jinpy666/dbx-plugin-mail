//! flectar 模式的 `app/bootstrap`（P2 第二条纵切）。
//!
//! 首屏必须一次给出账户、文件夹、设置与计数，且形状与 legacy 完全一致。
//! 数据全部来自 core：账户/配置来自 `list_accounts` + `list_account_configs`，
//! 文件夹来自 `list_folders`，未读计数来自 `mailbox_badge_counts`（一次
//! 聚合查询），发件箱计数来自 `scheduled_sends`。
//!
//! core 没有的东西这样降级：
//! - 文件夹总数：`count_threads_filtered` 逐文件夹查询，有总时间预算与数量
//!   上限，超时/超限就留 0，首屏不等人；
//! - `Settings` 的 `pageSize` 来自插件侧界面偏好；`syncScope`/`initialLimit`/
//!   `layout` 只对 legacy 有意义，默认引擎回 v1 默认值，前端永远拿到完整对象；
//! - 账户签名与颜色：core 放在全局 Settings 里，这里按账户取回。

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use flectar_mail_core::models::{MailGrouping, View};
use serde_json::{json, Value};

use super::{convert, EngineHandle};
#[cfg(test)]
use crate::model;
use crate::{db, param_int, param_str, App, RpcError, RpcResult};

/// 逐文件夹统计总数的并存上限：超过就全部留 0（大账户首屏优先）。
const MAX_COUNTED_FOLDERS: usize = 80;
/// 逐文件夹统计总数的总时间预算。
const TOTAL_COUNT_BUDGET: Duration = Duration::from_millis(2_000);

fn core_error(context: &str, error: flectar_mail_core::error::CoreError) -> RpcError {
    RpcError::internal(format!("{context}：{error}"))
}

/// 宿主连接作用域：`accountId` 优先；没有时按 `connectionId` 查绑定关系。
/// flectar 模式的宿主连接落在 core，先查引擎链接表；未命中（例如连接还没
/// 建立）再退回 legacy 绑定元数据。查不到就是未作用域。
fn scoped_account_id(app: &Arc<App>, params: &Value) -> i64 {
    let account_id = param_int(params, "accountId", 0);
    if account_id > 0 {
        return account_id;
    }
    let connection_id = param_str(params, "connectionId");
    if connection_id.trim().is_empty() {
        return 0;
    }
    if let Some(account_id) = super::hostconn::linked_account(app, connection_id.trim()) {
        return account_id;
    }
    let conn = app.db();
    db::account_by_host(&conn, connection_id.trim())
        .ok()
        .flatten()
        .map(|account| account.id)
        .unwrap_or(0)
}

/// 首屏数据。只有 flectar 引擎启动成功时才会被 main 调到这里。
pub fn bootstrap(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let scope = scoped_account_id(app, params);
    let core = handle.core();

    let snapshot = app.rt.block_on(async {
        let accounts = core
            .list_accounts()
            .await
            .map_err(|error| core_error("读取账户失败", error))?;
        // 配置缺失不影响账户列表，只是主机字段留空。
        let configs = core.list_account_configs().await.unwrap_or_default();
        let folders = core
            .list_shown_folders((scope > 0).then_some(scope))
            .await
            .map_err(|error| core_error("读取文件夹失败", error))?;
        let settings = core.get_settings().await.unwrap_or_default();
        // W6：网络代理与设置视图一并返回（读取失败只回默认值，不阻断首屏）。
        let network = core.network_settings().await.unwrap_or_default();
        let grouping = if settings.conversation_view {
            MailGrouping::Conversations
        } else {
            MailGrouping::Messages
        };
        // 未读徽标是一次分组查询；失败只影响计数，不影响首屏结构。
        let badges = core
            .mailbox_badge_counts(grouping)
            .await
            .unwrap_or_default();
        let sends = core.scheduled_sends().await.unwrap_or_default();

        // 总数（core 只有会话级 count）：有上限、有预算，超时留 0。
        let mut totals = HashMap::new();
        if folders.len() <= MAX_COUNTED_FOLDERS {
            let deadline = Instant::now() + TOTAL_COUNT_BUDGET;
            for folder in &folders {
                if Instant::now() >= deadline {
                    break;
                }
                if !folder.selectable {
                    continue;
                }
                if let Ok(count) = core
                    .count_threads_filtered(
                        View::All,
                        None,
                        Some(folder.account_id),
                        None,
                        Some(folder.id),
                    )
                    .await
                {
                    totals.insert(folder.id, count as i64);
                }
            }
        }
        Ok::<_, RpcError>((accounts, configs, folders, settings, network, badges, sends, totals))
    })?;

    let (accounts, configs, folders, settings, network, badges, sends, totals) = snapshot;
    let in_scope = |account_id: i64| scope == 0 || account_id == scope;

    let accounts: Vec<_> = accounts
        .into_iter()
        .filter(|account| in_scope(account.id))
        .collect();

    let unread: HashMap<i64, i64> = badges
        .iter()
        .filter(|counts| in_scope(counts.account_id))
        .flat_map(|counts| counts.folders.iter().copied())
        .collect();

    let mut items: Vec<_> = accounts
        .iter()
        .map(|account| {
            let config = configs.iter().find(|config| config.id == account.id);
            let extras = convert::account_extras(&settings, account.id);
            let mut converted = convert::account_full(account, config, &extras);
            // 宿主连接账户带上绑定标记，前端据此隐藏「删除账户」等入口。
            super::hostconn::decorate(app, &mut converted);
            converted
        })
        .collect();
    // W9-K2：「本地邮件」账户兜底可见，与 account/list 用同一助手。
    app.rt.block_on(super::append_local_account(&mut items, core));

    let mailboxes: Vec<_> = folders
        .iter()
        .filter(|folder| in_scope(folder.account_id))
        .enumerate()
        .map(|(index, folder)| {
            convert::mailbox_with_counts(
                folder,
                index as i64,
                unread.get(&folder.id).copied().unwrap_or(0),
                totals.get(&folder.id).copied().unwrap_or(0),
            )
        })
        .collect();

    let inbox_unread: i64 = badges
        .iter()
        .filter(|counts| in_scope(counts.account_id))
        .map(|counts| counts.inbox)
        .sum();
    let starred: i64 = badges
        .iter()
        .filter(|counts| in_scope(counts.account_id))
        .map(|counts| counts.starred)
        .sum();
    let drafts: i64 = badges
        .iter()
        .filter(|counts| in_scope(counts.account_id))
        .map(|counts| counts.drafts)
        .sum();
    let outbox = sends
        .iter()
        .filter(|send| in_scope(send.account_id))
        .count() as i64;
    // 每标签未读数：Gmail 的 labelShowIfUnread 用它决定是否进「更多」分组。
    let mut label_unread: HashMap<i64, i64> = HashMap::new();
    for counts in badges.iter().filter(|counts| in_scope(counts.account_id)) {
        for (label_id, unread) in &counts.labels {
            *label_unread.entry(*label_id).or_default() += *unread;
        }
    }
    let labels: serde_json::Map<String, Value> = label_unread
        .into_iter()
        .map(|(label_id, unread)| (label_id.to_string(), json!(unread)))
        .collect();

    Ok(json!({
        "version": env!("CARGO_PKG_VERSION"),
        "dataDir": app.data_dir.to_string_lossy(),
        "vault": app.secrets.backend(),
        "platform": std::env::consts::OS,
        "accounts": items,
        "mailboxes": mailboxes,
        "settings": super::settings::view(&app.data_dir, &settings, &network),
        "counts": {
            "inboxUnread": inbox_unread,
            "starred": starred,
            "drafts": drafts,
            "outbox": outbox,
            "labels": labels,
        }
    }))
}

/// 仅测试：v1 形状的完整性由这里断言（字段一个不少）。
#[cfg(test)]
mod tests {
    use super::*;
    use flectar_mail_core::models as core;

    fn core_account() -> core::Account {
        core::Account {
            id: 7,
            email: "me@example.com".into(),
            display_name: Some("Me".into()),
            name: Some("Work".into()),
            avatar_url: None,
            provider: core::Provider::Generic,
            auth_kind: core::AuthKind::Password,
            mail_protocol: core::MailProtocol::Imap,
            sync_state: "idle".into(),
            sync_error: Some("刷新失败".into()),
            sync_retry_at: None,
            can_create_top_level_mailbox: true,
            server_keeps_mail_days: None,
            caught_up_at: Some(1_700_000_000_000),
        }
    }

    fn core_folder() -> core::FolderInfo {
        core::FolderInfo {
            id: 11,
            account_id: 7,
            parent_id: None,
            display_name: "Inbox".into(),
            is_jmap: false,
            path: "INBOX".into(),
            delimiter: Some("/".into()),
            role: Some("inbox".into()),
            selectable: true,
            can_create_children: true,
            can_rename: false,
            can_delete: false,
        }
    }

    #[test]
    fn account_mapping_carries_extras_and_app_interval() {
        let extras = convert::AccountExtras {
            signature: "Thanks".into(),
            color: "#3584e4".into(),
            app_sync_interval: 5,
        };
        let account = convert::account_full(&core_account(), None, &extras);
        assert_eq!(account.id, 7);
        assert_eq!(account.email, "me@example.com");
        assert_eq!(account.display_name, "Work");
        assert_eq!(account.provider, "imap");
        assert_eq!(account.auth_type, "password");
        assert_eq!(account.signature, "Thanks");
        assert_eq!(account.color, "#3584e4");
        assert!(account.sync_enabled);
        // 无配置时按全局间隔（App）展示，而不是 0。
        assert_eq!(account.sync_interval, 5);
        assert_eq!(account.last_sync_at, 1_700_000_000_000);
        assert_eq!(account.last_error, "刷新失败");
    }

    #[test]
    fn mailbox_mapping_fills_unread_and_total() {
        let mailbox = convert::mailbox_with_counts(&core_folder(), 3, 4, 20);
        assert_eq!(mailbox.id, 11);
        assert_eq!(mailbox.account_id, 7);
        assert_eq!(mailbox.name, "Inbox");
        assert_eq!(mailbox.role, "inbox");
        assert_eq!(mailbox.unread, 4);
        assert_eq!(mailbox.total, 20);
        assert_eq!(mailbox.sort_order, 3);
    }

    #[test]
    fn settings_mapping_uses_known_keys_and_v1_defaults() {
        let mut source = core::Settings {
            theme: "dark".into(),
            language: "en".into(),
            list_density: core::ListDensity::Compact,
            load_remote_images: true,
            mark_read: core::MarkRead::Never,
            undo_send_seconds: 7,
            sync_interval_minutes: 30,
            conversation_view: false,
            preview_lines: 2,
            show_avatars: false,
            group_mail_by_date: false,
            ..Default::default()
        };
        source.language = "en".into();
        let mapped = convert::settings(&source);
        assert_eq!(mapped.theme, "dark");
        assert_eq!(mapped.locale, "en");
        assert_eq!(mapped.density, "compact");
        assert!(mapped.remote_images);
        assert!(!mapped.mark_read_on_open);
        assert_eq!(mapped.undo_delay, 7);
        assert_eq!(mapped.sync_interval, 30);
        assert!(!mapped.conversations);
        assert_eq!(mapped.preview_lines, 2);
        assert!(!mapped.show_avatars);
        assert!(!mapped.group_mail_by_date);
        // core 无等价的键回落 v1 默认值。
        let defaults = model::Settings::default();
        assert_eq!(mapped.sync_scope, defaults.sync_scope);
        assert_eq!(mapped.initial_limit, defaults.initial_limit);
        assert_eq!(mapped.layout, defaults.layout);
        assert_eq!(mapped.page_size, defaults.page_size);
    }

    #[test]
    fn settings_mapping_rejects_unknown_locale_and_theme() {
        let source = core::Settings {
            theme: "neon".into(),
            language: "system".into(),
            ..Default::default()
        };
        let mapped = convert::settings(&source);
        assert_eq!(mapped.theme, "system");
        // "system"（跟随系统）现在映射为 v1 哨兵 "host"（跟随 DBX 宿主）。
        assert_eq!(mapped.locale, "host");
    }

    #[test]
    fn signature_prefers_default_then_first() {
        let mut settings = core::Settings::default();
        settings.signature_list = vec![
            core::Signature {
                id: "a".into(),
                account_id: 7,
                name: "A".into(),
                html: "<div>Alpha</div>".into(),
            },
            core::Signature {
                id: "b".into(),
                account_id: 7,
                name: "B".into(),
                html: "<div>Beta</div>".into(),
            },
        ];
        assert_eq!(convert::account_extras(&settings, 7).signature, "Alpha");
        settings.signature_defaults.insert(
            "7".into(),
            core::SignatureDefaults {
                new_id: Some("b".into()),
                reply_id: None,
            },
        );
        assert_eq!(convert::account_extras(&settings, 7).signature, "Beta");
        assert_eq!(convert::account_extras(&settings, 8).signature, "");
    }
}

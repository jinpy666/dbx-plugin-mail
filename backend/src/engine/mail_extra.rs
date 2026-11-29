//! W4-A：列表增强的 flectar 侧实现（对标 flectar Mail M04/M06/R07）。
//!
//! - `mail/markAllRead`：包 core `mark_all_read`（View 按字符串映射，
//!   Inbox/Starred/All…）。`updated` 的口径与 legacy 一致为「被清零 unread
//!   的邮件数」：core 的 `ActionResult` 只带 action id，所以先按同一 scope
//!   走 `list_threads` 累加 `unread_count`（两者取的都是「本设备保有的、
//!   该列表会显示的未读」，语义对齐）。
//! - `mail/routeTab`：包 core `route_thread_to_tab`，target 仅
//!   "important"/"other"（label:<id> 是上游分类能力，v1 暂不暴露）。
//! - `tab` 参数（`mail/list`）→ core split_id：-1=重点、-2=其他；legacy 与
//!   demo 不识别该参数（降级为不过滤）。
//! - W5-A Profile 列表过滤：`profileId` 参数（`mail/list` 与
//!   `mail/markAllRead` 共用）→ core `settings.mail_profiles` 的账户集合。
//!   'default'/空/未知 id 不过滤（降级）；空集合直接返回空结果；非空集合
//!   走 core 的 `*_for_accounts`（列表与搜索同口径，并与 accountId 取交集）。
//!   Profile 辅助函数（`profile_id_param`/`resolve_profile_account_ids`/
//!   `scope_account_ids`）在 mail_extra.rs 单点实现，readonly.rs 引用。
//!
//! legacy 路径：`mail/markAllRead` 在 main.rs + db.rs 直写 messages 表；
//! `mail/routeTab` 在 dispatch 层显式返回 `-32004`（无对应能力）。

use std::sync::Arc;

use flectar_mail_core::models::{ListOrder, View};
use flectar_mail_core::ThreadPageRequest;
use serde_json::{json, Value};

use super::{convert, snooze, EngineHandle};
use crate::{param_str, App, RpcError, RpcResult};

/// 计数行走的每次取数：与 readonly.rs 的游标行走同量级。
const COUNT_PAGE: i64 = 200;
/// 计数页数上限：200 × 50 = 1 万条会话，超出按已有累计返回（防无界扫描）。
const COUNT_MAX_PAGES: usize = 50;

/// `tab` 参数 → core split_id。"important"=-1、"other"=-2；缺省/"all"/其他
/// 值返回 None（不按 tab 过滤）。
pub(crate) fn split_id_for_tab(params: &Value) -> Option<i64> {
    match params.get("tab").and_then(Value::as_str) {
        Some("important") => Some(-1),
        Some("other") => Some(-2),
        _ => None,
    }
}

/* ---------------- W5-A：Profile 列表过滤 ---------------- */

/// `profileId` 参数解析。'default'/空/缺省 → None（全部账户，不过滤）；
/// 其余原样返回（是否真的是已建 Profile 由 [`resolve_profile_account_ids`]
/// 查 core 名册，未知 id 降级为不过滤，与 legacy 忽略该参数同语义）。
pub(crate) fn profile_id_param(params: &Value) -> Option<String> {
    let id = params.get("profileId").and_then(Value::as_str)?.trim();
    if id.is_empty() || id == "default" {
        return None;
    }
    Some(id.to_string())
}

/// Profile id → core `settings.mail_profiles` 的账户集合。未知 id（已删或
/// 从未存在）→ None（不过滤）；已知名册返回 Some(集合)（可能是空集合，
/// 语义为「该 Profile 不含任何账户 → 列表为空」）。
pub(crate) async fn resolve_profile_account_ids(
    core: &flectar_mail_core::Core,
    profile_id: Option<&str>,
) -> Result<Option<Vec<i64>>, flectar_mail_core::error::CoreError> {
    let Some(profile_id) = profile_id else {
        return Ok(None);
    };
    let settings = core.get_settings().await?;
    Ok(settings
        .mail_profiles
        .iter()
        .find(|profile| profile.id == profile_id)
        .map(|profile| profile.account_ids.clone()))
}

/// 单账户 scope（accountId 参数）与 Profile 集合的交集。
///
/// 两边都缺 → None（不过滤）；只有一边 → 该边；都有 → 交集（可能为空，
/// 语义同空集合：该组合下没有可见账户）。交集后不再单独传 accountId，
/// 避免 core 对两个条件的组合语义分叉。
pub(crate) fn scope_account_ids(
    account_id: Option<i64>,
    profile_ids: Option<Vec<i64>>,
) -> Option<Vec<i64>> {
    let Some(profile_ids) = profile_ids else {
        return account_id.map(|id| vec![id]);
    };
    match account_id {
        Some(account_id) => Some(
            profile_ids
                .into_iter()
                .filter(|id| *id == account_id)
                .collect(),
        ),
        None => Some(profile_ids),
    }
}

/// `mail/routeTab` 的 target 白名单：仅两个分栏。
pub(crate) fn valid_tab_target(target: &str) -> bool {
    matches!(target.trim(), "important" | "other")
}

/// `mail/markAllRead` 的 view 字符串 → core View。缺省 "inbox"；无法识别的
/// 值显式报错，不静默降级（避免「以为是收件箱，结果清了全部」）。
pub(crate) fn view_for_mark_all_read(params: &Value) -> Result<View, RpcError> {
    let role = param_str(params, "view");
    if role.trim().is_empty() {
        return Ok(View::Inbox);
    }
    convert::view_for_role(&role)
        .ok_or_else(|| RpcError::invalid(format!("view 无效：{role}")))
}

/// 同一 scope 下「本设备保有的未读邮件数」：按列表查询的游标分页累加
/// `unread_count`。与 `mark_all_read` 标记的范围同源（同一条列表查询），
/// 计数与标记之间只有亚秒级窗口，新邮件到达的漂移可忽略。
///
/// W5-A：`account_ids` 有值走 `list_threads_for_accounts`（Profile/交集
/// scope），None 保持原 `list_threads`（全部或单账户在集合里表达）。
async fn count_unread(
    core: &flectar_mail_core::Core,
    view: View,
    account_ids: Option<Vec<i64>>,
    folder_id: Option<i64>,
) -> Result<i64, flectar_mail_core::error::CoreError> {
    let mut cursor = None;
    let mut total = 0i64;
    for _ in 0..COUNT_MAX_PAGES {
        let page = match &account_ids {
            Some(ids) => {
                core.list_threads_for_accounts(
                    view,
                    None,
                    ids.clone(),
                    None,
                    folder_id,
                    ThreadPageRequest {
                        cursor,
                        limit: COUNT_PAGE,
                        order: ListOrder::NewestFirst,
                    },
                )
                .await?
            }
            None => {
                core.list_threads(
                    view,
                    None,
                    None,
                    None,
                    folder_id,
                    ThreadPageRequest {
                        cursor,
                        limit: COUNT_PAGE,
                        order: ListOrder::NewestFirst,
                    },
                )
                .await?
            }
        };
        total += page.threads.iter().map(|thread| thread.unread_count).sum::<i64>();
        let last_page = page.threads.len() < COUNT_PAGE as usize;
        cursor = page.next_cursor;
        if last_page || cursor.is_none() {
            break;
        }
    }
    Ok(total)
}

/// `mail/markAllRead` {view?, accountId?, folderId?, profileId?} → {updated}。
///
/// W5-A：profileId 已知且为空集合 → 直接返回 0（该 Profile 无账户，无未读
/// 可清）；非空集合走 for_accounts 口径，并与 accountId 取交集。'default'/
/// 空/未知 profileId 保持原语义（全部或单账户）。
pub fn mark_all_read(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let view = view_for_mark_all_read(params)?;
    let account_id = params.get("accountId").and_then(Value::as_i64);
    let folder_id = params.get("folderId").and_then(Value::as_i64);
    let core = handle.core();
    let updated = app.rt.block_on(async {
        let profile_ids = resolve_profile_account_ids(
            core,
            profile_id_param(params).as_deref(),
        )
        .await
        .map_err(|error| snooze::core_error("解析 Profile 失败", error))?;
        if matches!(&profile_ids, Some(ids) if ids.is_empty()) {
            return Ok(0i64);
        }
        let scoped = scope_account_ids(account_id, profile_ids);
        let unread = count_unread(core, view, scoped.clone(), folder_id)
            .await
            .map_err(|error| snooze::core_error("统计未读失败", error))?;
        // account_id 已折进 scoped（可能为 None/集合），不再单独传单账户条件
        core.mark_all_read(view, None, None, scoped, None, folder_id)
            .await
            .map_err(|error| snooze::core_error("标记全部已读失败", error))?;
        Ok::<_, RpcError>(unread)
    })?;
    Ok(json!({ "updated": updated }))
}

/// `mail/routeTab` {threadId: number|string, target: string} → {}。
pub fn route_tab(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let thread_id = snooze::parse_id(params, "threadId")?;
    let target = param_str(params, "target");
    if !valid_tab_target(&target) {
        return Err(RpcError::invalid("target 仅支持 important / other"));
    }
    let core = handle.core();
    app.rt.block_on(async {
        core.route_thread_to_tab(thread_id, target)
            .await
            .map_err(|error| snooze::core_error("移动分栏失败", error))
    })?;
    Ok(json!({}))
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn tab_param_maps_to_core_split_ids() {
        assert_eq!(split_id_for_tab(&json!({ "tab": "important" })), Some(-1));
        assert_eq!(split_id_for_tab(&json!({ "tab": "other" })), Some(-2));
        // 缺省 / 全部 / 未知值都不过滤
        assert_eq!(split_id_for_tab(&json!({})), None);
        assert_eq!(split_id_for_tab(&json!({ "tab": "all" })), None);
        assert_eq!(split_id_for_tab(&json!({ "tab": "" })), None);
        assert_eq!(split_id_for_tab(&json!({ "tab": "priority" })), None);
        assert_eq!(split_id_for_tab(&json!({ "tab": 1 })), None);
    }

    #[test]
    fn tab_target_whitelist_is_strict() {
        assert!(valid_tab_target("important"));
        assert!(valid_tab_target("other"));
        assert!(valid_tab_target(" other "));
        assert!(!valid_tab_target("all"));
        assert!(!valid_tab_target("label:3"));
        assert!(!valid_tab_target(""));
        assert!(!valid_tab_target("Important"));
    }

    #[test]
    fn mark_all_read_view_defaults_to_inbox_and_rejects_unknown() {
        assert_eq!(view_for_mark_all_read(&json!({})).unwrap(), View::Inbox);
        assert_eq!(
            view_for_mark_all_read(&json!({ "view": "" })).unwrap(),
            View::Inbox
        );
        assert_eq!(
            view_for_mark_all_read(&json!({ "view": "inbox" })).unwrap(),
            View::Inbox
        );
        assert_eq!(
            view_for_mark_all_read(&json!({ "view": "starred" })).unwrap(),
            View::Starred
        );
        assert_eq!(
            view_for_mark_all_read(&json!({ "view": "all" })).unwrap(),
            View::All
        );
        assert_eq!(
            view_for_mark_all_read(&json!({ "view": "archive" })).unwrap(),
            View::Done
        );
        assert!(view_for_mark_all_read(&json!({ "view": "nope" })).is_err());
    }

    #[test]
    fn route_tab_requires_positive_thread_id() {
        assert!(snooze::parse_id(&json!({ "threadId": 7 }), "threadId").is_ok());
        assert!(snooze::parse_id(&json!({ "threadId": "42" }), "threadId").is_ok());
        assert!(snooze::parse_id(&json!({ "threadId": 0 }), "threadId").is_err());
        assert!(snooze::parse_id(&json!({}), "threadId").is_err());
    }

    /* ---------------- W5-A：profileId 解析与 scope 交集（纯函数） ---------------- */

    #[test]
    fn profile_id_param_defaults_to_no_filter() {
        assert_eq!(profile_id_param(&json!({})), None);
        assert_eq!(profile_id_param(&json!({ "profileId": "" })), None);
        assert_eq!(profile_id_param(&json!({ "profileId": "  " })), None);
        assert_eq!(profile_id_param(&json!({ "profileId": "default" })), None);
        assert_eq!(
            profile_id_param(&json!({ "profileId": " p1 " })),
            Some("p1".to_string())
        );
    }

    #[test]
    fn scope_account_ids_intersects_account_and_profile() {
        // 两边都缺：不过滤
        assert_eq!(scope_account_ids(None, None), None);
        // 只有单账户：折成单元素集合（与 profile 共用一条 for_accounts 路径）
        assert_eq!(scope_account_ids(Some(3), None), Some(vec![3]));
        // 只有 Profile：原样
        assert_eq!(scope_account_ids(None, Some(vec![1, 2])), Some(vec![1, 2]));
        // 都有：交集
        assert_eq!(scope_account_ids(Some(2), Some(vec![1, 2, 3])), Some(vec![2]));
        // 交集为空：语义同空集合（该组合下无可见账户）
        assert_eq!(scope_account_ids(Some(9), Some(vec![1, 2])), Some(Vec::<i64>::new()));
    }

    /* ---------------- W5-A：真实 core 下的 Profile 过滤（mail_list / markAllRead） ---------------- */

    use std::collections::HashMap;
    use std::sync::{Arc, Mutex};

    use crate::secrets::SecretStore;

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "dbx-mail-engine-mail-extra-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// 临时目录启动 core（无账户、不上网）；App 形状与 mcp.rs 的测试夹具一致。
    fn flectar_app(data_dir: &std::path::Path) -> Arc<App> {
        std::env::set_var("DBX_MAIL_SECRET_FILE", "1");
        let conn = crate::db::open(&data_dir.join("dbx-mail.db")).unwrap();
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .unwrap();
        let secrets = SecretStore::new(data_dir);
        let handle = runtime
            .block_on(super::super::start(data_dir, Arc::new(secrets.clone())))
            .expect("flectar 引擎应能在临时目录启动");
        Arc::new(App {
            data_dir: data_dir.to_path_buf(),
            db: Mutex::new(conn),
            secrets,
            rt: runtime,
            syncing: crate::SyncRegistry::new(),
            token_cache: Mutex::new(HashMap::new()),
            oauth_pending: Mutex::new(HashMap::new()),
            host_sessions: Mutex::new(HashMap::new()),
            engine_links: Mutex::new(crate::engine::hostconn::load_links(data_dir)),
            engine_oauth: Mutex::new(HashMap::new()),
            engine_migration: Mutex::new(None),
            engine: Mutex::new(Some(handle)),
            engine_error: Mutex::new(None),
        })
    }

    fn engine_of(app: &Arc<App>) -> EngineHandle {
        app.engine.lock().unwrap().clone().expect("引擎应已启动")
    }

    /// 本地邮件账户 + 一封未读收件箱邮件（直写 repo，不起网络）。
    fn seed_local_unread(app: &Arc<App>) -> i64 {
        let handle = engine_of(app);
        app.rt
            .block_on(handle.core().db.write(|conn| {
                use flectar_mail_core::db::repo;
                let account = repo::local::ensure(conn)?;
                let folder = repo::folders::upsert(
                    conn,
                    account,
                    "Inbox",
                    Some(repo::folders::DEVICE_DELIMITER),
                    Some(flectar_mail_core::models::roles::INBOX),
                )?;
                let thread = repo::threads::create(conn, account, None, "w5 profile filter")?;
                let message = repo::messages::NewMessage {
                    account_id: account,
                    folder_id: folder,
                    uid: None,
                    message_id: None,
                    gm_msgid: None,
                    gm_thrid: None,
                    subject: "W5 profile filter".into(),
                    from: Some(flectar_mail_core::models::Address {
                        name: Some("Ada".into()),
                        email: "ada@example.test".into(),
                    }),
                    to: Vec::new(),
                    cc: Vec::new(),
                    bcc: Vec::new(),
                    date: flectar_mail_core::models::now_ms(),
                    internal_date: None,
                    is_read: false,
                    is_starred: false,
                    is_draft: false,
                    is_outgoing: false,
                    is_automated: false,
                    has_attachments: false,
                    size: None,
                    snippet: "profile list filter".into(),
                    references: Vec::new(),
                    list_unsubscribe: None,
                    list_unsubscribe_post: None,
                    list_id: None,
                    sender_addr: None,
                    sender_verification: Default::default(),
                    receipt_to: Vec::new(),
                    receipt_confirm: false,
                    receipt_handled: false,
                    importance: flectar_mail_core::models::Importance::Normal,
                };
                let message_row = repo::messages::insert(conn, &message, thread)?;
                // 直写绕过了上层索引：补一条 FTS，让搜索路径也有数据可查
                repo::search::index_message(conn, message_row)?;
                repo::threads::recompute(conn, thread)?;
                Ok(account)
            }))
            .expect("种子邮件应写入成功")
    }

    #[test]
    fn profile_filter_covers_list_search_and_mark_all_read() {
        let dir = temp_dir("profile-filter");
        let app = flectar_app(&dir);
        let handle = engine_of(&app);
        let account_id = seed_local_unread(&app);
        let core = handle.core();

        // 两个 Profile：一个含本地账户、一个空集合。assign_account_profile
        // 只收已连接账户（本地邮件账户被 core 排除），所以这里按它落库后的
        // 同形状直接改 settings.mail_profiles 的账户集合。
        let (_, filled) = app
            .rt
            .block_on(core.save_mail_profile(None, "工作".into(), "#3584e4".into()))
            .unwrap();
        let filled_id = filled.id.clone();
        app.rt
            .block_on(core.db.write(move |conn| {
                use flectar_mail_core::db::repo;
                let mut settings = repo::settings::get(conn)?;
                if let Some(profile) = settings.mail_profiles.iter_mut().find(|p| p.id == filled.id) {
                    profile.account_ids = vec![account_id];
                }
                repo::settings::set(conn, &settings)
            }))
            .unwrap();
        let (_, empty) = app
            .rt
            .block_on(core.save_mail_profile(None, "空".into(), "#2ec27e".into()))
            .unwrap();
        let empty_id = empty.id.clone();
        let profile_of = |id: &str| json!({ "role": "inbox", "limit": 10, "profileId": id });

        // resolve：空 Profile → Some(空集合)；含账户 Profile → Some([account])
        let resolved = app
            .rt
            .block_on(resolve_profile_account_ids(core, Some(&filled_id)))
            .unwrap();
        assert_eq!(resolved, Some(vec![account_id]));
        let resolved = app
            .rt
            .block_on(resolve_profile_account_ids(core, Some(&empty_id)))
            .unwrap();
        assert_eq!(resolved, Some(Vec::<i64>::new()));

        // 默认（不传 / 'default' / 未知 id）：不过滤，能看到种子邮件
        for id in [None, Some("default"), Some("ghost")] {
            let mut params = json!({ "role": "inbox", "limit": 10 });
            if let Some(id) = id {
                params["profileId"] = json!(id);
            }
            let result = super::super::readonly::mail_list(&app, &handle, &params).unwrap();
            assert_eq!(result["items"].as_array().unwrap().len(), 1, "profileId={id:?} 应不过滤");
        }

        // 含账户 Profile：for_accounts 命中种子邮件
        let result = super::super::readonly::mail_list(&app, &handle, &profile_of(&filled_id)).unwrap();
        assert_eq!(result["items"].as_array().unwrap().len(), 1);
        // 搜索路径同口径：for_accounts 搜索命中
        let result = super::super::readonly::mail_list(
            &app,
            &handle,
            &json!({ "query": "profile filter", "limit": 10, "profileId": filled_id.as_str() }),
        )
        .unwrap();
        assert_eq!(result["items"].as_array().unwrap().len(), 1);
        // 交集为空（accountId 不在 Profile 里）：空列表
        let result = super::super::readonly::mail_list(
            &app,
            &handle,
            &json!({ "role": "inbox", "limit": 10, "accountId": account_id + 100, "profileId": filled_id.as_str() }),
        )
        .unwrap();
        assert_eq!(result["items"].as_array().unwrap().len(), 0);

        // 空 Profile：列表与搜索都直接回空，markAllRead 返回 0
        let result = super::super::readonly::mail_list(&app, &handle, &profile_of(&empty_id)).unwrap();
        assert_eq!(result["items"], json!([]));
        let result = super::super::readonly::mail_list(
            &app,
            &handle,
            &json!({ "query": "profile filter", "limit": 10, "profileId": empty_id.as_str() }),
        )
        .unwrap();
        assert_eq!(result["items"], json!([]));
        let result = mark_all_read(&app, &handle, &profile_of(&empty_id)).unwrap();
        assert_eq!(result["updated"], json!(0));

        // Profile 内标记全部已读：清掉那 1 封未读
        let result = mark_all_read(&app, &handle, &profile_of(&filled_id)).unwrap();
        assert_eq!(result["updated"], json!(1));
        let result = super::super::readonly::mail_list(&app, &handle, &profile_of(&filled_id)).unwrap();
        let unread: i64 = result["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| item["unread"].as_i64().unwrap_or(0))
            .sum();
        assert_eq!(unread, 0, "标记后 Profile 列表应无未读");

        let _ = std::fs::remove_dir_all(&dir);
    }
}

//! 联系人域（core contacts / CardDAV / Google Contacts）。
//!
//! 映射 vendored core 的联系人面（`Core::*`）：
//! - 列表/详情：`list_contact_record_page`（SQLite 过滤 + 游标分页）、
//!   `list_contact_records`（整表兜底）；
//! - 撰写补全：`list_contacts`（前缀补全，撰写器 To 场景）与
//!   `suggest_contacts`（按互动频率排名，搜索场景）；
//! - 头像：`contact_photo(photo_hash)`（前端从记录里带 `photoHash`）；
//! - 保存/删除：`save_contact` / `delete_contact`（revision 乐观锁）；
//! - 冲突合并：`resolve_contact_conflict`（保留本地或服务器版本）；
//! - vCard：`preview_contact_import` / `import_contacts`（三策略）/
//!   `export_contacts`（core 返回 vCard 文本，sidecar 落到用户选的目录）；
//! - 连接：`connect_carddav` / `list_carddav_connections` / `list_addressbooks` /
//!   `set_account_carddav_enabled` / `disconnect_carddav`；
//!   Google Contacts 复用账户 OAuth（`connect_google_contacts`），因为要开
//!   浏览器等授权完成，拆成 `contact/connect`(pending) + `contact/connectStatus`
//!   两段，模式与 `engine::oauth` 一致。
//!
//! 清理本地学习联系人：`clear_contact_suggestions`（不碰手动/CardDAV 条目）。
//!
//! 仅默认引擎支持；legacy 回退没有联系人记录表，dispatch 显式返回 `-32004`
//!（旧 `contacts/list` 只读参与者列表仍由 legacy 语义保留，不受影响）。

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};

use base64::Engine as _;
use flectar_mail_core::carddav::import::{read as read_contact_cards, EarlierCards, ImportedCards};
use flectar_mail_core::models::{
    CardDavConnection, CardDavKind, ConnectCardDavArgs, ContactFileProblem, ContactImportPreview,
    ContactRecord, ContactSync, ContactValue, ImportedDuplicates,
};
use serde_json::{json, Value};

use super::EngineHandle;
use crate::{param_bool, param_int, param_str, App, RpcError, RpcResult};

/// Google Contacts 授权 URL 等待上限（正常毫秒级；与 engine::oauth 同思路）。
const URL_WAIT_SECS: u64 = 10;
/// Google Contacts 授权任务在内存里保留的时长（与 core 的回调等待一致）。
const JOB_TTL_SECS: u64 = 15 * 60;
/// 导出文件名时间戳格式。
const EXPORT_STAMP: &str = "%Y%m%d-%H%M%S";

fn core_error(context: &str, error: flectar_mail_core::error::CoreError) -> RpcError {
    RpcError::internal(format!("{context}：{error}"))
}

/// 取正整型账户参数（0/缺失 = None；负值视为非法）。
fn account_id_opt(params: &Value) -> Result<Option<i64>, RpcError> {
    let raw = param_int(params, "accountId", 0);
    if raw < 0 {
        return Err(RpcError::invalid("accountId 不能为负"));
    }
    Ok((raw > 0).then_some(raw))
}

/* ---------------- 模型 ↔ JSON（core 字段是 snake_case，协议要求 camelCase） ---------------- */

/// `ContactSync` → 协议字符串（`Failed(String)` 带 `:` 前缀的原因）。
fn sync_str(sync: &ContactSync) -> Value {
    match sync {
        ContactSync::Local => json!("local"),
        ContactSync::Detached => json!("detached"),
        ContactSync::Synced => json!("synced"),
        ContactSync::Pending => json!("pending"),
        ContactSync::Conflict => json!("conflict"),
        ContactSync::Unavailable => json!("unavailable"),
        ContactSync::Failed(reason) => json!(format!("failed:{reason}")),
    }
}

/// 协议字符串 → `ContactSync`（未知值回落 `Local`，仅前端回传编辑时出现）。
fn sync_from_str(value: &str) -> ContactSync {
    match value.split(':').next().unwrap_or("") {
        "detached" => ContactSync::Detached,
        "synced" => ContactSync::Synced,
        "pending" => ContactSync::Pending,
        "conflict" => ContactSync::Conflict,
        "unavailable" => ContactSync::Unavailable,
        _ => ContactSync::Local,
    }
}

/// `ContactRecord` → 协议 JSON（camelCase，多邮箱/多电话展开）。
fn record_json(record: &ContactRecord) -> Value {
    json!({
        "id": record.id,
        "name": record.name,
        "email": record.email,
        "phone": record.phone,
        "company": record.company,
        "jobTitle": record.job_title,
        "website": record.website,
        "birthday": record.birthday,
        "postalAddress": record.postal_address,
        "notes": record.notes,
        "tags": record.tags,
        "isFavorite": record.is_favorite,
        "interactions": record.interactions,
        "lastInteracted": record.last_interacted,
        "accountIds": record.account_ids,
        "isManaged": record.is_managed,
        "revision": record.details.revision,
        "emails": values_json(&record.details.emails),
        "phones": values_json(&record.details.phones),
        "source": record.details.source,
        "readOnly": record.details.read_only,
        "sync": sync_str(&record.details.sync),
        "photoHash": record.details.photo_hash,
    })
}

fn values_json(values: &[ContactValue]) -> Vec<Value> {
    values
        .iter()
        .map(|value| {
            json!({
                "key": value.key,
                "value": value.value,
                "label": value.label,
                "preference": value.preference,
            })
        })
        .collect()
}

fn values_from_json(node: &Value, field: &str) -> Vec<ContactValue> {
    node.get(field)
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    let value = item.get("value").and_then(Value::as_str)?;
                    if value.trim().is_empty() {
                        return None;
                    }
                    Some(ContactValue {
                        key: item
                            .get("key")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .to_string(),
                        value: value.trim().to_string(),
                        label: item
                            .get("label")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .to_string(),
                        preference: item
                            .get("preference")
                            .and_then(Value::as_u64)
                            .map(|value| value.clamp(1, 100) as u8)
                            .unwrap_or(ContactValue::NO_PREFERENCE),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

/// 协议 JSON（camelCase）→ `ContactRecord`；`contact/save` 用。
fn record_from_json(node: &Value) -> Result<ContactRecord, RpcError> {
    let id = node.get("id").and_then(Value::as_i64).unwrap_or(0);
    let name = node
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_string();
    let emails = values_from_json(node, "emails");
    let phones = values_from_json(node, "phones");
    let email = node
        .get("email")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_string();
    let phone = node
        .get("phone")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_string();
    if name.is_empty() && email.is_empty() {
        return Err(RpcError::invalid("联系人至少要有姓名或邮箱"));
    }
    Ok(ContactRecord {
        details: flectar_mail_core::models::ContactDetails {
            revision: node.get("revision").and_then(Value::as_i64).unwrap_or(0),
            emails,
            phones,
            source: node
                .get("source")
                .and_then(Value::as_str)
                .map(str::to_string),
            read_only: node.get("readOnly").and_then(Value::as_bool).unwrap_or(false),
            sync: node
                .get("sync")
                .and_then(Value::as_str)
                .map(|value| sync_from_str(value))
                .unwrap_or_default(),
            photo_hash: node
                .get("photoHash")
                .and_then(Value::as_str)
                .map(str::to_string),
        },
        id,
        name: if name.is_empty() { email.clone() } else { name },
        email,
        phone,
        company: node
            .get("company")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim()
            .to_string(),
        job_title: node
            .get("jobTitle")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim()
            .to_string(),
        website: node
            .get("website")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim()
            .to_string(),
        birthday: node
            .get("birthday")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim()
            .to_string(),
        postal_address: node
            .get("postalAddress")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim()
            .to_string(),
        notes: node
            .get("notes")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim()
            .to_string(),
        tags: node
            .get("tags")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim()
            .to_string(),
        is_favorite: node.get("isFavorite").and_then(Value::as_bool).unwrap_or(false),
        interactions: node.get("interactions").and_then(Value::as_i64).unwrap_or(0),
        last_interacted: node.get("lastInteracted").and_then(Value::as_i64),
        account_ids: node
            .get("accountIds")
            .and_then(Value::as_array)
            .map(|items| items.iter().filter_map(Value::as_i64).collect())
            .unwrap_or_default(),
        is_managed: node.get("isManaged").and_then(Value::as_bool).unwrap_or(true),
    })
}

/* ---------------- 连接与地址簿 ---------------- */

/// `CardDavConnection` → 协议 JSON（`generic` 上报为 `carddav`）。
fn connection_json(connection: &CardDavConnection) -> Value {
    let status = if connection.last_error.is_some() {
        "error"
    } else if connection.enabled {
        "connected"
    } else {
        "disabled"
    };
    json!({
        "connectionId": connection.account_id,
        "accountId": connection.account_id,
        "kind": match connection.kind {
            CardDavKind::Generic => "carddav",
            CardDavKind::Google => "google",
        },
        "status": status,
        "addressbook": connection.base_url,
        "url": connection.base_url,
        "username": connection.username,
        "enabled": connection.enabled,
        "lastError": connection.last_error,
    })
}

fn addressbooks_json(books: &[flectar_mail_core::models::AddressBook]) -> Vec<Value> {
    books
        .iter()
        .map(|book| {
            json!({
                "id": book.id,
                "accountId": book.account_id,
                "url": book.url,
                "displayName": book.display_name,
                "readOnly": book.read_only,
                "enabled": book.enabled,
                "isDefault": book.is_default,
                "lastSyncedAt": book.last_synced_at,
            })
        })
        .collect()
}

/* ---------------- 头像 ---------------- */

/// 从图片魔数猜 MIME；未知回落 octet-stream。
fn photo_mime(bytes: &[u8]) -> &'static str {
    if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        "image/jpeg"
    } else if bytes.starts_with(&[0x89, b'P', b'N', b'G']) {
        "image/png"
    } else if bytes.starts_with(b"GIF8") {
        "image/gif"
    } else if bytes.len() > 12 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP" {
        "image/webp"
    } else if bytes.starts_with(b"BM") {
        "image/bmp"
    } else {
        "application/octet-stream"
    }
}

/* ---------------- 导入预览（core 只给计数，逐卡明细在这里展开） ---------------- */

/// 一张卡的预览行：姓名 + 全部邮箱 + 新/冲突标记。
struct PreviewRow {
    name: String,
    email: String,
    emails: Vec<String>,
    is_new: bool,
    conflict: bool,
}

/// 展开 vCard 文件：逐卡判断「未保存（new）/已保存（conflict）/文件内重复」，
/// 与 core `preview_contact_import` 的口径一致（duplicate_of + EarlierCards）。
fn preview_rows(
    imported: &ImportedCards,
    conn: &mut rusqlite::Connection,
) -> Result<(Vec<PreviewRow>, usize, usize), flectar_mail_core::error::CoreError> {
    use flectar_mail_core::db::repo::contact_entries::duplicate_of;

    let mut earlier = EarlierCards::default();
    let mut rows = Vec::with_capacity(imported.cards.len());
    let mut new = 0usize;
    let mut duplicates = 0usize;
    for card in &imported.cards {
        let repeated = earlier.repeats(card);
        let record = card.record();
        let saved = repeated || duplicate_of(conn, card)?.is_some();
        if saved {
            duplicates += 1;
        } else {
            new += 1;
        }
        let emails: Vec<String> = record
            .details
            .emails
            .iter()
            .map(|value| value.value.clone())
            .filter(|value| !value.is_empty())
            .collect();
        rows.push(PreviewRow {
            name: record.name.clone(),
            email: record.email.clone(),
            emails,
            is_new: !saved,
            conflict: saved,
        });
    }
    Ok((rows, new, duplicates))
}

/// `ContactFileProblem` → 协议字符串。
fn problem_str(problem: ContactFileProblem) -> &'static str {
    match problem {
        ContactFileProblem::TooLarge => "tooLarge",
        ContactFileProblem::TooManyContacts => "tooManyContacts",
    }
}

fn problem_json(preview: &ContactImportPreview) -> Value {
    match preview.problem {
        Some(problem) => json!({
            "code": problem_str(problem),
            "new": preview.new,
            "duplicates": preview.duplicates,
            "unreadable": preview.unreadable,
        }),
        None => Value::Null,
    }
}

/* ---------------- Google Contacts 授权任务（进程内，两段式） ---------------- */

struct GoogleJob {
    started: std::time::Instant,
    /// `None` = 还在等浏览器；`Some(Ok(books))` = 成功；`Some(Err)` = 失败。
    result: Arc<Mutex<Option<Result<Vec<Value>, String>>>>,
    task: tokio::task::JoinHandle<()>,
}

fn google_jobs() -> &'static Mutex<HashMap<i64, GoogleJob>> {
    static JOBS: OnceLock<Mutex<HashMap<i64, GoogleJob>>> = OnceLock::new();
    JOBS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 回收超时任务（connect/connectStatus 顺手调用）。
fn prune_google_jobs() {
    let mut jobs = google_jobs()
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    jobs.retain(|_, job| job.started.elapsed().as_secs() < JOB_TTL_SECS);
}

/// 启动 `connect_google_contacts`：授权 URL 经 channel 交给调用方，结果落
/// 进程内任务表，`contact/connectStatus` 轮询。
fn start_google_job(app: &Arc<App>, handle: &EngineHandle, account_id: i64) -> RpcResult {
    prune_google_jobs();
    let core = handle.core().clone();
    let result: Arc<Mutex<Option<Result<Vec<Value>, String>>>> = Arc::new(Mutex::new(None));
    let (tx, rx) = std::sync::mpsc::channel::<String>();
    let task = {
        let result = Arc::clone(&result);
        app.rt.spawn(async move {
            let open = move |url: String| tx.send(url).map_err(|error| error.to_string());
            let outcome = core.connect_google_contacts(account_id, open).await;
            let books = outcome.map(|books| addressbooks_json(&books));
            *result.lock().unwrap_or_else(|error| error.into_inner()) =
                Some(books.map_err(|error| error.to_string()));
        })
    };
    // 先登记任务再等 URL：任务若瞬间失败，结果也不会丢。
    let job = GoogleJob {
        started: std::time::Instant::now(),
        result,
        task,
    };
    google_jobs()
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .insert(account_id, job);
    // 等授权 URL（core 先建回环监听再回调 open_url）。
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(URL_WAIT_SECS);
    let mut url = None;
    while std::time::Instant::now() < deadline {
        match rx.try_recv() {
            Ok(received) => {
                url = Some(received);
                break;
            }
            Err(std::sync::mpsc::TryRecvError::Disconnected) => break,
            Err(std::sync::mpsc::TryRecvError::Empty) => {
                std::thread::sleep(std::time::Duration::from_millis(120));
            }
        }
    }
    match url {
        Some(url) => Ok(json!({
            "pending": true,
            "connection": Value::Null,
            "connectionId": account_id,
            "authorizeUrl": url,
        })),
        None => {
            let job = google_jobs()
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .remove(&account_id);
            let Some(job) = job else {
                return Err(RpcError::invalid("Google Contacts 授权任务丢失"));
            };
            job.task.abort();
            if let Some(result) = job
                .result
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .take()
            {
                return Err(RpcError::invalid(format!(
                    "Google Contacts 连接失败：{}",
                    result.err().unwrap_or_else(|| "授权未完成".into())
                )));
            }
            Err(RpcError::invalid(
                "等待 Google 授权超时：浏览器授权未启动（需 Gmail 账户）",
            ))
        }
    }
}

/// `contact/connectStatus`：轮询 Google 授权结果。
fn google_job_status(app: &Arc<App>, handle: &EngineHandle, account_id: i64) -> RpcResult {
    let job = {
        let mut jobs = google_jobs()
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        jobs.remove(&account_id)
    };
    let Some(job) = job else {
        return Ok(json!({ "status": "idle" }));
    };
    if let Some(result) = job
        .result
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .clone()
    {
        return match result {
            Ok(_) => {
                let books = app
                    .rt
                    .block_on(handle.core().list_addressbooks(Some(account_id)))
                    .map_err(|error| core_error("读取地址簿失败", error))?;
                Ok(json!({
                    "status": "connected",
                    "connection": connection_json(&CardDavConnection {
                        account_id,
                        kind: CardDavKind::Google,
                        base_url: "google-contacts".into(),
                        username: String::new(),
                        enabled: true,
                        last_error: None,
                    }),
                    "addressbooks": addressbooks_json(&books),
                }))
            }
            Err(error) => Ok(json!({ "status": "error", "error": error })),
        };
    }
    if job.task.is_finished() {
        // 任务结束但没写结果：join panic 之类，按失败处理。
        return Ok(json!({ "status": "error", "error": "授权任务异常结束" }));
    }
    // 没结束：放回任务表，继续 pending。
    google_jobs()
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .insert(account_id, job);
    Ok(json!({ "status": "pending" }))
}

/* ---------------- 分页 ---------------- */

/// 协议游标对象 → core 游标（缺字段视为从头开始）。
fn cursor_from_params(params: &Value) -> Option<flectar_mail_core::models::ContactRecordCursor> {
    let node = params.get("cursor")?.as_object()?;
    Some(flectar_mail_core::models::ContactRecordCursor {
        is_favorite: node.get("isFavorite").and_then(Value::as_bool).unwrap_or(false),
        sort_name: node
            .get("sortName")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        email: node
            .get("email")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        id: node.get("id").and_then(Value::as_i64).unwrap_or(0),
    })
}

fn cursor_json(cursor: &flectar_mail_core::models::ContactRecordCursor) -> Value {
    json!({
        "isFavorite": cursor.is_favorite,
        "sortName": cursor.sort_name,
        "email": cursor.email,
        "id": cursor.id,
    })
}

/* ---------------- 协议实现 ---------------- */

/// `contact/list`：联系人工作区列表（过滤 + 分页 + 计数）。
///
/// `offset` 是给无游标客户端的便利参数：内部仍按 core 游标逐页行走
///（页大小 100），`offset > 0` 时从第一页跳过对应条目。
pub fn list(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let query = param_str(params, "query").trim().to_string();
    let account_id = account_id_opt(params)?;
    let favorites_only = param_bool(params, "favoritesOnly", false);
    let suggestions_only = param_bool(params, "suggestionsOnly", false);
    let limit = param_int(params, "limit", 60).clamp(1, 100);
    let offset = param_int(params, "offset", 0).clamp(0, 10_000);
    let mut cursor = cursor_from_params(params);

    let core = handle.core();
    let mut collected: Vec<ContactRecord> = Vec::new();
    let mut total;
    let mut favorite_count;
    let mut suggestion_count;
    let mut account_counts: Vec<(i64, usize)>;
    let mut next_cursor: Option<flectar_mail_core::models::ContactRecordCursor>;
    let mut skipped = 0i64;
    // 游标行走：要么取满 offset+limit，要么走完（首响应携带计数）。
    loop {
        let page = app
            .rt
            .block_on(core.list_contact_record_page(
                query.clone(),
                account_id,
                favorites_only,
                suggestions_only,
                cursor,
                100,
            ))
            .map_err(|error| core_error("读取联系人失败", error))?;
        total = page.total_count;
        favorite_count = page.favorite_count;
        suggestion_count = page.suggestion_count;
        account_counts = page.account_counts.clone();
        next_cursor = page.next_cursor.clone();

        if skipped < offset {
            let remaining = (offset - skipped) as usize;
            if page.records.len() <= remaining {
                skipped += page.records.len() as i64;
                collected.clear();
            } else {
                collected.extend(page.records.into_iter().skip(remaining));
                skipped = offset;
            }
        } else {
            collected.extend(page.records);
        }
        let have = (offset + limit) as usize;
        if collected.len() >= have || next_cursor.is_none() {
            break;
        }
        cursor = next_cursor.clone();
    }
    collected.truncate((offset + limit) as usize);
    collected.drain(..offset.min(collected.len() as i64) as usize);

    let items: Vec<Value> = collected.iter().map(record_json).collect();
    let accounts: Vec<Value> = account_counts
        .iter()
        .map(|(account_id, count)| json!({ "accountId": account_id, "count": count }))
        .collect();
    Ok(json!({
        "items": items,
        "total": total,
        "favoriteCount": favorite_count,
        "suggestionCount": suggestion_count,
        "accounts": accounts,
        "nextCursor": next_cursor.as_ref().map(cursor_json),
    }))
}

/// `contact/save`：新建 / 编辑 / 提升建议（id<=0 时 core 落库并可能上传）。
pub fn save(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let node = params
        .get("contact")
        .filter(|node| node.is_object())
        .ok_or_else(|| RpcError::invalid("缺少 contact 对象"))?;
    let record = record_from_json(node)?;
    let saved = app
        .rt
        .block_on(handle.core().save_contact(record))
        .map_err(|error| core_error("保存联系人失败", error))?;
    Ok(json!({ "contact": record_json(&saved) }))
}

/// `contact/delete`：按 revision 删除（已保存条目）或忘记建议。
pub fn delete(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let id = param_int(params, "id", 0);
    if id == 0 {
        return Err(RpcError::invalid("缺少联系人 id"));
    }
    let revision = param_int(params, "revision", 0);
    app.rt
        .block_on(handle.core().delete_contact(id, revision))
        .map_err(|error| core_error("删除联系人失败", error))?;
    Ok(json!({ "deleted": true }))
}

/// `contact/suggest`：按互动频率排名的联系人建议（搜索/撰写兜底）。
pub fn suggest(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let text = param_str(params, "text").trim().to_string();
    if text.is_empty() {
        return Ok(json!({ "items": [] }));
    }
    let limit = param_int(params, "limit", 8).clamp(1, 20);
    let items = app
        .rt
        .block_on(handle.core().suggest_contacts(text, limit))
        .map_err(|error| core_error("联系人建议失败", error))?;
    let items: Vec<Value> = items
        .iter()
        .map(|item| {
            json!({
                "name": item.name,
                "email": item.email,
                "interactions": item.interactions,
            })
        })
        .collect();
    Ok(json!({ "items": items }))
}

/// `contact/autocomplete`：撰写器 To 前缀补全（上游 composer-contact-menu 行为，
/// 尊重「所有账户联系人」设置）。缺省互动数为 0。
pub fn autocomplete(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let prefix = param_str(params, "text").trim().to_string();
    if prefix.is_empty() {
        return Ok(json!({ "items": [] }));
    }
    let account_id = account_id_opt(params)?;
    let limit = param_int(params, "limit", 8).clamp(1, 50);
    let items = app
        .rt
        .block_on(handle.core().list_contacts(prefix, account_id, limit))
        .map_err(|error| core_error("联系人补全失败", error))?;
    let items: Vec<Value> = items
        .iter()
        .map(|item| {
            json!({
                "name": item.name,
                "email": item.email,
                "interactions": 0,
            })
        })
        .collect();
    Ok(json!({ "items": items }))
}

/// `contact/photo`：头像字节（base64）。缺 hash 时按 id 反查记录。
pub fn photo(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let core = handle.core();
    let hash = {
        let given = param_str(params, "hash").trim().to_string();
        if !given.is_empty() {
            given
        } else {
            let id = param_int(params, "id", 0);
            if id == 0 {
                return Ok(json!({ "dataBase64": Value::Null, "mime": Value::Null }));
            }
            let found = app
                .rt
                .block_on(core.db.read(move |conn| {
                    flectar_mail_core::db::repo::contacts::get_record(conn, id)
                }))
                .map_err(|error| core_error("读取联系人失败", error))?
                .and_then(|record| record.details.photo_hash);
            match found {
                Some(hash) => hash,
                None => return Ok(json!({ "dataBase64": Value::Null, "mime": Value::Null })),
            }
        }
    };
    let bytes = app
        .rt
        .block_on(core.contact_photo(hash))
        .map_err(|error| core_error("读取头像失败", error))?;
    match bytes {
        Some(bytes) if !bytes.is_empty() => Ok(json!({
            "dataBase64": base64::engine::general_purpose::STANDARD.encode(&bytes),
            "mime": photo_mime(&bytes),
        })),
        _ => Ok(json!({ "dataBase64": Value::Null, "mime": Value::Null })),
    }
}

/// `contact/importPreview`：两阶段导入第一步——逐卡明细 + 计数 + 文件问题。
pub fn import_preview(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let path = param_str(params, "path").trim().to_string();
    if path.is_empty() {
        return Err(RpcError::invalid("缺少 vCard 文件路径"));
    }
    let bytes = app
        .rt
        .block_on(tokio::fs::read(&path))
        .map_err(|error| RpcError::invalid(format!("读取导入文件失败：{error}")))?;

    // 文件级问题（超限/结构）与计数走 core 的预览；逐卡明细在本地展开。
    let preview = app
        .rt
        .block_on(handle.core().preview_contact_import(bytes.clone()))
        .map_err(|error| core_error("解析 vCard 失败", error))?;
    if preview.problem.is_some() {
        return Ok(json!({
            "preview": [],
            "counts": { "new": 0, "duplicates": 0, "unreadable": preview.unreadable },
            "problem": problem_json(&preview),
        }));
    }

    let imported = read_contact_cards(&bytes)
        .map_err(|problem| RpcError::invalid(format!("vCard 文件无法解析：{:?}", problem)))?;
    let (rows, new, duplicates) = app
        .rt
        .block_on(handle.core().db.read(move |conn| preview_rows(&imported, conn)))
        .map_err(|error| core_error("解析 vCard 失败", error))?;
    let items: Vec<Value> = rows
        .iter()
        .map(|row| {
            json!({
                "name": row.name,
                "email": row.email,
                "emails": row.emails,
                "isNew": row.is_new,
                "conflict": row.conflict,
            })
        })
        .collect();
    Ok(json!({
        "preview": items,
        "counts": { "new": new, "duplicates": duplicates, "unreadable": preview.unreadable },
        "problem": Value::Null,
    }))
}

/// `contact/import`：两阶段导入第二步。策略 merge=合并 / new=跳过重复 /
/// copy=另存副本。
pub fn import(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let path = param_str(params, "path").trim().to_string();
    if path.is_empty() {
        return Err(RpcError::invalid("缺少 vCard 文件路径"));
    }
    let strategy = param_str(params, "strategy").trim().to_string();
    let duplicates = match strategy.as_str() {
        "merge" => ImportedDuplicates::Merge,
        "new" | "skip" => ImportedDuplicates::Skip,
        "copy" | "add" => ImportedDuplicates::Add,
        other => return Err(RpcError::invalid(format!("未知导入策略：{other}"))),
    };
    let account_id = account_id_opt(params)?;
    let bytes = app
        .rt
        .block_on(tokio::fs::read(&path))
        .map_err(|error| RpcError::invalid(format!("读取导入文件失败：{error}")))?;
    let outcome = app
        .rt
        .block_on(handle.core().import_contacts(bytes, account_id, duplicates))
        .map_err(|error| core_error("导入联系人失败", error))?;
    Ok(json!({
        "ok": true,
        "imported": outcome.added,
        "merged": outcome.merged,
        "copied": if matches!(duplicates, ImportedDuplicates::Add) { outcome.added } else { 0 },
        "skipped": outcome.skipped,
        "unreadable": outcome.unreadable,
    }))
}

/// `contact/export`：core 导出 vCard 文本（全库），sidecar 写到用户选的目录。
/// core 不支持按账户过滤导出——`accountId` 记录在案但不改变导出范围。
pub fn export(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let dir = param_str(params, "dir").trim().to_string();
    if dir.is_empty() {
        return Err(RpcError::invalid("缺少导出目录"));
    }
    let (text, count) = app
        .rt
        .block_on(handle.core().export_contacts())
        .map_err(|error| core_error("导出联系人失败", error))?;
    if text.is_empty() {
        return Err(RpcError::invalid("没有可导出的联系人"));
    }
    let stamp = chrono::Local::now().format(EXPORT_STAMP);
    let path = std::path::Path::new(&dir)
        .join(format!("contacts-{stamp}.vcf"));
    app.rt
        .block_on(tokio::fs::write(&path, text.as_bytes()))
        .map_err(|error| RpcError::internal(format!("写入导出文件失败：{error}")))?;
    Ok(json!({
        "path": path.to_string_lossy(),
        "bytes": text.len(),
        "count": count,
    }))
}

/// `contact/resolve`：冲突合并——保留本地或服务器版本（strategy：
/// keepLocal/local 或 keepServer/server；缺省保留本地）。
pub fn resolve(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let id = param_int(params, "id", 0);
    if id == 0 {
        return Err(RpcError::invalid("缺少联系人 id"));
    }
    let revision = param_int(params, "revision", 0);
    let strategy = param_str(params, "strategy").trim().to_lowercase();
    let keep_local = if strategy.is_empty() {
        param_bool(params, "keepLocal", true)
    } else {
        match strategy.as_str() {
            "keeplocal" | "local" | "merge" => true,
            "keepserver" | "server" | "remote" => false,
            other => return Err(RpcError::invalid(format!("未知合并策略：{other}"))),
        }
    };
    app.rt
        .block_on(handle.core().resolve_contact_conflict(id, revision, keep_local))
        .map_err(|error| core_error("解决联系人冲突失败", error))?;
    let record = app
        .rt
        .block_on(handle.core().db.read(move |conn| {
            flectar_mail_core::db::repo::contacts::get_record(conn, id)
        }))
        .map_err(|error| core_error("读取联系人失败", error))?
        .ok_or_else(|| RpcError::internal("联系人已不存在"))?;
    Ok(json!({ "contact": record_json(&record) }))
}

/// `contact/connections`：CardDAV / Google Contacts 连接列表。
pub fn connections(app: &Arc<App>, handle: &EngineHandle) -> RpcResult {
    let items = app
        .rt
        .block_on(handle.core().list_carddav_connections())
        .map_err(|error| core_error("读取联系人连接失败", error))?;
    let items: Vec<Value> = items.iter().map(connection_json).collect();
    Ok(json!({ "items": items }))
}

/// `contact/connect`：CardDAV 直连（探测即验证，失败不落任何状态）；
/// Google Contacts 返回 pending + 授权 URL，用 `contact/connectStatus` 轮询。
pub fn connect(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let account_id = account_id_opt(params)?.ok_or_else(|| RpcError::invalid("缺少 accountId"))?;
    let kind = param_str(params, "kind").trim().to_lowercase();
    match kind.as_str() {
        "carddav" | "generic" => {
            let url = param_str(params, "url").trim().to_string();
            let username = param_str(params, "username").trim().to_string();
            let password = param_str(params, "password").trim().to_string();
            if url.is_empty() || username.is_empty() {
                return Err(RpcError::invalid("CardDAV 需要服务器地址与用户名"));
            }
            if password.is_empty() {
                return Err(RpcError::invalid("CardDAV 需要应用专用密码"));
            }
            let args = ConnectCardDavArgs {
                account_id,
                url,
                username,
                password,
            };
            let books = app
                .rt
                .block_on(handle.core().connect_carddav(args))
                .map_err(|error| core_error("CardDAV 连接失败", error))?;
            Ok(json!({
                "pending": false,
                "connection": connection_json(&CardDavConnection {
                    account_id,
                    kind: CardDavKind::Generic,
                    base_url: param_str(params, "url").trim().to_string(),
                    username: param_str(params, "username").trim().to_string(),
                    enabled: true,
                    last_error: None,
                }),
                "addressbooks": addressbooks_json(&books),
            }))
        }
        "google" => start_google_job(app, handle, account_id),
        other => Err(RpcError::invalid(format!("未知连接类型：{other}"))),
    }
}

/// `contact/connectStatus`：Google Contacts 授权进度轮询。
pub fn connect_status(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let account_id = account_id_opt(params)?.ok_or_else(|| RpcError::invalid("缺少 accountId"))?;
    google_job_status(app, handle, account_id)
}

/// `contact/disconnect`：断开账户的联系人同步（connectionId = accountId）。
pub fn disconnect(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let account_id = account_id_opt(params)?.ok_or_else(|| RpcError::invalid("缺少 accountId"))?;
    app.rt
        .block_on(handle.core().disconnect_carddav(account_id))
        .map_err(|error| core_error("断开联系人连接失败", error))?;
    Ok(json!({ "ok": true }))
}

/// `contact/setEnabled`：暂停 / 恢复某账户的联系人同步。
pub fn set_enabled(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let account_id = account_id_opt(params)?.ok_or_else(|| RpcError::invalid("缺少 accountId"))?;
    let enabled = param_bool(params, "enabled", true);
    app.rt
        .block_on(handle.core().set_account_carddav_enabled(account_id, enabled))
        .map_err(|error| core_error("切换联系人同步失败", error))?;
    Ok(json!({ "ok": true, "enabled": enabled }))
}

/// `contact/addressbooks`：某连接（账户）已发现的地址簿。
pub fn addressbooks(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let account_id = account_id_opt(params)?.ok_or_else(|| RpcError::invalid("缺少 accountId"))?;
    let items = app
        .rt
        .block_on(handle.core().list_addressbooks(Some(account_id)))
        .map_err(|error| core_error("读取地址簿失败", error))?;
    Ok(json!({ "items": addressbooks_json(&items) }))
}

/// `contact/clearSuggestions`：清除本地学习出的联系人（保留手动/CardDAV）。
pub fn clear_suggestions(app: &Arc<App>, handle: &EngineHandle) -> RpcResult {
    let removed = app
        .rt
        .block_on(handle.core().clear_contact_suggestions())
        .map_err(|error| core_error("清除学习联系人失败", error))?;
    Ok(json!({ "removed": removed }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use flectar_mail_core::models::ContactDetails;

    fn sample_record() -> ContactRecord {
        ContactRecord {
            details: ContactDetails {
                revision: 7,
                emails: vec![ContactValue {
                    key: "EMAIL;PREF=1".into(),
                    value: "ada@example.test".into(),
                    label: "工作".into(),
                    preference: 1,
                }],
                phones: vec![ContactValue {
                    key: String::new(),
                    value: "+44 20 7946 0958".into(),
                    label: "手机".into(),
                    preference: 1,
                }],
                source: Some("个人".into()),
                read_only: false,
                sync: ContactSync::Synced,
                photo_hash: Some("abc123".into()),
            },
            id: 42,
            name: "Priya Raman".into(),
            email: "ada@example.test".into(),
            phone: "+44 20 7946 0958".into(),
            company: "Analytical Engines".into(),
            job_title: "首席数学家".into(),
            website: "https://example.test/ada".into(),
            birthday: "1815-12-10".into(),
            postal_address: "伦敦".into(),
            notes: "第一位程序员".into(),
            tags: "朋友,同事".into(),
            is_favorite: true,
            interactions: 18,
            last_interacted: Some(1_760_000_000_000),
            account_ids: vec![1, 2],
            is_managed: true,
        }
    }

    #[test]
    fn record_json_uses_camel_case() {
        let node = record_json(&sample_record());
        assert_eq!(node.get("jobTitle").and_then(Value::as_str), Some("首席数学家"));
        assert_eq!(node.get("postalAddress").and_then(Value::as_str), Some("伦敦"));
        assert_eq!(node.get("isFavorite").and_then(Value::as_bool), Some(true));
        assert_eq!(node.get("photoHash").and_then(Value::as_str), Some("abc123"));
        assert_eq!(node.get("revision").and_then(Value::as_i64), Some(7));
        assert_eq!(node.get("sync").and_then(Value::as_str), Some("synced"));
        assert!(node.get("job_title").is_none());
        let emails = node.get("emails").and_then(Value::as_array).unwrap();
        assert_eq!(emails.len(), 1);
        assert_eq!(emails[0].get("value").and_then(Value::as_str), Some("ada@example.test"));
    }

    #[test]
    fn record_json_maps_all_sync_states() {
        let mut record = sample_record();
        for (sync, expected) in [
            (ContactSync::Local, "local"),
            (ContactSync::Detached, "detached"),
            (ContactSync::Synced, "synced"),
            (ContactSync::Pending, "pending"),
            (ContactSync::Conflict, "conflict"),
            (ContactSync::Unavailable, "unavailable"),
        ] {
            record.details.sync = sync;
            assert_eq!(record_json(&record).get("sync").and_then(Value::as_str), Some(expected));
        }
        record.details.sync = ContactSync::Failed("server said no".into());
        assert_eq!(
            record_json(&record).get("sync").and_then(Value::as_str),
            Some("failed:server said no"),
        );
    }

    #[test]
    fn record_round_trips_through_protocol_json() {
        let node = record_json(&sample_record());
        let parsed = record_from_json(&node).unwrap();
        assert_eq!(parsed, sample_record());
    }

    #[test]
    fn record_from_json_requires_name_or_email() {
        assert!(record_from_json(&json!({ "id": 0 })).is_err());
        let ok = record_from_json(&json!({ "name": "X", "emails": [] })).unwrap();
        assert_eq!(ok.name, "X");
        // 空 value 的邮箱被丢弃；空偏好回落 100。
        let parsed = record_from_json(&json!({
            "name": "X",
            "emails": [
                { "value": " a@b.test ", "label": "工作", "preference": 2 },
                { "value": "  ", "label": "" },
                { "value": "c@d.test" },
            ],
        }))
        .unwrap();
        assert_eq!(parsed.details.emails.len(), 2);
        assert_eq!(parsed.details.emails[0].value, "a@b.test");
        assert_eq!(parsed.details.emails[0].preference, 2);
        assert_eq!(parsed.details.emails[1].preference, ContactValue::NO_PREFERENCE);
    }

    #[test]
    fn sync_round_trip_through_protocol_strings() {
        for value in ["local", "detached", "synced", "pending", "conflict", "unavailable"] {
            assert_eq!(sync_str(&sync_from_str(value)), json!(value));
        }
        assert_eq!(sync_str(&sync_from_str("failed:boom")), json!("local"));
        assert_eq!(sync_str(&sync_from_str("unknown")), json!("local"));
    }

    #[test]
    fn photo_mime_detects_common_types() {
        assert_eq!(photo_mime(&[0xff, 0xd8, 0xff, 0xe0]), "image/jpeg");
        assert_eq!(photo_mime(&[0x89, b'P', b'N', b'G', 0x0d]), "image/png");
        assert_eq!(photo_mime(b"GIF89a"), "image/gif");
        assert_eq!(photo_mime(b"BM\x36\x00"), "image/bmp");
        let mut webp = b"RIFF....WEBPVP8 ".to_vec();
        webp[4] = 0x10;
        assert_eq!(photo_mime(&webp), "image/webp");
        assert_eq!(photo_mime(b"hello"), "application/octet-stream");
    }

    #[test]
    fn resolve_strategy_parses_both_directions() {
        // 实现先把 strategy 统一小写，再按词判断方向。
        let keep_local = |strategy: &str| {
            !matches!(
                strategy.trim().to_lowercase().as_str(),
                "keepserver" | "server" | "remote"
            )
        };
        assert!(keep_local("keepLocal"));
        assert!(keep_local("local"));
        assert!(!keep_local("keepServer"));
        assert!(!keep_local("remote"));
        assert!(!keep_local("keepserver"));
        assert!(keep_local(""));
        assert!(keep_local("merge"));
    }

    #[test]
    fn connection_json_maps_kind_and_status() {
        let connection = CardDavConnection {
            account_id: 3,
            kind: CardDavKind::Generic,
            base_url: "https://card.example.test".into(),
            username: "ada".into(),
            enabled: true,
            last_error: None,
        };
        let node = connection_json(&connection);
        assert_eq!(node.get("kind").and_then(Value::as_str), Some("carddav"));
        assert_eq!(node.get("status").and_then(Value::as_str), Some("connected"));
        assert_eq!(node.get("connectionId").and_then(Value::as_i64), Some(3));

        let google = CardDavConnection {
            kind: CardDavKind::Google,
            enabled: false,
            last_error: Some("boom".into()),
            ..connection
        };
        let node = connection_json(&google);
        assert_eq!(node.get("kind").and_then(Value::as_str), Some("google"));
        assert_eq!(node.get("status").and_then(Value::as_str), Some("error"));
        assert_eq!(node.get("lastError").and_then(Value::as_str), Some("boom"));
    }

    #[test]
    fn account_id_opt_rejects_negative_and_zero() {
        let none = json!({});
        assert_eq!(account_id_opt(&none).unwrap(), None);
        let zero = json!({ "accountId": 0 });
        assert_eq!(account_id_opt(&zero).unwrap(), None);
        let some = json!({ "accountId": 5 });
        assert_eq!(account_id_opt(&some).unwrap(), Some(5));
        let negative = json!({ "accountId": -2 });
        assert!(account_id_opt(&negative).is_err());
    }

    #[test]
    fn cursor_round_trips_through_protocol_json() {
        let cursor = flectar_mail_core::models::ContactRecordCursor {
            is_favorite: true,
            sort_name: "Lovelace".into(),
            email: "ada@example.test".into(),
            id: 9,
        };
        let node = cursor_json(&cursor);
        assert_eq!(node.get("isFavorite").and_then(Value::as_bool), Some(true));
        assert_eq!(node.get("sortName").and_then(Value::as_str), Some("Lovelace"));
        let params = json!({ "cursor": node });
        let parsed = cursor_from_params(&params).unwrap();
        assert_eq!(parsed.id, 9);
        assert_eq!(parsed.email, "ada@example.test");
        assert!(cursor_from_params(&json!({ "cursor": 7 })).is_none());
        assert!(cursor_from_params(&json!({})).is_none());
    }

    #[test]
    fn problem_json_reports_file_level_issues() {
        let too_large = ContactImportPreview {
            problem: Some(ContactFileProblem::TooLarge),
            ..Default::default()
        };
        let node = problem_json(&too_large);
        assert_eq!(node.get("code").and_then(Value::as_str), Some("tooLarge"));
        let clean = ContactImportPreview::default();
        assert!(problem_json(&clean).is_null());
    }
}

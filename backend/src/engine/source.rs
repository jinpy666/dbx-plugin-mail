//! `mail/source`：邮件 RFC822 原文（B7）。
//!
//! core 没有公开的「取原始邮件」API（`Core::read_original` 是 `pub(crate)`），
//! 但原始字节就落在 `messages.raw_path` 指向的普通文件上（core 的
//! `file_io::read` 只做有界读取，不加解密），所以取法与 [`super::parts`] 的
//! 附件路径同款：引擎态先用 `Core::get_body` 确保正文已抓取（未缓存时按
//! `readonly::mail_open` 的节奏轮询，最多 30 秒；抓取完成时 core 会把
//! raw_path 写进 messages 表），再只读打开 core 库拿 `raw_path` 读文件；
//! legacy 态回退 `sync::ensure_body` + legacy `messages.raw_path`。
//!
//! 响应 `{ raw, truncated, size }`：raw 以 UTF-8 lossy 解码（原始字节可能含
//! 8bit 编码，lossy 只影响展示，不影响复制），超过 2 MB 截断并置
//! `truncated: true`。

use std::io::Read as _;
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use rusqlite::{Connection, OpenFlags, OptionalExtension};
use serde_json::{json, Value};

use super::EngineHandle;
use crate::{param_int, sync, App, RpcError, RpcResult};

/// 原文返回上限：2 MB。
const MAX_SOURCE_BYTES: usize = 2 * 1024 * 1024;
/// 正文未缓存时等待抓取的上限（与 `readonly::mail_open` 一致）。
const BODY_WAIT: Duration = Duration::from_secs(30);

fn core_error(context: &str, error: flectar_mail_core::error::CoreError) -> RpcError {
    RpcError::internal(format!("{context}：{error}"))
}

/// 解析邮件 ID：主参数 `messageId`，兼容与 `mail/part` 同族的 `id`。
pub(crate) fn parse_message_id(params: &Value) -> i64 {
    let message_id = param_int(params, "messageId", 0);
    if message_id > 0 {
        message_id
    } else {
        param_int(params, "id", 0)
    }
}

/// 引擎态入口：确保正文已抓取 → 读 core 库 raw_path → 读文件 → 映射。
pub fn mail_source(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let message_id = parse_message_id(params);
    if message_id <= 0 {
        return Err(RpcError::invalid("缺少邮件 ID"));
    }
    ensure_body_cached(app, handle, message_id)?;
    let path = core_raw_path(&super::db_path(&app.data_dir), message_id)?
        .ok_or_else(|| RpcError::internal("消息原文未缓存到本地，请先打开这封邮件"))?;
    let raw = read_raw_capped(&path)?;
    Ok(source_result(&raw))
}

/// legacy 态入口（引擎未启动）：与 legacy `mail/part` 相同的 ensure_body 兜底。
pub fn mail_source_legacy(app: &Arc<App>, params: &Value) -> RpcResult {
    let message_id = parse_message_id(params);
    if message_id <= 0 {
        return Err(RpcError::invalid("缺少邮件 ID"));
    }
    let mut raw_path = legacy_raw_path(app, message_id)?;
    if raw_path.is_empty() || !Path::new(&raw_path).is_file() {
        app.rt
            .block_on(sync::ensure_body(Arc::clone(app), message_id, true))
            .map_err(|error| RpcError::internal(error))?;
        raw_path = legacy_raw_path(app, message_id)?;
    }
    if raw_path.is_empty() {
        return Err(RpcError::internal("本机没有这封邮件的副本"));
    }
    let raw = read_raw_capped(&raw_path)?;
    Ok(source_result(&raw))
}

fn legacy_raw_path(app: &Arc<App>, message_id: i64) -> Result<String, RpcError> {
    let conn = app.db();
    Ok(crate::db::message_raw_path(&conn, message_id)
        .map_err(|error| RpcError::internal(format!("读取邮件记录失败：{error}")))?
        .unwrap_or_default())
}

/// 正文未缓存时触发抓取并轮询等它落盘（raw_path 由 core 在抓取时写入）。
fn ensure_body_cached(app: &Arc<App>, handle: &EngineHandle, message_id: i64) -> Result<(), RpcError> {
    let core = handle.core();
    app.rt.block_on(async {
        let mut detail = core
            .get_body(message_id)
            .await
            .map_err(|error| core_error("读取邮件正文失败", error))?;
        if detail.body_state != "cached" {
            let deadline = Instant::now() + BODY_WAIT;
            while detail.body_state != "cached" && Instant::now() < deadline {
                tokio::time::sleep(Duration::from_millis(250)).await;
                detail = core
                    .get_body(message_id)
                    .await
                    .map_err(|error| core_error("读取邮件正文失败", error))?;
            }
        }
        Ok::<(), RpcError>(())
    })?;
    Ok(())
}

/// 只读打开 core 库取 `messages.raw_path`（WAL 下读不挡写，同 parts.rs）。
fn core_raw_path(db_path: &Path, message_id: i64) -> Result<Option<String>, RpcError> {
    let conn = Connection::open_with_flags(db_path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|error| RpcError::internal(format!("打开引擎数据库失败：{error}")))?;
    let _ = conn.busy_timeout(std::time::Duration::from_secs(2));
    conn.query_row(
        "SELECT COALESCE(raw_path, '') FROM messages WHERE id = ?1",
        [message_id],
        |row| row.get::<_, String>(0),
    )
    .optional()
    .map_err(|error| RpcError::internal(format!("读取邮件记录失败：{error}")))
    .and_then(|path| match path {
        // 缺行 / NULL / 空串 / 文件不在本地都视为「原文未缓存」
        Some(path) if path.is_empty() => Ok(None),
        Some(path) if !Path::new(&path).is_file() => Ok(None),
        path => Ok(path),
    })
}

/// 有界读取：最多读 `MAX_SOURCE_BYTES + 1` 字节，多出的部分直接截断，
/// 避免 core 上限 128 MB 的原文整个进内存。
fn read_raw_capped(path: &str) -> Result<Vec<u8>, RpcError> {
    let mut bytes = Vec::new();
    let mut reader = std::fs::File::open(path)
        .map_err(|error| RpcError::internal(format!("读取邮件原文失败：{error}")))?
        .take(MAX_SOURCE_BYTES as u64 + 1);
    reader
        .read_to_end(&mut bytes)
        .map_err(|error| RpcError::internal(format!("读取邮件原文失败：{error}")))?;
    Ok(bytes)
}

/// 截断 + lossy 解码 + JSON 映射（单测覆盖）。
pub(crate) fn source_result(raw: &[u8]) -> Value {
    let truncated = raw.len() > MAX_SOURCE_BYTES;
    let capped = if truncated {
        &raw[..MAX_SOURCE_BYTES]
    } else {
        raw
    };
    let text = String::from_utf8_lossy(capped);
    json!({
        "raw": text,
        "truncated": truncated,
        "size": raw.len(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "dbx-mail-source-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// 小于上限：原样返回，truncated=false，size 记录原始字节数。
    #[test]
    fn small_source_passes_through() {
        let raw = b"From: a@b.c\r\nSubject: hi\r\n\r\nhello";
        let value: Value = source_result(raw);
        assert_eq!(value["raw"].as_str().unwrap(), String::from_utf8_lossy(raw));
        assert_eq!(value["truncated"].as_bool().unwrap(), false);
        assert_eq!(value["size"].as_u64().unwrap(), raw.len() as u64);
    }

    /// 恰好等于上限：不截断。
    #[test]
    fn exact_limit_is_not_truncated() {
        let raw = vec![b'a'; MAX_SOURCE_BYTES];
        let value = source_result(&raw);
        assert_eq!(value["truncated"].as_bool().unwrap(), false);
        assert_eq!(value["raw"].as_str().unwrap().chars().count(), MAX_SOURCE_BYTES);
    }

    /// 超过上限：截到 2 MB 并置 truncated=true。
    #[test]
    fn oversize_source_truncates_at_limit() {
        let mut raw = vec![b'x'; MAX_SOURCE_BYTES + 1024];
        raw[MAX_SOURCE_BYTES - 1] = b'!';
        let value = source_result(&raw);
        assert_eq!(value["truncated"].as_bool().unwrap(), true);
        let text = value["raw"].as_str().unwrap();
        assert_eq!(text.chars().count(), MAX_SOURCE_BYTES);
        assert!(text.ends_with('!'));
        // size 始终是原始字节数
        assert_eq!(value["size"].as_u64().unwrap(), raw.len() as u64);
    }

    /// 8bit 字节经 lossy 解码不 panic，替换为 U+FFFD。
    #[test]
    fn invalid_utf8_is_lossy() {
        let raw = [b'o', b'k', 0xff, 0xfe];
        let value = source_result(&raw);
        let text = value["raw"].as_str().unwrap();
        assert!(text.starts_with("ok"));
        assert!(text.contains('\u{FFFD}'));
    }

    /// 读文件截断：>2MB 的原文文件只读出 2MB+1，source_result 再截到 2MB。
    #[test]
    fn read_raw_capped_bounds_file_read() {
        let dir = temp_dir("capped");
        let path = dir.join("big.eml");
        std::fs::write(&path, vec![b'z'; MAX_SOURCE_BYTES + 4096]).unwrap();
        let bytes = read_raw_capped(path.to_str().unwrap()).unwrap();
        assert_eq!(bytes.len(), MAX_SOURCE_BYTES + 1);
        let value = source_result(&bytes);
        assert_eq!(value["truncated"].as_bool().unwrap(), true);
        assert_eq!(value["size"].as_u64().unwrap(), (MAX_SOURCE_BYTES + 1) as u64);
    }

    /// core 库映射：按 id 取 raw_path；缺行 / NULL / 空串 / 文件不存在都返回 None。
    #[test]
    fn core_raw_path_resolves_message_row() {
        let dir = temp_dir("resolve");
        let engine_dir = crate::engine::data_dir(&dir);
        std::fs::create_dir_all(&engine_dir).unwrap();
        let db = crate::engine::db_path(&dir);
        let raw_file = dir.join("message-1.eml");
        std::fs::write(&raw_file, b"raw bytes").unwrap();
        {
            let conn = Connection::open(&db).unwrap();
            conn.execute_batch(
                "CREATE TABLE messages (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    raw_path TEXT
                );
                INSERT INTO messages (raw_path) VALUES (NULL);       -- id 1：NULL
                INSERT INTO messages (raw_path) VALUES ('');         -- id 2：空串
                INSERT INTO messages (raw_path) VALUES ('missing.eml'); -- id 3：文件不存在",
            )
            .unwrap();
            // id 4：真实存在的 raw 文件（相对路径按调用方传绝对路径处理，
            // 这里直接用绝对路径插入）
            conn.execute(
                "INSERT INTO messages (raw_path) VALUES (?1)",
                [&raw_file.to_string_lossy().to_string()],
            )
            .unwrap();
        }
        assert_eq!(core_raw_path(&db, 4).unwrap().as_deref(), raw_file.to_str());
        assert!(core_raw_path(&db, 1).unwrap().is_none());
        assert!(core_raw_path(&db, 2).unwrap().is_none());
        assert!(core_raw_path(&db, 3).unwrap().is_none());
        assert!(core_raw_path(&db, 999).unwrap().is_none());
    }

    /// 参数解析：messageId 优先，兼容 mail/part 同族的 id，非法时为 0。
    #[test]
    fn parse_message_id_prefers_message_id() {
        assert_eq!(parse_message_id(&json!({ "messageId": 7 })), 7);
        assert_eq!(parse_message_id(&json!({ "id": 9 })), 9);
        assert_eq!(parse_message_id(&json!({ "messageId": 0, "id": 9 })), 9);
        assert_eq!(parse_message_id(&json!({ "messageId": 5, "id": 9 })), 5);
        assert_eq!(parse_message_id(&json!({})), 0);
    }
}

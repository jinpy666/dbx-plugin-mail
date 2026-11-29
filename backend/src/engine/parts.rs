//! `mail/part`：按 v1 的「第 N 个附件」取字节。
//!
//! v1 的 `index` 是 MIME part 序号，前端从 `mail/open` 的 `attachments[].index`
//! 回传。core 的 `MessageDetail.attachments` 按 `attachments.id` 顺序枚举
//! （`get_thread` 的查询即 `ORDER BY id`），所以 index → attachment id 的映射
//! 也用同一顺序，读 core 库只读副本完成；字节由 `Core::get_attachment` 负责
//! 取回（必要时按 IMAP section/JMAP blob 下载）并返回缓存路径。

use std::sync::Arc;

use base64::Engine as _;
use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use serde_json::{json, Value};

use super::EngineHandle;
use crate::{param_int, App, RpcError, RpcResult};

/// 与 legacy 一致的单附件上限。
const MAX_PART_BYTES: usize = 30 * 1024 * 1024;

fn core_error(context: &str, error: flectar_mail_core::error::CoreError) -> RpcError {
    RpcError::internal(format!("{context}：{error}"))
}

/// `mail/part` 参数：`{ id: 邮件 id, index: 附件序号 }`。
pub fn mail_part(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let message_id = param_int(params, "id", 0);
    if message_id <= 0 {
        return Err(RpcError::invalid("缺少邮件 ID"));
    }
    let index = param_int(params, "index", 0).max(0);

    let attachment = attachment_at(app, message_id, index)?;
    let (attachment_id, filename, mime) = match attachment {
        Some(row) => row,
        // 正文 part、内联 CID 或越界索引：与 legacy 的错误文案一致。
        None => return Err(RpcError::internal("找不到该附件")),
    };

    let path = app
        .rt
        .block_on(handle.core().get_attachment(attachment_id))
        .map_err(|error| core_error("读取附件失败", error))?;
    let bytes = std::fs::read(&path)?;
    if bytes.len() > MAX_PART_BYTES {
        return Err(RpcError::internal("附件超过 30 MB，请直接保存到磁盘"));
    }
    Ok(json!({
        "name": filename,
        "mime": mime,
        "size": bytes.len(),
        "dataBase64": base64::engine::general_purpose::STANDARD.encode(bytes),
    }))
}

/// index → `(attachment id, filename, mime)`。只读打开 core 库，避免和 core 的
/// 写连接互相阻塞（WAL 下读不挡写）。
fn attachment_at(
    app: &App,
    message_id: i64,
    index: i64,
) -> Result<Option<(i64, String, String)>, RpcError> {
    let path = super::db_path(&app.data_dir);
    let conn = Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|error| RpcError::internal(format!("打开引擎数据库失败：{error}")))?;
    let _ = conn.busy_timeout(std::time::Duration::from_secs(2));
    conn.query_row(
        "SELECT id, COALESCE(filename, ''), COALESCE(mime_type, '')
         FROM attachments
         WHERE message_id = ?1
         ORDER BY id
         LIMIT 1 OFFSET ?2",
        params![message_id, index],
        |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        },
    )
    .optional()
    .map_err(|error| RpcError::internal(format!("读取附件记录失败：{error}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "dbx-mail-parts-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// 直接建出 core 的 attachments 表形状，验证 index→id 的顺序映射。
    #[test]
    fn index_maps_to_attachment_in_id_order() {
        let dir = temp_dir("order");
        let engine_dir = crate::engine::data_dir(&dir);
        std::fs::create_dir_all(&engine_dir).unwrap();
        let db = crate::engine::db_path(&dir);
        {
            let conn = Connection::open(&db).unwrap();
            conn.execute_batch(
                "CREATE TABLE attachments (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    message_id INTEGER NOT NULL,
                    filename TEXT,
                    mime_type TEXT
                );
                INSERT INTO attachments (id, message_id, filename, mime_type)
                    VALUES (5, 42, 'a.pdf', 'application/pdf'),
                           (9, 42, 'b.png', 'image/png'),
                           (7, 42, 'c.txt', 'text/plain');",
            )
            .unwrap();
        }
        let app = test_app(&dir);
        assert_eq!(
            attachment_at(&app, 42, 0).unwrap(),
            Some((5, "a.pdf".into(), "application/pdf".into()))
        );
        assert_eq!(
            attachment_at(&app, 42, 1).unwrap(),
            Some((7, "c.txt".into(), "text/plain".into()))
        );
        assert_eq!(
            attachment_at(&app, 42, 2).unwrap(),
            Some((9, "b.png".into(), "image/png".into()))
        );
        assert_eq!(attachment_at(&app, 42, 3).unwrap(), None);
        assert_eq!(attachment_at(&app, 999, 0).unwrap(), None);
    }

    fn test_app(dir: &std::path::Path) -> Arc<App> {
        let conn = crate::db::open(&dir.join("dbx-mail.db")).unwrap();
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .enable_all()
            .build()
            .unwrap();
        Arc::new(App {
            data_dir: dir.to_path_buf(),
            db: std::sync::Mutex::new(conn),
            secrets: crate::secrets::SecretStore::new(dir),
            rt: runtime,
            syncing: crate::SyncRegistry::new(),
            token_cache: std::sync::Mutex::new(std::collections::HashMap::new()),
            oauth_pending: std::sync::Mutex::new(std::collections::HashMap::new()),
            host_sessions: std::sync::Mutex::new(std::collections::HashMap::new()),
            engine_links: std::sync::Mutex::new(super::super::hostconn::load_links(dir)),
            engine_oauth: std::sync::Mutex::new(std::collections::HashMap::new()),
            engine_migration: std::sync::Mutex::new(None),
            engine: std::sync::Mutex::new(None),
            engine_error: std::sync::Mutex::new(None),
        })
    }
}

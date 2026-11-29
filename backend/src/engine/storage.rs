//! B6：存储统计/快照/导出/清理。
//!
//! - `storage/stats`：core 没有直接的存储统计 API，占用从引擎数据目录统计；
//!   每账户占用开 core 的 flectar-mail.db 只读查 `SUM(messages.size)`。
//! - `storage/snapshot {dir?}`：core `create_database_snapshot`（三库 + 清单，
//!   目标目录必须不存在，这里自动生成带时间戳的目录名）。
//! - `account/exportMail {accountId, dir?}`：core `export_account_mail`
//!   （mbox 布局；core 只允许 POP3/本地账户）。
//! - `storage/cleanup` / `storage/cleanupSet` / `storage/cleanupRun`：
//!   core `Settings.empty_*_after_days` 与 `set_folder_cleanup` /
//!   `empty_old_mail`（Trash 与 Junk 一起清，星标邮件保留）。

use std::path::{Path, PathBuf};
use std::sync::Arc;

use rusqlite::OpenFlags;
use serde_json::{json, Value};

use super::EngineHandle;
use crate::{param_int, param_str, App, RpcError, RpcResult};

fn core_error(context: &str, error: flectar_mail_core::error::CoreError) -> RpcError {
    RpcError::internal(format!("{context}：{error}"))
}

/// 递归统计目录总字节数（跟随符号链接一层以内即可，目录不会深）。
fn dir_bytes(path: &Path) -> u64 {
    let Ok(entries) = std::fs::read_dir(path) else {
        return 0;
    };
    let mut total = 0;
    for entry in entries.flatten() {
        let Ok(metadata) = entry.metadata() else {
            continue;
        };
        if metadata.is_dir() {
            total += dir_bytes(&entry.path());
        } else {
            total += metadata.len();
        }
    }
    total
}

/// 引擎数据库的每账户占用：`SUM(messages.size)` + 条数。
/// 口径：消息原始大小（core 存的 RFC 原文/缓存大小），不含数据库页、
/// 索引与正文渲染缓存；总占用另由数据目录文件统计给出。
fn account_stats_from_db(db_file: &Path) -> Result<Vec<(i64, String, u64, u64)>, RpcError> {
    if !db_file.is_file() {
        return Ok(Vec::new());
    }
    let conn = rusqlite::Connection::open_with_flags(db_file, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|error| RpcError::internal(format!("打开引擎库失败：{error}")))?;
    let mut statement = conn
        .prepare(
            "SELECT a.id, a.email, COALESCE(SUM(m.size), 0), COUNT(m.id)
             FROM accounts a LEFT JOIN messages m ON m.account_id = a.id
             GROUP BY a.id, a.email ORDER BY a.id",
        )
        .map_err(|error| RpcError::internal(format!("查询账户占用失败：{error}")))?;
    let rows = statement
        .query_map([], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2).unwrap_or(0).max(0) as u64,
                row.get::<_, i64>(3).unwrap_or(0).max(0) as u64,
            ))
        })
        .map_err(|error| RpcError::internal(format!("查询账户占用失败：{error}")))?;
    let mut items = Vec::new();
    for row in rows {
        let (id, email, bytes, messages) = row
            .map_err(|error| RpcError::internal(format!("读取账户占用失败：{error}")))?;
        items.push((id, email, bytes, messages));
    }
    Ok(items)
}

/// `storage/stats`：`{bytes, byAccount}`。`bytes` 是引擎数据目录（core 库、
/// 缓存、正文与附件）的全部文件之和；`byAccount` 来自数据库的消息大小合计。
pub fn stats(app: &Arc<App>, handle: &EngineHandle) -> RpcResult {
    let _ = handle;
    let engine_dir = super::data_dir(&app.data_dir);
    let bytes = dir_bytes(&engine_dir);
    let by_account = account_stats_from_db(&super::db_path(&app.data_dir))?
        .into_iter()
        .map(|(account_id, email, account_bytes, messages)| {
            json!({
                "accountId": account_id,
                "email": email,
                "bytes": account_bytes,
                "messages": messages,
            })
        })
        .collect::<Vec<_>>();
    Ok(json!({
        "bytes": bytes,
        "byAccount": by_account,
        "scope": "engineDataDir",
    }))
}

/// 在 `dir` 下生成一个尚不存在、带时间戳的导出目标目录名。
fn staged_destination(dir: &Path, prefix: &str) -> PathBuf {
    let stamp = chrono_free_stamp();
    for attempt in 0.. {
        let mut name = format!("{prefix}-{stamp}");
        if attempt > 0 {
            name = format!("{name}-{attempt}");
        }
        let candidate = dir.join(name);
        if !candidate.exists() {
            return candidate;
        }
    }
    unreachable!("时间戳加序号总会找到空闲目录名")
}

/// 纯标准库的时间戳（YYYYMMDD-HHMMSS），避免为此引入 chrono 依赖。
fn chrono_free_stamp() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let seconds = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs())
        .unwrap_or(0);
    // 简单的 UTC 换算，够目录名去重用。
    let days = seconds / 86_400;
    let rest = seconds % 86_400;
    let (year, month, day) = civil_from_days(days as i64);
    format!(
        "{year:04}{month:02}{day:02}-{:02}{:02}{:02}",
        rest / 3600,
        (rest % 3600) / 60,
        rest % 60
    )
}

/// 天数（自 1970-01-01）→ 公历年月日（Howard Hinnant 算法）。
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    ((if m <= 2 { y + 1 } else { y }), m, d)
}

/// `storage/snapshot {dir?}`：core 快照（三库 + 版本化清单；凭据留在系统
/// 凭据库，不在快照里）。目标目录由这里生成，core 要求它不存在。
pub fn snapshot(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let dir = match params.get("dir").and_then(Value::as_str) {
        Some(dir) if !dir.trim().is_empty() => PathBuf::from(dir),
        _ => app.data_dir.clone(),
    };
    if !dir.is_dir() {
        return Err(RpcError::invalid(format!("目录不存在：{}", dir.display())));
    }
    let destination = staged_destination(&dir, "dbx-mail-snapshot");
    let core = handle.core();
    let manifest = app
        .rt
        .block_on(core.create_database_snapshot(destination.clone()))
        .map_err(|error| core_error("创建数据库快照失败", error))?;
    let bytes = dir_bytes(&destination);
    Ok(json!({
        "path": destination.display().to_string(),
        "bytes": bytes,
        "manifest": manifest,
    }))
}

/// `account/exportMail {accountId, dir?}`：mbox 布局导出。core 只允许 POP3
/// 账户与只存在本设备的邮件；IMAP/JMAP/Gmail 账户 core 直接拒绝。
pub fn export_mail(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let account_id = param_int(params, "accountId", 0);
    if account_id <= 0 {
        return Err(RpcError::invalid("缺少 accountId"));
    }
    let dir = match params.get("dir").and_then(Value::as_str) {
        Some(dir) if !dir.trim().is_empty() => PathBuf::from(dir),
        _ => app.data_dir.clone(),
    };
    if !dir.is_dir() {
        return Err(RpcError::invalid(format!("目录不存在：{}", dir.display())));
    }
    let core = handle.core();
    let email = app
        .rt
        .block_on(core.list_account_configs())
        .ok()
        .and_then(|configs| {
            configs
                .iter()
                .find(|config| config.id == account_id)
                .map(|config| config.email.clone())
        })
        .unwrap_or_else(|| format!("account-{account_id}"));
    let file_stem = email.replace(['/', '\\', ':'], "_");
    let destination = staged_destination(&dir, &format!("mail-{file_stem}"));
    let export = app
        .rt
        .block_on(core.export_account_mail(account_id, destination.clone()))
        .map_err(|error| core_error("导出账户邮件失败", error))?;
    let bytes = dir_bytes(&destination);
    Ok(json!({
        "path": destination.display().to_string(),
        "bytes": bytes,
        "folders": export.folders,
        "messages": export.messages,
        "missing": export.missing,
    }))
}

/// `storage/cleanup`：当前的 Trash/Junk 保留天数（0 = 不清）。
pub fn cleanup(app: &Arc<App>, handle: &EngineHandle) -> RpcResult {
    let core = handle.core();
    let settings = app
        .rt
        .block_on(core.get_settings())
        .map_err(|error| core_error("读取清理设置失败", error))?;
    Ok(json!({
        "trashDays": settings.empty_trash_after_days,
        "junkDays": settings.empty_junk_after_days,
    }))
}

/// `storage/cleanupSet {folderRole, days}`：设保留天数。core 一次存两个
/// 角色，所以另一个角色沿用当前值。
pub fn cleanup_set(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let role = param_str(params, "folderRole");
    let days = params
        .get("days")
        .and_then(Value::as_u64)
        .filter(|days| *days <= 3650)
        .ok_or_else(|| RpcError::invalid("days 必须是 0–3650"))? as u32;
    let core = handle.core();
    let settings = app
        .rt
        .block_on(core.get_settings())
        .map_err(|error| core_error("读取清理设置失败", error))?;
    let (trash, junk) = match role.as_str() {
        "trash" => (days, settings.empty_junk_after_days),
        "spam" | "junk" => (settings.empty_trash_after_days, days),
        other => return Err(RpcError::invalid(format!("未知 folderRole：{other}"))),
    };
    app.rt
        .block_on(core.set_folder_cleanup(trash, junk))
        .map_err(|error| core_error("保存清理设置失败", error))?;
    Ok(json!({ "ok": true, "trashDays": trash, "junkDays": junk }))
}

/// `storage/cleanupRun {folderRole?}`：立刻清一次旧邮件。core 的
/// `empty_old_mail` 一次处理 Trash 与 Junk 两个角色（星标邮件保留），
/// `folderRole` 只用于提示，不影响范围。
pub fn cleanup_run(app: &Arc<App>, handle: &EngineHandle, _params: &Value) -> RpcResult {
    let core = handle.core();
    let deleted = app
        .rt
        .block_on(core.empty_old_mail())
        .map_err(|error| core_error("清理旧邮件失败", error))?;
    Ok(json!({ "ok": true, "deleted": deleted }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn account_stats_read_a_real_db() {
        // 临时库用 core 同一 schema 的最小子集建表，验证查询形状。
        let dir = std::env::temp_dir().join(format!(
            "dbx-mail-stats-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let db_file = dir.join("flectar-mail.db");
        let conn = rusqlite::Connection::open(&db_file).unwrap();
        conn.execute_batch(
            "CREATE TABLE accounts (id INTEGER PRIMARY KEY, email TEXT NOT NULL);
             CREATE TABLE messages (
               id INTEGER PRIMARY KEY,
               account_id INTEGER NOT NULL REFERENCES accounts(id),
               size INTEGER
             );
             INSERT INTO accounts (id, email) VALUES (1, 'a@example.com'), (2, 'b@example.com');
             INSERT INTO messages (account_id, size) VALUES (1, 100), (1, 250), (2, NULL);",
        )
        .unwrap();
        let stats = account_stats_from_db(&db_file).unwrap();
        assert_eq!(stats.len(), 2);
        assert_eq!(stats[0], (1, "a@example.com".into(), 350, 2));
        // NULL 大小按 0 算，但消息条数照计。
        assert_eq!(stats[1], (2, "b@example.com".into(), 0, 1));
        // 缺库返回空表（引擎未启动/首启前）。
        assert!(account_stats_from_db(&dir.join("missing.db")).unwrap().is_empty());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn destination_names_do_not_collide() {
        let dir = std::env::temp_dir();
        let a = staged_destination(&dir, "test-snapshot");
        // 目标已存在时，下一次要换名字。
        std::fs::create_dir_all(&a).unwrap();
        let b = staged_destination(&dir, "test-snapshot");
        assert_ne!(a, b);
        assert!(!b.exists());
        std::fs::remove_dir_all(&a).ok();
    }

    #[test]
    fn civil_dates_round_trip() {
        // 1970-01-01、2026-11-28 已知日期。
        assert_eq!(civil_from_days(0), (1970, 1, 1));
        let (year, month, day) = civil_from_days(20_785); // 2026-11-28
        assert_eq!((year, month, day), (2026, 11, 28));
    }

    #[test]
    fn dir_bytes_sums_files_recursively() {
        let dir = std::env::temp_dir().join(format!(
            "dbx-mail-dirbytes-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        std::fs::write(dir.join("a.bin"), [0u8; 100]).unwrap();
        std::fs::write(dir.join("sub").join("b.bin"), [0u8; 30]).unwrap();
        assert!(dir_bytes(&dir) >= 130);
        assert_eq!(dir_bytes(&dir.join("no-such-dir")), 0);
        std::fs::remove_dir_all(&dir).ok();
    }
}

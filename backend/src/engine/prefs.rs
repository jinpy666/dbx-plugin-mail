//! v1 协议里存在、core 设置里没有的界面偏好。
//!
//! 默认引擎的设置来源是 core 的 `Settings`；但 v1 用 offset/limit 分页，
//! 需要「列表每页条数」这个纯界面偏好，core 没有对应字段。把它放进
//! `<plugin-data>/engine/prefs.json`，与 core 设置合并后返回前端：
//! 重启、重新授权或切换引擎都不再把它悄悄改回默认值。
//!
//! 这里只放非敏感的展示偏好；凭据、令牌一律不进这个文件。

use std::path::{Path, PathBuf};

use serde_json::{Map, Value};

const PREFS_FILE: &str = "prefs.json";
/// 与 legacy 的 `settings/set` 限制一致。
const MIN_PAGE_SIZE: i64 = 10;
const MAX_PAGE_SIZE: i64 = 300;

/// v1 独有偏好。字段与 `model::Settings` 同名（camelCase 落盘）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UiPrefs {
    /// 列表每页条数（v1 `Settings.pageSize`）。
    pub page_size: i64,
}

impl Default for UiPrefs {
    fn default() -> Self {
        Self { page_size: 60 }
    }
}

fn prefs_path(plugin_data_dir: &Path) -> PathBuf {
    super::data_dir(plugin_data_dir).join(PREFS_FILE)
}

/// 读取偏好；文件缺失或损坏都回默认值（不阻断设置读取）。
pub fn load(plugin_data_dir: &Path) -> UiPrefs {
    let mut prefs = UiPrefs::default();
    let Ok(bytes) = std::fs::read(prefs_path(plugin_data_dir)) else {
        return prefs;
    };
    let Ok(value) = serde_json::from_slice::<Value>(&bytes) else {
        return prefs;
    };
    if let Some(size) = value.get("pageSize").and_then(Value::as_i64) {
        prefs.page_size = size.clamp(MIN_PAGE_SIZE, MAX_PAGE_SIZE);
    }
    prefs
}

/// 写回偏好。只改传入的键，其它键原样保留。
///
/// 写盘失败不返回错误：设置仍在本进程生效，下次调用会再尝试；调用方不应
/// 因为偏好文件不可写而让 `settings/set` 整单失败。
pub fn save(plugin_data_dir: &Path, patch: &Value) -> UiPrefs {
    let mut prefs = load(plugin_data_dir);
    if let Some(size) = patch.get("pageSize").and_then(Value::as_i64) {
        prefs.page_size = size.clamp(MIN_PAGE_SIZE, MAX_PAGE_SIZE);
    }

    let path = prefs_path(plugin_data_dir);
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let mut object = Map::new();
    object.insert("pageSize".into(), Value::from(prefs.page_size));
    if let Err(error) = std::fs::write(
        &path,
        serde_json::to_vec_pretty(&object).unwrap_or_default(),
    ) {
        eprintln!("[engine] 界面偏好写入失败（本次仍生效）：{error}");
    }
    prefs
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "dbx-mail-engine-prefs-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn missing_file_uses_defaults() {
        let dir = temp_dir("missing");
        assert_eq!(load(&dir).page_size, 60);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn page_size_round_trips_and_survives_restart() {
        let dir = temp_dir("roundtrip");
        save(
            &dir,
            &serde_json::json!({ "pageSize": 120, "theme": "dark" }),
        );
        assert_eq!(load(&dir).page_size, 120);
        // 后续写入只改 pageSize，文件仍是合法 JSON。
        save(&dir, &serde_json::json!({ "pageSize": 40 }));
        assert_eq!(load(&dir).page_size, 40);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn page_size_is_bounded_and_ignores_non_integers() {
        let dir = temp_dir("bounds");
        save(&dir, &serde_json::json!({ "pageSize": 5000 }));
        assert_eq!(load(&dir).page_size, 300);
        save(&dir, &serde_json::json!({ "pageSize": 1 }));
        assert_eq!(load(&dir).page_size, 10);
        save(&dir, &serde_json::json!({ "pageSize": "80" }));
        assert_eq!(load(&dir).page_size, 10);
        let _ = std::fs::remove_dir_all(dir);
    }
}

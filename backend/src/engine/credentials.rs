//! flectar-mail-core 的凭据后端适配。
//!
//! 生产路径交给宿主侧的 [`crate::secrets::SecretStore`]：系统凭据库可用时
//! 走凭据库，否则落到插件数据目录里的 AES-256-GCM 加密文件（debug 下可用
//! `DBX_MAIL_SECRET_FILE=1` 强制后者，避免 macOS 钥匙串授权弹窗）。明文
//! 从不进入 SQLite、日志或 core 自己的数据目录。
//!
//! 键格式：`engine:<accountId>:<slot>`，其中 `<slot>` 是 core 的稳定槽位名
//! （[`Slot::key`]，如 `password` / `refresh_token` / `caldav_password:3`），
//! 与 legacy 账户密码的键空间分开，互不覆盖。

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

use flectar_mail_core::accounts::credentials::{CredentialStore, Slot};
use flectar_mail_core::error::{CoreError, Result as CoreResult};

use crate::secrets::SecretStore;

/// 凭据引用键。不要把它当密钥之外的东西：只用于定位保管条目。
pub fn reference(account_id: i64, slot: Slot) -> String {
    format!("engine:{account_id}:{}", slot.key())
}

/// 凭据后端：持久化保管 + 宿主连接的内存覆盖层。
///
/// DBX 连接存储里的密码只应随宿主连接生命周期存在：`adopt_host` 把凭据放进
/// 内存槽（可选同时删除持久化副本），`drop_host` 在 disconnect 时丢弃。读取
/// 先看内存，再落到系统凭据库/AES 文件；向导建的账户不受影响。
///
/// 两个存储永不分叉：`store` 写持久化后，若该 (账户, 槽位) 已有内存覆盖项就
/// 一并更新（否则 `load` 优先读到旧值，轮换/重新登记后 worker 仍用旧凭据）。
///
/// Graph 应用注册（`Slot::GraphApp`）另有「只进内存」的写入作用域，见
/// [`SecretCredentials::graph_scope`]：宿主连接的 client secret 因此从一开始
/// 就不经过持久化保管，不存在「先落盘、事后删除」的窗口。
#[derive(Clone)]
pub struct SecretCredentials {
    store: Arc<SecretStore>,
    volatile: Arc<Mutex<HashMap<(i64, Slot), String>>>,
    graph_gate: Arc<GraphGate>,
}

/// Graph 应用注册写入闸门：同一时刻只放行一个 Graph 建号/重新登记，并决定这
/// 一轮里 `Slot::GraphApp` 的 `store` 去哪里。
#[derive(Default)]
struct GraphGate {
    lock: Mutex<()>,
    memory_only: AtomicBool,
}

/// [`SecretCredentials::graph_scope`] 的守卫。存活期间持有闸门，丢弃时恢复
/// 默认（持久化）写入并放行下一个。
pub struct GraphScope<'a> {
    gate: &'a GraphGate,
    _guard: MutexGuard<'a, ()>,
}

impl Drop for GraphScope<'_> {
    fn drop(&mut self) {
        // 字段（含闸门锁）在 drop 之后才释放：先复位再放行下一个持有者。
        self.gate.memory_only.store(false, Ordering::SeqCst);
    }
}

impl SecretCredentials {
    pub fn new(store: Arc<SecretStore>) -> Self {
        Self {
            store,
            volatile: Arc::new(Mutex::new(HashMap::new())),
            graph_gate: Arc::new(GraphGate::default()),
        }
    }

    fn overlay(&self) -> MutexGuard<'_, HashMap<(i64, Slot), String>> {
        self.volatile.lock().unwrap_or_else(|error| error.into_inner())
    }

    /// 进入 Graph 应用注册的写入作用域（串行化：同一时刻只有一个在飞，其余
    /// 等待）。包住 core 的 `add_graph_app_account` / `update_graph_app_registration`
    /// 调用，调用返回即丢弃守卫，不要在守卫存活时做别的耗时工作。
    ///
    /// - `memory_only = true`（宿主连接）：作用域内 core 对 `Slot::GraphApp` 的
    ///   `store` **只写内存覆盖层**（替换既有覆盖项），不碰持久化保管——宿主的
    ///   client secret 因此从不落盘，崩溃/被杀也不会留下副本；复用向导/迁移账户
    ///   时用户自己持久化的注册也原样保留。
    /// - `memory_only = false`（向导 / 迁移 / 非宿主账户的更新）：照常持久化，
    ///   只是借此与宿主连接的作用域互斥，避免两者的写入交错。
    ///
    /// 只影响 `Slot::GraphApp`，其它槽位的 `store` 不受作用域影响。
    pub fn graph_scope(&self, memory_only: bool) -> GraphScope<'_> {
        let guard = self
            .graph_gate
            .lock
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        self.graph_gate.memory_only.store(memory_only, Ordering::SeqCst);
        GraphScope {
            gate: &self.graph_gate,
            _guard: guard,
        }
    }

    /// 内存覆盖层里这一项当前的值（宿主连接重新登记失败时用来还原）。
    pub fn overlay_get(&self, account_id: i64, slot: Slot) -> Option<String> {
        self.overlay().get(&(account_id, slot)).cloned()
    }

    /// 内存覆盖层里是否有这一项。
    pub fn has_overlay(&self, account_id: i64, slot: Slot) -> bool {
        self.overlay().contains_key(&(account_id, slot))
    }

    /// 把覆盖层里这一项还原成 `previous`（`None` = 没有）。
    pub fn restore_overlay(&self, account_id: i64, slot: Slot, previous: Option<String>) {
        let mut overlay = self.overlay();
        match previous {
            Some(secret) => {
                overlay.insert((account_id, slot), secret);
            }
            None => {
                overlay.remove(&(account_id, slot));
            }
        }
    }

    /// 宿主连接（connection-provider）提供的凭据：只驻内存。
    ///
    /// `forget_persistent` 为 true 时删除同名持久化条目——新建的宿主账户
    /// 已经从 core 的 `add` 落过一次盘，需要清掉；复用向导账户时为 false，
    /// 断开后仍可回到向导保存的凭据。
    pub fn adopt_host(&self, account_id: i64, slot: Slot, secret: &str, forget_persistent: bool) {
        // 先放内存再删持久化：actor 并发读取凭据时，任一时刻至少有一份可读
        // （反过来会出现两边都空的窗口，Graph 令牌刷新会读到「没有凭据」）。
        self.overlay().insert((account_id, slot), secret.to_string());
        if forget_persistent {
            self.store.delete(&reference(account_id, slot));
        }
    }

    /// 宿主连接断开：丢弃内存凭据（持久化的向导凭据不在此列）。
    pub fn drop_host(&self, account_id: i64) {
        self.overlay().retain(|(id, _), _| *id != account_id);
    }

    /// 持久化保管里是否有这一项（忽略内存覆盖层）。disconnect 用它判断账户是
    /// 否另有自己持久化的凭据（向导/迁移登记）：有的话断开只丢掉宿主的那份，
    /// 账户仍可凭自己的凭据继续访问，不能当成「已撤销」。
    pub fn has_persisted(&self, account_id: i64, slot: Slot) -> bool {
        self.store
            .load(&reference(account_id, slot))
            .map(|secret| !secret.is_empty())
            .unwrap_or(false)
    }
}

impl CredentialStore for SecretCredentials {
    fn store(&self, account_id: i64, slot: Slot, secret: &str) -> CoreResult<()> {
        // 宿主连接的 Graph 注册：只进内存覆盖层（替换既有覆盖项），不落盘。
        if slot == Slot::GraphApp && self.graph_gate.memory_only.load(Ordering::SeqCst) {
            self.overlay().insert((account_id, slot), secret.to_string());
            return Ok(());
        }
        let key = reference(account_id, slot);
        self.store.save(&key, secret).map(|_| ()).map_err(|error| {
            // 错误里不出现 secret 本身，也不回显底层存储内容。
            CoreError::CredentialStoreUnavailable(format!("写入 {key} 失败：{error}"))
        })?;
        // 持久化成功后让已有的覆盖项跟上，两个存储不会各说各话。
        if let Some(entry) = self.overlay().get_mut(&(account_id, slot)) {
            *entry = secret.to_string();
        }
        Ok(())
    }

    fn load(&self, account_id: i64, slot: Slot) -> CoreResult<String> {
        if let Some(secret) = self
            .volatile
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .get(&(account_id, slot))
            .filter(|secret| !secret.is_empty())
        {
            return Ok(secret.clone());
        }
        let key = reference(account_id, slot);
        match self.store.load(&key) {
            Ok(secret) if !secret.is_empty() => Ok(secret),
            // SecretStore 用空串表示「没有这一项」；core 的调用方把非
            // CredentialStoreUnavailable 的读取错误当作「未保存」处理。
            Ok(_) => Err(CoreError::Auth(format!("没有保存的凭据：{key}"))),
            Err(error) => Err(CoreError::CredentialStoreUnavailable(format!(
                "读取 {key} 失败：{error}"
            ))),
        }
    }

    fn delete(&self, account_id: i64, slot: Slot) -> CoreResult<()> {
        self.volatile
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .remove(&(account_id, slot));
        let key = reference(account_id, slot);
        self.store.delete(&key);
        Ok(())
    }

    fn delete_all(&self, account_id: i64) -> CoreResult<()> {
        self.volatile
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .retain(|(id, _), _| *id != account_id);
        // SecretStore 不支持枚举，按 core 的约定删除固定槽位；带连接 id 的
        // CalDAV 槽位由调用方在删连接时逐个删除。
        for slot in fixed_slots() {
            self.store.delete(&reference(account_id, slot));
        }
        Ok(())
    }
}

/// 没有附带 id 的固定槽位。
pub fn fixed_slots() -> Vec<Slot> {
    vec![
        Slot::Password,
        Slot::RefreshToken,
        Slot::AccessToken,
        Slot::OAuthClientId,
        Slot::OAuthClientSecret,
        Slot::OAuthBundle,
        // Graph 应用注册（tenant/client/secret 的 JSON）：删号时必须一并清掉
        Slot::GraphApp,
        Slot::AiApiKey,
        Slot::AccountCaldavPassword,
        Slot::CarddavPassword,
        Slot::DeviceSync,
        Slot::SyncTrial,
        Slot::DeeplKey,
        Slot::LibreTranslateKey,
        Slot::ProxyPassword,
        Slot::SmtpPassword,
    ]
}

/// 仅测试使用的内存后端（不落盘）。
#[cfg(test)]
#[derive(Default)]
pub struct MemoryCredentials {
    inner: Mutex<std::collections::HashMap<(i64, Slot), String>>,
}

#[cfg(test)]
impl MemoryCredentials {
    fn lock(&self) -> std::sync::MutexGuard<'_, std::collections::HashMap<(i64, Slot), String>> {
        self.inner.lock().unwrap_or_else(|error| error.into_inner())
    }
}

#[cfg(test)]
impl CredentialStore for MemoryCredentials {
    fn store(&self, account_id: i64, slot: Slot, secret: &str) -> CoreResult<()> {
        self.lock().insert((account_id, slot), secret.to_string());
        Ok(())
    }

    fn load(&self, account_id: i64, slot: Slot) -> CoreResult<String> {
        self.lock()
            .get(&(account_id, slot))
            .cloned()
            .ok_or_else(|| CoreError::Auth("凭据不在内存占位后端中".into()))
    }

    fn delete(&self, account_id: i64, slot: Slot) -> CoreResult<()> {
        self.lock().remove(&(account_id, slot));
        Ok(())
    }

    fn delete_all(&self, account_id: i64) -> CoreResult<()> {
        self.lock().retain(|(id, _), _| *id != account_id);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "dbx-mail-engine-creds-{tag}-{}-{}",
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
    fn reference_is_namespaced_by_engine() {
        assert_eq!(reference(7, Slot::Password), "engine:7:password");
        assert_eq!(
            reference(7, Slot::CaldavPassword(3)),
            "engine:7:caldav_password:3"
        );
    }

    #[test]
    fn secret_store_round_trip_and_delete() {
        // 强制本地加密文件通道，避免测试触发系统钥匙串。
        std::env::set_var("DBX_MAIL_SECRET_FILE", "1");
        let dir = temp_dir("roundtrip");
        let store = Arc::new(SecretStore::new(&dir));
        let credentials = SecretCredentials::new(Arc::clone(&store));

        credentials.store(11, Slot::Password, "hunter2").unwrap();
        assert_eq!(credentials.load(11, Slot::Password).unwrap(), "hunter2");
        // 同一个 SecretStore 的新实例也能读到（确实持久化了）。
        let reopened = SecretCredentials::new(Arc::new(SecretStore::new(&dir)));
        assert_eq!(reopened.load(11, Slot::Password).unwrap(), "hunter2");

        credentials.delete_all(11).unwrap();
        assert!(credentials.load(11, Slot::Password).is_err());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn host_credentials_stay_in_memory_and_do_not_leak_to_disk() {
        std::env::set_var("DBX_MAIL_SECRET_FILE", "1");
        let dir = temp_dir("host");
        let store = Arc::new(SecretStore::new(&dir));
        let credentials = SecretCredentials::new(Arc::clone(&store));
        credentials.store(21, Slot::Password, "wizard").unwrap();

        // 复用向导账户：覆盖层优先生效，但持久化条目保留。
        credentials.adopt_host(21, Slot::Password, "from-host", false);
        assert_eq!(credentials.load(21, Slot::Password).unwrap(), "from-host");
        assert_eq!(
            SecretCredentials::new(Arc::new(SecretStore::new(&dir)))
                .load(21, Slot::Password)
                .unwrap(),
            "wizard"
        );
        credentials.drop_host(21);
        assert_eq!(credentials.load(21, Slot::Password).unwrap(), "wizard");

        // 新建的宿主账户：丢弃内存后，磁盘上也不能有副本。
        credentials.adopt_host(22, Slot::Password, "host-only", true);
        assert_eq!(credentials.load(22, Slot::Password).unwrap(), "host-only");
        assert!(SecretCredentials::new(Arc::new(SecretStore::new(&dir)))
            .load(22, Slot::Password)
            .is_err());
        credentials.drop_host(22);
        assert!(credentials.load(22, Slot::Password).is_err());
        let _ = std::fs::remove_dir_all(dir);
    }

    fn fresh(tag: &str) -> (SecretCredentials, std::path::PathBuf) {
        std::env::set_var("DBX_MAIL_SECRET_FILE", "1");
        let dir = temp_dir(tag);
        (SecretCredentials::new(Arc::new(SecretStore::new(&dir))), dir)
    }

    /// 持久化保管里有没有（另开一个只读持久化的实例，绕开内存覆盖层）。
    fn on_disk(dir: &std::path::Path, account_id: i64, slot: Slot) -> bool {
        SecretCredentials::new(Arc::new(SecretStore::new(dir))).has_persisted(account_id, slot)
    }

    /// SEC-001：memory_only 作用域里 core 对 `Slot::GraphApp` 的 store 只进内存，
    /// 持久化保管里没有这一项；作用域结束后恢复默认（落盘）。
    #[test]
    fn graph_scope_memory_only_never_reaches_the_persistent_store() {
        let (credentials, dir) = fresh("scope-memory");
        {
            let _scope = credentials.graph_scope(true);
            credentials.store(41, Slot::GraphApp, "host-registration").unwrap();
            // 同作用域里别的槽位照常落盘（只管 GraphApp）
            credentials.store(41, Slot::Password, "other-slot").unwrap();
            assert_eq!(credentials.load(41, Slot::GraphApp).unwrap(), "host-registration");
            assert!(!on_disk(&dir, 41, Slot::GraphApp), "GraphApp 不应落盘");
            assert!(on_disk(&dir, 41, Slot::Password));
            // 再 store 一次：替换既有覆盖项
            credentials.store(41, Slot::GraphApp, "rotated").unwrap();
            assert_eq!(credentials.load(41, Slot::GraphApp).unwrap(), "rotated");
        }
        // 磁盘文件字节里也没有明文
        for entry in std::fs::read_dir(&dir).unwrap().flatten() {
            let bytes = std::fs::read(entry.path()).unwrap_or_default();
            let text = String::from_utf8_lossy(&bytes);
            assert!(!text.contains("host-registration") && !text.contains("rotated"));
        }
        // 作用域外：默认持久化
        credentials.store(42, Slot::GraphApp, "wizard-registration").unwrap();
        assert!(on_disk(&dir, 42, Slot::GraphApp));
        let _ = std::fs::remove_dir_all(dir);
    }

    /// 复用向导账户：宿主的注册只在覆盖层，用户自己持久化的那份原样保留，
    /// `drop_host` 后回落到它。
    #[test]
    fn graph_scope_memory_only_leaves_a_wizard_registration_untouched() {
        let (credentials, dir) = fresh("scope-reuse");
        credentials.store(43, Slot::GraphApp, "wizard-own").unwrap();
        {
            let _scope = credentials.graph_scope(true);
            credentials.store(43, Slot::GraphApp, "host-secret").unwrap();
        }
        assert_eq!(credentials.load(43, Slot::GraphApp).unwrap(), "host-secret");
        credentials.drop_host(43);
        assert_eq!(credentials.load(43, Slot::GraphApp).unwrap(), "wizard-own");
        assert!(on_disk(&dir, 43, Slot::GraphApp));
        let _ = std::fs::remove_dir_all(dir);
    }

    /// 作用域串行化：持有期间别的作用域（含向导/迁移的持久化作用域）要等。
    #[test]
    fn graph_scope_is_serialised() {
        let (credentials, dir) = fresh("scope-lock");
        let acquired = std::sync::atomic::AtomicBool::new(false);
        let first = credentials.graph_scope(true);
        std::thread::scope(|threads| {
            threads.spawn(|| {
                let _second = credentials.graph_scope(false);
                acquired.store(true, Ordering::SeqCst);
            });
            std::thread::sleep(std::time::Duration::from_millis(150));
            assert!(!acquired.load(Ordering::SeqCst), "第一个作用域存活时第二个不该拿到闸门");
            drop(first);
        });
        assert!(acquired.load(Ordering::SeqCst));
        // 第二个（持久化模式）用完后默认状态已复位
        credentials.store(44, Slot::GraphApp, "after").unwrap();
        assert!(on_disk(&dir, 44, Slot::GraphApp));
        let _ = std::fs::remove_dir_all(dir);
    }

    /// 持久化模式的作用域照常落盘。
    #[test]
    fn graph_scope_persistent_mode_persists() {
        let (credentials, dir) = fresh("scope-persist");
        {
            let _scope = credentials.graph_scope(false);
            credentials.store(45, Slot::GraphApp, "wizard").unwrap();
        }
        assert!(on_disk(&dir, 45, Slot::GraphApp));
        assert!(!credentials.has_overlay(45, Slot::GraphApp));
        let _ = std::fs::remove_dir_all(dir);
    }

    /// SEC-003：任何槽位的 store 都会更新已有的覆盖项（load 优先读覆盖层，
    /// 不更新就会读到旧值）；没有覆盖项的槽位不会凭空多出一份内存副本。
    #[test]
    fn store_updates_an_existing_overlay_entry_for_any_slot() {
        let (credentials, dir) = fresh("store-overlay");
        credentials.store(46, Slot::Password, "wizard-old").unwrap();
        credentials.adopt_host(46, Slot::Password, "host-old", false);
        credentials.store(46, Slot::Password, "wizard-new").unwrap();
        assert_eq!(credentials.load(46, Slot::Password).unwrap(), "wizard-new");

        credentials.store(46, Slot::GraphApp, "registration").unwrap();
        assert!(!credentials.has_overlay(46, Slot::GraphApp));
        credentials.adopt_host(46, Slot::GraphApp, "host-registration", false);
        credentials.store(46, Slot::GraphApp, "rotated-registration").unwrap();
        assert_eq!(credentials.load(46, Slot::GraphApp).unwrap(), "rotated-registration");
        // 覆盖项还原（重新登记失败时用）
        credentials.restore_overlay(46, Slot::GraphApp, Some("host-registration".into()));
        assert_eq!(credentials.overlay_get(46, Slot::GraphApp).as_deref(), Some("host-registration"));
        credentials.restore_overlay(46, Slot::GraphApp, None);
        assert!(!credentials.has_overlay(46, Slot::GraphApp));
        assert_eq!(credentials.load(46, Slot::GraphApp).unwrap(), "rotated-registration");
        let _ = std::fs::remove_dir_all(dir);
    }

    /// core 的回滚路径（rollback_incomplete_account_credentials → delete_all）
    /// 也要清掉该账户的内存覆盖项，不能留下孤儿 secret。
    #[test]
    fn rollback_delete_all_drops_overlay_entries() {
        let (credentials, dir) = fresh("rollback");
        {
            let _scope = credentials.graph_scope(true);
            credentials.store(47, Slot::GraphApp, "half-added").unwrap();
        }
        credentials.adopt_host(47, Slot::Password, "x", false);
        credentials.adopt_host(48, Slot::GraphApp, "other-account", false);
        credentials.delete_all(47).unwrap();
        assert!(!credentials.has_overlay(47, Slot::GraphApp));
        assert!(!credentials.has_overlay(47, Slot::Password));
        assert!(credentials.load(47, Slot::GraphApp).is_err());
        // 别的账户的覆盖项不受影响
        assert!(credentials.has_overlay(48, Slot::GraphApp));
        // 单槽位 delete 同样清覆盖项
        credentials.delete(48, Slot::GraphApp).unwrap();
        assert!(!credentials.has_overlay(48, Slot::GraphApp));
        let _ = std::fs::remove_dir_all(dir);
    }

    /// Graph 应用注册（`Slot::GraphApp`）：删号（delete_all）要把持久化的注册 JSON
    /// 一并清掉，不能因为固定槽位表漏项而留下 client secret。
    #[test]
    fn delete_all_clears_the_graph_app_registration() {
        std::env::set_var("DBX_MAIL_SECRET_FILE", "1");
        let dir = temp_dir("graph-app");
        let store = Arc::new(SecretStore::new(&dir));
        let credentials = SecretCredentials::new(Arc::clone(&store));
        credentials
            .store(31, Slot::GraphApp, r#"{"tenantId":"t","clientId":"c","clientSecret":"s"}"#)
            .unwrap();
        assert!(credentials.load(31, Slot::GraphApp).is_ok());
        credentials.delete_all(31).unwrap();
        assert!(credentials.load(31, Slot::GraphApp).is_err());
        assert!(SecretCredentials::new(Arc::new(SecretStore::new(&dir)))
            .load(31, Slot::GraphApp)
            .is_err());
        let _ = std::fs::remove_dir_all(dir);
    }
}

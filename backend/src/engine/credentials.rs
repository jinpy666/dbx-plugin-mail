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
use std::sync::{Arc, Mutex};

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
#[derive(Clone)]
pub struct SecretCredentials {
    store: Arc<SecretStore>,
    volatile: Arc<Mutex<HashMap<(i64, Slot), String>>>,
}

impl SecretCredentials {
    pub fn new(store: Arc<SecretStore>) -> Self {
        Self {
            store,
            volatile: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    /// 宿主连接（connection-provider）提供的凭据：只驻内存。
    ///
    /// `forget_persistent` 为 true 时删除同名持久化条目——新建的宿主账户
    /// 已经从 core 的 `add` 落过一次盘，需要清掉；复用向导账户时为 false，
    /// 断开后仍可回到向导保存的凭据。
    pub fn adopt_host(&self, account_id: i64, slot: Slot, secret: &str, forget_persistent: bool) {
        if forget_persistent {
            self.store.delete(&reference(account_id, slot));
        }
        self.volatile
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .insert((account_id, slot), secret.to_string());
    }

    /// 宿主连接断开：丢弃内存凭据（持久化的向导凭据不在此列）。
    pub fn drop_host(&self, account_id: i64) {
        self.volatile
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .retain(|(id, _), _| *id != account_id);
    }
}

impl CredentialStore for SecretCredentials {
    fn store(&self, account_id: i64, slot: Slot, secret: &str) -> CoreResult<()> {
        let key = reference(account_id, slot);
        self.store.save(&key, secret).map(|_| ()).map_err(|error| {
            // 错误里不出现 secret 本身，也不回显底层存储内容。
            CoreError::CredentialStoreUnavailable(format!("写入 {key} 失败：{error}"))
        })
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
}

//! 账户密码保管。
//!
//! 首选系统凭据库（Windows 凭据管理器 / macOS Keychain / Linux Secret Service）；
//! 凭据库不可用时退回本地 AES-256-GCM 加密文件，密钥保存在插件数据目录，
//! 权限尽量收紧到当前用户。密码从不写入日志，也不随账户信息返回前端。

use std::collections::HashMap;
use std::fs;
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use aes_gcm::aead::{Aead, OsRng};
use aes_gcm::{AeadCore, Aes256Gcm, KeyInit, Nonce};
use base64::Engine;
use rand::RngCore;

const SERVICE: &str = "dbx-mail";
const KEY_FILE: &str = "secrets.key";
const STORE_FILE: &str = "secrets.bin";

/// 本地加密文件的读-改-写互斥锁。协议主循环每个请求一条线程，`save`/`delete`
/// 会并发到达；没有这把锁时后写者会用旧快照覆盖先写者的条目（凭据丢失）。
static LOCAL_LOCK: Mutex<()> = Mutex::new(());

fn lock_local() -> std::sync::MutexGuard<'static, ()> {
    LOCAL_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// 密码保管器
///
/// 无内部可变状态（每次读写都落到凭据库或加密文件），克隆出的实例与原件
/// 等价；引擎适配器持有一份克隆，legacy 路径继续用 App 里的原件。
#[derive(Clone)]
pub struct SecretStore {
    dir: PathBuf,
    /// 凭据库是否可用；不可用时全部走本地加密文件
    keyring_ok: bool,
}

impl SecretStore {
    /// 在插件数据目录下初始化
    pub fn new(dir: &Path) -> Self {
        // debug/测试可强制本地加密文件通道：无人值守跑真实验收时，
        // 新二进制首次读取钥匙串会触发 macOS 授权弹窗并挂起
        #[cfg(debug_assertions)]
        if std::env::var("DBX_MAIL_SECRET_FILE").ok().as_deref() == Some("1") {
            return Self {
                dir: dir.to_path_buf(),
                keyring_ok: false,
            };
        }
        // 先用一次写入探测凭据库是否可用（Windows 上服务不可用会直接报错）
        let keyring_ok = match keyring::Entry::new(SERVICE, "__probe__") {
            Ok(entry) => {
                let ok = entry.set_password("1").is_ok();
                if ok {
                    let _ = entry.delete_credential();
                }
                ok
            }
            Err(_) => false,
        };
        Self {
            dir: dir.to_path_buf(),
            keyring_ok,
        }
    }

    /// 保管方式（前端可展示「系统凭据库 / 本地加密」）
    pub fn backend(&self) -> &'static str {
        if self.keyring_ok {
            "keyring"
        } else {
            "local"
        }
    }

    /// 保存密码；返回实际使用的保管方式
    pub fn save(&self, reference: &str, password: &str) -> Result<&'static str, String> {
        if self.keyring_ok {
            let entry = keyring::Entry::new(SERVICE, reference)
                .map_err(|error| format!("凭据库不可用：{error}"))?;
            match entry.set_password(password) {
                Ok(()) => return Ok("keyring"),
                Err(error) => eprintln!("[dbx-mail] 系统凭据库写入失败，转本地加密：{error}"),
            }
        }
        self.save_local(reference, password)?;
        Ok("local")
    }

    /// 读取密码；找不到时返回空字符串
    pub fn load(&self, reference: &str) -> Result<String, String> {
        if self.keyring_ok {
            if let Ok(entry) = keyring::Entry::new(SERVICE, reference) {
                match entry.get_password() {
                    Ok(password) => return Ok(password),
                    Err(keyring::Error::NoEntry) => {}
                    Err(error) => eprintln!("[dbx-mail] 系统凭据库读取失败：{error}"),
                }
            }
        }
        self.load_local(reference)
    }

    /// 删除密码（忽略不存在）
    pub fn delete(&self, reference: &str) {
        if self.keyring_ok {
            if let Ok(entry) = keyring::Entry::new(SERVICE, reference) {
                let _ = entry.delete_credential();
            }
        }
        let _guard = lock_local();
        match self.read_local() {
            Ok(mut store) => {
                if store.remove(reference).is_some() {
                    let _ = self.write_local(&store);
                }
            }
            // 读不出来就不动它：覆盖写会把其余账户的凭据一并抹掉。
            Err(error) => eprintln!("[dbx-mail] 跳过本地密码库删除：{error}"),
        }
    }

    /* ---------------- 本地加密兜底 ---------------- */

    /// 读取本地密钥。`create` 只在保存路径为 true：读取路径遇到密钥缺失不能悄悄
    /// 新建一把——新密钥解不开库里已有的密文，只会把「缺文件」伪装成「解密失败」。
    /// 文件存在但长度不对同样报错而不是重新生成（重新生成会让所有已存密文永久作废）。
    fn key(&self, create: bool) -> Result<[u8; 32], String> {
        let path = self.dir.join(KEY_FILE);
        match fs::read(&path) {
            Ok(bytes) => {
                return <[u8; 32]>::try_from(bytes.as_slice())
                    .map_err(|_| format!("密钥文件 {KEY_FILE} 已损坏（长度 {}），未覆盖", bytes.len()));
            }
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(error) => return Err(format!("读取密钥失败：{error}")),
        }
        if !create {
            return Err(format!("密钥文件 {KEY_FILE} 缺失，无法解密已保存的密码"));
        }
        let mut key = [0u8; 32];
        OsRng.fill_bytes(&mut key);
        write_atomic(&path, &key).map_err(|error| format!("写入密钥失败：{error}"))?;
        Ok(key)
    }

    /// 读取本地密码库。文件不存在视为空库；存在但读不出或解析失败必须报错——
    /// 当成空库会让随后的 `save` 用只含一条的新库覆盖掉其余账户的凭据。
    fn read_local(&self) -> Result<HashMap<String, String>, String> {
        match fs::read_to_string(self.dir.join(STORE_FILE)) {
            Ok(raw) => serde_json::from_str(&raw)
                .map_err(|error| format!("本地密码库 {STORE_FILE} 已损坏（{error}），未覆盖；请先备份该文件")),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(HashMap::new()),
            Err(error) => Err(format!("读取本地密码库失败：{error}")),
        }
    }

    fn write_local(&self, store: &HashMap<String, String>) -> Result<(), String> {
        let raw = serde_json::to_string(store).map_err(|error| format!("序列化失败：{error}"))?;
        write_atomic(&self.dir.join(STORE_FILE), raw.as_bytes())
            .map_err(|error| format!("写入密码库失败：{error}"))
    }

    fn save_local(&self, reference: &str, password: &str) -> Result<(), String> {
        let _guard = lock_local();
        let key = self.key(true)?;
        let cipher = Aes256Gcm::new_from_slice(&key).map_err(|_| "密钥长度非法".to_string())?;
        let nonce = Aes256Gcm::generate_nonce(&mut OsRng);
        let encrypted = cipher
            .encrypt(&nonce, password.as_bytes())
            .map_err(|_| "加密密码失败".to_string())?;
        let mut packed = nonce.to_vec();
        packed.extend_from_slice(&encrypted);
        let encoded = base64::engine::general_purpose::STANDARD.encode(packed);
        let mut store = self.read_local()?;
        store.insert(reference.to_string(), encoded);
        self.write_local(&store)
    }

    fn load_local(&self, reference: &str) -> Result<String, String> {
        let store = self.read_local()?;
        let Some(encoded) = store.get(reference) else {
            return Ok(String::new());
        };
        let packed = base64::engine::general_purpose::STANDARD
            .decode(encoded)
            .map_err(|_| "密码库内容损坏".to_string())?;
        if packed.len() < 13 {
            return Err("密码库内容损坏".into());
        }
        let (nonce_bytes, ciphertext) = packed.split_at(12);
        let key = self.key(false)?;
        let cipher = Aes256Gcm::new_from_slice(&key).map_err(|_| "密钥长度非法".to_string())?;
        let plain = cipher
            .decrypt(Nonce::from_slice(nonce_bytes), ciphertext)
            .map_err(|_| "解密密码失败".to_string())?;
        String::from_utf8(plain).map_err(|_| "密码编码非法".to_string())
    }
}

/// 原子写：先写同目录临时文件再 rename 覆盖，进程在写入中途退出也不会留下半截
/// 文件（半截的密码库/密钥会让下一次读取失败）。Unix 下临时文件一开始就是 0600，
/// 密钥内容不会有「先 0644 后收紧」的可读窗口；Windows 依赖用户配置目录的默认 ACL。
fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir)?;
    }
    let mut tmp_name = path.file_name().unwrap_or_default().to_os_string();
    tmp_name.push(".tmp");
    let tmp = path.with_file_name(tmp_name);

    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let result = (|| {
        let mut file = options.open(&tmp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&tmp, path)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    /// 临时目录（Drop 时清理）。直接构造 keyring_ok=false 的保管器：测试不碰系统
    /// 凭据库，也就不会触发 macOS 授权弹窗。
    struct Fixture {
        dir: PathBuf,
        store: SecretStore,
    }

    impl Fixture {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("dbx-mail-secrets-{}", uuid::Uuid::new_v4()));
            fs::create_dir_all(&dir).unwrap();
            let store = SecretStore {
                dir: dir.clone(),
                keyring_ok: false,
            };
            Self { dir, store }
        }

        fn store_path(&self) -> PathBuf {
            self.dir.join(STORE_FILE)
        }

        fn key_path(&self) -> PathBuf {
            self.dir.join(KEY_FILE)
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.dir);
        }
    }

    #[test]
    fn save_and_load_round_trip() {
        let fx = Fixture::new();
        fx.store.save("mail:a@example.com", "p@ss").unwrap();
        assert_eq!(fx.store.load("mail:a@example.com").unwrap(), "p@ss");
        assert_eq!(fx.store.load("mail:missing").unwrap(), "");
    }

    #[test]
    fn delete_removes_only_the_target() {
        let fx = Fixture::new();
        fx.store.save("mail:a", "one").unwrap();
        fx.store.save("mail:b", "two").unwrap();
        fx.store.delete("mail:a");
        assert_eq!(fx.store.load("mail:a").unwrap(), "");
        assert_eq!(fx.store.load("mail:b").unwrap(), "two");
    }

    #[test]
    fn corrupt_store_is_reported_and_never_overwritten() {
        let fx = Fixture::new();
        fx.store.save("mail:keep", "precious").unwrap();
        fs::write(fx.store_path(), "{ truncated").unwrap();

        // 读不出来要报错，而不是当成「空库」；否则下一次 save 会把其余账户的凭据全部抹掉。
        assert!(fx.store.load("mail:keep").is_err());
        assert!(fx.store.save("mail:new", "x").is_err());
        assert_eq!(fs::read_to_string(fx.store_path()).unwrap(), "{ truncated");
    }

    #[test]
    fn malformed_key_is_not_silently_regenerated() {
        let fx = Fixture::new();
        fx.store.save("mail:a", "secret").unwrap();
        fs::write(fx.key_path(), [1u8; 5]).unwrap();

        // 换新密钥会让库里所有已存密文永久无法解密。
        assert!(fx.store.load("mail:a").is_err());
        assert!(fx.store.save("mail:b", "x").is_err());
        assert_eq!(fs::read(fx.key_path()).unwrap(), vec![1u8; 5]);
    }

    #[test]
    fn concurrent_saves_do_not_lose_entries() {
        let fx = Fixture::new();
        let store = Arc::new(fx.store.clone());
        let handles: Vec<_> = (0..16)
            .map(|index| {
                let store = Arc::clone(&store);
                std::thread::spawn(move || {
                    store
                        .save(&format!("mail:user{index}"), &format!("pw{index}"))
                        .unwrap();
                })
            })
            .collect();
        for handle in handles {
            handle.join().unwrap();
        }
        for index in 0..16 {
            assert_eq!(
                fx.store.load(&format!("mail:user{index}")).unwrap(),
                format!("pw{index}"),
                "第 {index} 个账户的密码在并发写入里丢了"
            );
        }
    }

    #[test]
    fn write_is_atomic_and_leaves_no_temp_file() {
        let fx = Fixture::new();
        fx.store.save("mail:a", "one").unwrap();
        fx.store.save("mail:b", "two").unwrap();
        let leftovers: Vec<_> = fs::read_dir(&fx.dir)
            .unwrap()
            .filter_map(|entry| entry.ok())
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name.ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty(), "残留临时文件：{leftovers:?}");
    }
}

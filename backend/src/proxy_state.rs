//! 代理数据面接线：把 backend 的所有出站连接挂到 vendored core 的代理
//! 子系统（`flectar_mail_core::net::proxy`）上。
//!
//! ## 设计说明（对任务书的有意偏差，取最小重复实现）
//!
//! 任务书建议 backend 自建一份 `ProxySnapshot` 进程级快照。调查后发现
//! core 的 `net::proxy::config` **本身就是进程级快照**：
//! `RwLock<Arc<Config>>` + generation 计数 + 凭据 + 拒绝退避 + 系统源
//! 60s 缓存，且全部公开（`connect_for` / `mail_routes` / `http_proxy` /
//! `set_app` / `set_system_source`）。因此 backend 不再平行维护一份快照：
//!
//! - [`install`] 把 [`crate::sysproxy::HostProxies`]（macOS scutil + 环境
//!   变量兜底）装进 core，System 模式从"仅环境变量"升级为真系统代理；
//! - [`refresh_with`] 从 core 读 `network_settings()`（含钥匙串里的代理
//!   密码，槽位 `Slot::ProxyPassword`、账户 0）重建 `AppProxy` 并写回
//!   core 全局配置——等价于 core 自身的 `apply_app_proxy`，供设置保存
//!   路径（engine/settings.rs 的 networkProxy）与兜底 tick 调用；
//! - 拨号侧（tls.rs / imap.rs / smtp.rs）经 `proxy::connect_for` 按路由
//!   隧道化；HTTPS 侧（graph.rs / main.rs）经 [`client_proxy`] 的
//!   `Proxy::custom` 逐请求询问 `proxy::http_proxy`（含 bypass 与系统源）。
//!
//! 代理密码只在 core 的凭据槽位与 core 全局配置里流转，绝不落入 backend
//! 状态，也绝不打日志。

use std::sync::{Arc, Mutex};

use flectar_mail_core::Core;
use flectar_mail_core::NetworkSettings;
use flectar_mail_core::accounts::credentials::{self, Slot};
use flectar_mail_core::net::proxy::{self, AppProxy, Manual, ProxyMode};

use crate::App;
use crate::engine::credentials::SecretCredentials;

/// core 里应用级凭据槽位的账户号（core 的 `network::APP`，未导出，取同值 0）。
const APP_CREDENTIALS_ACCOUNT: i64 = 0;

/// 兜底刷新周期：core 的设置保存路径本会即时生效（`set_network_settings`
/// 内部重放 `apply_app_proxy`），此 tick 覆盖「保存路径没走到 core」与
/// 「系统源在 Cached 过期外的变化」两种情况，属于保险丝。
const REFRESH_INTERVAL: std::time::Duration = std::time::Duration::from_secs(60);

/// 安装系统代理源（幂等）。应在任何连接建立前调用（main.rs 运行时创建后
/// 立即调用；engine::start 里再调一次无副作用）。
pub fn install() {
    static INSTALL: std::sync::Once = std::sync::Once::new();
    INSTALL.call_once(|| {
        proxy::set_system_source(crate::sysproxy::HostProxies);
        eprintln!("[dbx-mail] 代理数据面已接线：系统源 = macOS scutil + 环境变量兜底");
    });
}

/// 从 core 读当前网络设置并重建 core 全局代理配置。
///
/// 与 core 自身 `apply_app_proxy` 语义一致：
/// - System / Direct 原样；
/// - Manual 且配置完整（host+port）时，从凭据槽位（账户 0）补代理密码；
///   密码缺失按空密码构造（与 core 行为一致，`Manual::new` 在无用户名时
///   根本不带凭据）；
/// - Manual 不完整时按 core 的 `checked_settings` 结果不可能落库，这里兜底
///   为 Direct，避免把半截配置当真。
///
/// 值相同则不重写全局配置（避免无谓的 generation 抖动，导致系统源缓存与
/// 共享连接池重建）。
pub async fn refresh_with(core: &Core, credentials: Arc<SecretCredentials>) -> Result<(), String> {
    let settings = core
        .network_settings()
        .await
        .map_err(|error| format!("读取网络设置失败：{error}"))?;
    apply(build_app_proxy(&settings, Arc::clone(&credentials)).await)?;
    // W8-B9（AR-8）：读取与应用之间可能有一次并发保存（设置页刚写入的
    // 新代理被旧快照盖掉）。重读一次，变了就按新值再应用一遍。
    let latest = core
        .network_settings()
        .await
        .map_err(|error| format!("读取网络设置失败：{error}"))?;
    if latest != settings {
        apply(build_app_proxy(&latest, credentials).await)?;
    }
    Ok(())
}

/// `NetworkSettings` → core 全局代理配置（见 [`refresh_with`] 的映射规则）。
async fn build_app_proxy(settings: &NetworkSettings, credentials: Arc<SecretCredentials>) -> AppProxy {
    match settings.proxy.mode {
        ProxyMode::System => AppProxy::System,
        ProxyMode::Direct => AppProxy::Direct,
        ProxyMode::Manual => {
            if !settings.proxy.manual.is_complete() {
                AppProxy::Direct
            } else {
                let password = if settings.proxy.manual.user.trim().is_empty() {
                    None
                } else {
                    let store: credentials::CredentialStoreHandle = credentials;
                    match credentials::load_async(store, APP_CREDENTIALS_ACCOUNT, Slot::ProxyPassword)
                        .await
                    {
                        Ok(password) => Some(password),
                        // W8-B9：凭据读取失败不再静默吞掉——按无密码继续
                        // （与 core 行为一致），但留下排查线索。
                        Err(error) => {
                            eprintln!(
                                "[dbx-mail] 读取代理密码凭据失败（按无密码处理）：{error}"
                            );
                            None
                        }
                    }
                };
                AppProxy::Manual(Manual::new(&settings.proxy.manual, password))
            }
        }
    }
}

/// 写回 core 全局配置（带去重；见 [`refresh_with`]）。
fn apply(app_proxy: AppProxy) -> Result<(), String> {
    static LAST: Mutex<Option<AppProxy>> = Mutex::new(None);
    let mut last = LAST.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if last.as_ref() == Some(&app_proxy) {
        return Ok(());
    }
    proxy::set_app(app_proxy.clone());
    *last = Some(app_proxy);
    Ok(())
}

/// 同步刷新入口：给 engine/settings.rs 的 networkProxy 保存路径（与兜底
/// tick）在 **非 async 的 dispatch 线程** 上调用；async 上下文请直接用
/// [`refresh_with`]（`block_on` 运行时内部会 panic）。
///
/// 集成步骤：设置代理保存成功后调用一次（core 的 `set_network_settings`
/// 本会重放全局配置，这里保证走 backend 通道时同样生效）。
#[allow(dead_code)]
pub fn proxy_state_refresh(app: &Arc<App>) -> Result<(), String> {
    let engine = app
        .engine
        .lock()
        .ok()
        .and_then(|guard| guard.clone())
        .ok_or_else(|| "引擎未启动".to_string())?;
    app.rt.block_on(refresh_with(engine.core(), engine.credentials().clone()))
}

/// 兜底 tick：每 60s 从 core 重放一次全局配置（值未变则零开销）。
pub fn spawn_tick(app: &Arc<App>) {
    let runtime = app.rt.handle().clone();
    let app = Arc::clone(app);
    let spawned = runtime.spawn(async move {
        let mut interval = tokio::time::interval(REFRESH_INTERVAL);
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            interval.tick().await;
            let Some(engine) = app
                .engine
                .lock()
                .ok()
                .and_then(|guard| guard.clone())
            else {
                continue;
            };
            if let Err(error) = refresh_with(engine.core(), engine.credentials().clone()).await {
                eprintln!("[dbx-mail] 代理配置兜底刷新失败：{error}");
            }
        }
    });
    // 任务自身常驻（与进程同生命周期），JoinHandle 直接丢弃。
    drop(spawned);
}

/// backend 侧 HTTPS 客户端（reqwest 0.12）的代理解析器。
///
/// 每个请求（含重定向每一跳）询问 core 的 `http_proxy(Owner::App, url)`：
/// - Direct → `None`（直连）；
/// - Manual → 手动代理（带凭据与 bypass；http→CONNECT、socks5h→SOCKS5，
///   依赖 backend reqwest 开启的 `socks` feature——该 feature 为空标记，
///   SOCKS 实现在 reqwest 内部，不新增依赖）；
/// - System → 系统源（scutil / 环境变量），由 core `Environment` 保证
///   与 reqwest 默认环境变量行为一致（`.proxy()` 会关掉 reqwest 自带的
///   环境变量探测，core 侧补齐）。
pub fn client_proxy() -> reqwest::Proxy {
    reqwest::Proxy::custom(move |url| proxy::http_proxy(proxy::Owner::App, url))
}

#[cfg(test)]
mod tests {
    use super::*;
    use flectar_mail_core::net::proxy::{ManualProxy, ProxyKind};
    use reqwest::Url;

    /// 这些测试改动进程级全局配置，用同一把锁串行化，结束时还原默认 System。
    static TEST_LOCK: Mutex<()> = Mutex::new(());

    struct Restore;
    impl Drop for Restore {
        fn drop(&mut self) {
            proxy::set_app(AppProxy::System);
        }
    }

    fn manual(kind: ProxyKind, user: &str, bypass: &str) -> ManualProxy {
        ManualProxy {
            kind,
            host: "proxy.example.com".to_owned(),
            port: 8080,
            user: user.to_owned(),
            bypass: bypass.to_owned(),
        }
    }

    #[test]
    fn direct_mode_routes_everything_direct() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let _restore = Restore;
        apply(AppProxy::Direct).unwrap();
        let routes = proxy::mail_routes(proxy::Owner::App, "imaps", "imap.example.com", 993);
        assert_eq!(routes, vec![proxy::Route::Direct]);
        let url = Url::parse("https://graph.microsoft.com/v1.0/me").unwrap();
        assert_eq!(proxy::http_proxy(proxy::Owner::App, &url), None);
    }

    #[test]
    fn manual_http_with_bypass_and_credentials() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let _restore = Restore;
        let entry = Manual::new(&manual(ProxyKind::Http, "alice", "example.com"), Some("secret".into()));
        apply(AppProxy::Manual(entry)).unwrap();
        // bypass 之外走代理。
        let routes = proxy::mail_routes(proxy::Owner::App, "smtp", "mail.other.net", 587);
        assert!(matches!(routes.first(), Some(proxy::Route::Proxy(_))));
        // bypass 名单内（域名及其子域）直连。
        let routes = proxy::mail_routes(proxy::Owner::App, "smtp", "imap.example.com", 993);
        assert_eq!(routes, vec![proxy::Route::Direct]);
        // HTTP(S) 请求同样解析到代理地址（不打印、不断言凭据内容）。
        let url = Url::parse("https://graph.microsoft.com/v1.0/me").unwrap();
        let via = proxy::http_proxy(proxy::Owner::App, &url).unwrap();
        assert_eq!(via.host_str(), Some("proxy.example.com"));
        assert_eq!(via.port(), Some(8080));
    }

    #[test]
    fn manual_socks5_routes_mail_and_http() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let _restore = Restore;
        let entry = Manual::new(&manual(ProxyKind::Socks5, "", ""), None);
        apply(AppProxy::Manual(entry)).unwrap();
        let routes = proxy::mail_routes(proxy::Owner::App, "imaps", "imap.example.net", 993);
        assert!(matches!(routes.first(), Some(proxy::Route::Proxy(_))));
        let url = Url::parse("https://graph.microsoft.com/v1.0/me").unwrap();
        let via = proxy::http_proxy(proxy::Owner::App, &url).unwrap();
        assert_eq!(via.host_str(), Some("proxy.example.com"));
    }

    #[test]
    fn system_mode_loopback_and_unconfigured_stay_direct() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let _restore = Restore;
        apply(AppProxy::System).unwrap();
        // 回环永远直连（core Bypass 固有语义，测试环境无系统源/环境变量干扰）。
        let routes = proxy::mail_routes(proxy::Owner::App, "imaps", "127.0.0.1", 993);
        assert_eq!(routes, vec![proxy::Route::Direct]);
    }

    #[test]
    fn refresh_is_idempotent_and_keeps_last_value() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let _restore = Restore;
        apply(AppProxy::Direct).unwrap();
        // 相同值不再触发 set_app（只验证不报错；generation 语义由 core 测试保证）。
        apply(AppProxy::Direct).unwrap();
        apply(AppProxy::System).unwrap();
    }

    #[test]
    fn client_proxy_builds_a_client() {
        // 编译层回归：带自定义代理解析器的 reqwest 客户端可正常构建
        // （不发起网络请求）。
        let built = reqwest::Client::builder().proxy(client_proxy()).build();
        assert!(built.is_ok(), "带代理的客户端构建失败：{built:?}");
    }
}

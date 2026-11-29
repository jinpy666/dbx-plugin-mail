//! 系统代理探测：macOS 走 `scutil --proxy`，其余平台走环境变量兜底。
//!
//! 实现 core 的 `SystemProxies` trait（`lookup(&Url) -> Vec<Url>`）。经
//! `proxy_state::install()` 用 `proxy::set_system_source` 安装后，core 的
//! System 模式即覆盖 macOS 系统代理：
//! - 只认 HTTP/HTTPS 代理，忽略 SOCKS（与宿主行为一致）；
//! - `ExceptionsList` 用 core 的 `Bypass::parse_wildcards` 解析（裸名只指
//!   该主机、`*.example.com` 通配、CIDR 等），回环地址无论如何都直连；
//! - `ExcludeSimpleHostnames` 等价于绕过不带点的主机名；
//! - 环境变量在 core 的 `chosen()` 里优先于本源，这里的兜底只保证本模块
//!   被独立使用（如测试/直连调用方）时语义同样完整。
//!
//! Windows / Linux：没有统一的系统代理读取入口（注册表 / gsettings / 各
//! 桌面门户各不相同），仅环境变量兜底（HTTP_PROXY / HTTPS_PROXY /
//! ALL_PROXY / NO_PROXY，core 的 `Environment` 负责解析）。
//!
//! 测试约定：解析器是纯函数（`ScutilConfig::parse` / `answers`），单元
//! 测试不产生进程派生，也不读环境变量。

use std::sync::Mutex;
use std::time::{Duration, Instant};

use flectar_mail_core::net::proxy::{Bypass, Environment, SystemProxies};
use reqwest::Url;

/// scutil 结果缓存时长：core 侧 `Cached` 已按连接目标做 60s 缓存，这里的
/// 共享缓存把多个目标收敛为每 TTL 至多一次 `scutil` 派生。
const TTL: Duration = Duration::from_secs(60);

/// macOS 系统代理（`scutil --proxy` 的解析结果）。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ScutilConfig {
    http: Option<(String, u16)>,
    https: Option<(String, u16)>,
    /// ExceptionsList 原文（逗号连接），交给 core 的 Bypass 解析。
    exceptions: String,
    /// ExcludeSimpleHostnames：绕过不带点的主机名。
    exclude_simple_hostnames: bool,
}

impl ScutilConfig {
    /// 解析 `scutil --proxy` 输出。数组（ExceptionsList）按 `N : 值` 行收集，
    /// 其余键值对按 `Key : Value` 读取；键序无关（scutil 里 Port 在 Proxy 之前
    /// 与之后都出现过），最终以「启用 + 地址 + 非零端口」齐全为准。
    pub fn parse(text: &str) -> Self {
        /// 单协议的中间态：Enable / 地址 / 端口分开记，最后合成。
        #[derive(Default)]
        struct Draft {
            enabled: bool,
            host: String,
            port: u16,
        }
        let mut http = Draft::default();
        let mut https = Draft::default();
        let mut config = Self::default();
        let mut in_exceptions = false;
        for line in text.lines() {
            let line = line.trim();
            if line == "}" {
                in_exceptions = false;
                continue;
            }
            let Some((key, value)) = line.split_once(':') else {
                continue;
            };
            let key = key.trim();
            let value = value.trim();
            match key {
                "ExceptionsList" => in_exceptions = value == "<array> {",
                "ExcludeSimpleHostnames" => config.exclude_simple_hostnames = value == "1",
                "HTTPEnable" => http.enabled = value == "1",
                "HTTPPort" => http.port = value.parse().unwrap_or(0),
                "HTTPProxy" => http.host = value.to_owned(),
                "HTTPSEnable" => https.enabled = value == "1",
                "HTTPSPort" => https.port = value.parse().unwrap_or(0),
                "HTTPSProxy" => https.host = value.to_owned(),
                _ => {
                    if in_exceptions && key.chars().all(|c| c.is_ascii_digit()) {
                        if !config.exceptions.is_empty() {
                            config.exceptions.push_str(", ");
                        }
                        config.exceptions.push_str(value);
                    }
                }
            }
        }
        // SOCKS（SOCKSEnable/SOCKSProxy/SOCKSPort）与宿主一致直接忽略。
        let finish = |draft: &Draft| {
            if draft.enabled && !draft.host.is_empty() && draft.port != 0 {
                Some((draft.host.clone(), draft.port))
            } else {
                None
            }
        };
        config.http = finish(&http);
        config.https = finish(&https);
        config
    }

    /// 异常列表（NO_PROXY 风格）文本。
    #[allow(dead_code)] // 诊断用访问器；单测里使用
    pub fn exceptions(&self) -> &str {
        &self.exceptions
    }
}

/// 把地址端口拼成 `http://host:port`（IPv6 加方括号）。
fn proxy_url(host: &str, port: u16) -> Option<Url> {
    let host = host.trim();
    if host.is_empty() || port == 0 {
        return None;
    }
    let address = if host.contains(':') && !host.starts_with('[') {
        format!("http://[{host}]:{port}")
    } else {
        format!("http://{host}:{port}")
    };
    Url::parse(&address).ok()
}

/// 当前系统代理（带 TTL 缓存的 scutil 读取；失败按空配置缓存一个 TTL，
/// 避免反复派生）。
fn current() -> ScutilConfig {
    static CACHE: Mutex<Option<(Instant, ScutilConfig)>> = Mutex::new(None);
    let mut cache = CACHE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some((at, config)) = cache.as_ref() {
        if at.elapsed() < TTL {
            return config.clone();
        }
    }
    let config = read_scutil();
    *cache = Some((Instant::now(), config.clone()));
    config
}

/// 派生 `scutil --proxy` 并解析；非 macOS 或读取失败返回空配置
/// （此时 lookup 落到环境变量兜底）。
#[cfg(target_os = "macos")]
fn read_scutil() -> ScutilConfig {
    match std::process::Command::new("scutil").arg("--proxy").output() {
        Ok(output) if output.status.success() => {
            ScutilConfig::parse(&String::from_utf8_lossy(&output.stdout))
        }
        _ => ScutilConfig::default(),
    }
}

#[cfg(not(target_os = "macos"))]
fn read_scutil() -> ScutilConfig {
    ScutilConfig::default()
}

/// 安装进 core 的系统代理源。
pub struct HostProxies;

/// 纯函数核心：给定 scutil 配置回答某个连接的代理 URL（可测，无 I/O）。
fn answers(config: &ScutilConfig, url: &Url) -> Vec<Url> {
    let scheme = url.scheme();
    // 系统代理只用于网页协议；邮件协议不经系统 HTTP 代理
    // （与 core 路由语义及宿主一致）。
    if scheme != "http" && scheme != "https" {
        return Vec::new();
    }
    let Some(host) = url.host_str() else {
        return Vec::new();
    };
    let mut list = config.exceptions.clone();
    if config.exclude_simple_hostnames {
        if !list.is_empty() {
            list.push_str(", ");
        }
        list.push_str("<local>");
    }
    if Bypass::parse_wildcards(&list).skips(host) {
        return Vec::new();
    }
    let entry = match scheme {
        "http" => config.http.clone(),
        _ => config.https.clone(),
    };
    entry
        .and_then(|(host, port)| proxy_url(&host, port))
        .into_iter()
        .collect()
}

impl SystemProxies for HostProxies {
    fn lookup(&self, url: &Url) -> Vec<Url> {
        let config = current();
        let found = answers(&config, url);
        if !found.is_empty() {
            return found;
        }
        // scutil 没有答案（非 macOS / 未启用 / 被绕过）→ 环境变量兜底。
        Environment::read().lookup(url)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_all_enabled_with_exceptions() {
        let text = "<dictionary> {\n  AllowPostEnable : 0\n  HTTPEnable : 1\n  HTTPPort : 8080\n  HTTPProxy : proxy.corp.example.com\n  HTTPSEnable : 1\n  HTTPSPort : 8443\n  HTTPSProxy : secure.corp.example.com\n  SOCKSEnable : 0\n  SOCKSPort : 1080\n  SOCKSProxy : 127.0.0.1\n  ExceptionsList : <array> {\n    0 : *.local\n    1 : 169.254/16\n    2 : intranet.corp.example.com\n  }\n  ExcludeSimpleHostnames : 0\n}\n";
        let config = ScutilConfig::parse(text);
        assert_eq!(
            config.http,
            Some(("proxy.corp.example.com".to_owned(), 8080))
        );
        assert_eq!(
            config.https,
            Some(("secure.corp.example.com".to_owned(), 8443))
        );
        // SOCKS 与宿主一致被忽略（解析器只收 HTTP/HTTPS）。
        let bypass = Bypass::parse_wildcards(config.exceptions());
        assert!(bypass.skips("printer.local"));
        assert!(bypass.skips("169.254.1.7"));
        assert!(bypass.skips("intranet.corp.example.com"));
        assert!(!bypass.skips("imap.example.com"));
    }

    #[test]
    fn parses_https_only() {
        let text = "<dictionary> {\n  HTTPEnable : 0\n  HTTPSEnable : 1\n  HTTPSPort : 3129\n  HTTPSProxy : 10.0.0.2\n}\n";
        let config = ScutilConfig::parse(text);
        assert_eq!(config.http, None);
        assert_eq!(config.https, Some(("10.0.0.2".to_owned(), 3129)));
    }

    #[test]
    fn disabled_and_partial_entries_yield_empty() {
        let text = "<dictionary> {\n  HTTPEnable : 0\n  HTTPPort : 8080\n  HTTPProxy : proxy.corp.example.com\n  HTTPSProxy : 10.0.0.2\n}\n";
        let config = ScutilConfig::parse(text);
        // Enable=0 清空；HTTPSProxy 缺 HTTPSPort 配不成对，同样为空。
        assert_eq!(config.http, None);
        assert_eq!(config.https, None);
    }

    #[test]
    fn exclude_simple_hostnames_bypasses_dotless_names() {
        let text = "<dictionary> {\n  HTTPEnable : 1\n  HTTPPort : 8080\n  HTTPProxy : proxy.corp.example.com\n  ExcludeSimpleHostnames : 1\n}\n";
        let config = ScutilConfig::parse(text);
        let url = Url::parse("http://nas:80/").unwrap();
        assert_eq!(answers(&config, &url), Vec::new());
        let url = Url::parse("http://example.com/").unwrap();
        assert_eq!(
            answers(&config, &url),
            vec![Url::parse("http://proxy.corp.example.com:8080").unwrap()]
        );
    }

    #[test]
    fn answers_respect_scheme_and_loopback() {
        let config = ScutilConfig::parse(
            "<dictionary> {\n  HTTPEnable : 1\n  HTTPPort : 8080\n  HTTPProxy : 127.0.0.1\n}\n",
        );
        // HTTPS 未配置 → https 请求不走 http 代理。
        let url = Url::parse("https://graph.microsoft.com/v1.0/me").unwrap();
        assert_eq!(answers(&config, &url), Vec::new());
        let url = Url::parse("http://example.com/").unwrap();
        assert_eq!(
            answers(&config, &url),
            vec![Url::parse("http://127.0.0.1:8080").unwrap()]
        );
        // 回环目标永远直连（core Bypass 的固有语义）。
        let url = Url::parse("http://127.0.0.1:9/").unwrap();
        assert_eq!(answers(&config, &url), Vec::new());
    }

    #[test]
    fn non_web_schemes_never_go_through_system_proxy() {
        let config = ScutilConfig::parse(
            "<dictionary> {\n  HTTPEnable : 1\n  HTTPPort : 8080\n  HTTPProxy : 127.0.0.1\n}\n",
        );
        let url = Url::parse("imaps://imap.example.com:993").unwrap();
        assert_eq!(answers(&config, &url), Vec::new());
    }

    #[test]
    fn ipv6_proxy_host_gets_brackets() {
        let config = ScutilConfig::parse(
            "<dictionary> {\n  HTTPEnable : 1\n  HTTPPort : 8080\n  HTTPProxy : ::1\n}\n",
        );
        let url = Url::parse("http://example.com/").unwrap();
        assert_eq!(
            answers(&config, &url),
            vec![Url::parse("http://[::1]:8080").unwrap()]
        );
    }
}

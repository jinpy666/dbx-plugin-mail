//! TLS 拨号：rustls + 系统根证书（失败时退回内置 Mozilla 根证书）。
//!
//! 使用系统证书库，企业网络的 TLS 检查代理也能正常工作；
//! 不校验证书开关一律不提供，避免把密码交给中间人。
//!
//! TCP 拨号统一走 core 代理子系统（`proxy::connect_for`）：无代理配置时
//! 行为与裸 `TcpStream::connect` 等价（core 的 `connect_tcp` 还带
//! happy-eyeballs 与 nodelay）；配置了代理时先建隧道再跑协议与 TLS，
//! TLS 的 SNI/证书校验始终用**逻辑主机名**（即 `wrap` 的 `host` 参数），
//! 与代理主机无关。

use std::sync::{Arc, OnceLock};
use std::time::Duration;

use flectar_mail_core::net::proxy;
use rustls::{ClientConfig, RootCertStore};
use rustls_pki_types::ServerName;
use tokio::net::TcpStream;
use tokio_rustls::client::TlsStream;
use tokio_rustls::TlsConnector;

/// 连接超时
const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);

/// 进程级 ClientConfig
fn config() -> Arc<ClientConfig> {
    static CONFIG: OnceLock<Arc<ClientConfig>> = OnceLock::new();
    CONFIG
        .get_or_init(|| {
            let _ = rustls::crypto::ring::default_provider().install_default();
            let mut roots = RootCertStore::empty();
            match rustls_native_certs::load_native_certs() {
                result => {
                    for cert in result.certs {
                        let _ = roots.add(cert);
                    }
                }
            }
            if roots.is_empty() {
                roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
            }
            Arc::new(
                ClientConfig::builder()
                    .with_root_certificates(roots)
                    .with_no_client_auth(),
            )
        })
        .clone()
}

/// 解析服务器名（主机名或 IP）
fn server_name(host: &str) -> Result<ServerName<'static>, String> {
    ServerName::try_from(host.to_string()).map_err(|_| format!("服务器名称非法：{host}"))
}

/// 明文 TCP 拨号（经 core 代理子系统；直连/隧道由全局配置决定）。
///
/// `scheme` 向系统代理设置描述协议（如 `imap` / `imaps` / `smtp`），
/// 仅影响 System 模式下按协议挑代理的语义。
async fn dial(scheme: &str, host: &str, port: u16) -> Result<TcpStream, String> {
    let address = format!("{host}:{port}");
    let tcp = tokio::time::timeout(
        CONNECT_TIMEOUT,
        proxy::connect_for(proxy::Owner::App, scheme, host, port),
    )
    .await
    .map_err(|_| format!("连接 {address} 超时"))?
    .map_err(|error| format!("连接 {address} 失败：{error}"))?;
    Ok(tcp)
}

/// 建立 TCP 连接并完成 TLS 握手（隐式 TLS，如 993 / 465）
pub async fn connect(host: &str, port: u16, scheme: &str) -> Result<TlsStream<TcpStream>, String> {
    let tcp = dial(scheme, host, port).await?;
    wrap(host, tcp).await
}

/// 在已有 TCP 连接上升级为 TLS（STARTTLS 用）
pub async fn wrap(host: &str, tcp: TcpStream) -> Result<TlsStream<TcpStream>, String> {
    let connector = TlsConnector::from(config());
    connector
        .connect(server_name(host)?, tcp)
        .await
        .map_err(|error| format!("TLS 握手失败：{error}"))
}

/// 建立到服务器的明文 TCP 连接（STARTTLS / 代理隧道的起点）
pub async fn connect_plain(host: &str, port: u16, scheme: &str) -> Result<TcpStream, String> {
    dial(scheme, host, port).await
}

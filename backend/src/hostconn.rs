//! DBX 宿主连接管理（connection-provider）生命周期。
//!
//! 宿主在连接管理器里创建的邮件连接走这里：`connection/test` 探测、
//! `connection/connect` 幂等建会话并复用既有同步引擎、
//! `connection/disconnect` 停会话但保留本地缓存、`connection/action`
//! 处理宿主表单的自定义动作（W10：`prefill-preset` 预填）。
//!
//! 关键语义（详见 docs/PROTOCOL_MAIL_V2.zh-CN.md 的 connection/*）：
//! - Secret 只出现在生命周期请求的 `connection` 对象里，本模块把密码放进
//!   **内存会话表**（`App::host_sessions`），绝不写入 SecretStore / SQLite；
//!   `App::load_password` 会话优先，同步引擎因此零改动。SMTP 独立凭据
//!   （`smtp_username` config / `smtp_password` secret，W10）同样只进会话。
//! - `runtime.host` / `runtime.port` 是宿主代理后的收信最终逻辑端点
//!   （IMAP/POP3 共用同一对 binding host/port 字段），持久化为账户行的
//!   `imap_host/imap_port`（同步引擎只读库）；SMTP 由 sidecar 直接出网
//!   （宿主只代理单一端点）。JMAP 没有收信主机/端口，走 `jmap_url`
//!   会话发现，无 SMTP 区。
//! - Graph 双模式：`auth_mode=browser` 只建授权壳（浏览器授权仍在插件内向导
//!   完成）；`auth_mode=app` 纯后台接入（client_credentials），client secret 走
//!   binding:"secret" → 内存会话，连接后即可直接同步。

use std::collections::HashMap;
use std::sync::Arc;

use serde_json::{json, Value};

use crate::accounts;
use crate::db;
use crate::model::{Account, ProviderPreset};
use crate::sync;
use crate::App;

/// 一条宿主连接的活跃会话。密码与 client secret 只在内存里，随 disconnect 一起丢弃。
pub struct HostSession {
    pub connection_id: String,
    pub account_id: i64,
    /// 宿主 Secret Store 下发的密码（收信与 SMTP 共用），不落盘
    pub password: String,
    /// 纯后台 Graph 账户的 client secret（binding:"secret" 下发），不落盘
    pub client_secret: String,
    /// SMTP 独立用户名（binding:"config"，W10）：空 = 沿用账户登录用户名
    pub smtp_username: String,
    /// SMTP 独立密码（binding:"secret"，W10）：空 = 沿用账户密码，不落盘
    pub smtp_password: String,
}

/// 从生命周期参数解析出的建会话所需信息
///
/// 不派生 `Debug`：它带着密码与 client secret，任何一处 `{:?}` 都会把它们
/// 打进日志或错误信息；下面的手写实现把这几项抹掉。
pub struct Spec {
    pub connection_id: String,
    /// 收信协议：imap / pop3 / jmap / graph（表单 kind 归一化后）
    pub kind: String,
    pub account: Account,
    pub password: String,
    /// 纯后台 Graph 的 client secret（仅存内存会话）
    pub client_secret: String,
    /// kind=jmap 的会话地址（external_config.jmap_url，https:// 开头）
    pub jmap_url: String,
    /// SMTP 独立用户名（空 = 沿用账户登录用户名）
    pub smtp_username: String,
    /// SMTP 独立密码（空 = 沿用账户密码）
    pub smtp_password: String,
}

impl std::fmt::Debug for Spec {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let redact = |value: &str| if value.is_empty() { "" } else { "<redacted>" };
        f.debug_struct("Spec")
            .field("connection_id", &self.connection_id)
            .field("kind", &self.kind)
            .field("account", &self.account)
            .field("password", &redact(&self.password))
            .field("client_secret", &redact(&self.client_secret))
            .field("jmap_url", &self.jmap_url)
            .field("smtp_username", &self.smtp_username)
            .field("smtp_password", &redact(&self.smtp_password))
            .finish()
    }
}

/* ---------------- 会话表（connect 幂等的核心，独立出来便于单测） ---------------- */

/// 插入会话；同 `connection.id` 已存在时覆盖并返回 true（幂等语义）
pub(crate) fn upsert_session(
    sessions: &mut HashMap<String, HostSession>,
    session: HostSession,
) -> bool {
    sessions.insert(session.connection_id.clone(), session).is_some()
}

/// 移除会话，返回被移除的会话（不存在则 None，disconnect 幂等）
pub(crate) fn remove_session(
    sessions: &mut HashMap<String, HostSession>,
    connection_id: &str,
) -> Option<HostSession> {
    sessions.remove(connection_id)
}

/// 供 `App::load_password` 优先查：宿主连接会话的密码（内存）
pub fn session_password(app: &App, account_id: i64) -> Option<String> {
    let sessions = app.host_sessions.lock().unwrap_or_else(|e| e.into_inner());
    sessions
        .values()
        .find(|session| session.account_id == account_id)
        .map(|session| session.password.clone())
}

/// 供 `oauth::access_token` 纯后台路径优先查：宿主连接会话的 client_secret（内存）
pub fn session_client_secret(app: &App, account_id: i64) -> Option<String> {
    let sessions = app.host_sessions.lock().unwrap_or_else(|e| e.into_inner());
    sessions
        .values()
        .find(|session| session.account_id == account_id)
        .map(|session| session.client_secret.clone())
        .filter(|secret| !secret.is_empty())
}

/// 供 legacy 发送/测试路径取宿主会话的 SMTP 独立凭据（W10）：
/// 返回会话里存的**原始** (smtp_username, smtp_password)，可能部分为空；
/// 调用方按「空用户名回落登录用户名、空密码回落账户密码」合并。
/// 非宿主账户 / 未填独立凭据返回 None，行为与旧版完全一致。
pub fn session_smtp_pair(app: &App, account_id: i64) -> Option<(String, String)> {
    let sessions = app.host_sessions.lock().unwrap_or_else(|e| e.into_inner());
    sessions
        .values()
        .find(|session| session.account_id == account_id)
        .map(|session| (session.smtp_username.clone(), session.smtp_password.clone()))
        .filter(|(username, password)| !username.is_empty() || !password.is_empty())
}

/* ---------------- 生命周期参数解析（纯函数，可单测） ---------------- */

fn obj<'a>(value: &'a Value, key: &str) -> &'a Value {
    value.get(key).unwrap_or(&Value::Null)
}

fn text(value: &Value, key: &str) -> String {
    value
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_string()
}

/// 数字字段：接受 number，容忍字符串数字；非法/缺失返回 0
fn number(value: &Value, key: &str) -> i64 {
    match value.get(key) {
        Some(Value::Number(n)) => n.as_i64().unwrap_or(0),
        Some(Value::String(s)) => s.trim().parse().unwrap_or(0),
        _ => 0,
    }
}

/// binding:"config" 字段（external_config.<key>，缺失/形状不对时当缺省）
fn config_text(connection: &Value, key: &str) -> String {
    text(obj(connection, "external_config"), key)
}

fn config_number(connection: &Value, key: &str) -> i64 {
    number(obj(connection, "external_config"), key)
}

/// binding:"secret" 字段（connection_secrets.<key>），回退标准 password 字段
fn secret_text(connection: &Value, key: &str) -> String {
    let value = text(obj(connection, "connection_secrets"), key);
    if value.is_empty() {
        text(connection, "password")
    } else {
        value
    }
}

/// 生命周期参数 → 账户参数（与 `accounts::account_from_params` 同形的 Account）
pub fn spec_from_lifecycle(params: &Value) -> Result<Spec, String> {
    let connection = obj(params, "connection");
    if !connection.is_object() {
        return Err("缺少 connection 对象".into());
    }
    let connection_id = text(connection, "id");
    if connection_id.is_empty() {
        return Err("缺少 connection.id".into());
    }

    let username = text(connection, "username");

    // 邮箱是本地账户行的唯一标识；缺省时接受「用户名即邮箱」的常见形态
    let email = {
        let value = config_text(connection, "email");
        if value.is_empty() {
            let fallback = username.clone();
            if fallback.contains('@') {
                fallback
            } else {
                return Err("请填写邮箱地址".into());
            }
        } else {
            value
        }
    };

    // kind=graph：Microsoft 365 / Outlook.com（Graph）账户。
    // browser：宿主表单只建账户壳，浏览器交互授权仍在插件内向导 /「重新授权」里完成；
    // app：纯后台接入（client_credentials），secret 走 binding:"secret"（内存会话），
    //      连接后即可直接同步，无需任何浏览器交互。
    let kind = {
        let value = config_text(connection, "kind");
        if value.is_empty() {
            "imap".into()
        } else {
            value.to_lowercase()
        }
    };
    if !matches!(kind.as_str(), "imap" | "pop3" | "jmap" | "graph") {
        return Err(format!("kind 需要是 imap / pop3 / jmap / graph：{kind}"));
    }
    if kind == "graph" {
        let client_id = config_text(connection, "client_id");
        if client_id.is_empty() {
            return Err("请填写 Azure 应用的 Client ID（授权在插件内完成）".into());
        }
        let tenant_id = {
            let value = config_text(connection, "tenant_id");
            if value.is_empty() {
                "common".into()
            } else {
                value
            }
        };
        let auth_mode = {
            let value = config_text(connection, "auth_mode");
            if value.is_empty() {
                "browser".into()
            } else {
                value.to_lowercase()
            }
        };
        let (auth_type, client_secret, user_id, sync_enabled) = if auth_mode == "app" {
            let secret = secret_text(connection, "client_secret");
            if secret.is_empty() {
                return Err("纯后台接入需要填写 Azure 应用的 Client Secret".into());
            }
            // 应用令牌无 /me 语义：留空时按「邮箱即 UPN」的常见形态兜底
            let user = {
                let value = config_text(connection, "user_id");
                if value.is_empty() {
                    email.clone()
                } else {
                    value
                }
            };
            (crate::model::AUTH_TYPE_APP_ONLY.to_string(), secret, user, true)
        } else {
            ("oauth2".to_string(), String::new(), String::new(), false)
        };
        let account = Account {
            id: 0,
            display_name: {
                let value = text(connection, "name");
                if value.is_empty() {
                    email.split('@').next().unwrap_or("").to_string()
                } else {
                    value
                }
            },
            email: email.clone(),
            username: if username.is_empty() {
                email.clone()
            } else {
                username
            },
            provider: "graph".into(),
            auth_type,
            tenant_id,
            client_id,
            user_id,
            // Graph 不走 IMAP/SMTP 传输，服务器字段仅作占位（与向导一致）
            imap_host: "graph.microsoft.com".into(),
            imap_port: 993,
            imap_security: "tls".into(),
            smtp_host: "graph.microsoft.com".into(),
            smtp_port: 465,
            smtp_security: "tls".into(),
            signature: String::new(),
            color: "#e8660c".into(),
            // browser：未授权前不进周期巡检，避免后台报错；授权流程按需启用。
            // app：纯后台无需浏览器授权，连接后即可周期同步。
            sync_enabled,
            sync_interval: 5,
            last_sync_at: 0,
            last_error: String::new(),
            host_bound: true,
            host_connection_id: connection_id.clone(),
            // 宿主连接账户不带 v2 引擎的连接设置回填（W8-B1），一律缺省。
            protocol: None,
            incoming_login: None,
            smtp_login: None,
            smtp_username: None,
            trusted_certificate_pem: None,
            receive_only: None,
        };
        return Ok(Spec {
            connection_id,
            kind,
            account,
            password: String::new(),
            client_secret,
            jmap_url: String::new(),
            smtp_username: String::new(),
            smtp_password: String::new(),
        });
    }

    // ---- kind=jmap：没有收信主机/端口，走 jmap_url 会话发现；发信由 JMAP ----
    // ---- 自身的 EmailSubmission 完成，无 SMTP 区（与向导 createJmap 一致） ----
    if kind == "jmap" {
        // 服务商预制（W11）：选了具体厂商时端点由预制决定（表单在预制
        // 模式下隐藏 jmap_url），没有公开 JMAP 的厂商给出可操作指引。
        let provider_key = config_text(connection, "provider");
        let jmap_url = if provider_key.is_empty() || provider_key == "custom" {
            let value = config_text(connection, "jmap_url");
            if value.is_empty() {
                return Err("请填写 JMAP 服务地址".into());
            }
            value
        } else {
            let preset = accounts::preset_by_key(&provider_key).ok_or_else(|| {
                format!("未知服务商：{provider_key}，请从列表选择厂商或选「Manual」手动填写")
            })?;
            let url = preset.jmap_url.clone();
            if url.is_empty() {
                return Err(format!(
                    "{} 未提供公开 JMAP 服务，请把账户类型改回 IMAP 或选「Manual」手动填写",
                    preset.label
                ));
            }
            url
        };
        if !(jmap_url.starts_with("https://") || jmap_url.starts_with("http://")) {
            return Err("JMAP 服务地址需以 http(s):// 开头".into());
        }
        let password = secret_text(connection, "password");
        if password.is_empty() {
            return Err("缺少密码".into());
        }
        let account = Account {
            id: 0,
            display_name: {
                let value = text(connection, "name");
                if value.is_empty() {
                    email.split('@').next().unwrap_or("").to_string()
                } else {
                    value
                }
            },
            email: email.clone(),
            // JMAP 一律用邮箱地址登录（表单也不单独收集用户名）
            username: email,
            provider: "jmap".into(),
            auth_type: "password".into(),
            tenant_id: String::new(),
            client_id: String::new(),
            user_id: String::new(),
            imap_host: String::new(),
            imap_port: 0,
            imap_security: "tls".into(),
            smtp_host: String::new(),
            smtp_port: 0,
            smtp_security: "tls".into(),
            signature: String::new(),
            color: "#e8660c".into(),
            sync_enabled: false,
            sync_interval: 5,
            last_sync_at: 0,
            last_error: String::new(),
            host_bound: true,
            host_connection_id: connection_id.clone(),
            protocol: Some("jmap".into()),
            incoming_login: None,
            smtp_login: None,
            smtp_username: None,
            trusted_certificate_pem: None,
            receive_only: None,
        };
        return Ok(Spec {
            connection_id,
            kind,
            account,
            password,
            client_secret: String::new(),
            jmap_url,
            smtp_username: String::new(),
            smtp_password: String::new(),
        });
    }

    // ---- kind=imap / pop3：收信端点共用 binding host/port 字段， ----
    // ---- runtime.*（宿主代理后的最终逻辑端点）优先，connection 兜底 ----
    let runtime = obj(params, "runtime");
    // 服务商预制（W11）：provider 选了具体厂商（非 Manual）时，服务器
    // 拓扑全部由预制决定——预制模式下表单隐藏了这些字段，邮箱 + 密码即
    // 完整录入；Manual（custom）保持完全手动。预制一律用完整邮箱登录、
    // 发信沿用账户密码；需要「仅收信」请选 Manual 并把 SMTP 留空。
    let preset = {
        let provider_key = config_text(connection, "provider");
        if provider_key.is_empty() || provider_key == "custom" {
            None
        } else {
            let preset = accounts::preset_by_key(&provider_key).ok_or_else(|| {
                format!("未知服务商：{provider_key}，请从列表选择厂商或选「Manual」手动填写")
            })?;
            if preset.provider == "graph" {
                return Err(format!(
                    "{} 走 Graph 授权：请把账户类型切换到「Microsoft 365 / Outlook.com (Graph)」，在插件内完成授权",
                    preset.label
                ));
            }
            Some(preset)
        }
    };
    let incoming_host = match &preset {
        Some(preset) => {
            let host = if kind == "pop3" {
                preset.pop3_host.clone()
            } else {
                preset.imap_host.clone()
            };
            if host.is_empty() {
                return Err(format!(
                    "{} 未提供 POP3 服务，请把账户类型改回 IMAP 或选「Manual」手动填写",
                    preset.label
                ));
            }
            host
        }
        None => {
            let value = text(runtime, "host");
            if value.is_empty() {
                text(connection, "host")
            } else {
                value
            }
        }
    };
    if incoming_host.is_empty() {
        return Err(if kind == "pop3" {
            "缺少 POP3 服务器地址".into()
        } else {
            "缺少 IMAP 服务器地址".into()
        });
    }
    let incoming_port = match &preset {
        Some(preset) => {
            let port = if kind == "pop3" {
                preset.pop3_port
            } else {
                preset.imap_port
            };
            if port > 0 {
                port
            } else if kind == "pop3" {
                995
            } else {
                993
            }
        }
        None => {
            let value = if number(runtime, "port") > 0 {
                number(runtime, "port")
            } else {
                number(connection, "port")
            };
            // 缺省按协议取常规 TLS 端口（IMAP 993 / POP3 995）
            if value > 0 {
                value
            } else if kind == "pop3" {
                995
            } else {
                993
            }
            .clamp(1, 65535) as u16
        }
    };

    let username = match &preset {
        // 预制一律用完整邮箱地址登录（与向导预设行为一致）
        Some(_) => email.clone(),
        None => {
            let value = text(connection, "username");
            if value.is_empty() {
                return Err("请填写登录用户名".into());
            }
            value
        }
    };

    let password = secret_text(connection, "password");
    if password.is_empty() {
        return Err("缺少密码".into());
    }

    // SMTP 独立凭据（W10）：用户名走 config；密码是独立 secret，
    // 不回落主密码——留空即「沿用账户密码」，与表单文案一致。
    // 预制（W11）：凭据完全沿用账户（用户名=邮箱、密码=账户密码），
    // 表单在预制模式下隐藏了独立凭据字段，这里强制置空走合并回落。
    let smtp_username = if preset.is_some() {
        String::new()
    } else {
        config_text(connection, "smtp_username")
    };
    let smtp_password = if preset.is_some() {
        String::new()
    } else {
        text(obj(connection, "connection_secrets"), "smtp_password")
    };

    // SMTP 可选（W10）：留空 = 仅收信账户，不配置发信；预制模式下由
    // 预制给出官方发信服务器（做仅收信账户请选 Manual 并留空 SMTP）。
    let (smtp_host, smtp_port, smtp_security) = match &preset {
        Some(preset) => (
            preset.smtp_host.clone(),
            preset.smtp_port,
            preset.smtp_security.clone(),
        ),
        None => {
            let host = config_text(connection, "smtp_host");
            let port = {
                let value = config_number(connection, "smtp_port");
                if value > 0 {
                    value
                } else {
                    465
                }
                .clamp(1, 65535)
            } as u16;
            let security = config_text(connection, "smtp_security");
            (host, port, security)
        }
    };

    let (provider, protocol) = if kind == "pop3" {
        ("pop3", Some("pop3".to_string()))
    } else {
        ("imap", None)
    };
    let account = Account {
        id: 0,
        display_name: {
            let value = text(connection, "name");
            if value.is_empty() {
                email.split('@').next().unwrap_or("").to_string()
            } else {
                value
            }
        },
        email,
        username,
        provider: provider.into(),
        auth_type: "password".into(),
        tenant_id: String::new(),
        client_id: String::new(),
        user_id: String::new(),
        imap_host: incoming_host,
        imap_port: incoming_port,
        imap_security: accounts::normalize_security(&match &preset {
            Some(preset) => preset.imap_security.clone(),
            None => config_text(connection, "security"),
        }),
        smtp_host,
        smtp_port,
        smtp_security: accounts::normalize_security(&smtp_security),
        signature: String::new(),
        color: "#e8660c".into(),
        // 周期巡检不感知内存会话，host 账户一律关掉自动同步；
        // 会话存活期间手动「立即同步」照常可用
        sync_enabled: false,
        sync_interval: 5,
        last_sync_at: 0,
        last_error: String::new(),
        host_bound: true,
        host_connection_id: connection_id.clone(),
        // v1 账户行的协议回填：pop3 落 protocol，imap 保持缺省（与向导一致）
        protocol,
        incoming_login: None,
        smtp_login: None,
        smtp_username: None,
        trusted_certificate_pem: None,
        receive_only: None,
    };

    Ok(Spec {
        connection_id,
        kind,
        account,
        password,
        client_secret: String::new(),
        jmap_url: String::new(),
        smtp_username,
        smtp_password,
    })
}

/* ---------------- 三个生命周期方法 + 表单动作 ---------------- */

/// SMTP 独立凭据的合并语义（W10）：用户名空回落登录用户名，密码空回落
/// 账户密码；两者都空 → None（完全共享，行为与旧版一致）。
fn smtp_credentials(spec: &Spec) -> Option<(String, String)> {
    if spec.smtp_username.is_empty() && spec.smtp_password.is_empty() {
        return None;
    }
    let username = if spec.smtp_username.is_empty() {
        spec.account.username.clone()
    } else {
        spec.smtp_username.clone()
    };
    let password = if spec.smtp_password.is_empty() {
        spec.password.clone()
    } else {
        spec.smtp_password.clone()
    };
    Some((username, password))
}

/// `connection/test`：复用 `sync::test_account`（IMAP 登录 + LIST + INBOX
/// STATUS + SMTP 探测）。按契约以 `{success, message}` 表达结果，
/// 即使探测失败也不抛 RPC error。
pub fn test(app: Arc<App>, params: &Value) -> Value {
    let spec = match spec_from_lifecycle(params) {
        Ok(spec) => spec,
        Err(error) => return json!({ "success": false, "message": error }),
    };
    // Graph 无 IMAP 端点可探测
    if spec.account.provider == "graph" {
        // 纯后台：换一次应用令牌即验证（凭据只比对，不回显）
        if spec.account.auth_type == crate::model::AUTH_TYPE_APP_ONLY {
            let fetched = app.rt.block_on(crate::oauth::client_credentials_token(
                &crate::oauth::authority_base(),
                &spec.account.tenant_id,
                &spec.account.client_id,
                &spec.client_secret,
            ));
            return match fetched {
                Ok(_) => json!({
                    "success": true,
                    "message": format!("应用令牌获取成功；纯后台访问 {}", spec.account.user_id),
                }),
                Err(error) => json!({ "success": false, "message": format!("连接失败：{error}") }),
            };
        }
        // 浏览器授权壳：授权与首拉都在插件内完成
        return json!({
            "success": true,
            "message": "Graph 账户无需连接测试；请打开邮件工作台完成 Microsoft 授权，之后即可收发",
        });
    }
    // POP3 / JMAP：没有可复用的 IMAP 探测通道（legacy 无 POP3/JMAP 客户端；
    // 默认引擎在建号/连接时完成凭据校验），诚实告知而不是拿 IMAP 探测误导
    if spec.kind == "pop3" {
        return json!({
            "success": true,
            "message": "POP3 账户：服务器与凭据将在「连接」时验证（需默认引擎）",
        });
    }
    if spec.kind == "jmap" {
        return json!({
            "success": true,
            "message": "JMAP 账户：会话地址与凭据将在「连接」时验证（需默认引擎）",
        });
    }
    // 独立凭据先落地成具名局部量，再借成 &str（防临时值悬垂）
    let smtp_owned = smtp_credentials(&spec);
    let smtp = smtp_owned
        .as_ref()
        .map(|(username, password)| (username.as_str(), password.as_str()));
    match app
        .rt
        .block_on(sync::test_account(&spec.account, &spec.password, smtp))
    {
        Ok(lines) => json!({ "success": true, "message": lines.join("；") }),
        Err(error) => json!({ "success": false, "message": format!("连接失败：{error}") }),
    }
}

/// `connection/connect`：幂等。以 `connection.id` 为 key 建立会话，
/// 复用文件夹发现与同步引擎；密码只进内存会话表。
pub fn connect(app: Arc<App>, params: &Value) -> Result<Value, String> {
    let spec = spec_from_lifecycle(params)?;

    // legacy 引擎只有 IMAP/Graph 同步栈；POP3/JMAP 在 legacy 模式明确降级
    // （默认 flectar 引擎在 engine::hostconn 里全支持，建号即校验）。
    if spec.kind == "pop3" || spec.kind == "jmap" {
        let kind_label = if spec.kind == "pop3" { "POP3" } else { "JMAP" };
        return Err(format!(
            "{kind_label} 账户需要默认（flectar）引擎；当前运行在 legacy 引擎，请改用 IMAP 或切换引擎"
        ));
    }

    // 幂等：同 connection.id 已有活跃会话且账户行还在 → 直接成功返回
    if let Some(account_id) = {
        let sessions = app.host_sessions.lock().unwrap_or_else(|e| e.into_inner());
        sessions.get(&spec.connection_id).map(|s| s.account_id)
    } {
        let existing = {
            let conn = app.db();
            db::account_get(&conn, account_id)
        };
        if let Ok(Some(row)) = existing {
            if row.host_bound {
                // 幂等返回前重应用 lifecycle spec：宿主编辑表单后会对同一连接重发
                // connect，端点/用户名/Graph 配置必须跟着更新；会话凭据随后刷新
                let account_id = ensure_account_row(&app, &spec)?;
                {
                    let mut sessions = app.host_sessions.lock().unwrap_or_else(|e| e.into_inner());
                    upsert_session(
                        &mut sessions,
                        HostSession {
                            connection_id: spec.connection_id.clone(),
                            account_id,
                            password: spec.password.clone(),
                            client_secret: spec.client_secret.clone(),
                            smtp_username: spec.smtp_username.clone(),
                            smtp_password: spec.smtp_password.clone(),
                        },
                    );
                }
                return Ok(json!({
                    "success": true,
                    "message": format!("已连接 {}", row.email),
                }));
            }
        }
        // 账户行被用户删掉或解除绑定：清掉旧会话，走正常建立流程
        let mut sessions = app.host_sessions.lock().unwrap_or_else(|e| e.into_inner());
        remove_session(&mut sessions, &spec.connection_id);
    }

    let account_id = ensure_account_row(&app, &spec)?;

    // 先入会话表：discover / sync 取密码走 load_password → 内存会话优先；
    // 纯后台 Graph 换令牌走 load_client_secret → 同样内存会话优先
    {
        let mut sessions = app.host_sessions.lock().unwrap_or_else(|e| e.into_inner());
        upsert_session(
            &mut sessions,
            HostSession {
                connection_id: spec.connection_id.clone(),
                account_id,
                password: spec.password.clone(),
                client_secret: spec.client_secret.clone(),
                smtp_username: spec.smtp_username.clone(),
                smtp_password: spec.smtp_password.clone(),
            },
        );
    }

    // Graph 无 IMAP 端点可探测
    if spec.account.provider == "graph" {
        if spec.account.auth_type == crate::model::AUTH_TYPE_APP_ONLY {
            // 纯后台：换一次应用令牌作会话验证；失败回滚会话（账户行保留便于重试）
            let fetched = app.rt.block_on(crate::oauth::client_credentials_token(
                &crate::oauth::authority_base(),
                &spec.account.tenant_id,
                &spec.account.client_id,
                &spec.client_secret,
            ));
            if let Err(error) = fetched {
                let mut sessions = app.host_sessions.lock().unwrap_or_else(|e| e.into_inner());
                remove_session(&mut sessions, &spec.connection_id);
                return Err(format!("连接失败：{error}"));
            }
            // 后台首拉，不阻塞 connect 返回；secret 取自内存会话
            {
                let app = Arc::clone(&app);
                std::thread::spawn(move || {
                    let _ = app.rt.block_on(sync::sync_account(
                        Arc::clone(&app),
                        account_id,
                        sync::SyncOptions::default(),
                    ));
                });
            }
            return Ok(json!({
                "success": true,
                "message": format!("已连接 {}（纯后台，访问 {}）", spec.account.email, spec.account.user_id),
            }));
        }
        // 浏览器授权壳：文件夹引导与首拉在插件内授权后进行
        return Ok(json!({
            "success": true,
            "message": format!("已连接 {}；请在插件内完成 Microsoft 授权", spec.account.email),
        }));
    }

    // 文件夹发现当作「会话可用」的验证；失败则回滚会话（账户行保留便于重试）
    if let Err(error) = accounts::discover(Arc::clone(&app), account_id) {
        let mut sessions = app.host_sessions.lock().unwrap_or_else(|e| e.into_inner());
        remove_session(&mut sessions, &spec.connection_id);
        return Err(format!("连接失败：{error}"));
    }

    // 后台首拉，不阻塞 connect 返回；密码取自内存会话
    {
        let app = Arc::clone(&app);
        std::thread::spawn(move || {
            let _ = app.rt.block_on(sync::sync_account(
                Arc::clone(&app),
                account_id,
                sync::SyncOptions::default(),
            ));
        });
    }

    Ok(json!({
        "success": true,
        "message": format!("已连接 {}", spec.account.email),
    }))
}

/// 确保账户行存在并绑定为 host 来源：按 host_connection_id → 按同 email →
/// 新建。同一邮箱与向导账户共享同一行（本地缓存也只有一份）。
fn ensure_account_row(app: &App, spec: &Spec) -> Result<i64, String> {
    // 先按宿主 connection.id 找，再按邮箱兜底；两查共用同一把 db 锁
    // （Mutex 不可重入，二次 app.db() 会死锁）
    let existing = {
        let conn = app.db();
        match db::account_by_host(&conn, &spec.connection_id) {
            Ok(row) => row,
            Err(error) => return Err(format!("读取账户失败：{error}")),
        }
        .or_else(|| {
            db::account_by_email(&conn, &spec.account.email)
                .map_err(|error| format!("读取账户失败：{error}"))
                .ok()
                .flatten()
        })
    };
    let conn = app.db();
    match existing {
        Some(row) => {
            // provider 必须一致：IMAP 连接不得接管 Graph 账户，反之亦然
            if row.provider == "graph" && spec.account.provider != "graph" {
                return Err(
                    "该邮箱已作为 Microsoft 365（Graph）账户存在，请在插件内用向导管理".into(),
                );
            }
            if row.provider != "graph" && spec.account.provider == "graph" {
                return Err(
                    "该邮箱已作为 IMAP 账户存在，无法改为 Microsoft 365（Graph）连接".into(),
                );
            }
            if row.provider == "graph" {
                if spec.account.auth_type == crate::model::AUTH_TYPE_APP_ONLY {
                    // 纯后台连接：宿主表单显式给出接入方式，落库 auth_type/user_id/tenant/client
                    db::account_apply_host(&conn, row.id, &spec.account, &spec.connection_id)
                        .map_err(|error| format!("保存账户失败：{error}"))?;
                } else {
                    // 浏览器授权壳：保留原 tenant/client 与授权状态，仅绑定连接标记
                    // （不动 OAuth 凭据），保证 byConnection 查得到该账户
                    db::account_bind_host(&conn, row.id, &spec.connection_id)
                        .map_err(|error| format!("保存账户失败：{error}"))?;
                }
                return Ok(row.id);
            }
            db::account_apply_host(&conn, row.id, &spec.account, &spec.connection_id)
                .map_err(|error| format!("保存账户失败：{error}"))?;
            Ok(row.id)
        }
        None => {
            let id = db::account_insert(&conn, &spec.account, "")
                .map_err(|error| format!("保存账户失败：{error}"))?;
            db::account_apply_host(&conn, id, &spec.account, &spec.connection_id)
                .map_err(|error| format!("保存账户失败：{error}"))?;
            Ok(id)
        }
    }
}

/// `connection/disconnect`：幂等。移除内存会话（密码随之丢弃）并复位 host
/// 标记；账户行与全部本地缓存保留（离线仍可读）。
pub fn disconnect(app: Arc<App>, params: &Value) -> Result<Value, String> {
    let connection_id = text(obj(params, "connection"), "id");
    if connection_id.is_empty() {
        return Err("缺少 connection.id".into());
    }
    let removed = {
        let mut sessions = app.host_sessions.lock().unwrap_or_else(|e| e.into_inner());
        remove_session(&mut sessions, &connection_id)
    };
    if let Some(session) = removed {
        let conn = app.db();
        db::account_unbind_host(&conn, session.account_id)
            .map_err(|error| format!("保存账户失败：{error}"))?;
    }
    Ok(json!({ "success": true }))
}

/* ---------------- connection/action（W10：prefill-preset 预填） ---------------- */

/// 按 kind 从预设取收信字段 `(host, port, security)`；预设不含该协议时 None。
/// jmap 走 jmap_url（没有主机/端口），不在此列。
fn preset_incoming(preset: &ProviderPreset, kind: &str) -> Option<(String, u16, String)> {
    match kind {
        "pop3" => (!preset.pop3_host.is_empty())
            .then(|| (preset.pop3_host.clone(), preset.pop3_port, preset.pop3_security.clone())),
        _ => (!preset.imap_host.is_empty())
            .then(|| (preset.imap_host.clone(), preset.imap_port, preset.imap_security.clone())),
    }
}

/// `connection/action`：宿主连接表单的自定义动作（引擎无关，纯本地数据）。
/// 当前只有一个 `prefill-preset`：按 provider（显式 key，manifest 的
/// provider select）或邮箱域名（provider=custom 时 `preset_for`）找到
/// 服务商预设，回填 `{host, port, security, smtp_*, username, jmap_url}`。
/// 点按即覆盖——按钮本身就是明确的填入意图，label/文案已说明会覆盖原值。
/// 响应形状对齐宿主 `plugin_connection_action_result`：
/// `{success, message?, fieldValues?}`，fieldValues 键必须是已声明字段且
/// 值通过字段类型校验（port 绑定字段必须 1-65535）。
pub fn action(params: &Value) -> Result<Value, String> {
    let action_id = text(obj(params, "action"), "id");
    if action_id != "prefill-preset" {
        return Err(format!("未知连接操作：{action_id}（当前仅支持 prefill-preset）"));
    }
    let connection = obj(params, "connection");
    let email = config_text(connection, "email");
    let provider_key = {
        let value = config_text(connection, "provider");
        if value.is_empty() {
            "custom".to_string()
        } else {
            value
        }
    };
    let kind = {
        let value = config_text(connection, "kind");
        if value.is_empty() {
            "imap".to_string()
        } else {
            value.to_lowercase()
        }
    };

    // 预设来源：显式 provider key 优先；custom/空时按邮箱域名猜
    let preset = if provider_key == "custom" {
        if !email.contains('@') {
            return Ok(json!({
                "success": true,
                "message": "请先填写邮箱地址（或从服务商列表选择），再点「按服务商填入服务器」",
                "fieldValues": {},
            }));
        }
        accounts::preset_for(&email)
    } else {
        accounts::presets()
            .into_iter()
            .find(|preset| preset.key == provider_key)
            // 未知 key（宿主已按 options 校验，这里只是防御）：回落域名匹配
            .or_else(|| accounts::preset_for(&email))
    };
    let Some(preset) = preset else {
        let domain = email.rsplit('@').next().unwrap_or("该邮箱");
        return Ok(json!({
            "success": true,
            "message": format!("未识别 {domain} 的服务商预设；请手动填写服务器地址"),
            "fieldValues": {},
        }));
    };

    // Graph 预设没有服务器字段：切到 graph 类型，让表单展开 Graph 区
    if preset.provider == "graph" {
        return Ok(json!({
            "success": true,
            "message": format!(
                "已按「{}」切换为 Graph 账户；请填写 Azure 应用的 Client ID 后连接",
                preset.label
            ),
            "fieldValues": { "kind": "graph" },
        }));
    }

    let mut field_values = serde_json::Map::new();
    if !email.is_empty() {
        // 登录用户名通常就是邮箱地址；预填后用户可改
        field_values.insert("username".into(), json!(email));
    }
    if kind == "jmap" {
        if preset.jmap_url.is_empty() {
            return Ok(json!({
                "success": true,
                "message": format!("「{}」没有 JMAP 端点预设；Fastmail 等服务商才提供 JMAP", preset.label),
                "fieldValues": {},
            }));
        }
        field_values.insert("jmap_url".into(), json!(preset.jmap_url));
        return Ok(json!({
            "success": true,
            "message": format!("已按「{}」填入服务器（已覆盖原值）", preset.label),
            "fieldValues": Value::Object(field_values),
        }));
    }
    let protocol_label = if kind == "pop3" { "POP3" } else { "IMAP" };
    let Some((host, port, security)) = preset_incoming(&preset, &kind) else {
        return Ok(json!({
            "success": true,
            "message": format!("「{}」没有 {protocol_label} 服务器预设；请改用 IMAP 或手动填写", preset.label),
            "fieldValues": {},
        }));
    };
    field_values.insert("host".into(), json!(host));
    field_values.insert("port".into(), json!(port));
    if !security.is_empty() {
        field_values.insert("security".into(), json!(security));
    }
    // SMTP：预设无发信服务器时清空（仅收信）；port 绑定限制不适用
    // （smtp_port 是 config number，0 即清空）
    field_values.insert("smtp_host".into(), json!(preset.smtp_host));
    field_values.insert(
        "smtp_port".into(),
        json!(if preset.smtp_host.is_empty() { 0 } else { preset.smtp_port }),
    );
    if !preset.smtp_security.is_empty() {
        field_values.insert("smtp_security".into(), json!(preset.smtp_security));
    }
    Ok(json!({
        "success": true,
        "message": format!("已按「{}」填入服务器（已覆盖原值）", preset.label),
        "fieldValues": Value::Object(field_values),
    }))
}

/* ---------------- 单测 ---------------- */

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// 构造一份与宿主 `plugin_connection_params` 同形的生命周期参数
    fn lifecycle(connection_id: &str, overrides: Value) -> Value {
        let mut params = json!({
            "provider": { "id": "io.dbx.mail.connection", "databaseType": "mail" },
            "connection": {
                "id": connection_id,
                "name": "工作邮箱",
                "db_type": "plugin",
                "host": "imap.example.com",
                "port": 1993,
                "username": "alice@example.com",
                "password": "",
                "external_config": {
                    "email": "alice@example.com",
                    "security": "tls",
                    "smtp_host": "smtp.example.com",
                    "smtp_port": 1465,
                    "smtp_security": "starttls"
                },
                "connection_secrets": { "password": "app-password" }
            },
            "runtime": { "host": "127.0.0.1", "port": 44915 }
        });
        if let Some(patch) = overrides.as_object() {
            for (key, value) in patch {
                params[key] = value.clone();
            }
        }
        params
    }

    #[test]
    fn spec_maps_runtime_endpoint_and_config_fields() {
        let spec = spec_from_lifecycle(&lifecycle("conn-1", Value::Null)).expect("解析");
        // IMAP 走 runtime 代理端点
        assert_eq!(spec.account.imap_host, "127.0.0.1");
        assert_eq!(spec.account.imap_port, 44915);
        assert_eq!(spec.account.imap_security, "tls");
        // SMTP 来自 external_config
        assert_eq!(spec.account.smtp_host, "smtp.example.com");
        assert_eq!(spec.account.smtp_port, 1465);
        assert_eq!(spec.account.smtp_security, "starttls");
        assert_eq!(spec.account.email, "alice@example.com");
        assert_eq!(spec.account.display_name, "工作邮箱");
        assert_eq!(spec.account.username, "alice@example.com");
        assert_eq!(spec.account.provider, "imap");
        assert!(!spec.account.sync_enabled);
        assert!(spec.account.host_bound);
        assert_eq!(spec.account.host_connection_id, "conn-1");
        // 密码来自 secret 落点，且只进内存 Spec
        assert_eq!(spec.password, "app-password");
    }

    #[test]
    fn graph_kind_builds_oauth_account_without_password() {
        let params = json!({
            "connection": {
                "id": "conn-graph-1",
                "name": "工作账户",
                "external_config": {
                    "kind": "graph",
                    "email": "bob@outlook.com",
                    "client_id": "11111111-2222-3333-4444-555555555555",
                },
                "connection_secrets": {},
            },
            "runtime": { "host": "127.0.0.1", "port": 44915 }
        });
        let spec = spec_from_lifecycle(&params).expect("解析");
        assert_eq!(spec.account.provider, "graph");
        assert_eq!(spec.account.auth_type, "oauth2");
        assert_eq!(spec.account.tenant_id, "common");
        assert_eq!(
            spec.account.client_id,
            "11111111-2222-3333-4444-555555555555"
        );
        assert_eq!(spec.account.email, "bob@outlook.com");
        assert_eq!(spec.account.username, "bob@outlook.com");
        assert_eq!(spec.account.host_connection_id, "conn-graph-1");
        assert!(spec.account.host_bound);
        assert!(!spec.account.sync_enabled);
        // 无密码：授权在插件内完成，Spec 不携带凭据
        assert!(spec.password.is_empty());
        assert!(spec.client_secret.is_empty());
    }

    #[test]
    fn graph_kind_requires_client_id() {
        let params = json!({
            "connection": {
                "id": "conn-graph-2",
                "external_config": { "kind": "graph", "email": "bob@outlook.com" },
            },
        });
        let error = spec_from_lifecycle(&params).unwrap_err();
        assert!(error.contains("Client ID"));
    }

    #[test]
    fn graph_app_mode_builds_app_only_account_with_secret() {
        let params = json!({
            "connection": {
                "id": "conn-graph-app-1",
                "name": "工作账户",
                "external_config": {
                    "kind": "graph",
                    "auth_mode": "app",
                    "email": "bob@outlook.com",
                    "client_id": "11111111-2222-3333-4444-555555555555",
                    "tenant_id": "11111111-2222-3333-4444-999999999999",
                    "user_id": "bob@outlook.com",
                },
                "connection_secrets": { "client_secret": "client-secret-value" },
            },
        });
        let spec = spec_from_lifecycle(&params).expect("解析");
        assert_eq!(spec.account.provider, "graph");
        assert_eq!(spec.account.auth_type, crate::model::AUTH_TYPE_APP_ONLY);
        assert_eq!(spec.account.user_id, "bob@outlook.com");
        assert_eq!(spec.account.tenant_id, "11111111-2222-3333-4444-999999999999");
        assert!(spec.account.sync_enabled, "纯后台连接连上即可周期同步");
        // 密码通道保持为空；client_secret 走独立字段
        assert!(spec.password.is_empty());
        assert_eq!(spec.client_secret, "client-secret-value");
    }

    #[test]
    fn graph_app_mode_user_id_falls_back_to_email() {
        let params = json!({
            "connection": {
                "id": "conn-graph-app-2",
                "external_config": {
                    "kind": "graph",
                    "auth_mode": "app",
                    "email": "bob@outlook.com",
                    "client_id": "11111111-2222-3333-4444-555555555555",
                },
                "connection_secrets": { "client_secret": "client-secret-value" },
            },
        });
        let spec = spec_from_lifecycle(&params).expect("解析");
        assert_eq!(spec.account.user_id, "bob@outlook.com");
        assert_eq!(spec.account.tenant_id, "common");
        assert_eq!(spec.account.auth_type, crate::model::AUTH_TYPE_APP_ONLY);
    }

    #[test]
    fn graph_app_mode_requires_client_secret() {
        let params = json!({
            "connection": {
                "id": "conn-graph-app-3",
                "external_config": {
                    "kind": "graph",
                    "auth_mode": "app",
                    "email": "bob@outlook.com",
                    "client_id": "11111111-2222-3333-4444-555555555555",
                },
            },
        });
        let error = spec_from_lifecycle(&params).unwrap_err();
        assert!(error.contains("Client Secret"));
    }

    #[test]
    fn spec_applies_defaults_and_fallbacks() {
        let params = json!({
            "connection": {
                "id": "conn-2",
                "host": "imap.example.com",
                "port": 9993,
                "username": "bob@example.com",
                "password": "plain-fallback",
                "external_config": { "smtp_host": "smtp.example.com" }
            },
            "runtime": {}
        });
        let spec = spec_from_lifecycle(&params).expect("解析");
        // runtime 缺失 → 回退 connection.host/port；smtp 端口/加密走默认
        assert_eq!(spec.account.imap_host, "imap.example.com");
        assert_eq!(spec.account.imap_port, 9993);
        assert_eq!(spec.account.smtp_port, 465);
        assert_eq!(spec.account.smtp_security, "tls");
        // secret 落点缺失 → 回退标准 password 字段
        assert_eq!(spec.password, "plain-fallback");
        // email 缺省回退「用户名即邮箱」；display_name 回退 local-part
        assert_eq!(spec.account.email, "bob@example.com");
        assert_eq!(spec.account.display_name, "bob");
    }

    #[test]
    fn spec_rejects_incomplete_lifecycle() {
        let cases = [
            // 缺 connection 对象
            json!({ "runtime": { "host": "h", "port": 1 } }),
            // 缺 connection.id
            json!({ "connection": { "host": "h", "port": 1, "username": "u", "password": "p", "external_config": { "email": "a@b.c", "smtp_host": "s" } } }),
            // 缺 IMAP 端点（runtime 与 connection 都没有 host）
            json!({ "connection": { "id": "x", "username": "u", "password": "p", "external_config": { "email": "a@b.c", "smtp_host": "s" } } }),
            // 缺用户名
            json!({ "connection": { "id": "x", "host": "h", "port": 1, "password": "p", "external_config": { "email": "a@b.c", "smtp_host": "s" } } }),
            // 缺密码
            json!({ "connection": { "id": "x", "host": "h", "port": 1, "username": "u", "external_config": { "email": "a@b.c", "smtp_host": "s" } } }),
            // 缺邮箱（用户名也不是邮箱形态）
            json!({ "connection": { "id": "x", "host": "h", "port": 1, "username": "alice", "password": "p", "external_config": { "smtp_host": "s" } } }),
            // kind 越界（表单 select 不会发出，防御性拒绝）
            json!({ "connection": { "id": "x", "host": "h", "port": 1, "username": "u", "password": "p", "external_config": { "kind": "exchange", "email": "a@b.c" } } }),
            // jmap 缺会话地址
            json!({ "connection": { "id": "x", "username": "u", "password": "p", "external_config": { "kind": "jmap", "email": "a@b.c" } } }),
            // jmap 会话地址非 http(s)
            json!({ "connection": { "id": "x", "username": "u", "password": "p", "external_config": { "kind": "jmap", "email": "a@b.c", "jmap_url": "jmap.example.com/.well-known/jmap" } } }),
        ];
        for params in cases {
            let error = spec_from_lifecycle(&params).expect_err("应拒绝不完整参数");
            assert!(!error.contains("app-password") && !error.contains("plain-fallback"));
        }
    }

    /// test 失败路径：连不存在的端口要得到明确错误，且错误里没有密码
    #[test]
    fn probe_failure_reports_error_without_secrets() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("runtime");
        let account = Account {
            id: 0,
            email: "alice@example.com".into(),
            display_name: "alice".into(),
            username: "alice@example.com".into(),
            provider: "imap".into(),
            auth_type: "password".into(),
            tenant_id: String::new(),
            client_id: String::new(),
            user_id: String::new(),
            imap_host: "127.0.0.1".into(),
            imap_port: 1, // 保留端口，本机必然拒绝
            imap_security: "none".into(),
            smtp_host: "127.0.0.1".into(),
            smtp_port: 1,
            smtp_security: "none".into(),
            signature: String::new(),
            color: "#e8660c".into(),
            sync_enabled: false,
            sync_interval: 5,
            last_sync_at: 0,
            last_error: String::new(),
            host_bound: true,
            host_connection_id: "conn-test".into(),
            protocol: None,
            incoming_login: None,
            smtp_login: None,
            smtp_username: None,
            trusted_certificate_pem: None,
            receive_only: None,
        };
        let error = runtime
            .block_on(sync::test_account(&account, "app-password", None))
            .expect_err("不可达端口应失败");
        assert!(!error.contains("app-password"));
    }

    #[test]
    fn session_table_is_idempotent() {
        let mut sessions = HashMap::new();
        let make = |connection_id: &str, account_id: i64, password: &str| HostSession {
            connection_id: connection_id.to_string(),
            account_id,
            password: password.to_string(),
            client_secret: String::new(),
            smtp_username: String::new(),
            smtp_password: String::new(),
        };
        // 首次 connect：新会话
        assert!(!upsert_session(&mut sessions, make("conn-1", 7, "pw-1")));
        assert_eq!(sessions.len(), 1);
        // 重复 connect（同 connection.id）：覆盖而非重复建
        assert!(upsert_session(&mut sessions, make("conn-1", 7, "pw-2")));
        assert_eq!(sessions.len(), 1);
        // 同一账户被两条连接持有：两条会话并存
        assert!(!upsert_session(&mut sessions, make("conn-2", 7, "pw-1")));
        assert_eq!(sessions.len(), 2);
        // 按账户查密码命中任一活跃会话
        let found = sessions
            .values()
            .find(|session| session.account_id == 7)
            .map(|session| session.password.clone());
        assert!(found.is_some());
        // disconnect 幂等：第二次移除返回 None
        assert!(remove_session(&mut sessions, "conn-1").is_some());
        assert!(remove_session(&mut sessions, "conn-1").is_none());
        assert!(remove_session(&mut sessions, "unknown").is_none());
    }

    /* ---------- W10：kind 扩容 / SMTP 可选与独立凭据 / 预填动作 ---------- */

    #[test]
    fn pop3_kind_maps_endpoint_and_protocol() {
        let mut params = lifecycle("conn-pop3", Value::Null);
        params["connection"]["external_config"]["kind"] = json!("pop3");
        let spec = spec_from_lifecycle(&params).expect("解析");
        // runtime 代理端点优先；provider/protocol 落 POP3 语义
        assert_eq!(spec.kind, "pop3");
        assert_eq!(spec.account.provider, "pop3");
        assert_eq!(spec.account.protocol.as_deref(), Some("pop3"));
        assert_eq!(spec.account.imap_host, "127.0.0.1");
        assert_eq!(spec.account.imap_port, 44915);
        assert_eq!(spec.account.imap_security, "tls");
        assert_eq!(spec.account.smtp_host, "smtp.example.com");
        assert_eq!(spec.account.smtp_port, 1465);

        // 端点缺省：POP3 默认 995
        let bare = json!({
            "connection": {
                "id": "conn-pop3-bare",
                "host": "pop.example.com",
                "username": "bob@example.com",
                "external_config": { "kind": "pop3", "email": "bob@example.com", "security": "starttls" },
                "connection_secrets": { "password": "pw" }
            },
            "runtime": {}
        });
        let spec = spec_from_lifecycle(&bare).expect("解析");
        assert_eq!(spec.account.imap_host, "pop.example.com");
        assert_eq!(spec.account.imap_port, 995);
    }

    #[test]
    fn jmap_kind_builds_session_url_account() {
        let params = json!({
            "connection": {
                "id": "conn-jmap",
                "name": "Fastmail",
                "external_config": {
                    "kind": "jmap",
                    "email": "user@fastmail.com",
                    "jmap_url": "https://api.fastmail.com/jmap"
                },
                "connection_secrets": { "password": "app-password" }
            },
            "runtime": { "host": "", "port": 0 }
        });
        let spec = spec_from_lifecycle(&params).expect("解析");
        assert_eq!(spec.kind, "jmap");
        assert_eq!(spec.jmap_url, "https://api.fastmail.com/jmap");
        assert_eq!(spec.account.provider, "jmap");
        assert_eq!(spec.account.protocol.as_deref(), Some("jmap"));
        // JMAP 用邮箱地址登录；没有收信主机/端口，也没有 SMTP 区
        assert_eq!(spec.account.username, "user@fastmail.com");
        assert!(spec.account.imap_host.is_empty());
        assert_eq!(spec.account.imap_port, 0);
        assert!(spec.account.smtp_host.is_empty());
        assert_eq!(spec.smtp_username, "");
        assert_eq!(spec.smtp_password, "");
    }

    #[test]
    fn smtp_is_optional_and_supports_independent_credentials() {
        // 仅收信：smtp_host 留空不再拒绝（W10 起为可选）；端口值保留
        // （host 为空即不启用发信）
        let mut params = lifecycle("conn-readonly", Value::Null);
        params["connection"]["external_config"]["smtp_host"] = json!("");
        let spec = spec_from_lifecycle(&params).expect("解析");
        assert_eq!(spec.account.smtp_host, "");
        assert_eq!(spec.account.smtp_port, 1465);
        assert_eq!(spec.smtp_username, "");
        assert_eq!(spec.smtp_password, "");

        // SMTP 独立凭据：username 走 config；密码是独立 secret，不回落主密码
        let mut params = lifecycle("conn-smtp-own", Value::Null);
        params["connection"]["external_config"]["smtp_username"] = json!("relay-user");
        params["connection"]["connection_secrets"]["smtp_password"] = json!("relay-pass");
        let spec = spec_from_lifecycle(&params).expect("解析");
        assert_eq!(spec.smtp_username, "relay-user");
        assert_eq!(spec.smtp_password, "relay-pass");
        assert_eq!(spec.password, "app-password");

        // 合并语义：只有独立用户名 → 密码回落账户密码；都空 → None
        let mut only_user = lifecycle("conn-merge", Value::Null);
        only_user["connection"]["external_config"]["smtp_username"] = json!("relay-user");
        let spec = spec_from_lifecycle(&only_user).expect("解析");
        assert_eq!(
            smtp_credentials(&spec),
            Some(("relay-user".to_string(), "app-password".to_string()))
        );
        let plain = spec_from_lifecycle(&lifecycle("conn-plain", Value::Null)).expect("解析");
        assert_eq!(smtp_credentials(&plain), None);
    }

    #[test]
    fn prefill_matches_domain_and_explicit_provider() {
        // custom + QQ 邮箱域名 → QQ 预设（收信 IMAP + SMTP 一并回填）
        let params = json!({
            "action": { "id": "prefill-preset" },
            "connection": {
                "id": "conn-a",
                "external_config": { "kind": "imap", "email": "user@qq.com", "provider": "custom" },
                "connection_secrets": {}
            },
            "runtime": { "host": "", "port": 0 }
        });
        let result = action(&params).expect("action");
        assert_eq!(result["success"], json!(true));
        assert!(result["message"].as_str().unwrap_or("").contains("QQ"));
        let values = &result["fieldValues"];
        assert_eq!(values["host"], json!("imap.qq.com"));
        assert_eq!(values["port"], json!(993));
        assert_eq!(values["security"], json!("tls"));
        assert_eq!(values["smtp_host"], json!("smtp.qq.com"));
        assert_eq!(values["smtp_port"], json!(465));
        assert_eq!(values["smtp_security"], json!("tls"));
        assert_eq!(values["username"], json!("user@qq.com"));

        // 显式 provider=fastmail + kind=jmap → jmap_url（Fastmail 走 JMAP）
        let params = json!({
            "action": { "id": "prefill-preset" },
            "connection": {
                "id": "conn-b",
                "external_config": { "kind": "jmap", "email": "user@fastmail.com", "provider": "fastmail" },
                "connection_secrets": {}
            },
            "runtime": { "host": "", "port": 0 }
        });
        let result = action(&params).expect("action");
        assert_eq!(result["fieldValues"]["jmap_url"], json!("https://api.fastmail.com/jmap"));
        assert_eq!(result["fieldValues"]["username"], json!("user@fastmail.com"));

        // kind=pop3 + QQ：POP3 预设也有服务器，按协议取 pop3 字段
        let params = json!({
            "action": { "id": "prefill-preset" },
            "connection": {
                "id": "conn-c",
                "external_config": { "kind": "pop3", "email": "user@qq.com", "provider": "qq" },
                "connection_secrets": {}
            },
            "runtime": { "host": "", "port": 0 }
        });
        let result = action(&params).expect("action");
        assert_eq!(result["fieldValues"]["host"], json!("pop.qq.com"));
        assert_eq!(result["fieldValues"]["port"], json!(995));
    }

    #[test]
    fn prefill_switches_to_graph_and_reports_unknown() {
        // provider=msgraph：Graph 预设没有服务器字段 → 切 kind=graph
        let params = json!({
            "action": { "id": "prefill-preset" },
            "connection": {
                "id": "conn-d",
                "external_config": { "kind": "imap", "provider": "msgraph" },
                "connection_secrets": {}
            },
            "runtime": { "host": "", "port": 0 }
        });
        let result = action(&params).expect("action");
        assert_eq!(result["fieldValues"]["kind"], json!("graph"));
        assert!(result["message"].as_str().unwrap_or("").contains("Client ID"));

        // 未知动作 id：报错（宿主已按 manifest actions 校验，这里防御）
        let mut bad = params.clone();
        bad["action"]["id"] = json!("nope");
        assert!(action(&bad).is_err());

        // custom + 无法识别的域名：不报错，message 引导手动填写
        let params = json!({
            "action": { "id": "prefill-preset" },
            "connection": {
                "id": "conn-e",
                "external_config": { "kind": "imap", "email": "user@not-a-known-provider.test", "provider": "custom" },
                "connection_secrets": {}
            },
            "runtime": { "host": "", "port": 0 }
        });
        let result = action(&params).expect("action");
        assert_eq!(result["success"], json!(true));
        assert_eq!(result["fieldValues"], json!({}));
        assert!(result["message"].as_str().unwrap_or("").contains("手动填写"));
    }

    /* ---------------- W11：服务商预制派生（选厂商即免填服务器） ---------------- */

    /// 预制模式基础参数：只给 kind/provider/email/password，服务器字段全空
    fn preset_lifecycle(kind: &str, provider: &str) -> Value {
        json!({
            "provider": { "id": "io.dbx.mail.connection", "databaseType": "mail" },
            "connection": {
                "id": "conn-preset",
                "name": "",
                "db_type": "plugin",
                "host": "",
                "port": 0,
                "username": "",
                "external_config": { "kind": kind, "provider": provider, "email": "alice@example.com" },
                "connection_secrets": { "password": "app-password" }
            },
            "runtime": { "host": "", "port": 0 }
        })
    }

    #[test]
    fn spec_derives_servers_from_provider_preset() {
        // IMAP + Gmail：host/port/security/smtp 全由预制给出，登录名=邮箱
        let spec = spec_from_lifecycle(&preset_lifecycle("imap", "gmail")).expect("解析");
        assert_eq!(spec.account.imap_host, "imap.gmail.com");
        assert_eq!(spec.account.imap_port, 993);
        assert_eq!(spec.account.imap_security, "tls");
        assert_eq!(spec.account.smtp_host, "smtp.gmail.com");
        assert_eq!(spec.account.smtp_port, 465);
        assert_eq!(spec.account.smtp_security, "tls");
        assert_eq!(spec.account.username, "alice@example.com");
        assert_eq!(spec.smtp_username, "");
        assert_eq!(spec.smtp_password, "");

        // POP3 + QQ：按 kind 取 POP3 服务器（995），SMTP 仍是 QQ 的
        let spec = spec_from_lifecycle(&preset_lifecycle("pop3", "qq")).expect("解析");
        assert_eq!(spec.account.imap_host, "pop.qq.com");
        assert_eq!(spec.account.imap_port, 995);
        assert_eq!(spec.account.smtp_host, "smtp.qq.com");

        // JMAP + Fastmail：端点由预制给出
        let spec = spec_from_lifecycle(&preset_lifecycle("jmap", "fastmail")).expect("解析");
        assert_eq!(spec.jmap_url, "https://api.fastmail.com/jmap");
        assert_eq!(spec.account.username, "alice@example.com");
    }

    #[test]
    fn spec_preset_gaps_and_wrong_kinds_get_actionable_errors() {
        // msgraph 预制 + IMAP：引导切换到 Graph 类型
        let error = spec_from_lifecycle(&preset_lifecycle("imap", "msgraph")).expect_err("应拒绝");
        assert!(error.contains("Graph"), "{error}");

        // Fastmail 无 POP3：引导改 IMAP 或 Manual
        let error = spec_from_lifecycle(&preset_lifecycle("pop3", "fastmail")).expect_err("应拒绝");
        assert!(error.contains("POP3"), "{error}");

        // Gmail 无公开 JMAP
        let error = spec_from_lifecycle(&preset_lifecycle("jmap", "gmail")).expect_err("应拒绝");
        assert!(error.contains("JMAP"), "{error}");

        // 未知 provider key
        let error = spec_from_lifecycle(&preset_lifecycle("imap", "no-such")).expect_err("应拒绝");
        assert!(error.contains("未知服务商"), "{error}");
    }

    #[test]
    fn spec_preset_mode_ignores_manual_server_fields() {
        // 预制模式下即便宿主把隐藏字段的旧值/默认值存进了 config，
        // 也以预制为准（Gmail + 手填 example 服务器 → 仍取 Gmail）
        let mut params = preset_lifecycle("imap", "gmail");
        params["connection"]["host"] = json!("imap.example.com");
        params["connection"]["port"] = json!(1143);
        params["connection"]["external_config"]["smtp_host"] = json!("smtp.example.com");
        params["connection"]["external_config"]["security"] = json!("starttls");
        let spec = spec_from_lifecycle(&params).expect("解析");
        assert_eq!(spec.account.imap_host, "imap.gmail.com");
        assert_eq!(spec.account.imap_port, 993);
        assert_eq!(spec.account.imap_security, "tls");
        assert_eq!(spec.account.smtp_host, "smtp.gmail.com");

        // 反向：Manual（custom）完全不受预制影响（缺省端口仍按协议兜底）
        let mut params = preset_lifecycle("imap", "custom");
        params["connection"]["host"] = json!("imap.example.com");
        params["connection"]["port"] = json!(0);
        params["connection"]["username"] = json!("alice@example.com");
        params["connection"]["external_config"]["smtp_host"] = json!("smtp.example.com");
        let spec = spec_from_lifecycle(&params).expect("解析");
        assert_eq!(spec.account.imap_port, 993);
        assert_eq!(spec.account.smtp_host, "smtp.example.com");
    }
}

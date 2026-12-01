//! 旧库（`dbx-mail.db`）账户与授权 → core 的一次性迁移。
//!
//! 默认引擎切换后，旧账户不会自动出现在 core 里。这里在新引擎启动后跑一次：
//!
//! - IMAP/SMTP 账户：从 SecretStore 的 `mail:<email>` 取密码；
//! - Graph（委托）账户：从 `oauth2:<email>` 取 refresh token，写成 core 的
//!   `OAuthBundle`（version 1，公共客户端）；机密客户端（浏览器授权 + client
//!   secret）没有可迁移的等价物，跳过并记录原因；
//! - Graph 纯后台（`oauth2_app`，client credentials）账户：从 `graphsecret:<email>`
//!   （或账户行里的引用）取 client secret，调 core 的 `add_graph_app_account`
//!   重新登记。登记要联网探测租户/邮箱，所以失败时保留旧行、把原因记进迁移
//!   状态（`failed`），下次启动重试；
//! - 宿主连接账户：跳过——密码/secret 来自 DBX 连接存储，由 `connection/connect`
//!   重建（见 [`super::hostconn`]）。
//!
//! 密码与委托账户用 `import_account_configs`（不联网、不探测），写入凭据后调用
//! `resume_account` 清掉 `needs_reauth` 并启动同步。已存在的 core 账户按
//! 邮箱跳过；上一次迁移中途失败的账户会在下次启动时补写凭据。

use std::sync::Arc;

use flectar_mail_core::accounts::credentials::{CredentialStore, Slot};
use flectar_mail_core::models::{
    AccountSettings, AddGraphAppAccountArgs, AuthKind, ConnectionSecurity,
    MailConnectionSettings, MailProtocol, PortableAccountConfig, Provider,
};
use serde_json::{json, Value};

use super::EngineHandle;
use crate::{db, App, RpcResult};

/// 迁移结果；`engine/status.migration` 直接返回它。
#[derive(Clone, Debug, Default)]
pub struct Report {
    pub imported: Vec<String>,
    pub repaired: Vec<String>,
    pub skipped: Vec<(String, String)>,
    pub failed: Vec<(String, String)>,
}

impl Report {
    pub fn to_json(&self) -> Value {
        json!({
            "imported": self.imported,
            "repaired": self.repaired,
            "skipped": self.skipped.iter().map(|(email, reason)| json!({
                "email": email, "reason": reason
            })).collect::<Vec<_>>(),
            "failed": self.failed.iter().map(|(email, reason)| json!({
                "email": email, "reason": reason
            })).collect::<Vec<_>>(),
        })
    }
}

fn security(value: &str) -> ConnectionSecurity {
    ConnectionSecurity::parse(value).unwrap_or(ConnectionSecurity::Tls)
}

/// 旧账户行 → core 的可移植配置。Graph 委托账户走 OAuth2，其余按 IMAP 密码。
fn portable(account: &crate::model::Account) -> PortableAccountConfig {
    let graph = account.provider == "graph";
    PortableAccountConfig {
        email: account.email.clone(),
        display_name: {
            let name = account.display_name.trim();
            (!name.is_empty()).then(|| name.to_string())
        },
        name: None,
        provider: if graph {
            Provider::Microsoft
        } else {
            Provider::Generic
        },
        auth_kind: if graph {
            AuthKind::Oauth2
        } else {
            AuthKind::Password
        },
        mail_protocol: MailProtocol::Imap,
        username: {
            let name = account.username.trim();
            if name.is_empty() {
                account.email.clone()
            } else {
                name.to_string()
            }
        },
        jmap_url: String::new(),
        incoming_host: account.imap_host.trim().to_string(),
        incoming_port: account.imap_port,
        smtp_host: account.smtp_host.trim().to_string(),
        smtp_port: account.smtp_port,
        settings: AccountSettings::new(MailConnectionSettings::new(
            security(&account.imap_security),
            security(&account.smtp_security),
        )),
    }
}

/// 同步执行一次迁移（幂等）。调用方应在后台线程里跑，避免拖慢启动。
pub fn run(app: &Arc<App>, handle: &EngineHandle) -> Report {
    let mut report = Report::default();
    let legacy = {
        let conn = app.db();
        db::account_list(&conn).unwrap_or_default()
    };
    if legacy.is_empty() {
        return report;
    }

    let core = handle.core();
    let existing = match app.rt.block_on(core.list_accounts()) {
        Ok(items) => items,
        Err(error) => {
            report
                .failed
                .push(("<list>".into(), format!("读取引擎账户失败：{error}")));
            return report;
        }
    };
    let settings = app.rt.block_on(core.get_settings()).unwrap_or_default();

    for account in &legacy {
        let email = account.email.trim().to_string();
        if email.is_empty() {
            continue;
        }
        if account.host_bound {
            report.skipped.push((
                email,
                "宿主连接账户由 DBX 连接存储重建（connection/connect）".into(),
            ));
            continue;
        }
        let graph = account.provider == "graph";
        if graph && account.auth_type == crate::model::AUTH_TYPE_APP_ONLY {
            // 纯后台（client credentials）账户：用旧库的 client secret 在 core 里
            // 重新登记。登记会联网探测租户/邮箱，失败只记原因、保留旧行，
            // 下次启动再试；已在 core 里的账户只在停在 needs_reauth 时补登记。
            let existing_graph = existing
                .iter()
                .find(|item| item.email.eq_ignore_ascii_case(&email));
            if existing_graph.is_some_and(|item| item.sync_state != "needs_reauth") {
                continue;
            }
            match migrate_graph_app(app, handle, account) {
                Ok(GraphMigration::Done) if existing_graph.is_some() => report.repaired.push(email),
                Ok(GraphMigration::Done) => report.imported.push(email),
                Ok(GraphMigration::Blocked(reason)) => report.skipped.push((email, reason)),
                Err(reason) => report.failed.push((email, reason)),
            }
            continue;
        }
        if graph
            && app
                .secrets
                .load(&format!("graphsecret:{email}"))
                .map(|secret| !secret.trim().is_empty())
                .unwrap_or(false)
        {
            report.skipped.push((
                email.clone(),
                "机密客户端（client secret）账户需要改用公共客户端重新授权".into(),
            ));
            continue;
        }

        // 已存在：只在 core 还停在 needs_reauth 时补写凭据，避免重复建号。
        if let Some(existing) = existing.iter().find(|item| item.email.eq_ignore_ascii_case(&email))
        {
            if existing.sync_state != "needs_reauth" {
                continue;
            }
            match restore_credentials(app, handle, existing.id, account, &settings.ms_client_id) {
                Ok(()) => report.repaired.push(email),
                Err(reason) => report.failed.push((email, reason)),
            }
            continue;
        }

        // 先确认凭据齐全，再导入配置；这样失败时不会留下「无凭据空账户」。
        let credential = match credentials_for(app, account, &settings.ms_client_id) {
            Ok(credential) => credential,
            Err(reason) => {
                report.skipped.push((email, reason));
                continue;
            }
        };
        let config = portable(account);
        match app.rt.block_on(core.import_account_configs(vec![config])) {
            Ok(count) if count > 0 => {}
            Ok(_) => {
                report.skipped.push((email, "账户已存在".into()));
                continue;
            }
            Err(error) => {
                report
                    .failed
                    .push((email, format!("导入账户配置失败：{error}")));
                continue;
            }
        }
        let account_id = match app.rt.block_on(core.list_accounts()) {
            Ok(items) => items
                .iter()
                .find(|item| item.email.eq_ignore_ascii_case(&email))
                .map(|item| item.id),
            Err(_) => None,
        };
        let Some(account_id) = account_id else {
            report
                .failed
                .push((email, "导入后找不到账户".into()));
            continue;
        };
        if let Err(reason) = write_credentials(app, handle, account_id, credential) {
            report.failed.push((email, reason));
            continue;
        }
        report.imported.push(email);
    }

    report
}

/// legacy 里纯后台 client secret 的保管键前缀（`accounts::add` 写入的
/// `graphsecret:<email>`）。
const LEGACY_GRAPH_SECRET_PREFIX: &str = "graphsecret:";

/// 从旧账户行里的引用列和邮箱得出要读的保管键。引用列来自旧库（可被篡改/损坏），
/// 只接受 `graphsecret:` 命名空间里的键，否则按「没有」处理并给出明确原因，
/// 不会拿它去读保管库里任意条目（例如别的账户的密码）。引用为空时用 legacy
/// 约定的 `graphsecret:<email>`。
fn legacy_graph_secret_key(reference: &str, email: &str) -> Result<String, String> {
    let reference = reference.trim();
    if reference.is_empty() {
        return Ok(format!("{LEGACY_GRAPH_SECRET_PREFIX}{}", email.trim()));
    }
    if !reference.starts_with(LEGACY_GRAPH_SECRET_PREFIX) {
        return Err(format!(
            "旧账户的 client secret 引用不在预期的保管空间（{LEGACY_GRAPH_SECRET_PREFIX}*），已拒绝读取，请重新添加该账户"
        ));
    }
    Ok(reference.to_string())
}

/// 旧库纯后台账户的 client secret：按账户行里的引用取（限 `graphsecret:` 键），
/// 没有引用时用 legacy 约定的 `graphsecret:<email>`。
fn legacy_graph_secret(app: &Arc<App>, account: &crate::model::Account) -> Result<String, String> {
    let reference = {
        let conn = app.db();
        db::account_client_secret_ref(&conn, account.id).unwrap_or_default()
    };
    let key = legacy_graph_secret_key(&reference, &account.email)?;
    let secret = app
        .secrets
        .load(&key)
        .map_err(|error| format!("读取旧 client secret 失败：{error}"))?;
    if secret.trim().is_empty() {
        return Err("旧凭据里没有 client secret，请重新添加该账户".into());
    }
    Ok(secret.trim().to_string())
}

/// 旧纯后台账户迁移的结果：登记完成，或因为账户当前由宿主连接管理而跳过。
enum GraphMigration {
    Done,
    Blocked(String),
}

/// core 账户当前是否由宿主连接管理（有绑定，或内存里有宿主给的 Graph 凭据）。
/// 迁移的「补登记」会把旧库的 secret 持久化，对宿主管理的账户不能这么做——
/// 那会把宿主的凭据体系换成旧库里的一份，也会让断开之后账户仍能取令牌。
fn host_managed_reason(
    app: &Arc<App>,
    handle: &EngineHandle,
    account_id: i64,
) -> Option<String> {
    let managed = super::hostconn::connection_for(app, account_id).is_some()
        || handle.credentials().has_overlay(account_id, Slot::GraphApp);
    managed.then(|| {
        "账户当前由宿主连接管理，迁移不会为它写入持久化凭据；断开宿主连接并重启插件后会重试".to_string()
    })
}

/// 旧纯后台账户 → `add_graph_app_account`（同邮箱已存在则重新登记）。
/// 返回的错误文本直接进迁移状态，不含 secret。
fn migrate_graph_app(
    app: &Arc<App>,
    handle: &EngineHandle,
    account: &crate::model::Account,
) -> Result<GraphMigration, String> {
    let client_id = account.client_id.trim().to_string();
    if client_id.is_empty() {
        return Err("缺少 Azure 应用 Client ID，请重新添加该账户".into());
    }
    let tenant_id = account.tenant_id.trim().to_string();
    if tenant_id.is_empty() {
        return Err("缺少租户 ID，请重新添加该账户".into());
    }
    let client_secret = legacy_graph_secret(app, account)?;
    let args = AddGraphAppAccountArgs {
        email: account.email.trim().to_string(),
        display_name: {
            let name = account.display_name.trim();
            (!name.is_empty()).then(|| name.to_string())
        },
        // 旧行的 user_id 是目标邮箱（UPN/对象 ID）；为空由 core 按邮箱处理
        mailbox: account.user_id.trim().to_string(),
        tenant_id,
        client_id,
        client_secret,
    };
    let core = handle.core();
    // 持久化作用域：与宿主连接的「只进内存」作用域互斥；在闸门里重查账户是否
    // 正被宿主连接管理（启动时那份列表可能已过期）。
    let _scope = handle.credentials().graph_scope(false);
    let in_core = app
        .rt
        .block_on(core.list_accounts())
        .ok()
        .and_then(|items| {
            items
                .iter()
                .find(|item| item.email.eq_ignore_ascii_case(args.email.trim()))
                .map(|item| item.id)
        });
    if let Some(reason) = in_core.and_then(|id| host_managed_reason(app, handle, id)) {
        return Ok(GraphMigration::Blocked(reason));
    }
    app.rt
        .block_on(core.add_graph_app_account(args))
        .map(|_| GraphMigration::Done)
        .map_err(|error| format!("登记纯后台账户失败：{error}"))
}

/// 迁移可用的凭据：Graph 是 refresh token 的 bundle（公共客户端），
/// IMAP 是密码。缺注册信息/密码时给出可展示的原因。
enum Credential {
    Password(String),
    OAuth { refresh_token: String, client_id: String },
}

fn credentials_for(
    app: &Arc<App>,
    account: &crate::model::Account,
    registered_client_id: &str,
) -> Result<Credential, String> {
    if account.provider == "graph" {
        let refresh_token = app
            .secrets
            .load(&format!("oauth2:{}", account.email))
            .map_err(|error| format!("读取旧授权失败：{error}"))?;
        if refresh_token.trim().is_empty() {
            return Err("旧授权里没有 refresh token，请重新授权".into());
        }
        let client_id = {
            let from_account = account.client_id.trim();
            if from_account.is_empty() {
                registered_client_id.trim().to_string()
            } else {
                from_account.to_string()
            }
        };
        if client_id.is_empty() {
            return Err("缺少 Azure 应用 Client ID，请重新授权".into());
        }
        Ok(Credential::OAuth {
            refresh_token,
            client_id,
        })
    } else {
        let password = app
            .load_password(account.id)
            .map_err(|error| format!("读取旧密码失败：{error}"))?;
        Ok(Credential::Password(password))
    }
}

fn restore_credentials(
    app: &Arc<App>,
    handle: &EngineHandle,
    account_id: i64,
    account: &crate::model::Account,
    registered_client_id: &str,
) -> Result<(), String> {
    let credential = credentials_for(app, account, registered_client_id)?;
    write_credentials(app, handle, account_id, credential)
}

fn write_credentials(
    app: &Arc<App>,
    handle: &EngineHandle,
    account_id: i64,
    credential: Credential,
) -> Result<(), String> {
    let core = handle.core();
    match credential {
        Credential::Password(password) => {
            handle
                .credentials()
                .store(account_id, Slot::Password, &password)
                .map_err(|error| format!("写入密码失败：{error}"))?;
        }
        Credential::OAuth {
            refresh_token,
            client_id,
        } => {
            // core 的 OAuthBundle v1；Microsoft 公共客户端没有 secret。
            let bundle = json!({
                "version": 1,
                "refresh_token": refresh_token,
                "client_id": client_id,
            })
            .to_string();
            handle
                .credentials()
                .store(account_id, Slot::OAuthBundle, &bundle)
                .map_err(|error| format!("写入授权失败：{error}"))?;
        }
    }
    app.rt
        .block_on(core.resume_account(account_id))
        .map_err(|error| format!("启动账户同步失败：{error}"))
}

/// 后台跑一次迁移并把结果写进 `App::engine_migration`。只在引擎启动成功后调用。
pub fn spawn(app: Arc<App>) {
    let handle = {
        let guard = app
            .engine
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        guard.clone()
    };
    let Some(handle) = handle else { return };
    std::thread::spawn(move || {
        let report = run(&app, &handle);
        if !report.imported.is_empty()
            || !report.repaired.is_empty()
            || !report.failed.is_empty()
        {
            eprintln!(
                "[dbx-mail] 旧账户迁移：导入 {}、修复 {}、跳过 {}、失败 {}",
                report.imported.len(),
                report.repaired.len(),
                report.skipped.len(),
                report.failed.len()
            );
        }
        let mut slot = app
            .engine_migration
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        *slot = Some(report.to_json());
    });
}

/// `engine/migration`：迁移报告（未跑完时返回 `null`）。
pub fn status(app: &Arc<App>) -> RpcResult {
    let report = app
        .engine_migration
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .clone();
    Ok(json!({ "migration": report }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn legacy_account(provider: &str, auth_type: &str) -> crate::model::Account {
        crate::model::Account {
            id: 4,
            display_name: "Work".into(),
            email: "alice@example.com".into(),
            username: "alice".into(),
            provider: provider.into(),
            auth_type: auth_type.into(),
            tenant_id: "common".into(),
            client_id: "11111111-2222-3333-4444-555555555555".into(),
            user_id: String::new(),
            imap_host: "imap.example.com".into(),
            imap_port: 993,
            imap_security: "starttls".into(),
            smtp_host: "smtp.example.com".into(),
            smtp_port: 587,
            smtp_security: "none".into(),
            signature: String::new(),
            color: "#e8660c".into(),
            sync_enabled: true,
            sync_interval: 5,
            last_sync_at: 0,
            last_error: String::new(),
            host_bound: false,
            host_connection_id: String::new(),
            // legacy 账户不带 v2 引擎的连接设置回填（W8-B1），一律缺省。
            protocol: None,
            incoming_login: None,
            smtp_login: None,
            smtp_username: None,
            trusted_certificate_pem: None,
            receive_only: None,
        }
    }

    #[test]
    fn portable_maps_imap_account() {
        let config = portable(&legacy_account("imap", "password"));
        assert_eq!(config.provider, Provider::Generic);
        assert_eq!(config.auth_kind, AuthKind::Password);
        assert_eq!(config.mail_protocol, MailProtocol::Imap);
        assert_eq!(config.incoming_host, "imap.example.com");
        assert_eq!(config.incoming_port, 993);
        assert_eq!(config.smtp_host, "smtp.example.com");
        assert_eq!(config.smtp_port, 587);
        assert_eq!(
            config.settings.connection.incoming_security,
            ConnectionSecurity::Starttls
        );
        assert_eq!(
            config.settings.connection.smtp_security,
            ConnectionSecurity::None
        );
    }

    #[test]
    fn migration_imports_legacy_imap_account_and_credential() {
        std::env::set_var("DBX_MAIL_SECRET_FILE", "1");
        let dir = temp_dir("import");
        let app = test_app(&dir);
        let handle = app
            .engine
            .lock()
            .unwrap()
            .clone()
            .expect("引擎应已启动");

        // 旧库账户：指向本机 1 号端口（连接会立刻失败，不会拖住测试）。
        let mut account = legacy_account("imap", "password");
        account.imap_host = "127.0.0.1".into();
        account.imap_port = 1;
        account.imap_security = "none".into();
        account.smtp_host = String::new();
        account.smtp_port = 0;
        {
            let conn = app.db();
            crate::db::account_insert(&conn, &account, "mail:alice@example.com").unwrap();
        }
        app.secrets
            .save("mail:alice@example.com", "password-from-legacy")
            .unwrap();

        let report = run(&app, &handle);
        assert_eq!(report.imported, vec!["alice@example.com".to_string()]);
        assert!(report.failed.is_empty(), "{:?}", report.failed);

        let accounts = app.rt.block_on(handle.core().list_accounts()).unwrap();
        let imported = accounts
            .iter()
            .find(|item| item.email == "alice@example.com")
            .expect("迁移后应存在 core 账户");
        // resume 后状态离开 needs_reauth；后台连接失败可能很快改成 error。
        assert_ne!(imported.sync_state, "needs_reauth");
        assert_eq!(
            handle
                .credentials()
                .load(imported.id, Slot::Password)
                .unwrap(),
            "password-from-legacy"
        );

        // 幂等：再跑一次不重复导入。
        let again = run(&app, &handle);
        assert!(again.imported.is_empty());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn migration_imports_graph_refresh_token_as_oauth_bundle() {
        std::env::set_var("DBX_MAIL_SECRET_FILE", "1");
        let dir = temp_dir("graph");
        let app = test_app(&dir);
        let handle = app.engine.lock().unwrap().clone().unwrap();

        let mut account = legacy_account("graph", "oauth2");
        account.imap_host = "127.0.0.1".into();
        account.imap_port = 1;
        // OAuth 账户必须是加密连接，校验才会通过。
        account.imap_security = "tls".into();
        account.smtp_host = String::new();
        account.smtp_port = 0;
        account.smtp_security = "tls".into();
        {
            let conn = app.db();
            crate::db::account_insert(&conn, &account, "").unwrap();
        }
        app.secrets
            .save("oauth2:alice@example.com", "legacy-refresh-token")
            .unwrap();

        let report = run(&app, &handle);
        assert_eq!(report.imported, vec!["alice@example.com".to_string()], "skipped={:?} failed={:?}", report.skipped, report.failed);

        let accounts = app.rt.block_on(handle.core().list_accounts()).unwrap();
        let imported = accounts
            .iter()
            .find(|item| item.email == "alice@example.com")
            .expect("迁移后应存在 Graph 账户");
        assert_eq!(imported.provider, Provider::Microsoft);
        assert_eq!(imported.auth_kind, AuthKind::Oauth2);

        let bundle: Value = serde_json::from_str(
            &handle
                .credentials()
                .load(imported.id, Slot::OAuthBundle)
                .unwrap(),
        )
        .unwrap();
        assert_eq!(bundle["version"], 1);
        assert_eq!(bundle["refresh_token"], "legacy-refresh-token");
        assert_eq!(bundle["client_id"], account.client_id);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn host_bound_legacy_accounts_are_left_to_connection_manager() {
        std::env::set_var("DBX_MAIL_SECRET_FILE", "1");
        let dir = temp_dir("hostskip");
        let app = test_app(&dir);
        let handle = app.engine.lock().unwrap().clone().unwrap();
        let account = legacy_account("imap", "password");
        {
            let conn = app.db();
            let id = crate::db::account_insert(&conn, &account, "").unwrap();
            crate::db::account_bind_host(&conn, id, "conn-1").unwrap();
        }
        let report = run(&app, &handle);
        assert!(report.imported.is_empty());
        assert_eq!(report.skipped.len(), 1);
        assert!(report.skipped[0].1.contains("宿主连接"));
        let _ = std::fs::remove_dir_all(dir);
    }

    /// 旧纯后台账户：登记前的本地校验失败（无 secret / 无 Client ID）只记进
    /// `failed`，不建 core 账户、不动旧行，且不会联网。
    #[test]
    fn legacy_app_only_account_without_credentials_is_reported_not_skipped_silently() {
        std::env::set_var("DBX_MAIL_SECRET_FILE", "1");
        let dir = temp_dir("apponly-missing");
        let app = test_app(&dir);
        let handle = app.engine.lock().unwrap().clone().unwrap();

        let mut account = legacy_account("graph", crate::model::AUTH_TYPE_APP_ONLY);
        account.tenant_id = "tenant-x".into();
        account.user_id = "alice@example.com".into();
        {
            let conn = app.db();
            crate::db::account_insert(&conn, &account, "").unwrap();
        }

        // 没有 client secret
        let report = run(&app, &handle);
        assert!(report.imported.is_empty());
        assert_eq!(report.failed.len(), 1, "{:?}", report.failed);
        assert_eq!(report.failed[0].0, "alice@example.com");
        assert!(report.failed[0].1.contains("client secret"), "{}", report.failed[0].1);
        // 旧行仍在，core 里没有账户
        assert_eq!(crate::db::account_list(&app.db()).unwrap().len(), 1);
        assert!(app
            .rt
            .block_on(handle.core().list_accounts())
            .unwrap()
            .iter()
            .all(|item| item.email != "alice@example.com"));

        // 没有 Client ID
        {
            let conn = app.db();
            conn.execute("UPDATE accounts SET client_id = ''", []).unwrap();
        }
        app.secrets
            .save("graphsecret:alice@example.com", "legacy-client-secret")
            .unwrap();
        let report = run(&app, &handle);
        assert_eq!(report.failed.len(), 1, "{:?}", report.failed);
        assert!(report.failed[0].1.contains("Client ID"), "{}", report.failed[0].1);
        let _ = std::fs::remove_dir_all(dir);
    }

    /// 旧 client secret 的取法：账户行里的引用优先，没有时回落 `graphsecret:<email>`。
    #[test]
    fn legacy_graph_secret_prefers_the_row_reference() {
        std::env::set_var("DBX_MAIL_SECRET_FILE", "1");
        let dir = temp_dir("apponly-secret");
        let app = test_app(&dir);
        let mut account = legacy_account("graph", crate::model::AUTH_TYPE_APP_ONLY);
        account.user_id = "alice@example.com".into();
        let id = {
            let conn = app.db();
            crate::db::account_insert(&conn, &account, "").unwrap()
        };
        account.id = id;
        app.secrets
            .save("graphsecret:alice@example.com", "  by-convention  ")
            .unwrap();
        assert_eq!(legacy_graph_secret(&app, &account).unwrap(), "by-convention");

        app.secrets.save("graphsecret:custom-ref", "by-reference").unwrap();
        {
            let conn = app.db();
            crate::db::account_set_client_secret_ref(&conn, id, "graphsecret:custom-ref").unwrap();
        }
        assert_eq!(legacy_graph_secret(&app, &account).unwrap(), "by-reference");

        // SEC-007：引用列指向 graphsecret: 之外的键（例如别的账户的密码条目）时拒绝读取，
        // 即使那个键里确有内容。
        app.secrets.save("mail:other@example.com", "someone-elses-password").unwrap();
        {
            let conn = app.db();
            crate::db::account_set_client_secret_ref(&conn, id, "mail:other@example.com").unwrap();
        }
        let refused = legacy_graph_secret(&app, &account).unwrap_err();
        assert!(refused.contains("graphsecret:") && refused.contains("拒绝"), "{refused}");
        assert!(!refused.contains("someone-elses-password"));
        let _ = std::fs::remove_dir_all(dir);
    }

    /// SEC-007(a) 的纯逻辑：只放行 `graphsecret:` 命名空间。
    #[test]
    fn legacy_graph_secret_key_is_restricted_to_the_graphsecret_namespace() {
        // 没有引用：legacy 约定键
        assert_eq!(
            legacy_graph_secret_key("", " alice@example.com ").unwrap(),
            "graphsecret:alice@example.com"
        );
        assert_eq!(
            legacy_graph_secret_key("   ", "alice@example.com").unwrap(),
            "graphsecret:alice@example.com"
        );
        // 命名空间内的引用原样使用
        assert_eq!(
            legacy_graph_secret_key("graphsecret:bob@example.com", "alice@example.com").unwrap(),
            "graphsecret:bob@example.com"
        );
        // 命名空间外（别的保管条目、前缀只是相似）一律拒绝
        for bad in ["mail:alice@example.com", "oauth2:alice@example.com", "engine:1:password", "GRAPHSECRET:x", "xgraphsecret:x", "../graphsecret:x"] {
            let error = legacy_graph_secret_key(bad, "alice@example.com").unwrap_err();
            assert!(error.contains("拒绝"), "{bad}: {error}");
        }
    }

    /// SEC-007(b)：宿主连接管理中的 core 账户（有绑定，或内存里有宿主给的 Graph
    /// 凭据）不能被迁移「补登记」持久化旧 secret。
    #[test]
    fn host_managed_graph_accounts_block_the_repair_registration() {
        std::env::set_var("DBX_MAIL_SECRET_FILE", "1");
        let dir = temp_dir("apponly-hostmanaged");
        let app = test_app(&dir);
        let handle = app.engine.lock().unwrap().clone().unwrap();

        // 没有任何宿主痕迹：放行
        assert!(host_managed_reason(&app, &handle, 21).is_none());
        // 内存里有宿主给的 Graph 注册：拦截（即使没有绑定）
        handle
            .credentials()
            .adopt_host(21, Slot::GraphApp, r#"{"tenantId":"t","clientId":"c","clientSecret":"s"}"#, false);
        let reason = host_managed_reason(&app, &handle, 21).expect("有覆盖项应被拦截");
        assert!(reason.contains("宿主连接"), "{reason}");
        handle.credentials().drop_host(21);
        assert!(host_managed_reason(&app, &handle, 21).is_none());
        // 有宿主绑定（connectionId → 账户）：拦截
        super::super::hostconn::link_account(&app, "conn-managed", 22);
        assert!(host_managed_reason(&app, &handle, 22).is_some());
        super::super::hostconn::unlink_account(&app, "conn-managed");
        assert!(host_managed_reason(&app, &handle, 22).is_none());
        let _ = std::fs::remove_dir_all(dir);
    }

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "dbx-mail-migrate-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// 起一个真实的 core（临时目录）。
    fn test_app(dir: &std::path::Path) -> Arc<App> {
        let conn = crate::db::open(&dir.join("dbx-mail.db")).unwrap();
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .unwrap();
        let secrets = crate::secrets::SecretStore::new(dir);
        let handle = runtime
            .block_on(super::super::start(dir, Arc::new(secrets.clone())))
            .expect("引擎应能在临时目录启动");
        Arc::new(App {
            data_dir: dir.to_path_buf(),
            db: std::sync::Mutex::new(conn),
            secrets,
            rt: runtime,
            syncing: crate::SyncRegistry::new(),
            token_cache: std::sync::Mutex::new(std::collections::HashMap::new()),
            oauth_pending: std::sync::Mutex::new(std::collections::HashMap::new()),
            host_sessions: std::sync::Mutex::new(std::collections::HashMap::new()),
            engine_links: std::sync::Mutex::new(super::super::hostconn::load_links(dir)),
            engine_oauth: std::sync::Mutex::new(std::collections::HashMap::new()),
            engine_migration: std::sync::Mutex::new(None),
            engine: std::sync::Mutex::new(Some(handle)),
            engine_error: std::sync::Mutex::new(None),
        })
    }

    #[test]
    fn portable_maps_graph_account_to_microsoft_oauth() {
        let config = portable(&legacy_account("graph", "oauth2"));
        assert_eq!(config.provider, Provider::Microsoft);
        assert_eq!(config.auth_kind, AuthKind::Oauth2);
    }

    #[test]
    fn report_json_keeps_reasons() {
        let mut report = Report::default();
        report.imported.push("a@example.com".into());
        report
            .skipped
            .push(("b@example.com".into(), "宿主连接".into()));
        report.failed.push(("c@example.com".into(), "缺凭据".into()));
        let value = report.to_json();
        assert_eq!(value["imported"], json!(["a@example.com"]));
        assert_eq!(value["skipped"][0]["reason"], "宿主连接");
        assert_eq!(value["failed"][0]["email"], "c@example.com");
    }
}


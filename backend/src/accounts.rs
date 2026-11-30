//! 账户管理：预设服务商、新增/修改/删除、连接检测、文件夹发现。

use std::sync::Arc;

use rusqlite::params;
use serde_json::{json, Value};

use crate::db;
use crate::imap::{ImapClient, Login};
use crate::model::{Account, ProviderPreset};
use crate::sync;
use crate::App;

/// 账户颜色（按加入顺序循环，和企鹅邮件一样用彩色圆点区分账户）
const COLORS: [&str; 8] = [
    "#e8660c", "#3584e4", "#2ec27e", "#9141ac", "#e01b24", "#e5a50a", "#2190a4", "#c061cb",
];

/// 常见服务商预设（大厂优先，覆盖国内外主流邮箱；企业邮无固定域名
/// 后缀的条目 `domains` 为空，只在预设列表中展示、不参与域名识别）。
pub fn presets() -> Vec<ProviderPreset> {
    use PresetServers::{Imap, Graph};
    #[allow(clippy::too_many_arguments)]
    fn preset(
        key: &str,
        label: &str,
        servers: PresetServers,
        domains: &[&str],
        pop3: Option<(&str, u16, &str)>,
        jmap: Option<&str>,
        hint: &str,
    ) -> ProviderPreset {
        let (imap_host, imap_port, imap_security, smtp_host, smtp_port, smtp_security) =
            match servers {
                Imap(host, port, security, smtp_host, smtp_port, smtp_security) => {
                    (host, port, security, smtp_host, smtp_port, smtp_security)
                }
                Graph => ("", 0, "", "", 0, ""),
            };
        let (pop3_host, pop3_port, pop3_security) = pop3.unwrap_or(("", 0, ""));
        ProviderPreset {
            key: key.into(),
            label: label.into(),
            domains: domains.iter().map(|d| (*d).into()).collect(),
            provider: match servers {
                Graph => "graph".into(),
                Imap(..) => "imap".into(),
            },
            imap_host: imap_host.into(),
            imap_port,
            imap_security: imap_security.into(),
            smtp_host: smtp_host.into(),
            smtp_port,
            smtp_security: smtp_security.into(),
            pop3_host: pop3_host.into(),
            pop3_port,
            pop3_security: pop3_security.into(),
            jmap_url: jmap.unwrap_or("").into(),
            hint: hint.into(),
        }
    }
    vec![
        preset("gmail", "Gmail", Imap("imap.gmail.com", 993, "tls", "smtp.gmail.com", 465, "tls"), &["gmail.com", "googlemail.com"], Some(("pop.gmail.com", 995, "tls")), None,
            "需要在 Google 账号中开启两步验证并生成「应用专用密码」"),
        preset("msgraph", "Microsoft 365 / Outlook.com（Graph）", Graph, &["outlook.com", "hotmail.com", "live.com", "microsoft.com", "office365.com"], None, None,
            "需要先在 Azure Portal 注册应用并填入 Client ID，然后在浏览器中完成授权（企业租户可能需要管理员同意）"),
        preset("outlook", "Outlook / Microsoft 365", Imap("outlook.office365.com", 993, "tls", "smtp.office365.com", 587, "starttls"), &["outlook.com", "hotmail.com", "live.com", "office365.com"], Some(("pop-mail.outlook.com", 995, "tls")), None,
            "微软已停用基本认证，此预设仅适用于少数仍开启密码登录的场景；推荐改用 Microsoft 365（Graph）预设"),
        preset("qq", "QQ 邮箱", Imap("imap.qq.com", 993, "tls", "smtp.qq.com", 465, "tls"), &["qq.com", "foxmail.com"], Some(("pop.qq.com", 995, "tls")), None,
            "需要在 QQ 邮箱设置中开启 IMAP/SMTP 并使用「授权码」作为密码"),
        preset("exmail", "腾讯企业邮", Imap("imap.exmail.qq.com", 993, "tls", "smtp.exmail.qq.com", 465, "tls"), &["exmail.qq.com"], Some(("pop.exmail.qq.com", 995, "tls")), None,
            "企业邮通常要求使用客户端专用密码"),
        preset("163", "网易 163", Imap("imap.163.com", 993, "tls", "smtp.163.com", 465, "tls"), &["163.com"], Some(("pop.163.com", 995, "tls")), None,
            "需要在网页版「POP3/SMTP/IMAP」设置中开启服务，并使用客户端授权码"),
        preset("126", "网易 126", Imap("imap.126.com", 993, "tls", "smtp.126.com", 465, "tls"), &["126.com"], Some(("pop.126.com", 995, "tls")), None,
            "需要在网页版「POP3/SMTP/IMAP」设置中开启服务，并使用客户端授权码"),
        preset("yeah", "网易 yeah.net", Imap("imap.yeah.net", 993, "tls", "smtp.yeah.net", 465, "tls"), &["yeah.net"], Some(("pop.yeah.net", 995, "tls")), None,
            "需要在网页版「POP3/SMTP/IMAP」设置中开启服务，并使用客户端授权码"),
        preset("sina", "新浪邮箱", Imap("imap.sina.com", 993, "tls", "smtp.sina.com", 465, "tls"), &["sina.com"], Some(("pop.sina.com", 995, "tls")), None,
            "可能需要先在网页版邮箱设置中开启 IMAP/SMTP 服务"),
        preset("sohu", "搜狐邮箱", Imap("imap.sohu.com", 993, "tls", "smtp.sohu.com", 465, "tls"), &["sohu.com"], Some(("pop.sohu.com", 995, "tls")), None,
            "可能需要先在网页版邮箱设置中开启 IMAP/SMTP 服务"),
        preset("aliyun", "阿里云邮箱", Imap("imap.aliyun.com", 993, "tls", "smtp.aliyun.com", 465, "tls"), &["aliyun.com", "aliyun.cn"], Some(("pop.aliyun.com", 995, "tls")), None,
            "使用邮箱登录密码或客户端专用密码"),
        preset("aliexmail", "阿里企业邮箱", Imap("imap.qiye.aliyun.com", 993, "tls", "smtp.qiye.aliyun.com", 465, "tls"), &[], Some(("pop.qiye.aliyun.com", 995, "tls")), None,
            "企业邮箱使用登录密码；管理员需开启 IMAP/SMTP 服务"),
        preset("icloud", "iCloud 邮箱", Imap("imap.mail.me.com", 993, "tls", "smtp.mail.me.com", 587, "starttls"), &["icloud.com", "me.com", "mac.com"], None, None,
            "需要 Apple ID 的 App 专用密码"),
        preset("yahoo", "Yahoo Mail", Imap("imap.mail.yahoo.com", 993, "tls", "smtp.mail.yahoo.com", 465, "tls"), &["yahoo.com"], None, None,
            "需要生成 App Password"),
        preset("yandex", "Yandex Mail", Imap("imap.yandex.com", 993, "tls", "smtp.yandex.com", 465, "tls"), &["yandex.com", "yandex.ru"], Some(("pop.mail.yandex.com", 995, "tls")), None,
            "需要开启 IMAP 并创建应用专用密码"),
        preset("zoho", "Zoho Mail", Imap("imap.zoho.com", 993, "tls", "smtp.zoho.com", 465, "tls"), &["zoho.com"], Some(("pop.zoho.com", 995, "tls")), None,
            "需要在设置中启用 IMAP 访问并生成应用专用密码"),
        preset("fastmail", "Fastmail", Imap("imap.fastmail.com", 993, "tls", "smtp.fastmail.com", 465, "tls"), &["fastmail.com", "fastmail.fm"], None, Some("https://api.fastmail.com/jmap"),
            "需要生成应用专用密码；也支持 JMAP（预置了端点，可在类型中选择 JMAP）"),
        preset("gmx", "GMX Mail", Imap("imap.gmx.com", 993, "tls", "mail.gmx.com", 587, "starttls"), &["gmx.com"], Some(("pop.gmx.com", 995, "tls")), None,
            "需要在网页版启用 POP3/IMAP 访问"),
        preset("proton", "Proton Mail", Imap("127.0.0.1", 1143, "starttls", "127.0.0.1", 1025, "starttls"), &["proton.me", "protonmail.com"], None, None,
            "需安装并运行 Proton Mail Bridge，密码使用 Bridge 生成的专用密码"),
    ]
}

/// 预设服务器组：imap 走 (收件,端口,加密,发件,端口,加密)，graph 只走 OAuth。
enum PresetServers {
    Imap(&'static str, u16, &'static str, &'static str, u16, &'static str),
    Graph,
}

/// 按邮箱域名匹配预设
pub fn preset_for(email: &str) -> Option<ProviderPreset> {
    let domain = email.rsplit('@').next().unwrap_or("").to_lowercase();
    presets().into_iter().find(|preset| {
        preset
            .domains
            .iter()
            .any(|value| domain == *value || domain.ends_with(&format!(".{value}")))
    })
}

/// 按预制 key 精确查找（宿主连接表单 provider 字段的取值即这里的 key）
pub fn preset_by_key(key: &str) -> Option<ProviderPreset> {
    presets().into_iter().find(|preset| preset.key == key)
}

/// 从请求参数构造账户（不含密码）
pub fn account_from_params(params: &Value, id: i64) -> Result<Account, String> {
    let email = crate::param_str(params, "email").trim().to_string();
    if email.is_empty() || !email.contains('@') {
        return Err("请填写完整的邮箱地址".into());
    }
    let mut imap_host = crate::param_str(params, "imapHost").trim().to_string();
    let mut smtp_host = crate::param_str(params, "smtpHost").trim().to_string();
    let preset = preset_for(&email);
    // Graph 账户不走 IMAP/SMTP，无需服务器地址（后续会填占位常量）
    let provider_param = crate::param_str(params, "provider");
    if provider_param != "graph" && (imap_host.is_empty() || smtp_host.is_empty()) && preset.is_none() {
        return Err("请填写 IMAP 与 SMTP 服务器地址".into());
    }
    if let Some(preset) = &preset {
        if imap_host.is_empty() {
            imap_host = preset.imap_host.clone();
        }
        if smtp_host.is_empty() {
            smtp_host = preset.smtp_host.clone();
        }
    }
    let provider = {
        // 显式 provider 参数优先（Graph 向导不依赖域名预设匹配）
        if provider_param == "graph" || provider_param == "imap" {
            provider_param
        } else if provider_param.is_empty() {
            preset.as_ref().map(|item| item.provider.clone()).unwrap_or_else(|| "imap".into())
        } else {
            provider_param
        }
    };
    let tenant_id = crate::param_str(params, "tenantId").trim().to_string();
    let client_id = crate::param_str(params, "clientId").trim().to_string();
    // Graph 账户不走 IMAP/SMTP 传输，服务器字段仅作占位（数据库 NOT NULL）
    if provider == "graph" {
        imap_host = "graph.microsoft.com".into();
        smtp_host = "graph.microsoft.com".into();
    }
    let username = {
        let value = crate::param_str(params, "username").trim().to_string();
        if value.is_empty() {
            email.clone()
        } else {
            value
        }
    };
    let imap_port = crate::param_int(
        params,
        "imapPort",
        preset.as_ref().map(|item| item.imap_port as i64).unwrap_or(993),
    )
    .clamp(1, 65535) as u16;
    let smtp_port = crate::param_int(
        params,
        "smtpPort",
        preset.as_ref().map(|item| item.smtp_port as i64).unwrap_or(465),
    )
    .clamp(1, 65535) as u16;
    let imap_security = normalize_security(&{
        let value = crate::param_str(params, "imapSecurity");
        if value.is_empty() {
            preset.as_ref().map(|item| item.imap_security.clone()).unwrap_or_else(|| "tls".into())
        } else {
            value
        }
    });
    let smtp_security = normalize_security(&{
        let value = crate::param_str(params, "smtpSecurity");
        if value.is_empty() {
            preset.as_ref().map(|item| item.smtp_security.clone()).unwrap_or_else(|| "tls".into())
        } else {
            value
        }
    });
    let display_name = {
        let value = crate::param_str(params, "displayName").trim().to_string();
        if value.is_empty() {
            email.split('@').next().unwrap_or("").to_string()
        } else {
            value
        }
    };
    Ok(Account {
        id,
        email,
        display_name,
        username,
        provider: provider.clone(),
        auth_type: if provider == "graph" {
            // 纯后台接入（client_credentials）：无 oauthState 且给了 clientSecret + userId
            let is_app_only = crate::param_str(params, "oauthState").is_empty()
                && !crate::param_str(params, "clientSecret").trim().is_empty()
                && !crate::param_str(params, "userId").trim().is_empty();
            if is_app_only { crate::model::AUTH_TYPE_APP_ONLY.into() } else { "oauth2".into() }
        } else {
            "password".into()
        },
        tenant_id,
        client_id,
        user_id: crate::param_str(params, "userId").trim().to_string(),
        imap_host,
        imap_port,
        imap_security,
        smtp_host,
        smtp_port,
        smtp_security,
        signature: crate::param_str(params, "signature"),
        color: {
            let value = crate::param_str(params, "color");
            if value.is_empty() {
                COLORS[0].to_string()
            } else {
                value
            }
        },
        sync_enabled: params
            .get("syncEnabled")
            .and_then(Value::as_bool)
            .unwrap_or(true),
        sync_interval: crate::param_int(params, "syncInterval", 5).clamp(0, 240),
        last_sync_at: 0,
        last_error: String::new(),
        host_bound: false,
        host_connection_id: String::new(),
        // legacy 路径不带 v2 引擎的连接设置回填（W8-B1），一律缺省。
        protocol: None,
        incoming_login: None,
        smtp_login: None,
        smtp_username: None,
        trusted_certificate_pem: None,
        receive_only: None,
    })
}

/// 加密方式归一化（hostconn 的宿主连接解析也用它）
pub(crate) fn normalize_security(value: &str) -> String {
    match value.to_lowercase().as_str() {
        "starttls" => "starttls".into(),
        "none" | "plain" => "none".into(),
        _ => "tls".into(),
    }
}

/// 新增账户：校验 → 保存密码/授权凭据 → 写库 → 尝试发现文件夹
pub fn add(app: Arc<App>, params: &Value) -> Result<Value, String> {
    let account = account_from_params(params, 0)?;
    // Graph 账户：凭据是 OAuth refresh_token（从 pending 会话认领）
    let client_secret_param = crate::param_str(params, "clientSecret");
    let credential = if account.provider == "graph" {
        if account.client_id.trim().is_empty() {
            return Err("请填写 Azure 应用的 Client ID".into());
        }
        if account.tenant_id.trim().is_empty() {
            return Err("请填写租户 ID（不确定时填 common）".into());
        }
        let state = crate::param_str(params, "oauthState");
        if state.is_empty() {
            // 纯后台接入（client_credentials）：无浏览器交互，直接访问 userId 的邮箱
            if client_secret_param.trim().is_empty() {
                return Err("请先完成浏览器授权，或填入 Client Secret 以纯后台接入".into());
            }
            if account.user_id.trim().is_empty() {
                return Err("纯后台接入需要填写目标邮箱（userId）".into());
            }
            String::new()
        } else {
            let refresh_token = crate::oauth::claim(&app, &state)?;
            refresh_token
        }
    } else {
        let password = crate::param_str(params, "password");
        if password.trim().is_empty() {
            return Err("请填写邮箱密码或授权码".into());
        }
        password
    };

    {
        let conn = app.db();
        if db::account_by_email(&conn, &account.email)
            .map_err(|error| format!("读取账户失败：{error}"))?
            .is_some()
        {
            return Err("这个邮箱已经添加过了".into());
        }
    }

    if account.provider != "graph" && params.get("verify").and_then(Value::as_bool).unwrap_or(true) {
        app.rt
            .block_on(sync::test_account(&account, &credential, None))
            .map_err(|error| format!("连接检测失败：{error}"))?;
    }
    // 浏览器授权的 Graph 账户：验证即授权本身（refresh_token 已到手），无需额外探测；
    // 纯后台账户：验证 = 换应用令牌 + 探测目标邮箱的文件夹
    if account.provider == "graph" && credential.is_empty() && params.get("verify").and_then(Value::as_bool).unwrap_or(true) {
        app.rt
            .block_on(async {
                let authority = crate::oauth::authority_base();
                let set = crate::oauth::client_credentials_token(&authority, &account.tenant_id, &account.client_id, client_secret_param.trim()).await?;
                crate::graph::GraphClient::new(set.access_token, &account.user_id).folders().await?;
                Ok::<(), String>(())
            })
            .map_err(|error| format!("后台接入验证失败：{error}"))?;
    }

    let reference = if account.provider == "graph" {
        format!("oauth2:{}", account.email)
    } else {
        format!("mail:{}", account.email)
    };
    let vault = if credential.is_empty() {
        // 纯后台接入：没有 refresh_token；client_secret 存独立通道（引用在插入后落库）
        app.secrets
            .save(&format!("graphsecret:{}", account.email), client_secret_param.trim())
            .map_err(|error| format!("保存应用凭据失败：{error}"))?
    } else {
        app.secrets
            .save(&reference, &credential)
            .map_err(|error| if account.provider == "graph" { format!("保存授权凭据失败：{error}") } else { format!("保存密码失败：{error}") })?
    };

    let mut account = account;
    let color = {
        let conn = app.db();
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM accounts", [], |row| row.get(0))
            .unwrap_or(0);
        COLORS[(count as usize) % COLORS.len()].to_string()
    };
    account.color = color;

    let id = {
        let conn = app.db();
        db::account_insert(&conn, &account, &reference)
            .map_err(|error| format!("保存账户失败：{error}"))?
    };
    account.id = id;

    // client_secret 引用落库：纯后台接入（secret 已在 vault 分支保存）与
    // 机密客户端（浏览器授权 + clientSecret，这里保存）都要落
    if account.provider == "graph" && !client_secret_param.trim().is_empty() {
        let secret_reference = format!("graphsecret:{}", account.email);
        if !credential.is_empty() {
            app.secrets
                .save(&secret_reference, client_secret_param.trim())
                .map_err(|error| format!("保存应用凭据失败：{error}"))?;
        }
        let conn = app.db();
        db::account_set_client_secret_ref(&conn, id, &secret_reference)
            .map_err(|error| format!("保存账户失败：{error}"))?;
    }

    // 文件夹发现失败不阻塞新增：可能只是暂时离线
    let mut warnings = Vec::new();
    if let Err(error) = discover(app.clone(), id) {
        warnings.push(format!("文件夹尚未同步：{error}"));
    }

    Ok(json!({
        "account": account,
        "vault": vault,
        "warnings": warnings,
    }))
}

/// 修改账户（可选更新密码）
pub fn update(app: Arc<App>, params: &Value) -> Result<Value, String> {
    let id = crate::param_int(params, "id", 0);
    if id <= 0 {
        return Err("缺少账户 ID".into());
    }
    let mut account = account_from_params(params, id)?;
    {
        let conn = app.db();
        let existing = db::account_get(&conn, id)
            .map_err(|error| format!("读取账户失败：{error}"))?
            .ok_or_else(|| "账户不存在".to_string())?;
        // W8-B4 降级保护（同 engine server_edit 的规则）：Graph/OAuth 账户
        // 的凭据由授权流管理，这次补丁不允许把它改写成密码账户指向别处；
        // 只放行同「接入种类」的字段级更新（tenant/clientId/userId/展示项/
        // 同步）。注意比较 OAuth↔密码的「种类」而非 auth_type 精确值——
        // oauth2_app 账户的常规编辑不带 clientSecret，重建时会推导成
        // "oauth2"，按精确值比较会误伤（W8 复审）。
        let incoming_is_oauth = account.provider == "graph"
            || account.auth_type == "oauth2"
            || account.auth_type == crate::model::AUTH_TYPE_APP_ONLY;
        let existing_is_oauth = existing.provider == "graph"
            || existing.auth_type == "oauth2"
            || existing.auth_type == crate::model::AUTH_TYPE_APP_ONLY;
        if incoming_is_oauth != existing_is_oauth {
            return Err(
                "不允许更改 Graph/OAuth 账户的接入类型：如需改为密码账户，请删除后重新添加".into(),
            );
        }
        if account.color.is_empty() {
            account.color = existing.color;
        }
        if !params.get("signature").is_some() {
            account.signature = existing.signature;
        }
    db::account_update(&conn, &account).map_err(|error| format!("保存账户失败：{error}"))?;
    }
    if account.provider == "graph" {
        // Graph 账户：重新授权（oauthState 认领新 refresh_token）或仅更新 tenant/clientId
        let state = crate::param_str(params, "oauthState");
        if !state.is_empty() {
            let refresh = crate::oauth::claim(&app, &state)?;
            let reference = format!("oauth2:{}", account.email);
            app.secrets
                .save(&reference, &refresh)
                .map_err(|error| format!("保存授权凭据失败：{error}"))?;
        }
        // 机密客户端：允许更新 clientSecret（旧引用指向的值被覆盖）
        let client_secret_param = crate::param_str(params, "clientSecret");
        if !client_secret_param.trim().is_empty() {
            let secret_reference = format!("graphsecret:{}", account.email);
            app.secrets
                .save(&secret_reference, client_secret_param.trim())
                .map_err(|error| format!("保存应用凭据失败：{error}"))?;
            let conn = app.db();
            db::account_set_client_secret_ref(&conn, id, &secret_reference)
                .map_err(|error| format!("保存账户失败：{error}"))?;
        }
        return Ok(json!({ "account": account }));
    }
    let password = crate::param_str(params, "password");
    if !password.trim().is_empty() {
        let reference = format!("mail:{}", account.email);
        app.secrets
            .save(&reference, &password)
            .map_err(|error| format!("保存密码失败：{error}"))?;
    }
    Ok(json!({ "account": account }))
}

/// 删除账户：本地缓存、密码一并清理
pub fn remove(app: Arc<App>, params: &Value) -> Result<Value, String> {
    let id = crate::param_int(params, "id", 0);
    let account = {
        let conn = app.db();
        db::account_get(&conn, id)
            .map_err(|error| format!("读取账户失败：{error}"))?
            .ok_or_else(|| "账户不存在".to_string())?
    };
    app.secrets.delete(&format!("mail:{}", account.email));
    app.secrets.delete(&format!("oauth2:{}", account.email));
    app.secrets.delete(&format!("graphsecret:{}", account.email));
    {
        let conn = app.db();
        db::account_delete(&conn, id).map_err(|error| format!("删除账户失败：{error}"))?;
    }
    let _ = std::fs::remove_dir_all(app.data_dir.join("raw").join(id.to_string()));
    Ok(json!({ "deleted": true }))
}

/// 按邮箱清掉 legacy 库里的同名账户（行、凭据、原始邮件缓存），返回清掉的个数。
///
/// flectar 引擎删账户时调用：迁移只复制、不删 legacy 行，而 `migrate::run` 靠
/// 「core 里没有这个邮箱」判断要不要导入——旧行留着，已删除的账户下次启动就会连同
/// 旧凭据被重新导入。
pub fn remove_by_email(app: &Arc<App>, email: &str) -> usize {
    let wanted = email.trim();
    if wanted.is_empty() {
        return 0;
    }
    let ids: Vec<i64> = {
        let conn = app.db();
        db::account_list(&conn)
            .unwrap_or_default()
            .into_iter()
            .filter(|account| account.email.trim().eq_ignore_ascii_case(wanted))
            .map(|account| account.id)
            .collect()
    };
    let mut removed = 0;
    for id in ids {
        match remove(Arc::clone(app), &json!({ "id": id })) {
            Ok(_) => removed += 1,
            Err(error) => eprintln!("[dbx-mail] 清理旧库账户 {id} 失败：{error}"),
        }
    }
    removed
}

/// 连接检测（不写库）
pub fn test(app: Arc<App>, params: &Value) -> Result<Value, String> {
    let account = account_from_params(params, 0)?;
    if account.provider == "graph" {
        // Graph 账户用已保存的授权凭据验证（向导流程里授权本身即是验证）
        let lines = sync::test_account_graph(Arc::clone(&app), &account)
            .map_err(|error| format!("连接失败：{error}"))?;
        return Ok(json!({ "ok": true, "lines": lines }));
    }
    let password = crate::param_str(params, "password");
    if password.trim().is_empty() {
        return Err("请填写密码或授权码".into());
    }
    let lines = app
        .rt
        .block_on(sync::test_account(&account, &password, None))
        .map_err(|error| format!("连接失败：{error}"))?;
    Ok(json!({ "ok": true, "lines": lines }))
}

/// 发现并保存文件夹（新增账户后调用，也可手动重试）
pub fn discover(app: Arc<App>, account_id: i64) -> Result<Value, String> {
    let account = {
        let conn = app.db();
        db::account_get(&conn, account_id)
            .map_err(|error| format!("读取账户失败：{error}"))?
            .ok_or_else(|| "账户不存在".to_string())?
    };
    if account.provider == "graph" {
        sync::graph_discover(Arc::clone(&app), &account)
            .map_err(|error| format!("文件夹发现失败：{error}"))?;
        return Ok(json!({ "ok": true }));
    }
    let password = app.load_password(account_id)?;
    let login = Login {
        host: account.imap_host.clone(),
        port: account.imap_port,
        security: account.imap_security.clone(),
        username: account.username.clone(),
        password,
    };
    let remote = app
        .rt
        .block_on(async {
            let mut client = ImapClient::open(&login).await?;
            let mailboxes = client.list().await?;
            let mut counts = Vec::new();
            for mailbox in mailboxes.iter().filter(|item| item.selectable) {
                if let Ok(value) = client.status(&mailbox.name).await {
                    counts.push((mailbox.name.clone(), value));
                }
            }
            client.logout().await;
            Ok::<_, String>((mailboxes, counts))
        })?;

    let conn = app.db();
    for (index, mailbox) in remote.0.iter().enumerate() {
        let _ = db::mailbox_upsert(
            &conn,
            account_id,
            &mailbox.name,
            &mailbox.delimiter,
            &mailbox.role,
            mailbox.selectable,
            index as i64,
            "",
        );
    }
    for (name, (total, unread)) in &remote.1 {
        let id: Option<i64> = conn
            .query_row(
                "SELECT id FROM mailboxes WHERE account_id = ?1 AND name = ?2",
                params![account_id, name],
                |row| row.get(0),
            )
            .ok();
        if let Some(id) = id {
            let _ = db::mailbox_set_counts(&conn, id, *total, *unread);
        }
    }
    let list = db::mailbox_list(&conn, account_id).map_err(|error| format!("读取文件夹失败：{error}"))?;
    Ok(json!({ "mailboxes": list }))
}

/// 按角色取文件夹 id（背景同步用）
pub fn mailbox_ids_for(conn: &rusqlite::Connection, account_id: i64, roles: &[&str]) -> Vec<i64> {
    let mut ids = Vec::new();
    for role in roles {
        if let Ok(id) = conn.query_row(
            "SELECT id FROM mailboxes WHERE account_id = ?1 AND role = ?2 AND selectable = 1 LIMIT 1",
            params![account_id, role],
            |row| row.get::<_, i64>(0),
        ) {
            ids.push(id);
        }
    }
    ids
}

#[cfg(test)]
mod preset_tests {
    use super::*;

    #[test]
    fn presets_are_well_formed_and_unique() {
        let items = presets();
        assert!(items.len() >= 18, "预设库应有 18 家以上，实际 {}", items.len());
        let mut keys = std::collections::BTreeSet::new();
        for item in &items {
            assert!(keys.insert(item.key.as_str()), "key 重复：{}", item.key);
            assert!(!item.label.is_empty() && !item.hint.is_empty());
            match item.provider.as_str() {
                "graph" => {
                    assert!(item.imap_host.is_empty() && item.smtp_port == 0, "graph 预设不应带服务器");
                }
                "imap" => {
                    assert!(!item.imap_host.is_empty(), "{} 缺收件服务器", item.key);
                    assert!(item.imap_port > 0 && item.smtp_port > 0);
                    assert!(["tls", "starttls", "none"].contains(&item.imap_security.as_str()));
                    // POP3 三字段要么全空要么全有
                    let pop3_any = !item.pop3_host.is_empty() || item.pop3_port != 0;
                    let pop3_full = !item.pop3_host.is_empty() && item.pop3_port != 0;
                    assert_eq!(pop3_any, pop3_full, "{} 的 POP3 字段应成组", item.key);
                    assert!(item.jmap_url.is_empty() || item.jmap_url.starts_with("https://"));
                }
                other => panic!("未知 provider：{other}"),
            }
        }
    }

    #[test]
    fn domain_matching_hits_expanded_library() {
        for (email, key) in [
            ("demo@qq.com", "qq"),
            ("demo@foxmail.com", "qq"),
            ("demo@163.com", "163"),
            ("demo@126.com", "126"),
            ("demo@yeah.net", "yeah"),
            ("demo@fastmail.com", "fastmail"),
            ("demo@proton.me", "proton"),
            ("demo@gmx.com", "gmx"),
        ] {
            assert_eq!(preset_for(email).map(|p| p.key).as_deref(), Some(key), "{email}");
        }
        // 无域名条目（企业邮）不参与匹配；未知域名不误伤
        assert!(preset_for("demo@corp.example").is_none());
    }
}

#[cfg(test)]
mod update_guard_tests {
    use super::*;
    use serde_json::json;
    use std::sync::Arc;

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "dbx-mail-update-guard-{tag}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// 最小 App：`update` 的 legacy 路径只碰 db 与 secrets，不需要引擎。
    fn test_app(tag: &str) -> Arc<App> {
        let dir = temp_dir(tag);
        let conn = crate::db::open(&dir.join("dbx-mail.db")).unwrap();
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .enable_all()
            .build()
            .unwrap();
        let secrets = crate::secrets::SecretStore::new(&dir);
        Arc::new(App {
            data_dir: dir.clone(),
            db: std::sync::Mutex::new(conn),
            secrets,
            rt: runtime,
            syncing: crate::SyncRegistry::new(),
            token_cache: std::sync::Mutex::new(std::collections::HashMap::new()),
            oauth_pending: std::sync::Mutex::new(std::collections::HashMap::new()),
            host_sessions: std::sync::Mutex::new(std::collections::HashMap::new()),
            engine_links: std::sync::Mutex::new(crate::engine::hostconn::load_links(&dir)),
            engine_oauth: std::sync::Mutex::new(std::collections::HashMap::new()),
            engine_migration: std::sync::Mutex::new(None),
            engine: std::sync::Mutex::new(None),
            engine_error: std::sync::Mutex::new(None),
        })
    }

    fn insert_account(app: &App, provider: &str, auth_type: &str) -> i64 {
        let account = Account {
            id: 0,
            email: "alice@example.com".into(),
            display_name: "Work".into(),
            username: "alice".into(),
            provider: provider.into(),
            auth_type: auth_type.into(),
            tenant_id: "common".into(),
            client_id: "11111111-2222-3333-4444-555555555555".into(),
            imap_host: "graph.microsoft.com".into(),
            imap_port: 443,
            imap_security: "tls".into(),
            smtp_host: "graph.microsoft.com".into(),
            smtp_port: 0,
            smtp_security: "tls".into(),
            signature: String::new(),
            color: "#e8660c".into(),
            sync_enabled: true,
            sync_interval: 5,
            last_sync_at: 0,
            last_error: String::new(),
            host_bound: false,
            host_connection_id: String::new(),
            user_id: String::new(),
            protocol: None,
            incoming_login: None,
            smtp_login: None,
            smtp_username: None,
            trusted_certificate_pem: None,
            receive_only: None,
        };
        let conn = app.db();
        crate::db::account_insert(&conn, &account, "").unwrap()
    }

    #[test]
    fn remove_by_email_purges_row_secrets_and_raw_cache() {
        // 引擎删账户时必须同步清掉 legacy 同名账户：否则 migrate::run 看到「core 里没有这个
        // 邮箱」就会在下次启动把已删除的账户连同凭据重新导入。
        std::env::set_var("DBX_MAIL_SECRET_FILE", "1");
        let app = test_app("purge-by-email");
        let id = insert_account(&app, "imap", "password");
        app.secrets.save("mail:alice@example.com", "pw").unwrap();
        let raw = app.data_dir.join("raw").join(id.to_string());
        std::fs::create_dir_all(&raw).unwrap();
        std::fs::write(raw.join("1.eml"), "x").unwrap();

        // 邮箱比较不分大小写、忽略首尾空白（core 与 legacy 的大小写写法可能不同）。
        assert_eq!(remove_by_email(&app, "  ALICE@example.com "), 1);

        assert!(crate::db::account_get(&app.db(), id).unwrap().is_none());
        assert_eq!(app.secrets.load("mail:alice@example.com").unwrap(), "");
        assert!(!raw.exists(), "原始邮件缓存目录应一并删除");
        // 幂等：第二次什么都不剩，也不报错。
        assert_eq!(remove_by_email(&app, "alice@example.com"), 0);
    }

    #[test]
    fn remove_by_email_leaves_other_addresses_alone() {
        std::env::set_var("DBX_MAIL_SECRET_FILE", "1");
        let app = test_app("purge-other");
        let id = insert_account(&app, "imap", "password");
        assert_eq!(remove_by_email(&app, "bob@example.com"), 0);
        assert_eq!(remove_by_email(&app, "   "), 0);
        assert!(crate::db::account_get(&app.db(), id).unwrap().is_some());
    }

    #[test]
    fn update_rejects_graph_to_password_downgrade() {
        // W8-B4：graph/oauth2 账户不允许被改写成密码账户指向别处。
        let app = test_app("downgrade");
        let id = insert_account(&app, "graph", "oauth2");
        let error = update(
            Arc::clone(&app),
            &json!({
                "id": id,
                "email": "alice@example.com",
                "provider": "imap",
                "imapHost": "imap.attacker.example",
                "smtpHost": "smtp.attacker.example",
                "password": "stolen",
            }),
        )
        .expect_err("降级改写应被拒绝");
        assert!(error.contains("接入类型"), "错误应点名接入类型：{error}");
        let conn = app.db();
        let kept = crate::db::account_get(&conn, id).unwrap().unwrap();
        assert_eq!(kept.provider, "graph");
        assert_eq!(kept.auth_type, "oauth2");
        assert_eq!(kept.imap_host, "graph.microsoft.com");
    }

    #[test]
    fn update_allows_same_kind_graph_field_edits() {
        // 同类型的字段级更新（tenant/displayName/color）照常放行。
        let app = test_app("same-kind");
        let id = insert_account(&app, "graph", "oauth2");
        let result = update(
            Arc::clone(&app),
            &json!({
                "id": id,
                "email": "alice@example.com",
                "provider": "graph",
                "tenantId": "organizations",
                "displayName": "Work Mail",
            }),
        )
        .expect("同类型更新应放行");
        assert_eq!(result["account"]["tenantId"], "organizations");
        assert_eq!(result["account"]["displayName"], "Work Mail");
    }

    #[test]
    fn update_allows_app_only_account_field_edits() {
        // W8 复审：oauth2_app 账户的常规编辑不带 clientSecret，重建时
        // auth_type 会推导成 "oauth2"——守卫按「OAuth↔密码种类」比较，
        // 不得按 auth_type 精确值误伤。
        let app = test_app("app-only");
        let id = insert_account(&app, "graph", crate::model::AUTH_TYPE_APP_ONLY);
        let result = update(
            Arc::clone(&app),
            &json!({
                "id": id,
                "email": "alice@example.com",
                "provider": "graph",
                "tenantId": "common",
                "displayName": "App-only Mail",
            }),
        )
        .expect("oauth2_app 字段级更新应放行");
        assert_eq!(result["account"]["displayName"], "App-only Mail");
        let conn = app.db();
        let kept = crate::db::account_get(&conn, id).unwrap().unwrap();
        assert_eq!(kept.auth_type, crate::model::AUTH_TYPE_APP_ONLY);
        assert_eq!(kept.imap_host, "graph.microsoft.com");
    }

    #[test]
    fn update_allows_plain_password_account_edits() {
        // 普通密码账户不设限：改服务器指向是合法操作。
        let app = test_app("plain");
        let id = insert_account(&app, "imap", "password");
        update(
            Arc::clone(&app),
            &json!({
                "id": id,
                "email": "alice@example.com",
                "provider": "imap",
                "imapHost": "imap.new.example",
                "smtpHost": "smtp.new.example",
            }),
        )
        .expect("密码账户改服务器应放行");
        let conn = app.db();
        let kept = crate::db::account_get(&conn, id).unwrap().unwrap();
        assert_eq!(kept.imap_host, "imap.new.example");
    }
}

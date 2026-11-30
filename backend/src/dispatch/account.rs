//! 账户与宿主连接域：`account/*`（预设、增删改查、账户级同步设置、OAuth
//! 授权转发、宿主连接绑定）与 `connection/*`（DBX 宿主连接）。

use std::sync::Arc;

use serde_json::{json, Value};

use crate::{
    App, RpcError, RpcResult, accounts, db, engine, hostconn, oauth, param_int, param_str, routed,
};

pub fn route(app: &Arc<App>, method: &str, params: &Value) -> Option<RpcResult> {
    match method {
        // 账户
        "account/presets" => Some(Ok(json!({ "items": accounts::presets() }))),
        "account/list" => Some(account_list(app)),
        "account/add" => Some(account_add(app, params)),
        "account/update" => Some(account_update(app, params)),
        "account/remove" => Some(account_remove(app, params)),
        "account/test" => Some(account_test(app, params)),
        "account/settings" => Some(account_settings(app, params)),
        "account/settingsSet" => Some(account_settings_set(app, params)),
        "account/discover" => Some(account_discover(app, params)),
        "account/byConnection" => Some(by_connection(app, params)),
        "account/oauthBegin" => Some(oauth_begin(app, params)),
        "account/oauthStatus" => Some(oauth_status(app, params)),
        "account/oauthCancel" => Some(oauth_cancel(app, params)),

        // B6：账户深度（文件夹角色、网络/超时、自动回复）。仅 flectar
        // 引擎有实现，legacy 引擎按域约定返回 -32004。
        "account/folderRoles" => Some(b6_only(app, params, engine::network::folder_roles)),
        "account/folderRoleSet" => Some(b6_only(app, params, engine::network::folder_role_set)),
        "account/network" => Some(b6_only(app, params, engine::network::account_network)),
        "account/networkSet" => Some(b6_only(app, params, engine::network::account_network_set)),
        "account/networkCheck" => Some(b6_only(app, params, engine::network::account_network_check)),
        "account/autoReply" => Some(b6_only(app, params, engine::auto_reply::auto_reply)),
        "account/autoReplySet" => Some(b6_only(app, params, engine::auto_reply::auto_reply_set)),
        "account/autoReplyCheck" => Some(b6_only(app, params, engine::auto_reply::auto_reply_check)),

        // B6：存储/快照/导出/导入。storage/* 域方法归在 account.rs 路由：
        // dispatch/mod.rs 的域路由表不归本批次所有，这里按完整方法名匹配，
        // 与其它域互不影响。
        "storage/stats" => Some(b6_only_no_params(app, engine::storage::stats)),
        "storage/snapshot" => Some(b6_only(app, params, engine::storage::snapshot)),
        "storage/cleanup" => Some(b6_only_no_params(app, engine::storage::cleanup)),
        "storage/cleanupSet" => Some(b6_only(app, params, engine::storage::cleanup_set)),
        "storage/cleanupRun" => Some(b6_only(app, params, engine::storage::cleanup_run)),
        "account/exportMail" => Some(b6_only(app, params, engine::storage::export_mail)),
        "account/importPreview" => Some(b6_only(app, params, engine::import::import_preview)),
        "account/import" => Some(b6_only(app, params, engine::import::import_run)),

        // W4-D：账户深度（自动发现/本地邮件/POP3 建号/Profile/账户颜色）。
        // autodiscover 是纯网络探测，引擎无关（同 connection/test）；
        // 其余方法仅 flectar 引擎实现，legacy 按 -32004 降级；
        // account/color 的 legacy 侧复用 accounts::update 的 color 字段。
        "account/autodiscover" => Some(engine::autodiscover::autodiscover(app, params)),
        "account/localMail" => Some(engine_only(app, engine::autodiscover::local_mail)),
        "account/createPop3" => Some(account_create_pop3(app, params)),
        "account/createJmap" => Some(account_create_jmap(app, params)),
        "account/color" => Some(account_color(app, params)),
        "profile/list" => Some(engine_only(app, engine::autodiscover::profile_list)),
        "profile/save" => Some(profile_save(app, params)),
        "profile/delete" => Some(profile_delete(app, params)),

        // DBX 宿主连接管理（connection-provider）。`connection/test` 是纯网络
        // 探测，两种引擎共用；建号/断连在 flectar 模式落到 core。
        "connection/test" => Some(Ok(hostconn::test(Arc::clone(app), params))),
        "connection/connect" => Some(connection_connect(app, params)),
        "connection/disconnect" => Some(connection_disconnect(app, params)),
        // W10：宿主连接表单的自定义动作（当前 prefill-preset）。引擎无关的
        // 纯本地数据查找，与 connection/test 同一定位，legacy/flectar 共用。
        "connection/action" => Some(connection_action(params)),
        _ => None,
    }
}

fn account_list(app: &Arc<App>) -> RpcResult {
    if let Some(result) = routed(app, |handle| engine::readonly::account_list(app, handle)) {
        result
    } else {
        let conn = app.db();
        Ok(json!({ "items": db::account_list(&conn)? }))
    }
}

fn account_add(app: &Arc<App>, params: &Value) -> RpcResult {
    if let Some(result) =
        routed(app, |handle| engine::readonly::account_add(app, handle, params))
    {
        result
    } else {
        Ok(accounts::add(Arc::clone(app), params)?)
    }
}

fn account_update(app: &Arc<App>, params: &Value) -> RpcResult {
    if let Some(result) =
        routed(app, |handle| engine::write::account_update(app, handle, params))
    {
        result
    } else {
        Ok(accounts::update(Arc::clone(app), params)?)
    }
}

fn account_remove(app: &Arc<App>, params: &Value) -> RpcResult {
    if let Some(result) =
        routed(app, |handle| engine::write::account_remove(app, handle, params))
    {
        result
    } else {
        Ok(accounts::remove(Arc::clone(app), params)?)
    }
}

fn account_test(app: &Arc<App>, params: &Value) -> RpcResult {
    Ok(accounts::test(Arc::clone(app), params)?)
}

fn account_settings(app: &Arc<App>, params: &Value) -> RpcResult {
    routed(app, |handle| engine::account_settings::get(app, handle, params))
        .ok_or_else(|| RpcError::new(-32004, "unsupported：legacy 引擎没有账户级同步设置"))?
}

fn account_settings_set(app: &Arc<App>, params: &Value) -> RpcResult {
    routed(app, |handle| engine::account_settings::set(app, handle, params))
        .ok_or_else(|| RpcError::new(-32004, "unsupported：legacy 引擎没有账户级同步设置"))?
}

fn account_discover(app: &Arc<App>, params: &Value) -> RpcResult {
    if let Some(result) =
        routed(app, |handle| engine::write::account_discover(app, handle, params))
    {
        result
    } else {
        let id = param_int(params, "id", 0);
        Ok(accounts::discover(Arc::clone(app), id)?)
    }
}

/// 宿主连接作用域：connectionId → 绑定的账户（宿主工作台按连接独立邮箱）
fn by_connection(app: &Arc<App>, params: &Value) -> RpcResult {
    if let Some(result) = routed(app, |handle| {
        engine::hostconn::by_connection(app, handle, params)
    }) {
        return result;
    }
    let connection_id = param_str(params, "connectionId");
    if connection_id.trim().is_empty() {
        return Err(RpcError::invalid("缺少 connectionId"));
    }
    let conn = app.db();
    let account = db::account_by_host(&conn, connection_id.trim())
        .map_err(|error| RpcError::invalid(&format!("读取账户失败：{error}")))?;
    Ok(json!({ "account": account }))
}

/// OAuth 授权（Microsoft 365 / Outlook.com）。flectar 模式下整条流程由
/// core 负责（`start_oauth` / `reauth_account`），插件只转发 URL 和结果。
fn oauth_begin(app: &Arc<App>, params: &Value) -> RpcResult {
    if let Some(result) =
        routed(app, |handle| engine::oauth::begin(app, handle, params))
    {
        return result;
    }
    let tenant = param_str(params, "tenantId");
    let client = param_str(params, "clientId");
    // 机密客户端：回调时的 code 交换需要 client_secret（仅驻内存）
    let mut secret = param_str(params, "clientSecret");
    if secret.trim().is_empty() {
        // 重新授权场景：前端拿不到（也不该拿到）存量 secret，按账户从
        // SecretStore 取回注入 pending，否则机密客户端的 code 交换必被拒
        let account_id = param_int(params, "accountId", 0);
        if account_id > 0 {
            let conn = app.db();
            if let Ok(Some(row)) = db::account_get(&conn, account_id) {
                if row.provider == "graph" {
                    if let Ok(stored) = app.secrets.load(&format!("graphsecret:{}", row.email)) {
                        secret = stored;
                    }
                }
            }
        }
    }
    if client.trim().is_empty() {
        return Err(RpcError::invalid("请填写 Azure 应用的 Client ID"));
    }
    let app = Arc::clone(app);
    let (url, state) = app
        .rt
        .block_on(oauth::begin(&app, &tenant, &client, &secret))
        .map_err(RpcError::internal)?;
    Ok(json!({ "authorizeUrl": url, "state": state, "expiresIn": 300 }))
}

fn oauth_status(app: &Arc<App>, params: &Value) -> RpcResult {
    if let Some(result) = routed(app, |_| engine::oauth::status(app, params)) {
        return result;
    }
    let state = param_str(params, "state");
    oauth::status(app, &state).map_err(RpcError::internal)
}

fn oauth_cancel(app: &Arc<App>, params: &Value) -> RpcResult {
    if let Some(result) = routed(app, |handle| engine::oauth::cancel(app, handle, params)) {
        return result;
    }
    let state = param_str(params, "state");
    oauth::cancel(app, &state);
    Ok(json!({ "ok": true }))
}

fn connection_connect(app: &Arc<App>, params: &Value) -> RpcResult {
    if let Some(result) = routed(app, |handle| {
        engine::hostconn::connect(app, handle, params)
    }) {
        result
    } else {
        Ok(hostconn::connect(Arc::clone(app), params)?)
    }
}

fn connection_disconnect(app: &Arc<App>, params: &Value) -> RpcResult {
    if let Some(result) = routed(app, |handle| {
        engine::hostconn::disconnect(app, handle, params)
    }) {
        result
    } else {
        Ok(hostconn::disconnect(Arc::clone(app), params)?)
    }
}

/// `connection/action`：纯数据动作（prefill-preset），不依赖引擎与 app 状态。
fn connection_action(params: &Value) -> RpcResult {
    Ok(hostconn::action(params)?)
}

/* ---------------- B6：账户深度与存储/导入 ---------------- */

/// B6 方法的公共门卫：只有 flectar 引擎有实现；legacy 引擎按域约定
/// 返回 -32004（与 `account/settings` 一致），而不是悄悄写旧库。
fn b6_only(
    app: &Arc<App>,
    params: &Value,
    call: impl FnOnce(&Arc<App>, &engine::EngineHandle, &Value) -> RpcResult,
) -> RpcResult {
    match routed(app, |handle| call(app, handle, params)) {
        Some(result) => result,
        None => Err(RpcError::new(-32004, "unsupported：legacy 引擎没有该账户深度/存储接口")),
    }
}

/// 无参数的 B6 方法（`storage/stats`、`storage/cleanup`）。
fn b6_only_no_params(
    app: &Arc<App>,
    call: impl FnOnce(&Arc<App>, &engine::EngineHandle) -> RpcResult,
) -> RpcResult {
    match routed(app, |handle| call(app, handle)) {
        Some(result) => result,
        None => Err(RpcError::new(-32004, "unsupported：legacy 引擎没有该存储接口")),
    }
}

/* ---------------- W4-D：账户深度 ---------------- */

/// W4-D 无参数方法（`account/localMail`、`profile/list`）：legacy -32004。
fn engine_only(
    app: &Arc<App>,
    call: impl FnOnce(&Arc<App>, &engine::EngineHandle) -> RpcResult,
) -> RpcResult {
    b6_only_no_params(app, call)
}

/// `account/createPop3`：仅 flectar 引擎（legacy 的 `accounts::add` 只认
/// IMAP/Graph，没有 POP3 形状，按域约定 -32004）。
fn account_create_pop3(app: &Arc<App>, params: &Value) -> RpcResult {
    match routed(app, |handle| engine::autodiscover::create_pop3(app, handle, params)) {
        Some(result) => result,
        None => Err(RpcError::new(-32004, "unsupported：legacy 引擎不支持 POP3 建号")),
    }
}

/// `account/createJmap`：仅 flectar 引擎（legacy 没有 JMAP 形状，按域约定
/// -32004）；core 的 `add_account_password(MailProtocol::Jmap)` 带 jmap_url。
fn account_create_jmap(app: &Arc<App>, params: &Value) -> RpcResult {
    match routed(app, |handle| engine::autodiscover::create_jmap(app, handle, params)) {
        Some(result) => result,
        None => Err(RpcError::new(-32004, "unsupported：legacy 引擎不支持 JMAP 建号")),
    }
}

/// `account/color`：flectar 走 core `set_account_color`（账户色会把账户移出
/// 所有 Profile，core 语义）；legacy 复用 `account/update` 的 color 字段。
fn account_color(app: &Arc<App>, params: &Value) -> RpcResult {
    if let Some(result) =
        routed(app, |handle| engine::autodiscover::account_color(app, handle, params))
    {
        return result;
    }
    let account_id = param_int(params, "accountId", 0);
    if account_id <= 0 {
        return Err(RpcError::invalid("缺少 accountId"));
    }
    let mut patch = serde_json::Map::new();
    patch.insert("id".into(), json!(account_id));
    patch.insert("color".into(), json!(param_str(params, "color")));
    accounts::update(Arc::clone(app), &Value::Object(patch)).map_err(RpcError::invalid)?;
    Ok(json!({ "ok": true }))
}

/// `profile/save`：仅 flectar 引擎；legacy -32004。
fn profile_save(app: &Arc<App>, params: &Value) -> RpcResult {
    match routed(app, |handle| engine::autodiscover::profile_save(app, handle, params)) {
        Some(result) => result,
        None => Err(RpcError::new(-32004, "unsupported：legacy 引擎没有 Profile 功能")),
    }
}

/// `profile/delete`：仅 flectar 引擎；legacy -32004。
fn profile_delete(app: &Arc<App>, params: &Value) -> RpcResult {
    match routed(app, |handle| engine::autodiscover::profile_delete(app, handle, params)) {
        Some(result) => result,
        None => Err(RpcError::new(-32004, "unsupported：legacy 引擎没有 Profile 功能")),
    }
}

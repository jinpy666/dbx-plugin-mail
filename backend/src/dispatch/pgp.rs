//! PGP 域：`pgp/*`（GnuPG 桥探测、密钥列表、签名/加密/解密）。
//! 实现见 [`crate::engine::pgp`]；未检测到 GnuPG 时返回可读错误。

use std::sync::Arc;

use serde_json::Value;

use crate::{App, RpcError, RpcResult, engine, param_str, routed};

pub fn route(app: &Arc<App>, method: &str, params: &Value) -> Option<RpcResult> {
    match method {
        "pgp/status" => Some(pgp_status(app, params)),
        "pgp/keys" => Some(pgp_keys(app, params)),
        "pgp/sign" => Some(pgp_sign(app, params)),
        "pgp/encrypt" => Some(pgp_encrypt(app, params)),
        "pgp/decrypt" => Some(pgp_decrypt(app, params)),
        _ => None,
    }
}

fn pgp_status(app: &Arc<App>, _params: &Value) -> RpcResult {
    if let Some(result) = routed(app, |handle| engine::pgp::status(app, handle)) {
        result
    } else {
        Err(RpcError::new(-32004, "当前引擎不支持 PGP 域"))
    }
}

fn pgp_keys(app: &Arc<App>, params: &Value) -> RpcResult {
    let _secret = param_str(params, "secretOnly");
    if let Some(result) = routed(app, |handle| engine::pgp::keys(app, handle, params)) {
        result
    } else {
        Err(RpcError::new(-32004, "当前引擎不支持 PGP 域"))
    }
}

fn pgp_sign(app: &Arc<App>, params: &Value) -> RpcResult {
    if let Some(result) = routed(app, |handle| engine::pgp::sign(app, handle, params)) {
        result
    } else {
        Err(RpcError::new(-32004, "当前引擎不支持 PGP 域"))
    }
}

fn pgp_encrypt(app: &Arc<App>, params: &Value) -> RpcResult {
    if let Some(result) = routed(app, |handle| engine::pgp::encrypt(app, handle, params)) {
        result
    } else {
        Err(RpcError::new(-32004, "当前引擎不支持 PGP 域"))
    }
}

fn pgp_decrypt(app: &Arc<App>, params: &Value) -> RpcResult {
    if let Some(result) = routed(app, |handle| engine::pgp::decrypt(app, handle, params)) {
        result
    } else {
        Err(RpcError::new(-32004, "当前引擎不支持 PGP 域"))
    }
}

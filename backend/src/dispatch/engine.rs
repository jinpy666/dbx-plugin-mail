//! 引擎/协议基础域：`ping`、`capabilities/get`、`engine/status`、
//! `engine/migration`、`app/info`。

use std::sync::Arc;

use serde_json::{json, Value};

use crate::{PLUGIN_VERSION, App, RpcResult, engine_status};

pub fn route(app: &Arc<App>, method: &str, _params: &Value) -> Option<RpcResult> {
    match method {
        "ping" => Some(Ok(json!({ "ok": true, "version": PLUGIN_VERSION }))),

        // 协议 v2：能力探针与引擎状态（P1 只有脚手架，业务方法仍是 legacy）
        "capabilities/get" => Some(Ok(crate::engine::capabilities())),
        "engine/status" => Some(Ok(engine_status(app))),
        "engine/migration" => Some(crate::engine::migrate::status(app)),
        "app/info" => Some(Ok(json!({
            "version": PLUGIN_VERSION,
            "dataDir": app.data_dir.to_string_lossy(),
            "vault": app.secrets.backend(),
            "platform": std::env::consts::OS,
        }))),
        _ => None,
    }
}

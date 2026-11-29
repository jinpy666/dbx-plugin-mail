//! 设置域：`settings/get`、`settings/set`。

use std::sync::Arc;

use serde_json::{json, Value};

use crate::{App, RpcResult, db, engine, routed};

pub fn route(app: &Arc<App>, method: &str, params: &Value) -> Option<RpcResult> {
    match method {
        // 设置
        "settings/get" => Some(settings_get(app)),
        "settings/set" => Some(settings_set(app, params)),
        _ => None,
    }
}

fn settings_get(app: &Arc<App>) -> RpcResult {
    if let Some(result) = routed(app, |handle| engine::settings::get(app, handle)) {
        result
    } else {
        let conn = app.db();
        Ok(json!({ "settings": db::load_settings(&conn)? }))
    }
}

fn settings_set(app: &Arc<App>, params: &Value) -> RpcResult {
    if let Some(result) = routed(app, |handle| engine::settings::set(app, handle, params)) {
        result
    } else {
        crate::settings_set(app, params)
    }
}

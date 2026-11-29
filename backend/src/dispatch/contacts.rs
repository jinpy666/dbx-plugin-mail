//! 联系人域：`contacts/list`（legacy 语义保留）+ core 接管的 `contact/*`。
//!
//! `contact/*` 仅默认引擎支持；legacy 回退没有联系人记录表，显式返回
//! `-32004`。方法语义与实现见 `engine::contacts`。

use std::sync::Arc;

use serde_json::{json, Value};

use crate::{App, RpcError, RpcResult, db, engine, routed};

pub fn route(app: &Arc<App>, method: &str, params: &Value) -> Option<RpcResult> {
    match method {
        // 联系人（legacy 只读参与者列表，语义保留）
        "contacts/list" => Some(contacts_list(app)),

        // 联系人（core 接管）
        "contact/list" => Some(engine_only(app, params, engine::contacts::list)),
        "contact/save" => Some(engine_only(app, params, engine::contacts::save)),
        "contact/delete" => Some(engine_only(app, params, engine::contacts::delete)),
        "contact/suggest" => Some(engine_only(app, params, engine::contacts::suggest)),
        "contact/autocomplete" => Some(engine_only(app, params, engine::contacts::autocomplete)),
        "contact/photo" => Some(engine_only(app, params, engine::contacts::photo)),
        "contact/importPreview" => Some(engine_only(app, params, engine::contacts::import_preview)),
        "contact/import" => Some(engine_only(app, params, engine::contacts::import)),
        "contact/export" => Some(engine_only(app, params, engine::contacts::export)),
        "contact/resolve" => Some(engine_only(app, params, engine::contacts::resolve)),
        "contact/connections" => {
            Some(engine_only(app, params, |app, handle, _params| {
                engine::contacts::connections(app, handle)
            }))
        }
        "contact/connect" => Some(engine_only(app, params, engine::contacts::connect)),
        "contact/connectStatus" => {
            Some(engine_only(app, params, engine::contacts::connect_status))
        }
        "contact/disconnect" => Some(engine_only(app, params, engine::contacts::disconnect)),
        "contact/setEnabled" => Some(engine_only(app, params, engine::contacts::set_enabled)),
        "contact/addressbooks" => Some(engine_only(app, params, engine::contacts::addressbooks)),
        "contact/clearSuggestions" => {
            Some(engine_only(app, params, |app, handle, _params| {
                engine::contacts::clear_suggestions(app, handle)
            }))
        }
        _ => None,
    }
}

/// core 专属方法：引擎未启动（legacy 档/启动失败）时统一 `-32004`。
fn engine_only(
    app: &Arc<App>,
    params: &Value,
    call: impl FnOnce(&Arc<App>, &engine::EngineHandle, &Value) -> RpcResult,
) -> RpcResult {
    routed(app, |handle| call(app, handle, params))
        .ok_or_else(|| RpcError::new(-32004, "unsupported：legacy 引擎没有联系人记录"))?
}

fn contacts_list(app: &Arc<App>) -> RpcResult {
    let conn = app.db();
    Ok(json!({ "items": db::contacts_list(&conn, 400)? }))
}

//! 文件系统域：`fs/*`（目录浏览、本地文件读取、拖入附件暂存、附件另存）。

use std::sync::Arc;

use serde_json::{json, Value};

use crate::{App, RpcError, RpcResult, db, files, param_int, param_str, sync};

pub fn route(app: &Arc<App>, method: &str, params: &Value) -> Option<RpcResult> {
    match method {
        // 文件系统
        "fs/dirs" => Some(fs_dirs(params)),
        "fs/files" => Some(fs_files(params)),
        "fs/readFile" => Some(fs_read_file(params)),
        "fs/saveUpload" => Some(fs_save_upload(app, params)),
        "fs/defaultDir" => Some(Ok(json!({ "path": files::default_output_dir(&app.data_dir) }))),
        "fs/saveAttachment" => Some(fs_save_attachment(app, params)),
        _ => None,
    }
}

fn fs_dirs(params: &Value) -> RpcResult {
    let path = param_str(params, "path");
    Ok(serde_json::to_value(files::list_dirs(&path)?).unwrap_or(Value::Null))
}

fn fs_files(params: &Value) -> RpcResult {
    let path = param_str(params, "path");
    Ok(json!({ "items": files::list_files(&path)? }))
}

fn fs_read_file(params: &Value) -> RpcResult {
    let path = param_str(params, "path");
    let file = files::read_local_file(&path)?;
    Ok(json!({
        "name": file.name,
        "path": file.path,
        "mime": file.mime,
        "size": file.size,
        "dataBase64": file.data_base64,
    }))
}

fn fs_save_upload(app: &Arc<App>, params: &Value) -> RpcResult {
    let name = param_str(params, "name");
    let data = param_str(params, "dataBase64");
    let file = files::save_upload(&app.data_dir, &name, &data)?;
    Ok(json!({
        "name": file.name,
        "path": file.path,
        "mime": file.mime,
        "size": file.size,
    }))
}

fn fs_save_attachment(app: &Arc<App>, params: &Value) -> RpcResult {
    let message_id = param_int(params, "messageId", 0);
    let index = param_int(params, "index", 0);
    let dir = param_str(params, "dir");
    let fallback = param_str(params, "filename");
    let detail = app
        .rt
        .block_on(sync::ensure_body(Arc::clone(app), message_id, true))?;
    let raw_path = {
        let conn = app.db();
        db::message_raw_path(&conn, message_id)?.unwrap_or_default()
    };
    if raw_path.is_empty() {
        return Err(RpcError::internal("本机没有这封邮件的副本"));
    }
    let raw = std::fs::read(&raw_path)?;
    let path = files::save_attachment(&raw, index, &dir, &fallback)?;
    let _ = detail;
    Ok(json!({ "path": path }))
}

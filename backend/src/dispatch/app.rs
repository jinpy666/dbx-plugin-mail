//! `app/bootstrap`：默认引擎已启动走 core 引导，否则回落 legacy 首屏数据。

use std::sync::Arc;

use serde_json::Value;

use crate::{App, RpcResult, bootstrap, routed};

pub fn route(app: &Arc<App>, method: &str, params: &Value) -> Option<RpcResult> {
    match method {
        // 初始化数据
        "app/bootstrap" => {
            let result =
                routed(app, |handle| crate::engine::bootstrap::bootstrap(app, handle, params));
            Some(result.unwrap_or_else(|| bootstrap(app, params)))
        }
        _ => None,
    }
}

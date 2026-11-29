//! MCP 工具面：`mcp/tools`、`mcp/call`（内置 AI / 外部 dbx MCP；
//! sidecar-protocol §9）。

use std::sync::Arc;

use serde_json::Value;

use crate::{App, RpcResult, mcp};

pub fn route(app: &Arc<App>, method: &str, params: &Value) -> Option<RpcResult> {
    match method {
        // MCP 工具面（内置 AI / 外部 dbx MCP；sidecar-protocol §9）
        "mcp/tools" => Some(Ok(mcp::tool_definitions())),
        "mcp/call" => Some(mcp::call(app, params)),
        _ => None,
    }
}

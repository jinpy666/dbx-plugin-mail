//! B10 填充：`ai/*` 与 `translation/*`（AI 能力域路由）。
//!
//! - legacy 引擎（引擎未启动）统一 `-32004` unsupported，与 identities 域一致；
//! - 隐私关闭的错误约定（-32000 + `AI_PRIVACY_DISABLED` 前缀）见 `engine/ai.rs`；
//! - 方法体逐条在 [`engine_ai`] 与 [`engine_host_ai`]，本文件只做路由与降级。

use std::sync::Arc;

use serde_json::Value;

use crate::engine::ai as engine_ai;
use crate::engine::host_ai as engine_host_ai;
use crate::{App, RpcError, RpcResult, routed};

const LEGACY_UNSUPPORTED: i64 = -32004;

pub fn route(app: &Arc<App>, method: &str, params: &Value) -> Option<RpcResult> {
    match method {
        // AI 状态/隐私
        "ai/status" => Some(ai_call(app, |handle| engine_ai::status(app, handle))),
        "ai/privacySet" => Some(ai_call(app, |_| engine_ai::privacy_set(app, params))),
        // 生成拆两步：sidecar 拼 prompt / 解析结果，模型调用由前端走 host.ai
        "ai/prepare" => Some(ai_call(app, |handle| engine_host_ai::prepare(app, handle, params))),
        "ai/complete" => Some(ai_call(app, |handle| engine_host_ai::complete(app, handle, params))),
        // 翻译域（独立服务，不依赖 AI 服务配置）
        "translation/settings" => {
            Some(ai_call(app, |handle| engine_ai::translation_settings_get(app, handle)))
        }
        "translation/settingsSet" => {
            Some(ai_call(app, |handle| engine_ai::translation_settings_set(app, handle, params)))
        }
        "translation/key" => Some(ai_call(app, |handle| engine_ai::translation_key(app, handle, params))),
        "translation/targets" => {
            Some(ai_call(app, |handle| engine_ai::translation_targets(app, handle)))
        }
        "translation/offer" => {
            Some(ai_call(app, |handle| engine_ai::translation_offer(app, handle, params)))
        }
        "translation/translate" => {
            Some(ai_call(app, |handle| engine_ai::translation_translate(app, handle, params)))
        }
        _ => None,
    }
}

/// 经 `routed` 调引擎；legacy 档回 `-32004`（AI/翻译设置只在 flectar 引擎上）。
fn ai_call(
    app: &Arc<App>,
    call: impl FnOnce(&crate::engine::EngineHandle) -> RpcResult,
) -> RpcResult {
    routed(app, call).ok_or_else(legacy_unsupported)?
}

fn legacy_unsupported() -> RpcError {
    RpcError::new(
        LEGACY_UNSUPPORTED,
        "unsupported：legacy 引擎没有 AI/翻译能力，请使用默认引擎",
    )
}

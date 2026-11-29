//! B10 填充：`ai/*` 与 `translation/*`（AI 能力域路由）。
//!
//! - legacy 引擎（引擎未启动）统一 `-32004` unsupported，与 identities 域一致；
//! - 未配置/隐私关闭的错误约定（-32000 + `AI_NOT_CONFIGURED` /
//!   `AI_PRIVACY_DISABLED` 前缀）见 `engine/ai.rs` 文件头；
//! - 方法体逐条在 [`engine_ai`]，本文件只做路由与降级。
//!
//! ── 编译桥（集成时处理，其余代码不用动）────────────────────────────
//! `engine/mod.rs` 归集成分支所有；波次末集成者加 `pub mod ai;` 后，把下面
//! 两行替换为 `use crate::engine::ai as engine_ai;`（避免双份编译与双份测试）。
use crate::engine::ai as engine_ai;
// ─────────────────────────────────────────────────────────────────────

use std::sync::Arc;

use serde_json::Value;

use crate::{App, RpcError, RpcResult, routed};

const LEGACY_UNSUPPORTED: i64 = -32004;

pub fn route(app: &Arc<App>, method: &str, params: &Value) -> Option<RpcResult> {
    match method {
        // AI 状态/设置/密钥/模型
        "ai/status" => Some(ai_call(app, |handle| engine_ai::status(app, handle))),
        "ai/settings" => Some(ai_call(app, |handle| engine_ai::settings_get(app, handle))),
        "ai/settingsSet" => Some(ai_call(app, |handle| engine_ai::settings_set(app, handle, params))),
        "ai/key" => Some(ai_call(app, |handle| engine_ai::key_set(app, handle, params))),
        "ai/privacySet" => Some(ai_call(app, |_| engine_ai::privacy_set(app, params))),
        "ai/models" => Some(ai_call(app, |handle| engine_ai::models(app, handle, params))),
        // 生成类（未配置/隐私关 → AI_NOT_CONFIGURED / AI_PRIVACY_DISABLED）
        "ai/summarize" => Some(ai_call(app, |handle| engine_ai::summarize(app, handle, params))),
        "ai/quickReplies" => Some(ai_call(app, |handle| engine_ai::quick_replies(app, handle, params))),
        "ai/draft" => Some(ai_call(app, |handle| engine_ai::draft(app, handle, params))),
        "ai/rewrite" => Some(ai_call(app, |handle| engine_ai::rewrite(app, handle, params))),
        "ai/answer" => Some(ai_call(app, |handle| engine_ai::answer(app, handle, params))),
        "ai/signature" => Some(ai_call(app, |handle| engine_ai::signature(app, handle, params))),
        "ai/learnVoice" => Some(ai_call(app, |handle| engine_ai::learn_voice(app, handle))),
        "ai/command" => Some(ai_call(app, |handle| engine_ai::command(app, handle, params))),
        "ai/ask" => Some(ai_call(app, |handle| engine_ai::ask(app, handle, params))),
        "ai/planAutomation" => Some(ai_call(app, |handle| engine_ai::plan_automation(app, handle, params))),
        "ai/usage" => Some(ai_call(app, |handle| engine_ai::usage(app, handle))),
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

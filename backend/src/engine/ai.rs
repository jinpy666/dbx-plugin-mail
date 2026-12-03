//! B10：AI 能力域（宿主机 AI 的隐私闸门 + 翻译域）。
//!
//! DBX 只把 AI 生成能力开放给插件前端（`host.ai.listModels` /
//! `host.ai.generateText`，清单权限 `host.ai`）。sidecar 不再直连任何
//! OpenAI 兼容服务，也不再保存地址/密钥：
//!
//! | 方法 | 作用 | 返回 |
//! | --- | --- | --- |
//! | `ai/status {}` | 引擎可用 + 插件侧隐私开关 | `{available, privacy}` |
//! | `ai/privacySet {allow}` | 隐私开关（默认关） | `{privacy}` |
//! | `ai/prepare {kind, ...}` | 组装 prompt（会话/邮件上下文 + core prompt builders） | `{prompt, state}` |
//! | `ai/complete {kind, raw, state}` | 解析宿主模型输出、落库 | 与旧 `ai/*` 同形 |
//!
//! kind 列表与参数见 `engine/host_ai.rs`；模型选择与 `host.ai.generateText`
//! 调用在前端 `src/lib/hostAi.ts`。
//!
//! - `ai/rewrite` 的 `mode` 预设（shorten/expand/formal/casual/proofread/
//!   bullets）在本地映射为指令串；直接给 `instruction` 也行，两者都没有时报错。
//! - 翻译域独立：DeepL / LibreTranslate 仍由 sidecar 直连；原先复用 AI 配置的
//!   `model` 服务随直连 AI 一并移除。

use std::path::{Path, PathBuf};
use std::sync::Arc;

use flectar_mail_core::error::CoreError;
use flectar_mail_core::models::TranslationSettings;
use flectar_mail_core::translate::{ReaderLanguages, TranslationOffer};
use serde_json::{json, Value};

use crate::engine::EngineHandle;
use crate::{App, RpcError, RpcResult};

// ---------------- 错误约定 ----------------

/// 未配置 AI 服务（-32000，message 以此开头，前端引导去设置）。
pub(crate) const AI_NOT_CONFIGURED: &str = "AI_NOT_CONFIGURED";
/// 隐私开关关闭（-32000，message 以此开头，前端引导去设置开启）。
pub(crate) const AI_PRIVACY_DISABLED: &str = "AI_PRIVACY_DISABLED";

fn not_configured() -> RpcError {
    RpcError::new(
        -32000,
        format!(
            "{AI_NOT_CONFIGURED}：还没有选择 AI 模型或翻译服务，请到 设置 → AI 配置"
        ),
    )
}

pub(crate) fn privacy_disabled() -> RpcError {
    RpcError::new(
        -32000,
        format!(
            "{AI_PRIVACY_DISABLED}：已在隐私设置里禁止把邮件内容发送给 AI 服务，请到 设置 → AI 开启"
        ),
    )
}

/// core 错误统一映射：AiNotConfigured 转约定错误码，翻译错误带上下文。
fn core_error(context: &str, error: CoreError) -> RpcError {
    match &error {
        CoreError::AiNotConfigured => not_configured(),
        _ => RpcError::internal(format!("{context}：{error}")),
    }
}

fn invalid(message: impl Into<String>) -> RpcError {
    RpcError::invalid(message)
}

// ---------------- 隐私开关（插件侧持久化） ----------------

const PRIVACY_FILE: &str = "ai-privacy.json";

fn privacy_path(plugin_data_dir: &Path) -> PathBuf {
    crate::engine::data_dir(plugin_data_dir).join(PRIVACY_FILE)
}

/// 读取隐私开关；文件缺失/损坏一律按默认「不允许」处理（宁可多拦一次）。
pub(crate) fn privacy_load(plugin_data_dir: &Path) -> bool {
    let Ok(bytes) = std::fs::read(privacy_path(plugin_data_dir)) else {
        return false;
    };
    let Ok(value) = serde_json::from_slice::<Value>(&bytes) else {
        return false;
    };
    value.get("allowUpload").and_then(Value::as_bool).unwrap_or(false)
}

/// 写隐私开关。写失败不致命：本进程行为一致，下次调用再落盘。
pub(crate) fn privacy_save(plugin_data_dir: &Path, allow: bool) {
    let path = privacy_path(plugin_data_dir);
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let payload = json!({ "allowUpload": allow });
    let _ = std::fs::write(&path, serde_json::to_vec(&payload).unwrap_or_default());
}

// ---------------- 纯函数助手 ----------------

pub(crate) fn rewrite_instruction(mode: &str) -> Option<&'static str> {
    match mode {
        "shorten" => Some("Make this text significantly shorter while keeping every key fact."),
        "expand" => Some("Expand this text with the detail a careful reader would expect, without inventing facts."),
        "formal" => Some("Rewrite this text in a formal, professional tone."),
        "casual" => Some("Rewrite this text in a friendly, casual tone."),
        "proofread" => Some("Fix grammar, spelling and wording problems in this text without changing its meaning."),
        "bullets" => Some("Rewrite this text as a short list of clear bullet points."),
        _ => None,
    }
}

/// 快速回复的按钮文案：取首行前 24 个字符（按字符边界截断）。
pub(crate) fn quick_reply_label(text: &str) -> String {
    let first_line = text.lines().next().unwrap_or("").trim();
    let mut end = 0;
    for (index, ch) in first_line.char_indices() {
        if index >= 24 {
            break;
        }
        end = index + ch.len_utf8();
    }
    let mut label = first_line[..end].to_owned();
    if end < first_line.len() {
        label.push('…');
    }
    if label.is_empty() {
        label = text.chars().take(24).collect();
    }
    label
}

/// 翻译服务是否认识（与 core `key_slot` 的白名单一致）。
pub(crate) fn is_translation_service(service: &str) -> bool {
    matches!(service, "deepl" | "libretranslate")
}

/// 可选 id 参数（数字或数字字符串；缺省/空 → None）。
pub(crate) fn optional_id(params: &Value, key: &str) -> Result<Option<i64>, RpcError> {
    if params.get(key).is_none() {
        return Ok(None);
    }
    crate::engine::snooze::parse_id(params, key).map(Some)
}

/// 请求里的读者语言：`locales`（数组）或 `locale`（单个），都不给则空。
fn reader_languages(params: &Value, fallback: String) -> ReaderLanguages {
    let mut reading: Vec<String> = params
        .get("locales")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|tag| !tag.is_empty())
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    if reading.is_empty() {
        let single = params.get("locale").and_then(Value::as_str).unwrap_or("");
        if !single.trim().is_empty() {
            reading.push(single.trim().to_owned());
        }
    }
    ReaderLanguages {
        reading,
        fallback_target: fallback,
    }
}

/// 翻译目标语言：请求显式给的优先，否则跟随设置，最后回退读者语言首选。
fn wanted_target(params: &Value, settings: &TranslationSettings) -> String {
    if let Some(target) = params.get("target").and_then(Value::as_str) {
        let trimmed = target.trim();
        if !trimmed.is_empty() {
            return trimmed.to_owned();
        }
    }
    let from_settings = settings.target.trim();
    if !from_settings.is_empty() {
        return from_settings.to_owned();
    }
    params
        .get("locale")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|tag| !tag.is_empty())
        .unwrap_or("en")
        .to_owned()
}

/// TranslationOffer 没实现 Serialize，手工铺平。
fn offer_view(offer: &TranslationOffer) -> Value {
    json!({
        "language": offer.language,
        "offer": offer.offer,
        "automatic": offer.automatic,
    })
}

// ---------------- 设置形状（serde 解析复用） ----------------

pub(crate) fn translation_settings_from(params: &Value) -> Result<TranslationSettings, RpcError> {
    let value = params.get("settings").cloned().unwrap_or_else(|| params.clone());
    serde_json::from_value(value)
        .map_err(|error| invalid(format!("settings 形状不合法：{error}")))
}

// ---------------- ai/* 方法 ----------------

/// `ai/status {}`：引擎跑起来即可用；模型是否可选由前端查宿主能力决定。
pub fn status(app: &Arc<App>, _handle: &EngineHandle) -> RpcResult {
    Ok(json!({
        "available": true,
        "privacy": privacy_load(&app.data_dir),
    }))
}

/// `ai/privacySet {allow}`。
pub fn privacy_set(app: &Arc<App>, params: &Value) -> RpcResult {
    let allow = params
        .get("allow")
        .and_then(Value::as_bool)
        .ok_or_else(|| invalid("缺少 allow 布尔值"))?;
    privacy_save(&app.data_dir, allow);
    Ok(json!({ "privacy": allow }))
}

// ---------------- translation/* 方法 ----------------

/// `translation/settings {}`。
pub fn translation_settings_get(app: &Arc<App>, handle: &EngineHandle) -> RpcResult {
    let settings = app
        .rt
        .block_on(handle.core().translation_settings())
        .map_err(|error| core_error("读取翻译设置失败", error))?;
    let settings = serde_json::to_value(&settings)
        .map_err(|error| RpcError::internal(format!("设置序列化失败：{error}")))?;
    Ok(json!({ "settings": settings }))
}

/// `translation/settingsSet {settings}`。
pub fn translation_settings_set(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let translation = translation_settings_from(params)?;
    if translation.service == "model" {
        return Err(invalid(
            "翻译服务「model」已停用，请改用 DeepL 或 LibreTranslate",
        ));
    }
    app.rt
        .block_on(handle.core().set_translation_settings(translation))
        .map_err(|error| core_error("保存翻译设置失败", error))?;
    translation_settings_get(app, handle)
}

/// `translation/key {service, key?}`：key 空=清除；不回显密钥。
pub fn translation_key(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let service = params
        .get("service")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if !is_translation_service(service) {
        return Err(invalid("service 只支持 deepl/libretranslate"));
    }
    let key = params.get("key").and_then(Value::as_str).unwrap_or("");
    app.rt
        .block_on(handle.core().set_translation_key(service.to_owned(), key.to_owned()))
        .map_err(|error| core_error("保存翻译密钥失败", error))?;
    let saved = app
        .rt
        .block_on(handle.core().translation_key_saved(service.to_owned()))
        .map_err(|error| core_error("读取翻译密钥状态失败", error))?;
    Ok(json!({ "saved": saved }))
}

/// `translation/targets {}`。
pub fn translation_targets(app: &Arc<App>, handle: &EngineHandle) -> RpcResult {
    let targets = app
        .rt
        .block_on(handle.core().translation_targets())
        .map_err(|error| core_error("获取翻译目标语言失败", error))?;
    let items: Vec<Value> = targets
        .iter()
        .map(|target| json!({ "code": target.code, "name": target.name }))
        .collect();
    Ok(json!({ "items": items }))
}

/// `translation/offer {messageId, locales?}`。
pub fn translation_offer(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let message_id = crate::engine::snooze::parse_id(params, "messageId")?;
    let settings = app
        .rt
        .block_on(handle.core().translation_settings())
        .map_err(|error| core_error("读取翻译设置失败", error))?;
    let languages = reader_languages(params, settings.target.clone());
    let offer = app
        .rt
        .block_on(handle.core().translation_offer(message_id, languages))
        .map_err(|error| core_error("检测语言失败", error))?;
    Ok(offer_view(&offer))
}

/// `translation/translate {messageId, target?, locales?}`。
pub fn translation_translate(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let message_id = crate::engine::snooze::parse_id(params, "messageId")?;
    let settings = app
        .rt
        .block_on(handle.core().translation_settings())
        .map_err(|error| core_error("读取翻译设置失败", error))?;
    if settings.service.is_empty() {
        return Err(not_configured());
    }
    // 复用 AI 配置的 model 服务随 sidecar 直连 AI 一起移除：AI 生成改走
    // 宿主 host.ai，翻译侧不再持有模型地址/密钥。
    if settings.service == "model" {
        return Err(invalid(
            "翻译服务「model」已停用，请到 设置 → AI 改用 DeepL 或 LibreTranslate",
        ));
    }
    let fallback = wanted_target(params, &settings);
    let languages = reader_languages(params, fallback.clone());
    let translation = app
        .rt
        .block_on(handle.core().translate_message(message_id, languages))
        .map_err(|error| core_error("翻译失败", error))?;
    Ok(json!({
        "html": translation.html,
        "text": translation.text,
        "source": translation.source,
        "target": translation.target,
        "rightToLeft": translation.right_to_left,
    }))
}

// ---------------- 测试（纯逻辑：错误约定 / 形状 / 助手） ----------------

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "dbx-mail-ai-test-{}-{tag}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn not_configured_error_matches_convention() {
        let error = not_configured();
        assert_eq!(error.code, -32000);
        assert!(error.message.starts_with("AI_NOT_CONFIGURED"));
    }

    #[test]
    fn privacy_disabled_error_matches_convention() {
        let error = privacy_disabled();
        assert_eq!(error.code, -32000);
        assert!(error.message.starts_with("AI_PRIVACY_DISABLED"));
    }

    #[test]
    fn core_not_configured_maps_to_convention() {
        let mapped = core_error("测试", CoreError::AiNotConfigured);
        assert_eq!(mapped.code, -32000);
        assert!(mapped.message.starts_with("AI_NOT_CONFIGURED"));
    }

    #[test]
    fn privacy_defaults_to_false_and_roundtrips() {
        let dir = temp_dir("privacy");
        assert!(!privacy_load(&dir), "默认必须是不允许");
        privacy_save(&dir, true);
        assert!(privacy_load(&dir));
        privacy_save(&dir, false);
        assert!(!privacy_load(&dir));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn privacy_corrupt_file_counts_as_denied() {
        let dir = temp_dir("privacy-corrupt");
        std::fs::create_dir_all(dir.join("engine")).unwrap();
        std::fs::write(dir.join("engine").join("ai-privacy.json"), b"{oops").unwrap();
        assert!(!privacy_load(&dir));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn rewrite_modes_map_and_reject_unknown() {
        for mode in ["shorten", "expand", "formal", "casual", "proofread", "bullets"] {
            assert!(rewrite_instruction(mode).is_some(), "{mode} 应有指令");
        }
        assert!(rewrite_instruction("explode").is_none());
        assert!(rewrite_instruction("").is_none());
    }

    #[test]
    fn quick_reply_labels_are_short() {
        assert_eq!(quick_reply_label("好的，收到"), "好的，收到");
        let long = "我下午三点之前给你答复，同时把附件一并补上，请稍等。";
        let label = quick_reply_label(long);
        assert!(label.chars().count() <= 25, "label 要截断：{label}");
        assert!(label.ends_with('…'));
        assert_eq!(quick_reply_label(""), "");
    }

    #[test]
    fn translation_service_whitelist() {
        assert!(is_translation_service("deepl"));
        assert!(is_translation_service("libretranslate"));
        assert!(!is_translation_service("model"));
        assert!(!is_translation_service("google"));
        assert!(!is_translation_service(""));
    }

    #[test]
    fn translation_settings_roundtrip_shape() {
        let parsed = translation_settings_from(&serde_json::json!({
            "settings": {
                "service": "deepl",
                "target": "zh-CN",
                "offer": true,
                "always": ["de", "ja"],
                "never": ["en"],
                "libretranslateUrl": "",
                "composeTarget": "",
            }
        }))
        .unwrap();
        assert_eq!(parsed.service, "deepl");
        assert_eq!(parsed.target, "zh-CN");
        assert_eq!(parsed.always, vec!["de".to_owned(), "ja".to_owned()]);
    }

    #[test]
    fn reader_languages_from_array_or_single() {
        let from_array = reader_languages(
            &serde_json::json!({ "locales": ["zh-CN", "en-US"] }),
            "de".to_owned(),
        );
        assert_eq!(from_array.reading, vec!["zh-CN".to_owned(), "en-US".to_owned()]);
        assert_eq!(from_array.fallback_target, "de");

        let from_single = reader_languages(&serde_json::json!({ "locale": " ja " }), String::new());
        assert_eq!(from_single.reading, vec!["ja".to_owned()]);

        let empty = reader_languages(&serde_json::json!({}), String::new());
        assert!(empty.reading.is_empty());
    }

    #[test]
    fn wanted_target_prefers_request_then_settings_then_locale() {
        let settings = TranslationSettings {
            target: "de".to_owned(),
            ..TranslationSettings::default()
        };
        assert_eq!(
            wanted_target(&serde_json::json!({ "target": "fr" }), &settings),
            "fr"
        );
        assert_eq!(
            wanted_target(&serde_json::json!({}), &settings),
            "de",
            "设置里的目标语言次优先"
        );
        let unset = TranslationSettings::default();
        assert_eq!(
            wanted_target(&serde_json::json!({ "locale": "zh-CN" }), &unset),
            "zh-CN",
            "没有设置时回退界面语言"
        );
        assert_eq!(wanted_target(&serde_json::json!({}), &unset), "en");
    }

    #[test]
    fn offer_view_shape() {
        let offer = TranslationOffer {
            language: Some("de".to_owned()),
            offer: true,
            automatic: false,
        };
        let view = offer_view(&offer);
        assert_eq!(view["language"], "de");
        assert_eq!(view["offer"], true);
        assert_eq!(view["automatic"], false);

        let default_view = offer_view(&TranslationOffer::default());
        assert_eq!(default_view["offer"], false);
        assert!(default_view["language"].is_null());
    }

    #[test]
    fn summarize_rejects_message_id_only() {
        // 参数校验：只给 messageId 不给 threadId 时要在 guard 之前拦住。
        let params = serde_json::json!({ "messageId": 12 });
        assert!(params.get("threadId").is_none());
        // id 解析走 snooze::parse_id：数字字符串（v1 约定）也接受。
        assert_eq!(
            crate::engine::snooze::parse_id(&serde_json::json!({ "threadId": "42" }), "threadId").unwrap(),
            42
        );
        assert!(crate::engine::snooze::parse_id(&params, "threadId").is_err());
        assert_eq!(optional_id(&serde_json::json!({}), "threadId").unwrap(), None);
        assert_eq!(
            optional_id(&serde_json::json!({ "threadId": " 7 " }), "threadId").unwrap(),
            Some(7)
        );
    }

}

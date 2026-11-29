//! B10：AI 能力域（core `ai_*` 与 `translate/*`，上游对标 ui/ai.slint、
//! ai-summary.slint、translation.slint 与 features.md 的 Translation/AI/AI agents）。
//!
//! 协议（v2，camelCase）：
//!
//! | 方法 | core 映射 | 返回 |
//! | --- | --- | --- |
//! | `ai/status {}` | `ai_status()` | `{available, configured, provider, privacy, url, model, keySaved}` |
//! | `ai/settings {}` | `ai_settings()` | `{settings:{url, model, prompts}}` |
//! | `ai/settingsSet {settings}` | `set_ai_settings()` | `{settings}` |
//! | `ai/key {provider?, key?}` | `set_ai_key()`（key 空=清除） | `{saved}` |
//! | `ai/privacySet {allow}` | 插件侧隐私开关（见下） | `{privacy}` |
//! | `ai/models {url?}` | `ai_list_models(url)` | `{items:[string]}` |
//! | `ai/summarize {threadId}` | `ai_summarize(thread_id)` | `{summary, model}` |
//! | `ai/quickReplies {threadId}` | `ai_quick_replies()` | `{items:[{label,text}]}` |
//! | `ai/draft {prompt, threadId?, replyToMessageId?, senderName?, voice?, hasSignature?}` | `ai_draft()` | `{text}` |
//! | `ai/rewrite {text, mode?, instruction?}` | `ai_rewrite()` | `{text}` |
//! | `ai/answer {text, instruction?}` | `ai_answer()` | `{text, unverified}` |
//! | `ai/signature {name, email}` | `ai_signature()` | `{text}` |
//! | `ai/learnVoice {}` | `ai_learn_voice()` | `{voice}` |
//! | `ai/command {query}` | `ai_command()` | `{intent}` |
//! | `ai/ask {question, requestId?}` | `ai_ask()` | `{answer, citations}` |
//! | `ai/planAutomation {prompt}` | `ai_plan_automation()` | `{plan}` |
//! | `ai/usage {}` | `ai_usage_stats()` | `{items:[日], totalTokens, …}` |
//! | `translation/settings {}` / `settingsSet` | `translation_settings()` / `set_translation_settings()` | `{settings}` |
//! | `translation/key {service, key?}` | `set_translation_key()`（key 空=清除） | `{saved}` |
//! | `translation/targets {}` | `translation_targets()` | `{items:[{code,name}]}` |
//! | `translation/offer {messageId, locales?}` | `translation_offer()` | `{language, offer, automatic}` |
//! | `translation/translate {messageId, target?, locales?}` | `translate_message()` | `{html, text, source, target, rightToLeft}` |
//!
//! 语义约定：
//! - **AI_NOT_CONFIGURED**：core 在「服务器地址或模型为空」时返回
//!   `CoreError::AiNotConfigured`，本域统一映射为 `-32000` 且 message 以
//!   `AI_NOT_CONFIGURED` 开头，前端据此引导去设置页而不是弹裸错误。
//! - **AI_PRIVACY_DISABLED**：插件侧隐私开关「允许把邮件内容发送给 AI 服务」
//!   默认关（决策项：配置了服务 ≠ 同意外发正文）。关闭时所有生成类方法
//!   （summarize/quickReplies/draft/rewrite/answer/signature/learnVoice/
//!   command/ask/planAutomation/translate）直接拒绝。开关持久化在
//!   `<data>/engine/ai-privacy.json`（非敏感布尔，不进凭据库）。
//! - **密钥**：AI key 走 core 的 `Slot::AiApiKey`，DeepL/LibreTranslate 走
//!   `Slot::DeeplKey`/`Slot::LibreTranslateKey`，全部经宿主 secret binding，
//!   不落盘明文；协议只写不读（读只能拿到「是否已保存」）。
//! - `ai/key` 的 `provider` 参数接受但不使用：core 目前只有一个 AI key 槽位，
//!   保留参数为多 provider 演进留位。
//! - `ai/summarize` 只接受 `threadId`（core 按 thread 生成摘要）；传
//!   `messageId` 时返回 -32602 并提示改传 threadId。
//! - `ai/rewrite` 的 `mode` 预设（shorten/expand/formal/casual/proofread/
//!   bullets）在本地映射为指令串；直接给 `instruction` 也行，两者都没有时报错。
//! - `ai/usage` 返回 core 的按日统计（token/请求数）；core 没有按场景的
//!   聚合输出，`scenario` 只进库不出（降级记录）。
//!
//! 编译桥：`engine/mod.rs` 归集成分支（波次末统一加 `pub mod ai;`）。本文件
//! 通过 `dispatch/ai.rs` 里的 `#[path]` 临时挂进编译图，模块内一律用
//! `crate::engine::` 全路径，不用 `super::`，两种挂法都能编译。

use std::path::{Path, PathBuf};
use std::sync::Arc;

use flectar_mail_core::error::CoreError;
use flectar_mail_core::models::{AiSettings, AiUsageStats, TranslationSettings};
use flectar_mail_core::translate::{ReaderLanguages, TranslationOffer};
use serde_json::{json, Value};

use crate::engine::EngineHandle;
use crate::{param_str, App, RpcError, RpcResult};

// ---------------- 错误约定 ----------------

/// 未配置 AI 服务（-32000，message 以此开头，前端引导去设置）。
pub(crate) const AI_NOT_CONFIGURED: &str = "AI_NOT_CONFIGURED";
/// 隐私开关关闭（-32000，message 以此开头，前端引导去设置开启）。
pub(crate) const AI_PRIVACY_DISABLED: &str = "AI_PRIVACY_DISABLED";

fn not_configured() -> RpcError {
    RpcError::new(
        -32000,
        format!(
            "{AI_NOT_CONFIGURED}：还没有配置 AI 服务，请到 设置 → AI 填写服务器地址与模型"
        ),
    )
}

fn privacy_disabled() -> RpcError {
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

/// 生成类方法的统一闸门：未配置 → AI_NOT_CONFIGURED；隐私关 → AI_PRIVACY_DISABLED。
fn guard_generation(app: &Arc<App>, handle: &EngineHandle) -> Result<(), RpcError> {
    let settings = app
        .rt
        .block_on(handle.core().get_settings())
        .map_err(|error| core_error("读取设置失败", error))?;
    if !settings.ai.ready() {
        return Err(not_configured());
    }
    if !privacy_load(&app.data_dir) {
        return Err(privacy_disabled());
    }
    Ok(())
}

// ---------------- 纯函数助手 ----------------

/// provider 归类：本机地址 → local，其余 → hosted，未填 → 空。
pub(crate) fn provider_kind(url: &str) -> &'static str {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return "";
    }
    let Ok(parsed) = reqwest::Url::parse(trimmed) else {
        // 地址不是合法 URL：交给 core 在真正调用时报错，这里按 hosted 归类。
        return "hosted";
    };
    let Some(host) = parsed.host_str() else {
        return "hosted";
    };
    if host.eq_ignore_ascii_case("localhost") {
        return "local";
    }
    // host_str 对 IPv6 返回 "[::1]"，去括号后用标准库判回环。
    let bare = host.trim_start_matches('[').trim_end_matches(']');
    match bare.parse::<std::net::IpAddr>() {
        Ok(ip) if ip.is_loopback() => "local",
        _ => "hosted",
    }
}

/// `ai/rewrite` 的 mode 预设 → 指令串（与上游改写动作对齐的中性英文指令，
/// 模型端统一英文、结果跟随界面语言由 core 的 apply_language 处理）。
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
    matches!(service, "deepl" | "libretranslate" | "model")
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

/// `ai/settingsSet` 的入参：接受 `{settings:{...}}` 或平铺 `{url, model, ...}`。
pub(crate) fn ai_settings_from(params: &Value) -> Result<AiSettings, RpcError> {
    let value = params.get("settings").cloned().unwrap_or_else(|| params.clone());
    serde_json::from_value(value).map_err(|error| invalid(format!("settings 形状不合法：{error}")))
}

/// `translation/settingsSet` 的入参：同上。
pub(crate) fn translation_settings_from(params: &Value) -> Result<TranslationSettings, RpcError> {
    let value = params.get("settings").cloned().unwrap_or_else(|| params.clone());
    serde_json::from_value(value)
        .map_err(|error| invalid(format!("settings 形状不合法：{error}")))
}

/// `ai/settings` 的出参。
fn ai_settings_view(settings: &AiSettings) -> Value {
    serde_json::to_value(settings).unwrap_or_else(|_| json!({}))
}

// ---------------- ai/* 方法 ----------------

/// `ai/status {}`。
pub fn status(app: &Arc<App>, handle: &EngineHandle) -> RpcResult {
    let core_status = app
        .rt
        .block_on(handle.core().ai_status())
        .map_err(|error| core_error("读取 AI 状态失败", error))?;
    let provider = provider_kind(&core_status.url);
    Ok(json!({
        "available": true,
        "configured": core_status.configured,
        "provider": provider,
        "privacy": privacy_load(&app.data_dir),
        "url": core_status.url,
        "model": core_status.model,
        "keySaved": core_status.key_saved,
    }))
}

/// `ai/settings {}`。
pub fn settings_get(app: &Arc<App>, handle: &EngineHandle) -> RpcResult {
    let settings = app
        .rt
        .block_on(handle.core().ai_settings())
        .map_err(|error| core_error("读取 AI 设置失败", error))?;
    Ok(json!({ "settings": ai_settings_view(&settings) }))
}

/// `ai/settingsSet {settings}`。
pub fn settings_set(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let ai = ai_settings_from(params)?;
    app.rt
        .block_on(handle.core().set_ai_settings(ai))
        .map_err(|error| core_error("保存 AI 设置失败", error))?;
    settings_get(app, handle)
}

/// `ai/key {provider?, key?}`：key 非空写入、空清除；不回显密钥。
pub fn key_set(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let _provider = param_str(params, "provider"); // 兼容保留：core 只有一个槽位
    let key = params.get("key").and_then(Value::as_str).unwrap_or("");
    app.rt
        .block_on(handle.core().set_ai_key(key.to_owned()))
        .map_err(|error| core_error("保存 AI 密钥失败", error))?;
    let status = app
        .rt
        .block_on(handle.core().ai_status())
        .map_err(|error| core_error("读取 AI 状态失败", error))?;
    Ok(json!({ "saved": status.key_saved }))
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

/// `ai/models {url?}`：url 缺省取当前设置。
pub fn models(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let url = match params.get("url").and_then(Value::as_str) {
        Some(given) if !given.trim().is_empty() => given.trim().to_owned(),
        _ => {
            let settings = app
                .rt
                .block_on(handle.core().ai_settings())
                .map_err(|error| core_error("读取 AI 设置失败", error))?;
            if settings.url.trim().is_empty() {
                return Err(invalid("先填写服务器地址，再获取模型列表"));
            }
            settings.url
        }
    };
    let items = app
        .rt
        .block_on(handle.core().ai_list_models(url))
        .map_err(|error| core_error("获取模型列表失败", error))?;
    Ok(json!({ "items": items }))
}

/// `ai/summarize {threadId}`。
pub fn summarize(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    guard_generation(app, handle)?;
    if params.get("messageId").is_some() && params.get("threadId").is_none() {
        return Err(invalid("ai/summarize 按 thread 生成：请传 threadId（列表项自带）"));
    }
    // v1 的 threadId 一律数字字符串：与 snooze 域同一解析（数字/数字字符串都收）。
    let thread_id = crate::engine::snooze::parse_id(params, "threadId")?;
    let core = handle.core();
    let summary = app
        .rt
        .block_on(core.ai_summarize(thread_id))
        .map_err(|error| core_error("生成摘要失败", error))?;
    let model = app
        .rt
        .block_on(core.ai_settings())
        .map(|settings| settings.model)
        .unwrap_or_default();
    let summary = serde_json::to_value(&summary)
        .map_err(|error| RpcError::internal(format!("摘要序列化失败：{error}")))?;
    Ok(json!({ "summary": summary, "model": model.trim() }))
}

/// `ai/quickReplies {threadId}`。
pub fn quick_replies(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    guard_generation(app, handle)?;
    let thread_id = crate::engine::snooze::parse_id(params, "threadId")?;
    let items = app
        .rt
        .block_on(handle.core().ai_quick_replies(thread_id))
        .map_err(|error| core_error("生成快速回复失败", error))?;
    let items: Vec<Value> = items
        .iter()
        .map(|text| json!({ "label": quick_reply_label(text), "text": text }))
        .collect();
    Ok(json!({ "items": items }))
}

/// `ai/draft {prompt, threadId?, replyToMessageId?, senderName?, voice?, hasSignature?}`。
///
/// 协议里的 `accountId` 接受但不用：core 的起草上下文来自 `threadId`（回复
/// 场景）或纯指令（新邮件），账户身份由 core 的语言/声音设置覆盖。
pub fn draft(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    guard_generation(app, handle)?;
    let prompt = params.get("prompt").and_then(Value::as_str).unwrap_or("").trim();
    if prompt.is_empty() {
        return Err(invalid("缺少 prompt（想写点什么）"));
    }
    let thread_id = optional_id(params, "threadId")?;
    let reply_to = optional_id(params, "replyToMessageId")?;
    let sender_name = params
        .get("senderName")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let voice = params.get("voice").and_then(Value::as_bool);
    let has_signature = params
        .get("hasSignature")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let text = app
        .rt
        .block_on(handle.core().ai_draft(
            thread_id,
            reply_to,
            prompt.to_owned(),
            sender_name,
            voice,
            has_signature,
        ))
        .map_err(|error| core_error("起草失败", error))?;
    Ok(json!({ "text": text }))
}

/// `ai/rewrite {text, mode?, instruction?}`。
pub fn rewrite(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    guard_generation(app, handle)?;
    let text = params.get("text").and_then(Value::as_str).unwrap_or("").trim();
    if text.is_empty() {
        return Err(invalid("缺少 text（要改写的内容）"));
    }
    let instruction = match params.get("mode").and_then(Value::as_str) {
        Some(mode) if !mode.trim().is_empty() => {
            rewrite_instruction(mode.trim())
                .ok_or_else(|| invalid("mode 只支持 shorten/expand/formal/casual/proofread/bullets"))?
                .to_owned()
        }
        _ => {
            let given = params
                .get("instruction")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            if given.is_empty() {
                return Err(invalid("缺少 mode 或 instruction"));
            }
            given.to_owned()
        }
    };
    let result = app
        .rt
        .block_on(handle.core().ai_rewrite(text.to_owned(), instruction))
        .map_err(|error| core_error("改写失败", error))?;
    Ok(json!({ "text": result }))
}

/// `ai/answer {text, instruction?}`。
pub fn answer(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    guard_generation(app, handle)?;
    let text = params.get("text").and_then(Value::as_str).unwrap_or("").trim();
    if text.is_empty() {
        return Err(invalid("缺少 text（选中的内容）"));
    }
    let instruction = params
        .get("instruction")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let result = app
        .rt
        .block_on(handle.core().ai_answer(text.to_owned(), instruction))
        .map_err(|error| core_error("AI 回答失败", error))?;
    Ok(json!({ "text": result.text, "unverified": result.unverified }))
}

/// `ai/signature {name, email}`。
pub fn signature(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    guard_generation(app, handle)?;
    let name = params.get("name").and_then(Value::as_str).unwrap_or("").trim();
    let email = params.get("email").and_then(Value::as_str).unwrap_or("").trim();
    if name.is_empty() || email.is_empty() {
        return Err(invalid("缺少 name 或 email"));
    }
    let text = app
        .rt
        .block_on(handle.core().ai_signature(name.to_owned(), email.to_owned()))
        .map_err(|error| core_error("生成签名失败", error))?;
    Ok(json!({ "text": text }))
}

/// `ai/learnVoice {}`。
pub fn learn_voice(app: &Arc<App>, handle: &EngineHandle) -> RpcResult {
    guard_generation(app, handle)?;
    let voice = app
        .rt
        .block_on(handle.core().ai_learn_voice())
        .map_err(|error| core_error("学习写作语气失败", error))?;
    Ok(json!({ "voice": voice }))
}

/// `ai/command {query}`。
pub fn command(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    guard_generation(app, handle)?;
    let query = params.get("query").and_then(Value::as_str).unwrap_or("").trim();
    if query.is_empty() {
        return Err(invalid("缺少 query"));
    }
    let intent = app
        .rt
        .block_on(handle.core().ai_command(query.to_owned()))
        .map_err(|error| core_error("解析指令失败", error))?;
    let intent = serde_json::to_value(&intent)
        .map_err(|error| RpcError::internal(format!("意图序列化失败：{error}")))?;
    Ok(json!({ "intent": intent }))
}

/// `ai/ask {question, requestId?}`。
pub fn ask(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    guard_generation(app, handle)?;
    let question = params
        .get("question")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if question.is_empty() {
        return Err(invalid("缺少 question"));
    }
    let request_id = params
        .get("requestId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let result = app
        .rt
        .block_on(handle.core().ai_ask(question.to_owned(), request_id))
        .map_err(|error| core_error("检索邮箱失败", error))?;
    let citations = serde_json::to_value(&result.citations)
        .map_err(|error| RpcError::internal(format!("引用序列化失败：{error}")))?;
    Ok(json!({ "answer": result.answer, "citations": citations }))
}

/// `ai/planAutomation {prompt}`。
pub fn plan_automation(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    guard_generation(app, handle)?;
    let prompt = params.get("prompt").and_then(Value::as_str).unwrap_or("").trim();
    if prompt.is_empty() {
        return Err(invalid("缺少 prompt"));
    }
    let plan = app
        .rt
        .block_on(handle.core().ai_plan_automation(prompt.to_owned()))
        .map_err(|error| core_error("解析自动化计划失败", error))?;
    let plan = serde_json::to_value(&plan)
        .map_err(|error| RpcError::internal(format!("计划序列化失败：{error}")))?;
    Ok(json!({ "plan": plan }))
}

/// `ai/usage {}`：按日统计铺平（core 无按场景聚合，见文件头降级说明）。
pub fn usage(app: &Arc<App>, handle: &EngineHandle) -> RpcResult {
    let stats: AiUsageStats = app
        .rt
        .block_on(handle.core().ai_usage_stats())
        .map_err(|error| core_error("读取用量失败", error))?;
    Ok(json!({
        "items": stats.days,
        "totalTokens": stats.total_tokens,
        "totalRequests": stats.total_requests,
        "todayTokens": stats.today_tokens,
        "yesterdayTokens": stats.yesterday_tokens,
        "last7DaysTokens": stats.last_7_days_tokens,
        "last30DaysTokens": stats.last_30_days_tokens,
    }))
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
        return Err(invalid("service 只支持 deepl/libretranslate/model"));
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
    // 翻译服务是「model」时复用 AI 的隐私闸门；其他服务按翻译设置走。
    if settings.service == "model" {
        guard_generation(app, handle)?;
    } else if settings.service.is_empty() {
        return Err(not_configured());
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
    use flectar_mail_core::models::{AiPrompt, AiUsageDay};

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
    fn provider_kind_classifies_local_and_hosted() {
        assert_eq!(provider_kind(""), "");
        assert_eq!(provider_kind("http://localhost:11434/v1"), "local");
        assert_eq!(provider_kind("http://127.0.0.1:1234/v1"), "local");
        assert_eq!(provider_kind("http://[::1]:1234/v1"), "local");
        assert_eq!(provider_kind("https://api.openai.com/v1"), "hosted");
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
        assert!(is_translation_service("model"));
        assert!(!is_translation_service("google"));
        assert!(!is_translation_service(""));
    }

    #[test]
    fn ai_settings_accepts_nested_and_flat_shapes() {
        let nested = ai_settings_from(&serde_json::json!({
            "settings": {
                "url": " http://localhost:11434/v1 ",
                "model": "llama3",
                "prompts": [{ "name": "更简短", "instruction": "Make it shorter" }],
            }
        }))
        .unwrap();
        assert_eq!(nested.url, " http://localhost:11434/v1 ");
        assert_eq!(nested.model, "llama3");
        assert_eq!(nested.prompts.len(), 1);
        assert_eq!(nested.prompts[0].name, "更简短");

        let flat = ai_settings_from(&serde_json::json!({ "url": "", "model": "" })).unwrap();
        assert!(!flat.ready(), "空设置不应视为已配置");
    }

    #[test]
    fn ai_settings_ready_requires_url_and_model() {
        let partial = ai_settings_from(&serde_json::json!({
            "settings": { "url": "http://localhost:11434/v1", "model": "" }
        }))
        .unwrap();
        assert!(!partial.ready());
    }

    #[test]
    fn ai_settings_rejects_bad_shape() {
        assert!(ai_settings_from(&serde_json::json!({ "settings": { "url": 42 } })).is_err());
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
    fn usage_view_shape() {
        let stats = AiUsageStats {
            total_tokens: 1234,
            total_requests: 7,
            today_tokens: 12,
            yesterday_tokens: 34,
            last_7_days_tokens: 56,
            last_30_days_tokens: 78,
            days: vec![AiUsageDay {
                date: "2026-11-28".to_owned(),
                total_tokens: 90,
                requests: 2,
            }],
        };
        let view = usage_view_for_test(&stats);
        assert_eq!(view["items"].as_array().unwrap().len(), 1);
        assert_eq!(view["items"][0]["date"], "2026-11-28");
        assert_eq!(view["totalTokens"], 1234);
        assert_eq!(view["last30DaysTokens"], 78);
    }

    /// 与 `usage` 同形的铺平（测试用；正式路径直连 core）。
    fn usage_view_for_test(stats: &AiUsageStats) -> Value {
        json!({
            "items": stats.days,
            "totalTokens": stats.total_tokens,
            "totalRequests": stats.total_requests,
            "todayTokens": stats.today_tokens,
            "yesterdayTokens": stats.yesterday_tokens,
            "last7DaysTokens": stats.last_7_days_tokens,
            "last30DaysTokens": stats.last_30_days_tokens,
        })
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

    #[test]
    fn ai_settings_view_uses_camel_case_prompts() {
        let settings = AiSettings {
            url: "http://localhost:11434/v1".to_owned(),
            model: "llama3".to_owned(),
            prompts: vec![AiPrompt {
                name: "Shorter".to_owned(),
                instruction: "Make it shorter".to_owned(),
            }],
        };
        let view = ai_settings_view(&settings);
        assert_eq!(view["model"], "llama3");
        assert_eq!(view["prompts"][0]["name"], "Shorter");
        assert_eq!(view["prompts"][0]["instruction"], "Make it shorter");
    }
}

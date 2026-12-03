//! 宿主机 AI 传输层（ai/prepare + ai/complete）。
//!
//! DBX 只把 AI 能力开放给**插件前端**（`host.ai.listModels` /
//! `host.ai.generateText`，清单权限 `host.ai`），sidecar 没有任何 AI 通道。
//! 因此本模块只做两件事：
//!
//! 1. `ai/prepare {kind, ...}`：做隐私闸门、读取会话/邮件上下文，用 core 的
//!    prompt builders 拼出一次完整的 prompt，连同不透明 `state` 返回给 UI；
//! 2. `ai/complete {kind, raw, state}`：把宿主模型返回的文本按 core 同一套
//!    规则解析、归一化并落库（语气画像），返回与旧 `ai/*` 完全相同的形状。
//!
//! 模型调用本身由 `src/lib/hostAi.ts` 发到 `host.ai.generateText`，
//! sidecar 不再持有地址/密钥，也不再发起任何外网请求。
//!
//! `ai/ask` 的差异：core 原本用 `search_inbox` 工具做多轮检索；宿主只提供
//! 纯文本生成，这里改为单轮 RAG —— 同样先用混合检索取 8 条邮件做种子，
//! 引用来源与 `unverified` 校验保持一致，只是模型不能再自行追加检索轮次。

use std::path::PathBuf;
use std::sync::Arc;

use flectar_mail_core::ai::{self, AiConfig, ChatMessage};
use flectar_mail_core::models::{
    AiAutomationPlan, AiIntent, AiThreadSummary, AskCitation, Settings, ThreadCursor, View,
};
use flectar_mail_core::route;
use serde::de::DeserializeOwned;
use serde_json::{json, Value};

use crate::engine::ai::{privacy_disabled, privacy_load};
use crate::engine::EngineHandle;
use crate::{App, RpcError, RpcResult};

/// 与 core 托管模型一致的上下文预算（字符）。宿主可能是本机小模型，但
/// sidecar 不再知道模型地址，按托管档保守取值；超长时由宿主侧截断/报错。
const CONTEXT_BUDGET: usize = 40_000;
/// 学习语气时最多取多少封已发送邮件（与 core 一致）。
const VOICE_SAMPLE_LIMIT: usize = 30;
/// 语气画像落盘文件（插件数据目录的 engine/ 下，与核心设置解耦）。
const VOICE_FILE: &str = "ai-voice.json";

// ---------------------------------------------------------------------------
// 路由入口
// ---------------------------------------------------------------------------

pub fn prepare(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    if !privacy_load(&app.data_dir) {
        return Err(privacy_disabled());
    }
    let kind = required_str(params, "kind")?;
    match kind {
        "summarize" => prepare_summarize(app, handle, params),
        "quickReplies" => prepare_quick_replies(app, handle, params),
        "draft" => prepare_draft(app, handle, params),
        "rewrite" => prepare_rewrite(params),
        "answer" => prepare_answer(app, handle, params),
        "signature" => prepare_signature(app, handle, params),
        "learnVoice" => prepare_learn_voice(app, handle),
        "command" => prepare_command(params),
        "ask" => prepare_ask(app, handle, params),
        "planAutomation" => prepare_plan_automation(app, handle, params),
        other => Err(RpcError::invalid(format!("未知 AI 能力：{other}"))),
    }
}

pub fn complete(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    if !privacy_load(&app.data_dir) {
        return Err(privacy_disabled());
    }
    let state = state_value(params)?;
    let kind = state
        .get("kind")
        .and_then(Value::as_str)
        .ok_or_else(|| RpcError::invalid("state 缺少 kind"))?;
    let raw = params.get("raw").and_then(Value::as_str).unwrap_or("");
    match kind {
        "summarize" => complete_summarize(app, handle, &state, raw),
        "quickReplies" => complete_quick_replies(raw),
        "draft" => Ok(json!({ "text": raw.trim() })),
        "rewrite" => Ok(json!({ "text": ai::strip_reasoning(raw).trim() })),
        "answer" => complete_answer(&state, raw),
        "signature" => Ok(json!({ "text": raw })),
        "learnVoice" => complete_learn_voice(app, raw),
        "command" => complete_command(raw),
        "ask" => complete_ask(&state, raw),
        "planAutomation" => complete_plan_automation(app, handle, &state, raw),
        other => Err(RpcError::invalid(format!("未知 AI 能力：{other}"))),
    }
}

// ---------------------------------------------------------------------------
// 通用助手
// ---------------------------------------------------------------------------

fn required_str<'a>(params: &'a Value, key: &str) -> Result<&'a str, RpcError> {
    params
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| RpcError::invalid(format!("缺少 {key}")))
}

fn optional_str<'a>(params: &'a Value, key: &str) -> &'a str {
    params
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
}

fn state_value(params: &Value) -> Result<Value, RpcError> {
    match params.get("state") {
        Some(Value::String(text)) => serde_json::from_str(text)
            .map_err(|_| RpcError::invalid("state 不是合法 JSON")),
        Some(value @ Value::Object(_)) => Ok(value.clone()),
        _ => Err(RpcError::invalid("缺少 state")),
    }
}

fn prepared(prompt: String, state: Value) -> RpcResult {
    Ok(json!({ "prompt": prompt, "state": state }))
}

fn internal(context: &str, error: impl std::fmt::Display) -> RpcError {
    RpcError::internal(format!("{context}：{error}"))
}

fn settings(app: &Arc<App>, handle: &EngineHandle) -> Result<Settings, RpcError> {
    app.rt
        .block_on(handle.core().get_settings())
        .map_err(|error| internal("读取设置失败", error))
}

/// core 的 `apply_language` 只用到 `language`，其余字段留空即可。
fn ai_config(settings: &Settings) -> AiConfig {
    AiConfig {
        base_url: String::new(),
        model: String::new(),
        api_key: String::new(),
        language: ai::ui_language_name(&settings.language).map(str::to_string),
        usage_sink: None,
    }
}

/// 把 core 的 system/user/assistant 消息摊平成宿主 `generateText` 需要的
/// 单一 prompt。宿主会在自己的固定 system prompt 后接上这段文本。
fn flatten(messages: &[ChatMessage]) -> String {
    let mut out = String::new();
    for (index, message) in messages.iter().enumerate() {
        if index > 0 {
            out.push_str("\n\n");
        }
        let label = match message.role {
            "system" => "### Instructions",
            "assistant" => "### Example reply",
            _ => "### Input",
        };
        out.push_str(label);
        out.push('\n');
        out.push_str(message.content.trim());
    }
    out
}

fn extract_json(raw: &str, open: char, close: char) -> Option<&str> {
    let start = raw.find(open)?;
    let end = raw.rfind(close)?;
    (end > start).then(|| &raw[start..=end])
}

fn parse_json<T: DeserializeOwned>(raw: &str, what: &str) -> Result<T, RpcError> {
    let json = extract_json(raw, '{', '}')
        .ok_or_else(|| RpcError::internal(format!("AI 没有返回 {what} JSON")))?;
    serde_json::from_str(json)
        .map_err(|_| RpcError::internal(format!("无法解析 AI 返回的 {what}：{json}")))
}

// ---------------------------------------------------------------------------
// summarize
// ---------------------------------------------------------------------------

fn prepare_summarize(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let thread_id = crate::engine::snooze::parse_id(params, "threadId")?;
    let settings = settings(app, handle)?;
    let detail = app
        .rt
        .block_on(handle.core().get_thread(thread_id))
        .map_err(|error| internal("读取会话失败", error))?;
    let context = ai::thread_context(&detail.messages, CONTEXT_BUDGET);
    let messages = ai::apply_language(
        ai::summarize_prompt(&detail.thread.subject, &context.json),
        &ai_config(&settings),
    );
    prepared(
        flatten(&messages),
        json!({ "kind": "summarize", "threadId": thread_id, "omitted": context.omitted }),
    )
}

fn complete_summarize(
    app: &Arc<App>,
    handle: &EngineHandle,
    state: &Value,
    raw: &str,
) -> RpcResult {
    let thread_id = state
        .get("threadId")
        .and_then(Value::as_i64)
        .ok_or_else(|| RpcError::invalid("state 缺少 threadId"))?;
    let detail = app
        .rt
        .block_on(handle.core().get_thread(thread_id))
        .map_err(|error| internal("读取会话失败", error))?;
    let context = ai::thread_context(&detail.messages, CONTEXT_BUDGET);
    let mut summary: AiThreadSummary = parse_json(raw, "摘要")?;
    normalize_summary(&mut summary);
    summary.omitted = state.get("omitted").and_then(Value::as_u64).unwrap_or(0) as usize;
    if summary
        .warning
        .as_deref()
        .is_some_and(|warning| warning.trim().is_empty())
    {
        summary.warning = None;
    }
    let said = summary_text(&summary);
    let source = format!("{}\n{}", detail.thread.subject, context.source);
    summary.unverified = ai::unverified(&said, &source);
    Ok(json!({ "summary": summary }))
}

/// 与 core `parse_thread_summary` 相同的归一化：丢掉空条目、空可选项置空。
fn normalize_summary(summary: &mut AiThreadSummary) {
    summary
        .timeline
        .retain(|entry| !entry.event.trim().is_empty() || !entry.actor.trim().is_empty());
    summary.key_points.retain(|point| !point.trim().is_empty());
    if summary
        .next_action
        .as_deref()
        .map(str::trim)
        .unwrap_or("")
        .is_empty()
    {
        summary.next_action = None;
    }
    if summary
        .proposed_reply
        .as_deref()
        .map(str::trim)
        .unwrap_or("")
        .is_empty()
    {
        summary.proposed_reply = None;
    }
    if summary
        .calendar_suggestion
        .as_ref()
        .is_some_and(|event| event.title.trim().is_empty() || event.start.trim().is_empty())
    {
        summary.calendar_suggestion = None;
    }
}

/// core `summary_text`：摘要里所有“说法”，用来做 `unverified` 校验。
fn summary_text(summary: &AiThreadSummary) -> String {
    let mut said: Vec<&str> = Vec::new();
    said.extend(
        summary
            .timeline
            .iter()
            .flat_map(|entry| [entry.actor.as_str(), entry.event.as_str()]),
    );
    said.extend(summary.key_points.iter().map(String::as_str));
    said.extend(summary.next_action.as_deref());
    said.extend(summary.proposed_reply.as_deref());
    said.extend(summary.warning.as_deref());
    if let Some(event) = &summary.calendar_suggestion {
        said.push(&event.title);
        said.extend(event.location.as_deref());
        said.extend(event.description.as_deref());
    }
    said.join("\n")
}

// ---------------------------------------------------------------------------
// quickReplies
// ---------------------------------------------------------------------------

fn prepare_quick_replies(
    app: &Arc<App>,
    handle: &EngineHandle,
    params: &Value,
) -> RpcResult {
    let thread_id = crate::engine::snooze::parse_id(params, "threadId")?;
    let settings = settings(app, handle)?;
    let detail = app
        .rt
        .block_on(handle.core().get_thread(thread_id))
        .map_err(|error| internal("读取会话失败", error))?;
    let context = ai::thread_context(&detail.messages, CONTEXT_BUDGET / 2);
    let profile = if settings.voice_drafting {
        voice_profile(app).unwrap_or_else(|| settings.voice_profile.clone())
    } else {
        String::new()
    };
    let messages = ai::apply_language(
        ai::quick_replies_prompt_voiced(&detail.thread.subject, &context.json, &profile),
        &ai_config(&settings),
    );
    prepared(flatten(&messages), json!({ "kind": "quickReplies" }))
}

fn complete_quick_replies(raw: &str) -> RpcResult {
    let list = extract_json(raw, '[', ']')
        .ok_or_else(|| RpcError::internal("AI 没有返回快速回复 JSON"))?;
    let text: Vec<String> = serde_json::from_str(list)
        .map_err(|_| RpcError::internal(format!("无法解析 AI 快速回复：{list}")))?;
    let items: Vec<Value> = text
        .into_iter()
        .map(|suggestion| suggestion.trim().to_owned())
        .filter(|suggestion| !suggestion.is_empty())
        .take(3)
        .map(|suggestion| {
            json!({
                "label": crate::engine::ai::quick_reply_label(&suggestion),
                "text": suggestion,
            })
        })
        .collect();
    Ok(json!({ "items": items }))
}

// ---------------------------------------------------------------------------
// draft
// ---------------------------------------------------------------------------

fn prepare_draft(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let instruction = required_str(params, "prompt")?;
    let settings = settings(app, handle)?;
    let thread_id = crate::engine::ai::optional_id(params, "threadId")?;
    let reply_to = crate::engine::ai::optional_id(params, "replyToMessageId")?;
    let sender_name = optional_str(params, "senderName");
    let has_signature = params
        .get("hasSignature")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let use_voice = params
        .get("voice")
        .and_then(Value::as_bool)
        .unwrap_or(settings.voice_drafting);

    let (subject, context, reply_target) = match thread_id {
        Some(thread_id) => {
            let detail = app
                .rt
                .block_on(handle.core().get_thread(thread_id))
                .map_err(|error| internal("读取会话失败", error))?;
            (
                detail.thread.subject.clone(),
                ai::thread_context(&detail.messages, CONTEXT_BUDGET).json,
                ai::reply_target_line(&detail.messages, reply_to),
            )
        }
        None => (String::new(), String::new(), String::new()),
    };

    let profile = voice_profile(app).unwrap_or_else(|| settings.voice_profile.clone());
    let messages = if use_voice && !profile.trim().is_empty() {
        ai::draft_prompt_voiced(
            &subject,
            &context,
            &reply_target,
            instruction,
            ai::VoiceDraftContext {
                sender_name,
                profile: &profile,
                examples: &[],
                has_signature,
            },
        )
    } else {
        ai::draft_prompt(
            &subject,
            &context,
            &reply_target,
            instruction,
            sender_name,
            has_signature,
        )
    };
    let messages = ai::apply_language(messages, &ai_config(&settings));
    prepared(flatten(&messages), json!({ "kind": "draft" }))
}

// ---------------------------------------------------------------------------
// rewrite / answer / signature
// ---------------------------------------------------------------------------

fn prepare_rewrite(params: &Value) -> RpcResult {
    let text = required_str(params, "text")?;
    let mode = optional_str(params, "mode");
    let instruction = match params.get("instruction").and_then(Value::as_str) {
        Some(value) if !value.trim().is_empty() => value.trim(),
        _ => crate::engine::ai::rewrite_instruction(mode)
            .ok_or_else(|| RpcError::invalid("缺少改写指令（mode 或 instruction）"))?,
    };
    let messages = ai::rewrite_prompt(text, instruction);
    prepared(flatten(&messages), json!({ "kind": "rewrite" }))
}

fn prepare_answer(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let text = required_str(params, "text")?;
    let instruction = optional_str(params, "instruction");
    let settings = settings(app, handle)?;
    let messages = ai::apply_language(
        ai::answer_prompt(text, instruction),
        &ai_config(&settings),
    );
    prepared(
        flatten(&messages),
        json!({ "kind": "answer", "text": text }),
    )
}

fn complete_answer(state: &Value, raw: &str) -> RpcResult {
    let answer = ai::strip_reasoning(raw).trim().to_owned();
    let source = state.get("text").and_then(Value::as_str).unwrap_or("");
    Ok(json!({
        "text": answer,
        "unverified": ai::unverified(&answer, source),
    }))
}

fn prepare_signature(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let name = required_str(params, "name")?;
    let email = required_str(params, "email")?;
    let settings = settings(app, handle)?;
    let messages = ai::apply_language(
        ai::signature_prompt(name, email),
        &ai_config(&settings),
    );
    prepared(flatten(&messages), json!({ "kind": "signature" }))
}

// ---------------------------------------------------------------------------
// learnVoice
// ---------------------------------------------------------------------------

fn prepare_learn_voice(app: &Arc<App>, handle: &EngineHandle) -> RpcResult {
    let samples = voice_samples(app, handle)?;
    if samples.is_empty() {
        return Err(RpcError::invalid(
            "还没有可学习的已发送邮件。请先发送或同步一些邮件。",
        ));
    }
    let messages = ai::voice_profile_prompt(&samples);
    prepared(flatten(&messages), json!({ "kind": "learnVoice" }))
}

fn complete_learn_voice(app: &Arc<App>, raw: &str) -> RpcResult {
    let profile = raw.trim().to_owned();
    if profile.is_empty() {
        return Err(RpcError::internal("AI 没有返回语气画像"));
    }
    save_voice_profile(app, &profile);
    Ok(json!({ "voice": profile }))
}

fn voice_path(app: &Arc<App>) -> PathBuf {
    crate::engine::data_dir(&app.data_dir).join(VOICE_FILE)
}

fn voice_profile(app: &Arc<App>) -> Option<String> {
    let bytes = std::fs::read(voice_path(app)).ok()?;
    let value: Value = serde_json::from_slice(&bytes).ok()?;
    value
        .get("profile")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|profile| !profile.is_empty())
        .map(str::to_owned)
}

fn save_voice_profile(app: &Arc<App>, profile: &str) {
    let path = voice_path(app);
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let payload = json!({ "profile": profile });
    let _ = std::fs::write(&path, serde_json::to_vec(&payload).unwrap_or_default());
}

/// 取最近的已发送邮件正文作为语气样本（core 用 repo 查询；这里走公开 API）。
fn voice_samples(app: &Arc<App>, handle: &EngineHandle) -> Result<Vec<String>, RpcError> {
    let core = handle.core();
    let page = app
        .rt
        .block_on(core.list_threads(
            View::Sent,
            None,
            None,
            None,
            None,
            (None::<ThreadCursor>, 40i64),
        ))
        .map_err(|error| internal("读取已发送邮件失败", error))?;
    let mut samples = Vec::new();
    for thread in page.threads {
        if samples.len() >= VOICE_SAMPLE_LIMIT {
            break;
        }
        let Ok(detail) = app.rt.block_on(core.get_thread(thread.id)) else {
            continue;
        };
        for message in detail.messages.iter().rev() {
            if samples.len() >= VOICE_SAMPLE_LIMIT {
                break;
            }
            if !message.is_outgoing || message.is_draft {
                continue;
            }
            let body = message
                .text_body
                .as_deref()
                .filter(|text| !text.trim().is_empty())
                .unwrap_or(message.snippet.as_str());
            if !body.trim().is_empty() {
                samples.push(body.to_owned());
            }
        }
    }
    Ok(samples)
}

// ---------------------------------------------------------------------------
// command（自然语言 → 结构化意图）
// ---------------------------------------------------------------------------

fn prepare_command(params: &Value) -> RpcResult {
    let query = required_str(params, "query")?;
    let messages = intent_prompt(query);
    prepared(flatten(&messages), json!({ "kind": "command" }))
}

fn complete_command(raw: &str) -> RpcResult {
    let raw_intent: RawIntent = parse_json(raw, "意图")?;
    let starts_at = raw_intent.starts_at_iso.as_deref().and_then(parse_local_iso);
    let ends_at = raw_intent
        .ends_at_iso
        .as_deref()
        .and_then(parse_local_iso)
        .or_else(|| starts_at.map(|start| start + 60 * 60 * 1000));
    let intent = AiIntent {
        kind: raw_intent.kind,
        summary: raw_intent.summary,
        location: raw_intent.location,
        starts_at,
        ends_at,
        all_day: raw_intent.all_day,
        to: raw_intent.to,
        subject: raw_intent.subject,
        body: raw_intent.body,
        query: raw_intent.query,
        view: raw_intent.view,
    };
    Ok(json!({ "intent": intent }))
}

/// 与 core `ai::intent_prompt` 相同（含当前时间与相对时间解析规则）。
fn intent_prompt(query: &str) -> Vec<ChatMessage> {
    let now = chrono::Local::now();
    let system = format!(
        "You convert one natural-language command for an email client into a single JSON tool call.\n\
         NOW is {} ({}). The user's local UTC offset is {}. Resolve all relative dates/times against NOW.\n\
         startsAtIso and endsAtIso are ALWAYS in the user's LOCAL time (offset above), written \
         without any offset suffix. If the command states a time in another timezone or city \
         (e.g. '3pm London time', 'noon New York'), CONVERT it to the user's local time first, then \
         emit that converted local time. Do the timezone math yourself.\n\
         Tools (pick exactly one kind):\n\
         - create_event: {{\"kind\":\"create_event\",\"summary\":str,\"startsAtIso\":\"YYYY-MM-DDTHH:MM\",\"endsAtIso\":str?,\"location\":str?,\"allDay\":bool?}}\n\
           Default duration 60 minutes. If no time of day was given, use allDay:true. \
         Put any place, venue, or city in `location` - never in the summary.\n\
         - compose: {{\"kind\":\"compose\",\"to\":[email]?,\"subject\":str?,\"body\":str?}}\n\
         - search: {{\"kind\":\"search\",\"query\":str}}\n\
         - go_to: {{\"kind\":\"go_to\",\"view\":\"inbox|starred|snoozed|sent|drafts|done|trash|spam|all\"}}\n\
         If the command fits none of these, reply {{\"kind\":\"none\"}}.\n\
         The command may be in ANY language (e.g. Vietnamese 'ngay mai' = tomorrow, \
         'tạo meeting' = create a meeting; Spanish 'mañana' = tomorrow). Resolve \
         date/time words in that language against NOW. Keep summary/subject in the \
         user's language but REMOVE the date/time/create words from it.\n\
         Reply with ONLY the JSON object. No prose, no markdown fences.",
        now.format("%Y-%m-%dT%H:%M"),
        now.format("%A"),
        now.format("%:z"),
    );
    vec![
        ChatMessage {
            role: "system",
            content: system,
        },
        ChatMessage {
            role: "user",
            content: query.to_owned(),
        },
    ]
}

#[derive(Debug, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct RawIntent {
    kind: String,
    summary: Option<String>,
    location: Option<String>,
    starts_at_iso: Option<String>,
    ends_at_iso: Option<String>,
    all_day: Option<bool>,
    to: Option<Vec<String>>,
    subject: Option<String>,
    body: Option<String>,
    query: Option<String>,
    view: Option<String>,
}

fn parse_local_iso(value: &str) -> Option<i64> {
    use chrono::{Local, NaiveDate, NaiveDateTime, TimeZone};
    let value = value.trim().trim_end_matches('Z');
    let dt = NaiveDateTime::parse_from_str(value, "%Y-%m-%dT%H:%M:%S")
        .or_else(|_| NaiveDateTime::parse_from_str(value, "%Y-%m-%dT%H:%M"))
        .ok()
        .or_else(|| {
            NaiveDate::parse_from_str(value, "%Y-%m-%d")
                .ok()
                .and_then(|date| date.and_hms_opt(9, 0, 0))
        })?;
    Local
        .from_local_datetime(&dt)
        .single()
        .map(|time| time.timestamp_millis())
}

// ---------------------------------------------------------------------------
// ask（单轮 RAG）
// ---------------------------------------------------------------------------

fn prepare_ask(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let question = required_str(params, "question")?;
    let settings = settings(app, handle)?;
    let core = handle.core();
    let page = app
        .rt
        .block_on(core.search_messages_page(question.to_owned(), None, None, 8))
        .map_err(|error| internal("检索邮件失败", error))?;
    let mut sources = Vec::new();
    for message in page.messages {
        if let Ok(detail) = app.rt.block_on(core.get_body(message.id)) {
            sources.push(detail);
        }
    }
    if sources.is_empty() {
        return prepared(String::new(), json!({ "kind": "ask", "empty": true }));
    }
    let mut context = String::new();
    for (index, message) in sources.iter().enumerate() {
        context.push_str(&ai::format_excerpt(index + 1, message));
    }
    let config = ai_config(&settings);
    let system = format!("{}{}", ai::AGENTIC_ASK_SYSTEM, ai::language_directive(&config));
    let messages = vec![
        ChatMessage {
            role: "system",
            content: system,
        },
        ChatMessage {
            role: "user",
            content: format!("Emails:\n\n{context}\nQuestion: {question}"),
        },
    ];
    let citations: Vec<AskCitation> = sources.iter().map(citation_of).collect();
    prepared(
        flatten(&messages),
        json!({
            "kind": "ask",
            "empty": false,
            "citations": citations,
        }),
    )
}

fn citation_of(message: &flectar_mail_core::models::MessageDetail) -> AskCitation {
    AskCitation {
        message_id: message.id,
        thread_id: message.thread_id,
        subject: message.subject.clone(),
        from: message
            .from
            .name
            .clone()
            .unwrap_or_else(|| message.from.email.clone()),
        date: message.date,
        snippet: message.snippet.clone(),
    }
}

fn complete_ask(state: &Value, raw: &str) -> RpcResult {
    if state.get("empty").and_then(Value::as_bool).unwrap_or(false) {
        return Ok(json!({
            "answer": "I couldn't find anything relevant in your mailbox. \
                       Make sure semantic search is enabled and indexing has finished.",
            "citations": [],
        }));
    }
    let answer = ai::strip_reasoning(raw).trim().to_owned();
    let answer = if answer.is_empty() {
        "I couldn't find an answer to that in your mailbox.".to_owned()
    } else {
        answer
    };
    let citations = state
        .get("citations")
        .cloned()
        .unwrap_or_else(|| Value::Array(Vec::new()));
    Ok(json!({ "answer": answer, "citations": citations }))
}

// ---------------------------------------------------------------------------
// planAutomation
// ---------------------------------------------------------------------------

fn prepare_plan_automation(
    app: &Arc<App>,
    handle: &EngineHandle,
    params: &Value,
) -> RpcResult {
    let prompt = optional_str(params, "prompt");
    if prompt.is_empty() {
        return prepared(String::new(), json!({ "kind": "planAutomation", "empty": true }));
    }
    let labels = app
        .rt
        .block_on(handle.core().list_labels())
        .map_err(|error| internal("读取标签失败", error))?;
    let messages = route::automation_planner_prompt(prompt, &labels);
    prepared(
        flatten(&messages),
        json!({ "kind": "planAutomation", "empty": false }),
    )
}

fn complete_plan_automation(
    app: &Arc<App>,
    handle: &EngineHandle,
    state: &Value,
    raw: &str,
) -> RpcResult {
    if state.get("empty").and_then(Value::as_bool).unwrap_or(false) {
        let plan = AiAutomationPlan {
            issues: vec![
                "Describe the emails to match and what the plugin should do.".into(),
            ],
            ..AiAutomationPlan::default()
        };
        return Ok(json!({ "plan": plan }));
    }
    let labels = app
        .rt
        .block_on(handle.core().list_labels())
        .map_err(|error| internal("读取标签失败", error))?;
    let plan = route::validate_automation_plan(route::parse_automation_plan(raw), &labels);
    Ok(json!({ "plan": plan }))
}

// ---------------------------------------------------------------------------
// 测试（纯解析）
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn flattens_roles_in_order() {
        let messages = vec![
            ChatMessage {
                role: "system",
                content: "be brief".into(),
            },
            ChatMessage {
                role: "user",
                content: "summarize this".into(),
            },
        ];
        let prompt = flatten(&messages);
        assert!(prompt.starts_with("### Instructions\nbe brief"));
        assert!(prompt.ends_with("### Input\nsummarize this"));
    }

    #[test]
    fn extracts_outermost_json_object() {
        assert_eq!(
            extract_json("```json\n{\"a\":1}\n```", '{', '}'),
            Some("{\"a\":1}")
        );
        assert_eq!(extract_json("no json", '{', '}'), None);
    }

    #[test]
    fn normalizes_blank_summary_fields() {
        let mut summary: AiThreadSummary = serde_json::from_value(json!({
            "timeline": [{ "actor": "A", "event": "did" }, { "actor": "", "event": "" }],
            "keyPoints": [" one ", ""],
            "nextAction": "  ",
            "proposedReply": null,
        }))
        .unwrap();
        normalize_summary(&mut summary);
        assert_eq!(summary.timeline.len(), 1);
        assert_eq!(summary.key_points, vec![" one "]);
        assert!(summary.next_action.is_none());
    }

    #[test]
    fn parses_local_iso_variants() {
        assert!(parse_local_iso("2026-07-12T20:00").is_some());
        assert!(parse_local_iso("2026-07-12T20:00:00").is_some());
        assert!(parse_local_iso("2026-07-12").is_some());
        assert!(parse_local_iso("8pm").is_none());
    }

    #[test]
    fn quick_reply_items_are_labelled_and_capped() {
        let result = complete_quick_replies(
            "here:\n[\"Yes, works for me\", \"No, can we move it?\", \"\", \"one more\"]",
        )
        .unwrap();
        let items = result["items"].as_array().unwrap();
        assert_eq!(items.len(), 3);
        assert_eq!(items[0]["text"], "Yes, works for me");
        assert!(items[0]["label"].as_str().unwrap().len() > 0);
    }
}

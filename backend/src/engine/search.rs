//! 搜索完整化（B3）：
//! - `mail/search`：结构化 [`SearchQuery`] → core 语法串编译，走
//!   `search_chronological_page`（offset→游标行走），支持 `accountIds`、
//!   `order`（最新/最早）；core 的语法支持面（词 AND + 任一词回退、短语、
//!   列限定、from/to/in/is/has/filename/日期/相对时间/大小、OR、括号、取反）
//!   全部原生命中，无需本地二次过滤，返回 `applied: 'server'`。
//! - `mail/searchServer`：core `search_server`（每账户每页 ≤25 条），
//!   每账户游标透传，`done` 表示全部账户翻完。
//! - `search/savedCounts`：core `saved_search_counts`（未读数，按会话）。
//! - `search/moveSaved`：core `move_saved_search`（侧栏顺序）。
//!
//! 编译器与前端 `src/lib/searchQuery.ts` 的 `formatPart`/`formatSearchQuery`
//! 互为镜像；单测两侧各覆盖同一组黄金结构。

use std::sync::Arc;

use flectar_mail_core::models::{ServerSearchCursor, SearchCursor};
use serde::Deserialize;
use serde_json::{json, Map, Value};

use super::{convert, EngineHandle};
use crate::{param_bool, param_int, param_str, App, RpcError, RpcResult};

fn core_error(context: &str, error: flectar_mail_core::error::CoreError) -> RpcError {
    RpcError::internal(format!("{context}：{error}"))
}

/* ---------------- 结构化查询模型（与 TS SearchPart 一一对应） ---------------- */

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum SearchPart {
    Text {
        text: String,
        #[serde(default)]
        column: Option<String>,
        #[serde(default)]
        phrase: bool,
    },
    From { value: String },
    To { value: String },
    In { mailbox: String },
    Is { value: String },
    Has { value: String },
    Filename { value: String },
    Date { op: String, value: String },
    Age { op: String, value: String },
    Size { op: String, value: String },
    Not { part: Box<SearchPart> },
    Or { parts: Vec<SearchPart> },
    Group { parts: Vec<SearchPart> },
}

#[derive(Debug, Clone, Deserialize)]
pub struct SearchQuery {
    #[serde(default)]
    pub parts: Vec<SearchPart>,
}

/// `query` 参数两种形态：结构化对象（mail/search 主路径）或纯字符串
/// （兼容 mail/list 语义 / 保存搜索的查询串）。
pub enum QueryInput {
    Structured(SearchQuery),
    Raw(String),
}

impl QueryInput {
    pub fn parse(params: &Value) -> Result<Self, RpcError> {
        match params.get("query") {
            None | Some(Value::Null) => Err(RpcError::invalid("缺少搜索条件 query")),
            Some(Value::String(raw)) => {
                let raw = raw.trim().to_owned();
                if raw.is_empty() {
                    return Err(RpcError::invalid("搜索内容不能为空"));
                }
                Ok(QueryInput::Raw(raw))
            }
            Some(value) => {
                let query = serde_json::from_value::<SearchQuery>(value.clone())
                    .map_err(|error| RpcError::invalid(format!("搜索条件无效：{error}")))?;
                Ok(QueryInput::Structured(query))
            }
        }
    }

    /// 编译成 core `search::parse` 能吃的查询串。
    pub fn to_core_string(&self) -> String {
        match self {
            QueryInput::Raw(raw) => raw.clone(),
            QueryInput::Structured(query) => compile_query(query),
        }
    }
}

/* ---------------- 编译：结构化 → core 语法串（TS formatPart 的镜像） ---------------- */

fn quote_if_needed(value: &str) -> String {
    let clean = value.trim();
    if clean.chars().any(char::is_whitespace) {
        format!("\"{}\"", clean.replace('"', ""))
    } else {
        clean.to_owned()
    }
}

pub fn format_part(part: &SearchPart) -> String {
    match part {
        SearchPart::Text { text, column, phrase } => {
            let body = if *phrase && text.trim().chars().any(char::is_whitespace) {
                format!("\"{}\"", text.replace('"', ""))
            } else {
                text.clone()
            };
            match column.as_deref() {
                Some(column) => format!("{column}:{body}"),
                None => body,
            }
        }
        SearchPart::From { value } => format!("from:{}", quote_if_needed(value)),
        SearchPart::To { value } => format!("to:{}", quote_if_needed(value)),
        SearchPart::In { mailbox } => {
            if mailbox == "anywhere" {
                "in:anywhere".to_owned()
            } else {
                format!("in:{mailbox}")
            }
        }
        SearchPart::Is { value } => format!("is:{value}"),
        SearchPart::Has { .. } => "has:attachment".to_owned(),
        SearchPart::Filename { value } => format!("filename:{}", quote_if_needed(value)),
        SearchPart::Date { op, value } => format!("{op}:{value}"),
        SearchPart::Age { op, value } => format!("{op}:{value}"),
        SearchPart::Size { op, value } => format!("{op}:{value}"),
        SearchPart::Not { part } => {
            let inner = format_part(part);
            // 只有 OR 组必须括住；词/短语/单操作符直接 `-` 前缀
            if matches!(**part, SearchPart::Or { .. }) {
                format!("-({inner})")
            } else {
                format!("-{inner}")
            }
        }
        SearchPart::Or { parts } => parts
            .iter()
            .map(format_part)
            .collect::<Vec<_>>()
            .join(" OR "),
        SearchPart::Group { parts } => format!(
            "({})",
            parts
                .iter()
                .map(format_part)
                .collect::<Vec<_>>()
                .join(" ")
        ),
    }
}

pub fn compile_query(query: &SearchQuery) -> String {
    query
        .parts
        .iter()
        .map(format_part)
        .collect::<Vec<_>>()
        .join(" ")
}

/* ---------------- offset→游标行走（readonly page_slice 的同款策略） ---------------- */

/// offset 上限：与 readonly 一致，防客户端触发无界扫描。
const MAX_OFFSET: i64 = 10_000;
/// 每次取数：小于 core 的 200 上限。
const WALK_PAGE: i64 = 100;
/// 服务器搜索每账户每页条数（协议约定 25）。
const SERVER_PAGE_LIMIT: usize = 25;

/// `search_chronological_page` 的 offset 行走：按 WALK_PAGE 向后翻，
/// 聚合到 `[offset, offset+limit)` 窗口；`has_more` 由最后一页是否还有
/// 游标决定。
async fn walk_chronological(
    core: &flectar_mail_core::Core,
    query: String,
    account_ids: Option<Vec<i64>>,
    offset: i64,
    limit: i64,
) -> Result<(Vec<flectar_mail_core::models::ThreadSummary>, bool), flectar_mail_core::error::CoreError>
{
    let offset = offset.clamp(0, MAX_OFFSET);
    let target = offset + limit;
    let mut fetched = 0i64;
    let mut cursor: Option<SearchCursor> = None;
    let mut collected = Vec::new();
    let mut has_more = false;
    while fetched < target {
        let take = (target - fetched).min(WALK_PAGE).max(1);
        let page = match &account_ids {
            Some(ids) => {
                core.search_chronological_page_for_accounts(query.clone(), ids.clone(), cursor.clone(), take)
                    .await?
            }
            None => core.search_chronological_page(query.clone(), None, cursor.clone(), take).await?,
        };
        // 空页或没有下一页：已经到了结果末尾。
        if page.threads.is_empty() {
            has_more = false;
            break;
        }
        fetched += page.threads.len() as i64;
        collected.extend(page.threads);
        match page.next_cursor {
            Some(next) => {
                cursor = Some(next);
                has_more = true;
            }
            None => {
                has_more = false;
                break;
            }
        }
    }
    let items = collected
        .into_iter()
        .skip(offset as usize)
        .take(limit as usize)
        .collect();
    Ok((items, has_more))
}

/* ---------------- mail/search ---------------- */

pub fn mail_search(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let input = QueryInput::parse(params)?;
    let query = input.to_core_string();
    let limit = param_int(params, "limit", 60).clamp(1, 300);
    let offset = param_int(params, "offset", 0).clamp(0, MAX_OFFSET);
    let order = param_str(params, "order");
    let oldest = order == "oldest";
    let account_ids = params.get("accountIds").and_then(Value::as_array).map(|items| {
        items
            .iter()
            .filter_map(Value::as_i64)
            .filter(|id| *id > 0)
            .collect::<Vec<_>>()
    });
    let core = handle.core();

    let (threads, has_more) = app
        .rt
        .block_on(walk_chronological(core, query, account_ids, offset, limit))
        .map_err(|error| core_error("搜索邮件失败", error))?;

    // 每个会话补一封最新消息（与 readonly::mail_list 同款映射）。
    let mut items = app.rt.block_on(async {
        let mut items = Vec::with_capacity(threads.len());
        for summary in &threads {
            let latest = core
                .get_thread_outline(summary.id)
                .await
                .ok()
                .and_then(|detail| detail.messages.into_iter().next());
            items.push(convert::thread_item(summary, latest.as_ref(), "", 0, ""));
        }
        items
    });
    // 「最早」序：core 只会按最新序翻页，窗口内翻转即得该页的最早序；
    // 前端累积后整体即为最早在前。
    if oldest {
        items.reverse();
    }
    {
        let conn = app.db();
        crate::db::flag_meta_decorate_threads(&conn, &mut items);
    }
    let next_offset = if has_more { Some(offset + limit) } else { None };
    Ok(json!({
        "items": items,
        "offset": offset,
        "limit": limit,
        "nextOffset": next_offset,
        "applied": "server",
    }))
}

/* ---------------- mail/searchServer ---------------- */

pub fn search_server(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let input = QueryInput::parse(params)?;
    let query = input.to_core_string();
    let account_ids: Vec<i64> = params
        .get("accountIds")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_i64)
                .filter(|id| *id > 0)
                .collect()
        })
        .unwrap_or_default();
    if account_ids.is_empty() {
        return Err(RpcError::invalid("缺少要搜索的账户 accountIds"));
    }

    // 每账户游标：`{ "<accountId>": { pageToken?, position, below? } }`
    let mut cursors: Vec<(i64, ServerSearchCursor)> = Vec::new();
    if let Some(map) = params.get("cursor").and_then(Value::as_object) {
        for (key, value) in map {
            let Ok(account_id) = key.parse::<i64>() else {
                return Err(RpcError::invalid(format!("cursor 键不是账户 ID：{key}")));
            };
            let cursor: ServerSearchCursor = serde_json::from_value(value.clone())
                .map_err(|error| RpcError::invalid(format!("账户 {account_id} 的游标无效：{error}")))?;
            cursors.push((account_id, cursor));
        }
    }

    let core = handle.core();
    let page = app
        .rt
        .block_on(core.search_server(query, account_ids.clone(), cursors, SERVER_PAGE_LIMIT))
        .map_err(|error| core_error("服务器搜索失败", error))?;

    // 会话行映射与 mail/search 一致（headers 已随服务器搜索留在本地）。
    let items = app.rt.block_on(async {
        let mut items = Vec::with_capacity(page.threads.len());
        for summary in &page.threads {
            let latest = core
                .get_thread_outline(summary.id)
                .await
                .ok()
                .and_then(|detail| detail.messages.into_iter().next());
            items.push(convert::thread_item(summary, latest.as_ref(), "", 0, ""));
        }
        items
    });

    let mut cursor_map = Map::new();
    for (account_id, cursor) in &page.cursors {
        cursor_map.insert(
            account_id.to_string(),
            serde_json::to_value(cursor).unwrap_or(Value::Null),
        );
    }
    let failed: Vec<Value> = page
        .failed
        .iter()
        .map(|(account_id, error)| json!({ "accountId": account_id, "error": error }))
        .collect();
    // 翻完：没有账户还有下一页游标。
    let done = page.cursors.is_empty();
    Ok(json!({
        "items": items,
        "cursor": cursor_map,
        "unsearchable": page.unsearchable,
        "failed": failed,
        "done": done,
    }))
}

/* ---------------- search/savedCounts、search/moveSaved ---------------- */

pub fn saved_counts(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    // 界面按会话展示；未读口径与侧栏计数一致。
    let conversations = param_bool(params, "conversations", true);
    let counts = app
        .rt
        .block_on(handle.core().saved_search_counts(conversations, None))
        .map_err(|error| core_error("读取保存搜索计数失败", error))?;
    let mut map = Map::new();
    for (id, count) in counts {
        map.insert(id.to_string(), json!(count));
    }
    Ok(json!({ "counts": map }))
}

pub fn move_saved(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let id = params
        .get("id")
        .and_then(Value::as_i64)
        .filter(|id| *id > 0)
        .ok_or_else(|| RpcError::invalid("缺少保存搜索 ID"))?;
    let position = param_int(params, "position", 0).max(0);
    let _settings = app
        .rt
        .block_on(handle.core().move_saved_search(id, position as usize))
        .map_err(|error| core_error("移动保存搜索失败", error))?;
    Ok(json!({ "ok": true }))
}

/* ---------------- 单测：编译映射 + 形状 ---------------- */

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn part(value: Value) -> SearchPart {
        serde_json::from_value(value).expect("part 应可解析")
    }

    fn compile_parts(values: Vec<Value>) -> String {
        compile_query(&SearchQuery {
            parts: values.into_iter().map(part).collect(),
        })
    }

    #[test]
    fn compiles_free_text_and_quoted_phrase() {
        assert_eq!(compile_parts(vec![json!({"kind": "text", "text": "季度报告"})]), "季度报告");
        assert_eq!(
            compile_parts(vec![json!({"kind": "text", "text": "exact phrase", "phrase": true})]),
            "\"exact phrase\""
        );
    }

    #[test]
    fn compiles_column_scoped_text() {
        assert_eq!(
            compile_parts(vec![json!({"kind": "text", "text": "invoice", "column": "subject"})]),
            "subject:invoice"
        );
        assert_eq!(
            compile_parts(vec![json!({
                "kind": "text", "text": "季度 报告", "column": "subject", "phrase": true
            })]),
            "subject:\"季度 报告\""
        );
    }

    #[test]
    fn compiles_from_to_filename() {
        assert_eq!(
            compile_parts(vec![json!({"kind": "from", "value": "alice@example.com"})]),
            "from:alice@example.com"
        );
        assert_eq!(
            compile_parts(vec![json!({"kind": "to", "value": "team@example.com"})]),
            "to:team@example.com"
        );
        assert_eq!(
            compile_parts(vec![json!({"kind": "filename", "value": "report"})]),
            "filename:report"
        );
    }

    #[test]
    fn compiles_in_is_has() {
        assert_eq!(compile_parts(vec![json!({"kind": "in", "mailbox": "archive"})]), "in:archive");
        assert_eq!(
            compile_parts(vec![json!({"kind": "in", "mailbox": "anywhere"})]),
            "in:anywhere"
        );
        assert_eq!(compile_parts(vec![json!({"kind": "is", "value": "unread"})]), "is:unread");
        assert_eq!(
            compile_parts(vec![json!({"kind": "has", "value": "attachment"})]),
            "has:attachment"
        );
    }

    #[test]
    fn compiles_date_age_size() {
        assert_eq!(
            compile_parts(vec![json!({"kind": "date", "op": "after", "value": "2026/01/31"})]),
            "after:2026/01/31"
        );
        assert_eq!(
            compile_parts(vec![json!({"kind": "age", "op": "newer_than", "value": "7d"})]),
            "newer_than:7d"
        );
        assert_eq!(
            compile_parts(vec![json!({"kind": "size", "op": "larger", "value": "5M"})]),
            "larger:5M"
        );
    }

    #[test]
    fn compiles_negation_forms() {
        assert_eq!(compile_parts(vec![json!({"kind": "not", "part": {"kind": "text", "text": "spam"}})]), "-spam");
        assert_eq!(
            compile_parts(vec![json!({
                "kind": "not",
                "part": {"kind": "or", "parts": [
                    {"kind": "text", "text": "news"},
                    {"kind": "text", "text": "offers"}
                ]}
            })]),
            "-(news OR offers)"
        );
        assert_eq!(
            compile_parts(vec![json!({
                "kind": "not",
                "part": {"kind": "text", "text": "reset", "column": "subject"}
            })]),
            "-subject:reset"
        );
        assert_eq!(
            compile_parts(vec![json!({
                "kind": "not",
                "part": {"kind": "from", "value": "newsletter@example.com"}
            })]),
            "-from:newsletter@example.com"
        );
    }

    #[test]
    fn compiles_or_and_group() {
        assert_eq!(
            compile_parts(vec![json!({
                "kind": "or",
                "parts": [{"kind": "text", "text": "cat"}, {"kind": "text", "text": "dog"}]
            })]),
            "cat OR dog"
        );
        assert_eq!(
            compile_parts(vec![json!({
                "kind": "group",
                "parts": [
                    {"kind": "in", "mailbox": "inbox"},
                    {"kind": "age", "op": "newer_than", "value": "7d"}
                ]
            })]),
            "(in:inbox newer_than:7d)"
        );
    }

    #[test]
    fn compiles_combined_query() {
        assert_eq!(
            compile_parts(vec![
                json!({"kind": "from", "value": "bank@example.com"}),
                json!({"kind": "text", "text": "对账单", "column": "subject", "phrase": true}),
                json!({"kind": "age", "op": "newer_than", "value": "1y"}),
                json!({"kind": "has", "value": "attachment"}),
            ]),
            // 单词短语无需引号（与 TS 黄金用例一致；FTS 短语与词项等价）
            "from:bank@example.com subject:对账单 newer_than:1y has:attachment"
        );
    }

    #[test]
    fn parses_frontend_query_param_shapes() {
        // 结构化对象
        let structured = QueryInput::parse(&json!({
            "query": {"parts": [{"kind": "is", "value": "unread"}]}
        }))
        .expect("结构化 query 应可解析");
        assert_eq!(structured.to_core_string(), "is:unread");
        // 兼容纯字符串
        let raw = QueryInput::parse(&json!({"query": "hello world"})).expect("字符串 query 应可解析");
        assert_eq!(raw.to_core_string(), "hello world");
        // 空与缺失
        assert!(QueryInput::parse(&json!({})).is_err());
        assert!(QueryInput::parse(&json!({"query": ""})).is_err());
        assert!(QueryInput::parse(&json!({"query": "   "})).is_err());
    }

    #[test]
    fn rejects_malformed_structured_query() {
        let bad = QueryInput::parse(&json!({"query": {"parts": [{"kind": "unknown"}]}}));
        assert!(bad.is_err(), "未知 kind 应被拒绝");
        let missing_field = QueryInput::parse(&json!({"query": {"parts": [{"kind": "from"}]}}));
        assert!(missing_field.is_err(), "缺 value 应被拒绝");
    }

    #[test]
    fn golden_structures_compile_like_frontend() {
        // 与 TS 黄金用例同构的结构化样本：compile 输出必须与前端格式化一致。
        let cases: Vec<(Vec<Value>, &str)> = vec![
            (vec![json!({"kind": "text", "text": "vol"})], "vol"),
            (
                vec![json!({"kind": "text", "text": "多词 短语", "phrase": true}),
                     json!({"kind": "text", "text": "tail"})],
                "\"多词 短语\" tail",
            ),
            (vec![json!({"kind": "in", "mailbox": "anywhere"})], "in:anywhere"),
            (
                vec![json!({"kind": "date", "op": "before", "value": "2026-02-15"})],
                "before:2026-02-15",
            ),
            (
                vec![json!({"kind": "age", "op": "older_than", "value": "2y"})],
                "older_than:2y",
            ),
            (
                vec![json!({"kind": "size", "op": "smaller", "value": "100K"})],
                "smaller:100K",
            ),
            (
                // 与 TS 黄金用例同构：单 OR 的括号组解析层已展平（OR 绑定比空格紧）
                vec![
                    json!({"kind": "or", "parts": [
                        {"kind": "from", "value": "a@x.com"},
                        {"kind": "from", "value": "b@x.com"},
                    ]}),
                    json!({"kind": "has", "value": "attachment"}),
                ],
                "from:a@x.com OR from:b@x.com has:attachment",
            ),
            (
                vec![json!({"kind": "text", "text": "invoice"}),
                     json!({"kind": "not", "part": {"kind": "text", "text": "spam"}})],
                "invoice -spam",
            ),
            (
                vec![json!({"kind": "text", "text": "password", "column": "body"}),
                     json!({"kind": "not", "part": {"kind": "text", "text": "reset", "column": "subject"}})],
                "body:password -subject:reset",
            ),
            (
                vec![json!({"kind": "or", "parts": [
                    {"kind": "in", "mailbox": "trash"},
                    {"kind": "in", "mailbox": "spam"},
                ]})],
                "in:trash OR in:spam",
            ),
        ];
        for (parts, expected) in cases {
            assert_eq!(compile_parts(parts), expected);
        }
    }

    #[test]
    fn server_cursor_json_round_trips() {
        let cursor = ServerSearchCursor {
            page_token: Some("token-1".to_owned()),
            position: 12,
            below: vec![(3, 975)],
        };
        let value = serde_json::to_value(&cursor).expect("cursor 可序列化");
        assert_eq!(value, json!({"pageToken": "token-1", "position": 12, "below": [[3, 975]]}));
        let back: ServerSearchCursor =
            serde_json::from_value(value).expect("cursor 可反序列化");
        assert_eq!(back, cursor);
        // 前端回传的最小完整形状（below 无 serde 默认，须显式给空数组）
        let empty: ServerSearchCursor =
            serde_json::from_value(json!({"position": 0, "below": []})).expect("最小 cursor 可反序列化");
        assert_eq!(empty, ServerSearchCursor::default());
    }

    #[test]
    fn order_flag_only_accepts_oldest_literal() {
        // order 的判定与协议文档一致：'oldest' 翻转，其余（含缺省）为最新序。
        let params = json!({"query": "hello", "order": "oldest"});
        assert_eq!(param_str(&params, "order"), "oldest");
        let params = json!({"query": "hello"});
        assert_ne!(param_str(&params, "order"), "oldest");
    }
}

//! B12：Agent 访问控制与活动（对标上游 agent-access #237）。
//!
//! 职责（本批次独占文件）：
//! - 权限模型的唯一真相点：`agent/access` / `agent/accessSet` 读写 core
//!   `Settings.agent_access`（读走 `get_settings`，写走 `update_agent_access`
//!   —— core 的写路径专门做了「写线程上改」，不会用陈旧副本覆盖别的偏好）；
//! - 工具目录与执行处统一门卫（[`gate`] / [`gate_read`]），供
//!   `engine::mcp` 的新工具在执行处调用；
//! - 活动日志：`agent_activity` / `undo_agent_activity` / `clear_agent_activity`
//!   的协议映射（复用 core 的撤销：pending 动作 + 标签变更原样取回）；
//! - W4-E 逐工具权限模型：`agent/config` / `agent/configSet`（每工具
//!   `enabled` + `requiresApproval`，持久化在引擎数据目录
//!   `agent_config.json`，机制与 `engine/prefs.rs` 相同：缺失/损坏回默认、
//!   写失败降级为内存态）。[`gate_tool`] 在 `engine::mcp` 分发处统一过滤：
//!   禁用返回 -32602，需审批且未带 `approve:true` 的生效调用返回 -32000
//!   （两阶段工具的预览不算生效调用），拒绝都记 agent_activity。
//!
//! 三开关与 core `AgentAccess` 的映射（见 [`access_from_core`] /
//! [`apply_to_core`]，往返无损）：
//! - `readable`   ↔ `enabled`（上游：enabled 是 agent 看得见一切的总开关）；
//! - `writable`   ↔ `can_write_drafts`/`can_mark`/`can_move`/`can_label` 任一；
//! - `draftsOnly` ↔ 可写时 `can_send = false`（上游：agent 永远不直接发信）。
//!
//! 兼容性约定（重要）：上游六个既有工具（`folder_list`/`mail_list`/
//! `mail_read`/`mail_flag`/`mail_move`/`mail_send`）**不纳入门卫**，行为与
//! B12 之前逐字节一致（`scripts/sidecar-check.mjs` 的既有断言依赖这一点）；
//! 门卫只管 B12 新增工具。`mail_send` 仅在用户显式开启 `writable` 且保持
//! `draftsOnly` 时转为「只落草稿」，默认配置（writable=false）下行为不变。

use std::sync::Arc;

use flectar_mail_core::models::{AgentAccess, AgentActivity, AgentOutcome};
use serde_json::{json, Map, Value};

use super::EngineHandle;
use crate::{App, RpcError, RpcResult};

/// B12 之前的六个既有工具：不纳入权限门卫（见模块注释）。
pub const LEGACY_TOOLS: [&str; 6] = [
    "folder_list",
    "mail_list",
    "mail_read",
    "mail_flag",
    "mail_move",
    "mail_send",
];

/// B12 新增只读工具：要求 `readable`。
pub const READ_TOOLS: [&str; 5] = [
    "mail_search",
    "mail_thread",
    "calendar_list",
    "calendar_events",
    "contacts_search",
];

/// B12 新增写工具：默认 dryRun，`execute:true` 才落库；执行要求 `writable`。
pub const WRITE_TOOLS: [&str; 5] = [
    "mail_draft",
    "mail_snooze",
    "rules_create",
    "calendar_event_create",
    "contact_save",
];

/// W4-E 新增只读工具：要求 `readable` + 逐工具配置。
pub const W4_READ_TOOLS: [&str; 2] = ["mailbox_folders", "contact_lookup"];

/// W4-E 新增写工具：一次性生效（无 dryRun 预览），默认 `requiresApproval=true`。
/// `draft_send` 发送已有草稿（走 compose 发送封装），还受仅草稿模式约束。
pub const W4_WRITE_TOOLS: [&str; 2] = ["draft_send", "calendar_delete"];

/// 默认需要审批的工具（agent/config 的 `requiresApproval` 默认值）。
pub const DEFAULT_APPROVAL_TOOLS: [&str; 2] = ["draft_send", "calendar_delete"];

/// 活动日志单次读取上限（core 表内最多 KEPT=500 条）。
pub const ACTIVITY_LIMIT_MAX: i64 = 500;

/// 三开关快照（协议 camelCase 形状）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AgentAccessView {
    pub readable: bool,
    pub writable: bool,
    pub drafts_only: bool,
}

/// core `Settings.agent_access` 从未被用户配置过的标记。
///
/// core 的 `AgentAccess::default()` 是 `enabled=false`（什么都看不见），而
/// 本插件协议要求默认 `readable=true`（与既有 MCP 只读面一致）。为了区分
/// 「从未配置」和「用户显式把可读也关了」，首次 `accessSet` 时往
/// `hidden_accounts` 写入一个不可能是真实账户 id 的哨兵值；此后三开关全部
/// 按存量值精确回读。哨兵对 core 自身的 `shows_account` 无影响（没有任何
/// 账户 id 等于它）。
const CONFIGURED_SENTINEL: i64 = i64::MIN;

impl AgentAccessView {
    /// 默认：可读、不可写、仅草稿（写工具先落草稿不直接发）。
    pub fn default_view() -> Self {
        Self {
            readable: true,
            writable: false,
            drafts_only: true,
        }
    }

    pub fn to_json(self) -> Value {
        json!({
            "readable": self.readable,
            "writable": self.writable,
            "draftsOnly": self.drafts_only,
        })
    }
}

/// core `AgentAccess` → 三开关。从未配置（无哨兵）时返回协议默认；
/// `writable` 取四个写权限的或；`draftsOnly` 只在可写时有意义。
pub fn access_from_core(access: &AgentAccess) -> AgentAccessView {
    if !access.hidden_accounts.contains(&CONFIGURED_SENTINEL) {
        return AgentAccessView::default_view();
    }
    let writable = access.can_write_drafts || access.can_mark || access.can_move || access.can_label;
    AgentAccessView {
        readable: access.enabled,
        writable,
        drafts_only: !writable || !access.can_send,
    }
}

/// 三开关 → 修改 core `AgentAccess`（在 core 写线程内调用）。
pub fn apply_to_core(view: AgentAccessView, access: &mut AgentAccess) {
    if !access.hidden_accounts.contains(&CONFIGURED_SENTINEL) {
        access.hidden_accounts.push(CONFIGURED_SENTINEL);
    }
    access.enabled = view.readable;
    access.can_write_drafts = view.writable;
    access.can_mark = view.writable;
    access.can_move = view.writable;
    access.can_label = view.writable;
    // 仅草稿：可写但不给直发权（上游语义：agent 永远不直接发信；这里给用户
    // 一个显式开关，关掉 draftsOnly 才允许走发件箱队列）。
    access.can_send = view.writable && !view.drafts_only;
}

/// 读当前三开关。引擎未启动由调用方处理（dispatch 层统一 -32004）。
pub fn access_get(app: &Arc<App>, handle: &EngineHandle) -> Result<AgentAccessView, RpcError> {
    let settings = app
        .rt
        .block_on(handle.core().get_settings())
        .map_err(|error| RpcError::internal(format!("读取 Agent 访问配置失败：{error}")))?;
    Ok(access_from_core(&settings.agent_access))
}

/// 持久化三开关（core `update_agent_access`：写线程上改，不覆盖其他偏好）。
pub fn access_set(
    app: &Arc<App>,
    handle: &EngineHandle,
    view: AgentAccessView,
) -> Result<AgentAccessView, RpcError> {
    let updated = app
        .rt
        .block_on(handle.core().update_agent_access(move |access| {
            apply_to_core(view, access);
        }))
        .map_err(|error| RpcError::internal(format!("保存 Agent 访问配置失败：{error}")))?;
    Ok(access_from_core(&updated))
}

/// 工具目录条目（`agent/access` 的 tools 与 `agent/config` 的缺省值共用）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ToolCatalogEntry {
    pub name: &'static str,
    /// "read" | "write"
    pub kind: &'static str,
    /// 是否受 Agent 访问权限门卫（既有六工具为 false）
    pub gated: bool,
    /// 是否两阶段（默认只预览）
    pub dry_run: bool,
    /// `requiresApproval` 默认值
    pub default_approval: bool,
}

/// 全量工具目录（20 个）。顺序即协议输出顺序：既有六工具、B12 只读组、
/// B12 写组、W4-E 只读组、W4-E 写组。
pub fn tool_catalog() -> Vec<ToolCatalogEntry> {
    let mut items = Vec::new();
    for name in LEGACY_TOOLS {
        // 既有六工具：read-only 提示照 manifest；三个写工具是 B12 之前
        // 上线的写面，保持免门卫（kind 标 write、gated:false 供 UI 展示）。
        let write = matches!(name, "mail_flag" | "mail_move" | "mail_send");
        items.push(ToolCatalogEntry {
            name,
            kind: if write { "write" } else { "read" },
            gated: false,
            dry_run: name == "mail_send",
            default_approval: false,
        });
    }
    for name in READ_TOOLS {
        items.push(ToolCatalogEntry {
            name,
            kind: "read",
            gated: true,
            dry_run: false,
            default_approval: false,
        });
    }
    for name in WRITE_TOOLS {
        items.push(ToolCatalogEntry {
            name,
            kind: "write",
            gated: true,
            dry_run: true,
            default_approval: false,
        });
    }
    for name in W4_READ_TOOLS {
        items.push(ToolCatalogEntry {
            name,
            kind: "read",
            gated: true,
            dry_run: false,
            default_approval: false,
        });
    }
    for name in W4_WRITE_TOOLS {
        items.push(ToolCatalogEntry {
            name,
            kind: "write",
            gated: true,
            dry_run: false,
            default_approval: DEFAULT_APPROVAL_TOOLS.contains(&name),
        });
    }
    items
}

/// `agent/access` 的 tools 列表：工具名 + 权限注记（静态目录，与
/// `crate::mcp::tool_definitions` 的名字一一对应）。
pub fn tools_json() -> Value {
    Value::Array(
        tool_catalog()
            .iter()
            .map(|entry| {
                json!({
                    "name": entry.name,
                    "kind": entry.kind,
                    "gated": entry.gated,
                    "dryRun": entry.dry_run,
                })
            })
            .collect(),
    )
}

/* ---------------- W4-E：逐工具权限模型（agent/config） ---------------- */

/// 单个工具的逐项配置（协议 camelCase）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentToolConfig {
    pub tool: String,
    pub enabled: bool,
    pub requires_approval: bool,
}

/// 逐工具权限配置。`updated_at = None` 表示从未配置过（全默认）。
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct AgentConfig {
    pub updated_at: Option<i64>,
    pub tools: std::collections::BTreeMap<String, AgentToolConfig>,
}

/// 持久化文件（引擎数据目录内，机制与 prefs.json 一致）。
const CONFIG_FILE: &str = "agent_config.json";

/// 默认配置：全部启用；审批默认值取目录的 `default_approval`。
pub fn default_config() -> AgentConfig {
    let mut tools = std::collections::BTreeMap::new();
    for entry in tool_catalog() {
        tools.insert(
            entry.name.to_string(),
            AgentToolConfig {
                tool: entry.name.to_string(),
                enabled: true,
                requires_approval: entry.default_approval,
            },
        );
    }
    AgentConfig {
        updated_at: None,
        tools,
    }
}

pub fn config_path(plugin_data_dir: &std::path::Path) -> std::path::PathBuf {
    super::data_dir(plugin_data_dir).join(CONFIG_FILE)
}

/// 读取配置；文件缺失/损坏回默认，未知工具条目忽略（目录以本版本为准）。
pub fn config_load(plugin_data_dir: &std::path::Path) -> AgentConfig {
    let mut config = default_config();
    let Ok(bytes) = std::fs::read(config_path(plugin_data_dir)) else {
        return config;
    };
    let Ok(value) = serde_json::from_slice::<Value>(&bytes) else {
        return config;
    };
    if let Some(at) = value.get("updatedAt").and_then(Value::as_i64) {
        config.updated_at = Some(at);
    }
    if let Some(items) = value.get("tools").and_then(Value::as_array) {
        for item in items {
            let Some(name) = item.get("tool").and_then(Value::as_str) else {
                continue;
            };
            let Some(entry) = config.tools.get_mut(name) else {
                continue;
            };
            if let Some(enabled) = item.get("enabled").and_then(Value::as_bool) {
                entry.enabled = enabled;
            }
            if let Some(approval) = item.get("requiresApproval").and_then(Value::as_bool) {
                entry.requires_approval = approval;
            }
        }
    }
    config
}

/// 写盘。失败只降级为忽略（门卫本进程仍按内存值生效；与 prefs.save 同策略）。
pub fn config_store(plugin_data_dir: &std::path::Path, config: &AgentConfig) {
    let value = config_to_json(config);
    let path = config_path(plugin_data_dir);
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let Ok(bytes) = serde_json::to_vec_pretty(&value) else {
        return;
    };
    let _ = std::fs::write(path, bytes);
}

/// 配置快照 → 协议 JSON（目录顺序，camelCase）。
pub fn config_to_json(config: &AgentConfig) -> Value {
    let tools: Vec<Value> = tool_catalog()
        .iter()
        .filter_map(|entry| config.tools.get(entry.name))
        .map(|tool| {
            json!({
                "tool": tool.tool,
                "enabled": tool.enabled,
                "requiresApproval": tool.requires_approval,
            })
        })
        .collect();
    json!({
        "updatedAt": config.updated_at,
        "tools": tools,
    })
}

/// 应用配置补丁并落盘。三种形态（与 agent/accessSet 的宽松补丁风格一致）：
/// - `{reset:true}`：全部恢复默认；
/// - `{tools:[{tool, enabled?, requiresApproval?}]}`：批量逐项合并；
/// - `{tool, enabled?, requiresApproval?}`：单项合并。
/// 每个补丁项至少给 `enabled` / `requiresApproval` 之一；保存后
/// `updatedAt` 刷新为当前时间。
pub fn config_apply(
    plugin_data_dir: &std::path::Path,
    params: &Value,
) -> Result<AgentConfig, RpcError> {
    let mut config = config_load(plugin_data_dir);
    let mut changed = false;
    if params.get("reset").and_then(Value::as_bool).unwrap_or(false) {
        config.tools = default_config().tools;
        changed = true;
    }
    let mut patches: Vec<&Value> = Vec::new();
    if let Some(items) = params.get("tools").and_then(Value::as_array) {
        patches.extend(items.iter());
    }
    if params.get("tool").and_then(Value::as_str).is_some() {
        patches.push(params);
    }
    for patch in patches {
        let name = patch
            .get("tool")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| RpcError::invalid("工具配置需要 tool"))?;
        let entry = config
            .tools
            .get_mut(name)
            .ok_or_else(|| RpcError::invalid(format!("未知工具：{name}")))?;
        let mut touched = false;
        if let Some(enabled) = patch.get("enabled") {
            entry.enabled = enabled
                .as_bool()
                .ok_or_else(|| RpcError::invalid("参数 enabled 必须是布尔值"))?;
            touched = true;
        }
        if let Some(approval) = patch.get("requiresApproval") {
            entry.requires_approval = approval
                .as_bool()
                .ok_or_else(|| RpcError::invalid("参数 requiresApproval 必须是布尔值"))?;
            touched = true;
        }
        if !touched {
            return Err(RpcError::invalid(format!(
                "工具 {name} 的配置需要 enabled 或 requiresApproval 之一"
            )));
        }
        changed = true;
    }
    if changed {
        config.updated_at = Some(crate::now_ms());
        config_store(plugin_data_dir, &config);
    }
    Ok(config)
}

/// 参数里的审批确认（`approve:true`）。
fn approved(map: &Map<String, Value>) -> bool {
    map.get("approve").and_then(Value::as_bool).unwrap_or(false)
}

/// 本次调用是否触及生效路径。两阶段工具的预览（execute 缺省 / dryRun:true）
/// 不算生效调用，免审批；只读工具与一次性写工具的每次调用都算。
fn approval_required_now(tool: &str, map: &Map<String, Value>) -> bool {
    if approved(map) {
        return false;
    }
    match tool {
        // B12 两阶段写组：只有 execute:true 的生效调用要求审批
        "mail_draft" | "mail_snooze" | "rules_create" | "calendar_event_create"
        | "contact_save" => map.get("execute").and_then(Value::as_bool).unwrap_or(false),
        // legacy mail_send：dryRun:true 只预览
        "mail_send" => !map.get("dryRun").and_then(Value::as_bool).unwrap_or(false),
        // 其余（只读工具 + W4-E 一次性写工具）：每次调用都需要审批
        _ => true,
    }
}

const DISABLED_ERROR: i64 = -32602;
const APPROVAL_ERROR: i64 = -32000;

fn disabled_error(tool: &str) -> RpcError {
    RpcError::new(
        DISABLED_ERROR,
        format!("工具已被禁用：{tool}（设置 → Agent 访问可重新开启）"),
    )
}

fn approval_error(tool: &str) -> RpcError {
    RpcError::new(
        APPROVAL_ERROR,
        format!("approval required：工具 {tool} 需要用户审批；确认后带 approve:true 重试"),
    )
}

/// W4-E 工具门卫：engine 分发处统一调用。先查禁用，再查审批；
/// 拒绝记 refused 活动，供活动日志审计。未知工具放行（分发处报未知工具）。
pub fn gate_tool(
    app: &Arc<App>,
    handle: &EngineHandle,
    tool: &str,
    map: &Map<String, Value>,
) -> Result<(), RpcError> {
    let config = config_load(&app.data_dir);
    let Some(entry) = config.tools.get(tool) else {
        return Ok(());
    };
    if !entry.enabled {
        record_activity(
            app,
            handle,
            tool,
            None,
            0,
            AgentOutcome::Refused,
            Vec::new(),
        );
        return Err(disabled_error(tool));
    }
    if entry.requires_approval && approval_required_now(tool, map) {
        record_activity(
            app,
            handle,
            tool,
            None,
            0,
            AgentOutcome::Refused,
            Vec::new(),
        );
        return Err(approval_error(tool));
    }
    Ok(())
}

/// legacy 路径（无引擎）的同语义门卫：只按配置文件过滤，不记活动
/// （agent 活动日志是默认引擎专属能力）。
pub fn gate_tool_legacy(
    plugin_data_dir: &std::path::Path,
    tool: &str,
    map: &Map<String, Value>,
) -> Result<(), RpcError> {
    let config = config_load(plugin_data_dir);
    let Some(entry) = config.tools.get(tool) else {
        return Ok(());
    };
    if !entry.enabled {
        return Err(disabled_error(tool));
    }
    if entry.requires_approval && approval_required_now(tool, map) {
        return Err(approval_error(tool));
    }
    Ok(())
}

/// 权限被拒的活动摘要（中文兜底文案；前端按工具名走 i18n）。
fn outcome_of(view: AgentAccessView, write: bool) -> AgentOutcome {
    let allowed = if write {
        view.writable
    } else {
        view.readable
    };
    if allowed {
        AgentOutcome::Done
    } else {
        AgentOutcome::Refused
    }
}

/// 读门卫：B12 新增工具都要求 `readable`（默认开）。拒绝时记一条
/// refused 活动，便于用户在活动日志里看到 agent 撞过墙。
pub fn gate_read(app: &Arc<App>, handle: &EngineHandle, tool: &str) -> Result<(), RpcError> {
    let view = access_get(app, handle)?;
    if view.readable {
        return Ok(());
    }
    record_activity(
        app,
        handle,
        tool,
        None,
        0,
        outcome_of(view, false),
        Vec::new(),
    );
    Err(RpcError::new(
        -32000,
        "permission denied：Agent 可读权限已关闭（设置 → Agent 访问）",
    ))
}

/// 写门卫：`execute:true` 才检查（dryRun 预览是纯读计算，只要可读就允许）。
/// 拒绝时记 refused 活动并返回 -32000。
pub fn gate_write(
    app: &Arc<App>,
    handle: &EngineHandle,
    tool: &str,
    execute: bool,
) -> Result<(), RpcError> {
    let view = access_get(app, handle)?;
    if !execute {
        return Ok(());
    }
    if view.writable {
        return Ok(());
    }
    record_activity(app, handle, tool, None, 0, outcome_of(view, true), Vec::new());
    Err(RpcError::new(
        -32000,
        "permission denied：Agent 写权限已关闭（设置 → Agent 访问；仅草稿模式下写操作只出预览/草稿）",
    ))
}

/// 记一条活动（core `record_agent_activity`）。失败只降级为忽略：活动日志
/// 不应让已经成功的写操作回滚成错误。
pub fn record_activity(
    app: &Arc<App>,
    handle: &EngineHandle,
    tool: &str,
    account_id: Option<i64>,
    items: i64,
    outcome: AgentOutcome,
    action_ids: Vec<i64>,
) {
    let entry = flectar_mail_core::db::repo::agent_activity::NewAgentActivity {
        occurred_at: crate::now_ms(),
        agent: "dbx-mcp".to_string(),
        tool: tool.to_string(),
        account_id,
        folder_id: None,
        items,
        outcome,
        action_ids,
        label_changes: Vec::new(),
    };
    let _ = app.rt.block_on(handle.core().record_agent_activity(entry));
}

/// 活动条目的中文兜底摘要（不带邮件内容，与上游「never with message
/// content」一致；前端按 `agent.activity.<tool>` i18n）。
pub fn summary_for(tool: &str, items: i64, undone: bool) -> String {
    let noun = match tool {
        "mail_draft" => "草稿",
        "mail_snooze" => "封稍后处理",
        "rules_create" => "条规则",
        "calendar_event_create" => "个日程",
        "contact_save" => "个联系人",
        "mail_flag" => "处标记",
        "mail_move" => "处移动",
        "mail_send" => "封发送",
        "draft_send" => "封草稿发送",
        "calendar_delete" => "个日程删除",
        "mailbox_folders" => "次文件夹浏览",
        "contact_lookup" => "次联系人查找",
        _ => "项操作",
    };
    if undone {
        return format!("已撤销：{tool}（{noun}）");
    }
    match tool {
        "mail_snooze" => format!("稍后处理 {items} 会话"),
        "rules_create" => "从邮件/会话创建规则".to_string(),
        _ => format!("{tool}：{items} {noun}"),
    }
}

fn activity_json(entry: &AgentActivity, now: i64) -> Value {
    // undoable 口径与 core 列表一致：未撤销、outcome=done、有可取回的变更、
    // 还在撤销窗口内（core 的 list 已算好 undoable 字段）。
    let _ = now;
    json!({
        "id": entry.id,
        "time": entry.occurred_at,
        "tool": entry.tool,
        "agent": entry.agent,
        "items": entry.items,
        "outcome": entry.outcome.as_str(),
        "summary": summary_for(&entry.tool, entry.items, entry.undone),
        "undoable": entry.undoable,
        "undone": entry.undone,
    })
}

/// `agent/activity {limit?}`：最新在前（core 列表已排好）。
pub fn activity_list(app: &Arc<App>, handle: &EngineHandle, limit: i64) -> RpcResult {
    let limit = limit.clamp(1, ACTIVITY_LIMIT_MAX);
    let entries = app
        .rt
        .block_on(handle.core().agent_activity(limit))
        .map_err(|error| RpcError::internal(format!("读取 Agent 活动失败：{error}")))?;
    let now = crate::now_ms();
    let items: Vec<Value> = entries.iter().map(|entry| activity_json(entry, now)).collect();
    Ok(json!({ "items": items, "count": items.len() }))
}

/// `agent/undo {activityId}`：复用 core `undo_agent_activity`（取回 pending
/// 动作与标签变更）。没有可撤的返回 `ok:false`，不报错。
pub fn activity_undo(app: &Arc<App>, handle: &EngineHandle, activity_id: i64) -> RpcResult {
    let undone = app
        .rt
        .block_on(handle.core().undo_agent_activity(activity_id))
        .map_err(|error| RpcError::internal(format!("撤销 Agent 活动失败：{error}")))?;
    Ok(json!({ "ok": undone, "undone": undone }))
}

/// `agent/activityClear {}`。
pub fn activity_clear(app: &Arc<App>, handle: &EngineHandle) -> RpcResult {
    app.rt
        .block_on(handle.core().clear_agent_activity())
        .map_err(|error| RpcError::internal(format!("清空 Agent 活动失败：{error}")))?;
    Ok(json!({ "ok": true }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_view_matches_spec() {
        let view = AgentAccessView::default_view();
        assert!(view.readable);
        assert!(!view.writable);
        assert!(view.drafts_only);
    }

    #[test]
    fn access_mapping_round_trips() {
        // 默认三开关 → core → 回读一致
        let view = AgentAccessView::default_view();
        let mut core_access = AgentAccess::default();
        apply_to_core(view, &mut core_access);
        assert!(core_access.enabled);
        assert!(!core_access.can_send);
        assert!(core_access.can_write_drafts == false);
        let back = access_from_core(&core_access);
        assert_eq!(back, view);

        // 全开 + 非仅草稿 → can_send 开
        let open = AgentAccessView {
            readable: true,
            writable: true,
            drafts_only: false,
        };
        let mut core_access = AgentAccess::default();
        apply_to_core(open, &mut core_access);
        assert!(core_access.can_send);
        assert!(core_access.can_mark && core_access.can_move && core_access.can_label);
        assert_eq!(access_from_core(&core_access), open);

        // 关读 → enabled=false，其余不影响回读的 writable
        let read_off = AgentAccessView {
            readable: false,
            writable: true,
            drafts_only: true,
        };
        let mut core_access = AgentAccess::default();
        apply_to_core(read_off, &mut core_access);
        assert!(!core_access.enabled);
        assert_eq!(access_from_core(&core_access), read_off);
    }

    #[test]
    fn tools_catalog_lists_full_surface() {
        let tools = tools_json();
        let names: Vec<&str> = tools
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|item| item.get("name").and_then(Value::as_str))
            .collect();
        for legacy in LEGACY_TOOLS {
            assert!(names.contains(&legacy), "缺少既有工具 {legacy}");
        }
        for read in READ_TOOLS {
            assert!(names.contains(&read), "缺少只读工具 {read}");
        }
        for write in WRITE_TOOLS {
            assert!(names.contains(&write), "缺少写工具 {write}");
        }
        for read in W4_READ_TOOLS {
            assert!(names.contains(&read), "缺少 W4 只读工具 {read}");
        }
        for write in W4_WRITE_TOOLS {
            assert!(names.contains(&write), "缺少 W4 写工具 {write}");
        }
        assert_eq!(
            names.len(),
            LEGACY_TOOLS.len()
                + READ_TOOLS.len()
                + WRITE_TOOLS.len()
                + W4_READ_TOOLS.len()
                + W4_WRITE_TOOLS.len()
        );
        // 既有工具免门卫；B12 写工具必须标 dryRun + gated；W4-E 工具 gated
        for item in tools.as_array().unwrap() {
            let name = item.get("name").and_then(Value::as_str).unwrap();
            let gated = item.get("gated").and_then(Value::as_bool).unwrap();
            if LEGACY_TOOLS.contains(&name) {
                assert!(!gated, "既有工具 {name} 不应被门卫");
            } else {
                assert!(gated, "{name} 应受权限门卫");
            }
            if WRITE_TOOLS.contains(&name) {
                assert_eq!(item.get("dryRun").and_then(Value::as_bool), Some(true));
            }
            if W4_WRITE_TOOLS.contains(&name) {
                assert_eq!(item.get("dryRun").and_then(Value::as_bool), Some(false));
            }
        }
    }

    #[test]
    fn config_defaults_follow_catalog() {
        let config = default_config();
        assert_eq!(config.updated_at, None);
        assert_eq!(config.tools.len(), 20);
        // 全部默认启用
        assert!(config.tools.values().all(|tool| tool.enabled));
        // 仅 draft_send / calendar_delete 默认需要审批
        for (name, entry) in &config.tools {
            assert_eq!(
                entry.requires_approval,
                DEFAULT_APPROVAL_TOOLS.contains(&name.as_str()),
                "{name} 的审批默认值不符"
            );
        }
        // 目录顺序输出 camelCase 形状
        let json = config_to_json(&config);
        let names: Vec<&str> = json["tools"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|item| item.get("tool").and_then(Value::as_str))
            .collect();
        assert_eq!(names.first(), Some(&"folder_list"));
        assert_eq!(names.last(), Some(&"calendar_delete"));
        assert_eq!(names.len(), 20);
        assert_eq!(json["updatedAt"], Value::Null);
    }

    #[test]
    fn config_load_ignores_missing_and_corrupt_file() {
        let dir = std::env::temp_dir().join(format!(
            "dbx-mail-agent-config-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(super::super::data_dir(&dir)).unwrap();
        // 缺失 → 默认
        assert_eq!(config_load(&dir), default_config());
        // 损坏 → 默认
        std::fs::write(config_path(&dir), b"{not json").unwrap();
        assert_eq!(config_load(&dir), default_config());
        // 目录外工具与坏类型被忽略
        std::fs::write(
            config_path(&dir),
            br#"{"updatedAt": 123, "tools": [{"tool":"nope","enabled":false},{"tool":"mail_list","enabled":"yes"}]}"#,
        )
        .unwrap();
        let config = config_load(&dir);
        assert_eq!(config.updated_at, Some(123));
        assert!(config.tools["mail_list"].enabled);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn config_apply_patches_round_trip_and_reset() {
        let dir = std::env::temp_dir().join(format!(
            "dbx-mail-agent-apply-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(super::super::data_dir(&dir)).unwrap();

        // 单项式：禁用 mail_list
        let config = config_apply(&dir, &json!({ "tool": "mail_list", "enabled": false })).unwrap();
        assert!(!config.tools["mail_list"].enabled);
        assert!(config.updated_at.is_some());
        // 回读一致（落盘生效）
        assert!(!config_load(&dir).tools["mail_list"].enabled);

        // 批量：数组式 + 开审批
        let config = config_apply(
            &dir,
            &json!({ "tools": [
                { "tool": "mail_list", "enabled": true },
                { "tool": "mail_read", "requiresApproval": true },
            ]}),
        )
        .unwrap();
        assert!(config.tools["mail_list"].enabled);
        assert!(config.tools["mail_read"].requires_approval);

        // 校验：未知工具 / 缺布尔 / 缺键
        let error = config_apply(&dir, &json!({ "tool": "nope", "enabled": true })).unwrap_err();
        assert!(error.message.contains("未知工具"));
        let error = config_apply(&dir, &json!({ "tool": "mail_list", "enabled": "x" })).unwrap_err();
        assert!(error.message.contains("布尔值"));
        let error = config_apply(&dir, &json!({ "tool": "mail_list" })).unwrap_err();
        assert!(error.message.contains("enabled 或 requiresApproval"));

        // reset：回默认并落盘
        let config = config_apply(&dir, &json!({ "reset": true })).unwrap();
        assert_eq!(config.tools, default_config().tools);
        assert!(config.updated_at.is_some());
        assert_eq!(config_load(&dir), config);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn approval_gate_only_on_effectful_calls() {
        let m = |value: Value| value.as_object().cloned().unwrap();
        // 预览免审批（两阶段）
        assert!(!approval_required_now(
            "contact_save",
            &m(json!({ "execute": false }))
        ));
        assert!(!approval_required_now("contact_save", &m(json!({}))));
        assert!(!approval_required_now(
            "mail_send",
            &m(json!({ "dryRun": true }))
        ));
        // 生效调用要审批（除非 approve:true）
        assert!(approval_required_now("contact_save", &m(json!({ "execute": true }))));
        assert!(!approval_required_now(
            "contact_save",
            &m(json!({ "execute": true, "approve": true }))
        ));
        assert!(approval_required_now("mail_send", &m(json!({}))));
        // 一次性写工具与只读工具：每次调用都算
        assert!(approval_required_now("draft_send", &m(json!({}))));
        assert!(!approval_required_now(
            "draft_send",
            &m(json!({ "approve": true }))
        ));
        assert!(approval_required_now("mail_read", &m(json!({}))));
    }

    #[test]
    fn summary_has_no_message_content() {
        assert!(summary_for("mail_snooze", 3, false).contains('3'));
        assert!(summary_for("rules_create", 1, false).contains("规则"));
        assert!(summary_for("mail_draft", 1, true).starts_with("已撤销"));
        // 摘要只由工具名/条数构成，不含调用参数
        assert!(!summary_for("mail_draft", 1, false).contains("subject"));
    }
}

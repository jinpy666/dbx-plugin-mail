//! flectar 引擎的 Microsoft OAuth 桥。
//!
//! 目标项目的授权流（`Core::start_oauth` / `reauth_account`）由 core 自己
//! 完成：本地回环监听、PKCE、token 交换、账户落库都在 core 里。插件只负责
//! 三件事：
//!
//! 1. 把 core 生成的授权 URL 交给前端（`open_url` 回调 → 一次 RPC 应答）；
//! 2. 记录后台任务的结果，供 `account/oauthStatus` 轮询；
//! 3. 授权成功后的 `account/add` 不再建号，直接把 core 已经建好的账户按
//!    v1 形状返回——上游的行为是「授权即建号」。
//!
//! 与旧实现的差异（有意为之，跟随上游）：只支持公共客户端 + PKCE，
//! `clientSecret` 不再使用；租户固定为 `common`（上游的注册方式）。

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use flectar_mail_core::models::Provider;
use serde_json::{json, Value};

use super::{convert, EngineHandle};
use crate::{param_int, param_str, App, RpcError, RpcResult};

/// 等 core 生成授权 URL 的上限（正常是毫秒级；超时说明授权没起来）。
const URL_WAIT: Duration = Duration::from_secs(15);
/// 授权任务在内存里保留的时长，超过就回收（与 core 的回调等待一致，15 分钟）。
const JOB_TTL: Duration = Duration::from_secs(15 * 60);

/// 一次后台授权任务。
pub struct OAuthJob {
    pub started: Instant,
    /// `None` = 还在等浏览器；`Some(Ok(accountId))` = 成功；`Some(Err)` = 失败。
    pub result: Arc<Mutex<Option<Result<i64, String>>>>,
    task: tokio::task::JoinHandle<()>,
}

impl OAuthJob {
    fn outcome(&self) -> Option<Result<i64, String>> {
        self.result
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clone()
    }
}

/// 轮询 token。只在本进程内使用，不参与任何服务器校验。
fn new_state() -> String {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_nanos())
        .unwrap_or(0);
    format!(
        "{:x}-{:x}-{:x}",
        std::process::id(),
        nanos,
        SEQ.fetch_add(1, Ordering::Relaxed)
    )
}

fn core_error(context: &str, error: flectar_mail_core::error::CoreError) -> RpcError {
    RpcError::internal(format!("{context}：{error}"))
}

/// 清理超时任务（空闲时也会被 begin/status 顺手调用）。
fn prune(app: &App) {
    let mut jobs = app
        .engine_oauth
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    jobs.retain(|_, job| {
        let keep = job.started.elapsed() < JOB_TTL;
        if !keep {
            job.task.abort();
        }
        keep
    });
}

fn job_outcome(app: &App, state: &str) -> Option<Option<Result<i64, String>>> {
    let jobs = app
        .engine_oauth
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    jobs.get(state).map(OAuthJob::outcome)
}

/// `account/oauthBegin`：启动 core 的授权流，返回浏览器授权 URL。
pub fn begin(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    // 重新授权：core 用账户里已保存的注册信息，不需要再传 client id。
    let account_id = param_int(params, "accountId", 0);
    let client_id = param_str(params, "clientId").trim().to_string();
    if account_id <= 0 && client_id.is_empty() {
        return Err(RpcError::invalid("请填写 Azure 应用的 Client ID"));
    }

    let core = handle.core();
    if !client_id.is_empty() {
        // 上游只支持公共客户端（PKCE），secret 被 core 主动清空。
        app.rt
            .block_on(core.set_oauth_apps(None, Some(client_id)))
            .map_err(|error| RpcError::invalid(format!("保存 OAuth 应用配置失败：{error}")))?;
    }
    prune(app);

    let state = new_state();
    let result: Arc<Mutex<Option<Result<i64, String>>>> = Arc::new(Mutex::new(None));
    let slot = result.clone();
    let (tx, rx) = std::sync::mpsc::channel::<String>();
    let core_task = core.clone();
    let task = app.rt.spawn(async move {
        let open = move |url: String| {
            tx.send(url)
                .map_err(|_| "插件已关闭，授权窗口不可用".to_string())
        };
        let outcome = if account_id > 0 {
            core_task.reauth_account(account_id, open).await
        } else {
            core_task.start_oauth(Provider::Microsoft, open).await
        };
        let value = outcome
            .map(|account| account.id)
            .map_err(|error| error.to_string());
        *slot.lock().unwrap_or_else(|error| error.into_inner()) = Some(value);
    });

    // core 先建好回环监听再调用 open_url，所以这里要么很快拿到 URL，要么
    // 任务已经失败（例如没有可用的 client id）。
    let url = match wait_for_url(&rx, &task, &result) {
        Ok(url) => url,
        Err(error) => {
            task.abort();
            return Err(error);
        }
    };

    {
        let mut jobs = app
            .engine_oauth
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        jobs.insert(
            state.clone(),
            OAuthJob {
                started: Instant::now(),
                result,
                task,
            },
        );
    }
    // UI 的轮询超时是 5 分钟，core 的回调等待是 15 分钟；这里给出 core 的值。
    Ok(json!({ "authorizeUrl": url, "state": state, "expiresIn": 900 }))
}

/// 等 core 把授权 URL 交出来；任务提前结束（失败）时立刻返回错误，不空等。
fn wait_for_url(
    rx: &std::sync::mpsc::Receiver<String>,
    task: &tokio::task::JoinHandle<()>,
    result: &Arc<Mutex<Option<Result<i64, String>>>>,
) -> Result<String, RpcError> {
    let deadline = Instant::now() + URL_WAIT;
    loop {
        match rx.try_recv() {
            Ok(url) => return Ok(url),
            Err(std::sync::mpsc::TryRecvError::Disconnected) => {
                return Err(RpcError::internal(
                    take_failure(result).unwrap_or_else(|| "Microsoft 授权未能启动".into()),
                ));
            }
            Err(std::sync::mpsc::TryRecvError::Empty) => {}
        }
        if task.is_finished() {
            return Err(RpcError::internal(
                take_failure(result).unwrap_or_else(|| "Microsoft 授权未能启动".into()),
            ));
        }
        if Instant::now() >= deadline {
            return Err(RpcError::internal("等待 Microsoft 授权页超时"));
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

fn take_failure(result: &Arc<Mutex<Option<Result<i64, String>>>>) -> Option<String> {
    match result
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .as_ref()
    {
        Some(Err(error)) => Some(error.clone()),
        _ => None,
    }
}

/// `account/oauthStatus`：前端轮询授权结果。形状与 v1 一致
/// （`pending` / `done` / `failed` / `expired`）。
pub fn status(app: &Arc<App>, params: &Value) -> RpcResult {
    let state = param_str(params, "state");
    if state.trim().is_empty() {
        return Err(RpcError::invalid("缺少授权 state"));
    }
    prune(app);
    let Some(outcome) = job_outcome(app, state.trim()) else {
        return Ok(json!({ "status": "expired" }));
    };
    match outcome {
        None => Ok(json!({ "status": "pending" })),
        Some(Ok(account_id)) => Ok(json!({ "status": "done", "accountId": account_id })),
        Some(Err(error)) => Ok(json!({ "status": "failed", "error": error })),
    }
}

/// `account/oauthCancel`：中止后台任务并唤醒 core 的回调等待。
pub fn cancel(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let state = param_str(params, "state").trim().to_string();
    if state.is_empty() {
        return Err(RpcError::invalid("缺少授权 state"));
    }
    let job = {
        let mut jobs = app
            .engine_oauth
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        jobs.remove(&state)
    };
    if let Some(job) = job {
        job.task.abort();
        handle.core().cancel_oauth();
    }
    Ok(json!({ "ok": true }))
}

/// `account/add` 携带 `oauthState`：上游在授权成功时已经建好账户，这里只把
/// 它按 v1 形状返回，绝不再建一个重复账户。
pub fn account_from_state(app: &Arc<App>, handle: &EngineHandle, state: &str) -> RpcResult {
    let Some(outcome) = job_outcome(app, state) else {
        return Err(RpcError::internal("授权状态已失效，请重新授权"));
    };
    let account_id = match outcome {
        Some(Ok(account_id)) => account_id,
        Some(Err(error)) => return Err(RpcError::internal(error)),
        None => return Err(RpcError::internal("授权尚未完成")),
    };

    let core = handle.core();
    let (accounts, configs, settings) = app.rt.block_on(async {
        let accounts = core
            .list_accounts()
            .await
            .map_err(|error| core_error("读取账户失败", error))?;
        let configs = core.list_account_configs().await.unwrap_or_default();
        let settings = core.get_settings().await.unwrap_or_default();
        Ok::<_, RpcError>((accounts, configs, settings))
    })?;
    let account = accounts
        .iter()
        .find(|account| account.id == account_id)
        .ok_or_else(|| RpcError::internal("授权成功但账户不存在"))?;
    let config = configs.iter().find(|config| config.id == account.id);
    let extras = convert::account_extras(&settings, account.id);
    let mut converted = convert::account_full(account, config, &extras);
    super::hostconn::decorate(app, &mut converted);
    // 与 `account/add` 的返回形状一致（前端读 `result.account`）。
    Ok(json!({
        "account": serde_json::to_value(converted).unwrap_or(Value::Null),
        "vault": app.secrets.backend(),
        "warnings": Vec::<String>::new(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn state_is_unique_and_nonempty() {
        let a = new_state();
        let b = new_state();
        assert!(!a.is_empty());
        assert_ne!(a, b);
    }

    #[test]
    fn job_outcome_clones_the_terminal_state() {
        let slot: Arc<Mutex<Option<Result<i64, String>>>> = Arc::new(Mutex::new(None));
        let job = OAuthJob {
            started: Instant::now(),
            result: slot.clone(),
            task: tokio::runtime::Builder::new_current_thread()
                .build()
                .unwrap()
                .spawn(async {}),
        };
        assert!(job.outcome().is_none());
        *slot.lock().unwrap() = Some(Ok(7));
        assert_eq!(job.outcome(), Some(Ok(7)));
        *slot.lock().unwrap() = Some(Err("boom".into()));
        assert_eq!(job.outcome(), Some(Err("boom".into())));
    }
}

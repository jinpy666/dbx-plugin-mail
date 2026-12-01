//! The sync worker of a Microsoft Graph application account: folder list,
//! per-folder delta sync, message downloads and the action queue. See
//! `graphmail` for the REST client and `actions` for what the user does to
//! mail (mark, move, delete, send).
//!
//! A cycle lists the folders, replays the user's queued actions so the server
//! shows what the user did, then follows each folder's change feed from the
//! link it left off at (see `round`). Graph has no push: the next cycle comes
//! when the account's check interval says, or when asked.

pub(crate) mod actions;
mod failures;
mod folders;
mod ingest;
pub mod plan;
mod round;
mod search_ops;

use super::engine::{
    PauseEnd, PriorityFetchCmd, SyncCmd, SyncCtx, caught_up, check_interval, note_limit,
    set_state, set_state_error, wait_for_turn, wait_out_pause,
};
use super::pacing;
use crate::db::repo;
use crate::error::{CoreError, Result};
use crate::events::{CoreEvent, SyncProgress};
use crate::graphmail::GraphMailApi;
use crate::models::{AccountConfig, AccountSettings, MailProtocol, now_ms, roles};
use std::time::Duration;
use tokio::sync::{mpsc, oneshot, watch};
use tokio::time::Instant;

type Waiter = oneshot::Sender<std::result::Result<(), String>>;

/// How soon the account tries again after a configuration error (a refused
/// secret, a missing permission): it takes someone to put right, so asking
/// often only fills the log. A check someone asks for still goes at once.
const CONFIGURATION_RETRY: Duration = Duration::from_secs(15 * 60);
/// The most slices of the action queue one wake-up replays before the rest
/// waits for the next.
const ACTION_SLICES: usize = 50;

/// Starts the account's tasks; same shape as `sync::gmail::spawn`.
pub(super) fn spawn(
    ctx: SyncCtx,
    config: AccountConfig,
    rx: mpsc::Receiver<SyncCmd>,
    body_rx: mpsc::Receiver<PriorityFetchCmd>,
    settings_rx: watch::Receiver<AccountSettings>,
) -> Vec<tokio::task::JoinHandle<()>> {
    debug_assert_eq!(config.mail_protocol, MailProtocol::Graph);
    let actor_ctx = ctx.clone();
    let actor_config = config.clone();
    vec![
        crate::net::timeouts::spawn(async move {
            run_actor(actor_ctx, actor_config, rx, settings_rx).await
        }),
        crate::net::timeouts::spawn(async move { run_reader(ctx, config, body_rx).await }),
    ]
}

/// Reads the commands that arrive while a cycle runs, so that the user's
/// actions go to the server without waiting for the cycle to end.
pub(super) struct Checkpoint<'a> {
    rx: &'a mut mpsc::Receiver<SyncCmd>,
    /// Checks asked for during the cycle. The next cycle answers them: it
    /// starts after they were asked for.
    late: Vec<Waiter>,
    /// A check was asked for during the cycle.
    again: bool,
    stop: bool,
    /// Queued actions ran since a round began, so that the server's mail
    /// may have moved since the round's feed passed it.
    acted: bool,
}

impl<'a> Checkpoint<'a> {
    fn new(rx: &'a mut mpsc::Receiver<SyncCmd>) -> Self {
        Self {
            rx,
            late: vec![],
            again: false,
            stop: false,
            acted: false,
        }
    }

    /// A round begins: what ran before it is in its feed.
    pub(super) fn forget_actions(&mut self) {
        self.acted = false;
    }

    /// Whether actions ran since the round began.
    pub(super) fn actions_ran(&self) -> bool {
        self.acted
    }

    /// Takes what was asked for meanwhile and replays queued actions if they
    /// were. Returns whether the cycle goes on (it doesn't once the worker
    /// was told to stop).
    pub(super) async fn serve(
        &mut self,
        ctx: &SyncCtx,
        config: &AccountConfig,
        api: &GraphMailApi,
    ) -> Result<bool> {
        let mut actions = false;
        while let Ok(command) = self.rx.try_recv() {
            match command {
                SyncCmd::Shutdown => self.stop = true,
                SyncCmd::SyncNow { complete } => {
                    self.late.extend(complete);
                    self.again = true;
                }
                SyncCmd::RunActions => actions = true,
                // Bodies are stored with each message; a read that was
                // missed goes through the reader.
                SyncCmd::FetchBody { .. } => {}
            }
        }
        if self.stop {
            return Ok(false);
        }
        if actions {
            self.acted = true;
            run_due_actions_leniently(ctx, config, api).await?;
        }
        Ok(true)
    }
}

/// Replays the account's queued actions, a slice at a time, for a bounded
/// number of slices. Returns whether more were still due.
async fn run_due_actions(
    ctx: &SyncCtx,
    config: &AccountConfig,
    api: &GraphMailApi,
) -> Result<bool> {
    for _ in 0..ACTION_SLICES {
        if !actions::execute_actions(ctx, config, api).await? {
            return Ok(false);
        }
    }
    Ok(true)
}

/// As [`run_due_actions`], but an action that fails doesn't end the cycle
/// that replays it: reading the mailbox goes on without it, and the action
/// is tried again by the queue's own schedule. Only what stops everything
/// the account asks of Graph does (a rate limit, a refused sign-in).
async fn run_due_actions_leniently(
    ctx: &SyncCtx,
    config: &AccountConfig,
    api: &GraphMailApi,
) -> Result<bool> {
    match run_due_actions(ctx, config, api).await {
        Err(error) if !matches!(
            plan::fault_of(&error),
            plan::Fault::Limited | plan::Fault::Configuration
        ) =>
        {
            tracing::warn!(account_id = config.id, %error, "replaying Graph actions failed; the sync goes on");
            Ok(false)
        }
        other => other,
    }
}

/// What one cycle did.
#[derive(Debug, Default)]
struct CycleReport {
    /// Messages that couldn't be stored; their folders run again.
    failed: usize,
    stopped: bool,
}

/// One pass over the mailbox: folders, actions, then each folder's feed.
async fn sync_cycle(
    ctx: &SyncCtx,
    config: &AccountConfig,
    api: &GraphMailApi,
    started: i64,
    live_since: i64,
    asked: bool,
    checkpoint: &mut Checkpoint<'_>,
) -> Result<CycleReport> {
    let account_id = config.id;
    emit_progress(ctx, account_id, "", "folders", 0, 0);
    let listed = folders::sync_folders(ctx, account_id, api).await?;
    // What the user did goes to the server before its state is read, so the
    // feed doesn't undo it. Done after the folders are known: an action may
    // file mail in one that was only just created.
    run_due_actions_leniently(ctx, config, api).await?;

    let mut report = CycleReport::default();
    // A folder that fails alone doesn't hold back the others; its error is
    // told at the end.
    let mut first_error: Option<CoreError> = None;
    let total = listed.len() as u64;
    for (index, folder) in listed.iter().enumerate() {
        if !checkpoint.serve(ctx, config, api).await? {
            report.stopped = true;
            return Ok(report);
        }
        emit_progress(ctx, account_id, &folder.path, "headers", index as u64, total);
        let outcome =
            match round::sync_folder(ctx, config, api, folder, live_since, asked, checkpoint)
                .await
            {
                Ok(outcome) => outcome,
                // Deleted since the listing: the next one says so.
                Err(CoreError::NotFound(_)) => continue,
                Err(error @ CoreError::Other(_)) => {
                    tracing::warn!(account_id, folder_id = folder.folder_id, %error, "a Graph folder could not be synced");
                    first_error.get_or_insert(error);
                    continue;
                }
                Err(error) => return Err(error),
            };
        report.failed += outcome.tally.failed;
        if outcome.stopped {
            report.stopped = true;
            return Ok(report);
        }
        if outcome.complete && folder.role == Some(roles::INBOX) {
            caught_up(ctx, account_id, started).await;
        }
    }
    match first_error {
        Some(error) => Err(error),
        None => Ok(report),
    }
}

fn emit_progress(
    ctx: &SyncCtx,
    account_id: i64,
    folder: &str,
    phase: &str,
    done: u64,
    total: u64,
) {
    ctx.bus.emit(CoreEvent::SyncProgress(SyncProgress {
        account_id,
        folder: folder.to_owned(),
        phase: phase.to_owned(),
        done,
        total,
    }));
}

fn answer(waiters: &mut Vec<Waiter>, result: std::result::Result<(), String>) {
    for waiter in waiters.drain(..) {
        let _ = waiter.send(result.clone());
    }
}

async fn run_actor(
    ctx: SyncCtx,
    mut config: AccountConfig,
    mut rx: mpsc::Receiver<SyncCmd>,
    mut settings_rx: watch::Receiver<AccountSettings>,
) {
    let account_id = config.id;
    let mut waiters: Vec<Waiter> = vec![];
    // Waits after failures other than the server asking to wait. Those the
    // account's pace keeps.
    let mut backoff = pacing::Backoff::default();
    // Mail that came in before this worker started is caught up on silently.
    let live_since = super::ingest::live_since(now_ms());
    let mut api: Option<GraphMailApi> = None;
    // Someone asked for the check that comes next (and not the clock), so
    // messages given up on are tried again early.
    let mut asked = false;

    // Accounts that start together take turns.
    if !wait_for_turn(&ctx, account_id, &mut rx, &mut waiters).await {
        return;
    }

    loop {
        // Keep a wait Graph asked for.
        match wait_out_pause(&ctx, account_id, &mut rx, &mut waiters).await {
            PauseEnd::Shutdown => return,
            PauseEnd::Asked => asked = true,
            PauseEnd::Over => {}
        }
        while let Ok(command) = rx.try_recv() {
            match command {
                SyncCmd::Shutdown => return,
                SyncCmd::SyncNow { complete } => {
                    waiters.extend(complete);
                    asked = true;
                }
                SyncCmd::RunActions | SyncCmd::FetchBody { .. } => {}
            }
        }
        if settings_rx.has_changed().unwrap_or(false) {
            // A longer mail history is noticed by each folder: its delta
            // link says how far back it was made for (see `round`).
            config.settings = settings_rx.borrow_and_update().clone();
        }

        set_state(&ctx, account_id, "syncing").await;
        let started = now_ms();
        if api.is_none() {
            api = GraphMailApi::new(
                ctx.tokens.clone(),
                config.proxy_owner(),
                account_id,
                &config.username,
            )
            .map_err(|error| tracing::warn!(account_id, %error, "could not create the Graph client"))
            .ok();
        }
        let mut checkpoint = Checkpoint::new(&mut rx);
        let cycle_asked = std::mem::take(&mut asked);
        let (result, unusable) = match &api {
            Some(client) => (
                sync_cycle(
                    &ctx,
                    &config,
                    client,
                    started,
                    live_since,
                    cycle_asked,
                    &mut checkpoint,
                )
                .await,
                false,
            ),
            // The mailbox address is not one Graph can be asked about.
            None => (
                Err(CoreError::Other(format!(
                    "{} is not a mailbox Microsoft Graph can be asked about",
                    config.username
                ))),
                true,
            ),
        };
        let Checkpoint {
            late, again, stop, ..
        } = checkpoint;

        let delay = match result {
            Ok(report) if report.stopped || stop => return,
            Ok(report) => {
                ctx.pace.account(account_id).reached();
                ctx.bus.emit(CoreEvent::NetworkState { online: true });
                emit_progress(&ctx, account_id, "", "idle", 0, 0);
                // Messages that couldn't be downloaded are said, in the
                // account's state and to the checks that waited, rather
                // than the sync passing as complete.
                let outstanding = ctx
                    .db
                    .read(move |conn| failures::outstanding(conn, account_id))
                    .await
                    .unwrap_or_default()
                    .max(report.failed);
                match plan::incomplete_message(outstanding) {
                    Some(message) => {
                        set_state_error(&ctx, account_id, "idle", &message).await;
                        answer(&mut waiters, Err(message));
                    }
                    None => {
                        set_state(&ctx, account_id, "idle").await;
                        answer(&mut waiters, Ok(()));
                    }
                }
                if report.failed > 0 {
                    // Messages that couldn't be stored keep their folders'
                    // feeds where they were; those folders run again soon.
                    let retry = backoff
                        .after(&CoreError::Network("messages could not be stored".into()))
                        .duration;
                    Some(
                        check_interval(&ctx.db, &config.settings)
                            .await
                            .map_or(retry, |interval| interval.min(retry)),
                    )
                } else {
                    backoff.reset();
                    // The account checks as its settings say, varied a
                    // little so accounts don't check together.
                    check_interval(&ctx.db, &config.settings)
                        .await
                        .map(pacing::varied)
                }
            }
            Err(error) => {
                let fault = if unusable {
                    plan::Fault::Configuration
                } else {
                    plan::fault_of(&error)
                };
                crate::events::sync_diagnostic("graph_cycle", Some(account_id), error.code());
                match fault {
                    plan::Fault::Limited => {
                        // The wait at the top answers the checks waiting for
                        // this one.
                        tracing::warn!(account_id, %error, "Microsoft Graph asked to wait");
                        note_limit(&ctx, account_id, &error);
                        waiters.extend(late);
                        continue;
                    }
                    plan::Fault::Configuration => {
                        // A refused secret or a missing permission is not a
                        // lost connection: it waits for someone to put it
                        // right.
                        tracing::warn!(account_id, %error, "Microsoft Graph refused the application");
                        let message = error.to_string();
                        set_state_error(&ctx, account_id, "error", &message).await;
                        answer(&mut waiters, Err(message));
                        Some(CONFIGURATION_RETRY)
                    }
                    plan::Fault::Network | plan::Fault::Other => {
                        tracing::warn!(account_id, %error, "Graph sync cycle failed");
                        let message = error.to_string();
                        if fault == plan::Fault::Network {
                            ctx.bus.emit(CoreEvent::NetworkState { online: false });
                            set_state_error(&ctx, account_id, "offline", &message).await;
                        } else {
                            set_state_error(&ctx, account_id, "error", &message).await;
                        }
                        answer(&mut waiters, Err(message));
                        // Never later than the next check would be.
                        let retry = backoff.after(&error).duration;
                        Some(
                            check_interval(&ctx.db, &config.settings)
                                .await
                                .map_or(retry, |interval| interval.min(retry)),
                        )
                    }
                }
            }
        };
        // Checks asked for during the cycle are answered by the next one.
        waiters.extend(late);
        if again {
            asked = true;
            continue;
        }

        // Wait for the next check, and meanwhile replay the user's actions
        // when told they're queued.
        let wake_at = delay.map(|delay| Instant::now() + delay);
        loop {
            let due = async {
                match wake_at {
                    Some(at) => tokio::time::sleep_until(at).await,
                    // Only when asked.
                    None => std::future::pending().await,
                }
            };
            tokio::select! {
                command = rx.recv() => match command {
                    None | Some(SyncCmd::Shutdown) => return,
                    Some(SyncCmd::SyncNow { complete }) => {
                        waiters.extend(complete);
                        asked = true;
                        break;
                    }
                    Some(SyncCmd::RunActions) => {
                        let Some(client) = api.as_ref() else { break };
                        match run_due_actions(&ctx, &config, client).await {
                            // More than a wake-up replays: a cycle goes on.
                            Ok(true) => break,
                            Ok(false) => {}
                            Err(error) => {
                                tracing::warn!(account_id, %error, "replaying Graph actions failed");
                                note_limit(&ctx, account_id, &error);
                            }
                        }
                    }
                    Some(SyncCmd::FetchBody { .. }) => {}
                },
                changed = settings_rx.changed() => {
                    if changed.is_err() {
                        return;
                    }
                    break;
                }
                _ = due => break,
            }
        }
    }
}

/// Serves the reads the app waits for: a message whose body isn't here yet,
/// and a search of the mailbox on the server. Attachments are read from the
/// stored message.
async fn run_reader(ctx: SyncCtx, config: AccountConfig, mut rx: mpsc::Receiver<PriorityFetchCmd>) {
    let account_id = config.id;
    let mut api: Option<GraphMailApi> = None;
    while let Some(command) = rx.recv().await {
        match command {
            PriorityFetchCmd::Body(message_id) => {
                if api.is_none() {
                    api = GraphMailApi::new(
                        ctx.tokens.clone(),
                        config.proxy_owner(),
                        account_id,
                        &config.username,
                    )
                    .map_err(|error| tracing::warn!(account_id, %error, "could not create the Graph reader"))
                    .ok();
                }
                match api.as_ref() {
                    Some(client) => fetch_body(&ctx, client, account_id, message_id).await,
                    None => release_claim(&ctx, message_id).await,
                }
            }
            PriorityFetchCmd::Attachment { complete, .. } => {
                let _ = complete.send(Err(
                    "attachments of Graph mail are read from the stored message".into(),
                ));
            }
            PriorityFetchCmd::Search {
                tree,
                cursor,
                limit,
                complete,
            } => {
                if api.is_none() {
                    api = GraphMailApi::new(
                        ctx.tokens.clone(),
                        config.proxy_owner(),
                        account_id,
                        &config.username,
                    )
                    .map_err(|error| tracing::warn!(account_id, %error, "could not create the Graph reader"))
                    .ok();
                }
                let result = match api.as_ref() {
                    Some(client) => {
                        search_ops::search_server(&ctx, &config, client, &tree, &cursor, limit).await
                    }
                    None => Err(CoreError::Other(
                        "the Graph reader is not available".into(),
                    )),
                };
                if let Err(error) = &result {
                    tracing::warn!(account_id, %error, "Graph server search failed");
                }
                let _ = complete.send(result.map_err(|error| error.to_string()));
            }
        }
    }
}

/// Lets go of the claim opening a message made on its body, so that opening
/// it again tries again.
async fn release_claim(ctx: &SyncCtx, message_id: i64) {
    let _ = ctx
        .db
        .write(move |conn| repo::messages::cancel_body_fetch(conn, message_id))
        .await;
}

/// Downloads a message that has no body here and stores it, as when an
/// earlier download of it failed.
async fn fetch_body(ctx: &SyncCtx, api: &GraphMailApi, account_id: i64, message_id: i64) {
    let wanted = ctx
        .db
        .read(move |conn| ingest::body_wanted(conn, message_id))
        .await;
    let graph_id = match wanted {
        Ok(Some((_, graph_id))) => graph_id,
        Ok(None) => {
            // Not a Graph message that lacks its body: nothing to fetch.
            release_claim(ctx, message_id).await;
            return;
        }
        Err(error) => {
            tracing::warn!(account_id, %error, "could not look up a Graph message to fetch");
            release_claim(ctx, message_id).await;
            return;
        }
    };
    let stored = async {
        let raw = api.raw_message(&graph_id).await?;
        ingest::store_body_of(ctx, account_id, message_id, raw).await
    }
    .await;
    match stored {
        Ok(thread_ids) => {
            if !thread_ids.is_empty() {
                ctx.bus.emit(CoreEvent::MailUpdated { thread_ids });
            }
        }
        Err(error) => {
            tracing::warn!(account_id, message_id, %error, "could not fetch a whole Graph message");
            note_limit(ctx, account_id, &error);
            release_claim(ctx, message_id).await;
        }
    }
}

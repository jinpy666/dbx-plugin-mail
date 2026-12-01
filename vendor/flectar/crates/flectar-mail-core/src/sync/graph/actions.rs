//! What the user does to mail in a Graph account (mark read, star, move,
//! archive, trash, delete, send), replayed from the action queue.
//!
//! The local change was made when the action was queued (see
//! `Core::perform_action`); this module replays the intent against the
//! mailbox, oldest first, like `sync::gmail::execute_actions` does. What sets
//! Graph apart:
//!
//! - A message is named by its Graph id (`messages.graph_id`), and the id
//!   changes when the message moves. A successful move therefore rewrites the
//!   row, so the actions queued behind it find the id that is valid now.
//! - A saved draft is filed in the mailbox's Drafts folder. Graph cannot
//!   replace a draft's MIME, so a save deletes the old draft and uploads the
//!   new one; a retry looks for the draft by its `Message-ID` first, so a
//!   lost answer does not leave two.
//! - Mail without a Graph id exists on this device only, except a draft this
//!   module has just uploaded and pointed its row at.
//! - An action is one request, never a session: there is no folder to select
//!   and no connection to keep, so a lost network only defers the action.

mod send;

/// The local half of finishing a send, for sync to run too when it finds the
/// message in Sent Items before this device saw the send finish.
pub(crate) use send::finish_draft_as_sent;

use crate::db::repo;
use crate::error::{CoreError, Result};
use crate::events::CoreEvent;
use crate::graphmail::{DeltaItem, DeltaStart, GraphMailApi};
use crate::models::{AccountConfig, MailProtocol, now_ms, roles};
use crate::queue::build_outgoing;
use crate::sync::engine::SyncCtx;
use async_trait::async_trait;
use rusqlite::{OptionalExtension, params};
use serde_json::json;
use std::collections::HashSet;
use tokio::time::{Duration, Instant};

/// Actions one pass takes up; the caller runs another pass while more are due.
const ACTIONS_PER_PASS: i64 = 20;
/// Tries before an action that keeps failing is given up (as Gmail's).
const MAX_ATTEMPTS: i64 = 8;
/// How long an action waits while the network is down. A lost connection says
/// nothing about the action, so it keeps its tries.
const OFFLINE_RETRY_MS: i64 = 30_000;
/// How long an account waits after the application's access was refused.
const REAUTH_RETRY_MS: i64 = 60_000;
/// How long a bulk action (empty Trash, mark a folder read) works before it
/// hands the queue back and goes on in the next pass, so it can't hold up the
/// account's other actions or its sync.
const BULK_BUDGET: Duration = Duration::from_secs(30);

/// What an action kind means for a Graph mailbox.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Plan {
    /// `isRead` of the message.
    SetRead(bool),
    /// The follow-up flag of the message.
    SetStarred(bool),
    /// Move the message to the folder the action names, else to the folder
    /// with this role.
    Move { fallback_role: Option<&'static str> },
    /// Delete the message for good.
    DeleteMessage,
    /// Delete what the mailbox's Deleted Items folder holds.
    EmptyTrash,
    /// Mark the mailbox's folder read through what it held when asked.
    MarkFolderRead,
    /// Send a draft.
    Send,
    /// File the draft in the mailbox's Drafts folder, replacing its earlier
    /// copy there.
    SaveDraft,
    /// Delete the draft from the mailbox's Drafts folder.
    DeleteDraft,
    /// Send the read receipt a message asked for.
    ReadReceipt,
    /// Kept on this device only: tabs, snoozes, labels (Graph keeps no
    /// labels of ours) and what only IMAP does.
    Local,
    /// Nothing in Graph does this.
    Unsupported,
    /// A kind this version doesn't know; completed like IMAP completes one.
    Unknown,
}

/// What to do for an action of `kind`.
pub(crate) fn plan_for(kind: &str) -> Plan {
    match kind {
        "mark_read" => Plan::SetRead(true),
        "mark_unread" => Plan::SetRead(false),
        "star" => Plan::SetStarred(true),
        "unstar" => Plan::SetStarred(false),
        "archive" => Plan::Move {
            fallback_role: Some(roles::ARCHIVE),
        },
        "trash" => Plan::Move {
            fallback_role: Some(roles::TRASH),
        },
        "spam" => Plan::Move {
            fallback_role: Some(roles::SPAM),
        },
        "unarchive" | "not_spam" => Plan::Move {
            fallback_role: Some(roles::INBOX),
        },
        "move" => Plan::Move {
            fallback_role: None,
        },
        // `remove_transferred` ends a transfer to another account by deleting
        // the source, as a permanent deletion does.
        "delete_permanently" | "remove_transferred" => Plan::DeleteMessage,
        "empty_trash" => Plan::EmptyTrash,
        "mark_folder_read" => Plan::MarkFolderRead,
        "send" => Plan::Send,
        "save_draft" => Plan::SaveDraft,
        "delete_draft" => Plan::DeleteDraft,
        "read_receipt" => Plan::ReadReceipt,
        "snooze" | "unsnooze" | "show_in" | "add_label" | "remove_label" | "append_sent" => {
            Plan::Local
        }
        // Filing in one more folder is for servers where mail is in several
        // (JMAP); a Graph message is in one folder.
        "copy" => Plan::Unsupported,
        _ => Plan::Unknown,
    }
}

/// How a failed attempt is settled.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Settle {
    /// The application's access was refused: the action waits and the account
    /// pauses until its registration is repaired.
    Reauth,
    /// Graph asked to slow down: the action waits as long as it said.
    Throttled,
    /// A send may have gone out; it is not sent again by itself.
    Uncertain,
    /// The network is down: the action waits without using a try.
    Offline,
    /// It can't succeed as asked.
    Permanent,
    /// Try again later, up to [`MAX_ATTEMPTS`].
    Retry,
}

/// How to settle an action that failed with `error`.
pub(crate) fn settle_for(error: &CoreError) -> Settle {
    match error {
        CoreError::NeedsReauth | CoreError::Auth(_) => Settle::Reauth,
        CoreError::RateLimited { .. } => Settle::Throttled,
        CoreError::SendUncertain(_) => Settle::Uncertain,
        CoreError::Offline => Settle::Offline,
        // What the action is about isn't there, or isn't there to use.
        CoreError::NotFound(_) => Settle::Permanent,
        CoreError::Other(message) if is_client_refusal(message) => Settle::Permanent,
        _ => Settle::Retry,
    }
}

/// Whether `message` is Graph turning a request down for good: a 4xx status
/// that a later try can't change. `graphmail` words such an error as
/// `Microsoft Graph 400 ...`; the statuses that can pass (timeout, conflict,
/// precondition, locked, too early) are tried again.
fn is_client_refusal(message: &str) -> bool {
    let Some(rest) = message.strip_prefix("Microsoft Graph ") else {
        return false;
    };
    let digits: String = rest.chars().take(3).collect();
    matches!(digits.parse::<u16>(), Ok(400..=499))
        && !matches!(digits.parse::<u16>(), Ok(408 | 409 | 412 | 423 | 425 | 429))
}

/// Whether a not-found says the mailbox is missing, not a message or folder.
/// Everything is lost then, which is no reason to count the one item done.
fn is_mailbox_missing(note: &str) -> bool {
    note.contains("did not find the mailbox")
}

/// A message or folder that is gone is nothing left to act on: its action is
/// done, whether another device, another client or an earlier try of this
/// one got there first.
fn tolerate_missing(result: Result<()>) -> Result<()> {
    match result {
        Err(CoreError::NotFound(note)) if !is_mailbox_missing(&note) => Ok(()),
        other => other,
    }
}

/// When to try an action again after its `attempts`th failure: exponential
/// with a little jitter, as the IMAP queue does.
fn backoff_ms(attempts: i64, action_id: i64) -> i64 {
    (1_i64 << attempts.clamp(0, 8)) * 1_000 + action_id.rem_euclid(997)
}

/// How an action that worked ended.
enum Outcome {
    Done,
    /// A bulk action did what its budget allowed and has more to do.
    Resume,
}

/// Runs a slice of the account's due actions. Returns whether more are due.
pub(crate) async fn execute_actions(
    ctx: &SyncCtx,
    config: &AccountConfig,
    api: &GraphMailApi,
) -> Result<bool> {
    let account_id = config.id;
    let due = ctx
        .db
        .read(move |conn| repo::actions::due(conn, account_id, now_ms(), ACTIONS_PER_PASS))
        .await?;
    for action in due {
        let action_id = action.id;
        // Atomic claim: if undo or cancel got here first, skip.
        let claimed = ctx
            .db
            .write(move |conn| repo::actions::try_claim(conn, action_id))
            .await?;
        if !claimed {
            continue;
        }
        match apply_action(ctx, config, api, &action).await {
            Ok(Outcome::Done) => {
                ctx.db
                    .write(move |conn| repo::actions::set_state(conn, action_id, "done", None))
                    .await?;
                ctx.bus.emit(CoreEvent::ActionState {
                    action_id,
                    state: "done".into(),
                    error: None,
                });
            }
            Ok(Outcome::Resume) => {
                ctx.db
                    .write(move |conn| {
                        conn.execute(
                            "UPDATE pending_actions SET state = 'pending', not_before = ?2
                             WHERE id = ?1",
                            params![action_id, now_ms()],
                        )?;
                        Ok(())
                    })
                    .await?;
            }
            Err(error) => settle_failure(ctx, &action, error).await?,
        }
    }
    ctx.db
        .read(move |conn| repo::actions::has_due(conn, account_id, now_ms()))
        .await
}

/// Record how `action` failed with `error`. An error returned stops the pass:
/// the account must wait (auth, throttling, no network) before more is tried.
async fn settle_failure(
    ctx: &SyncCtx,
    action: &repo::actions::PendingAction,
    error: CoreError,
) -> Result<()> {
    let action_id = action.id;
    let message = error.to_string();
    match settle_for(&error) {
        Settle::Reauth => {
            tracing::warn!(
                account_id = action.account_id, action_id, kind = %action.kind, error = %message,
                "graph action needs the application's access repaired; pausing",
            );
            // The optimistic local change stays visible while paused, so every
            // kind tells the UI it hasn't reached the mailbox.
            ctx.bus.emit(CoreEvent::ActionState {
                action_id,
                state: "paused".into(),
                error: Some(message.clone()),
            });
            ctx.db
                .write(move |conn| {
                    repo::actions::bump_attempt(conn, action_id, now_ms() + REAUTH_RETRY_MS, &message)
                })
                .await?;
            Err(CoreError::NeedsReauth)
        }
        Settle::Throttled => {
            // The pass stops, so the account waits as a whole.
            crate::queue::defer_limited(ctx, action_id, &error).await?;
            Err(error)
        }
        Settle::Uncertain => {
            // Graph may have the message: a retry could deliver it twice, so
            // the user checks Sent and decides.
            tracing::warn!(account_id = action.account_id, action_id, "send outcome unknown");
            let saved = message.clone();
            ctx.db
                .write(move |conn| repo::actions::fail_uncertain(conn, action_id, &saved))
                .await?;
            ctx.bus.emit(CoreEvent::ActionState {
                action_id,
                state: "uncertain".into(),
                error: Some(message),
            });
            Ok(())
        }
        Settle::Offline => {
            let retry_at = now_ms().saturating_add(OFFLINE_RETRY_MS);
            let saved = message.clone();
            ctx.db
                .write(move |conn| repo::actions::defer_offline(conn, action_id, retry_at, &saved))
                .await?;
            ctx.bus.emit(CoreEvent::ActionState {
                action_id,
                state: "retrying".into(),
                error: Some(message),
            });
            Err(error)
        }
        Settle::Permanent => {
            tracing::warn!(
                account_id = action.account_id, action_id, kind = %action.kind, error = %message,
                "graph action can't succeed",
            );
            // Undoes the optimistic move unless a later one owns the folder.
            crate::queue::fail_action(ctx, action, message).await
        }
        Settle::Retry => {
            let attempts = action.attempts + 1;
            tracing::warn!(
                account_id = action.account_id, action_id, kind = %action.kind, attempts,
                error = %message, "graph action attempt failed",
            );
            if attempts >= MAX_ATTEMPTS {
                return crate::queue::fail_action(ctx, action, message).await;
            }
            let retry_at = now_ms().saturating_add(backoff_ms(attempts, action_id));
            let saved = message.clone();
            ctx.db
                .write(move |conn| repo::actions::bump_attempt(conn, action_id, retry_at, &saved))
                .await?;
            // A service that fails for everything fails for what follows.
            if matches!(
                error,
                CoreError::Network(_) | CoreError::ResponseTooLarge { .. }
            ) {
                return Err(error);
            }
            Ok(())
        }
    }
}

async fn apply_action(
    ctx: &SyncCtx,
    config: &AccountConfig,
    api: &GraphMailApi,
    action: &repo::actions::PendingAction,
) -> Result<Outcome> {
    match plan_for(&action.kind) {
        Plan::SetRead(read) => set_flag(ctx, api, action, Flag::Read(read)).await?,
        Plan::SetStarred(starred) => set_flag(ctx, api, action, Flag::Starred(starred)).await?,
        Plan::Move { fallback_role } => {
            move_message(ctx, api, config.id, action, fallback_role).await?
        }
        Plan::DeleteMessage => delete_message(ctx, api, action).await?,
        Plan::EmptyTrash => return empty_trash(ctx, config, api, action).await,
        Plan::MarkFolderRead => return mark_folder_read(ctx, config, api, action).await,
        Plan::Send => send::send_draft(ctx, config, api, action).await?,
        Plan::SaveDraft => save_draft(ctx, config, api, action).await?,
        Plan::DeleteDraft => delete_draft(ctx, api, action).await?,
        Plan::ReadReceipt => send::read_receipt(ctx, config, api, action).await?,
        Plan::Local => {}
        Plan::Unsupported => {
            return Err(CoreError::NotFound(format!(
                "a Microsoft Graph equivalent of \"{}\"",
                action.kind
            )));
        }
        Plan::Unknown => tracing::warn!("unknown action kind {}", action.kind),
    }
    Ok(Outcome::Done)
}

/// The two requests a draft needs, kept apart from the queue so their order
/// can be tested without a mailbox.
#[async_trait]
trait DraftRemote: Send + Sync {
    async fn upload(&self, mime: &[u8]) -> Result<String>;
    async fn discard(&self, id: &str) -> Result<()>;
}

struct GraphDrafts<'a>(&'a GraphMailApi);

#[async_trait]
impl DraftRemote for GraphDrafts<'_> {
    async fn upload(&self, mime: &[u8]) -> Result<String> {
        crate::graphmail::drafts::upload(self.0, mime).await
    }

    async fn discard(&self, id: &str) -> Result<()> {
        crate::graphmail::drafts::discard(self.0, id).await
    }
}

/// File the draft the `save_draft` action names in the mailbox's Drafts
/// folder, replacing the copy its row was filed as before. The message is the
/// one the send path would submit, so attachments and inline images are in it;
/// it is never sent.
async fn save_draft(
    ctx: &SyncCtx,
    config: &AccountConfig,
    api: &GraphMailApi,
    action: &repo::actions::PendingAction,
) -> Result<()> {
    let Some(draft_id) = action.payload["draftId"].as_i64().or(action.message_id) else {
        return Err(CoreError::NotFound("the draft a save names".into()));
    };
    let account_id = config.id;
    // The enqueue side filters these, but an action left behind by another
    // account, protocol or setting must not upload a plaintext draft here.
    let (row_account, is_draft, protocol) = ctx
        .db
        .read(move |conn| {
            Ok(conn
                .query_row(
                    "SELECT m.account_id, m.is_draft, a.mail_protocol
                     FROM messages m JOIN accounts a ON a.id = m.account_id
                     WHERE m.id = ?1",
                    params![draft_id],
                    |row| {
                        Ok((
                            row.get::<_, i64>(0)?,
                            row.get::<_, i64>(1)?,
                            row.get::<_, MailProtocol>(2)?,
                        ))
                    },
                )
                .optional()?)
        })
        .await?
        .ok_or_else(|| CoreError::NotFound("the draft a save names".into()))?;
    if row_account != account_id || is_draft == 0 || protocol != MailProtocol::Graph {
        return Err(CoreError::NotFound(
            "a Microsoft Graph draft to save".into(),
        ));
    }
    // A protected draft stays on this device until the user sends it.
    if config.settings.security.enabled() {
        return Err(CoreError::NotFound(
            "a plaintext draft upload while mail security is on".into(),
        ));
    }
    let outgoing = build_outgoing(&ctx.db, &ctx.paths, account_id, draft_id).await?;
    upload_draft_mime(&ctx.db, action, draft_id, &GraphDrafts(api), &outgoing.raw).await
}

/// Upload `mime` for the local draft `draft_id`, after deleting the Graph
/// draft the row was filed as before (Graph cannot replace a draft's MIME).
/// The new id is written to the row and the action payload in one transaction,
/// after the upload. A retry that loses that write finds the uploaded draft by
/// its `Message-ID` instead of filing a second one (see
/// `graphmail::drafts::upload`).
async fn upload_draft_mime(
    db: &crate::db::Db,
    action: &repo::actions::PendingAction,
    draft_id: i64,
    remote: &dyn DraftRemote,
    mime: &[u8],
) -> Result<()> {
    let existing = db
        .read(move |conn| {
            Ok(conn
                .query_row(
                    "SELECT graph_id FROM messages WHERE id = ?1",
                    params![draft_id],
                    |row| row.get::<_, Option<String>>(0),
                )
                .optional()?
                .flatten())
        })
        .await?;
    // A previous try of this same action may have uploaded and stored the id
    // already (the queue's state write was what failed). There is nothing left
    // to do, and uploading again would file a second draft.
    if let Some(recorded) = action.payload["graphMessageId"].as_str()
        && existing.as_deref() == Some(recorded)
    {
        return Ok(());
    }
    if let Some(old_id) = existing {
        // A draft another client already removed is nothing to replace.
        tolerate_missing(remote.discard(&old_id).await)?;
    }
    let graph_id = remote.upload(mime).await?;
    let action_id = action.id;
    let mut payload = action.payload.clone();
    payload["graphMessageId"] = json!(graph_id);
    let saved_id = graph_id.clone();
    db.write(move |conn| {
        conn.execute(
            "UPDATE messages SET graph_id = ?2, graph_change_key = NULL WHERE id = ?1",
            params![draft_id, saved_id],
        )?;
        repo::actions::set_payload(conn, action_id, &payload)?;
        Ok(())
    })
    .await?;
    Ok(())
}

/// Delete the draft the `delete_draft` action names from the mailbox's Drafts
/// folder. The local row may already be gone, in which case its Graph id came
/// in the payload; when the row is still here, its id is cleared.
async fn delete_draft(
    ctx: &SyncCtx,
    api: &GraphMailApi,
    action: &repo::actions::PendingAction,
) -> Result<()> {
    let message_id = action.message_id;
    let payload_id = action.payload["graphMessageId"]
        .as_str()
        .filter(|id| !id.is_empty())
        .map(str::to_owned);
    let graph_id = match payload_id {
        Some(id) => Some(id),
        None => match message_id {
            Some(id) => graph_id_of(ctx, id).await?,
            None => None,
        },
    };
    let Some(graph_id) = graph_id else {
        return Ok(());
    };
    crate::graphmail::drafts::discard(api, &graph_id).await?;
    if let Some(message_id) = message_id {
        let cleared = graph_id.clone();
        ctx.db
            .write(move |conn| {
                conn.execute(
                    "UPDATE messages SET graph_id = NULL WHERE id = ?1 AND graph_id = ?2",
                    params![message_id, cleared],
                )?;
                Ok(())
            })
            .await?;
    }
    Ok(())
}

/// The Graph id of a local message: `None` for mail that exists on this device
/// only (a draft, say) and for a message that is gone from here.
async fn graph_id_of(ctx: &SyncCtx, message_id: i64) -> Result<Option<String>> {
    ctx.db
        .read(move |conn| {
            Ok(conn
                .query_row(
                    "SELECT graph_id FROM messages WHERE id = ?1",
                    params![message_id],
                    |row| row.get::<_, Option<String>>(0),
                )
                .optional()?
                .flatten())
        })
        .await
}

#[derive(Clone, Copy)]
enum Flag {
    Read(bool),
    Starred(bool),
}

async fn set_flag(
    ctx: &SyncCtx,
    api: &GraphMailApi,
    action: &repo::actions::PendingAction,
    flag: Flag,
) -> Result<()> {
    let Some(message_id) = action.message_id else {
        return Ok(());
    };
    let Some(graph_id) = graph_id_of(ctx, message_id).await? else {
        return Ok(());
    };
    let result = match flag {
        Flag::Read(read) => api.set_read(&graph_id, read).await,
        Flag::Starred(starred) => api.set_flagged(&graph_id, starred).await,
    };
    // Deleted remotely: the flag is moot.
    tolerate_missing(result)
}

/// A folder of this account the action moves mail into, with its Graph id.
struct Destination {
    folder_id: i64,
    graph_id: String,
}

/// Where a move goes: the folder the action names, else the account's folder
/// with `fallback_role`. Either must be a folder Graph knows.
async fn destination(
    ctx: &SyncCtx,
    account_id: i64,
    named: Option<i64>,
    fallback_role: Option<&'static str>,
) -> Result<Destination> {
    ctx.db
        .read(move |conn| {
            let graph_id_of_folder = |folder_id: i64| -> Result<Option<String>> {
                Ok(conn
                    .query_row(
                        "SELECT graph_id FROM folders WHERE id = ?1 AND account_id = ?2",
                        params![folder_id, account_id],
                        |row| row.get::<_, Option<String>>(0),
                    )
                    .optional()?
                    .flatten())
            };
            let mut folder_id = named.filter(|id| matches!(graph_id_of_folder(*id), Ok(Some(_))));
            if folder_id.is_none()
                && let Some(role) = fallback_role
            {
                folder_id = repo::folders::by_role(conn, account_id, role)?.map(|folder| folder.id);
            }
            let Some(folder_id) = folder_id else {
                return Err(CoreError::NotFound(match fallback_role {
                    Some(role) => format!("the {role} folder of this mailbox"),
                    None => "the folder to move the message into".into(),
                }));
            };
            match graph_id_of_folder(folder_id)? {
                Some(graph_id) => Ok(Destination {
                    folder_id,
                    graph_id,
                }),
                None => Err(CoreError::NotFound(
                    "a Microsoft Graph folder to move the message into".into(),
                )),
            }
        })
        .await
}

/// Move one message and follow it: Graph gives a moved message a new id.
async fn move_message(
    ctx: &SyncCtx,
    api: &GraphMailApi,
    account_id: i64,
    action: &repo::actions::PendingAction,
    fallback_role: Option<&'static str>,
) -> Result<()> {
    let Some(message_id) = action.message_id else {
        return Ok(());
    };
    // Mail that exists on this device only was moved when it was queued.
    let Some(graph_id) = graph_id_of(ctx, message_id).await? else {
        return Ok(());
    };
    let target = destination(
        ctx,
        account_id,
        action.payload["targetFolderId"].as_i64(),
        fallback_role,
    )
    .await?;
    match api.move_message(&graph_id, &target.graph_id).await {
        Ok(new_id) => {
            let action_id = action.id;
            let folder_id = target.folder_id;
            let changed = ctx
                .db
                .write(move |conn| record_moved(conn, message_id, action_id, &new_id, folder_id))
                .await?;
            if let Some(thread_id) = changed {
                ctx.bus.emit(CoreEvent::MailUpdated {
                    thread_ids: vec![thread_id],
                });
            }
            Ok(())
        }
        Err(CoreError::NotFound(note)) if !is_mailbox_missing(&note) => {
            // Either the message is gone from where this row says it is (an
            // earlier try of this move got there before the app stopped, or
            // another client moved or deleted it), or the folder it goes to is.
            // Only the second leaves the action undone.
            let listed = api.list_folders().await?;
            if !listed.iter().any(|folder| folder.id == target.graph_id) {
                return Err(CoreError::NotFound(
                    "the folder to move the message into".into(),
                ));
            }
            // The row names an id nothing answers to, and the move can't be
            // told from the others that make it so. Keeping the row would show
            // the message twice once sync brings in the copy that does exist, in
            // the folder that holds it now, so the row goes: a message that is
            // gone goes with it, and a moved one comes back under its new id.
            crate::sync::finish_permanent_delete(ctx, Some(message_id)).await
        }
        Err(error) => Err(error),
    }
}

/// Point the local row at the moved message. The row is the same one, so what
/// the user keeps on it (labels, notes, thread) stays; only the Graph id is
/// new. Its folder was changed when the move was queued, and is set here only
/// if nothing newer is going to move it. Returns the thread to refresh when
/// the folder changed.
fn record_moved(
    conn: &mut rusqlite::Connection,
    message_id: i64,
    action_id: i64,
    new_graph_id: &str,
    folder_id: i64,
) -> Result<Option<i64>> {
    let tx = conn.transaction()?;
    // The old change key says nothing about the moved message; the sync that
    // sees it in its new folder fills it in.
    tx.execute(
        "UPDATE messages SET graph_id = ?2, graph_change_key = NULL, uid = NULL WHERE id = ?1",
        params![message_id, new_graph_id],
    )?;
    let moves_again: bool = tx.query_row(
        "SELECT EXISTS(
           SELECT 1 FROM pending_actions
           WHERE message_id = ?1 AND id > ?2
             AND kind IN ('archive','unarchive','trash','spam','not_spam','move')
             AND state IN ('pending','inflight')
         )",
        params![message_id, action_id],
        |row| row.get(0),
    )?;
    let mut changed = None;
    if !moves_again
        && let Some(row) = repo::messages::get_row(&tx, message_id)?
        && row.folder_id != Some(folder_id)
    {
        repo::messages::set_uid_and_folder(&tx, message_id, folder_id, None)?;
        if let Some(thread_id) = row.thread_id {
            repo::threads::recompute(&tx, thread_id)?;
            changed = Some(thread_id);
        }
    }
    tx.commit()?;
    Ok(changed)
}

/// Delete one message for good, here and in the mailbox.
async fn delete_message(
    ctx: &SyncCtx,
    api: &GraphMailApi,
    action: &repo::actions::PendingAction,
) -> Result<()> {
    let Some(message_id) = action.message_id else {
        return Ok(());
    };
    // Mail that exists on this device only needs no request. The row stays
    // until the mailbox confirms, so a failed action can be tried again.
    if let Some(graph_id) = graph_id_of(ctx, message_id).await? {
        tolerate_missing(api.delete_message(&graph_id).await)?;
    }
    crate::sync::finish_permanent_delete(ctx, Some(message_id)).await
}

/// What a bulk action does to each message of a folder.
#[derive(Clone, Copy)]
enum Bulk {
    /// Mark read what came before `before` (ms).
    MarkRead { before: i64 },
    /// Delete for good.
    Purge,
}

/// The folder an action names, or the account's folder with `role`, with its
/// Graph id (`None` when it has none, as a folder kept on this device only).
/// `None` if it isn't one of this account's.
async fn account_folder(
    ctx: &SyncCtx,
    account_id: i64,
    named: Option<i64>,
    role: Option<&'static str>,
) -> Result<Option<(repo::folders::Folder, Option<String>)>> {
    ctx.db
        .read(move |conn| {
            let folder = match (named, role) {
                (Some(id), _) => repo::folders::get(conn, id)?,
                (None, Some(role)) => repo::folders::by_role(conn, account_id, role)?,
                (None, None) => None,
            };
            let Some(folder) = folder.filter(|folder| folder.account_id == account_id) else {
                return Ok(None);
            };
            let graph_id = conn
                .query_row(
                    "SELECT graph_id FROM folders WHERE id = ?1",
                    params![folder.id],
                    |row| row.get::<_, Option<String>>(0),
                )
                .optional()?
                .flatten();
            Ok(Some((folder, graph_id)))
        })
        .await
}

/// Mark a folder read in the mailbox through the mail it held when the user
/// asked (#234). Its messages here were marked when it was queued, so what is
/// unread is what the mailbox says, which is read from its change feed.
async fn mark_folder_read(
    ctx: &SyncCtx,
    config: &AccountConfig,
    api: &GraphMailApi,
    action: &repo::actions::PendingAction,
) -> Result<Outcome> {
    let Some(folder_id) = action.payload["folderId"].as_i64() else {
        return Ok(Outcome::Done);
    };
    // A folder gone since, or kept on this device only, has nothing to mark.
    let Some((_, Some(graph_id))) = account_folder(ctx, config.id, Some(folder_id), None).await?
    else {
        return Ok(Outcome::Done);
    };
    // Mail that arrived since the request stays unread.
    let before = action.payload["before"]
        .as_i64()
        .unwrap_or(action.created_at);
    walk_folder(ctx, api, action, &graph_id, Bulk::MarkRead { before }).await
}

/// Delete what the Deleted Items folder holds, in the mailbox and here.
async fn empty_trash(
    ctx: &SyncCtx,
    config: &AccountConfig,
    api: &GraphMailApi,
    action: &repo::actions::PendingAction,
) -> Result<Outcome> {
    let account_id = config.id;
    let named = action.payload["folderId"].as_i64();
    let trash = account_folder(ctx, account_id, named, named.is_none().then_some(roles::TRASH))
        .await?
        .filter(|(folder, _)| folder.role.as_deref() == Some(roles::TRASH));
    let Some((_, graph_id)) = trash else {
        return Err(CoreError::NotFound("the Trash folder of this account".into()));
    };
    let outcome = match graph_id {
        Some(graph_id) => walk_folder(ctx, api, action, &graph_id, Bulk::Purge).await?,
        None => Outcome::Done,
    };
    if matches!(outcome, Outcome::Done) {
        // Mail only this device has (drafts) is gone with the rest.
        let local_only = ctx
            .db
            .read(move |conn| {
                let mut stmt = conn.prepare(
                    "SELECT m.id FROM messages m JOIN folders f ON f.id = m.folder_id
                     WHERE m.account_id = ?1 AND m.graph_id IS NULL AND f.role = 'trash'",
                )?;
                Ok(stmt
                    .query_map(params![account_id], |row| row.get::<_, i64>(0))?
                    .collect::<rusqlite::Result<HashSet<_>>>()?)
            })
            .await?;
        if !local_only.is_empty() {
            crate::sync::finish_empty_trash(ctx, account_id, local_only).await?;
        }
    }
    Ok(outcome)
}

/// Remember where a bulk action stopped, or (`None`) that it starts over.
async fn save_progress(ctx: &SyncCtx, action_id: i64, link: Option<String>) -> Result<()> {
    ctx.db
        .write(move |conn| {
            match link {
                Some(link) => conn.execute(
                    "UPDATE pending_actions SET payload = json_set(payload, '$.resumeLink', ?2)
                     WHERE id = ?1",
                    params![action_id, link],
                )?,
                None => conn.execute(
                    "UPDATE pending_actions SET payload = json_remove(payload, '$.resumeLink')
                     WHERE id = ?1",
                    params![action_id],
                )?,
            };
            Ok(())
        })
        .await
}

/// Remove from here the messages deleted from the mailbox. Only mail that is
/// in Trash here goes: a message moved elsewhere since stays until sync says
/// what became of it.
async fn forget_purged(ctx: &SyncCtx, account_id: i64, graph_ids: Vec<String>) -> Result<()> {
    if graph_ids.is_empty() {
        return Ok(());
    }
    let ids = ctx
        .db
        .read(move |conn| {
            let mut stmt =
                conn.prepare("SELECT id FROM messages WHERE account_id = ?1 AND graph_id = ?2")?;
            let mut found = HashSet::new();
            for graph_id in &graph_ids {
                for id in stmt.query_map(params![account_id, graph_id], |row| row.get::<_, i64>(0))? {
                    found.insert(id?);
                }
            }
            Ok(found)
        })
        .await?;
    if ids.is_empty() {
        return Ok(());
    }
    crate::sync::finish_empty_trash(ctx, account_id, ids).await
}

/// Do `op` to every message the folder's listing shows, page by page. The
/// listing is the change feed from a fresh start: all the folder holds, not
/// only what this device kept. Work stops once the budget is spent, with the
/// page it was on saved in the action so the next pass goes on from there.
/// Both operations can be repeated: what is read or gone already is skipped.
async fn walk_folder(
    ctx: &SyncCtx,
    api: &GraphMailApi,
    action: &repo::actions::PendingAction,
    folder_graph_id: &str,
    op: Bulk,
) -> Result<Outcome> {
    let started = Instant::now();
    let account_id = action.account_id;
    let mut link: Option<String> = action.payload["resumeLink"].as_str().map(str::to_owned);
    loop {
        let start = match link.as_deref() {
            Some(link) => DeltaStart::Link(link),
            None => DeltaStart::Fresh { since_ms: None },
        };
        let page = match api.delta_page(folder_graph_id, start).await {
            // The server dropped the saved round: start over.
            Err(error) if link.is_some() && crate::graphmail::is_delta_expired(&error) => {
                link = None;
                continue;
            }
            page => page?,
        };
        let mut purged: Vec<String> = Vec::with_capacity(page.items.len());
        let mut failure = None;
        let mut out_of_time = false;
        for item in &page.items {
            let DeltaItem::Upsert(message) = item else {
                continue;
            };
            if started.elapsed() >= BULK_BUDGET {
                out_of_time = true;
                break;
            }
            let result = match op {
                Bulk::MarkRead { before } => {
                    if message.is_read || message.received_ms.is_some_and(|at| at > before) {
                        continue;
                    }
                    api.set_read(&message.id, true).await
                }
                Bulk::Purge => {
                    let result = api.delete_message(&message.id).await;
                    if matches!(&result, Ok(()))
                        || matches!(&result, Err(CoreError::NotFound(note)) if !is_mailbox_missing(note))
                    {
                        purged.push(message.id.clone());
                    }
                    result
                }
            };
            if let Err(error) = tolerate_missing(result) {
                failure = Some(error);
                break;
            }
        }
        // What went from the mailbox goes from here now, not at the end, so a
        // later pass never asks for it again.
        forget_purged(ctx, account_id, purged).await?;
        if let Some(error) = failure {
            return Err(error);
        }
        if out_of_time {
            save_progress(ctx, action.id, link).await?;
            return Ok(Outcome::Resume);
        }
        match page.next_link {
            Some(next) => {
                save_progress(ctx, action.id, Some(next.clone())).await?;
                if started.elapsed() >= BULK_BUDGET {
                    return Ok(Outcome::Resume);
                }
                link = Some(next);
            }
            None => return Ok(Outcome::Done),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    /// What the two requests were, and what they answered.
    struct FakeDrafts {
        upload_id: String,
        missing: bool,
        calls: Mutex<Vec<String>>,
    }

    #[async_trait]
    impl DraftRemote for FakeDrafts {
        async fn upload(&self, mime: &[u8]) -> Result<String> {
            assert!(!mime.is_empty());
            self.calls.lock().unwrap().push("upload".into());
            Ok(self.upload_id.clone())
        }

        async fn discard(&self, id: &str) -> Result<()> {
            self.calls.lock().unwrap().push(format!("discard:{id}"));
            if self.missing {
                Err(CoreError::NotFound("Microsoft Graph 404".into()))
            } else {
                Ok(())
            }
        }
    }

    impl FakeDrafts {
        fn new(upload_id: &str) -> Self {
            Self {
                upload_id: upload_id.into(),
                missing: false,
                calls: Mutex::new(Vec::new()),
            }
        }

        fn missing_old_draft(mut self) -> Self {
            self.missing = true;
            self
        }

        fn calls(&self) -> Vec<String> {
            self.calls.lock().unwrap().clone()
        }
    }

    async fn test_store() -> (tempfile::TempDir, crate::db::Db) {
        let directory = tempfile::tempdir().unwrap();
        let db = crate::db::Db::open(&directory.path().join("mail.db")).unwrap();
        (directory, db)
    }

    async fn seed_graph_draft(db: &crate::db::Db, graph_id: Option<&str>) -> i64 {
        let graph_id = graph_id.map(str::to_owned);
        db.write(move |conn| {
            crate::db::testutil::seed_account(conn);
            conn.execute(
                "UPDATE accounts SET mail_protocol = 'graph', provider = 'microsoft' WHERE id = 1",
                [],
            )?;
            let (_, message_id) =
                crate::db::testutil::seed_message(conn, "someone@example.test", "Draft", false);
            conn.execute(
                "UPDATE messages SET is_draft = 1, graph_id = ?2 WHERE id = ?1",
                params![message_id, graph_id],
            )?;
            Ok(message_id)
        })
        .await
        .unwrap()
    }

    fn save_action(draft_id: i64) -> repo::actions::PendingAction {
        repo::actions::PendingAction {
            id: 1,
            account_id: 1,
            kind: "save_draft".into(),
            message_id: Some(draft_id),
            thread_id: None,
            payload: json!({ "draftId": draft_id }),
            state: "pending".into(),
            attempts: 0,
            not_before: None,
            created_at: 0,
        }
    }

    async fn stored_graph_id(db: &crate::db::Db, draft_id: i64) -> Option<String> {
        db.read(move |conn| {
            Ok(conn.query_row(
                "SELECT graph_id FROM messages WHERE id = ?1",
                params![draft_id],
                |row| row.get::<_, Option<String>>(0),
            )?)
        })
        .await
        .unwrap()
    }

    #[tokio::test]
    async fn graph_draft_upload_returns_id_and_stores_it() {
        let (_directory, db) = test_store().await;
        let draft_id = seed_graph_draft(&db, None).await;
        let drafts = FakeDrafts::new("graph-new");

        upload_draft_mime(
            &db,
            &save_action(draft_id),
            draft_id,
            &drafts,
            b"Message-ID: <draft-1@example.test>\r\n\r\nbody",
        )
        .await
        .unwrap();

        assert_eq!(drafts.calls(), vec!["upload".to_string()]);
        assert_eq!(
            stored_graph_id(&db, draft_id).await.as_deref(),
            Some("graph-new")
        );
    }

    #[tokio::test]
    async fn graph_draft_replace_deletes_old_then_uploads() {
        let (_directory, db) = test_store().await;
        let draft_id = seed_graph_draft(&db, Some("graph-old")).await;
        let drafts = FakeDrafts::new("graph-new");

        upload_draft_mime(
            &db,
            &save_action(draft_id),
            draft_id,
            &drafts,
            b"Message-ID: <draft-2@example.test>\r\n\r\nbody",
        )
        .await
        .unwrap();

        assert_eq!(
            drafts.calls(),
            vec!["discard:graph-old".to_string(), "upload".to_string()]
        );
        assert_eq!(
            stored_graph_id(&db, draft_id).await.as_deref(),
            Some("graph-new")
        );
    }

    #[tokio::test]
    async fn graph_draft_replace_tolerates_missing_old_draft() {
        let (_directory, db) = test_store().await;
        let draft_id = seed_graph_draft(&db, Some("graph-gone")).await;
        let drafts = FakeDrafts::new("graph-new").missing_old_draft();

        upload_draft_mime(
            &db,
            &save_action(draft_id),
            draft_id,
            &drafts,
            b"Message-ID: <draft-3@example.test>\r\n\r\nbody",
        )
        .await
        .unwrap();

        assert_eq!(
            drafts.calls(),
            vec!["discard:graph-gone".to_string(), "upload".to_string()]
        );
        assert_eq!(
            stored_graph_id(&db, draft_id).await.as_deref(),
            Some("graph-new")
        );
    }

    #[tokio::test]
    async fn graph_draft_upload_records_id_in_action_payload() {
        let (_directory, db) = test_store().await;
        let draft_id = seed_graph_draft(&db, None).await;
        let action_id = db
            .write(move |conn| {
                repo::actions::enqueue(
                    conn,
                    1,
                    "save_draft",
                    Some(draft_id),
                    None,
                    &json!({ "draftId": draft_id }),
                    None,
                )
            })
            .await
            .unwrap();
        let action = db
            .read(move |conn| Ok(repo::actions::get(conn, action_id)?))
            .await
            .unwrap()
            .unwrap();
        let drafts = FakeDrafts::new("graph-new");

        upload_draft_mime(
            &db,
            &action,
            draft_id,
            &drafts,
            b"Message-ID: <draft-4@example.test>\r\n\r\nbody",
        )
        .await
        .unwrap();

        let payload: String = db
            .read(move |conn| {
                Ok(conn.query_row(
                    "SELECT payload FROM pending_actions WHERE id = ?1",
                    params![action_id],
                    |row| row.get(0),
                )?)
            })
            .await
            .unwrap();
        let payload: serde_json::Value = serde_json::from_str(&payload).unwrap();
        assert_eq!(payload["graphMessageId"], "graph-new");
    }

    #[tokio::test]
    async fn graph_draft_retry_after_a_stored_id_does_not_upload_again() {
        let (_directory, db) = test_store().await;
        let draft_id = seed_graph_draft(&db, Some("graph-done")).await;
        let mut action = save_action(draft_id);
        action.payload["graphMessageId"] = json!("graph-done");
        let drafts = FakeDrafts::new("graph-unused");

        upload_draft_mime(
            &db,
            &action,
            draft_id,
            &drafts,
            b"Message-ID: <draft-5@example.test>\r\n\r\nbody",
        )
        .await
        .unwrap();

        assert!(drafts.calls().is_empty());
        assert_eq!(
            stored_graph_id(&db, draft_id).await.as_deref(),
            Some("graph-done")
        );
    }

    #[test]
    fn graph_draft_actions_are_not_local() {
        assert_eq!(plan_for("save_draft"), Plan::SaveDraft);
        assert_eq!(plan_for("delete_draft"), Plan::DeleteDraft);
        // The kinds that stay on the device are unchanged.
        assert_eq!(plan_for("snooze"), Plan::Local);
        assert_eq!(plan_for("append_sent"), Plan::Local);
    }
}

//! Sending from a Graph account: a queued draft, and the read receipts that
//! answer a request.
//!
//! The message goes out as the one RFC 5322 file the SMTP path builds, through
//! `sendMail`. Graph answers `202 Accepted` without naming the message, and
//! files a copy in the mailbox's Sent Items by itself, which sync brings in. So
//! the draft becomes the Sent row exactly as the SMTP path does it (same
//! Message-ID, original kept), with no Graph id yet: when sync meets the copy
//! in Sent Items it links it to that row (see `ingest::local_copy_of_sent`)
//! instead of adding a second one.

use super::super::plan::ORIGINAL_SUFFIX;
use super::tolerate_missing;
use crate::db::repo;
use crate::error::{CoreError, Result};
use crate::events::CoreEvent;
use crate::graphmail::GraphMailApi;
use crate::models::{AccountConfig, SenderDeliveryStatus, now_ms, roles};
use crate::queue::{Outgoing, build_outgoing, shared_outgoing};
use crate::sync::engine::SyncCtx;
use rusqlite::{OptionalExtension, params};
use tokio::time::{Duration, Instant};

/// How long to wait before each look in Sent Items for a message whose send
/// ended without an answer. Exchange files the copy some seconds after it takes
/// the message, so the looks are spaced out.
const SENT_COPY_WAITS: [Duration; 3] = [
    Duration::from_secs(3),
    Duration::from_secs(8),
    Duration::from_secs(20),
];
/// All the time the looks may take, whatever the requests add to the waits.
const SENT_COPY_BUDGET: Duration = Duration::from_secs(45);

/// Send the draft the `send` action names.
pub(super) async fn send_draft(
    ctx: &SyncCtx,
    config: &AccountConfig,
    api: &GraphMailApi,
    action: &repo::actions::PendingAction,
) -> Result<()> {
    let Some(draft_id) = action.payload["draftId"].as_i64() else {
        return Err(CoreError::NotFound("the draft of a queued send".into()));
    };
    let action_id = action.id;
    let account_id = config.id;
    // A note left by an earlier try belongs to that try: this one starts afresh.
    if action.payload["smtpEndOfData"].as_bool() == Some(true) {
        ctx.db
            .write(move |conn| repo::actions::forget_end_of_data(conn, action_id))
            .await?;
    }
    // A send queued before the account stopped sending fails for good.
    if !config.sends_mail() {
        return Err(CoreError::NotFound(format!(
            "a way to send mail for {}",
            config.email
        )));
    }
    tracing::info!(account_id, draft_id, "graph send: starting");

    // Another device's message, kept here as a draft: it goes out as that
    // device built it, protected there if at all.
    let shared = action.payload["asIs"].as_bool() == Some(true);
    let outgoing = match action.payload["syncedSend"].as_str().filter(|_| shared) {
        Some(sync_id) => shared_outgoing(&ctx.db, account_id, sync_id).await?,
        None => build_outgoing(&ctx.db, &ctx.paths, account_id, draft_id).await?,
    };
    let Outgoing {
        message_id: msg_id,
        raw,
        from,
        recipients,
        security_recipients,
        ..
    } = outgoing;
    let raw = if shared {
        raw
    } else {
        crate::mail_security::protect_draft(&ctx.db, account_id, draft_id, raw, security_recipients)
            .await?
    };
    if recipients.is_empty() {
        return Err(CoreError::NotFound("a recipient for the message".into()));
    }

    // Persist the exact protected MIME and the Message-ID before the request.
    // A retry then sends the same message, so the copy in Sent Items can be
    // recognized by its Message-ID. The file is the row's original for good
    // (it becomes the Sent row's), named like the originals sync downloads.
    let bare_id = msg_id.trim_matches(['<', '>']).to_owned();
    let raw_path = ctx
        .paths
        .mail_dir(account_id)
        .join(format!("{draft_id}.outgoing{ORIGINAL_SUFFIX}"));
    crate::file_io::write_atomic(&raw_path, &raw, "outgoing MIME snapshot").await?;
    let snapshot_path = raw_path.to_string_lossy().into_owned();
    let stable_id = bare_id.clone();
    let stored_path = snapshot_path.clone();
    let recorded_previous = action.payload["previousOriginal"]
        .as_str()
        .map(str::to_owned);
    // What the draft has before this send: the Graph id of a draft opened from
    // the mailbox's own Drafts folder (sync may link the row to another id once
    // the message is out, which must not be mistaken for it), and the original
    // it had, which the snapshot replaces. Whether an earlier try got as far as
    // the snapshot is read here too.
    let (server_draft, previous_original, prepared_before) = ctx
        .db
        .write(move |conn| {
            let (server_draft, previous): (Option<String>, Option<String>) = conn
                .query_row(
                    "SELECT graph_id, raw_path FROM messages WHERE id = ?1",
                    params![draft_id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .optional()?
                .unwrap_or_default();
            let prepared_before = previous.as_deref() == Some(stored_path.as_str());
            // A retry finds the snapshot where the first try left it, so the
            // original it replaced is remembered in the action.
            let previous_original = previous.filter(|path| *path != stored_path);
            if let Some(path) = &previous_original {
                conn.execute(
                    "UPDATE pending_actions SET payload = json_set(payload, '$.previousOriginal', ?2)
                     WHERE id = ?1",
                    params![action_id, path],
                )?;
            }
            conn.execute(
                "UPDATE messages SET message_id = ?2, raw_path = ?3 WHERE id = ?1",
                params![draft_id, stable_id, stored_path],
            )?;
            Ok((
                server_draft,
                previous_original.or(recorded_previous),
                prepared_before,
            ))
        })
        .await?;

    // Before anything is sent, Sent Items says whether this message went out
    // already: a try that stopped before it could tell (the app quit, the
    // answer was lost, the send was put off), or another of the user's devices
    // that took the message over. A message that has been prepared or tried
    // before is never sent again unblind, as a second copy can't be taken back.
    // A lookup that fails stops the send, to be tried again later; a lookup
    // that finds nothing is the all clear. Microsoft 365 files every message
    // sent through it in Sent Items.
    let must_look = action.payload["checkFirst"].as_bool() == Some(true)
        || prepared_before
        || action.attempts > 0;
    let already_sent = if must_look {
        in_sent_items(api, &bare_id).await?
    } else {
        false
    };

    if !already_sent {
        // A draft this device filed in the mailbox's Drafts folder gives that
        // copy up before the message goes out: a send whose local finish is
        // lost then leaves a draft that lives only here, which sync settles by
        // the copy in Sent Items. A copy the mailbox kept linked stays, and
        // `finish_sent` removes it once the send has ended.
        if let Some(graph_id) = server_draft.as_deref() {
            match crate::graphmail::drafts::discard(api, graph_id).await {
                Ok(()) | Err(CoreError::NotFound(_)) => {
                    let id = graph_id.to_owned();
                    ctx.db
                        .write(move |conn| {
                            conn.execute(
                                "UPDATE messages
                                 SET graph_id = NULL, graph_change_key = NULL
                                 WHERE id = ?1 AND graph_id = ?2",
                                params![draft_id, id],
                            )?;
                            Ok(())
                        })
                        .await?;
                }
                Err(error) => {
                    tracing::warn!(
                        account_id,
                        draft_id,
                        error = %error,
                        "could not remove the draft from the mailbox before sending"
                    );
                }
            }
        }
        // From here on Graph may take the message, whatever happens to this
        // device: a note of that is saved first, to stable storage, so a send
        // that stops before the answer comes, as when the app stops, is never
        // sent again by itself (see `repo::actions::recover_inflight`).
        ctx.db
            .write_durable(move |tx| repo::actions::note_end_of_data(tx, action_id))
            .await?;
        tracing::info!(
            account_id,
            recipients = recipients.len(),
            bytes = raw.len(),
            "graph send: dispatching",
        );
        match api.send_mime(&raw).await {
            Ok(()) => {}
            Err(CoreError::SendUncertain(note)) => {
                // The answer was lost. Sent Items says whether the message
                // went out, once Exchange has filed its copy there; if it never
                // shows, the message may still have gone out.
                if !wait_for_sent_copy(api, &bare_id).await {
                    return Err(CoreError::SendUncertain(note));
                }
                tracing::info!(account_id, draft_id, "graph send: the copy is in Sent Items");
            }
            Err(error) => {
                // Auth, throttling, a refusal or no network: Graph didn't take
                // the message, and the next try may send it.
                let _ = ctx
                    .db
                    .write(move |conn| repo::actions::forget_end_of_data(conn, action_id))
                    .await;
                return Err(error);
            }
        }
    }

    // Best effort: after Graph took the message, failing here must not make
    // the durable action retry and send the message twice.
    let sender = from.clone();
    if let Err(error) = ctx
        .db
        .write(move |conn| {
            repo::sender_identities::record_delivery(
                conn,
                account_id,
                &sender,
                SenderDeliveryStatus::Confirmed,
                None,
            )
        })
        .await
    {
        tracing::warn!(account_id, error = %error, "could not record sender delivery outcome");
    }
    // The message is out. Filing it here is one transaction; if that fails the
    // draft stays as it is (see `settle_unfiled`), never sent again.
    let sent = SentMessage {
        account_id,
        action_id,
        draft_id,
        message_id: bare_id,
        original_path: snapshot_path,
        previous_original,
        server_draft,
    };
    if let Err(error) = finish_sent(ctx, api, &sent, raw).await {
        tracing::warn!(account_id, draft_id, error = %error, "sent, but could not file the draft locally");
        settle_unfiled(ctx, &sent).await?;
    }
    tracing::info!(account_id, draft_id, "graph send: complete");
    Ok(())
}

/// The message went out but this device could not turn its draft into the Sent
/// row. The draft stays as it is, with the Message-ID it went out under (stored
/// before the send): that is what sync matches the copy in Sent Items by, and
/// sync then settles the draft as it would the row of a send it never saw
/// finish. The action ends only if that still holds, so it is never sent again;
/// otherwise nothing could tell this draft from a message that never went, and
/// the send ends as one that may have gone out, for the user to check in Sent.
async fn settle_unfiled(ctx: &SyncCtx, sent: &SentMessage) -> Result<()> {
    let draft_id = sent.draft_id;
    let message_id = sent.message_id.clone();
    let settled = ctx
        .db
        .read(move |conn| {
            // A draft that is gone has nothing left to settle.
            Ok(conn.query_row(
                "SELECT NOT EXISTS(SELECT 1 FROM messages WHERE id = ?1)
                     OR EXISTS(SELECT 1 FROM messages WHERE id = ?1 AND message_id = ?2)",
                params![draft_id, message_id],
                |row| row.get::<_, bool>(0),
            )?)
        })
        .await
        .unwrap_or(false);
    if settled {
        Ok(())
    } else {
        Err(CoreError::SendUncertain(
            "the message went out, but this device could not file it; check Sent before sending it again".into(),
        ))
    }
}

/// A message that went out.
struct SentMessage {
    account_id: i64,
    action_id: i64,
    draft_id: i64,
    /// Its Message-ID without angle brackets, the form `mail-parser` yields.
    message_id: String,
    /// The file holding the message as it was sent.
    original_path: String,
    /// The file the draft had before the send, which the row no longer refers to.
    previous_original: Option<String>,
    /// The Graph id the draft had before the send (see `send_draft`).
    server_draft: Option<String>,
}

/// What a finished send leaves to do outside its transaction.
struct Finished {
    thread_id: Option<i64>,
    /// Originals nothing refers to any more.
    unused_originals: Vec<String>,
    staged_paths: Vec<String>,
    /// The draft the mailbox itself still has, to remove.
    server_draft: Option<String>,
}

/// Turn a draft into the row of the message that was sent from it, as the SMTP
/// path does (`queue::send_action`): sent, read, in the Sent folder, dated
/// `sent_at`, with no UID, and its composer leftovers gone. Whatever else the
/// row says (its Message-ID, its original, its Graph id) is as it was.
///
/// This is only the local half, in the caller's transaction: it asks Graph
/// nothing and settles no request. It is the same for a send this device saw
/// finish and for one sync later finds in Sent Items under the draft's
/// Message-ID.
///
/// - The row is updated, `drafts_meta` goes, the staged draft attachments are
///   taken off it, the thread is recomputed, the row is indexed and its
///   recipients are learned as contacts (once, whoever gets there first).
/// - The draft's `send` actions that are still pending or in flight are done,
///   and so are those that ended as "may have gone out" (`uncertain`): the
///   message is known to have gone out now.
///
/// Returns the staged attachment paths the caller removes with
/// `crate::remove_staged_attachment` once the transaction commits. A draft
/// that isn't here any more gives none.
pub(crate) fn finish_draft_as_sent(
    tx: &rusqlite::Connection,
    draft_id: i64,
    sent_folder_id: i64,
    sent_at: i64,
) -> Result<Vec<String>> {
    let Some(row) = repo::messages::get_row(tx, draft_id)? else {
        return Ok(Vec::default());
    };
    tx.execute(
        "UPDATE messages SET is_draft = 0, is_outgoing = 1, is_read = 1,
                folder_id = ?2, uid = NULL, date = ?3
         WHERE id = ?1",
        params![draft_id, sent_folder_id, sent_at],
    )?;
    tx.execute(
        "DELETE FROM drafts_meta WHERE message_id = ?1",
        params![draft_id],
    )?;
    let staged_paths = repo::messages::take_draft_attachment_paths(tx, draft_id)?;
    if let Some(thread_id) = row.thread_id {
        repo::threads::recompute(tx, thread_id)?;
    }
    repo::search::index_message(tx, draft_id)?;
    repo::contacts::record_sent_recipients(tx, row.account_id, draft_id, sent_at)?;
    let mut stmt = tx.prepare(
        "SELECT id FROM pending_actions
         WHERE message_id = ?1 AND kind = 'send'
           AND (state IN ('pending', 'inflight')
                OR (state = 'failed' AND json_extract(payload, '$.uncertain') = 1))",
    )?;
    let sends = stmt
        .query_map(params![draft_id], |row| row.get::<_, i64>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    drop(stmt);
    for action_id in sends {
        repo::actions::set_state(tx, action_id, "done", None)?;
    }
    Ok(staged_paths)
}

/// The message went out: the draft becomes the row of the message sent, and
/// its action ends, in one commit. A restart then never sends it again.
///
/// The row is made as the SMTP path makes it (`queue::send_action`): sent, read,
/// in Sent, dated now, with the Message-ID and original of what went out. It has
/// no Graph id, which tells sync that the copy Exchange keeps in Sent Items is
/// the server side of this row. Where that copy is here already (a sync met it
/// before the send was seen to finish), the draft goes instead, as a second row
/// would show the message twice.
async fn finish_sent(
    ctx: &SyncCtx,
    api: &GraphMailApi,
    sent: &SentMessage,
    raw: Vec<u8>,
) -> Result<()> {
    let SentMessage {
        account_id,
        action_id,
        draft_id,
        ..
    } = *sent;
    let message_id = sent.message_id.clone();
    let original_path = sent.original_path.clone();
    let draft_server_id = sent.server_draft.clone();
    let sent_at = now_ms();
    let finished = ctx
        .db
        .write(move |conn| {
            let tx = conn.transaction()?;
            let Some(row) = repo::messages::get_row(&tx, draft_id)? else {
                // The draft was deleted while the message went out.
                repo::actions::set_state(&tx, action_id, "done", None)?;
                tx.commit()?;
                return Ok(Finished {
                    thread_id: None,
                    unused_originals: vec![original_path],
                    staged_paths: Vec::default(),
                    server_draft: draft_server_id,
                });
            };
            let current_id: Option<String> = tx.query_row(
                "SELECT graph_id FROM messages WHERE id = ?1",
                params![draft_id],
                |row| row.get(0),
            )?;
            // Only an id the draft already had names a draft in the mailbox. One
            // that sync linked to the row since is the Sent Items copy, which
            // stays.
            let server_draft = draft_server_id.filter(|id| current_id.as_ref() == Some(id));
            let sent_folder = repo::folders::by_role(&tx, account_id, roles::SENT)?.map(|f| f.id);
            let copy_is_here: bool = tx.query_row(
                "SELECT EXISTS(
                   SELECT 1 FROM messages m JOIN folders f ON f.id = m.folder_id
                   WHERE m.account_id = ?1 AND m.message_id = ?2 AND m.graph_id IS NOT NULL
                     AND m.id <> ?3 AND f.role = 'sent'
                 )",
                params![account_id, message_id, draft_id],
                |row| row.get(0),
            )?;
            let mut unused_originals: Vec<String> = Vec::with_capacity(2);
            let staged_paths = match sent_folder.filter(|_| !copy_is_here) {
                Some(sent_folder) => {
                    // The Message-ID and the original were stored before the
                    // send; they are set again so the row is right whatever
                    // happened to it since. A draft that was the mailbox's own
                    // gives up its id: the row now waits for the id of the copy
                    // in Sent Items.
                    tx.execute(
                        "UPDATE messages SET message_id = ?2, raw_path = ?3,
                                graph_id = CASE WHEN ?4 THEN NULL ELSE graph_id END,
                                graph_change_key =
                                    CASE WHEN ?4 THEN NULL ELSE graph_change_key END
                         WHERE id = ?1",
                        params![draft_id, message_id, original_path, server_draft.is_some()],
                    )?;
                    // The row keeps the body the composer stored, and a body
                    // that is there is what stops sync from storing the copy's
                    // over it. A row without one (a message another device
                    // scheduled) gets it from what was sent.
                    let has_body: bool = tx.query_row(
                        "SELECT EXISTS(
                           SELECT 1 FROM messages m JOIN message_bodies b ON b.message_id = m.id
                           WHERE m.id = ?1 AND m.body_state = 'cached'
                         )",
                        params![draft_id],
                        |row| row.get(0),
                    )?;
                    if !has_body {
                        let parsed = crate::sync::ingest::parse_or_text(&raw);
                        crate::sync::ingest::store_body(&tx, draft_id, &original_path, &parsed)?;
                    }
                    finish_draft_as_sent(&tx, draft_id, sent_folder, sent_at)?
                }
                None => {
                    // Sent Items brings the message in by itself.
                    repo::contacts::record_sent_recipients(&tx, account_id, draft_id, sent_at)?;
                    let staged_paths = repo::messages::take_draft_attachment_paths(&tx, draft_id)?;
                    repo::messages::delete(&tx, draft_id)?;
                    if let Some(thread_id) = row.thread_id {
                        repo::threads::recompute(&tx, thread_id)?;
                    }
                    unused_originals.push(original_path);
                    staged_paths
                }
            };
            // Delivery and its completion commit together. This narrows the
            // unavoidable window between the request and SQLite, and keeps a
            // restart from sending the message again.
            repo::actions::set_state(&tx, action_id, "done", None)?;
            tx.commit()?;
            Ok(Finished {
                thread_id: row.thread_id,
                unused_originals,
                staged_paths,
                server_draft,
            })
        })
        .await?;

    for path in finished.staged_paths {
        crate::remove_staged_attachment(&ctx.paths.draft_attachments_dir(), &path).await;
    }
    for path in finished.unused_originals {
        let _ = tokio::fs::remove_file(path).await;
    }
    // The original the draft had before the snapshot replaced it (a draft that
    // came from the mailbox's Drafts folder has one) is nothing's now.
    if let Some(path) = sent
        .previous_original
        .as_ref()
        .filter(|path| **path != sent.original_path)
    {
        let _ = tokio::fs::remove_file(path).await;
    }
    if let Some(graph_id) = finished.server_draft {
        // Best effort: a draft left in the mailbox is a nuisance, not a reason
        // to send the message again.
        if let Err(error) = tolerate_missing(api.delete_message(&graph_id).await) {
            tracing::warn!(account_id, error = %error, "could not remove the sent draft from the mailbox");
        }
    }
    if let Some(thread_id) = finished.thread_id {
        ctx.bus.emit(CoreEvent::MailUpdated {
            thread_ids: vec![thread_id],
        });
    }
    Ok(())
}

/// Whether Sent Items holds the message with this Message-ID: one exact
/// lookup, which the mailbox answers from its own index, not from what sync
/// has kept here.
async fn in_sent_items(api: &GraphMailApi, message_id: &str) -> Result<bool> {
    Ok(api.find_in_sent(message_id).await?.is_some())
}

/// Look in Sent Items for a message whose send ended without an answer, a few
/// times and later each time: Exchange files its copy there some seconds after
/// it takes the message, so a first look that comes up empty says little. A look
/// that fails counts as one that finds nothing. False once the budget is spent.
async fn wait_for_sent_copy(api: &GraphMailApi, message_id: &str) -> bool {
    let started = Instant::now();
    for wait in SENT_COPY_WAITS {
        if started.elapsed() + wait > SENT_COPY_BUDGET {
            break;
        }
        tokio::time::sleep(wait).await;
        if matches!(in_sent_items(api, message_id).await, Ok(true)) {
            return true;
        }
    }
    false
}

/// Send the read receipt `action` agreed to. Graph keeps no mark for an
/// answered request, so only the receipt goes, from the address the message
/// reached.
pub(super) async fn read_receipt(
    ctx: &SyncCtx,
    config: &AccountConfig,
    api: &GraphMailApi,
    action: &repo::actions::PendingAction,
) -> Result<()> {
    let (Some(message_id), true) = (
        action.message_id,
        action.payload["send"].as_bool() == Some(true),
    ) else {
        return Ok(());
    };
    let user_agreed = action.payload["userAgreed"].as_bool().unwrap_or(false);
    let Some(receipt) =
        crate::read_receipts::prepare(ctx, config.id, message_id, user_agreed).await?
    else {
        return Ok(());
    };
    match api.send_mime(&receipt.raw).await {
        // A second receipt would only annoy the sender; a lost one costs
        // nothing, so one that may have gone is not sent again.
        Err(CoreError::SendUncertain(_)) => {
            tracing::warn!(
                account_id = config.id,
                "read receipt outcome unknown; not sending it again"
            );
            Ok(())
        }
        other => other,
    }
}

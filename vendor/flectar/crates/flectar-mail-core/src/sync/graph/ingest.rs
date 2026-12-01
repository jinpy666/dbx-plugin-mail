//! What a round of a folder's change feed does to the account's mail: a
//! changed message that is here updates its flags, a gone one is removed, and
//! a new one is downloaded whole and stored like POP3 stores its mail (the
//! original on stable storage first, then one durable transaction).

use super::failures;
use super::plan::{self, Flags, ORIGINAL_SUFFIX, PendingFlags};
use crate::db::repo;
use crate::error::{CoreError, Result};
use crate::events::CoreEvent;
use crate::graphmail::search::SearchHit;
use crate::graphmail::{DeltaItem, GraphMailApi, GraphMessageMeta};
use crate::mime::ParsedHeaders;
use crate::models::{now_ms, roles};
use crate::sync::engine::SyncCtx;
use crate::sync::ingest::{self, Delivery, Importer};
use rusqlite::{Connection, OptionalExtension, params};
use std::collections::HashSet;
use std::path::PathBuf;
use tokio::task::JoinSet;

/// Downloads that fail to reach Graph in a row before the round gives up on
/// the rest, instead of waiting out each one's timeout.
const UNREACHABLE_ENDS_ROUND: u32 = 3;

/// Messages downloaded at once. Each is a whole message, so a few in flight
/// keep the link busy without holding many in memory.
const DOWNLOADS_IN_FLIGHT: usize = 3;

/// The folder a round reads and how to treat what it finds there.
#[derive(Debug, Clone)]
pub(super) struct Target {
    pub account_id: i64,
    pub folder_id: i64,
    pub folder_role: Option<&'static str>,
    pub graph_id: String,
    /// The round continues from a delta link, so what it finds arrived since
    /// the last one: rules sort it and it may notify. A round that starts
    /// over reads history, which stays quiet.
    pub arriving: bool,
    /// Mail received before this counts as caught up on, not as news
    /// (see `ingest::live_since`).
    pub live_since: i64,
    /// Someone asked for this check, so messages given up on are tried
    /// again (unless they were tried just now), not only when their turn
    /// comes.
    pub asked: bool,
}

/// What one page of a feed changed.
#[derive(Debug, Default)]
pub(super) struct Applied {
    pub tally: plan::RoundTally,
    pub thread_ids: Vec<i64>,
    pub fresh_threads: Vec<i64>,
}

impl Applied {
    fn touch(&mut self, thread_id: i64) {
        if !self.thread_ids.contains(&thread_id) {
            self.thread_ids.push(thread_id);
        }
    }
}

/// A message of the account that Graph names, as far as a round needs it.
struct Known {
    id: i64,
    thread_id: Option<i64>,
    folder_id: Option<i64>,
    flags: Flags,
    change_key: Option<String>,
    raw_path: Option<String>,
}

fn known(conn: &Connection, account_id: i64, graph_id: &str) -> Result<Option<Known>> {
    Ok(conn
        .query_row(
            "SELECT id, thread_id, folder_id, is_read, is_starred, graph_change_key, raw_path
             FROM messages WHERE account_id = ?1 AND graph_id = ?2 LIMIT 1",
            params![account_id, graph_id],
            |row| {
                Ok(Known {
                    id: row.get(0)?,
                    thread_id: row.get(1)?,
                    folder_id: row.get(2)?,
                    flags: Flags {
                        is_read: row.get::<_, i64>(3)? != 0,
                        is_starred: row.get::<_, i64>(4)? != 0,
                    },
                    change_key: row.get(5)?,
                    raw_path: row.get(6)?,
                })
            },
        )
        .optional()?)
}

/// The flags the user changed here that no queued action has told the server
/// of yet.
fn pending_flags(conn: &Connection, message_id: i64) -> Result<PendingFlags> {
    let (read, starred) = conn.query_row(
        "SELECT
           EXISTS(SELECT 1 FROM pending_actions
                  WHERE message_id = ?1 AND state IN ('pending', 'inflight')
                    AND kind IN ('mark_read', 'mark_unread')),
           EXISTS(SELECT 1 FROM pending_actions
                  WHERE message_id = ?1 AND state IN ('pending', 'inflight')
                    AND kind IN ('star', 'unstar'))",
        params![message_id],
        |row| Ok((row.get::<_, bool>(0)?, row.get::<_, bool>(1)?)),
    )?;
    Ok(PendingFlags { read, starred })
}

/// Whether a move of the message (also archiving, trashing, spam) is queued
/// or running, which leaves the server's copy where it was until it is done.
fn has_pending_move(conn: &Connection, message_id: i64) -> Result<bool> {
    Ok(conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM pending_actions
                       WHERE message_id = ?1 AND state IN ('pending', 'inflight')
                         AND kind IN ('move', 'archive', 'unarchive', 'trash', 'spam', 'not_spam'))",
        params![message_id],
        |row| row.get(0),
    )?)
}

fn set_identity(
    conn: &Connection,
    message_id: i64,
    graph_id: &str,
    change_key: Option<&str>,
) -> Result<()> {
    conn.execute(
        "UPDATE messages SET graph_id = ?2, graph_change_key = ?3 WHERE id = ?1",
        params![message_id, graph_id, change_key],
    )?;
    Ok(())
}

/// Stores a message a server search found as its header: the row a list
/// shows, without a body. Opening it fetches the body like any message whose
/// body is not cached here.
pub(super) fn store_search_hit(
    conn: &Connection,
    importer: &mut Importer,
    folder_id: i64,
    folder_role: Option<&'static str>,
    hit: &SearchHit,
) -> Result<i64> {
    let headers = ParsedHeaders {
        message_id: hit.internet_message_id.clone(),
        subject: hit.subject.clone(),
        from: hit.from.clone(),
        to: hit.to.clone(),
        cc: hit.cc.clone(),
        date_ms: hit.received_ms,
        ..ParsedHeaders::default()
    };
    let imported = importer.insert(
        conn,
        &headers,
        &Delivery {
            folder_id,
            folder_role,
            uid: None,
            received_ms: hit.received_ms,
            seen: hit.is_read,
            flagged: hit.flagged,
            draft: hit.is_draft,
            has_attachments: hit.has_attachments,
            size: None,
            receipt_handled: false,
        },
    )?;
    set_identity(conn, imported.message_id, &hit.id, None)?;
    repo::threads::recompute(conn, imported.thread_id)?;
    Ok(imported.message_id)
}

/// Applies what a page of the feed says about mail already here: removals and
/// changed flags. Returns the changes and the messages the page names that
/// aren't here yet, to be downloaded.
///
/// Idempotent: a page applied twice, as when a round starts over after a
/// failure, changes nothing the second time.
pub(super) async fn apply_known(
    ctx: &SyncCtx,
    target: &Target,
    items: Vec<DeltaItem>,
) -> Result<(Applied, Vec<GraphMessageMeta>)> {
    let target = target.clone();
    let (applied, unknown, stale_paths) = ctx
        .db
        .write(move |conn| {
            let tx = conn.transaction()?;
            let done = apply_page(&tx, &target, items)?;
            tx.commit()?;
            Ok(done)
        })
        .await?;
    for path in stale_paths {
        let _ = tokio::fs::remove_file(path).await;
    }
    Ok((applied, unknown))
}

/// The table's side of [`apply_known`]. Also returns the originals of the
/// removed messages, which go once the removal is committed.
pub(super) fn apply_page(
    tx: &Connection,
    target: &Target,
    items: Vec<DeltaItem>,
) -> Result<(Applied, Vec<GraphMessageMeta>, Vec<String>)> {
    let account_id = target.account_id;
    let mut applied = Applied::default();
    let mut unknown: Vec<GraphMessageMeta> = vec![];
    let mut named = HashSet::<String>::new();
    let mut stale_paths: Vec<String> = vec![];
    for item in items {
        match item {
            DeltaItem::Removed { id } => {
                // A message that is gone has nothing left to retry.
                failures::clear_message(tx, target.folder_id, plan::failure_key(&id))?;
                let Some(row) = known(tx, account_id, &id)? else {
                    continue;
                };
                // A row this device is about to create on the server isn't
                // what the feed means. A row filed elsewhere is the folder's
                // message too, gone from it now, unless the user's move of
                // it hasn't reached the server yet: the row then shows where
                // the user put it, and a move that completes gives it the id
                // it has at the destination.
                if repo::actions::has_pending_remote_creation(tx, row.id)?
                    || (row.folder_id != Some(target.folder_id)
                        && has_pending_move(tx, row.id)?)
                {
                    continue;
                }
                if let Some(thread_id) = row.thread_id {
                    applied.touch(thread_id);
                }
                stale_paths.extend(row.raw_path);
                repo::messages::delete(tx, row.id)?;
                if let Some(thread_id) = row.thread_id {
                    repo::threads::recompute(tx, thread_id)?;
                }
                applied.tally.removed += 1;
            }
            DeltaItem::Upsert(meta) => {
                let Some(row) = known(tx, account_id, &meta.id)? else {
                    // A message of another folder than the feed's is that
                    // folder's to bring in.
                    let elsewhere = !meta.parent_folder_id.is_empty()
                        && meta.parent_folder_id != target.graph_id;
                    if !elsewhere && named.insert(meta.id.clone()) {
                        unknown.push(meta);
                    }
                    continue;
                };
                let remote = Flags {
                    is_read: meta.is_read,
                    is_starred: meta.flagged,
                };
                let pending = pending_flags(tx, row.id)?;
                let mut changed = false;
                if let Some(merged) = plan::reconcile_flags(row.flags, remote, pending) {
                    repo::messages::set_flags(tx, row.id, merged.is_read, merged.is_starred)?;
                    if let Some(thread_id) = row.thread_id {
                        repo::threads::recompute(tx, thread_id)?;
                        applied.touch(thread_id);
                    }
                    changed = true;
                }
                if row.change_key.as_deref() != meta.change_key.as_deref() {
                    set_identity(tx, row.id, &meta.id, meta.change_key.as_deref())?;
                }
                if changed {
                    applied.tally.updated += 1;
                }
            }
        }
    }
    Ok((applied, unknown, stale_paths))
}

/// Downloads the messages `metas` and stores each, a few at a time. A message
/// that can't be had is counted as failed and left for the next round, which
/// the unchanged link makes sure of; the rest go on.
///
/// What gives up on a message is only its own, lasting failure (see
/// [`plan::is_deterministic_failure`]), and the failure is kept (see
/// [`failures`]) before the round counts the message as given up. A failure
/// that is about the moment never does: the round just runs again.
pub(super) async fn download_and_store(
    ctx: &SyncCtx,
    api: &GraphMailApi,
    target: &Target,
    metas: Vec<GraphMessageMeta>,
    applied: &mut Applied,
) -> Result<()> {
    let folder_id = target.folder_id;
    let now = now_ms();
    let records = ctx
        .db
        .read(move |conn| failures::of_folder(conn, folder_id))
        .await?;
    // Messages given up on earlier are left alone until their turn.
    let (open, tombstoned): (Vec<_>, Vec<_>) = metas.into_iter().partition(|meta| {
        records.get(&plan::failure_key(&meta.id)).is_none_or(|record| {
            plan::standing(
                record.attempts,
                record.retry_at,
                record.tried_at,
                now,
                target.asked,
            ) == plan::Standing::Open
        })
    });
    applied.tally.skipped += tombstoned.len();
    let mut queue = open.into_iter();
    let mut downloads: JoinSet<(GraphMessageMeta, Result<Vec<u8>>)> = JoinSet::new();
    // The error that ends the round, rather than counting every remaining
    // message as failed.
    let mut fatal: Option<CoreError> = None;
    let mut unreachable_in_a_row = 0;
    loop {
        while fatal.is_none() && downloads.len() < DOWNLOADS_IN_FLIGHT {
            let Some(meta) = queue.next() else { break };
            let api = api.clone();
            downloads.spawn(crate::net::timeouts::inherit(async move {
                let raw = api.raw_message(&meta.id).await;
                (meta, raw)
            }));
        }
        let Some(joined) = downloads.join_next().await else {
            break;
        };
        let (meta, raw) = match joined {
            Ok(done) => done,
            Err(error) => {
                tracing::warn!(account_id = target.account_id, %error, "a Graph download stopped early");
                applied.tally.failed += 1;
                continue;
            }
        };
        let key = plan::failure_key(&meta.id);
        let result = match raw {
            Ok(raw) => store_new(ctx, target, &meta, raw).await,
            Err(error) => Err(error),
        };
        match result {
            Ok(stored) => {
                unreachable_in_a_row = 0;
                applied.tally.stored += usize::from(stored.stored);
                for thread_id in stored.thread_ids {
                    applied.touch(thread_id);
                }
                for thread_id in stored.fresh_threads {
                    if !applied.fresh_threads.contains(&thread_id) {
                        applied.fresh_threads.push(thread_id);
                    }
                }
                forget_failure(ctx, folder_id, key, records.contains_key(&key)).await;
            }
            Err(error) if plan::download_is_moot(&error) => {
                // Moved or deleted since the feed named it: a later round
                // tells where it went.
                tracing::debug!(account_id = target.account_id, "a Graph message is gone before it could be downloaded");
                forget_failure(ctx, folder_id, key, records.contains_key(&key)).await;
            }
            Err(error) => {
                // A rate limit or a lost sign-in ends the round, and so does
                // Graph being out of reach for several messages in a row; a
                // message that alone can't be had is left for the next round.
                let fault = plan::fault_of(&error);
                let unreachable = fault == plan::Fault::Network
                    && !matches!(error, CoreError::ResponseTooLarge { .. });
                if unreachable {
                    unreachable_in_a_row += 1;
                }
                let ends_round = match fault {
                    plan::Fault::Limited | plan::Fault::Configuration => true,
                    _ => {
                        unreachable
                            && (unreachable_in_a_row >= UNREACHABLE_ENDS_ROUND
                                || matches!(error, CoreError::Offline))
                    }
                };
                if ends_round {
                    applied.tally.failed += 1;
                    fatal.get_or_insert(error);
                    continue;
                }
                let deterministic = plan::is_deterministic_failure(&error);
                tracing::warn!(account_id = target.account_id, deterministic, %error, "could not store a Graph message; the round runs again");
                match note_failure(ctx, target, key, &error, deterministic).await {
                    Some(attempts) if deterministic && attempts >= plan::GIVE_UP_AFTER => {
                        tracing::warn!(account_id = target.account_id, "giving up on a Graph message that cannot be downloaded; it is tried again later");
                        applied.tally.given_up += 1;
                    }
                    _ => applied.tally.failed += 1,
                }
            }
        }
    }
    match fatal {
        Some(error) => Err(error),
        None => Ok(()),
    }
}

/// Shows that a message couldn't be had, in the account's sync status. Graph
/// has no UIDs, so a failure is told apart by a number made of the message's
/// id. Returns the number of failures that count, or `None` when the record
/// could not be kept (the message then isn't given up on).
async fn note_failure(
    ctx: &SyncCtx,
    target: &Target,
    key: i64,
    error: &CoreError,
    deterministic: bool,
) -> Option<i64> {
    let folder_id = target.folder_id;
    let message = error.to_string();
    let noted = ctx
        .db
        .write(move |conn| failures::record(conn, folder_id, key, &message, deterministic, now_ms()))
        .await;
    match noted {
        Ok(attempts) => Some(attempts),
        Err(error) => {
            tracing::warn!(%error, "could not note a failed Graph download");
            None
        }
    }
}

/// The message is here or gone: drops its failure record, if it had one.
async fn forget_failure(ctx: &SyncCtx, folder_id: i64, key: i64, recorded: bool) {
    if !recorded {
        return;
    }
    let cleared = ctx
        .db
        .write(move |conn| failures::clear_message(conn, folder_id, key))
        .await;
    if let Err(error) = cleared {
        tracing::debug!(%error, "could not drop the note of a Graph download that went through");
    }
}

/// Mail rows of the folder that the server is expected to have: from Graph,
/// received inside the window the folder is read for.
const WINDOW_ROWS: &str = "m.folder_id = ?1 AND m.account_id = ?2 AND m.graph_id IS NOT NULL
     AND (?3 IS NULL OR COALESCE(m.internal_date, m.date) >= ?3)";

/// How many rows of the folder a fresh read of it should have named.
pub(super) async fn rows_in_window(
    ctx: &SyncCtx,
    target: &Target,
    since_ms: Option<i64>,
) -> Result<usize> {
    let (folder_id, account_id) = (target.folder_id, target.account_id);
    let count: i64 = ctx
        .db
        .read(move |conn| {
            Ok(conn.query_row(
                &format!("SELECT COUNT(*) FROM messages m WHERE {WINDOW_ROWS}"),
                params![folder_id, account_id, since_ms],
                |row| row.get(0),
            )?)
        })
        .await?;
    Ok(usize::try_from(count).unwrap_or_default())
}

/// Rows read at a time by [`sweep`].
const SWEEP_BATCH: i64 = 200;

/// Removes the mail of the folder that a complete, fresh read of it didn't
/// name, inside the window it was read for: while the feed had no link to
/// follow (it expired, or the window grew), the server's deletions and moves
/// were never told, and this is where they show. `seen` holds the keys (see
/// [`plan::failure_key`]) of what the read named. A row that is still to be
/// told to the server (a queued action) stays, as does anything that isn't
/// from Graph. Done a batch to a transaction.
pub(super) async fn sweep(
    ctx: &SyncCtx,
    target: &Target,
    since_ms: Option<i64>,
    seen: std::sync::Arc<HashSet<i64>>,
) -> Result<Applied> {
    let (folder_id, account_id) = (target.folder_id, target.account_id);
    let mut applied = Applied::default();
    let mut after = 0_i64;
    loop {
        let seen = seen.clone();
        let (last, scanned, deleted, thread_ids, stale_paths) = ctx
            .db
            .write(move |conn| {
                let tx = conn.transaction()?;
                let rows = {
                    let mut stmt = tx.prepare(&format!(
                        "SELECT m.id, m.graph_id, m.thread_id, m.raw_path FROM messages m
                         WHERE {WINDOW_ROWS} AND m.id > ?4
                           AND NOT EXISTS (SELECT 1 FROM pending_actions p
                                           WHERE p.message_id = m.id
                                             AND p.state IN ('pending', 'inflight'))
                         ORDER BY m.id LIMIT ?5"
                    ))?;
                    stmt.query_map(
                        params![folder_id, account_id, since_ms, after, SWEEP_BATCH],
                        |row| {
                            Ok((
                                row.get::<_, i64>(0)?,
                                row.get::<_, String>(1)?,
                                row.get::<_, Option<i64>>(2)?,
                                row.get::<_, Option<String>>(3)?,
                            ))
                        },
                    )?
                    .collect::<rusqlite::Result<Vec<_>>>()?
                };
                let scanned = rows.len() as i64;
                let last = rows.last().map_or(after, |row| row.0);
                let mut thread_ids: Vec<i64> = vec![];
                let mut stale_paths: Vec<String> = vec![];
                let mut deleted = 0_usize;
                for (id, graph_id, thread_id, raw_path) in rows {
                    if seen.contains(&plan::failure_key(&graph_id)) {
                        continue;
                    }
                    deleted += 1;
                    stale_paths.extend(raw_path);
                    repo::messages::delete(&tx, id)?;
                    if let Some(thread_id) = thread_id {
                        repo::threads::recompute(&tx, thread_id)?;
                        if !thread_ids.contains(&thread_id) {
                            thread_ids.push(thread_id);
                        }
                    }
                }
                tx.commit()?;
                Ok((last, scanned, deleted, thread_ids, stale_paths))
            })
            .await?;
        applied.tally.removed += deleted;
        for path in stale_paths {
            let _ = tokio::fs::remove_file(path).await;
        }
        for thread_id in thread_ids {
            applied.touch(thread_id);
        }
        if scanned < SWEEP_BATCH {
            return Ok(applied);
        }
        after = last;
    }
}

/// What storing one message did.
struct Stored {
    /// A message row was added (not adopted, not already here).
    stored: bool,
    thread_ids: Vec<i64>,
    fresh_threads: Vec<i64>,
}

/// What the transaction that stores a message left behind.
pub(super) struct Committed {
    message_id: i64,
    /// The original just written is the one the row keeps.
    keeps_file: bool,
    /// A message row was added.
    added: bool,
    thread_ids: Vec<i64>,
    fresh_threads: Vec<i64>,
    /// Staged draft attachments the transaction released, to remove once it
    /// has committed.
    staged_paths: Vec<String>,
}

fn new_original_path(ctx: &SyncCtx, account_id: i64) -> PathBuf {
    ctx.paths
        .mail_dir(account_id)
        .join(format!("{:032x}{ORIGINAL_SUFFIX}", rand::random::<u128>()))
}

/// A row this device made for mail the account sent, which the server's copy
/// in Sent Items stands for.
fn local_copy_of_sent(
    conn: &Connection,
    account_id: i64,
    message_id: &str,
) -> Result<Option<(i64, Option<i64>, String)>> {
    Ok(conn
        .query_row(
            "SELECT id, thread_id, body_state FROM messages
             WHERE account_id = ?1 AND message_id = ?2 AND graph_id IS NULL
               AND is_outgoing = 1 AND is_draft = 0
             ORDER BY id LIMIT 1",
            params![account_id, message_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?)
}

/// A draft of this device whose message went out (its Message-ID is in Sent
/// Items) but that never became the Sent row: a crash, or an error the send
/// swallowed. Only a draft that is local to this device counts: one the
/// server has too (it has a Graph id) is the server's own draft.
fn unfinished_send(
    conn: &Connection,
    account_id: i64,
    message_id: &str,
) -> Result<Option<(i64, Option<i64>, String)>> {
    Ok(conn
        .query_row(
            "SELECT id, thread_id, body_state FROM messages
             WHERE account_id = ?1 AND message_id = ?2 AND graph_id IS NULL
               AND is_draft = 1
             ORDER BY id LIMIT 1",
            params![account_id, message_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?)
}

/// The row that the server's Sent Items copy `meta` stands for, if this
/// device made one: the Sent row of mail sent from here, or the draft of a
/// send that went out without the draft being filed as sent (the copy
/// proves it went). The row becomes the server side of the copy, not a
/// second row.
fn adopt_sent_copy(
    tx: &rusqlite::Transaction,
    target: &Target,
    meta: &GraphMessageMeta,
    parsed: &crate::mime::ParsedBody,
    path: &str,
) -> Result<Option<Committed>> {
    let account_id = target.account_id;
    let Some(message_id) = parsed.headers.message_id.as_deref() else {
        return Ok(None);
    };
    let (local_id, thread_id, body_state, staged_paths) =
        if let Some((id, thread_id, body_state)) = local_copy_of_sent(tx, account_id, message_id)? {
            // It lives where the server keeps its copy, which is where later
            // moves start from.
            tx.execute(
                "UPDATE messages SET folder_id = ?2 WHERE id = ?1",
                params![id, target.folder_id],
            )?;
            (id, thread_id, body_state, vec![])
        } else if let Some((id, thread_id, body_state)) =
            unfinished_send(tx, account_id, message_id)?
        {
            // The same as when the send finishes here: the draft is the Sent
            // row, its send actions are done (it is never sent again), and
            // the staged attachments go.
            let sent_at = meta.received_ms.unwrap_or_else(now_ms);
            let staged = super::actions::finish_draft_as_sent(tx, id, target.folder_id, sent_at)?;
            tracing::info!(account_id, "settled a draft whose message is in Sent Items");
            (id, thread_id, body_state, staged)
        } else {
            return Ok(None);
        };
    set_identity(tx, local_id, &meta.id, meta.change_key.as_deref())?;
    let keeps_file = body_state != "cached";
    if keeps_file {
        ingest::store_body(tx, local_id, path, parsed)?;
    }
    Ok(Some(Committed {
        message_id: local_id,
        keeps_file,
        added: false,
        thread_ids: thread_id.into_iter().collect(),
        fresh_threads: vec![],
        staged_paths,
    }))
}

/// The transaction that makes a downloaded message part of the account:
/// its row, its body, and what the account does about new mail. `None` when
/// the message is here already.
pub(super) fn commit_message(
    tx: &rusqlite::Transaction,
    target: &Target,
    meta: &GraphMessageMeta,
    parsed: &crate::mime::ParsedBody,
    header_fields: Option<Vec<(String, String)>>,
    path: &str,
    size: Option<i64>,
) -> Result<Option<Committed>> {
    let account_id = target.account_id;
    // An earlier round that failed after this message may have stored it
    // already.
    if known(tx, account_id, &meta.id)?.is_some() {
        return Ok(None);
    }
    // Only the server's own Sent Items copy stands for what was sent from
    // here: a message in any other folder that merely repeats a Message-ID
    // (anyone who was sent it knows it) must not take over the row, and
    // neither may a draft.
    if target.folder_role == Some(roles::SENT)
        && !meta.is_draft
        && let Some(adopted) = adopt_sent_copy(tx, target, meta, parsed, path)?
    {
        return Ok(Some(adopted));
    }
    let arriving = target.arriving;
    // Only the Inbox announces new mail, as in the other protocols.
    let live = arriving
        && target.folder_role == Some(roles::INBOX)
        && meta
            .received_ms
            .is_some_and(|received| received >= target.live_since);
    let mut importer = Importer::new(tx, account_id)?;
    let imported = importer.insert(
        tx,
        &parsed.headers,
        &Delivery {
            folder_id: target.folder_id,
            folder_role: target.folder_role,
            uid: None,
            received_ms: meta.received_ms,
            seen: meta.is_read,
            flagged: meta.flagged,
            draft: meta.is_draft,
            has_attachments: parsed
                .attachments
                .iter()
                .any(|attachment| !attachment.is_inline),
            size,
            // Graph keeps no keyword for it; this device records the answer.
            receipt_handled: false,
        },
    )?;
    set_identity(tx, imported.message_id, &meta.id, meta.change_key.as_deref())?;
    let receipt_threads = ingest::store_body(tx, imported.message_id, path, parsed)?;
    repo::threads::recompute(tx, imported.thread_id)?;
    // Mail from a blocked sender goes to Spam as it arrives. Then rules sort
    // new mail, and what they file away or mark read stays silent.
    if !crate::turn_away(tx, imported.message_id)? {
        let sorted = if arriving {
            // The whole message is here: nothing waits.
            crate::rules::Sorter::load(tx, account_id)?.arrived(
                tx,
                imported.message_id,
                crate::rules::Arrival {
                    headers: header_fields,
                    text: parsed.text.clone(),
                    attachments_known: true,
                },
            )?
        } else {
            Default::default()
        };
        if !sorted.unwanted {
            importer.learn_contacts(tx, &parsed.headers, &imported)?;
        }
        importer.announce(tx, &imported, live && !sorted.silent())?;
    }
    let message_id = imported.message_id;
    let (mut thread_ids, fresh_threads) = importer.finish(tx)?;
    for thread_id in receipt_threads {
        if !thread_ids.contains(&thread_id) {
            thread_ids.push(thread_id);
        }
    }
    Ok(Some(Committed {
        message_id,
        keeps_file: true,
        added: true,
        thread_ids,
        fresh_threads,
        staged_paths: vec![],
    }))
}

/// Keeps a downloaded message: its original on stable storage first, then one
/// durable transaction that makes it part of the account.
async fn store_new(
    ctx: &SyncCtx,
    target: &Target,
    meta: &GraphMessageMeta,
    raw: Vec<u8>,
) -> Result<Stored> {
    let account_id = target.account_id;
    let size = i64::try_from(raw.len()).ok();
    let (parsed, raw) = tokio::task::spawn_blocking(move || (ingest::parse_or_text(&raw), raw))
        .await
        .map_err(|error| CoreError::Other(error.to_string()))?;
    let path = new_original_path(ctx, account_id);
    crate::file_io::write_durable(&path, &raw, "Graph message").await?;
    // Rules on any header read them from the original (#238).
    let header_fields = target.arriving.then(|| crate::mime::header_fields(&raw));
    drop(raw);
    let calendar_events = ingest::calendar_parts(&parsed);
    let path_string = path.to_string_lossy().into_owned();
    let meta = meta.clone();
    let target = target.clone();
    let committed = ctx
        .db
        .write_durable(move |tx| {
            commit_message(tx, &target, &meta, &parsed, header_fields, &path_string, size)
        })
        .await;
    let committed = match committed {
        Ok(Some(committed)) => committed,
        Ok(None) => {
            let _ = tokio::fs::remove_file(&path).await;
            return Ok(Stored {
                stored: false,
                thread_ids: vec![],
                fresh_threads: vec![],
            });
        }
        Err(error) => {
            let _ = tokio::fs::remove_file(&path).await;
            return Err(error);
        }
    };
    if !committed.keeps_file {
        let _ = tokio::fs::remove_file(&path).await;
    }
    for staged in &committed.staged_paths {
        crate::remove_staged_attachment(&ctx.paths.draft_attachments_dir(), staged).await;
    }
    if committed.added
        && let Err(error) = ingest::store_calendar_events(
            ctx,
            account_id,
            vec![(committed.message_id, calendar_events)],
            ingest::Arrival::Received,
        )
        .await
    {
        tracing::warn!(account_id, message_id = committed.message_id, %error, "could not record a Graph message's invitations");
    }
    Ok(Stored {
        stored: committed.added,
        thread_ids: committed.thread_ids,
        fresh_threads: committed.fresh_threads,
    })
}

/// What a message that has no body here yet needs to get one: its Graph id,
/// when it is still a message of the account.
pub(super) fn body_wanted(
    conn: &Connection,
    message_id: i64,
) -> Result<Option<(i64, String)>> {
    Ok(conn
        .query_row(
            "SELECT account_id, graph_id FROM messages
             WHERE id = ?1 AND graph_id IS NOT NULL AND body_state <> 'cached'",
            params![message_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?)
}

/// Stores the original of a message that has none yet, such as one whose
/// download failed earlier, and shows it to whoever waits for it. Returns the
/// threads that now show it.
pub(super) async fn store_body_of(
    ctx: &SyncCtx,
    account_id: i64,
    message_id: i64,
    raw: Vec<u8>,
) -> Result<Vec<i64>> {
    let (parsed, raw) = tokio::task::spawn_blocking(move || (ingest::parse_or_text(&raw), raw))
        .await
        .map_err(|error| CoreError::Other(error.to_string()))?;
    let path = new_original_path(ctx, account_id);
    crate::file_io::write_durable(&path, &raw, "Graph message").await?;
    drop(raw);
    let calendar_events = ingest::calendar_parts(&parsed);
    let path_string = path.to_string_lossy().into_owned();
    let stored = ctx
        .db
        .write_durable(move |tx| {
            let still_wanted: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM messages WHERE id = ?1 AND body_state <> 'cached')",
                params![message_id],
                |row| row.get(0),
            )?;
            if !still_wanted {
                return Ok(None);
            }
            let mut thread_ids = ingest::store_body(tx, message_id, &path_string, &parsed)?;
            let thread_id: Option<i64> = tx.query_row(
                "SELECT thread_id FROM messages WHERE id = ?1",
                params![message_id],
                |row| row.get(0),
            )?;
            if let Some(thread_id) = thread_id {
                repo::threads::recompute(tx, thread_id)?;
                thread_ids.push(thread_id);
            }
            Ok(Some(thread_ids))
        })
        .await;
    match stored {
        Ok(Some(thread_ids)) => {
            if let Err(error) = ingest::store_calendar_events(
                ctx,
                account_id,
                vec![(message_id, calendar_events)],
                ingest::Arrival::Received,
            )
            .await
            {
                tracing::warn!(account_id, message_id, %error, "could not record a Graph message's invitations");
            }
            Ok(thread_ids)
        }
        Ok(None) => {
            let _ = tokio::fs::remove_file(&path).await;
            Ok(vec![])
        }
        Err(error) => {
            let _ = tokio::fs::remove_file(&path).await;
            Err(error)
        }
    }
}

/// Tells the app what a page of a feed changed.
pub(super) fn publish(ctx: &SyncCtx, account_id: i64, applied: &Applied) {
    if !applied.thread_ids.is_empty() {
        ctx.bus.emit(CoreEvent::MailUpdated {
            thread_ids: applied.thread_ids.clone(),
        });
    }
    if !applied.fresh_threads.is_empty() {
        ctx.bus.emit(CoreEvent::MailNew {
            account_id,
            thread_ids: applied.fresh_threads.clone(),
        });
    }
}

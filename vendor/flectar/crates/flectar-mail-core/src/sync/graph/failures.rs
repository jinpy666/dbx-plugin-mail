//! What the sync of a Graph account remembers of messages it couldn't
//! download. The records live in `sync_failures` (the header stage, which
//! IMAP uses for the same purpose), keyed by the folder and a number made of
//! the message's Graph id (see [`plan::failure_key`]) since Graph has no UIDs.
//!
//! A record of a failure that will come again (see
//! [`plan::is_deterministic_failure`]) counts toward giving up. Once the
//! count is reached, the record is a tombstone: it is kept, so the folder's
//! delta link may move past the message without the message being forgotten,
//! and the message is tried again only when its turn comes (see
//! [`plan::standing`]). Failures that are about the moment never count.

use super::plan;
use crate::error::Result;
use rusqlite::{Connection, OptionalExtension, params};
use std::collections::{HashMap, HashSet};

/// A message's record, as far as a round needs it.
#[derive(Debug, Clone, Copy)]
pub(super) struct Record {
    pub attempts: i64,
    pub retry_at: Option<i64>,
    pub tried_at: i64,
}

/// The records of a folder, by the key of the message.
pub(super) fn of_folder(conn: &Connection, folder_id: i64) -> Result<HashMap<i64, Record>> {
    let mut stmt = conn.prepare(
        "SELECT uid, attempts, next_retry_at, updated_at FROM sync_failures
         WHERE folder_id = ?1 AND stage = 'header' AND uid IS NOT NULL",
    )?;
    let rows = stmt
        .query_map(params![folder_id], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                Record {
                    attempts: row.get(1)?,
                    retry_at: row.get(2)?,
                    tried_at: row.get(3)?,
                },
            ))
        })?
        .collect::<rusqlite::Result<HashMap<_, _>>>()?;
    Ok(rows)
}

/// Notes that a message failed once more. Returns the count of failures that
/// count, which is [`plan::GIVE_UP_AFTER`] or more for a message given up on.
pub(super) fn record(
    conn: &Connection,
    folder_id: i64,
    key: i64,
    error: &str,
    deterministic: bool,
    now_ms: i64,
) -> Result<i64> {
    let previous: Option<(i64, Option<i64>)> = conn
        .query_row(
            "SELECT attempts, next_retry_at FROM sync_failures
             WHERE folder_id = ?1 AND stage = 'header' AND uid = ?2",
            params![folder_id, key],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let (attempts, retry_at) = plan::after_failure(previous, deterministic, now_ms);
    conn.execute(
        "INSERT INTO sync_failures (
             account_id, stage, folder_id, uid, attempts, next_retry_at, last_error,
             created_at, updated_at
         )
         SELECT account_id, 'header', id, ?2, ?3, ?4, ?5, ?6, ?6
         FROM folders WHERE id = ?1
         ON CONFLICT(folder_id, uid) WHERE stage = 'header' DO UPDATE SET
             attempts = excluded.attempts,
             next_retry_at = excluded.next_retry_at,
             last_error = excluded.last_error,
             updated_at = excluded.updated_at",
        params![folder_id, key, attempts, retry_at, error, now_ms],
    )?;
    Ok(attempts)
}

/// The message is here, or gone from the server: nothing is left to retry.
pub(super) fn clear_message(conn: &Connection, folder_id: i64, key: i64) -> Result<()> {
    conn.execute(
        "DELETE FROM sync_failures
         WHERE folder_id = ?1 AND stage = 'header' AND uid = ?2",
        params![folder_id, key],
    )?;
    Ok(())
}

/// A round of the folder ended with everything in place: failures that
/// haven't been given up on belong to messages that are gone since, or the
/// round would have stored them. Tombstones stay.
pub(super) fn clear_open(conn: &Connection, folder_id: i64) -> Result<()> {
    conn.execute(
        "DELETE FROM sync_failures
         WHERE folder_id = ?1 AND stage = 'header' AND attempts < ?2",
        params![folder_id, plan::GIVE_UP_AFTER],
    )?;
    Ok(())
}

/// A fresh read of the folder named every message it has, and `seen` holds
/// their keys: a tombstone of a message it didn't name is of a message that
/// is gone, and goes with it. Returns how many went.
pub(super) fn prune_tombstones(
    conn: &Connection,
    folder_id: i64,
    seen: &HashSet<i64>,
) -> Result<usize> {
    let mut stmt = conn.prepare(
        "SELECT uid FROM sync_failures
         WHERE folder_id = ?1 AND stage = 'header' AND attempts >= ?2 AND uid IS NOT NULL",
    )?;
    let gone: Vec<i64> = stmt
        .query_map(params![folder_id, plan::GIVE_UP_AFTER], |row| row.get(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?
        .into_iter()
        .filter(|key| !seen.contains(key))
        .collect();
    drop(stmt);
    for key in &gone {
        clear_message(conn, folder_id, *key)?;
    }
    Ok(gone.len())
}

/// Whether a message of the folder that was given up on may be tried again
/// now (its turn came, or someone asked and it wasn't tried just now). The
/// folder is then read again from its start, since its feed won't name the
/// message.
pub(super) fn retry_due(
    conn: &Connection,
    folder_id: i64,
    now_ms: i64,
    asked: bool,
) -> Result<bool> {
    Ok(of_folder(conn, folder_id)?.values().any(|record| {
        record.attempts >= plan::GIVE_UP_AFTER
            && plan::standing(record.attempts, record.retry_at, record.tried_at, now_ms, asked)
                == plan::Standing::Open
    }))
}

/// How many of the account's messages couldn't be downloaded and haven't
/// been since: failures that count, failures that don't, and tombstones.
pub(super) fn outstanding(conn: &Connection, account_id: i64) -> Result<usize> {
    let count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM sync_failures WHERE account_id = ?1 AND stage = 'header'",
        params![account_id],
        |row| row.get(0),
    )?;
    Ok(usize::try_from(count).unwrap_or_default())
}

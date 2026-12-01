//! The folders of a Graph account: the listing the server gives is mirrored
//! into the `folders` table, which also keeps each folder's delta link.

use super::plan;
use crate::db::repo;
use crate::error::Result;
use crate::graphmail::GraphMailApi;
use crate::sync::engine::SyncCtx;
use rusqlite::{OptionalExtension, Transaction, params};
use std::collections::{HashMap, HashSet};

/// A folder a cycle follows, as the listing and the table describe it.
#[derive(Debug, Clone)]
pub(super) struct Listed {
    pub folder_id: i64,
    pub graph_id: String,
    pub path: String,
    pub role: Option<&'static str>,
    /// Where the folder's next round continues from; `None` before its
    /// first round.
    pub delta_link: Option<String>,
    /// What the server counted in the folder when it was listed.
    pub total: i64,
    pub unread: i64,
}

/// Mirrors the mailbox's folders into the account and returns those to
/// follow, the Inbox first. A folder the server no longer lists keeps its row
/// when mail is still filed there, marked as gone from the server.
pub(super) async fn sync_folders(
    ctx: &SyncCtx,
    account_id: i64,
    api: &GraphMailApi,
) -> Result<Vec<Listed>> {
    let listing = api.list_folders().await?;
    let (followed, changed) = ctx
        .db
        .write(move |conn| {
            let tx = conn.transaction()?;
            let outcome = apply_listing(&tx, account_id, &listing)?;
            tx.commit()?;
            Ok(outcome)
        })
        .await?;
    if changed {
        // The sidebar draws the folders from the table.
        ctx.bus
            .emit(crate::events::CoreEvent::MailUpdated { thread_ids: vec![] });
    }
    Ok(followed)
}

struct Row {
    id: i64,
    graph_id: Option<String>,
    path: String,
    role: Option<String>,
    parent_id: Option<i64>,
    missing: bool,
}

/// The table's side of [`sync_folders`]. Returns the folders to follow and
/// whether the listing changed what the account shows.
fn apply_listing(
    tx: &Transaction,
    account_id: i64,
    listing: &[crate::graphmail::GraphFolder],
) -> Result<(Vec<Listed>, bool)> {
    let paths = plan::folder_paths(listing);
    let mut rows = {
        let mut stmt = tx.prepare(
            "SELECT id, graph_id, path, role, parent_id, missing_on_server FROM folders
             WHERE account_id = ?1",
        )?;
        stmt.query_map(params![account_id], |row| {
            Ok(Row {
                id: row.get(0)?,
                graph_id: row.get(1)?,
                path: row.get(2)?,
                role: row.get(3)?,
                parent_id: row.get(4)?,
                missing: row.get::<_, i64>(5)? != 0,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?
    };
    let mut changed = false;
    let mut local_ids: HashMap<&str, i64> = HashMap::new();
    let mut followed: Vec<Listed> = Vec::with_capacity(listing.len());
    // Hidden and bookkeeping folders are neither kept nor reported missing.
    let mut listed_ids: HashSet<&str> = HashSet::new();
    for folder in listing {
        listed_ids.insert(folder.id.as_str());
        let path = &paths[&folder.id];
        if !plan::syncs(folder, path) {
            continue;
        }
        let role = plan::role_for(folder.well_known.as_deref());
        // Every listed folder may take children (Exchange allows subfolders
        // under Inbox); only a folder the account made itself may be renamed
        // or deleted.
        let renamable = i64::from(role.is_none());
        let parent_id = folder
            .parent_id
            .as_deref()
            .and_then(|parent| local_ids.get(parent).copied());
        let existing = rows
            .iter()
            .position(|row| row.graph_id.as_deref() == Some(folder.id.as_str()))
            // A row of this account that no server folder owns yet takes the
            // folder with the same path, such as one made before the first
            // listing.
            .or_else(|| {
                rows.iter()
                    .position(|row| row.graph_id.is_none() && row.path == *path)
            });
        let folder_id = match existing {
            Some(index) => {
                let row = &mut rows[index];
                let moved = row.path != *path
                    || row.role.as_deref() != role
                    || row.parent_id != parent_id
                    || row.missing;
                if row.path != *path {
                    // The path may belong to a row that is about to take
                    // another one, or to one the server no longer has.
                    let id = row.id;
                    tx.execute(
                        "UPDATE folders SET path = path || ' [moved ' || id || ']'
                         WHERE account_id = ?1 AND path = ?2 AND id <> ?3",
                        params![account_id, path, id],
                    )?;
                }
                tx.execute(
                    "UPDATE folders
                     SET graph_id = ?2, path = ?3, delimiter = '/', role = ?4,
                         detected_role = ?4, parent_id = ?5, selectable = 1,
                         can_create_children = 1, can_rename = ?6, can_delete = ?6,
                         missing_on_server = 0
                     WHERE id = ?1",
                    params![row.id, folder.id, path, role, parent_id, renamable],
                )?;
                row.graph_id = Some(folder.id.clone());
                row.path = path.clone();
                row.role = role.map(str::to_owned);
                row.parent_id = parent_id;
                row.missing = false;
                changed |= moved;
                row.id
            }
            None => {
                // A leftover under another name never blocks a new folder.
                tx.execute(
                    "UPDATE folders SET path = path || ' [moved ' || id || ']'
                     WHERE account_id = ?1 AND path = ?2",
                    params![account_id, path],
                )?;
                tx.execute(
                    "INSERT INTO folders (account_id, parent_id, path, delimiter, role,
                                          detected_role, selectable, can_create_children,
                                          can_rename, can_delete, graph_id)
                     VALUES (?1, ?2, ?3, '/', ?4, ?4, 1, 1, ?6, ?6, ?5)",
                    params![account_id, parent_id, path, role, folder.id, renamable],
                )?;
                let id = tx.last_insert_rowid();
                rows.push(Row {
                    id,
                    graph_id: Some(folder.id.clone()),
                    path: path.clone(),
                    role: role.map(str::to_owned),
                    parent_id,
                    missing: false,
                });
                changed = true;
                id
            }
        };
        local_ids.insert(folder.id.as_str(), folder_id);
        let delta_link: Option<String> = tx
            .query_row(
                "SELECT graph_delta_link FROM folders WHERE id = ?1",
                params![folder_id],
                |row| row.get(0),
            )
            .optional()?
            .flatten();
        followed.push(Listed {
            folder_id,
            graph_id: folder.id.clone(),
            path: path.clone(),
            role,
            delta_link,
            total: folder.total_items,
            unread: folder.unread_items,
        });
    }

    // Folders the server no longer has. Their mail stays until the user
    // decides about it; a folder without mail goes.
    for row in rows
        .iter()
        .filter(|row| !row.missing)
        .filter(|row| {
            row.graph_id
                .as_deref()
                .is_some_and(|graph_id| !listed_ids.contains(graph_id))
        })
    {
        let holds_mail: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM messages WHERE folder_id = ?1)",
            params![row.id],
            |r| r.get(0),
        )?;
        if holds_mail {
            tx.execute(
                "UPDATE folders SET missing_on_server = 1, graph_delta_link = NULL
                 WHERE id = ?1",
                params![row.id],
            )?;
        } else {
            tx.execute("DELETE FROM folders WHERE id = ?1", params![row.id])?;
        }
        changed = true;
    }
    followed.sort_by_key(|folder| plan::sync_rank(folder.role));
    Ok((followed, changed))
}

/// Remembers where a folder's next round starts (a link as `plan::encode_link`
/// makes it), or forgets it so that the next round starts over: the server no
/// longer has the state a link names, or the mail history grew.
pub(super) fn set_delta_link(
    tx: &rusqlite::Connection,
    folder_id: i64,
    link: Option<&str>,
) -> Result<()> {
    tx.execute(
        "UPDATE folders SET graph_delta_link = ?2 WHERE id = ?1",
        params![folder_id, link],
    )?;
    Ok(())
}

/// A round of the folder completed: its mail is all here, and the counts the
/// server gave for it tell how much unread mail is kept only there. Returns
/// whether that changed.
pub(super) fn note_caught_up(conn: &rusqlite::Connection, folder: &Listed) -> Result<bool> {
    conn.execute(
        "UPDATE folders SET backfill_done = 1 WHERE id = ?1 AND backfill_done = 0",
        params![folder.folder_id],
    )?;
    repo::folders::set_server_counts(
        conn,
        folder.folder_id,
        Some(folder.total),
        Some(folder.unread),
    )
}

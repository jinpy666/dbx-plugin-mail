//! A search of the mailbox on the server, for `Core::search_server`: what
//! Graph's `$search` finds, kept here as headers so the mail list can show
//! it, and the cursor the next page starts from.

use super::folders;
use super::ingest;
use crate::error::Result;
use crate::events::CoreEvent;
use crate::graphmail::search::{self, SearchHit};
use crate::graphmail::GraphMailApi;
use crate::models::{roles, AccountConfig, ServerSearchCursor};
use crate::search::Expr;
use crate::sync::engine::{ServerHits, SyncCtx, SERVER_SEARCH_PAGES};
use crate::sync::ingest::Importer;
use rusqlite::{params, Connection, OptionalExtension};
use std::collections::{HashMap, HashSet};

/// A local folder a hit is filed in: its id and the role it takes.
type LocalFolder = (i64, Option<&'static str>);

/// Searches the account's mailbox for `tree` from `cursor`: the newest
/// `limit` messages it finds, kept here as their headers.
pub(crate) async fn search_server(
    ctx: &SyncCtx,
    config: &AccountConfig,
    api: &GraphMailApi,
    tree: &Expr,
    cursor: &ServerSearchCursor,
    limit: usize,
) -> Result<ServerHits> {
    let account_id = config.id;
    let query = crate::search::server::graph(tree);
    let mut next_link = cursor.page_token.clone().filter(|token| !token.is_empty());
    let mut message_ids: Vec<i64> = Vec::new();
    let mut seen: HashSet<i64> = HashSet::new();
    for _ in 0..SERVER_SEARCH_PAGES {
        let page = search::search_page(api, &query, limit, next_link.as_deref()).await?;
        next_link = page.next.clone();
        if page.hits.is_empty() {
            break;
        }
        let (ids, added, thread_ids) = store_page(ctx, account_id, api, &page.hits).await?;
        for id in ids {
            if seen.insert(id) {
                message_ids.push(id);
            }
        }
        if !thread_ids.is_empty() {
            ctx.bus.emit(CoreEvent::MailUpdated { thread_ids });
        }
        // Nothing new on this page means the rest is mail kept here already;
        // ask again only when someone wants a later page.
        if next_link.is_none() || added == 0 {
            break;
        }
    }
    Ok(ServerHits {
        message_ids,
        next: next_link.map(|link| ServerSearchCursor {
            page_token: Some(link),
            ..ServerSearchCursor::default()
        }),
    })
}

/// Keeps the hits that aren't here already as header rows, and returns every
/// hit's local id in page order, how many were new, and the threads they
/// touched.
async fn store_page(
    ctx: &SyncCtx,
    account_id: i64,
    api: &GraphMailApi,
    hits: &[SearchHit],
) -> Result<(Vec<i64>, usize, Vec<i64>)> {
    let wanted = hits.iter().map(|hit| hit.id.clone()).collect::<Vec<_>>();
    let kept = ctx
        .db
        .read(move |conn| {
            let mut kept = HashMap::new();
            for graph_id in wanted {
                if let Some(message_id) = kept_id(conn, account_id, &graph_id)? {
                    kept.insert(graph_id, message_id);
                }
            }
            Ok(kept)
        })
        .await?;
    let mut folders = local_folders(ctx, account_id, hits).await?;
    // A new hit in a folder the table hasn't seen yet needs the listing a
    // cycle mirrors; the folder list is the only place a local folder can
    // come from.
    let unknown = hits.iter().any(|hit| {
        !kept.contains_key(&hit.id)
            && hit
                .folder_id
                .as_deref()
                .is_some_and(|graph_id| !folders.contains_key(graph_id))
    });
    if unknown {
        folders::sync_folders(ctx, account_id, api).await?;
        folders = local_folders(ctx, account_id, hits).await?;
    }
    let hits = hits.to_vec();
    ctx.db
        .write(move |conn| {
            let tx = conn.transaction()?;
            let mut importer = Importer::new(&tx, account_id)?;
            let mut ids = Vec::with_capacity(hits.len());
            let mut added = 0;
            for hit in &hits {
                if let Some(message_id) = kept.get(&hit.id) {
                    ids.push(*message_id);
                    continue;
                }
                let Some(folder) = hit
                    .folder_id
                    .as_deref()
                    .and_then(|graph_id| folders.get(graph_id))
                else {
                    tracing::debug!(
                        account_id,
                        message = %hit.id,
                        "a search hit is in a folder this account does not keep"
                    );
                    continue;
                };
                let message_id = ingest::store_search_hit(&tx, &mut importer, folder.0, folder.1, hit)?;
                ids.push(message_id);
                added += 1;
            }
            let (thread_ids, _) = importer.finish(&tx)?;
            tx.commit()?;
            Ok((ids, added, thread_ids))
        })
        .await
}

/// The local folders the hits name, by Graph id. A hit without a folder, or
/// in one the table doesn't have, is left out.
async fn local_folders(
    ctx: &SyncCtx,
    account_id: i64,
    hits: &[SearchHit],
) -> Result<HashMap<String, LocalFolder>> {
    let wanted = hits
        .iter()
        .filter_map(|hit| hit.folder_id.clone())
        .collect::<Vec<_>>();
    ctx.db
        .read(move |conn| folder_rows(conn, account_id, &wanted))
        .await
}

fn folder_rows(
    conn: &Connection,
    account_id: i64,
    graph_ids: &[String],
) -> Result<HashMap<String, LocalFolder>> {
    let mut stmt = conn
        .prepare_cached("SELECT id, role FROM folders WHERE account_id = ?1 AND graph_id = ?2")?;
    let mut folders = HashMap::new();
    for graph_id in graph_ids {
        if folders.contains_key(graph_id) {
            continue;
        }
        let row = stmt
            .query_row(params![account_id, graph_id], |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, Option<String>>(1)?,
                ))
            })
            .optional()?;
        if let Some((id, role)) = row {
            folders.insert(graph_id.clone(), (id, role.as_deref().and_then(role_name)));
        }
    }
    Ok(folders)
}

/// The role a stored folder holds, as the constants the importer compares.
fn role_name(role: &str) -> Option<&'static str> {
    [
        roles::INBOX,
        roles::ARCHIVE,
        roles::SENT,
        roles::DRAFTS,
        roles::TRASH,
        roles::SPAM,
    ]
    .into_iter()
    .find(|known| *known == role)
}

/// The local row a Graph message already has, when it is kept here.
fn kept_id(conn: &Connection, account_id: i64, graph_id: &str) -> Result<Option<i64>> {
    Ok(conn
        .query_row(
            "SELECT id FROM messages WHERE account_id = ?1 AND graph_id = ?2 LIMIT 1",
            params![account_id, graph_id],
            |row| row.get(0),
        )
        .optional()?)
}

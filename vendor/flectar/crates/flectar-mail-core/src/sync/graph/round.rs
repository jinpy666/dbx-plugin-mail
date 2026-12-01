//! One folder's round of Graph's change feed: pages are applied as they come,
//! and the link that continues the feed is kept only once everything the
//! round named is in place or its failure is on record.

use super::failures;
use super::folders::{self, Listed};
use super::ingest::{self, Target};
use super::plan::{self, Boundary, RoundTally, Sweep};
use super::Checkpoint;
use crate::error::Result;
use crate::events::CoreEvent;
use crate::graphmail::{self, DeltaItem, DeltaStart, GraphMailApi};
use crate::models::{AccountConfig, now_ms};
use crate::sync::engine::SyncCtx;
use std::collections::HashSet;
use std::sync::Arc;

/// A feed that goes on past this many pages is a server that links to itself.
const MAX_PAGES: usize = 20_000;

/// What a folder's round came to.
#[derive(Debug, Default)]
pub(super) struct FolderOutcome {
    pub tally: RoundTally,
    /// The round ended and its link is kept: the folder's mail is all here.
    pub complete: bool,
    /// The worker was asked to stop while the round ran.
    pub stopped: bool,
}

/// A delta link the folder kept, with what its feed was made for.
type Link = (Boundary, String);

/// Follows the folder's feed from its link, or from the start of the account's
/// mail history when it has none, when the server no longer has what the
/// link names, when the history has grown since the link was made, or when
/// a message given up on is due another try (the feed won't name it again).
/// `asked` is whether someone asked for this check.
pub(super) async fn sync_folder(
    ctx: &SyncCtx,
    config: &AccountConfig,
    api: &GraphMailApi,
    folder: &Listed,
    live_since: i64,
    asked: bool,
    checkpoint: &mut Checkpoint<'_>,
) -> Result<FolderOutcome> {
    let now = now_ms();
    let since_ms = config.settings.mail_history.cutoff_ms_at(now);
    let mut link: Option<Link> = folder.delta_link.as_deref().map(|stored| {
        let (boundary, url) = plan::split_link(stored);
        (boundary, url.to_owned())
    });
    if link
        .as_ref()
        .is_some_and(|(boundary, _)| plan::history_widened(*boundary, since_ms))
    {
        tracing::info!(
            account_id = config.id,
            folder_id = folder.folder_id,
            "the mail history reaches further back than the folder's delta link; reading the folder again"
        );
        link = None;
    }
    if link.is_some() {
        let folder_id = folder.folder_id;
        let due = ctx
            .db
            .read(move |conn| failures::retry_due(conn, folder_id, now, asked))
            .await?;
        if due {
            tracing::info!(
                account_id = config.id,
                folder_id = folder.folder_id,
                "trying the messages a folder gave up on again; reading the folder again"
            );
            link = None;
        }
    }
    loop {
        let round = run_round(
            ctx,
            config,
            api,
            folder,
            link.as_ref(),
            since_ms,
            live_since,
            asked,
            checkpoint,
        )
        .await;
        match round {
            Err(error) if link.is_some() && graphmail::is_delta_expired(&error) => {
                tracing::info!(
                    account_id = config.id,
                    folder_id = folder.folder_id,
                    "Graph no longer has the state of a folder's delta link; reading the folder again"
                );
                let folder_id = folder.folder_id;
                ctx.db
                    .write(move |conn| folders::set_delta_link(conn, folder_id, None))
                    .await?;
                link = None;
            }
            other => return other,
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_round(
    ctx: &SyncCtx,
    config: &AccountConfig,
    api: &GraphMailApi,
    folder: &Listed,
    start: Option<&Link>,
    since_ms: Option<i64>,
    live_since: i64,
    asked: bool,
    checkpoint: &mut Checkpoint<'_>,
) -> Result<FolderOutcome> {
    let account_id = config.id;
    // A round that starts over reads the whole window, and says what it
    // read; one that follows a link goes on with what the link was made for.
    let fresh = start.is_none();
    let boundary = start.map_or_else(|| Boundary::of(since_ms), |(boundary, _)| *boundary);
    let target = Target {
        account_id,
        folder_id: folder.folder_id,
        folder_role: folder.role,
        graph_id: folder.graph_id.clone(),
        arriving: !fresh,
        live_since,
        asked,
    };
    let mut tally = RoundTally::default();
    let mut next = start.map(|(_, url)| url.clone());
    // The keys of the messages a fresh round names: what it doesn't name is
    // gone from the server.
    let mut seen: HashSet<i64> = HashSet::new();
    // How much mail the folder had before a fresh read, which a read that
    // names nothing is told apart from a folder that emptied by.
    let rows_before = if fresh {
        ingest::rows_in_window(ctx, &target, since_ms).await?
    } else {
        0
    };
    checkpoint.forget_actions();
    let ended_with = 'pages: {
        for _ in 0..MAX_PAGES {
            let from = match next.as_deref() {
                Some(link) => DeltaStart::Link(link),
                None => DeltaStart::Fresh { since_ms },
            };
            let page = api.delta_page(&folder.graph_id, from).await?;
            if fresh {
                seen.extend(page.items.iter().filter_map(|item| match item {
                    DeltaItem::Upsert(meta) => Some(plan::failure_key(&meta.id)),
                    DeltaItem::Removed { .. } => None,
                }));
            }
            let (mut applied, unknown) = ingest::apply_known(ctx, &target, page.items).await?;
            let downloaded =
                ingest::download_and_store(ctx, api, &target, unknown, &mut applied).await;
            // What was stored before a failure is shown all the same.
            ingest::publish(ctx, account_id, &applied);
            tally.add(applied.tally);
            downloaded?;
            match page.next_link {
                Some(link) => next = Some(link),
                None => break 'pages page.delta_link,
            }
            if !checkpoint.serve(ctx, config, api).await? {
                return Ok(FolderOutcome {
                    tally,
                    complete: false,
                    stopped: true,
                });
            }
        }
        tracing::warn!(account_id, folder_id = folder.folder_id, "a Graph feed did not end; reading it again next time");
        None
    };

    let kept = plan::link_to_keep(ended_with.as_deref(), &tally).map(str::to_owned);
    if kept.is_some() && fresh {
        sweep_after_fresh_round(ctx, &target, since_ms, seen, rows_before, &mut tally, checkpoint)
            .await?;
    }
    if let Some(link) = kept {
        let stored = plan::encode_link(boundary, &link);
        let folder = folder.clone();
        let changed = ctx
            .db
            .write(move |conn| {
                let tx = conn.transaction()?;
                folders::set_delta_link(&tx, folder.folder_id, Some(&stored))?;
                failures::clear_open(&tx, folder.folder_id)?;
                let changed = folders::note_caught_up(&tx, &folder)?;
                tx.commit()?;
                Ok(changed)
            })
            .await?;
        if changed {
            ctx.bus.emit(CoreEvent::ServerOnlyUnreadChanged { account_id });
        }
        return Ok(FolderOutcome {
            tally,
            complete: true,
            stopped: false,
        });
    }
    Ok(FolderOutcome {
        tally,
        complete: false,
        stopped: false,
    })
}

/// A fresh round named everything the folder has inside the window: the rows
/// it didn't name were removed or moved on the server while no feed told,
/// and the tombstones of messages it didn't name are of messages that are
/// gone. Done before the round's link is kept, so a sweep that fails runs
/// again with the round.
async fn sweep_after_fresh_round(
    ctx: &SyncCtx,
    target: &Target,
    since_ms: Option<i64>,
    seen: HashSet<i64>,
    rows_before: usize,
    tally: &mut RoundTally,
    checkpoint: &Checkpoint<'_>,
) -> Result<()> {
    let allowed = plan::sweep_allowed(tally, seen.len(), rows_before, checkpoint.actions_ran());
    if allowed == Sweep::EmptyFeed {
        tracing::warn!(
            account_id = target.account_id,
            folder_id = target.folder_id,
            rows = rows_before,
            "a fresh read of a Graph folder named no message though the folder has mail here; leaving the mail as it is"
        );
        return Ok(());
    }
    if seen.is_empty() {
        // Nothing was named, so nothing says what is gone.
        return Ok(());
    }
    let seen = Arc::new(seen);
    // A folder that had no mail before the read has none to sweep.
    if allowed == Sweep::Run && rows_before > 0 {
        let swept = ingest::sweep(ctx, target, since_ms, seen.clone()).await?;
        if swept.tally.removed > 0 {
            tracing::info!(
                account_id = target.account_id,
                folder_id = target.folder_id,
                removed = swept.tally.removed,
                "removed mail the server no longer has in a folder"
            );
        }
        tally.removed += swept.tally.removed;
        ingest::publish(ctx, target.account_id, &swept);
    } else if rows_before > 0 {
        tracing::debug!(
            account_id = target.account_id,
            folder_id = target.folder_id,
            ?allowed,
            "not sweeping a folder after reading it again"
        );
    }
    let folder_id = target.folder_id;
    ctx.db
        .write(move |conn| failures::prune_tombstones(conn, folder_id, &seen))
        .await?;
    Ok(())
}

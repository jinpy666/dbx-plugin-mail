//! The decisions of a Graph sync that need neither the database nor the
//! network: where a folder lives locally, which folders are worth syncing,
//! what a change of a message's flags does to the local row, and when a
//! round of a folder's change feed may be remembered. Kept apart so they can
//! be tested without a mailbox.

use crate::error::CoreError;
use crate::graphmail::GraphFolder;
use crate::models::roles;
use std::collections::{HashMap, HashSet};

/// Stands in for "/" inside one folder's name, so that a name can't change
/// where the folder sits in the tree its path draws. It looks the same.
const SLASH_LOOK_ALIKE: char = '\u{2215}';
/// A chain of parents longer than this is a loop, or a mailbox nobody reads.
const MAX_DEPTH: usize = 16;
/// The top-level folder Exchange files its own sync logs under.
const SYNC_ISSUES: &str = "sync issues";

/// The role a folder of an account gets from Graph's well-known name for it.
pub fn role_for(well_known: Option<&str>) -> Option<&'static str> {
    match well_known?.to_ascii_lowercase().as_str() {
        "inbox" => Some(roles::INBOX),
        "sentitems" => Some(roles::SENT),
        "drafts" => Some(roles::DRAFTS),
        "deleteditems" => Some(roles::TRASH),
        "junkemail" => Some(roles::SPAM),
        "archive" => Some(roles::ARCHIVE),
        _ => None,
    }
}

/// The local path of every folder, by Graph id: the names of its parents and
/// its own joined by "/". Paths are unique per account, which this keeps by
/// telling apart two folders that would share one (Exchange itself refuses
/// equal names among siblings, but a name may hold a "/").
///
/// A folder whose parent isn't listed (a deeper level than the listing goes,
/// or a parent that was left out) stands at the top.
pub fn folder_paths(folders: &[GraphFolder]) -> HashMap<String, String> {
    let by_id: HashMap<&str, &GraphFolder> = folders
        .iter()
        .map(|folder| (folder.id.as_str(), folder))
        .collect();
    let mut paths = HashMap::new();
    let mut taken = HashSet::<String>::new();
    for folder in folders {
        let mut names = vec![segment(&folder.display_name)];
        let mut seen = HashSet::from([folder.id.as_str()]);
        let mut parent = folder.parent_id.as_deref();
        while let Some(id) = parent
            && names.len() < MAX_DEPTH
            && seen.insert(id)
            && let Some(above) = by_id.get(id)
        {
            names.push(segment(&above.display_name));
            parent = above.parent_id.as_deref();
        }
        names.reverse();
        let wanted = names.join("/");
        let mut path = wanted.clone();
        let mut suffix = 1;
        while !taken.insert(path.to_lowercase()) {
            let short: String = folder.id.chars().rev().take(8).collect();
            path = if suffix == 1 {
                format!("{wanted} [{short}]")
            } else {
                format!("{wanted} [{short}] {suffix}")
            };
            suffix += 1;
        }
        paths.insert(folder.id.clone(), path);
    }
    paths
}

fn segment(display_name: &str) -> String {
    let name = display_name.trim().replace('/', &SLASH_LOOK_ALIKE.to_string());
    if name.is_empty() {
        "(unnamed)".to_owned()
    } else {
        name
    }
}

/// Whether the account keeps a folder and follows its changes. Hidden
/// folders are Exchange's own bookkeeping, the Outbox holds mail only for the
/// moment before Exchange sends it, and Sync Issues (with what it holds) is a
/// log. `path` is the folder's local path (see [`folder_paths`]).
pub fn syncs(folder: &GraphFolder, path: &str) -> bool {
    if folder.hidden {
        return false;
    }
    if folder
        .well_known
        .as_deref()
        .is_some_and(|name| name.eq_ignore_ascii_case("outbox"))
    {
        return false;
    }
    let top = path.split('/').next().unwrap_or_default();
    !top.eq_ignore_ascii_case(SYNC_ISSUES)
}

/// Where a folder stands in a cycle's order: the Inbox first, so new mail
/// shows soonest, then Sent and Drafts, other folders, and last what the
/// user rarely opens.
pub fn sync_rank(role: Option<&str>) -> u8 {
    match role {
        Some(roles::INBOX) => 0,
        Some(roles::SENT | roles::DRAFTS) => 1,
        None => 2,
        Some(roles::ARCHIVE) => 3,
        Some(_) => 4,
    }
}

/// The two flags Graph tells about a message and this device keeps.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Flags {
    pub is_read: bool,
    pub is_starred: bool,
}

/// Flags the user changed here that the server hasn't been told of yet. The
/// local value stands until the queued action has run: the server's value is
/// the one from before it.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct PendingFlags {
    pub read: bool,
    pub starred: bool,
}

/// What the server's `remote` flags change in a row holding `local` ones, or
/// `None` when nothing does. A flag the user changed meanwhile keeps its
/// local value; the other still follows the server, since the feed won't
/// tell of that change again.
pub fn reconcile_flags(local: Flags, remote: Flags, pending: PendingFlags) -> Option<Flags> {
    let merged = Flags {
        is_read: if pending.read {
            local.is_read
        } else {
            remote.is_read
        },
        is_starred: if pending.starred {
            local.is_starred
        } else {
            remote.is_starred
        },
    };
    (merged != local).then_some(merged)
}

/// What one round of a folder's change feed did, to tell whether it may be
/// remembered.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct RoundTally {
    pub stored: usize,
    pub updated: usize,
    pub removed: usize,
    /// Messages the feed named that couldn't be downloaded or stored, and
    /// that this round hasn't given up on: the round runs again.
    pub failed: usize,
    /// Messages this round gave up on, whose failure is now kept for good
    /// (see [`after_failure`]).
    pub given_up: usize,
    /// Messages given up on earlier, left alone until their turn to be tried
    /// again (see [`standing`]).
    pub skipped: usize,
}

impl RoundTally {
    pub fn add(&mut self, other: RoundTally) {
        self.stored += other.stored;
        self.updated += other.updated;
        self.removed += other.removed;
        self.failed += other.failed;
        self.given_up += other.given_up;
        self.skipped += other.skipped;
    }
}

/// The link to keep for the folder's next round, given the link the round
/// ended with: only once every message it named is in place, since the next
/// round starts after everything this one read. Otherwise the earlier link
/// stays, and the round runs again (what it already stored is recognized).
pub fn link_to_keep<'a>(ended_with: Option<&'a str>, tally: &RoundTally) -> Option<&'a str> {
    ended_with.filter(|_| tally.failed == 0)
}

/// Whether a failed download means the message is gone from the server, as
/// when it was moved or deleted after the feed named it. The feed says so
/// itself in a later round, so the message needs no retry.
pub fn download_is_moot(error: &CoreError) -> bool {
    matches!(error, CoreError::NotFound(_))
}

/// A number that stands for a Graph message id where a failure record wants
/// a UID, which Graph doesn't have, and where a round remembers which
/// messages it saw. Stable across runs (FNV-1a), and never negative. Two ids
/// sharing a number is as unlikely as it gets (63 bits); the one place it
/// could matter, the sweep of a fresh round, errs on the side of keeping.
pub fn failure_key(graph_id: &str) -> i64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in graph_id.bytes() {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    (hash >> 1) as i64
}

/// Failures to download a message that are the message's own, and so will
/// come again, before the account gives up on it.
pub const GIVE_UP_AFTER: i64 = 5;
/// How long a message that was given up on is left alone before it is tried
/// again (a fresh read of its folder is what brings it back).
pub const TOMBSTONE_RETRY_MS: i64 = 6 * 60 * 60 * 1000;
/// Someone asking for a check tries the messages given up on early, but not
/// ones tried this recently: a button pressed again and again would only
/// read the same folders over.
pub const TOMBSTONE_ASKED_AFTER_MS: i64 = 10 * 60 * 1000;

/// The HTTP status a Graph failure carries, which the client only keeps in
/// the words of an `Other` ("Microsoft Graph 400: ...").
pub fn http_status(error: &CoreError) -> Option<u16> {
    let CoreError::Other(text) = error else {
        return None;
    };
    let digits: String = text
        .strip_prefix("Microsoft Graph ")?
        .chars()
        .take_while(char::is_ascii_digit)
        .collect();
    (digits.len() == 3).then(|| digits.parse().ok()).flatten()
}

/// Whether a message failing to download says something about the message,
/// so that it will fail again: Graph refuses it for good (a 4xx that isn't
/// about who asks or when: not 401, 403, 408 or 429), or it is bigger than
/// the size the client reads. Everything else (a 5xx, a timeout, no network,
/// a rate limit, a sign-in) is about the moment, and never counts toward
/// giving up on a message.
pub fn is_deterministic_failure(error: &CoreError) -> bool {
    match error {
        CoreError::ResponseTooLarge { .. } => true,
        _ => http_status(error)
            .is_some_and(|status| (400..500).contains(&status) && ![401, 403, 408, 429].contains(&status)),
    }
}

/// What a message's failure record becomes when it fails once more: the
/// number of failures that count, and, once those reach [`GIVE_UP_AFTER`],
/// when it is tried again. `previous` is the record so far (the count and
/// the time it is tried again), if the message failed before. A failure that
/// is about the moment leaves both as they were.
pub fn after_failure(
    previous: Option<(i64, Option<i64>)>,
    deterministic: bool,
    now_ms: i64,
) -> (i64, Option<i64>) {
    let (attempts, retry_at) = previous.unwrap_or((0, None));
    if !deterministic {
        return (attempts, retry_at);
    }
    let attempts = attempts + 1;
    (attempts, (attempts >= GIVE_UP_AFTER).then(|| now_ms + TOMBSTONE_RETRY_MS))
}

/// Where a message with a failure record stands in a round.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Standing {
    /// Tried like any message: it hasn't failed for good, or its turn is
    /// here.
    Open,
    /// Given up on, and not yet due: the round leaves it out, and the delta
    /// link may move past it because the record stays.
    Tombstoned,
}

/// `attempts`, `retry_at` and `tried_at` are what the failure record holds;
/// `asked` is whether someone asked for this check.
pub fn standing(
    attempts: i64,
    retry_at: Option<i64>,
    tried_at: i64,
    now_ms: i64,
    asked: bool,
) -> Standing {
    if attempts < GIVE_UP_AFTER {
        return Standing::Open;
    }
    let due = retry_at.is_none_or(|at| at <= now_ms);
    let asked_in_time = asked && now_ms - tried_at >= TOMBSTONE_ASKED_AFTER_MS;
    if due || asked_in_time {
        Standing::Open
    } else {
        Standing::Tombstoned
    }
}

/// What an account says while messages couldn't be downloaded (its
/// `sync_error`, and what a check someone asked for answers), or `None` when
/// all went well. `outstanding` counts the messages whose failure is on
/// record.
pub fn incomplete_message(outstanding: usize) -> Option<String> {
    match outstanding {
        0 => None,
        1 => Some("1 message could not be downloaded".to_owned()),
        n => Some(format!("{n} messages could not be downloaded")),
    }
}

/// How far back the mail history reached when a folder's delta link was
/// made. The link only ever shows what changed since, so a history that
/// grows later needs the folder read again.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Boundary {
    /// A link kept before boundaries were noted: left as it is.
    Unknown,
    /// All the folder's mail.
    All,
    /// Mail received at or after this time (ms since the epoch).
    Since(i64),
}

impl Boundary {
    pub fn of(since_ms: Option<i64>) -> Self {
        since_ms.map_or(Self::All, Self::Since)
    }
}

/// A delta link as the folder keeps it: `<boundary>|<link>`, the boundary
/// being milliseconds or `all`. Only this code reads and writes it.
pub fn encode_link(boundary: Boundary, link: &str) -> String {
    match boundary {
        Boundary::Unknown => link.to_owned(),
        Boundary::All => format!("all|{link}"),
        Boundary::Since(ms) => format!("{ms}|{link}"),
    }
}

/// The boundary and the link a folder's stored link holds. A link without a
/// prefix (kept before boundaries were noted) has an unknown boundary.
pub fn split_link(stored: &str) -> (Boundary, &str) {
    if let Some((prefix, link)) = stored.split_once('|') {
        if prefix == "all" {
            return (Boundary::All, link);
        }
        if let Ok(ms) = prefix.parse::<i64>() {
            return (Boundary::Since(ms), link);
        }
    }
    (Boundary::Unknown, stored)
}

/// Whether the mail history now reaches further back (`wanted`) than the
/// link's feed was made for. One that only moves forward, as a window of
/// months does day by day, never does.
pub fn history_widened(made_for: Boundary, wanted: Option<i64>) -> bool {
    match (made_for, wanted) {
        (Boundary::Unknown | Boundary::All, _) => false,
        (Boundary::Since(_), None) => true,
        (Boundary::Since(was), Some(wanted)) => wanted < was,
    }
}

/// What a complete round that started over may do about mail that was
/// removed on the server while no feed told (a gap after an expired link).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Sweep {
    Run,
    /// The round didn't end with everything in place.
    Incomplete,
    /// The feed named nothing though the folder has mail: more likely a
    /// feed that failed to say than a folder that emptied.
    EmptyFeed,
    /// The user's actions ran during the round, so mail may have moved into
    /// the folder after the feed passed it.
    ActionsRan,
}

pub fn sweep_allowed(tally: &RoundTally, seen: usize, rows_in_window: usize, actions_ran: bool) -> Sweep {
    if tally.failed > 0 || tally.given_up > 0 {
        Sweep::Incomplete
    } else if seen == 0 && rows_in_window > 0 {
        Sweep::EmptyFeed
    } else if actions_ran {
        Sweep::ActionsRan
    } else {
        Sweep::Run
    }
}

/// What kind of trouble a failed cycle ran into, which decides what the
/// account shows and how soon it tries again.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Fault {
    /// The application isn't accepted: a refused secret, a permission the
    /// tenant hasn't granted, no way to keep the secret. Someone has to put
    /// it right; there is no sign-in to redo.
    Configuration,
    /// Graph asked the account to wait.
    Limited,
    /// Graph can't be reached.
    Network,
    Other,
}

pub fn fault_of(error: &CoreError) -> Fault {
    match error {
        CoreError::Auth(_)
        | CoreError::NeedsReauth
        | CoreError::CredentialStoreUnavailable(_)
        | CoreError::Keyring(_) => Fault::Configuration,
        CoreError::RateLimited { .. } => Fault::Limited,
        CoreError::Network(_)
        | CoreError::ResponseTooLarge { .. }
        | CoreError::Tls(_)
        | CoreError::Offline => Fault::Network,
        _ => Fault::Other,
    }
}

/// How the file names of downloaded Graph originals end.
pub const ORIGINAL_SUFFIX: &str = ".graph.eml";

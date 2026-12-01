//! Tests of the decisions of the Graph sync that need neither a database nor
//! a mailbox (`flectar_mail_core::sync::graph::plan`): folder paths and
//! roles, which folders are followed, how a changed flag reconciles with the
//! user's own change, and when a round of a folder's feed may be remembered.
//! What reads and writes the table is covered end to end by the mock Graph
//! (`scripts/mock-graph.mjs`).

use flectar_mail_core::error::{CoreError, LimitKind};
use flectar_mail_core::graphmail::GraphFolder;
use flectar_mail_core::models::roles;
use flectar_mail_core::sync::graph::plan::{
    Boundary, Fault, Flags, GIVE_UP_AFTER, PendingFlags, RoundTally, Standing, Sweep,
    TOMBSTONE_ASKED_AFTER_MS, TOMBSTONE_RETRY_MS, after_failure, download_is_moot, encode_link,
    failure_key, fault_of, folder_paths, history_widened, http_status, incomplete_message,
    is_deterministic_failure, link_to_keep, reconcile_flags, role_for, split_link, standing,
    sweep_allowed, sync_rank, syncs,
};

fn folder(id: &str, name: &str, parent: Option<&str>) -> GraphFolder {
    GraphFolder {
        id: id.into(),
        display_name: name.into(),
        parent_id: parent.map(str::to_owned),
        well_known: None,
        total_items: 0,
        unread_items: 0,
        hidden: false,
    }
}

#[test]
fn well_known_names_give_roles() {
    assert_eq!(role_for(Some("inbox")), Some(roles::INBOX));
    assert_eq!(role_for(Some("sentitems")), Some(roles::SENT));
    assert_eq!(role_for(Some("drafts")), Some(roles::DRAFTS));
    assert_eq!(role_for(Some("deleteditems")), Some(roles::TRASH));
    assert_eq!(role_for(Some("junkemail")), Some(roles::SPAM));
    assert_eq!(role_for(Some("archive")), Some(roles::ARCHIVE));
    assert_eq!(role_for(Some("outbox")), None);
    assert_eq!(role_for(None), None);
}

#[test]
fn paths_join_the_names_of_the_parents() {
    let folders = [
        folder("a", "Projects", None),
        folder("b", "2025", Some("a")),
        folder("c", "Q1", Some("b")),
    ];
    let paths = folder_paths(&folders);
    assert_eq!(paths["a"], "Projects");
    assert_eq!(paths["b"], "Projects/2025");
    assert_eq!(paths["c"], "Projects/2025/Q1");
}

#[test]
fn a_slash_in_a_name_does_not_make_a_level() {
    let folders = [
        folder("a", "Clients", None),
        folder("b", "Acme", Some("a")),
        folder("c", "Clients/Acme", None),
    ];
    let paths = folder_paths(&folders);
    assert_eq!(paths["b"], "Clients/Acme");
    assert_ne!(paths["c"], paths["b"]);
    assert!(!paths["c"].contains("/Acme"));
}

#[test]
fn equal_paths_are_told_apart() {
    let folders = [folder("abcdefgh1", "News", None), folder("zyxwvuts2", "news", None)];
    let paths = folder_paths(&folders);
    assert_ne!(paths["abcdefgh1"].to_lowercase(), paths["zyxwvuts2"].to_lowercase());
}

#[test]
fn a_folder_with_an_unlisted_parent_stands_at_the_top() {
    let paths = folder_paths(&[folder("b", "Orphan", Some("gone"))]);
    assert_eq!(paths["b"], "Orphan");
}

#[test]
fn a_loop_of_parents_ends() {
    let folders = [folder("a", "A", Some("b")), folder("b", "B", Some("a"))];
    let paths = folder_paths(&folders);
    assert_eq!(paths["a"], "B/A");
    assert_eq!(paths["b"], "A/B");
}

#[test]
fn an_empty_name_still_has_a_path() {
    assert_eq!(folder_paths(&[folder("a", "  ", None)])["a"], "(unnamed)");
}

#[test]
fn hidden_outbox_and_sync_issues_are_not_synced() {
    let mut hidden = folder("h", "Hidden", None);
    hidden.hidden = true;
    assert!(!syncs(&hidden, "Hidden"));
    let mut outbox = folder("o", "Outbox", None);
    outbox.well_known = Some("outbox".into());
    assert!(!syncs(&outbox, "Outbox"));
    let conflicts = folder("c", "Conflicts", Some("s"));
    assert!(!syncs(&conflicts, "Sync Issues/Conflicts"));
    let inbox = folder("i", "Inbox", None);
    assert!(syncs(&inbox, "Inbox"));
}

#[test]
fn the_inbox_syncs_first() {
    let mut ranks = [
        Some(roles::TRASH),
        None,
        Some(roles::INBOX),
        Some(roles::SENT),
        Some(roles::ARCHIVE),
    ];
    ranks.sort_by_key(|role| sync_rank(*role));
    assert_eq!(ranks[0], Some(roles::INBOX));
    assert_eq!(ranks[1], Some(roles::SENT));
    assert_eq!(ranks[2], None);
    assert_eq!(ranks[4], Some(roles::TRASH));
}

#[test]
fn the_server_flags_win_unless_the_user_changed_them_meanwhile() {
    let local = Flags { is_read: false, is_starred: false };
    let remote = Flags { is_read: true, is_starred: true };
    assert_eq!(
        reconcile_flags(local, remote, PendingFlags::default()),
        Some(remote)
    );
    assert_eq!(
        reconcile_flags(local, remote, PendingFlags { read: true, starred: false }),
        Some(Flags { is_read: false, is_starred: true })
    );
    assert_eq!(
        reconcile_flags(local, remote, PendingFlags { read: true, starred: true }),
        None
    );
    assert_eq!(reconcile_flags(remote, remote, PendingFlags::default()), None);
}

#[test]
fn a_round_is_remembered_only_when_all_of_it_is_in_place() {
    let clean = RoundTally { stored: 3, ..RoundTally::default() };
    assert_eq!(link_to_keep(Some("delta"), &clean), Some("delta"));
    assert_eq!(link_to_keep(None, &clean), None);
    let failed = RoundTally { failed: 1, ..clean };
    assert_eq!(link_to_keep(Some("delta"), &failed), None);
}

#[test]
fn a_message_gone_from_the_server_needs_no_retry() {
    assert!(download_is_moot(&CoreError::NotFound("message".into())));
    assert!(!download_is_moot(&CoreError::Network("reset".into())));
}

#[test]
fn trouble_is_told_by_what_the_account_does_about_it() {
    assert_eq!(fault_of(&CoreError::Auth("refused".into())), Fault::Configuration);
    assert_eq!(fault_of(&CoreError::NeedsReauth), Fault::Configuration);
    assert_eq!(fault_of(&CoreError::Network("reset".into())), Fault::Network);
    assert_eq!(fault_of(&CoreError::Offline), Fault::Network);
    assert_eq!(
        fault_of(&CoreError::RateLimited {
            service: "Microsoft Graph".into(),
            kind: LimitKind::Requests,
            retry_after: None,
            detail: "slow down".into(),
        }),
        Fault::Limited
    );
    assert_eq!(fault_of(&CoreError::Other("odd".into())), Fault::Other);
}

#[test]
fn a_failure_key_is_stable_and_never_negative() {
    let id = "AAMkAGI2TG93AAA=";
    assert_eq!(failure_key(id), failure_key(id));
    assert_ne!(failure_key(id), failure_key("AAMkAGI2TG94AAA="));
    assert!(failure_key(id) >= 0);
    assert!(failure_key("") >= 0);
}

fn graph_failure(status: u16) -> CoreError {
    CoreError::Other(format!("Microsoft Graph {status}: ErrorSomething: it failed"))
}

#[test]
fn only_a_failure_of_the_message_itself_is_deterministic() {
    // Graph refuses the message for good.
    assert!(is_deterministic_failure(&graph_failure(400)));
    assert!(is_deterministic_failure(&graph_failure(410)));
    assert!(is_deterministic_failure(&graph_failure(422)));
    assert!(is_deterministic_failure(&CoreError::ResponseTooLarge {
        context: "Microsoft Graph response",
        max_bytes: 1,
    }));
    // About who asks or when, or about the moment.
    for status in [401, 403, 408, 429] {
        assert!(!is_deterministic_failure(&graph_failure(status)), "{status}");
    }
    assert!(!is_deterministic_failure(&CoreError::Network(
        "Microsoft Graph 500: boom".into()
    )));
    assert!(!is_deterministic_failure(&CoreError::Offline));
    assert!(!is_deterministic_failure(&CoreError::Auth("no".into())));
    assert!(!is_deterministic_failure(&CoreError::Other("disk full".into())));
    assert_eq!(http_status(&graph_failure(404)), Some(404));
    assert_eq!(http_status(&CoreError::Other("Microsoft Graph 40: x".into())), None);
}

#[test]
fn transient_failures_never_count_toward_giving_up() {
    let mut record = None;
    for _ in 0..50 {
        record = Some(after_failure(record, false, 1_000));
    }
    assert_eq!(record, Some((0, None)));
}

#[test]
fn deterministic_failures_give_up_on_the_fifth_and_keep_the_message() {
    let mut record = None;
    for attempt in 1..GIVE_UP_AFTER {
        let (attempts, retry_at) = after_failure(record, true, 1_000);
        assert_eq!((attempts, retry_at), (attempt, None));
        record = Some((attempts, retry_at));
    }
    let (attempts, retry_at) = after_failure(record, true, 1_000);
    assert_eq!(attempts, GIVE_UP_AFTER);
    assert_eq!(retry_at, Some(1_000 + TOMBSTONE_RETRY_MS));
    // A transient failure of a message given up on leaves its turn as it was.
    assert_eq!(
        after_failure(Some((attempts, retry_at)), false, 9_000),
        (attempts, retry_at)
    );
}

#[test]
fn a_message_given_up_on_waits_for_its_turn_or_a_check_asked_for_in_time() {
    let tried = 1_000_000;
    let retry = Some(tried + TOMBSTONE_RETRY_MS);
    // Not given up yet: tried like any message.
    assert_eq!(standing(GIVE_UP_AFTER - 1, None, tried, tried + 1, false), Standing::Open);
    // Given up, not due, not asked.
    assert_eq!(standing(GIVE_UP_AFTER, retry, tried, tried + 1, false), Standing::Tombstoned);
    // Asked, but tried just now.
    assert_eq!(standing(GIVE_UP_AFTER, retry, tried, tried + 1, true), Standing::Tombstoned);
    // Asked after a while.
    assert_eq!(
        standing(GIVE_UP_AFTER, retry, tried, tried + TOMBSTONE_ASKED_AFTER_MS, true),
        Standing::Open
    );
    // Due.
    assert_eq!(
        standing(GIVE_UP_AFTER, retry, tried, tried + TOMBSTONE_RETRY_MS, false),
        Standing::Open
    );
}

#[test]
fn the_account_says_how_many_messages_could_not_be_downloaded() {
    assert_eq!(incomplete_message(0), None);
    assert_eq!(incomplete_message(1).as_deref(), Some("1 message could not be downloaded"));
    assert_eq!(incomplete_message(3).as_deref(), Some("3 messages could not be downloaded"));
}

#[test]
fn a_delta_link_carries_what_it_was_made_for() {
    let url = "https://graph.microsoft.com/v1.0/users/a@b/mailFolders/x/messages/delta?$deltatoken=t";
    assert_eq!(split_link(&encode_link(Boundary::Since(1_700_000_000_000), url)), (Boundary::Since(1_700_000_000_000), url));
    assert_eq!(split_link(&encode_link(Boundary::All, url)), (Boundary::All, url));
    // A link kept before boundaries were noted.
    assert_eq!(split_link(url), (Boundary::Unknown, url));
    assert_eq!(encode_link(Boundary::Unknown, url), url);
    assert_eq!(Boundary::of(None), Boundary::All);
    assert_eq!(Boundary::of(Some(5)), Boundary::Since(5));
}

#[test]
fn only_a_longer_history_reads_a_folder_again() {
    // Wider: earlier start, or no limit at all.
    assert!(history_widened(Boundary::Since(2_000), Some(1_000)));
    assert!(history_widened(Boundary::Since(2_000), None));
    // The same, or a window that slid forward.
    assert!(!history_widened(Boundary::Since(2_000), Some(2_000)));
    assert!(!history_widened(Boundary::Since(2_000), Some(3_000)));
    // Nothing more to read, or nothing known.
    assert!(!history_widened(Boundary::All, None));
    assert!(!history_widened(Boundary::All, Some(1)));
    assert!(!history_widened(Boundary::Unknown, None));
}

#[test]
fn a_fresh_round_sweeps_only_when_everything_is_in_place() {
    let clean = RoundTally { stored: 2, ..RoundTally::default() };
    assert_eq!(sweep_allowed(&clean, 10, 12, false), Sweep::Run);
    assert_eq!(
        sweep_allowed(&RoundTally { failed: 1, ..clean }, 10, 12, false),
        Sweep::Incomplete
    );
    assert_eq!(
        sweep_allowed(&RoundTally { given_up: 1, ..clean }, 10, 12, false),
        Sweep::Incomplete
    );
    // Messages given up on earlier and left alone don't hold it back.
    assert_eq!(
        sweep_allowed(&RoundTally { skipped: 2, ..clean }, 10, 12, false),
        Sweep::Run
    );
    // A feed that names nothing for a folder that has mail is not believed.
    assert_eq!(sweep_allowed(&clean, 0, 12, false), Sweep::EmptyFeed);
    assert_eq!(sweep_allowed(&clean, 0, 0, false), Sweep::Run);
    assert_eq!(sweep_allowed(&clean, 10, 12, true), Sweep::ActionsRan);
}

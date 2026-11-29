mod common;

use std::fs;

use dbx_mail_migrate::db;

#[test]
fn v4_report_matches_fixture() {
    let dir = tempfile::tempdir().unwrap();
    let path = common::v4_fixture(dir.path());
    let before = fs::read(&path).unwrap();

    let report = db::build_report(&path).expect("report");

    // The source database must not be modified.
    assert_eq!(before, fs::read(&path).unwrap());

    assert_eq!(report.schema_version, 4);
    assert_eq!(report.source.path, path.to_string_lossy());
    assert_eq!(report.source.size_bytes, fs::metadata(&path).unwrap().len());
    assert!(report.source.size_bytes > 0);

    assert_eq!(report.accounts.len(), 3);
    let alice = report
        .accounts
        .iter()
        .find(|account| account.email == "alice@example.com")
        .expect("alice account");
    assert_eq!(alice.id, 1);
    assert_eq!(alice.display_name, "Alice");
    assert_eq!(alice.username, "alice");
    assert_eq!(alice.imap.host, "imap.example.com");
    assert_eq!(alice.imap.port, 993);
    assert_eq!(alice.imap.security, "tls");
    assert_eq!(alice.smtp.host, "smtp.example.com");
    assert_eq!(alice.smtp.port, 465);
    assert_eq!(alice.signature, "Alice signature");
    assert_eq!(alice.color, "#e8660c");
    assert!(alice.sync_enabled);
    assert_eq!(alice.sync_interval, 5);
    assert_eq!(alice.last_sync_at, 1_700_000_000_000);
    assert!(alice.has_password_ref);
    assert!(!alice.has_oauth);

    let graph = report
        .accounts
        .iter()
        .find(|account| account.imap.host == "outlook.office365.com")
        .expect("graph account");
    assert!(graph.has_oauth);
    assert!(!graph.has_password_ref);
    assert_eq!(graph.imap.security, "tls");
    assert_eq!(graph.smtp.port, 587);
    assert_eq!(graph.smtp.security, "starttls");

    let app_only = report
        .accounts
        .iter()
        .find(|account| account.email == "carol@example.com")
        .expect("app-only account");
    assert!(app_only.has_oauth);

    assert_eq!(report.counts.mailboxes, 1);
    assert_eq!(report.counts.messages, 2);
    assert_eq!(report.counts.bodies, 1);
    assert_eq!(report.counts.attachments, 1);
    assert_eq!(report.counts.drafts, 1);
    assert_eq!(report.counts.outbox, 2);
    assert_eq!(report.counts.contacts, 2);
    assert_eq!(report.counts.settings, 3);
    assert_eq!(report.counts.sync_log, 1);
    assert_eq!(report.counts.pending_flags, 1);

    assert_eq!(report.drafts.len(), 1);
    let draft = &report.drafts[0];
    assert_eq!(draft.id, 1);
    assert_eq!(draft.account_id, 1);
    assert_eq!(draft.subject, "Draft subject");
    assert_eq!(draft.updated_at, 1_700_000_001_000);
    assert_eq!(
        draft.recipients,
        vec![
            "a@example.com".to_string(),
            "shared@example.com".to_string(),
            "c@example.com".to_string(),
            "d@example.com".to_string(),
        ]
    );

    assert_eq!(report.outbox.len(), 2);
    assert_eq!(report.outbox[0].id, 2);
    assert_eq!(report.outbox[0].state, "failed");
    assert_eq!(report.outbox[0].attempts, 3);
    assert_eq!(report.outbox[1].state, "queued");
    assert_eq!(report.outbox[1].scheduled_at, 1_700_000_005_000);

    assert_eq!(
        report.settings.keys,
        vec!["auth.token", "ui.locale", "ui.theme"]
    );
    assert_eq!(report.settings.sensitive_keys_present, vec!["auth.token"]);

    let warnings = report.warnings.join("\n");
    assert!(warnings.contains("re-authorized"), "{warnings}");
    assert!(warnings.contains("password_ref"), "{warnings}");
    assert!(warnings.contains("client secret"), "{warnings}");
    assert!(warnings.contains("host connection"), "{warnings}");
    assert!(
        warnings.contains("draft attachment reference"),
        "{warnings}"
    );
    assert!(warnings.contains("saved_path"), "{warnings}");
    assert!(warnings.contains("failed state"), "{warnings}");

    // Setting values never appear in the report, only key names.
    let json = serde_json::to_string(&report).unwrap();
    assert!(!json.contains("super-secret-value"));

    // sha256 is optional and currently omitted.
    let value = serde_json::to_value(&report).unwrap();
    assert!(value["source"].get("sha256").is_none());
    assert!(value["counts"].get("syncLog").is_some());
    assert!(value["accounts"][0].get("hasOAuth").is_some());
    assert!(value["drafts"][0].get("accountId").is_some());
}

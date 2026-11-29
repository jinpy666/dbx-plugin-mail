//! Shared v4 fixture for integration tests.
//!
//! The DDL mirrors the tables created by `backend/src/db.rs::migrate` after
//! the v2-v4 `ALTER TABLE` steps, with `PRAGMA user_version = 4`.

#![allow(dead_code)]

use std::path::{Path, PathBuf};

use rusqlite::{params, Connection};

pub const SCHEMA_V4: &str = r#"
PRAGMA user_version = 4;

CREATE TABLE accounts (
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    email              TEXT NOT NULL UNIQUE,
    display_name       TEXT NOT NULL DEFAULT '',
    username           TEXT NOT NULL,
    password_ref       TEXT NOT NULL DEFAULT '',
    imap_host          TEXT NOT NULL,
    imap_port          INTEGER NOT NULL DEFAULT 993,
    imap_security      TEXT NOT NULL DEFAULT 'tls',
    smtp_host          TEXT NOT NULL,
    smtp_port          INTEGER NOT NULL DEFAULT 465,
    smtp_security      TEXT NOT NULL DEFAULT 'tls',
    signature          TEXT NOT NULL DEFAULT '',
    color              TEXT NOT NULL DEFAULT '#e8660c',
    sync_enabled       INTEGER NOT NULL DEFAULT 1,
    sync_interval      INTEGER NOT NULL DEFAULT 5,
    last_sync_at       INTEGER NOT NULL DEFAULT 0,
    last_error         TEXT NOT NULL DEFAULT '',
    sort_order         INTEGER NOT NULL DEFAULT 0,
    created_at         INTEGER NOT NULL,
    provider           TEXT NOT NULL DEFAULT 'imap',
    auth_type          TEXT NOT NULL DEFAULT 'password',
    tenant_id          TEXT NOT NULL DEFAULT '',
    client_id          TEXT NOT NULL DEFAULT '',
    host_bound         INTEGER NOT NULL DEFAULT 0,
    host_connection_id TEXT NOT NULL DEFAULT '',
    user_id            TEXT NOT NULL DEFAULT '',
    client_secret_ref  TEXT NOT NULL DEFAULT ''
);

CREATE TABLE mailboxes (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id   INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    name         TEXT NOT NULL,
    delimiter    TEXT NOT NULL DEFAULT '/',
    role         TEXT NOT NULL DEFAULT 'custom',
    unread       INTEGER NOT NULL DEFAULT 0,
    total        INTEGER NOT NULL DEFAULT 0,
    uid_validity INTEGER NOT NULL DEFAULT 0,
    last_uid     INTEGER NOT NULL DEFAULT 0,
    sort_order   INTEGER NOT NULL DEFAULT 0,
    selectable   INTEGER NOT NULL DEFAULT 1,
    remote_id    TEXT NOT NULL DEFAULT '',
    sync_state   TEXT NOT NULL DEFAULT '',
    UNIQUE(account_id, name)
);

CREATE TABLE messages (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id      INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    mailbox_id      INTEGER NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
    uid             INTEGER,
    message_id      TEXT NOT NULL DEFAULT '',
    thread_id       TEXT NOT NULL DEFAULT '',
    subject         TEXT NOT NULL DEFAULT '',
    from_name       TEXT NOT NULL DEFAULT '',
    from_addr       TEXT NOT NULL DEFAULT '',
    to_addrs        TEXT NOT NULL DEFAULT '[]',
    cc_addrs        TEXT NOT NULL DEFAULT '[]',
    bcc_addrs       TEXT NOT NULL DEFAULT '[]',
    reply_to        TEXT NOT NULL DEFAULT '',
    in_reply_to     TEXT NOT NULL DEFAULT '',
    refs            TEXT NOT NULL DEFAULT '[]',
    date            INTEGER NOT NULL DEFAULT 0,
    internal_date   INTEGER NOT NULL DEFAULT 0,
    size            INTEGER NOT NULL DEFAULT 0,
    snippet         TEXT NOT NULL DEFAULT '',
    seen            INTEGER NOT NULL DEFAULT 0,
    flagged         INTEGER NOT NULL DEFAULT 0,
    answered        INTEGER NOT NULL DEFAULT 0,
    draft           INTEGER NOT NULL DEFAULT 0,
    has_attachments INTEGER NOT NULL DEFAULT 0,
    raw_path        TEXT NOT NULL DEFAULT '',
    body_loaded     INTEGER NOT NULL DEFAULT 0,
    created_at      INTEGER NOT NULL,
    remote_id       TEXT NOT NULL DEFAULT '',
    UNIQUE(account_id, mailbox_id, uid)
);

CREATE TABLE bodies (
    message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
    text_body  TEXT NOT NULL DEFAULT '',
    html_body  TEXT NOT NULL DEFAULT '',
    calendar   TEXT NOT NULL DEFAULT ''
);

CREATE TABLE attachments (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    part       INTEGER NOT NULL,
    filename   TEXT NOT NULL DEFAULT '',
    mime       TEXT NOT NULL DEFAULT 'application/octet-stream',
    size       INTEGER NOT NULL DEFAULT 0,
    content_id TEXT NOT NULL DEFAULT '',
    inline     INTEGER NOT NULL DEFAULT 0,
    saved_path TEXT NOT NULL DEFAULT ''
);

CREATE TABLE drafts (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id  INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    to_addrs    TEXT NOT NULL DEFAULT '[]',
    cc_addrs    TEXT NOT NULL DEFAULT '[]',
    bcc_addrs   TEXT NOT NULL DEFAULT '[]',
    subject     TEXT NOT NULL DEFAULT '',
    body_html   TEXT NOT NULL DEFAULT '',
    attachments TEXT NOT NULL DEFAULT '[]',
    in_reply_to TEXT NOT NULL DEFAULT '',
    refs        TEXT NOT NULL DEFAULT '[]',
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL
);

CREATE TABLE outbox (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id   INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    to_addrs     TEXT NOT NULL DEFAULT '[]',
    cc_addrs     TEXT NOT NULL DEFAULT '[]',
    bcc_addrs    TEXT NOT NULL DEFAULT '[]',
    subject      TEXT NOT NULL DEFAULT '',
    body_html    TEXT NOT NULL DEFAULT '',
    attachments  TEXT NOT NULL DEFAULT '[]',
    in_reply_to  TEXT NOT NULL DEFAULT '',
    refs         TEXT NOT NULL DEFAULT '[]',
    scheduled_at INTEGER NOT NULL,
    status       TEXT NOT NULL DEFAULT 'queued',
    error        TEXT NOT NULL DEFAULT '',
    attempts     INTEGER NOT NULL DEFAULT 0,
    created_at   INTEGER NOT NULL,
    sent_at      INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE contacts (
    email      TEXT PRIMARY KEY,
    name       TEXT NOT NULL DEFAULT '',
    seen_count INTEGER NOT NULL DEFAULT 1,
    last_seen  INTEGER NOT NULL
);

CREATE TABLE settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE sync_log (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id INTEGER NOT NULL,
    at         INTEGER NOT NULL,
    ok         INTEGER NOT NULL,
    message    TEXT NOT NULL
);

CREATE TABLE pending_flags (
    message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
    seen       INTEGER,
    flagged    INTEGER,
    answered   INTEGER,
    created_at INTEGER NOT NULL
);
"#;

/// Create a fully seeded v4 database at `dir/dbx-mail.db`.
pub fn v4_fixture(dir: &Path) -> PathBuf {
    let path = dir.join("dbx-mail.db");
    let conn = Connection::open(&path).expect("create fixture database");
    conn.execute_batch(SCHEMA_V4).expect("fixture schema");
    seed(&conn);
    drop(conn);
    path
}

fn seed(conn: &Connection) {
    // Account 1: classic IMAP/SMTP with a stored password reference.
    conn.execute(
        "INSERT INTO accounts(id, email, display_name, username, password_ref, provider, auth_type, \
             imap_host, imap_port, imap_security, smtp_host, smtp_port, smtp_security, signature, \
             color, sync_enabled, sync_interval, last_sync_at, host_bound, client_secret_ref, created_at) \
         VALUES (1, 'alice@example.com', 'Alice', 'alice', 'keyring:alice', 'imap', 'password', \
             'imap.example.com', 993, 'tls', 'smtp.example.com', 465, 'tls', 'Alice signature', \
             '#e8660c', 1, 5, 1700000000000, 0, '', 1600000000000)",
        [],
    )
    .unwrap();

    // Account 2: Microsoft Graph + OAuth2 (tokens live outside this DB).
    conn.execute(
        "INSERT INTO accounts(id, email, display_name, username, password_ref, provider, auth_type, \
             tenant_id, client_id, imap_host, imap_port, imap_security, smtp_host, smtp_port, \
             smtp_security, sync_enabled, sync_interval, host_bound, created_at) \
         VALUES (2, 'bob@contoso.com', 'Bob', 'bob@contoso.com', '', 'graph', 'oauth2', \
             'common', 'client-123', 'outlook.office365.com', 993, 'tls', 'smtp.office365.com', 587, \
             'starttls', 1, 10, 0, 1600000000000)",
        [],
    )
    .unwrap();

    // Account 3: app-only account bound to the DBX host connection.
    conn.execute(
        "INSERT INTO accounts(id, email, display_name, username, password_ref, provider, auth_type, \
             tenant_id, client_id, user_id, client_secret_ref, imap_host, imap_port, imap_security, \
             smtp_host, smtp_port, smtp_security, host_bound, host_connection_id, created_at) \
         VALUES (3, 'carol@example.com', 'Carol', 'carol', '', 'imap', 'oauth2_app', \
             'tenant-1', 'client-456', 'carol@example.com', 'secret:carol', 'imap.example.com', 993, \
             'tls', 'smtp.example.com', 465, 'tls', 1, 'conn-1', 1600000000000)",
        [],
    )
    .unwrap();

    conn.execute(
        "INSERT INTO mailboxes(id, account_id, name, role, unread, total) \
         VALUES (1, 1, 'INBOX', 'inbox', 1, 2)",
        [],
    )
    .unwrap();

    for (id, subject) in [(1_i64, "Hello"), (2, "Re: Hello")] {
        conn.execute(
            "INSERT INTO messages(id, account_id, mailbox_id, uid, subject, from_addr, to_addrs, \
                 date, created_at) VALUES (?1, 1, 1, ?1, ?2, 'alice@example.com', '[\"bob@example.com\"]', \
                 1700000000000, 1700000000000)",
            params![id, subject],
        )
        .unwrap();
    }

    conn.execute(
        "INSERT INTO bodies(message_id, text_body, html_body) VALUES (1, 'plain', '<p>html</p>')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO attachments(message_id, part, filename, mime, size, saved_path) \
         VALUES (1, 1, 'report.pdf', 'application/pdf', 42, '/tmp/dbx-mail/report.pdf')",
        [],
    )
    .unwrap();

    conn.execute(
        "INSERT INTO drafts(id, account_id, to_addrs, cc_addrs, bcc_addrs, subject, body_html, \
             attachments, created_at, updated_at) \
         VALUES (1, 1, '[\"a@example.com\",\"shared@example.com\"]', '[\"shared@example.com\",\"c@example.com\"]', \
             '[\"d@example.com\"]', 'Draft subject', '<p>draft</p>', \
             '[{\"index\":1,\"filename\":\"draft.pdf\",\"mime\":\"application/pdf\",\"size\":7, \
               \"contentId\":\"\",\"inline\":false}]', 1600000000000, 1700000001000)",
        [],
    )
    .unwrap();

    conn.execute(
        "INSERT INTO outbox(id, account_id, to_addrs, subject, scheduled_at, status, attempts, created_at) \
         VALUES (1, 1, '[\"x@example.com\"]', 'Queued', 1700000005000, 'queued', 0, 1700000000000)",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO outbox(id, account_id, to_addrs, subject, scheduled_at, status, attempts, created_at) \
         VALUES (2, 1, '[\"y@example.com\"]', 'Failed', 1700000000000, 'failed', 3, 1699999999000)",
        [],
    )
    .unwrap();

    conn.execute(
        "INSERT INTO contacts(email, name, seen_count, last_seen) \
         VALUES ('a@example.com', 'A', 2, 1700000000000), ('b@example.com', 'B', 1, 1700000000000)",
        [],
    )
    .unwrap();

    conn.execute(
        "INSERT INTO settings(key, value) VALUES \
         ('ui.theme', 'dark'), ('ui.locale', 'zh-CN'), ('auth.token', 'super-secret-value')",
        [],
    )
    .unwrap();

    conn.execute(
        "INSERT INTO sync_log(account_id, at, ok, message) \
         VALUES (1, 1700000000000, 1, 'ok')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO pending_flags(message_id, seen, flagged, answered, created_at) \
         VALUES (1, 1, 0, 0, 1700000000000)",
        [],
    )
    .unwrap();
}

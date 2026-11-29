//! Read-only access to the legacy `dbx-mail.db` (schema v4).
//!
//! The source schema is defined in `backend/src/db.rs`. This module mirrors
//! the real v4 column names and never writes to the database: the connection
//! is opened with `SQLITE_OPEN_READ_ONLY` and every statement is a `SELECT`
//! or a `PRAGMA` read.

use std::collections::{HashMap, HashSet};
use std::fmt;
use std::fs;
use std::path::{Path, PathBuf};

use rusqlite::{Connection, OpenFlags};

use crate::report::{
    AccountReport, Counts, DraftReport, Endpoint, OutboxReport, Report, SettingsReport, SourceInfo,
};

/// The legacy schema this tool understands (the plugin's latest
/// `PRAGMA user_version`).
pub const LEGACY_SCHEMA_VERSION: i64 = 4;

/// Tables created unconditionally by `backend/src/db.rs::migrate`.
const REQUIRED_TABLES: &[&str] = &[
    "accounts",
    "mailboxes",
    "messages",
    "bodies",
    "attachments",
    "drafts",
    "outbox",
    "contacts",
    "settings",
    "sync_log",
    "pending_flags",
];

/// Columns read below. The v2-v4 columns are checked explicitly so a database
/// that was never opened by the current plugin fails with a clear message
/// instead of an opaque "no such column".
const REQUIRED_COLUMNS: &[(&str, &[&str])] = &[
    (
        "accounts",
        &[
            "id",
            "email",
            "display_name",
            "username",
            "password_ref",
            "provider",
            "auth_type",
            "imap_host",
            "imap_port",
            "imap_security",
            "smtp_host",
            "smtp_port",
            "smtp_security",
            "signature",
            "color",
            "sync_enabled",
            "sync_interval",
            "last_sync_at",
            "host_bound",
            "client_secret_ref",
        ],
    ),
    (
        "drafts",
        &[
            "id",
            "account_id",
            "to_addrs",
            "cc_addrs",
            "bcc_addrs",
            "subject",
            "attachments",
            "updated_at",
        ],
    ),
    (
        "outbox",
        &["id", "account_id", "status", "scheduled_at", "attempts"],
    ),
    ("settings", &["key"]),
    ("attachments", &["saved_path"]),
];

#[derive(Debug)]
pub enum Error {
    NotFound(PathBuf),
    NotAFile(PathBuf),
    NotSqlite(PathBuf, String),
    OpenFailed(PathBuf, String),
    MissingTables(Vec<String>),
    UnsupportedSchema {
        version: i64,
        missing_columns: Vec<String>,
    },
    Sqlite(rusqlite::Error),
    Io(std::io::Error),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Error::NotFound(path) => write!(f, "database file not found: {}", path.display()),
            Error::NotAFile(path) => write!(f, "not a regular file: {}", path.display()),
            Error::NotSqlite(path, detail) => {
                write!(f, "not a SQLite database: {} ({detail})", path.display())
            }
            Error::OpenFailed(path, detail) => write!(
                f,
                "cannot open database read-only: {} ({detail}); \
                 if the mail app is running, quit it and retry (WAL journal)",
                path.display()
            ),
            Error::MissingTables(tables) => write!(
                f,
                "not a DBX Mail database (missing tables: {})",
                tables.join(", ")
            ),
            Error::UnsupportedSchema {
                version,
                missing_columns,
            } => write!(
                f,
                "unsupported DBX Mail schema (user_version={version}, expected v{LEGACY_SCHEMA_VERSION}; \
                 missing columns: {}); open the database once with the current plugin to migrate it",
                missing_columns.join(", ")
            ),
            Error::Sqlite(err) => write!(f, "database query failed: {err}"),
            Error::Io(err) => write!(f, "I/O error: {err}"),
        }
    }
}

impl std::error::Error for Error {}

impl From<rusqlite::Error> for Error {
    fn from(value: rusqlite::Error) -> Self {
        Error::Sqlite(value)
    }
}

impl From<std::io::Error> for Error {
    fn from(value: std::io::Error) -> Self {
        Error::Io(value)
    }
}

struct AccountRow {
    id: i64,
    email: String,
    display_name: String,
    username: String,
    password_ref: String,
    provider: String,
    auth_type: String,
    imap_host: String,
    imap_port: i64,
    imap_security: String,
    smtp_host: String,
    smtp_port: i64,
    smtp_security: String,
    signature: String,
    color: String,
    sync_enabled: bool,
    sync_interval: i64,
    last_sync_at: i64,
    host_bound: bool,
    client_secret_ref: String,
}

struct DraftRow {
    id: i64,
    account_id: i64,
    to_addrs: String,
    cc_addrs: String,
    bcc_addrs: String,
    subject: String,
    attachments: String,
    updated_at: i64,
}

/// Drafts plus attachment-reference totals used for migration warnings.
struct DraftRead {
    drafts: Vec<DraftReport>,
    attachment_refs: usize,
    drafts_with_refs: usize,
}

/// Build the migration report for `path`. The source database is opened
/// read-only and is never modified.
pub fn build_report(path: &Path) -> Result<Report, Error> {
    let conn = open_readonly(path)?;
    check_schema(&conn)?;

    let schema_version: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    let size_bytes = fs::metadata(path)?.len();

    let accounts = read_accounts(&conn)?;
    let draft_read = read_drafts(&conn)?;
    let outbox = read_outbox(&conn)?;
    let settings = read_settings(&conn)?;
    let counts = read_counts(&conn)?;

    let mut warnings = Vec::new();
    collect_warnings(&conn, &accounts, &draft_read, &outbox, &mut warnings)?;

    let drafts = draft_read.drafts;

    let accounts = accounts
        .into_iter()
        .map(|row| AccountReport {
            id: row.id,
            email: row.email,
            display_name: row.display_name,
            username: row.username,
            imap: Endpoint {
                host: row.imap_host,
                port: row.imap_port,
                security: row.imap_security,
            },
            smtp: Endpoint {
                host: row.smtp_host,
                port: row.smtp_port,
                security: row.smtp_security,
            },
            signature: row.signature,
            color: row.color,
            sync_enabled: row.sync_enabled,
            sync_interval: row.sync_interval,
            last_sync_at: row.last_sync_at,
            has_password_ref: !row.password_ref.trim().is_empty(),
            has_oauth: is_oauth_account(&row.provider, &row.auth_type),
        })
        .collect();

    Ok(Report {
        schema_version,
        source: SourceInfo {
            path: path.to_string_lossy().into_owned(),
            size_bytes,
            sha256: None,
        },
        accounts,
        counts,
        drafts,
        outbox,
        settings,
        warnings,
    })
}

/// Open an existing SQLite file strictly read-only.
pub fn open_readonly(path: &Path) -> Result<Connection, Error> {
    let metadata = match fs::metadata(path) {
        Ok(metadata) => metadata,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Err(Error::NotFound(path.to_path_buf()));
        }
        Err(err) => return Err(Error::Io(err)),
    };
    if !metadata.is_file() {
        return Err(Error::NotAFile(path.to_path_buf()));
    }

    let conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|err| Error::OpenFailed(path.to_path_buf(), err.to_string()))?;

    // Force SQLite to read the header so a non-database file is detected here
    // rather than in a later query.
    if let Err(err) = conn.query_row("SELECT count(*) FROM sqlite_master", [], |row| {
        row.get::<_, i64>(0)
    }) {
        return Err(classify_read_error(path, err));
    }
    Ok(conn)
}

fn classify_read_error(path: &Path, err: rusqlite::Error) -> Error {
    if err.sqlite_error_code() == Some(rusqlite::ErrorCode::NotADatabase) {
        Error::NotSqlite(path.to_path_buf(), err.to_string())
    } else {
        Error::Sqlite(err)
    }
}

fn check_schema(conn: &Connection) -> Result<(), Error> {
    let existing: HashSet<String> = {
        let mut stmt = conn.prepare("SELECT name FROM sqlite_master WHERE type = 'table'")?;
        let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
        let mut set = HashSet::new();
        for row in rows {
            set.insert(row?);
        }
        set
    };

    let missing_tables: Vec<String> = REQUIRED_TABLES
        .iter()
        .filter(|table| !existing.contains(**table))
        .map(|table| (*table).to_string())
        .collect();
    if !missing_tables.is_empty() {
        return Err(Error::MissingTables(missing_tables));
    }

    let version: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    let mut missing_columns = Vec::new();
    for (table, columns) in REQUIRED_COLUMNS {
        let present = table_columns(conn, table)?;
        for column in *columns {
            if !present.contains(*column) {
                missing_columns.push(format!("{table}.{column}"));
            }
        }
    }
    if !missing_columns.is_empty() {
        return Err(Error::UnsupportedSchema {
            version,
            missing_columns,
        });
    }
    Ok(())
}

fn table_columns(conn: &Connection, table: &str) -> Result<HashSet<String>, Error> {
    // `table` comes from the fixed REQUIRED_COLUMNS list, never from input.
    let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})"))?;
    let rows = stmt.query_map([], |row| row.get::<_, String>("name"))?;
    let mut columns = HashSet::new();
    for row in rows {
        columns.insert(row?);
    }
    Ok(columns)
}

fn read_accounts(conn: &Connection) -> Result<Vec<AccountRow>, Error> {
    let mut stmt = conn.prepare(
        "SELECT id, email, display_name, username, password_ref, provider, auth_type, \
                imap_host, imap_port, imap_security, smtp_host, smtp_port, smtp_security, \
                signature, color, sync_enabled, sync_interval, last_sync_at, host_bound, \
                client_secret_ref \
         FROM accounts ORDER BY sort_order, id",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok(AccountRow {
            id: row.get("id")?,
            email: row.get("email")?,
            display_name: row.get("display_name")?,
            username: row.get("username")?,
            password_ref: row.get("password_ref")?,
            provider: row.get("provider")?,
            auth_type: row.get("auth_type")?,
            imap_host: row.get("imap_host")?,
            imap_port: row.get("imap_port")?,
            imap_security: row.get("imap_security")?,
            smtp_host: row.get("smtp_host")?,
            smtp_port: row.get("smtp_port")?,
            smtp_security: row.get("smtp_security")?,
            signature: row.get("signature")?,
            color: row.get("color")?,
            sync_enabled: row.get::<_, i64>("sync_enabled")? != 0,
            sync_interval: row.get("sync_interval")?,
            last_sync_at: row.get("last_sync_at")?,
            host_bound: row.get::<_, i64>("host_bound")? != 0,
            client_secret_ref: row.get("client_secret_ref")?,
        })
    })?;

    let mut accounts = Vec::new();
    for row in rows {
        accounts.push(row?);
    }
    Ok(accounts)
}

fn read_drafts(conn: &Connection) -> Result<DraftRead, Error> {
    let mut stmt = conn.prepare(
        "SELECT id, account_id, to_addrs, cc_addrs, bcc_addrs, subject, attachments, updated_at \
         FROM drafts ORDER BY updated_at DESC",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok(DraftRow {
            id: row.get("id")?,
            account_id: row.get("account_id")?,
            to_addrs: row.get("to_addrs")?,
            cc_addrs: row.get("cc_addrs")?,
            bcc_addrs: row.get("bcc_addrs")?,
            subject: row.get("subject")?,
            attachments: row.get("attachments")?,
            updated_at: row.get("updated_at")?,
        })
    })?;

    let mut drafts = Vec::new();
    let mut attachment_refs = 0usize;
    let mut drafts_with_refs = 0usize;
    for row in rows {
        let row = row?;
        let mut recipients = Vec::new();
        let mut seen = HashSet::new();
        for raw in [&row.to_addrs, &row.cc_addrs, &row.bcc_addrs] {
            for addr in parse_addr_list(raw) {
                if seen.insert(addr.clone()) {
                    recipients.push(addr);
                }
            }
        }
        let refs = json_array_len(&row.attachments);
        if refs > 0 {
            attachment_refs += refs;
            drafts_with_refs += 1;
        }
        drafts.push(DraftReport {
            id: row.id,
            account_id: row.account_id,
            subject: row.subject,
            recipients,
            updated_at: row.updated_at,
        });
    }
    Ok(DraftRead {
        drafts,
        attachment_refs,
        drafts_with_refs,
    })
}

fn read_outbox(conn: &Connection) -> Result<Vec<OutboxReport>, Error> {
    let mut stmt = conn.prepare(
        "SELECT id, account_id, status, scheduled_at, attempts FROM outbox \
         ORDER BY scheduled_at, id",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok(OutboxReport {
            id: row.get("id")?,
            account_id: row.get("account_id")?,
            state: row.get("status")?,
            scheduled_at: row.get("scheduled_at")?,
            attempts: row.get("attempts")?,
        })
    })?;

    let mut outbox = Vec::new();
    for row in rows {
        outbox.push(row?);
    }
    Ok(outbox)
}

fn read_settings(conn: &Connection) -> Result<SettingsReport, Error> {
    let mut stmt = conn.prepare("SELECT key FROM settings ORDER BY key")?;
    let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;

    let mut keys = Vec::new();
    let mut sensitive = Vec::new();
    for row in rows {
        let key = row?;
        if looks_sensitive(&key) {
            sensitive.push(key.clone());
        }
        keys.push(key);
    }
    Ok(SettingsReport {
        keys,
        sensitive_keys_present: sensitive,
    })
}

fn read_counts(conn: &Connection) -> Result<Counts, Error> {
    // Table names come from the fixed list above; no user input is interpolated.
    fn count(conn: &Connection, table: &str) -> Result<i64, Error> {
        Ok(
            conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
                row.get(0)
            })?,
        )
    }

    Ok(Counts {
        mailboxes: count(conn, "mailboxes")?,
        messages: count(conn, "messages")?,
        bodies: count(conn, "bodies")?,
        attachments: count(conn, "attachments")?,
        drafts: count(conn, "drafts")?,
        outbox: count(conn, "outbox")?,
        contacts: count(conn, "contacts")?,
        settings: count(conn, "settings")?,
        sync_log: count(conn, "sync_log")?,
        pending_flags: count(conn, "pending_flags")?,
    })
}

fn collect_warnings(
    conn: &Connection,
    accounts: &[AccountRow],
    drafts: &DraftRead,
    outbox: &[OutboxReport],
    warnings: &mut Vec<String>,
) -> Result<(), Error> {
    let mut email_counts: HashMap<&str, usize> = HashMap::new();
    for account in accounts {
        *email_counts.entry(account.email.as_str()).or_default() += 1;
    }

    for account in accounts {
        let label = format!("account {} ({})", account.id, account.email);

        if account.provider == "graph" || account.auth_type == "oauth2" {
            warnings.push(format!(
                "{label}: Microsoft Graph/OAuth tokens are not stored in this database; \
                 the account must be re-authorized after migration"
            ));
        }
        if account.auth_type == "oauth2_app" || !account.client_secret_ref.trim().is_empty() {
            warnings.push(format!(
                "{label}: app-only/client-credentials account; the client secret lives in the \
                 secret store and must be re-entered after migration"
            ));
        }
        if account.host_bound {
            warnings.push(format!(
                "{label}: credentials are supplied by the DBX host connection and are not in \
                 this database; reconnect the host connection after migration"
            ));
        }
        if !account.password_ref.trim().is_empty() {
            warnings.push(format!(
                "{label}: password_ref points to a stored credential that this tool cannot \
                 validate; confirm the password after migration"
            ));
        } else if account.auth_type == "password" && !account.host_bound {
            warnings.push(format!(
                "{label}: password authentication but no password_ref is stored; the password \
                 must be re-entered"
            ));
        }
    }

    for (email, count) in &email_counts {
        if *count > 1 {
            warnings.push(format!(
                "{count} accounts share the email address {email}; verify the duplicate before \
                 migration"
            ));
        }
    }

    if drafts.attachment_refs > 0 {
        warnings.push(format!(
            "{} draft attachment reference(s) across {} draft(s) may point to files that are no \
             longer available; re-attach them after migration",
            drafts.attachment_refs, drafts.drafts_with_refs
        ));
    }

    let stale_attachment_paths: i64 = conn.query_row(
        "SELECT COUNT(*) FROM attachments WHERE saved_path <> ''",
        [],
        |row| row.get(0),
    )?;
    if stale_attachment_paths > 0 {
        warnings.push(format!(
            "{stale_attachment_paths} cached attachment file(s) have a local saved_path; those \
             paths may be invalid after migration"
        ));
    }

    let failed_outbox = outbox
        .iter()
        .filter(|item| item.state == "failed" || item.state == "error")
        .count();
    if failed_outbox > 0 {
        warnings.push(format!(
            "{failed_outbox} outbox item(s) are in a failed state; review them before migration"
        ));
    }

    Ok(())
}

fn is_oauth_account(provider: &str, auth_type: &str) -> bool {
    provider == "graph" || auth_type == "oauth2" || auth_type == "oauth2_app"
}

fn looks_sensitive(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    [
        "password",
        "passwd",
        "secret",
        "token",
        "credential",
        "apikey",
        "api_key",
        "private_key",
        "auth",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
}

fn parse_addr_list(raw: &str) -> Vec<String> {
    serde_json::from_str::<Vec<String>>(raw).unwrap_or_default()
}

fn json_array_len(raw: &str) -> usize {
    serde_json::from_str::<Vec<serde_json::Value>>(raw)
        .map(|values| values.len())
        .unwrap_or(0)
}

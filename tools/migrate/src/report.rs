//! Migration report types. Serialized with camelCase keys.

use serde::Serialize;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    /// `PRAGMA user_version` of the source database.
    pub schema_version: i64,
    pub source: SourceInfo,
    pub accounts: Vec<AccountReport>,
    pub counts: Counts,
    pub drafts: Vec<DraftReport>,
    pub outbox: Vec<OutboxReport>,
    pub settings: SettingsReport,
    pub warnings: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceInfo {
    pub path: String,
    pub size_bytes: u64,
    /// Reserved for a future checksum; omitted until implemented (no extra
    /// dependency is pulled in for P1).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountReport {
    pub id: i64,
    pub email: String,
    pub display_name: String,
    pub username: String,
    pub imap: Endpoint,
    pub smtp: Endpoint,
    pub signature: String,
    pub color: String,
    pub sync_enabled: bool,
    pub sync_interval: i64,
    pub last_sync_at: i64,
    /// `password_ref` is non-empty in the legacy row.
    pub has_password_ref: bool,
    /// OAuth2 / Microsoft Graph account (tokens live outside this DB).
    #[serde(rename = "hasOAuth")]
    pub has_oauth: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Endpoint {
    pub host: String,
    pub port: i64,
    pub security: String,
}

#[derive(Debug, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Counts {
    pub mailboxes: i64,
    pub messages: i64,
    pub bodies: i64,
    pub attachments: i64,
    pub drafts: i64,
    pub outbox: i64,
    pub contacts: i64,
    pub settings: i64,
    pub sync_log: i64,
    pub pending_flags: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftReport {
    pub id: i64,
    pub account_id: i64,
    pub subject: String,
    /// Union of to/cc/bcc (deduplicated, order preserved).
    pub recipients: Vec<String>,
    pub updated_at: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OutboxReport {
    pub id: i64,
    pub account_id: i64,
    /// Legacy `outbox.status` (queued / sending / sent / failed).
    pub state: String,
    pub scheduled_at: i64,
    pub attempts: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsReport {
    /// Setting names only; values are never emitted.
    pub keys: Vec<String>,
    /// Names of keys that look credential-related. Values are not read.
    pub sensitive_keys_present: Vec<String>,
}

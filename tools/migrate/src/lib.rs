//! Read-only reader for the legacy DBX Mail SQLite database.
//!
//! P1 scope: inspect `dbx-mail.db` and emit a migration report. This crate
//! never opens the database for writing and never touches the new
//! `flectar-mail-core` store.

pub mod db;
pub mod report;

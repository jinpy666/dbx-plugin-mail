mod common;

use std::fs;

use dbx_mail_migrate::db;
use rusqlite::Connection;

#[test]
fn missing_file_is_reported() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("nope.db");

    match db::build_report(&path) {
        Err(db::Error::NotFound(reported)) => assert_eq!(reported, path),
        other => panic!("expected NotFound, got {other:?}"),
    }
}

#[test]
fn non_sqlite_file_is_reported() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("notes.db");
    fs::write(
        &path,
        b"this is definitely not a SQLite database\n".repeat(32),
    )
    .unwrap();

    match db::build_report(&path) {
        Err(db::Error::NotSqlite(reported, _)) => assert_eq!(reported, path),
        other => panic!("expected NotSqlite, got {other:?}"),
    }
}

#[test]
fn empty_sqlite_file_reports_missing_tables() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("empty.db");
    drop(Connection::open(&path).unwrap());

    match db::build_report(&path) {
        Err(db::Error::MissingTables(missing)) => {
            assert!(missing.iter().any(|table| table == "accounts"));
            assert!(missing.iter().any(|table| table == "settings"));
        }
        other => panic!("expected MissingTables, got {other:?}"),
    }
}

#[test]
fn old_schema_missing_v2_columns_is_rejected() {
    let dir = tempfile::tempdir().unwrap();
    let path = common::v4_fixture(dir.path());
    {
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch("ALTER TABLE accounts DROP COLUMN provider")
            .unwrap();
    }

    match db::build_report(&path) {
        Err(db::Error::UnsupportedSchema {
            version,
            missing_columns,
        }) => {
            assert_eq!(version, 4);
            assert_eq!(missing_columns, vec!["accounts.provider"]);
        }
        other => panic!("expected UnsupportedSchema, got {other:?}"),
    }
}

#[test]
fn report_does_not_write_to_a_readonly_database_file() {
    let dir = tempfile::tempdir().unwrap();
    let path = common::v4_fixture(dir.path());

    // Read-only permissions are the strongest check that the opener never
    // attempts a write (WAL setup, migration, etc.).
    let mut permissions = fs::metadata(&path).unwrap().permissions();
    permissions.set_readonly(true);
    fs::set_permissions(&path, permissions.clone()).unwrap();

    let result = db::build_report(&path);

    // Restore before asserting so tempdir cleanup works on all platforms.
    permissions.set_readonly(false);
    fs::set_permissions(&path, permissions).unwrap();

    let report = result.expect("report from read-only file");
    assert_eq!(report.accounts.len(), 3);
    assert_eq!(report.counts.messages, 2);
}

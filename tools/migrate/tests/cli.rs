mod common;

use std::fs;
use std::process::Command;

const BIN: &str = env!("CARGO_BIN_EXE_migrate");

fn run(args: &[&str]) -> std::process::Output {
    Command::new(BIN).args(args).output().expect("run migrate")
}

#[test]
fn apply_prints_notice_and_exits_two() {
    let output = run(&["--apply"]);
    assert_eq!(output.status.code(), Some(2));
    assert_eq!(
        String::from_utf8_lossy(&output.stdout).trim(),
        "apply is not implemented in P1"
    );
}

#[test]
fn help_exits_zero() {
    let output = run(&["--help"]);
    assert_eq!(output.status.code(), Some(0));
    assert!(String::from_utf8_lossy(&output.stdout).contains("--from"));
}

#[test]
fn report_is_written_to_stdout_by_default() {
    let dir = tempfile::tempdir().unwrap();
    let path = common::v4_fixture(dir.path());

    let output = run(&["--from", path.to_str().unwrap()]);
    assert_eq!(output.status.code(), Some(0), "{output:?}");

    let value: serde_json::Value = serde_json::from_slice(&output.stdout).expect("stdout is JSON");
    assert_eq!(value["schemaVersion"], 4);
    assert_eq!(value["counts"]["messages"], 2);
    assert_eq!(value["counts"]["syncLog"], 1);
    assert_eq!(value["accounts"].as_array().unwrap().len(), 3);
    assert!(value["source"]["path"]
        .as_str()
        .unwrap()
        .ends_with("dbx-mail.db"));

    // A dry run must not leave WAL/SHM side files behind.
    let entries: Vec<String> = fs::read_dir(dir.path())
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(entries, vec!["dbx-mail.db".to_string()]);
}

#[test]
fn report_can_be_written_to_a_file() {
    let dir = tempfile::tempdir().unwrap();
    let path = common::v4_fixture(dir.path());
    let out = dir.path().join("report.json");

    let output = run(&[
        "--from",
        path.to_str().unwrap(),
        "--out",
        out.to_str().unwrap(),
        "--dry-run",
    ]);
    assert_eq!(output.status.code(), Some(0), "{output:?}");
    assert!(String::from_utf8_lossy(&output.stdout).starts_with("wrote "));

    let written = fs::read_to_string(&out).unwrap();
    let value: serde_json::Value = serde_json::from_str(&written).unwrap();
    assert_eq!(value["schemaVersion"], 4);
    assert_eq!(value["settings"]["sensitiveKeysPresent"][0], "auth.token");
    assert!(!written.contains("super-secret-value"));
}

#[test]
fn missing_from_argument_exits_one() {
    let output = run(&[]);
    assert_eq!(output.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&output.stderr).contains("--from"));
}

#[test]
fn missing_database_exits_one() {
    let dir = tempfile::tempdir().unwrap();
    let missing = dir.path().join("nope.db");

    let output = run(&["--from", missing.to_str().unwrap()]);
    assert_eq!(output.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&output.stderr).contains("not found"));
}

#[test]
fn unknown_argument_exits_one() {
    let output = run(&["--bogus"]);
    assert_eq!(output.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&output.stderr).contains("unknown argument"));
}

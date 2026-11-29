//! CLI entry point for the read-only legacy-database migration report.
//!
//! Exit codes:
//!   0  report produced
//!   1  invalid usage, unreadable database, or unsupported schema
//!   2  `--apply` requested (apply is not implemented in P1)

use std::env;
use std::ffi::OsString;
use std::fs;
use std::path::PathBuf;
use std::process::ExitCode;

use dbx_mail_migrate::db;

const APPLY_NOT_IMPLEMENTED: &str = "apply is not implemented in P1";

enum Command {
    Help,
    Version,
    Apply,
    Report { from: PathBuf, out: Option<PathBuf> },
}

fn main() -> ExitCode {
    match run() {
        Ok(code) => code,
        Err(message) => {
            eprintln!("error: {message}");
            ExitCode::from(1)
        }
    }
}

fn run() -> Result<ExitCode, String> {
    let command = parse_args(env::args_os().skip(1))?;
    match command {
        Command::Help => {
            print!("{USAGE}");
            Ok(ExitCode::SUCCESS)
        }
        Command::Version => {
            println!("dbx-mail-migrate {}", env!("CARGO_PKG_VERSION"));
            Ok(ExitCode::SUCCESS)
        }
        Command::Apply => {
            println!("{APPLY_NOT_IMPLEMENTED}");
            Ok(ExitCode::from(2))
        }
        Command::Report { from, out } => {
            let report = db::build_report(&from).map_err(|err| err.to_string())?;
            let mut json = serde_json::to_string_pretty(&report)
                .map_err(|err| format!("failed to serialize report: {err}"))?;
            json.push('\n');

            match out {
                Some(path) => {
                    fs::write(&path, json)
                        .map_err(|err| format!("cannot write {}: {err}", path.display()))?;
                    println!("wrote {}", path.display());
                }
                None => print!("{json}"),
            }
            Ok(ExitCode::SUCCESS)
        }
    }
}

fn parse_args(mut args: impl Iterator<Item = OsString>) -> Result<Command, String> {
    let mut from: Option<PathBuf> = None;
    let mut out: Option<PathBuf> = None;
    let mut apply = false;

    while let Some(arg) = args.next() {
        let text = match arg.to_str() {
            Some(text) => text,
            None => return Err(format!("unsupported non-UTF-8 argument: {arg:?}")),
        };

        match text {
            "-h" | "--help" => return Ok(Command::Help),
            "-V" | "--version" => return Ok(Command::Version),
            "--apply" => apply = true,
            // Dry-run is the default; the flag is accepted for explicitness.
            "--dry-run" => {}
            "--from" | "--out" => {
                let value = args
                    .next()
                    .ok_or_else(|| format!("{text} requires a value"))?;
                set_path(&mut from, &mut out, text, value)?
            }
            _ if text.starts_with("--from=") => {
                let value = &text["--from=".len()..];
                if value.is_empty() {
                    return Err("--from requires a value".into());
                }
                set_from(&mut from, PathBuf::from(value))?
            }
            _ if text.starts_with("--out=") => {
                let value = &text["--out=".len()..];
                if value.is_empty() {
                    return Err("--out requires a value".into());
                }
                set_out(&mut out, PathBuf::from(value))?
            }
            _ => return Err(format!("unknown argument: {text}\n\n{USAGE}")),
        }
    }

    if apply {
        return Ok(Command::Apply);
    }

    let from = from.ok_or_else(|| format!("missing required --from\n\n{USAGE}"))?;
    Ok(Command::Report { from, out })
}

fn set_path(
    from: &mut Option<PathBuf>,
    out: &mut Option<PathBuf>,
    flag: &str,
    value: OsString,
) -> Result<(), String> {
    match flag {
        "--from" => set_from(from, PathBuf::from(value)),
        "--out" => set_out(out, PathBuf::from(value)),
        _ => unreachable!("set_path called with {flag}"),
    }
}

fn set_from(from: &mut Option<PathBuf>, value: PathBuf) -> Result<(), String> {
    if from.replace(value).is_some() {
        return Err("--from was given more than once".into());
    }
    Ok(())
}

fn set_out(out: &mut Option<PathBuf>, value: PathBuf) -> Result<(), String> {
    if out.replace(value).is_some() {
        return Err("--out was given more than once".into());
    }
    Ok(())
}

const USAGE: &str = "\
dbx-mail-migrate (P1, read-only)

Usage:
  migrate --from <path/to/dbx-mail.db> [--out report.json] [--dry-run]
  migrate --apply

Options:
  --from <path>   Legacy dbx-mail.db to inspect (required)
  --out <path>    Write the JSON report to a file (default: stdout)
  --dry-run       Inspect only, do not write anything (default)
  --apply         Not implemented in P1; prints a notice and exits 2
  -h, --help      Show this help
  -V, --version   Show the version

Exit codes:
  0  report produced
  1  invalid usage, missing/unreadable database, or unsupported schema
  2  --apply requested
";

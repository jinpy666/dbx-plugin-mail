//! B6：导入向导（邮件从 Thunderbird/Apple Mail/Outlook/通用 mbox 进来，
//! 账户从便携备份进来）。
//!
//! 邮件内容走 core 的 `mail_import` 子系统：`scan_folder` 识别 mbox/
//! Thunderbird（`.sbd` 子目录）/Apple Mail（`.mbox` 包）/Maildir/`.eml`/ZIP，
//! `import_mail` 把选中的文件夹写进「本地邮件」（首个导入自动建本地账户）
//! 或既有 POP3 账户。core 的 `SourceFolder.parts` 是 crate 私有，预览阶段
//! 拿不到精确条数，所以消息数由本文件自己的轻量扫描统计（mbox 流式数
//! From_ 分隔行、.eml 一文件一封、maildir 数 cur/new），导入结果以
//! `MailImportReport` 为准。
//!
//! 账户元数据走 core `import_account_configs`（`PortableAccountConfig`
//! JSON 备份；凭据不在备份里，导入后账户保持暂停直到本机重新授权）。
//!
//! 两阶段：`account/importPreview` 只扫描不写库；`account/import` 才写。

use std::io::{BufRead, Read as _};
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::sync::Arc;

use flectar_mail_core::mail_import::{scan_folder, Destination, MailImportRequest};
use flectar_mail_core::models::PortableAccountConfig;
use serde_json::{json, Value};

use super::EngineHandle;
use crate::{param_int, param_str, App, RpcError, RpcResult};

fn core_error(context: &str, error: flectar_mail_core::error::CoreError) -> RpcError {
    RpcError::internal(format!("{context}：{error}"))
}

fn source_error(context: &str, error: flectar_mail_core::migration::SourceError) -> RpcError {
    RpcError::invalid(format!("{context}：{error}"))
}

/// 预览扫描的上限：文件数与单文件扫描字节数，防被超大目录拖死。
const MAX_SCAN_ENTRIES: usize = 100_000;
const MAX_MBOX_SCAN_BYTES: u64 = 2 * 1024 * 1024 * 1024;

/// 预览里一个源文件夹。
struct PreviewFolder {
    name: String,
    kind: &'static str,
    messages: u64,
    bytes: u64,
}

/// 文件夹种类名（语义对应 core `mail_import::FolderKind`；core 的 `of`
/// 是 crate 私有，这里照它的命名规则拷了一份）。
fn folder_kind(name: &str) -> &'static str {
    match name.trim().to_lowercase().as_str() {
        "inbox" => "inbox",
        "drafts" | "draft" => "drafts",
        "sent" | "sent messages" | "sent items" | "sent mail" => "sent",
        "archive" | "archives" => "archive",
        "junk" | "spam" | "junk e-mail" | "junk email" => "junk",
        "trash" | "deleted messages" | "deleted items" | "bin" => "trash",
        _ => "other",
    }
}

/// 一个文件是不是 mbox（启发式：扩展名 .mbox，或开头是 "From " 分隔行）。
fn looks_like_mbox(path: &Path, head: &[u8]) -> bool {
    if path
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.eq_ignore_ascii_case("mbox"))
        .unwrap_or(false)
    {
        return true;
    }
    head.starts_with(b"From ")
}

/// 流式数一个 mbox 文件的 From_ 分隔行；超预算就停止并返回已数到的数
/// （`truncated` = true，前端标注「至少」）。
fn count_mbox_messages(path: &Path) -> Result<(u64, bool), RpcError> {
    let file = std::fs::File::open(path)
        .map_err(|error| RpcError::invalid(format!("无法读取 {}: {error}", path.display())))?;
    let mut reader = std::io::BufReader::with_capacity(256 * 1024, file);
    let mut count = 0u64;
    let mut scanned = 0u64;
    let mut truncated = false;
    loop {
        let mut line = Vec::new();
        match reader.read_until(b'\n', &mut line) {
            Ok(0) => break,
            Ok(read) => {
                scanned += read as u64;
                if scanned > MAX_MBOX_SCAN_BYTES {
                    truncated = true;
                    break;
                }
                if line.starts_with(b"From ") {
                    count += 1;
                }
            }
            Err(error) => {
                return Err(RpcError::invalid(format!(
                    "读取 {} 失败：{error}",
                    path.display()
                )))
            }
        }
    }
    Ok((count, truncated))
}

/// 一个目录里的消息：maildir 的 cur/new 子目录里的文件数。
fn count_plain_messages(path: &Path) -> u64 {
    let mut total = 0;
    for sub in ["cur", "new"] {
        let sub = path.join(sub);
        if let Ok(read) = std::fs::read_dir(&sub) {
            for entry in read.flatten() {
                if entry.metadata().map(|m| m.is_file()).unwrap_or(false) {
                    total += 1;
                }
            }
        }
    }
    total
}

fn dir_bytes(path: &Path) -> u64 {
    let Ok(entries) = std::fs::read_dir(path) else {
        return 0;
    };
    let mut total = 0;
    for entry in entries.flatten() {
        match entry.metadata() {
            Ok(metadata) if metadata.is_dir() => total += dir_bytes(&entry.path()),
            Ok(metadata) => total += metadata.len(),
            Err(_) => {}
        }
    }
    total
}

/// Apple Mail 的 `<name>.mbox` 包：数包里的 `mbox` 文件与递归子包。
fn scan_mbox_package(package: &Path, entries: &mut usize) -> Result<(u64, bool), RpcError> {
    let mut total = 0;
    let mut truncated = false;
    let Ok(read) = std::fs::read_dir(package) else {
        return Ok((0, false));
    };
    for entry in read.flatten() {
        *entries += 1;
        if *entries > MAX_SCAN_ENTRIES {
            return Ok((total, true));
        }
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_lowercase();
        let Ok(metadata) = entry.metadata() else {
            continue;
        };
        if metadata.is_dir() {
            if name.ends_with(".mbox") {
                let (messages, inner) = scan_mbox_package(&path, entries)?;
                total += messages;
                truncated |= inner;
            } else if name.ends_with(".sbd") {
                let (folders, inner) = scan_preview_dir(&path, entries)?;
                truncated |= inner;
                total += folders.iter().map(|folder| folder.messages).sum::<u64>();
            }
        } else if name == "mbox" || name.ends_with(".mbox") {
            let (messages, inner) = count_mbox_messages(&path)?;
            total += messages;
            truncated |= inner;
        } else if name.ends_with(".eml") || name.ends_with(".emlx") {
            total += 1;
        }
    }
    Ok((total, truncated))
}

/// 递归统计一个源目录：mbox 文件（带或不带扩展名）、Apple Mail 的
/// `.mbox` 包、Thunderbird 的 `.sbd` 子目录、maildir、`.eml`/`.emlx`。
/// 噪声文件（.msf/.js 等）不是以 "From " 开头，会被嗅探排除。
fn scan_preview_dir(dir: &Path, entries: &mut usize) -> Result<(Vec<PreviewFolder>, bool), RpcError> {
    let mut folders = Vec::new();
    let mut truncated = false;
    let Ok(read) = std::fs::read_dir(dir) else {
        return Ok((folders, truncated));
    };
    // 先收集，再分类：读目录迭代器期间不重入递归。
    let mut listed: Vec<(PathBuf, String, u64, bool)> = Vec::new();
    for entry in read.flatten() {
        *entries += 1;
        if *entries > MAX_SCAN_ENTRIES {
            truncated = true;
            break;
        }
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().into_owned();
        let Ok(metadata) = entry.metadata() else {
            continue;
        };
        listed.push((path, name, metadata.len(), metadata.is_dir()));
    }
    for (path, name, len, is_dir) in listed {
        if is_dir {
            if name.ends_with(".mbox") {
                // Apple Mail：`<name>.mbox` 包。
                let (messages, inner) = scan_mbox_package(&path, entries)?;
                truncated |= inner;
                folders.push(PreviewFolder {
                    kind: folder_kind(name.trim_end_matches(".mbox")),
                    name,
                    messages,
                    bytes: dir_bytes(&path),
                });
            } else if name.ends_with(".sbd") {
                // Thunderbird：子文件夹在 `.sbd` 里，递归扫描。
                let (sub_folders, inner) = scan_preview_dir(&path, entries)?;
                truncated |= inner;
                folders.extend(sub_folders);
            } else {
                let messages = count_plain_messages(&path);
                if messages > 0 {
                    folders.push(PreviewFolder {
                        kind: folder_kind(&name),
                        name,
                        messages,
                        bytes: dir_bytes(&path),
                    });
                }
            }
            continue;
        }
        let lower = name.to_lowercase();
        if lower == "mbox" || lower.ends_with(".mbox") {
            // 带扩展名的 mbox（含 Apple Mail 包内的裸 `mbox`）。
            let (messages, inner) = count_mbox_messages(&path)?;
            truncated |= inner;
            folders.push(PreviewFolder {
                kind: folder_kind(&name),
                name,
                messages,
                bytes: len,
            });
        } else if lower.ends_with(".eml") || lower.ends_with(".emlx") {
            folders.push(PreviewFolder {
                kind: "other",
                name,
                messages: 1,
                bytes: len,
            });
        } else if !lower.ends_with(".msf") && !lower.contains(".sbd") {
            // 无扩展名/罕见扩展名：嗅探开头是不是 From_ 分隔行。
            let mut head = Vec::new();
            let is_mbox = std::fs::File::open(&path)
                .and_then(|mut file| {
                    std::io::Read::take(&mut file, 64).read_to_end(&mut head)
                })
                .map(|_| looks_like_mbox(&path, &head))
                .unwrap_or(false);
            if is_mbox {
                let (messages, inner) = count_mbox_messages(&path)?;
                truncated |= inner;
                folders.push(PreviewFolder {
                    kind: folder_kind(&name),
                    name,
                    messages,
                    bytes: len,
                });
            }
        }
    }
    Ok((folders, truncated))
}

/// 便携备份文件 → 账户配置列表（JSON 数组或单个对象）。
fn parse_backup_file(path: &Path) -> Result<Vec<PortableAccountConfig>, RpcError> {
    let bytes = std::fs::read(path)
        .map_err(|error| RpcError::invalid(format!("无法读取备份文件：{error}")))?;
    let value: Value = serde_json::from_slice(&bytes)
        .map_err(|error| RpcError::invalid(format!("备份文件不是 JSON：{error}")))?;
    let list: Vec<PortableAccountConfig> = if value.is_array() {
        serde_json::from_value(value)
    } else {
        serde_json::from_value(Value::Array(vec![value]))
    }
    .map_err(|error| RpcError::invalid(format!("备份条目形状不合法：{error}")))?;
    Ok(list)
}

/// 便携备份（账户元数据）来源。
fn is_backup_source(source: &str) -> bool {
    source == "backup"
}

/// `account/importPreview {source, path}`：只读扫描，不写任何库。
///
/// 返回 `{preview: [{email, kind, folders: [{name, kind, messages, bytes}],
/// messages, bytes, truncated}]}`。`email` 来自备份条目（账户导入时），
/// 邮件导入时为空——core 扫描不给身份，前端展示源目录名代替。
pub fn import_preview(_app: &Arc<App>, _handle: &EngineHandle, params: &Value) -> RpcResult {
    let source = param_str(params, "source");
    let path = param_str(params, "path");
    if path.trim().is_empty() {
        return Err(RpcError::invalid("缺少 path"));
    }
    let root = PathBuf::from(&path);
    if is_backup_source(&source) {
        if !root.is_file() {
            return Err(RpcError::invalid(format!("备份文件不存在：{path}")));
        }
        let preview = parse_backup_file(&root)?
            .into_iter()
            .map(|config| {
                json!({
                    "email": config.email,
                    "kind": "account",
                    "folders": [],
                    "messages": 0,
                    "bytes": 0,
                })
            })
            .collect::<Vec<_>>();
        return Ok(json!({ "preview": preview, "source": source, "path": path }));
    }
    if !root.is_dir() {
        return Err(RpcError::invalid(format!("目录不存在：{path}")));
    }
    let kind = if source.is_empty() { "mbox" } else { source.as_str() };
    let mut entries = 0usize;
    let (folders, truncated) = scan_preview_dir(&root, &mut entries)?;
    let items: Vec<Value> = folders
        .iter()
        .map(|folder| {
            json!({
                "name": folder.name,
                "kind": folder.kind,
                "messages": folder.messages,
                "bytes": folder.bytes,
            })
        })
        .collect();
    let messages = folders.iter().map(|folder| folder.messages).sum::<u64>();
    Ok(json!({
        "preview": [{
            "email": "",
            "kind": kind,
            "folders": items,
            "messages": messages,
            "bytes": dir_bytes(&root),
        }],
        "truncated": truncated,
        "source": source,
        "path": path,
    }))
}

/// `account/import {source, path, strategy}`：
/// - `strategy: "local"`（缺省）→ 写进「本地邮件」（首个导入自动建本地
///   账户）；`strategy: "account"` + `accountId` → 上传到既有账户
///   （core 只允许 POP3 账户与本地邮件）；
/// - `source: "backup"` → core `import_account_configs`（凭据不在备份里，
///   导入后账户暂停，等本机重新授权）。
pub fn import_run(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let source = param_str(params, "source");
    let path = param_str(params, "path");
    if path.trim().is_empty() {
        return Err(RpcError::invalid("缺少 path"));
    }
    let root = PathBuf::from(&path);
    let core = handle.core();

    if is_backup_source(&source) {
        if !root.is_file() {
            return Err(RpcError::invalid(format!("备份文件不存在：{path}")));
        }
        let configs = parse_backup_file(&root)?;
        let total = configs.len();
        let imported = app
            .rt
            .block_on(core.import_account_configs(configs))
            .map_err(|error| core_error("导入账户备份失败", error))?;
        return Ok(json!({
            "ok": true,
            "imported": imported,
            "skipped": total.saturating_sub(imported),
            "kind": "accounts",
        }));
    }

    if !root.is_dir() {
        return Err(RpcError::invalid(format!("目录不存在：{path}")));
    }
    let mail_source =
        scan_folder(&root).map_err(|error| source_error("扫描源目录失败", error))?;
    let destination = match params.get("strategy").and_then(Value::as_str) {
        Some("account") => Destination::Account(param_int(params, "accountId", 0)),
        _ => Destination::Local,
    };
    if let Destination::Account(0) = destination {
        return Err(RpcError::invalid("strategy=account 需要 accountId"));
    }
    let folders: Vec<usize> = (0..mail_source.folders.len()).collect();
    let (progress_tx, _progress_rx) = tokio::sync::watch::channel(
        flectar_mail_core::mail_import::MailImportProgress::default(),
    );
    let request = MailImportRequest {
        source: mail_source,
        folders,
        destination,
        parent_folder: None,
        loose_folder_name: "Imported".into(),
        own_addresses: params
            .get("ownAddresses")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default(),
    };
    let stop = Arc::new(AtomicBool::new(false));
    let report = app
        .rt
        .block_on(core.import_mail(request, progress_tx, stop))
        .map_err(|error| core_error("导入邮件失败", error))?;
    let unreadable: Vec<Value> = report
        .unreadable
        .iter()
        .map(|(path, reason)| json!({ "path": path.join("/"), "reason": reason }))
        .collect();
    Ok(json!({
        "ok": true,
        "imported": report.imported,
        "skipped": report.already_present,
        "tooLarge": report.too_large,
        "refused": report.refused,
        "refusal": report.refusal,
        "stopped": report.stopped,
        "unreadable": unreadable,
        "accountId": report.account_id,
        "kind": "mail",
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::fs;

    fn temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "dbx-mail-import-{label}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// 简单的 mbox 写入器（core 的解析器也认这种 From_ 行）。
    fn write_mbox(path: &Path, count: usize) {
        let mut body = String::new();
        for index in 0..count {
            body.push_str(&format!(
                "From alice@example.com Thu Nov 27 10:{:02}:00 2026\n",
                index % 60
            ));
            body.push_str(&format!("Subject: m{index}\n\nbody {index}\n\n"));
        }
        fs::write(path, body).unwrap();
    }

    #[test]
    fn preview_counts_mbox_eml_and_maildir() {
        let dir = temp_dir("mbox-eml-maildir");
        // 顶层 mbox（Thunderbird 无后缀形式）
        write_mbox(&dir.join("Inbox"), 3);
        // .eml 一封
        fs::write(dir.join("note.eml"), "Subject: one\n\nhello\n").unwrap();
        // maildir
        let maildir = dir.join("Lists");
        fs::create_dir_all(maildir.join("cur")).unwrap();
        fs::create_dir_all(maildir.join("new")).unwrap();
        fs::write(maildir.join("cur").join("a"), "x").unwrap();
        fs::write(maildir.join("new").join("b"), "y").unwrap();
        // 噪声文件不该被当成邮件
        fs::write(dir.join("prefs.js"), "user_pref('x', 1);").unwrap();

        let mut entries = 0;
        let (folders, truncated) = scan_preview_dir(&dir, &mut entries).unwrap();
        assert!(!truncated);
        let total: u64 = folders.iter().map(|folder| folder.messages).sum();
        let inbox = folders
            .iter()
            .find(|folder| folder.name == "Inbox")
            .expect("顶层 mbox 应出现在预览里");
        assert_eq!(inbox.messages, 3);
        assert_eq!(inbox.kind, "inbox");
        let lists = folders
            .iter()
            .find(|folder| folder.name == "Lists")
            .expect("maildir 应出现在预览里");
        assert_eq!(lists.messages, 2);
        assert!(folders.iter().any(|folder| folder.name == "note.eml"));
        assert_eq!(total, 6, "3 mbox + 1 eml + 2 maildir");
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn preview_walks_thunderbird_sbd_and_apple_packages() {
        let dir = temp_dir("sbd-apple");
        write_mbox(&dir.join("Sent"), 2);
        // Thunderbird：Archive.sbd/2026
        let sbd = dir.join("Archive.sbd");
        fs::create_dir_all(&sbd).unwrap();
        write_mbox(&sbd.join("2026"), 4);
        // Apple Mail：Archive.mbox 包（内含 mbox 文件）
        let package = dir.join("Archive.mbox");
        fs::create_dir_all(&package).unwrap();
        write_mbox(&package.join("mbox"), 5);

        let mut entries = 0;
        let (folders, truncated) = scan_preview_dir(&dir, &mut entries).unwrap();
        assert!(!truncated);
        let sent = folders
            .iter()
            .find(|folder| folder.name == "Sent")
            .expect("顶层 mbox 应出现");
        assert_eq!(sent.messages, 2);
        assert_eq!(sent.kind, "sent");
        assert!(
            folders
                .iter()
                .find(|folder| folder.name == "2026")
                .map(|folder| folder.messages)
                .unwrap_or(0)
                >= 4,
            "sbd 里的 2026 应被数到"
        );
        let apple = folders
            .iter()
            .find(|folder| folder.name == "Archive.mbox")
            .expect("Apple 包应出现在预览里");
        assert_eq!(apple.messages, 5);
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn mbox_count_is_exact_for_plain_files() {
        let dir = temp_dir("count");
        write_mbox(&dir.join("big.mbox"), 2);
        let (count, truncated) = count_mbox_messages(&dir.join("big.mbox")).unwrap();
        assert_eq!(count, 2);
        assert!(!truncated);
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn backup_parsing_accepts_array_and_single_object() {
        let dir = temp_dir("backup");
        let config = json!({
            "email": "ada@example.com",
            "provider": "generic",
            "authKind": "password",
            "mailProtocol": "imap",
            "username": "ada@example.com",
            "jmapUrl": "",
            "incomingHost": "imap.example.com",
            "incomingPort": 993,
            "smtpHost": "smtp.example.com",
            "smtpPort": 465,
            "settings": {
                "connection": {"incomingSecurity": "tls", "smtpSecurity": "tls"}
            }
        });
        let single = dir.join("one.json");
        fs::write(&single, serde_json::to_vec(&config).unwrap()).unwrap();
        let parsed = parse_backup_file(&single).unwrap();
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].email, "ada@example.com");

        let array = dir.join("many.json");
        fs::write(&array, serde_json::to_vec(&vec![config.clone(), config]).unwrap()).unwrap();
        assert_eq!(parse_backup_file(&array).unwrap().len(), 2);

        let bad = dir.join("bad.json");
        fs::write(&bad, b"not json").unwrap();
        assert!(parse_backup_file(&bad).is_err());
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn kind_names_follow_upstream_rules() {
        // 与 core mail_import::FolderKind::of 的映射一致。
        assert_eq!(folder_kind("INBOX"), "inbox");
        assert_eq!(folder_kind("Sent Items"), "sent");
        assert_eq!(folder_kind("Junk E-mail"), "junk");
        assert_eq!(folder_kind("Deleted Items"), "trash");
        assert_eq!(folder_kind("Archives"), "archive");
        assert_eq!(folder_kind("自定义"), "other");
    }
}

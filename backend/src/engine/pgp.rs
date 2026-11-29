//! W5-C：OpenPGP（GnuPG 桥，等价实现）。
//!
//! 上游 Flectar Mail 依赖本机 GnuPG；core 无 PGP 能力，插件在引擎侧以子进程
//! 方式桥接 `gpg`/`gpg2`（inline PGP）：
//! - `pgp/status`：探测 gpg 可执行文件与版本；
//! - `pgp/keys`：`--list-keys --with-colons` 解析公钥/私钥指纹与 UID；
//! - `pgp/sign` / `pgp/encrypt` / `pgp/decrypt`：`--batch --pinentry-mode
//!   loopback --passphrase-fd 0`，passphrase 由调用方传入、不落盘。
//! 未检测到 GnuPG 时所有方法返回可读错误，UI 以能力探测降级隐藏。

use std::path::{Path, PathBuf};
use std::process::Command;

#[cfg(unix)]
use std::os::unix::process::CommandExt;

/// 常见安装位置（macOS GPG Suite / Homebrew、Linux、Windows Gpg4win）。
const CANDIDATES: &[&str] = &[
    "gpg2",
    "gpg",
    "/usr/local/bin/gpg",
    "/opt/homebrew/bin/gpg",
    "/usr/bin/gpg",
    "/usr/local/MacGPG2/bin/gpg2",
    "/usr/local/MacGPG2/bin/gpg",
    "C:\\Program Files (x86)\\GnuPG\\bin\\gpg.exe",
    "C:\\Program Files\\GnuPG\\bin\\gpg.exe",
];

pub fn find_gpg() -> Option<PathBuf> {
    for candidate in CANDIDATES {
        let path = PathBuf::from(candidate);
        if path.is_absolute() {
            if path.is_file() {
                return Some(path);
            }
        } else {
            // PATH 查找：逐段拼接。
            if let Some(paths) = std::env::var_os("PATH") {
                for dir in std::env::split_paths(&paths) {
                    let full = dir.join(candidate);
                    if full.is_file() {
                        return Some(full);
                    }
                }
            }
        }
    }
    None
}

/// `pgp/status`：探测 + 版本。
pub fn status(_app: &std::sync::Arc<crate::App>, _handle: &crate::engine::EngineHandle) -> crate::RpcResult {
    let Some(binary) = find_gpg() else {
        return Ok(serde_json::json!({
            "available": false,
            "error": "未检测到 GnuPG（gpg/gpg2）。安装后重试；该功能按 optional 降级，不影响其他能力",
        }));
    };
    let output = Command::new(&binary).arg("--version").output();
    let version = match output {
        Ok(out) => String::from_utf8_lossy(&out.stdout)
            .lines()
            .next()
            .unwrap_or_default()
            .trim()
            .to_string(),
        Err(error) => {
            return Ok(serde_json::json!({
                "available": false,
                "binary": binary.display().to_string(),
                "error": format!("gpg 无法执行：{error}"),
            }))
        }
    };
    Ok(serde_json::json!({
        "available": true,
        "binary": binary.display().to_string(),
        "version": version,
    }))
}

/// `--with-colons` 输出的密钥行。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ColonKey {
    pub fingerprint: String,
    pub uids: Vec<String>,
    pub has_secret: bool,
}

/// 解析 `gpg --list-keys --with-colons`（整行按 `:` 切分）：`pub`/`sec` 开新
/// 密钥（第 5 列为 keyid，`fpr` 行以完整指纹覆盖），`uid` 追加 UID，`sec`
/// 标记持有私钥。UID 内的冒号由 gpg 转义，故 fpr/uid 取行内最后一个非空字段。
pub fn parse_colon_keys(output: &str) -> Vec<ColonKey> {
    let mut keys: Vec<ColonKey> = Vec::new();
    for line in output.lines() {
        let parts: Vec<&str> = line.split(':').collect();
        let kind = parts.first().copied().unwrap_or_default();
        let last_non_empty = parts.iter().rev().find(|f| !f.is_empty()).copied();
        match kind {
            "pub" | "sec" => {
                let fingerprint = parts.get(4).copied().unwrap_or_default().to_string();
                keys.push(ColonKey {
                    fingerprint,
                    uids: Vec::new(),
                    has_secret: kind == "sec",
                });
            }
            "fpr" => {
                if let (Some(last), Some(value)) = (keys.last_mut(), last_non_empty) {
                    last.fingerprint = value.to_string();
                }
            }
            "uid" => {
                if let (Some(last), Some(value)) = (keys.last_mut(), last_non_empty) {
                    last.uids.push(value.to_string());
                }
            }
            _ => {}
        }
    }
    keys.retain(|key| !key.fingerprint.is_empty());
    keys
}

/// `pgp/keys`：列出密钥（`secretOnly: true` 只列私钥）。
pub fn keys(
    _app: &std::sync::Arc<crate::App>,
    _handle: &crate::engine::EngineHandle,
    params: &serde_json::Value,
) -> crate::RpcResult {
    let secret_only = params
        .get("secretOnly")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false);
    let Some(binary) = find_gpg() else {
        return Err(crate::RpcError::new(
            -32000,
            "未检测到 GnuPG（gpg/gpg2），无法列出密钥",
        ));
    };
    let mut command = Command::new(&binary);
    command.args(["--list-keys", "--with-colons", "--fixed-list-mode"]);
    if secret_only {
        command.arg("--list-secret-keys");
    }
    let output = command.output().map_err(|error| {
        crate::RpcError::new(-32000, format!("gpg 执行失败：{error}"))
    })?;
    if !output.status.success() {
        return Err(crate::RpcError::new(
            -32000,
            format!(
                "gpg 列出密钥失败：{}",
                String::from_utf8_lossy(&output.stderr).trim()
            ),
        ));
    }
    let keys = parse_colon_keys(&String::from_utf8_lossy(&output.stdout))
        .into_iter()
        .map(|key| {
            serde_json::json!({
                "fingerprint": key.fingerprint,
                "uids": key.uids,
                "hasSecret": key.has_secret,
            })
        })
        .collect::<Vec<_>>();
    Ok(serde_json::json!({ "keys": keys }))
}

/* ---------------- sign / encrypt / decrypt ---------------- */

/// 正文参数：非空校验（标签进错误信息，如「签名内容不能为空」）。
fn text_param(params: &serde_json::Value, label: &str) -> Result<String, crate::RpcError> {
    let text = params
        .get("text")
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default();
    if text.trim().is_empty() {
        return Err(crate::RpcError::invalid(format!("{label}内容不能为空")));
    }
    Ok(text.to_string())
}

/// 口令参数：可空（密钥无口令时），但绝不允许换行——口令按行读取，带换行
/// 会被 gpg 截断。
fn passphrase_param(params: &serde_json::Value) -> Result<Option<String>, crate::RpcError> {
    match params.get("passphrase").and_then(serde_json::Value::as_str) {
        None => Ok(None),
        Some(value) if value.contains('\n') || value.contains('\r') => {
            Err(crate::RpcError::invalid("passphrase 不能包含换行"))
        }
        Some(value) => Ok(Some(value.to_string())),
    }
}

/// 可选字符串参数（去首尾空白、空串视为未提供）。
fn optional_param<'a>(params: &'a serde_json::Value, key: &str) -> Option<&'a str> {
    params
        .get(key)
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
}

/// 加密收件人指纹列表：允许字符串数组，过滤空白项后必须非空。
fn recipients_param(params: &serde_json::Value) -> Result<Vec<String>, crate::RpcError> {
    let recipients: Vec<String> = params
        .get("toFingerprints")
        .and_then(serde_json::Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(serde_json::Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    if recipients.is_empty() {
        return Err(crate::RpcError::invalid("加密收件人指纹不能为空"));
    }
    Ok(recipients)
}

/// 找不到 gpg 时的统一可读错误（optional 降级口径，UI 据此隐藏入口）。
fn require_gpg(action: &str) -> Result<PathBuf, crate::RpcError> {
    find_gpg().ok_or_else(|| {
        crate::RpcError::new(
            -32000,
            format!("未检测到 GnuPG（gpg/gpg2），无法{action}；该功能按 optional 降级，不影响其他能力"),
        )
    })
}

/// `pgp/sign`：inline clear-sign（正文变为 `-----BEGIN PGP SIGNED MESSAGE-----`）。
pub fn sign(
    _app: &std::sync::Arc<crate::App>,
    _handle: &crate::engine::EngineHandle,
    params: &serde_json::Value,
) -> crate::RpcResult {
    let text = text_param(params, "签名")?;
    let passphrase = passphrase_param(params)?;
    let key_fingerprint = optional_param(params, "keyFingerprint");
    let binary = require_gpg("签名")?;
    sign_with(&binary, &text, key_fingerprint, passphrase.as_deref())
}

fn sign_with(
    binary: &Path,
    text: &str,
    key_fingerprint: Option<&str>,
    passphrase: Option<&str>,
) -> crate::RpcResult {
    let mut args: Vec<String> = vec!["--clear-sign".into()];
    if let Some(fingerprint) = key_fingerprint {
        args.push("--local-user".into());
        args.push(fingerprint.to_string());
    }
    let run = run_gpg(binary, &args, text, passphrase)
        .map_err(|error| crate::RpcError::internal(format!("gpg 执行失败：{error}")))?;
    if !run.success {
        return Err(crate::RpcError::internal(format!(
            "gpg 签名失败：{}",
            run.stderr.trim()
        )));
    }
    Ok(serde_json::json!({ "signed": run.stdout }))
}

/// `pgp/encrypt`：公钥加密，始终 `--armor`（inline PGP 口径：产物要能直接进
/// 邮件正文），`--trust-model always` 免去信任级交互。
pub fn encrypt(
    _app: &std::sync::Arc<crate::App>,
    _handle: &crate::engine::EngineHandle,
    params: &serde_json::Value,
) -> crate::RpcResult {
    let text = text_param(params, "加密")?;
    let recipients = recipients_param(params)?;
    let passphrase = passphrase_param(params)?;
    let sign = params
        .get("sign")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false);
    let sign_fingerprint = optional_param(params, "signFingerprint");
    let binary = require_gpg("加密")?;
    encrypt_with(
        &binary,
        &text,
        &recipients,
        sign,
        sign_fingerprint,
        passphrase.as_deref(),
    )
}

fn encrypt_with(
    binary: &Path,
    text: &str,
    recipients: &[String],
    sign: bool,
    sign_fingerprint: Option<&str>,
    passphrase: Option<&str>,
) -> crate::RpcResult {
    let mut args: Vec<String> = vec![
        "--encrypt".into(),
        "--armor".into(),
        "--trust-model".into(),
        "always".into(),
    ];
    for fingerprint in recipients {
        args.push("-r".into());
        args.push(fingerprint.clone());
    }
    if sign {
        args.push("--sign".into());
        if let Some(fingerprint) = sign_fingerprint {
            args.push("--local-user".into());
            args.push(fingerprint.to_string());
        }
    }
    // 纯加密（未签名）不需要口令：此时不传口令通道，否则 fd 0 上的口令行
    // 会因 gpg 不读口令而混进正文。passphrase 在未签名时被忽略。
    let passphrase = if sign { passphrase } else { None };
    let run = run_gpg(binary, &args, text, passphrase)
        .map_err(|error| crate::RpcError::internal(format!("gpg 执行失败：{error}")))?;
    if !run.success {
        return Err(crate::RpcError::internal(format!(
            "gpg 加密失败：{}",
            run.stderr.trim()
        )));
    }
    Ok(serde_json::json!({ "encrypted": run.stdout }))
}

/// `pgp/decrypt`：解密（也兼容 clear-signed 的验证），明文走 stdout。
pub fn decrypt(
    _app: &std::sync::Arc<crate::App>,
    _handle: &crate::engine::EngineHandle,
    params: &serde_json::Value,
) -> crate::RpcResult {
    let text = text_param(params, "解密")?;
    let passphrase = passphrase_param(params)?;
    let binary = require_gpg("解密")?;
    decrypt_with(&binary, &text, passphrase.as_deref())
}

fn decrypt_with(binary: &Path, text: &str, passphrase: Option<&str>) -> crate::RpcResult {
    let run = run_gpg(binary, &["--decrypt".to_string()], text, passphrase)
        .map_err(|error| crate::RpcError::internal(format!("gpg 执行失败：{error}")))?;
    if !run.success {
        return Err(crate::RpcError::internal(format!(
            "gpg 解密失败：{}",
            run.stderr.trim()
        )));
    }
    // verified 由 stderr 的签名校验信息推断：run_gpg 已固定 LC_ALL=C，gpg 校验
    // 通过时输出英文 "Good signature"。取不到即为 false——未签名内容、异常
    // 截断的 stderr 都落到 false，宁缺勿滥；BAD signature 时 gpg 非零退出，
    // 走上面的错误路径。
    let verified = run.stderr.contains("Good signature");
    Ok(serde_json::json!({ "decrypted": run.stdout, "verified": verified }))
}

/// 一次 gpg 子进程调用的输出。
struct GpgRun {
    success: bool,
    stdout: String,
    stderr: String,
}

/// 运行 gpg：正文数据走 stdin，stdout/stderr 全量回收。
/// 口令通道按平台分两路：
/// - Unix：`--passphrase-fd 3` + 匿名管道（pre_exec dup2）。stdin 只承载正文，
///   没有「口令是否被读取」的首行歧义（无口令密钥不会把口令行混进正文）；
///   写入管道后立即关写端，gpg 读到一行口令 + EOF。口令只存在于内存管道，
///   不落盘。
/// - Windows：无 pre_exec 等价物，退回 `--passphrase-fd 0` 首行约定
///   （stdin = 口令行 + 正文）。已知限制：无口令密钥且调用方传了口令时，
///   gpg 不读口令、口令行会混入正文——Windows 侧按 best-effort 处理。
/// passphrase 为 None 时不设置任何口令通道：无口令密钥直接可用，有口令密钥
/// 在 batch + loopback 下报可读错误而不是挂起。
fn run_gpg(binary: &Path, args: &[String], data: &str, passphrase: Option<&str>) -> std::io::Result<GpgRun> {
    use std::io::{Read, Write};
    use std::process::Stdio;

    let mut command = Command::new(binary);
    command.args(["--batch", "--yes", "--pinentry-mode", "loopback"]);
    // 固定英文输出：decrypt 的 verified 推断依赖 stderr 文案。
    command.env("LC_ALL", "C").env("LANG", "C");
    command.args(args);

    let stdin_payload = data.as_bytes().to_vec();
    #[cfg(unix)]
    let mut parent_read_end = None;
    #[cfg(unix)]
    if let Some(passphrase) = passphrase {
        command.arg("--passphrase-fd");
        command.arg("3");
        let read_end = passphrase_pipe(passphrase)?;
        let fd = std::os::unix::io::AsRawFd::as_raw_fd(&read_end);
        parent_read_end = Some(read_end);
        // dup2 到 fd 3 后关闭子进程里的原 fd，gpg 只看到 fd 3。
        unsafe {
            command.pre_exec(move || {
                if libc::dup2(fd, 3) < 0 {
                    return Err(std::io::Error::last_os_error());
                }
                libc::close(fd);
                Ok(())
            });
        }
    }
    #[cfg(windows)]
    // Windows：stdin = 口令行 + 正文（fd 0 首行约定，见函数注释）。
    let stdin_payload = match passphrase {
        Some(passphrase) => {
            command.arg("--passphrase-fd");
            command.arg("0");
            let mut payload = passphrase.as_bytes().to_vec();
            payload.push(b'\n');
            payload.extend_from_slice(data.as_bytes());
            payload
        }
        None => stdin_payload,
    };

    command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = command.spawn()?;
    // 父进程侧关闭读端：子进程已持有 dup2 后的 fd 3，写端在 passphrase_pipe
    // 里已关闭，管道至此只剩「gpg 读」一条路径。
    #[cfg(unix)]
    drop(parent_read_end);

    // 三路并行：stdin 写入与 stderr 回收放线程，主线程读 stdout，避免
    // 「stdout 管道写满阻塞 gpg、我们又没读完 stdout」的经典死锁。
    let mut stdin = child.stdin.take().expect("gpg stdin 已声明 piped");
    let stdin_writer = std::thread::spawn(move || {
        let _ = stdin.write_all(&stdin_payload);
    });
    let mut stderr_pipe = child.stderr.take().expect("gpg stderr 已声明 piped");
    let stderr_reader = std::thread::spawn(move || {
        let mut buffer = Vec::new();
        let _ = stderr_pipe.read_to_end(&mut buffer);
        String::from_utf8_lossy(&buffer).into_owned()
    });
    // 输出按字节回收再转 UTF-8：解密二进制载荷（非 armor）时不丢数据。
    let mut stdout_buffer = Vec::new();
    if let Some(mut stdout_pipe) = child.stdout.take() {
        let _ = stdout_pipe.read_to_end(&mut stdout_buffer);
    }
    let stdout = String::from_utf8_lossy(&stdout_buffer).into_owned();
    let success = child.wait().map(|status| status.success())?;
    let stderr = stderr_reader.join().unwrap_or_default();
    let _ = stdin_writer.join();
    Ok(GpgRun {
        success,
        stdout,
        stderr,
    })
}

/// 建匿名管道并写入一行口令，返回子进程侧读端（调用方 dup2 到 fd 3）。
/// 双端都标 CLOEXEC，防止并发 spawn 的其它子进程意外继承。
#[cfg(unix)]
fn passphrase_pipe(passphrase: &str) -> std::io::Result<std::fs::File> {
    use std::fs::File;
    use std::io::Write;
    use std::os::unix::io::FromRawFd;
    use std::os::unix::io::RawFd;

    let mut fds: [RawFd; 2] = [-1, -1];
    if unsafe { libc::pipe(fds.as_mut_ptr()) } != 0 {
        return Err(std::io::Error::last_os_error());
    }
    for fd in fds {
        if unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) } < 0 {
            let error = std::io::Error::last_os_error();
            unsafe {
                libc::close(fds[0]);
                libc::close(fds[1]);
            }
            return Err(error);
        }
    }
    let mut payload = passphrase.as_bytes().to_vec();
    payload.push(b'\n');
    let mut write_end = unsafe { File::from_raw_fd(fds[1]) };
    write_end.write_all(&payload)?;
    // 写完立即关写端：gpg 读完口令行即见 EOF，不会多等。
    drop(write_end);
    Ok(unsafe { File::from_raw_fd(fds[0]) })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn colon_keys_parse_pub_sec_fpr_uid() {
        let output = "\
pub:-:3072:1:ABCDEF0123456789:1700000000:-\
\nfpr:::::::::AB12CD34EF5660789ABCDEF0123456789ABCDEF0:\
\nuid:::::::::演示用户 <me@fernwood.example>:\
\nsec:-:3072:1:1234567890ABCDEF:1700000000:-\
\nfpr:::::::::CD34EF56AB12789012CDEF34567890ABCDEF1234:\
\nuid:::::::::私钥持有者 <secret@fernwood.example>:\
";
        let keys = parse_colon_keys(output);
        assert_eq!(keys.len(), 2);
        assert_eq!(keys[0].fingerprint, "AB12CD34EF5660789ABCDEF0123456789ABCDEF0");
        assert!(keys[0].uids[0].contains("演示用户"));
        assert!(!keys[0].has_secret);
        assert_eq!(keys[1].fingerprint, "CD34EF56AB12789012CDEF34567890ABCDEF1234");
        assert!(keys[1].has_secret);
    }

    #[test]
    fn colon_keys_drops_empty_entries() {
        let keys = parse_colon_keys("pub:-:3072:1::1700000000:1800000000:-:1:::\nuid:::::::::孤立 UID:");
        assert!(keys.is_empty());
    }

    /* ---------------- sign / encrypt / decrypt ---------------- */

    /// 参数校验是纯函数（在 gpg 探测之前执行），不依赖环境。
    #[test]
    fn sign_rejects_empty_text() {
        for text in ["", "   \n  "] {
            let error = text_param(&serde_json::json!({ "text": text }), "签名")
                .expect_err("空内容必须报错");
            assert_eq!(error.code, -32602);
            assert!(error.message.contains("签名内容"));
        }
        assert_eq!(
            text_param(&serde_json::json!({ "text": "你好，PGP" }), "签名").unwrap(),
            "你好，PGP"
        );
    }

    #[test]
    fn encrypt_rejects_empty_recipients_and_text() {
        let error = recipients_param(&serde_json::json!({ "text": "hi" })).expect_err("收件人必填");
        assert_eq!(error.code, -32602);
        assert!(error.message.contains("收件人"));
        let error = recipients_param(&serde_json::json!({
            "text": "hi",
            "toFingerprints": ["", "   "],
        }))
        .expect_err("全空收件人同样报错");
        assert_eq!(error.code, -32602);
        let recipients =
            recipients_param(&serde_json::json!({ "toFingerprints": [" AB12CD34 ", "CD34EF56"] })).unwrap();
        assert_eq!(recipients, vec!["AB12CD34", "CD34EF56"]);
        let error = text_param(&serde_json::json!({ "text": "  " }), "加密").expect_err("空内容必须报错");
        assert_eq!(error.code, -32602);
        assert!(error.message.contains("加密内容"));
    }

    #[test]
    fn decrypt_rejects_empty_text() {
        let error = text_param(&serde_json::json!({ "text": "" }), "解密").expect_err("空内容必须报错");
        assert_eq!(error.code, -32602);
        assert!(error.message.contains("解密内容"));
    }

    #[test]
    fn passphrase_rejects_newline() {
        // 口令按行读取，带换行会被 gpg 截断——直接拒绝。
        for passphrase in ["a\nb", "a\r\nb", "\n"] {
            let error = passphrase_param(&serde_json::json!({ "passphrase": passphrase }))
                .expect_err("带换行的口令必须报错");
            assert_eq!(error.code, -32602);
            assert!(error.message.contains("passphrase"));
        }
        assert_eq!(
            passphrase_param(&serde_json::json!({ "passphrase": "口 令" })).unwrap(),
            Some("口 令".to_string())
        );
        assert_eq!(passphrase_param(&serde_json::json!({})).unwrap(), None);
    }

    /// 找不到 gpg → 统一可读错误（没有 gpg 的机器上测试必须全过的关键断言）；
    /// 找得到 gpg 的机器上返回探测到的二进制路径。
    #[test]
    fn require_gpg_without_gpg_returns_readable_error() {
        match find_gpg() {
            None => {
                for action in ["签名", "加密", "解密"] {
                    let error = require_gpg(action).expect_err("没有 gpg 必须报可读错误");
                    assert_eq!(error.code, -32000);
                    assert!(
                        error.message.contains("未检测到 GnuPG"),
                        "{action}: {}",
                        error.message
                    );
                    assert!(error.message.contains(action));
                }
            }
            Some(binary) => {
                assert_eq!(require_gpg("签名").unwrap(), binary);
            }
        }
    }

    /// 用不存在的假 binary 直接走内部实现，覆盖「gpg 无法执行」错误路径，
    /// 不依赖环境是否装了 gpg。
    #[test]
    fn fake_binary_reports_execution_error() {
        let fake = PathBuf::from("/nonexistent/dbx-mail-pgp-fake-gpg");
        let message = |result: crate::RpcResult| {
            let error = result.expect_err("假 binary 必须报执行错误");
            assert_eq!(error.code, -32000);
            error.message
        };
        let signed = sign_with(&fake, "hi", None, None);
        assert!(message(signed).contains("gpg 执行失败"));
        let encrypted = encrypt_with(&fake, "hi", &["AB12CD34".to_string()], false, None, None);
        assert!(message(encrypted).contains("gpg 执行失败"));
        let encrypted_signed = encrypt_with(&fake, "hi", &["AB12CD34".to_string()], true, None, Some("口令"));
        assert!(message(encrypted_signed).contains("gpg 执行失败"));
        let decrypted = decrypt_with(&fake, "hi", Some("口令"));
        assert!(message(decrypted).contains("gpg 执行失败"));
    }
}

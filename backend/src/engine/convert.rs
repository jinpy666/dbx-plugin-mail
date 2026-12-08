//! core 模型 → 协议 v1 模型。
//!
//! 前端（`src/lib/rpc.ts`）只认 v1 形状：`ThreadItem`、`MessageSummary`、
//! `MessageDetail`、`Account`、`Mailbox`。这里集中做字段改名与缺省值填充，
//! 让 flectar 路由返回的形状与 legacy 完全一致（`threadId` 一律字符串、
//! 时间一律毫秒）。缺省字段（core 不提供的 uid/messageId/大小等）填空值或
//! 0，不用 `null` 破坏前端类型。

use std::collections::HashMap;

use flectar_mail_core::models as core;

use crate::model;

/// v1 的 `role` → core 的 `View`。`archive` 在 core 里是 `Done`。
pub fn view_for_role(role: &str) -> Option<core::View> {
    match role.trim().to_ascii_lowercase().as_str() {
        "" | "all" => Some(core::View::All),
        "inbox" => Some(core::View::Inbox),
        "starred" | "flagged" => Some(core::View::Starred),
        "drafts" => Some(core::View::Drafts),
        "sent" => Some(core::View::Sent),
        "archive" => Some(core::View::Done),
        "junk" | "spam" => Some(core::View::Spam),
        "trash" => Some(core::View::Trash),
        _ => None,
    }
}

/// core 文件夹角色 → v1 的 `role`（`spam` 在 v1 叫 `junk`）。
pub fn role_for_folder(role: Option<&str>) -> String {
    match role.unwrap_or_default() {
        "inbox" => "inbox",
        "sent" => "sent",
        "drafts" => "drafts",
        "trash" => "trash",
        "spam" | "junk" => "junk",
        "archive" => "archive",
        _ => "custom",
    }
    .to_string()
}

pub fn emails(addresses: &[core::Address]) -> Vec<String> {
    addresses
        .iter()
        .map(|address| address.email.clone())
        .collect()
}

/// 会话列表项。`latest` 是该会话最新一封的 outline（用于发件人与最新消息
/// id）；拿不到时退化为参与者列表里的第一个人、`latestId = 0`。
pub fn thread_item(
    summary: &core::ThreadSummary,
    latest: Option<&core::MessageDetail>,
    account_color: &str,
    mailbox_id: i64,
    mailbox_role: &str,
) -> model::ThreadItem {
    let (from_name, from_addr, to_addrs) = match latest {
        Some(message) => (
            message.from.name.clone().unwrap_or_default(),
            message.from.email.clone(),
            emails(&message.to),
        ),
        None => {
            let first = summary.participants.first();
            (
                first.and_then(|item| item.name.clone()).unwrap_or_default(),
                first.map(|item| item.email.clone()).unwrap_or_default(),
                Vec::new(),
            )
        }
    };
    model::ThreadItem {
        thread_id: summary.id.to_string(),
        subject: summary.subject.clone(),
        snippet: summary.snippet.clone(),
        // core 的 last_message_at 就是毫秒时间戳，与 legacy `messages.date` 同单位。
        date: summary.last_message_at,
        from_name,
        from_addr,
        to_addrs,
        account_id: summary.account_id,
        account_email: summary.account_email.clone().unwrap_or_default(),
        account_color: account_color.to_string(),
        mailbox_id,
        mailbox_role: mailbox_role.to_string(),
        latest_id: latest.map(|message| message.id).unwrap_or(0),
        count: summary.message_count,
        unread: summary.unread_count,
        flagged: summary.is_starred,
        flag_status: None,
        flag_due_at: None,
        has_attachments: summary.has_attachments,
        answered: summary.has_replied,
        high_importance: summary.high_importance,
        participants: summary
            .participants
            .iter()
            .map(|item| model::Participant {
                name: item.name.clone().unwrap_or_default(),
                email: item.email.clone(),
            })
            .collect(),
        label_ids: summary.labels.clone(),
    }
}

/// 单封摘要。core 的 `MessageDetail` 在 thread/open 两条路径上都能给出这一
/// 层字段；`uid`/`messageId`/`size`/`references` 由 [`headers`] 从 core 的
/// messages 表补齐（拿不到时保持空值）。
pub fn message_summary_with_header(
    message: &core::MessageDetail,
    mailbox_id: i64,
    mailbox_role: &str,
    header: Option<&MessageHeader>,
) -> model::MessageSummary {
    model::MessageSummary {
        id: message.id,
        account_id: message.account_id,
        mailbox_id,
        mailbox_role: mailbox_role.to_string(),
        uid: header.and_then(|header| header.uid),
        message_id: header
            .map(|header| header.message_id.clone())
            .unwrap_or_default(),
        thread_id: message.thread_id.to_string(),
        subject: message.subject.clone(),
        from_name: message.from.name.clone().unwrap_or_default(),
        from_addr: message.from.email.clone(),
        to_addrs: emails(&message.to),
        cc_addrs: emails(&message.cc),
        date: message.date,
        size: header.map(|header| header.size).unwrap_or(0),
        snippet: message.snippet.clone(),
        seen: message.is_read,
        flagged: message.is_starred,
        flag_status: None,
        flag_due_at: None,
        // core 只在会话层记「已回复」，单封没有这一位。
        answered: false,
        draft: message.is_draft,
        has_attachments: !message.attachments.is_empty(),
        // importance 列 core 的 MessageDetail 不带，从 messages 表经 header 补齐。
        high_importance: header.map(|header| header.high_importance).unwrap_or(false),
        body_loaded: message.body_state == "cached",
    }
}

/// `mail/open` 的完整详情（legacy `model::MessageDetail`：摘要 + 正文）。
/// `in_reply_to` core 没有单列（In-Reply-To 并入 `message_refs` 且丢失
/// 顺序），保持空值；`references` 尽力补齐。
pub fn message_detail_with_header(
    message: &core::MessageDetail,
    account_email: &str,
    account_name: &str,
    mailbox_id: i64,
    mailbox_role: &str,
    header: Option<&MessageHeader>,
) -> model::MessageDetail {
    model::MessageDetail {
        summary: message_summary_with_header(message, mailbox_id, mailbox_role, header),
        text_body: message.text_body.clone().unwrap_or_default(),
        html_body: message.html_body.clone().unwrap_or_default(),
        attachments: message
            .attachments
            .iter()
            .enumerate()
            .map(|(index, attachment)| model::Attachment {
                index: index as i64,
                filename: attachment.filename.clone().unwrap_or_default(),
                mime: attachment.mime_type.clone().unwrap_or_default(),
                size: attachment.size.unwrap_or(0),
                content_id: String::new(),
                inline: attachment.is_inline,
            })
            .collect(),
        // core 的详情不返回 RFC 头；references 由 header 补齐，In-Reply-To
        // 在 core 里没有独立列（并入 message_refs 且顺序不可靠），按空值降级。
        in_reply_to: String::new(),
        references: header
            .map(|header| header.references.clone())
            .unwrap_or_default(),
        account_email: account_email.to_string(),
        account_name: account_name.to_string(),
        signature: String::new(),
    }
}

/// 账户的额外展示字段：core 把它们放在全局 Settings 或独立签名表里。
#[derive(Debug, Clone, Default)]
pub struct AccountExtras {
    /// 默认签名（纯文本；v1 的 `Account.signature` 是字符串）。
    pub signature: String,
    /// 账户标记色（core `Settings.account_colors` 的十六进制值）。
    pub color: String,
    /// `CheckInterval::App` 对应的全局检查间隔（分钟）。
    pub app_sync_interval: i64,
}

/// core 账户 + 可选配置 → v1 `Account`。配置提供主机/端口/安全方式；没有
/// 配置时这些字段留空，前端设置页因此只读展示。
pub fn account(account: &core::Account, config: Option<&core::AccountConfig>) -> model::Account {
    account_full(account, config, &AccountExtras::default())
}

/// 从 core 的全局 Settings 取出某账户的 v1 展示字段（签名/颜色/全局间隔）。
/// 账户列表、首屏、更新后的回读共用这一份映射，保证三处一致。
pub fn account_extras(settings: &core::Settings, account_id: i64) -> AccountExtras {
    let default_id = settings
        .signature_defaults
        .get(&account_id.to_string())
        .and_then(|defaults| defaults.new_id.as_deref());
    let signature = default_id
        .and_then(|id| {
            settings
                .signature_list
                .iter()
                .find(|signature| signature.account_id == account_id && signature.id == id)
        })
        .or_else(|| {
            settings
                .signature_list
                .iter()
                .find(|signature| signature.account_id == account_id)
        })
        .map(flectar_mail_core::signatures::plain_text)
        .unwrap_or_default();
    AccountExtras {
        signature,
        color: settings
            .account_colors
            .get(&account_id.to_string())
            .cloned()
            .unwrap_or_default(),
        app_sync_interval: settings.sync_interval_minutes,
    }
}

/// 带签名/颜色/全局间隔的账户映射。
pub fn account_full(
    account: &core::Account,
    config: Option<&core::AccountConfig>,
    extras: &AccountExtras,
) -> model::Account {
    let protocol = config
        .map(|config| config.mail_protocol)
        .unwrap_or(account.mail_protocol);
    let provider = match (account.provider, account.auth_kind) {
        (core::Provider::Microsoft, core::AuthKind::Oauth2) => "graph",
        _ => "imap",
    };
    let connection = config.map(|config| &config.settings.connection);
    // 连接设置回填（W8-B1）：前端服务器设置页按账户视图显示当前值。
    // protocol 始终可得；连接细节只有带配置的账户才有（本地邮件账户就是
    // core 默认值），无配置的一律缺省不序列化，保持旧形状。
    let (incoming_login, smtp_login, smtp_username, trusted_certificate_pem) = match connection {
        Some(connection) => (
            Some(connection.incoming_login.as_str().to_string()),
            Some(connection.smtp_login.as_str().to_string()),
            connection.smtp_username.clone(),
            (!connection.trusted_certificate_pem.is_empty())
                .then(|| connection.trusted_certificate_pem.clone()),
        ),
        None => (None, None, None, None),
    };
    // receiveOnly：没有 SMTP 服务器的收信专用账户。镜像 core `sends_mail`
    // （models.rs:1095）的权威语义——JMAP/Gmail 经 EmailSubmission/Graph 发
    // 信（无 SMTP 概念，恒 false，否则设置页会对 JMAP 误标「仅收信」并索要
    // SMTP 主机）；IMAP/POP3 看 smtp_host 是否为空；本地邮件 core 判不发信，
    // 但其服务器区本就被后端拒绝编辑，展示值无实际效果。
    let receive_only = match protocol {
        core::MailProtocol::Jmap | core::MailProtocol::Gmail | core::MailProtocol::Graph => Some(false),
        core::MailProtocol::Local => Some(true),
        _ => config.map(|config| config.smtp_host.is_empty()),
    };
    // vendor 默认 5 分钟；legacy 无配置时用 15 分钟，保持既有前端展示。
    let app_interval = if extras.app_sync_interval > 0 {
        extras.app_sync_interval
    } else {
        15
    };
    model::Account {
        id: account.id,
        email: account.email.clone(),
        // core 的 `name` 是用户起的名字（可编辑），`display_name` 是服务商
        // 给的；v1 的 displayName 是用户可见、可改的那一个，优先取 `name`。
        display_name: account
            .name
            .clone()
            .or_else(|| account.display_name.clone())
            .unwrap_or_else(|| account.email.clone()),
        username: config
            .map(|config| config.username.clone())
            .unwrap_or_else(|| account.email.clone()),
        provider: provider.to_string(),
        // 纯后台 Graph（client_credentials）对前端沿用 legacy 的 auth_type 取值
        auth_type: if protocol == core::MailProtocol::Graph {
            crate::model::AUTH_TYPE_APP_ONLY.to_string()
        } else {
            account.auth_kind.as_str().to_string()
        },
        tenant_id: String::new(),
        client_id: String::new(),
        imap_host: config
            .map(|config| config.incoming_host.clone())
            .unwrap_or_default(),
        imap_port: config.map(|config| config.incoming_port).unwrap_or(0),
        imap_security: connection
            .map(|connection| connection.incoming_security.as_str().to_string())
            .unwrap_or_else(|| "tls".into()),
        smtp_host: config
            .map(|config| config.smtp_host.clone())
            .unwrap_or_default(),
        smtp_port: config.map(|config| config.smtp_port).unwrap_or(0),
        smtp_security: connection
            .map(|connection| connection.smtp_security.as_str().to_string())
            .unwrap_or_else(|| "tls".into()),
        signature: extras.signature.clone(),
        // legacy 每个账户都有颜色（默认调色板首色），这里同样兜底，避免
        // 前端头像背景为空白。
        // core 的 `set_account_color` 会把十六进制颜色归一成大写；v1 一直
        // 用小写，这里统一，保证 bootstrap/account/list/update 三处一致。
        color: if extras.color.is_empty() {
            "#e8660c".into()
        } else {
            extras.color.to_ascii_lowercase()
        },
        sync_enabled: matches!(
            protocol,
            core::MailProtocol::Imap
                | core::MailProtocol::Gmail
                | core::MailProtocol::Graph
                | core::MailProtocol::Jmap
                | core::MailProtocol::Pop3
        ),
        sync_interval: config
            .map(|config| match config.settings.check_interval {
                core::CheckInterval::Minutes(minutes) => i64::from(minutes),
                core::CheckInterval::Manual => 0,
                core::CheckInterval::App => app_interval,
            })
            .unwrap_or(app_interval),
        last_sync_at: account.caught_up_at.unwrap_or(0),
        last_error: account.sync_error.clone().unwrap_or_default(),
        host_bound: false,
        host_connection_id: String::new(),
        // 纯后台 Graph 账户读取的目标邮箱，就是 core 账户的 username
        user_id: if protocol == core::MailProtocol::Graph {
            config.map(|config| config.username.clone()).unwrap_or_default()
        } else {
            String::new()
        },
        protocol: Some(protocol.as_str().to_string()),
        incoming_login,
        smtp_login,
        smtp_username,
        trusted_certificate_pem,
        receive_only,
    }
}

/// 「本地邮件」账户的列表视图（W9-K2）：core 的账户列表过滤 local 行
/// （无地址、无服务器，见 `repo::accounts::list`），侧栏/账户页要看到它
/// 就靠这条兜底。协议回 `local`，显示名与 `account/localMail` 的语义
/// 一致；服务器/同步字段全部留空，前端按 protocol == "local" 隐藏
/// 服务器编辑入口。
pub fn local_account_view(id: i64) -> model::Account {
    model::Account {
        id,
        display_name: "本地邮件".into(),
        protocol: Some("local".into()),
        ..Default::default()
    }
}

/// 带计数的文件夹映射。`unread` 来自 core 的 sidebar badge 统计，`total`
/// 是本地会话数（`count_threads_filtered` 的近似值，core 没有消息级总数）。
pub fn mailbox_with_counts(
    folder: &core::FolderInfo,
    sort_order: i64,
    unread: i64,
    total: i64,
) -> model::Mailbox {
    mailbox_with_state(folder, sort_order, unread, total, false, true)
}

/// 带可见性/同步状态的文件夹映射。设置页用 `includeHidden` 列全部文件夹，
/// 侧栏用 `list_shown_folders` 只拿可见的。
pub fn mailbox_with_state(
    folder: &core::FolderInfo,
    sort_order: i64,
    unread: i64,
    total: i64,
    hidden: bool,
    synced: bool,
) -> model::Mailbox {
    model::Mailbox {
        id: folder.id,
        account_id: folder.account_id,
        name: folder.display_name.clone(),
        delimiter: folder.delimiter.clone().unwrap_or_else(|| "/".into()),
        role: role_for_folder(folder.role.as_deref()),
        unread,
        total,
        uid_validity: 0,
        last_uid: 0,
        selectable: folder.selectable,
        can_create_children: folder.can_create_children,
        can_rename: folder.can_rename,
        can_delete: folder.can_delete,
        hidden,
        synced,
        sort_order,
    }
}

/// 一条消息的 RFC 头/本地列信息（v1 摘要里 core 详情不返回的部分）。
#[derive(Debug, Clone, Default)]
pub struct MessageHeader {
    pub uid: Option<i64>,
    pub message_id: String,
    pub size: i64,
    /// 引用链（core 把 In-Reply-To 与 References 合并存进 `message_refs`，
    /// 且不保留先后顺序）。
    pub references: Vec<String>,
    /// 该邮件以高重要度发送（messages.importance = High）。
    pub high_importance: bool,
}

/// 批量读取消息头信息。core 的 `MessageDetail` 不暴露这些列，这里只读
/// core 的 messages/message_refs 表，失败一律按空值降级（不阻断列表/正文）。
pub async fn headers(core: &flectar_mail_core::Core, ids: &[i64]) -> HashMap<i64, MessageHeader> {
    if ids.is_empty() {
        return HashMap::new();
    }
    let ids = ids.to_vec();
    core.db
        .read(move |conn| {
            let mut out = HashMap::new();
            for id in ids {
                let row = match flectar_mail_core::db::repo::messages::get_row(conn, id) {
                    Ok(Some(row)) => row,
                    _ => continue,
                };
                let mut references = Vec::new();
                if let Ok(mut statement) =
                    conn.prepare("SELECT ref_message_id FROM message_refs WHERE message_id = ?1")
                {
                    if let Ok(rows) = statement.query_map([id], |row| row.get::<_, String>(0)) {
                        references.extend(rows.flatten());
                    }
                }
                // importance 在 repo 的 per-message 读取里（get_row 不带这一列）；
                // 拿不到就按 Normal 降级，不阻断列表/正文。
                let high_importance = flectar_mail_core::db::repo::messages::importance(conn, id)
                    .map(|value| value == flectar_mail_core::models::Importance::High)
                    .unwrap_or(false);
                out.insert(
                    id,
                    MessageHeader {
                        uid: row.uid,
                        message_id: row.message_id.unwrap_or_default(),
                        size: row.size.unwrap_or(0),
                        references,
                        high_importance,
                    },
                );
            }
            Ok(out)
        })
        .await
        .unwrap_or_default()
}

/// core `Settings` → v1 `Settings`。core 没有 v1 的 syncScope/initialLimit/
/// pageSize/layout 等价项，这些键用 v1 默认值兜底，保证前端永远拿到值。
pub fn settings(settings: &core::Settings) -> model::Settings {
    let defaults = model::Settings::default();
    let locale = if is_v1_locale(&settings.language) {
        settings.language.clone()
    } else if settings.language == "system" || settings.language == "host" {
        // core 的 "system"（跟随系统）与 v1 哨兵 "host"（跟随 DBX 宿主）同义。
        "host".into()
    } else {
        defaults.locale.clone()
    };
    model::Settings {
        theme: match settings.theme.as_str() {
            "light" | "dark" => settings.theme.clone(),
            _ => defaults.theme.clone(),
        },
        locale,
        density: settings.list_density.as_str().to_string(),
        remote_images: settings.load_remote_images,
        // v1 只有布尔位：Never 视为关闭，其余（立即/延迟）都算「打开即已读」。
        mark_read_on_open: !matches!(settings.mark_read, core::MarkRead::Never),
        undo_delay: settings.undo_send_seconds,
        sync_interval: settings.sync_interval_minutes,
        sync_scope: defaults.sync_scope,
        initial_limit: defaults.initial_limit,
        layout: defaults.layout,
        conversations: settings.conversation_view,
        page_size: defaults.page_size,
        preview_lines: i64::from(settings.preview_lines),
        show_avatars: settings.show_avatars,
        group_mail_by_date: settings.group_mail_by_date,
    }
}

/// v1 前端支持的 locale 白名单（`src/lib/i18n.ts` 的 `Locale`）。
fn is_v1_locale(value: &str) -> bool {
    matches!(value, "zh-CN" | "zh-TW" | "en" | "es" | "it" | "ja" | "pt")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn address(name: &str, email: &str) -> core::Address {
        core::Address {
            name: Some(name.into()),
            email: email.into(),
        }
    }

    fn thread_summary() -> core::ThreadSummary {
        core::ThreadSummary {
            id: 42,
            account_id: 7,
            account_email: Some("me@example.com".into()),
            account_addresses: vec!["me@example.com".into()],
            subject: "Quarterly report".into(),
            snippet: "Here are the numbers".into(),
            participants: vec![address("Bob", "bob@example.com")],
            last_message_at: 1_765_000_000_000,
            message_count: 3,
            unread_count: 1,
            is_starred: true,
            has_attachments: true,
            has_replied: false,
            high_importance: false,
            snoozed_until: None,
            reply_reminder_at: None,
            reply_reminder_due: false,
            labels: Vec::new(),
            verification_code: None,
            first_attachment: None,
            attachment_total: 1,
        }
    }

    fn sample_message() -> core::MessageDetail {
        core::MessageDetail {
            id: 500,
            thread_id: 42,
            account_id: 7,
            from: address("Bob", "bob@example.com"),
            to: vec![address("Me", "me@example.com")],
            cc: vec![address("Cc Person", "cc@example.com")],
            subject: "Quarterly report".into(),
            date: 1_765_000_000_000,
            is_read: false,
            is_starred: true,
            is_draft: false,
            is_outgoing: false,
            snippet: "Here are the numbers".into(),
            body_state: "cached".into(),
            text_body: Some("plain".into()),
            html_body: Some("<p>html</p>".into()),
            automation_note: None,
            attachments: vec![core::AttachmentMeta {
                id: 9,
                filename: Some("report.pdf".into()),
                mime_type: Some("application/pdf".into()),
                size: Some(2048),
                is_inline: false,
            }],
            list_unsubscribe: None,
            list_unsubscribe_post: None,
            via: None,
            sender_verification: core::SenderVerification::None,
            send_state: None,
            send_error: None,
            in_spam: false,
            sender_blocked: false,
            receipt_request: None,
            returned_receipts: Vec::new(),
        }
    }

    #[test]
    fn locale_sentinels_map_between_core_and_v1() {
        let mut core_settings = core::Settings::default();
        assert_eq!(core_settings.language, "system");
        assert_eq!(settings(&core_settings).locale, "host", "system 应表达为跟随宿主");

        core_settings.language = "host".into();
        assert_eq!(settings(&core_settings).locale, "host");

        core_settings.language = "de".into();
        assert_eq!(settings(&core_settings).locale, "host", "未知语言也回退跟随宿主");

        core_settings.language = "ja".into();
        assert_eq!(settings(&core_settings).locale, "ja", "显式语言原样透传");
    }

    #[test]
    fn thread_item_uses_string_thread_id_and_millisecond_date() {
        let summary = thread_summary();
        let latest = sample_message();
        let item = thread_item(&summary, Some(&latest), "#123456", 8, "inbox");
        assert_eq!(item.thread_id, "42");
        assert_eq!(item.date, 1_765_000_000_000);
        assert_eq!(item.latest_id, 500);
        assert_eq!(item.from_name, "Bob");
        assert_eq!(item.from_addr, "bob@example.com");
        assert_eq!(item.to_addrs, vec!["me@example.com"]);
        assert_eq!(item.account_email, "me@example.com");
        assert_eq!(item.account_color, "#123456");
        assert_eq!(item.mailbox_id, 8);
        assert_eq!(item.mailbox_role, "inbox");
        assert_eq!(item.count, 3);
        assert_eq!(item.unread, 1);
        assert!(item.flagged);
        assert!(item.has_attachments);
        assert_eq!(item.participants.len(), 1);
        assert_eq!(item.participants[0].name, "Bob");
        assert_eq!(item.participants[0].email, "bob@example.com");
        // fixture 的 importance 计数为 0：highImportance 必须是 false 的 camelCase 位
        let json = serde_json::to_value(&item).unwrap();
        assert_eq!(json["highImportance"], false);
    }

    #[test]
    fn thread_item_carries_high_importance_flag() {
        let mut summary = thread_summary();
        summary.high_importance = true;
        let item = thread_item(&summary, None, "", 0, "");
        assert!(item.high_importance);
        let json = serde_json::to_value(&item).unwrap();
        assert_eq!(json["highImportance"], true);
    }

    #[test]
    fn thread_item_without_latest_falls_back_to_participants() {
        let item = thread_item(&thread_summary(), None, "", 0, "");
        assert_eq!(item.from_addr, "bob@example.com");
        assert_eq!(item.latest_id, 0);
        assert!(item.to_addrs.is_empty());
    }

    #[test]
    fn message_summary_matches_v1_field_types() {
        let detail = sample_message();
        let summary = message_summary_with_header(&detail, 8, "inbox", None);
        assert_eq!(summary.thread_id, "42");
        assert_eq!(summary.date, 1_765_000_000_000);
        assert_eq!(summary.uid, None);
        assert_eq!(summary.message_id, "");
        assert_eq!(summary.to_addrs, vec!["me@example.com"]);
        assert_eq!(summary.cc_addrs, vec!["cc@example.com"]);
        assert!(!summary.seen);
        assert!(summary.flagged);
        assert!(summary.has_attachments);
        assert!(summary.body_loaded);
        assert_eq!(summary.mailbox_role, "inbox");
        // 序列化后的键必须是前端 camelCase 类型期望的名字。
        let json = serde_json::to_value(&summary).unwrap();
        assert_eq!(json["threadId"], "42");
        assert_eq!(json["date"], 1_765_000_000_000_i64);
        assert_eq!(json["uid"], serde_json::Value::Null);
        assert_eq!(json["messageId"], "");
    }

    #[test]
    fn message_detail_carries_body_and_attachments() {
        let detail = sample_message();
        let converted =
            message_detail_with_header(&detail, "me@example.com", "Me", 8, "inbox", None);
        assert_eq!(converted.text_body, "plain");
        assert_eq!(converted.html_body, "<p>html</p>");
        assert_eq!(converted.account_email, "me@example.com");
        assert_eq!(converted.attachments.len(), 1);
        let json = serde_json::to_value(&converted).unwrap();
        // legacy 的摘要字段是 flatten 的，前端直接读 `id` / `threadId`。
        assert_eq!(json["id"], 500);
        assert_eq!(json["threadId"], "42");
        assert_eq!(json["attachments"][0]["filename"], "report.pdf");
        assert_eq!(json["attachments"][0]["mime"], "application/pdf");
        assert_eq!(json["attachments"][0]["size"], 2048);
    }

    #[test]
    fn message_header_fills_uid_message_id_size_and_references() {
        let detail = sample_message();
        let header = MessageHeader {
            uid: Some(77),
            message_id: "<abc@example.com>".into(),
            size: 4096,
            references: vec!["<parent@example.com>".into()],
            high_importance: true,
        };
        let summary = message_summary_with_header(&detail, 8, "inbox", Some(&header));
        assert_eq!(summary.uid, Some(77));
        assert_eq!(summary.message_id, "<abc@example.com>");
        assert_eq!(summary.size, 4096);
        assert!(summary.high_importance);
        let json = serde_json::to_value(&summary).unwrap();
        assert_eq!(json["uid"], 77);
        assert_eq!(json["messageId"], "<abc@example.com>");
        assert_eq!(json["size"], 4096);
        // 高重要度透传为 camelCase 布尔位。
        assert_eq!(json["highImportance"], true);

        let converted =
            message_detail_with_header(&detail, "me@example.com", "Me", 8, "inbox", Some(&header));
        assert_eq!(
            converted.references,
            vec!["<parent@example.com>".to_string()]
        );
        // core 不提供独立的 In-Reply-To 列，按空值降级。
        assert_eq!(converted.in_reply_to, "");
    }

    #[test]
    fn role_mapping_is_bidirectional_for_known_roles() {
        assert_eq!(view_for_role("inbox"), Some(core::View::Inbox));
        assert_eq!(view_for_role("starred"), Some(core::View::Starred));
        assert_eq!(view_for_role("archive"), Some(core::View::Done));
        assert_eq!(view_for_role("junk"), Some(core::View::Spam));
        assert_eq!(view_for_role("drafts"), Some(core::View::Drafts));
        assert_eq!(view_for_role("sent"), Some(core::View::Sent));
        assert_eq!(view_for_role("trash"), Some(core::View::Trash));
        assert_eq!(view_for_role("all"), Some(core::View::All));
        assert_eq!(view_for_role("custom-folder"), None);
        assert_eq!(role_for_folder(Some("spam")), "junk");
        assert_eq!(role_for_folder(Some("archive")), "archive");
        assert_eq!(role_for_folder(None), "custom");
    }

    /// 用 serde 字段默认值构造 IMAP 配置（同 server_edit 测试的做法）。
    fn config_with(connection: serde_json::Value, smtp_host: &str) -> core::AccountConfig {
        let settings: core::AccountSettings =
            serde_json::from_value(serde_json::json!({ "connection": connection }))
                .expect("settings 应可解析");
        core::AccountConfig {
            id: 7,
            email: "me@example.test".into(),
            display_name: Some("Me".into()),
            name: None,
            avatar_url: None,
            provider: core::Provider::Generic,
            auth_kind: core::AuthKind::Password,
            mail_protocol: core::MailProtocol::Imap,
            username: "me@example.test".into(),
            jmap_url: String::new(),
            jmap_account_id: None,
            incoming_host: "imap.example.test".into(),
            incoming_port: 993,
            smtp_host: smtp_host.into(),
            smtp_port: if smtp_host.is_empty() { 0 } else { 587 },
            settings,
        }
    }

    #[test]
    fn account_view_carries_connection_settings() {
        // W8-B1：登录方式 / SMTP 独立用户名 / 信任证书 / 收信专用要进
        // v1 视图，前端服务器设置页才能显示真实当前值。
        let account = core::Account {
            id: 7,
            email: "me@example.test".into(),
            display_name: Some("Me".into()),
            name: None,
            avatar_url: None,
            provider: core::Provider::Generic,
            auth_kind: core::AuthKind::Password,
            mail_protocol: core::MailProtocol::Imap,
            sync_state: String::new(),
            sync_error: None,
            sync_retry_at: None,
            can_create_top_level_mailbox: true,
            server_keeps_mail_days: None,
            caught_up_at: None,
        };
        let pem = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n";
        let config = config_with(
            serde_json::json!({
                "incomingSecurity": "tls",
                "smtpSecurity": "starttls",
                "incomingLogin": "login",
                "smtpLogin": "plain",
                "smtpUsername": "smtp-user",
                "trustedCertificatePem": pem,
            }),
            // 空 SMTP 主机 = 收信专用
            "",
        );
        let view = account_full(&account, Some(&config), &AccountExtras::default());
        let json = serde_json::to_value(&view).expect("应可序列化");
        assert_eq!(json["protocol"], "imap");
        assert_eq!(json["incomingLogin"], "login");
        assert_eq!(json["smtpLogin"], "plain");
        assert_eq!(json["smtpUsername"], "smtp-user");
        assert_eq!(json["receiveOnly"], true);
        assert!(json["trustedCertificatePem"]
            .as_str()
            .expect("信任证书应序列化")
            .contains("BEGIN CERTIFICATE"));

        // 有 SMTP 主机时 receiveOnly=false；无配置账户连接细节缺省不序列化。
        let config_with_smtp = config_with(
            serde_json::json!({ "incomingSecurity": "tls", "smtpSecurity": "starttls" }),
            "smtp.example.test",
        );
        let view = account_full(&account, Some(&config_with_smtp), &AccountExtras::default());
        let json = serde_json::to_value(&view).expect("应可序列化");
        assert_eq!(json["receiveOnly"], false);
        assert!(json.get("smtpUsername").is_none());
        assert!(json.get("trustedCertificatePem").is_none());
        assert_eq!(json["incomingLogin"], "automatic");

        let view = account_full(&account, None, &AccountExtras::default());
        let json = serde_json::to_value(&view).expect("应可序列化");
        assert!(json.get("incomingLogin").is_none());
        assert!(json.get("receiveOnly").is_none());
        assert_eq!(json["protocol"], "imap");
    }

    #[test]
    fn account_view_jmap_is_never_receive_only() {
        // W8 复审：JMAP 经 EmailSubmission 发信（core sends_mail 恒 true），
        // 即使 createJmap 存的 smtp_host 为空，也不得误标「仅收信」。
        let mut account = core::Account {
            id: 9,
            email: "j@example.test".into(),
            display_name: Some("J".into()),
            name: None,
            avatar_url: None,
            provider: core::Provider::Generic,
            auth_kind: core::AuthKind::Password,
            mail_protocol: core::MailProtocol::Jmap,
            sync_state: String::new(),
            sync_error: None,
            sync_retry_at: None,
            can_create_top_level_mailbox: true,
            server_keeps_mail_days: None,
            caught_up_at: None,
        };
        let config = config_with(
            serde_json::json!({
                "incomingSecurity": "tls",
                "smtpSecurity": "starttls",
            }),
            "", // JMAP 账户不存 SMTP 主机
        );
        let mut config = config;
        config.mail_protocol = core::MailProtocol::Jmap;
        let view = account_full(&account, Some(&config), &AccountExtras::default());
        let json = serde_json::to_value(&view).expect("应可序列化");
        assert_eq!(json["protocol"], "jmap");
        assert_eq!(json["receiveOnly"], false);
        // 无配置时也不得标仅收信。
        account.id = 10;
        let view = account_full(&account, None, &AccountExtras::default());
        let json = serde_json::to_value(&view).expect("应可序列化");
        assert_eq!(json["receiveOnly"], false);
    }
}

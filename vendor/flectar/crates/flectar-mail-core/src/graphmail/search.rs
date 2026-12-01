//! Graph's server-side search: one `$search` request over the mailbox,
//! newest first, a page at a time.

use super::{FailureScope, GraphMailApi, next_link, received_ms, SEGMENT};
use crate::error::Result;
use crate::models::Address;
use percent_encoding::utf8_percent_encode;
use serde_json::Value;

/// The properties a search hit carries: enough to keep its header without
/// downloading the message.
const SEARCH_SELECT: &str = "id,internetMessageId,parentFolderId,subject,from,\
toRecipients,ccRecipients,receivedDateTime,isRead,isDraft,flag,hasAttachments";

/// Graph's `$top` takes at most this many results.
const SEARCH_TOP_MAX: usize = 100;

/// One message a search found: the id a follow-up request uses, the
/// `Message-ID` Graph reports (drafts and some items have none), the folder
/// it is in, and the header a list shows for it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SearchHit {
    pub id: String,
    pub internet_message_id: Option<String>,
    pub folder_id: Option<String>,
    pub subject: String,
    pub from: Option<Address>,
    pub to: Vec<Address>,
    pub cc: Vec<Address>,
    pub received_ms: Option<i64>,
    pub is_read: bool,
    pub flagged: bool,
    pub is_draft: bool,
    pub has_attachments: bool,
}

/// A page of results and where the next page is (`@odata.nextLink`), if the
/// server has more.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct SearchPage {
    pub hits: Vec<SearchHit>,
    pub next: Option<String>,
}

/// Searches the mailbox for `query` (Graph search syntax), `top` at most,
/// from `next_link` when it is given.
pub(crate) async fn search_page(
    api: &GraphMailApi,
    query: &str,
    top: usize,
    next_link: Option<&str>,
) -> Result<SearchPage> {
    let url = match next_link {
        Some(link) => link.to_owned(),
        None => search_url(api, query, top),
    };
    let page = api.get_json(&url, FailureScope::Mailbox, false).await?;
    parse_page(&page)
}

/// The first page of a search: `$top` results and `$search` when there is a
/// query. Graph's own pages follow their `@odata.nextLink` verbatim.
fn search_url(api: &GraphMailApi, query: &str, top: usize) -> String {
    let top = top.clamp(1, SEARCH_TOP_MAX);
    let mut url = format!(
        "{}?$top={top}&$select={SEARCH_SELECT}",
        api.url("messages")
    );
    if !query.is_empty() {
        // The whole expression sits in one quoted `$search` value.
        let kql = format!("\"{query}\"");
        url.push_str("&$search=");
        url.push_str(&utf8_percent_encode(&kql, SEGMENT).to_string());
    }
    url
}

/// The hits and next page a `$search` answer describes.
fn parse_page(page: &Value) -> Result<SearchPage> {
    let hits = page
        .get("value")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or_default()
        .iter()
        .filter_map(parse_hit)
        .collect();
    Ok(SearchPage {
        hits,
        next: next_link(page)?,
    })
}

fn parse_hit(value: &Value) -> Option<SearchHit> {
    let id = value
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())?
        .to_owned();
    let text = |name: &str| {
        value
            .get(name)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|text| !text.is_empty())
    };
    let flag = |name: &str| value.get(name).and_then(Value::as_bool).unwrap_or(false);
    Some(SearchHit {
        id,
        internet_message_id: text("internetMessageId").and_then(bare_message_id),
        folder_id: text("parentFolderId").map(str::to_owned),
        subject: text("subject").unwrap_or_default().to_owned(),
        from: value.get("from").and_then(address),
        to: addresses(value.get("toRecipients")),
        cc: addresses(value.get("ccRecipients")),
        received_ms: text("receivedDateTime").and_then(received_ms),
        is_read: flag("isRead"),
        flagged: value.pointer("/flag/flagStatus").and_then(Value::as_str) == Some("flagged"),
        is_draft: flag("isDraft"),
        has_attachments: flag("hasAttachments"),
    })
}

/// A `Message-ID` without its angle brackets, as the rows here keep it.
fn bare_message_id(value: &str) -> Option<String> {
    let value = value.trim();
    let id = match value.find('<') {
        Some(start) => {
            let rest = &value[start + 1..];
            &rest[..rest.find('>')?]
        }
        None => value,
    };
    let id = id.trim();
    (!id.is_empty() && !id.contains(char::is_whitespace)).then(|| id.to_owned())
}

fn address(value: &Value) -> Option<Address> {
    let email = value.pointer("/emailAddress/address")?.as_str()?.trim();
    if email.is_empty() {
        return None;
    }
    let name = value
        .pointer("/emailAddress/name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(str::to_owned);
    Some(Address {
        name,
        email: email.to_owned(),
    })
}

fn addresses(value: Option<&Value>) -> Vec<Address> {
    value
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(address)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn graph_search_page_parses_hits_and_the_next_link() {
        let received = "2026-03-01T10:00:00Z";
        let page = parse_page(&json!({
            "value": [
                {
                    "id": "message-1",
                    "internetMessageId": "<one@example.test>",
                    "parentFolderId": "folder-inbox",
                    "subject": "Invoice 42",
                    "from": {"emailAddress": {"name": "Ana", "address": "ana@example.test"}},
                    "toRecipients": [
                        {"emailAddress": {"address": "reader@example.test"}}
                    ],
                    "ccRecipients": [
                        {"emailAddress": {"name": "Bo", "address": "bo@example.test"}}
                    ],
                    "receivedDateTime": received,
                    "isRead": true,
                    "isDraft": false,
                    "flag": {"flagStatus": "flagged"},
                    "hasAttachments": true
                },
                {
                    "id": "message-2",
                    "parentFolderId": "folder-sent",
                    "subject": "Re",
                    "isRead": false
                },
                {"subject": "no id"}
            ],
            "@odata.nextLink":
                "https://graph.microsoft.com/v1.0/users/user@example.test/messages?$skiptoken=next"
        }))
        .expect("a search page");

        assert_eq!(page.hits.len(), 2);
        let first = &page.hits[0];
        assert_eq!(first.id, "message-1");
        assert_eq!(
            first.internet_message_id.as_deref(),
            Some("one@example.test")
        );
        assert_eq!(first.folder_id.as_deref(), Some("folder-inbox"));
        assert_eq!(first.subject, "Invoice 42");
        assert_eq!(
            first.from,
            Some(Address {
                name: Some("Ana".to_owned()),
                email: "ana@example.test".to_owned(),
            })
        );
        assert_eq!(
            first.to,
            [Address {
                name: None,
                email: "reader@example.test".to_owned(),
            }]
        );
        assert_eq!(
            first.cc,
            [Address {
                name: Some("Bo".to_owned()),
                email: "bo@example.test".to_owned(),
            }]
        );
        assert_eq!(
            first.received_ms,
            chrono::DateTime::parse_from_rfc3339(received)
                .ok()
                .map(|time| time.timestamp_millis())
        );
        assert!(first.is_read);
        assert!(first.flagged);
        assert!(!first.is_draft);
        assert!(first.has_attachments);

        let second = &page.hits[1];
        assert_eq!(second.id, "message-2");
        assert_eq!(second.internet_message_id, None);
        assert_eq!(second.folder_id.as_deref(), Some("folder-sent"));
        assert!(second.from.is_none());

        assert_eq!(
            page.next.as_deref(),
            Some(
                "https://graph.microsoft.com/v1.0/users/user@example.test/messages?$skiptoken=next"
            )
        );
    }

    #[test]
    fn graph_search_page_rejects_a_next_link_outside_graph() {
        let error = parse_page(&json!({
            "value": [],
            "@odata.nextLink": "https://outside.example/messages?$skiptoken=next"
        }))
        .expect_err("a link outside Graph");
        assert!(matches!(error, crate::error::CoreError::Network(_)));
    }
}

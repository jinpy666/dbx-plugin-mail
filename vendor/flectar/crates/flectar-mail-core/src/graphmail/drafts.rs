//! Drafts on the server: a draft of this device filed in the mailbox's
//! Drafts folder, and one taken away again.
//!
//! Graph has no way to replace a draft's MIME (`PATCH` cannot change the
//! message file), so a draft that is saved again is deleted first and made
//! anew; the caller does that. What is here is the two requests themselves.
//!
//! An upload is made idempotent by its `Message-ID`: a `POST /messages` whose
//! answer was lost may already have filed the draft, so before posting, the
//! Drafts folder is asked for a message with the same `Message-ID`. A retry
//! then adopts that draft instead of filing a second one.

use super::{FailureScope, GraphMailApi};
use crate::error::{CoreError, Result};
use percent_encoding::utf8_percent_encode;
use reqwest::Method;
use serde_json::Value;

/// Files `mime` (`POST .../messages`) as a draft and returns the id Graph
/// gave it. Graph files it in Drafts by itself. If Drafts already holds a
/// message with the same `Message-ID`, that one's id is returned instead of
/// filing the message again.
pub(crate) async fn upload(api: &GraphMailApi, mime: &[u8]) -> Result<String> {
    if mime.is_empty() {
        return Err(CoreError::Other("cannot upload an empty message".into()));
    }
    if let Some(message_id) = message_id_of(mime)
        && let Some(existing) = find_in_drafts(api, &message_id).await?
    {
        return Ok(existing);
    }
    let created = api
        .send_mime_json(
            Method::POST,
            api.url("messages"),
            mime,
            FailureScope::Mailbox,
        )
        .await?;
    created
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| CoreError::Network("Microsoft Graph did not name the created draft".into()))
}

/// Deletes the draft `id` for good (a draft is never in Deleted Items). A
/// draft another client already removed is gone, which is what was asked, so
/// a 404 is success.
pub(crate) async fn discard(api: &GraphMailApi, id: &str) -> Result<()> {
    let url = api.url(&format!("messages/{}", super::path_segment(id)?));
    match api.send_bare(Method::DELETE, url, FailureScope::Item).await {
        Ok(()) | Err(CoreError::NotFound(_)) => Ok(()),
        Err(error) => Err(error),
    }
}

/// The Graph id of the draft in Drafts whose `Message-ID` is
/// `internet_message_id`, if there is one. Drafts is asked for by its
/// well-known name in the one request, as Sent Items is in `find_in_sent`.
async fn find_in_drafts(api: &GraphMailApi, internet_message_id: &str) -> Result<Option<String>> {
    let url = draft_lookup_url(&api.user_url(), internet_message_id)?;
    let Some(page) = api.get_json_if_present(&url).await? else {
        return Ok(None);
    };
    Ok(page
        .get("value")
        .and_then(Value::as_array)
        .and_then(|items| items.first())
        .and_then(|item| item.get("id"))
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .map(str::to_owned))
}

/// The `Message-ID` of the message file `mime`, with its angle brackets, as
/// the send path's `build_outgoing` writes it. `None` when the file cannot be
/// read or has no `Message-ID`; the upload then cannot be looked up first.
fn message_id_of(mime: &[u8]) -> Option<String> {
    crate::mime::parse_message(mime)
        .ok()
        .and_then(|parsed| parsed.headers.message_id)
}

/// The lookup of one draft of the Drafts folder by its `Message-ID`. Built as
/// `sent_lookup_url` builds the Sent Items one: the id is taken with or
/// without its angle brackets, sits in an OData string literal (a quote is
/// doubled) in a filter that is percent-encoded whole.
fn draft_lookup_url(user_url: &str, internet_message_id: &str) -> Result<String> {
    let given = internet_message_id.trim();
    let unprefixed = given.strip_prefix('<').unwrap_or(given);
    let bare = unprefixed.strip_suffix('>').unwrap_or(unprefixed);
    if bare.is_empty()
        || given.len() > super::MAX_MESSAGE_ID_LEN
        || given.chars().any(char::is_control)
    {
        return Err(CoreError::Other(
            "the Message-ID to look for is empty, too long or has control characters".into(),
        ));
    }
    let filter = format!("internetMessageId eq '<{}>'", bare.replace('\'', "''"));
    Ok(format!(
        "{user_url}/mailFolders/drafts/messages?$filter={}&$select=id&$top=1",
        utf8_percent_encode(&filter, super::SEGMENT)
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn graph_draft_lookup_url_keeps_the_message_id_in_one_query_value() {
        let url = draft_lookup_url("https://graph.example/v1.0/users/m", "<a'b@example.test>")
            .expect("a lookup url");
        assert!(url.starts_with("https://graph.example/v1.0/users/m/mailFolders/drafts/messages?"));
        assert!(url.contains("internetMessageId%20eq%20%27%3Ca%27%27b%40example.test%3E%27"));
    }

    #[test]
    fn graph_draft_message_id_is_read_from_the_file() {
        let mime = b"From: someone@example.test\r\nTo: other@example.test\r\nMessage-ID: <draft-1@example.test>\r\nSubject: x\r\n\r\nbody\r\n";
        // mail-parser hands the id over without its angle brackets; the
        // lookup adds them back, as Graph reports them.
        assert_eq!(message_id_of(mime).as_deref(), Some("draft-1@example.test"));
    }
}

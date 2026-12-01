//! Microsoft Graph mail REST client for application (client credentials)
//! accounts. One [`GraphMailApi`] talks to one mailbox: every request signs
//! in with the account's application token and addresses
//! `/users/{mailbox}/...`, since an application token has no `/me`.
//!
//! The sync actor (`sync::graph`), the actions (`sync::graph::actions`) and
//! `Core::add_graph_app_account` build on the signatures here; a change to
//! one is a change for all of them.
//!
//! Failures are classified once, by [`classify_failure`]: 401 and 403 are
//! `Auth`, 404 `NotFound`, 429/503/504 `RateLimited` (with the server's
//! `Retry-After`), other 5xx `Network`. A change feed whose state the server
//! no longer has is an `Other` that [`is_delta_expired`] recognizes.

pub(crate) mod drafts;
pub(crate) mod endpoints;
pub(crate) mod folders;
pub(crate) mod search;

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use base64::Engine as _;
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, utf8_percent_encode};
use reqwest::{Method, StatusCode};
use serde_json::{Value, json};

use crate::error::{CoreError, LimitKind, Result};
use crate::http_body;
use crate::net::proxy::Owner;
use crate::oauth::tokens::{GraphAppRegistration, TokenProvider};

const SERVICE: &str = "Microsoft Graph";
const HTTP_TIMEOUT: Duration = Duration::from_secs(45);
/// A whole message can be large, and the timeout covers reading it.
const RAW_TIMEOUT: Duration = Duration::from_secs(300);
/// Metadata pages are small; the ceiling only stops a server that never ends.
const MAX_JSON_BODY_BYTES: usize = 16 * 1024 * 1024;
const MAX_ERROR_BODY_BYTES: usize = 64 * 1024;
/// What an answer to a write may carry (the changed message, as it is now)
/// before the rest is dropped unread.
const MAX_DRAIN_BYTES: usize = 1024 * 1024;
/// Levels of folders listed, top level being the first.
const MAX_FOLDER_DEPTH: usize = 8;
const MAX_FOLDERS: usize = 5_000;
/// Pages followed for one listing, so a server that links to itself ends.
const MAX_PAGES: usize = 200;
const PAGE_SIZE: u32 = 100;

const FOLDER_SELECT: &str =
    "id,displayName,parentFolderId,childFolderCount,totalItemCount,unreadItemCount,isHidden";
const DELTA_SELECT: &str = "id,changeKey,parentFolderId,isRead,flag,isDraft,hasAttachments,receivedDateTime,internetMessageId";
/// Names Graph resolves in place of a folder id.
const WELL_KNOWN_FOLDERS: [&str; 7] = [
    "inbox",
    "sentitems",
    "drafts",
    "deleteditems",
    "junkemail",
    "archive",
    "outbox",
];

/// Requests one mailbox has in flight at once. Exchange Online allows an
/// application 4 concurrent requests per mailbox and answers more with 429,
/// so this stays under it, leaving room for the others that share the limit
/// (a body read while a sync downloads).
const MAILBOX_CONCURRENCY: usize = 3;
/// How long the ids behind the well-known names are trusted. They change
/// only when a folder is deleted and made again, which the listing notices
/// sooner (a cached id the listing lacks drops the cache).
const WELL_KNOWN_TTL: Duration = Duration::from_secs(60 * 60);

/// Everything but RFC 3986's unreserved characters.
const SEGMENT: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'.')
    .remove(b'_')
    .remove(b'~');
/// A mailbox is usually an address, whose `@` a path may carry as it is.
const MAILBOX_SEGMENT: &AsciiSet = &SEGMENT.remove(b'@');

/// Start of the error [`is_delta_expired`] looks for.
const DELTA_EXPIRED: &str = "graph delta state expired";

/// A mail folder of the mailbox (recursive listing, one entry per folder).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GraphFolder {
    pub id: String,
    pub display_name: String,
    /// `None` for a top-level folder (its parent is the mailbox root).
    pub parent_id: Option<String>,
    /// Graph's well-known name (`inbox`, `sentitems`, `drafts`,
    /// `deleteditems`, `archive`, `junkemail`, ...), when it is one.
    pub well_known: Option<String>,
    pub total_items: i64,
    pub unread_items: i64,
    pub hidden: bool,
}

/// A message as Graph's metadata describes it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GraphMessageMeta {
    pub id: String,
    pub change_key: Option<String>,
    pub parent_folder_id: String,
    pub is_read: bool,
    pub flagged: bool,
    pub is_draft: bool,
    pub has_attachments: bool,
    pub received_ms: Option<i64>,
    pub internet_message_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DeltaItem {
    /// A message that is new or changed.
    Upsert(GraphMessageMeta),
    /// A message that is gone from the folder (deleted or moved away).
    Removed { id: String },
}

/// One page of a folder's change feed.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct DeltaPage {
    pub items: Vec<DeltaItem>,
    /// More pages of this round follow at this URL.
    pub next_link: Option<String>,
    /// The round is complete; keep this URL to ask for later changes.
    pub delta_link: Option<String>,
}

/// Where a round of a folder's change feed starts.
#[derive(Debug, Clone, Copy)]
pub enum DeltaStart<'a> {
    /// A new round. `since_ms` limits it to mail received at or after that
    /// time (the account's mail history boundary); `None` reads it all.
    Fresh { since_ms: Option<i64> },
    /// Continue from a `next_link` or `delta_link` of an earlier page.
    Link(&'a str),
}

/// What a failed request was about, which decides how a status reads.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FailureScope {
    /// The mailbox itself: a 404 means it does not exist (or has no Exchange
    /// Online mailbox), a 403 that the application may not read it.
    Mailbox,
    /// A folder or message.
    Item,
    /// A folder's change feed, whose state the server may have dropped.
    Delta,
}

/// The REST client of one Graph account's mailbox.
#[derive(Clone)]
pub struct GraphMailApi {
    tokens: TokenProvider,
    account_id: i64,
    mailbox: String,
    http: reqwest::Client,
    /// Shared by every client of the account, so the sync, its actions and a
    /// body read together stay within the mailbox's concurrency limit.
    gate: Arc<tokio::sync::Semaphore>,
    well_known: Arc<Mutex<Option<WellKnownIds>>>,
}

/// The ids Graph gave the well-known folder names, and when it did.
type WellKnownIds = (Instant, Vec<(&'static str, String)>);

/// The request gate of an account, made once for the process.
fn mailbox_gate(account_id: i64) -> Arc<tokio::sync::Semaphore> {
    static GATES: OnceLock<Mutex<HashMap<i64, Arc<tokio::sync::Semaphore>>>> = OnceLock::new();
    let mut gates = GATES
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    gates
        .entry(account_id)
        .or_insert_with(|| Arc::new(tokio::sync::Semaphore::new(MAILBOX_CONCURRENCY)))
        .clone()
}

impl GraphMailApi {
    /// `mailbox` is the user principal name (or object id) the application
    /// reads; `account_id` selects its registration in the token provider.
    pub fn new(tokens: TokenProvider, owner: Owner, account_id: i64, mailbox: &str) -> Result<Self> {
        let mailbox = checked_mailbox(mailbox)?;
        Ok(Self {
            tokens,
            account_id,
            mailbox,
            http: build_http(owner)?,
            gate: mailbox_gate(account_id),
            well_known: Arc::default(),
        })
    }

    pub fn mailbox(&self) -> &str {
        &self.mailbox
    }

    /// All folders, children included (`mailFolders` and `childFolders`),
    /// parents before their children. Folders nested deeper than eight levels
    /// are not listed; a mailbox of more than 5000 folders is an error rather
    /// than a listing that silently stops.
    pub async fn list_folders(&self) -> Result<Vec<GraphFolder>> {
        let user = self.user_url();
        let mut folders: Vec<GraphFolder> = Vec::new();
        let mut seen: HashSet<String> = HashSet::new();
        // (parent id, URL of its first page of children, level)
        let mut queue: VecDeque<(Option<String>, String, usize)> = VecDeque::new();
        queue.push_back((
            None,
            format!("{user}/mailFolders?$top={PAGE_SIZE}&$select={FOLDER_SELECT}"),
            1,
        ));
        while let Some((parent, first_url, level)) = queue.pop_front() {
            let scope = if parent.is_none() {
                FailureScope::Mailbox
            } else {
                FailureScope::Item
            };
            let mut url = first_url;
            let mut pages = 0;
            loop {
                let page = self.get_json(&url, scope, true).await?;
                for item in page.get("value").and_then(Value::as_array).into_iter().flatten() {
                    let Some(folder) = parse_folder(item, parent.as_deref()) else {
                        continue;
                    };
                    if !seen.insert(folder.id.clone()) {
                        continue;
                    }
                    if folders.len() >= MAX_FOLDERS {
                        return Err(CoreError::Other(format!(
                            "{SERVICE}: the mailbox has more than {MAX_FOLDERS} folders"
                        )));
                    }
                    if folder_child_count(item) > 0 && level < MAX_FOLDER_DEPTH {
                        queue.push_back((
                            Some(folder.id.clone()),
                            format!(
                                "{user}/mailFolders/{}/childFolders?$top={PAGE_SIZE}&$select={FOLDER_SELECT}",
                                path_segment(&folder.id)?
                            ),
                            level + 1,
                        ));
                    }
                    folders.push(folder);
                }
                let Some(next) = next_link(&page)? else {
                    break;
                };
                pages += 1;
                if pages >= MAX_PAGES {
                    return Err(CoreError::Network(format!(
                        "{SERVICE} listed folders over more than {MAX_PAGES} pages"
                    )));
                }
                url = next;
            }
        }

        // Which folder is the Inbox, Sent Items and so on is not a property
        // of the folders themselves, so each name is asked for its id.
        let mut ids = self.well_known_ids(&user).await?;
        if ids.iter().any(|(_, id)| !seen.contains(id)) {
            // A folder that was deleted and made again has a new id.
            *self.well_known.lock().unwrap_or_else(|error| error.into_inner()) = None;
            ids = self.well_known_ids(&user).await?;
        }
        for (name, id) in ids {
            if let Some(folder) = folders.iter_mut().find(|folder| folder.id == id) {
                folder.well_known = Some(name.to_owned());
            }
        }
        Ok(folders)
    }

    /// The ids behind the well-known names, asked for one at a time (they
    /// would take the mailbox's whole request allowance together) and kept
    /// for [`WELL_KNOWN_TTL`]. A name the mailbox does not have (no Archive
    /// folder yet) is simply absent.
    async fn well_known_ids(&self, user: &str) -> Result<Vec<(&'static str, String)>> {
        {
            let cached = self.well_known.lock().unwrap_or_else(|error| error.into_inner());
            if let Some((at, ids)) = cached.as_ref()
                && at.elapsed() < WELL_KNOWN_TTL
            {
                return Ok(ids.clone());
            }
        }
        let mut ids = Vec::new();
        for name in WELL_KNOWN_FOLDERS {
            if let Some(id) = self.well_known_id(user, name).await? {
                ids.push((name, id));
            }
        }
        *self.well_known.lock().unwrap_or_else(|error| error.into_inner()) =
            Some((Instant::now(), ids.clone()));
        Ok(ids)
    }

    /// One page of `mailFolders/{folder}/messages/delta`. A round the server
    /// no longer knows (expired delta state) is an error
    /// [`is_delta_expired`] recognizes; the caller starts a fresh round.
    pub async fn delta_page(&self, folder_id: &str, start: DeltaStart<'_>) -> Result<DeltaPage> {
        let url = match start {
            DeltaStart::Fresh { since_ms } => delta_url(&self.user_url(), folder_id, since_ms)?,
            DeltaStart::Link(link) => {
                // The token goes wherever the URL does. A link to anywhere
                // but Graph can only be state saved for another endpoint
                // (a mock server before, say), which a fresh round replaces.
                if !endpoints::is_graph_url(link) {
                    return Err(delta_expired_error("the saved link is not a Graph address"));
                }
                // And a change feed: the page it asks for is read as one,
                // and nothing else a stored link could name should be.
                if !link.split('?').next().unwrap_or_default().ends_with("/messages/delta") {
                    return Err(delta_expired_error("the saved link is not a change feed"));
                }
                link.to_owned()
            }
        };
        let page = self.get_json(&url, FailureScope::Delta, true).await?;
        parse_delta_page(&page, folder_id)
    }

    /// The message as one RFC 5322 file (`/messages/{id}/$value`).
    pub async fn raw_message(&self, id: &str) -> Result<Vec<u8>> {
        let call = Call::new(Method::GET, format!("{}/messages/{}/$value", self.user_url(), path_segment(id)?))
            .timeout(RAW_TIMEOUT);
        let response = self.checked(&call, FailureScope::Item).await?;
        // The gate's slot stays with the answer until the whole message is
        // in: the body of a large one is most of what the request costs.
        response
            .bytes(crate::MAX_CACHED_MESSAGE_BYTES, "Microsoft Graph message")
            .await
    }

    pub async fn set_read(&self, id: &str, read: bool) -> Result<()> {
        self.patch_message(id, json!({ "isRead": read })).await
    }

    pub async fn set_flagged(&self, id: &str, flagged: bool) -> Result<()> {
        let status = if flagged { "flagged" } else { "notFlagged" };
        self.patch_message(id, json!({ "flag": { "flagStatus": status } })).await
    }

    /// Moves a message; Graph gives it a new id, which is returned.
    pub async fn move_message(&self, id: &str, destination_folder_id: &str) -> Result<String> {
        let call = Call::new(
            Method::POST,
            format!("{}/messages/{}/move", self.user_url(), path_segment(id)?),
        )
        .json(json!({ "destinationId": destination_folder_id }));
        let response = self.checked(&call, FailureScope::Item).await?;
        let moved = response.json().await?;
        moved
            .get("id")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())
            .map(str::to_owned)
            .ok_or_else(|| CoreError::Network(format!("{SERVICE} did not name the moved message")))
    }

    /// Deletes for good (not to Deleted Items).
    pub async fn delete_message(&self, id: &str) -> Result<()> {
        let message = format!("{}/messages/{}", self.user_url(), path_segment(id)?);
        let call = Call::new(Method::POST, format!("{message}/permanentDelete")).json(json!({}));
        let response = self.execute(&call).await?;
        if response.status().is_success() {
            response.drain().await;
            return Ok(());
        }
        let status = response.status();
        // Reading the failure ends the first request and frees its slot, so
        // the plain delete below takes a slot of its own rather than a second.
        let error = response.failure(FailureScope::Item).await;
        // A mailbox that lacks the action answers as if the path were not
        // there. Deleting the message is the older call that every mailbox
        // has, though it only moves it to Deleted Items, which later empties.
        // A missing message is another matter, and the plain delete would say
        // so as well.
        let unsupported = matches!(
            status,
            StatusCode::NOT_FOUND
                | StatusCode::BAD_REQUEST
                | StatusCode::METHOD_NOT_ALLOWED
                | StatusCode::NOT_IMPLEMENTED
        );
        if !unsupported {
            return Err(error);
        }
        let response = self.checked(&Call::new(Method::DELETE, message), FailureScope::Item).await?;
        response.drain().await;
        Ok(())
    }

    /// Submits a complete MIME message (`/sendMail`, `text/plain` base64
    /// body). Graph keeps a copy in Sent Items. Never retried here once the
    /// request may have reached the server: a lost answer is
    /// `SendUncertain`, for the caller to settle by looking in Sent Items.
    pub async fn send_mime(&self, mime: &[u8]) -> Result<()> {
        if mime.is_empty() {
            return Err(CoreError::Other("cannot send an empty message".into()));
        }
        let encoded = base64::engine::general_purpose::STANDARD.encode(mime);
        // The same allowance per size as an upload gets elsewhere here.
        let timeout = HTTP_TIMEOUT.max(Duration::from_secs(encoded.len() as u64 / (64 * 1024)));
        let call = Call::new(Method::POST, format!("{}/sendMail", self.user_url()))
            .text(encoded)
            .sends()
            .timeout(timeout);
        let response = self.execute(&call).await?;
        if response.status().is_success() {
            response.drain().await;
            return Ok(());
        }
        Err(response.send_failure().await)
    }

    /// The Graph id of the message in Sent Items whose `Message-ID` is
    /// `internet_message_id`, if there is one: how a send whose answer was
    /// lost is settled. Sent Items is the folder Graph calls `sentitems`,
    /// asked for by that name in the one request, not through a folder list
    /// that may be old. The id is taken with or without its angle brackets
    /// (Graph reports it with them). A mailbox with no Sent Items folder has
    /// no such message, so that is `Ok(None)` too.
    pub async fn find_in_sent(&self, internet_message_id: &str) -> Result<Option<String>> {
        let url = sent_lookup_url(&self.user_url(), internet_message_id)?;
        let Some(page) = self.get_json_if_present(&url).await? else {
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

    /// Reads the mailbox's first folder, which checks the sign-in and the
    /// application's permission on the mailbox in one request.
    pub async fn probe(&self) -> Result<()> {
        self.get_json(&probe_url(&self.user_url()), FailureScope::Mailbox, false)
            .await
            .map(|_| ())
    }

    fn user_url(&self) -> String {
        user_url(&self.mailbox)
    }

    /// The url of `path` in this mailbox: `messages`, `mailFolders`, or one
    /// of their items (`messages/{id}`).
    pub(crate) fn url(&self, path: &str) -> String {
        format!("{}/{}", self.user_url(), path)
    }

    /// A request with a JSON body; its answer's JSON (`null` when empty).
    pub(crate) async fn send_json(
        &self,
        method: Method,
        url: String,
        body: Value,
        scope: FailureScope,
    ) -> Result<Value> {
        let response = self
            .checked(&Call::new(method, url).json(body), scope)
            .await?;
        response.json().await
    }

    /// A request that expects no answer.
    pub(crate) async fn send_bare(
        &self,
        method: Method,
        url: String,
        scope: FailureScope,
    ) -> Result<()> {
        let response = self.checked(&Call::new(method, url), scope).await?;
        response.drain().await;
        Ok(())
    }

    /// A request whose body is one RFC 5322 file, base64 as `sendMail` takes
    /// it; its answer's JSON (`null` when empty). A draft is made this way:
    /// `POST .../messages` files the message in Drafts.
    pub(crate) async fn send_mime_json(
        &self,
        method: Method,
        url: String,
        mime: &[u8],
        scope: FailureScope,
    ) -> Result<Value> {
        if mime.is_empty() {
            return Err(CoreError::Other("cannot upload an empty message".into()));
        }
        let encoded = base64::engine::general_purpose::STANDARD.encode(mime);
        // The same allowance per size as an upload gets elsewhere here.
        let timeout = HTTP_TIMEOUT.max(Duration::from_secs(encoded.len() as u64 / (64 * 1024)));
        let response = self
            .checked(&Call::new(method, url).text(encoded).timeout(timeout), scope)
            .await?;
        response.json().await
    }

    /// The id of the folder Graph calls `name`; `None` when the mailbox has
    /// no such folder.
    async fn well_known_id(&self, user: &str, name: &str) -> Result<Option<String>> {
        match self
            .get_json(&format!("{user}/mailFolders/{name}?$select=id"), FailureScope::Item, false)
            .await
        {
            Ok(folder) => Ok(folder.get("id").and_then(Value::as_str).map(str::to_owned)),
            Err(CoreError::NotFound(_)) => Ok(None),
            Err(error) => Err(error),
        }
    }

    async fn patch_message(&self, id: &str, body: Value) -> Result<()> {
        let call = Call::new(
            Method::PATCH,
            format!("{}/messages/{}", self.user_url(), path_segment(id)?),
        )
        .json(body);
        let response = self.checked(&call, FailureScope::Item).await?;
        response.drain().await;
        Ok(())
    }

    pub(crate) async fn get_json(&self, url: &str, scope: FailureScope, paged: bool) -> Result<Value> {
        let mut call = Call::new(Method::GET, url.to_owned());
        if paged {
            call = call.paged();
        }
        let response = self.checked(&call, scope).await?;
        response.json().await
    }

    /// Like a plain read of `url`, but a 404 that is about the folder or
    /// message (not the mailbox, which is an error) is `None`.
    async fn get_json_if_present(&self, url: &str) -> Result<Option<Value>> {
        let response = self.execute(&Call::new(Method::GET, url.to_owned())).await?;
        if response.status().is_success() {
            return response.json().await.map(Some);
        }
        let failed = response.failed().await;
        if failed.status == 404 && !mailbox_is_missing(&failed.code.to_ascii_lowercase()) {
            return Ok(None);
        }
        Err(failed.classify(FailureScope::Item))
    }

    /// The answer if it succeeded, else the failure it describes.
    async fn checked(&self, call: &Call, scope: FailureScope) -> Result<Guarded> {
        let response = self.execute(call).await?;
        if response.status().is_success() {
            Ok(response)
        } else {
            Err(response.failure(scope).await)
        }
    }

    /// One request with the application token. A 401 means the token the
    /// cache held was revoked or has gone stale, so it is replaced and the
    /// request made once more. The answer comes with the gate's slot, which
    /// the caller gives back by reading the body (or dropping the answer).
    /// A request holds one slot at a time and none while it waits to be
    /// repeated, so no chain of them can wait on itself.
    async fn execute(&self, call: &Call) -> Result<Guarded> {
        let mut renewed = false;
        loop {
            let token = self.tokens.graph_app_token(self.account_id).await?;
            let slot = self
                .gate
                .clone()
                .acquire_owned()
                .await
                .map_err(|_| CoreError::Other("the request gate closed".into()))?;
            #[cfg(debug_assertions)]
            let started = std::time::Instant::now();
            let response = call
                .build(&self.http)
                .bearer_auth(token)
                .send()
                .await
                .map_err(|error| transport_error(error, call.sends))?;
            #[cfg(debug_assertions)]
            trace(call, response.status(), started.elapsed());
            if response.status() == StatusCode::UNAUTHORIZED && !renewed {
                renewed = true;
                // The refused answer and its slot are let go before the token
                // is replaced, which can take a request of its own.
                drop(response);
                drop(slot);
                self.tokens.invalidate_graph_app_token(self.account_id).await;
                continue;
            }
            return Ok(Guarded {
                response,
                _slot: slot,
            });
        }
    }
}

/// An answer that still counts against the mailbox's request gate. The server
/// spends most of a request on the body of a large message, so the slot is
/// held until the body has been read, by one of the methods that consume the
/// answer, and not merely until its headers came.
struct Guarded {
    response: reqwest::Response,
    _slot: tokio::sync::OwnedSemaphorePermit,
}

impl Guarded {
    fn status(&self) -> StatusCode {
        self.response.status()
    }

    async fn json(self) -> Result<Value> {
        read_json(self.response).await
    }

    async fn bytes(self, max_bytes: usize, context: &'static str) -> Result<Vec<u8>> {
        http_body::bytes(self.response, max_bytes, context).await
    }

    async fn drain(self) {
        drain(self.response).await;
    }

    async fn failed(self) -> Failed {
        failed(self.response).await
    }

    async fn failure(self, scope: FailureScope) -> CoreError {
        failure(self.response, scope).await
    }

    async fn send_failure(self) -> CoreError {
        send_failure(self.response).await
    }
}

/// `DBX_MAIL_GRAPH_TRACE=1` (debug builds only) prints one line per request:
/// method, status, time and the path without its mailbox or query, so a slow
/// or looping sync can be read off a run. Never the token, a query value, a
/// message id or a body.
#[cfg(debug_assertions)]
fn trace(call: &Call, status: StatusCode, elapsed: std::time::Duration) {
    if std::env::var("DBX_MAIL_GRAPH_TRACE").ok().as_deref() != Some("1") {
        return;
    }
    let url = call.url.as_str();
    let path = url.split('?').next().unwrap_or_default();
    let path = path.split("/users/").nth(1).map(|rest| rest.split_once('/').map_or("", |(_, tail)| tail)).unwrap_or(path);
    let path: String = path
        .split('/')
        .map(|segment| if segment.len() > 40 { "<id>" } else { segment })
        .collect::<Vec<_>>()
        .join("/");
    let query = if url.contains('?') { "?…" } else { "" };
    eprintln!("[graph] {} /{path}{query} -> {} ({} ms)", call.method, status.as_u16(), elapsed.as_millis());
}

/// Checks that an application registration can read `mailbox`, before the
/// account exists: one token request, then one read of the mailbox's
/// folders. Errors say which of the two failed: the sign-in (`Auth` from
/// the token service), the permission (`Auth` naming it), or the mailbox
/// (`NotFound`).
pub async fn probe_registration(
    owner: Owner,
    registration: &GraphAppRegistration,
    mailbox: &str,
) -> Result<()> {
    let mailbox = checked_mailbox(mailbox)?;
    let (token, _expires_in) = crate::oauth::tokens::request_graph_app_token(owner, registration).await?;
    let http = build_http(owner)?;
    let call = Call::new(Method::GET, probe_url(&user_url(&mailbox)));
    // A token that was just issued and is refused is refused for good.
    let response = call
        .build(&http)
        .bearer_auth(token)
        .send()
        .await
        .map_err(|error| transport_error(error, false))?;
    if response.status().is_success() {
        drain(response).await;
        Ok(())
    } else {
        Err(failure(response, FailureScope::Mailbox).await)
    }
}

/// Whether `error` is a change feed the server no longer has the state of
/// (an expired or invalid delta/skip token: HTTP 410, `syncStateNotFound`,
/// `resyncRequired`, or a saved link that is not a Graph address). The way
/// on is a fresh round, [`DeltaStart::Fresh`]; the folder's local copy is
/// only as stale as the state was.
pub fn is_delta_expired(error: &CoreError) -> bool {
    matches!(error, CoreError::Other(text) if text.starts_with(DELTA_EXPIRED))
}

fn delta_expired_error(detail: &str) -> CoreError {
    CoreError::Other(format!("{DELTA_EXPIRED}: {detail}"))
}

/// What one request holds, apart from its token.
struct Call {
    method: Method,
    url: String,
    body: Body,
    paged: bool,
    /// A send, whose lost answer cannot be told from one that never came.
    sends: bool,
    timeout: Duration,
}

enum Body {
    None,
    Json(Value),
    Text(String),
}

impl Call {
    fn new(method: Method, url: String) -> Self {
        Self {
            method,
            url,
            body: Body::None,
            paged: false,
            sends: false,
            timeout: HTTP_TIMEOUT,
        }
    }

    fn json(mut self, body: Value) -> Self {
        self.body = Body::Json(body);
        self
    }

    fn text(mut self, body: String) -> Self {
        self.body = Body::Text(body);
        self
    }

    /// Asks for pages of [`PAGE_SIZE`] (`Prefer: odata.maxpagesize`).
    fn paged(mut self) -> Self {
        self.paged = true;
        self
    }

    fn sends(mut self) -> Self {
        self.sends = true;
        self
    }

    fn timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout;
        self
    }

    fn build(&self, http: &reqwest::Client) -> reqwest::RequestBuilder {
        let mut request = http.request(self.method.clone(), &self.url).timeout(self.timeout);
        if self.paged {
            request = request.header("Prefer", format!("odata.maxpagesize={PAGE_SIZE}"));
        }
        match &self.body {
            Body::None => request,
            Body::Json(value) => request.json(value),
            Body::Text(text) => request
                .header(reqwest::header::CONTENT_TYPE, "text/plain")
                .body(text.clone()),
        }
    }
}

fn build_http(owner: Owner) -> Result<reqwest::Client> {
    crate::net::proxy::http_builder(owner)
        .connect_timeout(Duration::from_secs(10))
        .timeout(HTTP_TIMEOUT)
        // The token never follows a redirect to another host.
        .redirect(reqwest::redirect::Policy::none())
        // Every body read here is bounded after decompression.
        .gzip(true)
        .user_agent(concat!("Flectar-Mail/", env!("CARGO_PKG_VERSION"), " (gzip)"))
        .build()
        .map_err(|error| CoreError::Network(error.to_string()))
}

fn transport_error(error: reqwest::Error, sends: bool) -> CoreError {
    let error = error.without_url();
    if error.is_connect() {
        // Never reached the server, even for a send.
        return CoreError::Offline;
    }
    if error.is_builder() {
        return CoreError::Network(format!("{SERVICE} request could not be built: {error}"));
    }
    if sends {
        return CoreError::SendUncertain(format!(
            "the server may have accepted the message, but confirmation was lost ({error}); check Sent Items before sending again"
        ));
    }
    if error.is_timeout() {
        CoreError::Offline
    } else {
        CoreError::Network(format!("{SERVICE} request failed: {error}"))
    }
}

async fn read_json(response: reqwest::Response) -> Result<Value> {
    let body = http_body::bytes(response, MAX_JSON_BODY_BYTES, "Microsoft Graph response").await?;
    // The body is left out of the error: it is the server's, and may be mail.
    serde_json::from_slice(&body)
        .map_err(|_| CoreError::Network(format!("{SERVICE} returned a response that is not JSON")))
}

/// Reads what is left of a successful answer, so the connection can serve
/// the next request. Its content is not needed.
async fn drain(response: reqwest::Response) {
    let _ = http_body::bytes(response, MAX_DRAIN_BYTES, "Microsoft Graph response").await;
}

/// What a failed response said, before it is turned into an error.
struct Failed {
    status: u16,
    code: String,
    message: String,
    retry_after: Option<Duration>,
}

impl Failed {
    fn classify(&self, scope: FailureScope) -> CoreError {
        classify_failure(self.status, &self.code, &self.message, self.retry_after, scope)
    }
}

async fn failed(response: reqwest::Response) -> Failed {
    let status = response.status().as_u16();
    let retry_after = crate::net::retry_after::of(response.headers());
    let body = http_body::text(response, MAX_ERROR_BODY_BYTES, "Microsoft Graph error response")
        .await
        .unwrap_or_default();
    let (code, message) = parse_error_body(&body);
    Failed {
        status,
        code,
        message,
        retry_after,
    }
}

/// The error a failed response describes.
async fn failure(response: reqwest::Response, scope: FailureScope) -> CoreError {
    failed(response).await.classify(scope)
}

/// A failed send. The server may have acted on the message unless it said it
/// did not, which a 4xx and a throttle (429, or 503 with a wait) do.
async fn send_failure(response: reqwest::Response) -> CoreError {
    let status = response.status();
    let named_wait = response.headers().contains_key(reqwest::header::RETRY_AFTER);
    let error = failure(response, FailureScope::Item).await;
    let throttled = status == StatusCode::SERVICE_UNAVAILABLE && named_wait;
    if status.is_server_error() && !throttled {
        CoreError::SendUncertain(format!(
            "the server may have accepted the message ({status}); check Sent Items before sending again"
        ))
    } else {
        error
    }
}

/// `(code, message)` of a Graph error body (`{"error": {"code", "message"}}`),
/// or of an OAuth one; both empty when the body is neither. Cut short, since
/// they end up in messages.
pub fn parse_error_body(body: &str) -> (String, String) {
    let value: Value = serde_json::from_str(body).unwrap_or(Value::Null);
    let text = |pointers: &[&str]| {
        pointers
            .iter()
            .find_map(|pointer| value.pointer(pointer).and_then(Value::as_str))
            .unwrap_or_default()
            .to_owned()
    };
    let code = text(&["/error/code", "/error"]);
    let message = text(&["/error/message", "/error_description"]);
    (
        http_body::single_line_excerpt(&code, 80),
        http_body::single_line_excerpt(&message, 200),
    )
}

/// The error a Graph failure stands for. Neither a token nor the body of the
/// response gets into it: a 401's own message is left out entirely, as it can
/// quote the token it refused.
pub fn classify_failure(
    status: u16,
    code: &str,
    message: &str,
    retry_after: Option<Duration>,
    scope: FailureScope,
) -> CoreError {
    let code_lower = code.to_ascii_lowercase();
    if scope == FailureScope::Delta && delta_state_is_gone(status, &code_lower, message) {
        return delta_expired_error(&format!("HTTP {status} {code}").trim_end().to_owned());
    }
    let described = describe(code, message);
    match status {
        429 | 503 | 504 | 509 => CoreError::RateLimited {
            service: SERVICE.into(),
            kind: LimitKind::Requests,
            retry_after,
            detail: described,
        },
        401 => CoreError::Auth(format!(
            "{SERVICE} rejected the application token{}",
            suffix(code)
        )),
        // A refusal about one message or action (a retention hold, say) is
        // that item's alone and must not pause the whole account as a
        // sign-in fault would; it is a refusal the action queue gives up on.
        403 if scope == FailureScope::Item => CoreError::Other(format!(
            "{SERVICE} 403: {described} (the application may lack the Mail.ReadWrite or Mail.Send application permission this needs)"
        )),
        403 => CoreError::Auth(format!(
            "{SERVICE} denied access to the mailbox{}: the application needs the Mail.Read or Mail.ReadWrite application permission (with admin consent), and no ApplicationAccessPolicy may exclude this mailbox",
            suffix(code)
        )),
        404 if scope == FailureScope::Mailbox || mailbox_is_missing(&code_lower) => {
            CoreError::NotFound(format!(
                "{SERVICE} did not find the mailbox, or it has no Exchange Online mailbox to read over REST{}",
                suffix(code)
            ))
        }
        404 => CoreError::NotFound(format!("{SERVICE}: {described}")),
        500..=599 => CoreError::Network(format!("{SERVICE} {status}: {described}")),
        _ => CoreError::Other(format!("{SERVICE} {status}: {described}")),
    }
}

fn describe(code: &str, message: &str) -> String {
    match (code.is_empty(), message.is_empty()) {
        (true, true) => "request failed".into(),
        (false, true) => code.into(),
        (true, false) => message.into(),
        (false, false) => format!("{code}: {message}"),
    }
}

fn suffix(code: &str) -> String {
    if code.is_empty() {
        String::new()
    } else {
        format!(" ({code})")
    }
}

/// Codes of a 404 that are about the mailbox, not a folder or message.
fn mailbox_is_missing(code_lower: &str) -> bool {
    matches!(
        code_lower,
        "mailboxnotenabledforrestapi"
            | "mailboxnotsupportedforrestapi"
            | "resourcenotfound"
            | "errorinvaliduser"
            | "errornonexistentmailbox"
    )
}

/// A change feed the server answers with "that state is gone": 410 as
/// Graph's delta documentation has it, or the codes Exchange puts on it.
fn delta_state_is_gone(status: u16, code_lower: &str, message: &str) -> bool {
    if status == 410 {
        return true;
    }
    if matches!(
        code_lower,
        "syncstatenotfound"
            | "resyncrequired"
            | "errorinvalidsyncstatedata"
            | "errorsyncstatenotfound"
            | "errorsyncstateinvalid"
    ) {
        return true;
    }
    // A skip or delta token that no longer parses comes as a plain 400.
    status == 400 && {
        let message = message.to_ascii_lowercase();
        ["sync state", "delta token", "skip token", "skiptoken", "deltatoken"]
            .iter()
            .any(|phrase| message.contains(phrase))
    }
}

fn checked_mailbox(mailbox: &str) -> Result<String> {
    let mailbox = mailbox.trim();
    if mailbox.is_empty()
        || mailbox == "."
        || mailbox == ".."
        || mailbox.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return Err(CoreError::Other(
            "the Microsoft Graph mailbox must be a user principal name or object id".into(),
        ));
    }
    Ok(mailbox.to_owned())
}

/// `{graph}/v1.0/users/{mailbox}`, which every request of the mailbox starts
/// with.
pub fn user_url(mailbox: &str) -> String {
    format!(
        "{}/v1.0/users/{}",
        endpoints::graph_base(),
        utf8_percent_encode(mailbox, MAILBOX_SEGMENT)
    )
}

fn probe_url(user_url: &str) -> String {
    format!("{user_url}/mailFolders?$top=1&$select=id")
}

/// An id (or well-known name) as one path segment. Graph ids end in `=` and
/// the like; a segment that is only dots would be read as a path.
pub fn path_segment(id: &str) -> Result<String> {
    if id.is_empty() || id == "." || id == ".." {
        return Err(CoreError::Other("a Microsoft Graph id is missing".into()));
    }
    Ok(utf8_percent_encode(id, SEGMENT).to_string())
}

/// The first page of a folder's change feed. With `since_ms`, only mail
/// received at or after it (Graph's one filter on message delta).
pub fn delta_url(user_url: &str, folder_id: &str, since_ms: Option<i64>) -> Result<String> {
    let mut url = format!(
        "{user_url}/mailFolders/{}/messages/delta?$select={DELTA_SELECT}",
        path_segment(folder_id)?
    );
    if let Some(since_ms) = since_ms {
        let stamp = utc_iso(since_ms)
            .ok_or_else(|| CoreError::Other("the mail history boundary is out of range".into()))?;
        url.push_str("&$filter=");
        url.push_str(&utf8_percent_encode(&format!("receivedDateTime ge {stamp}"), SEGMENT).to_string());
    }
    Ok(url)
}

/// Longest `Message-ID` [`GraphMailApi::find_in_sent`] looks up. RFC 5322
/// keeps them far shorter; the limit keeps a made-up one out of a URL.
const MAX_MESSAGE_ID_LEN: usize = 1024;

/// The lookup of one message of Sent Items by its `Message-ID`. The id is
/// taken with or without its angle brackets and asked for with them, as Graph
/// reports it. It sits in an OData string literal (a quote inside it is
/// doubled) in a filter that is percent-encoded whole, so nothing in it can
/// reach beyond that one query value, the host and path included.
pub fn sent_lookup_url(user_url: &str, internet_message_id: &str) -> Result<String> {
    let given = internet_message_id.trim();
    let unprefixed = given.strip_prefix('<').unwrap_or(given);
    let bare = unprefixed.strip_suffix('>').unwrap_or(unprefixed);
    if bare.is_empty() || given.len() > MAX_MESSAGE_ID_LEN || given.chars().any(char::is_control) {
        return Err(CoreError::Other(
            "the Message-ID to look for is empty, too long or has control characters".into(),
        ));
    }
    let filter = format!("internetMessageId eq '<{}>'", bare.replace('\'', "''"));
    Ok(format!(
        "{user_url}/mailFolders/sentitems/messages?$filter={}&$select=id&$top=1",
        utf8_percent_encode(&filter, SEGMENT)
    ))
}

/// A time as Graph's filters read it: UTC, to the second, with a `Z`. Times
/// before 1970 are read as 1970.
pub fn utc_iso(ms: i64) -> Option<String> {
    chrono::DateTime::from_timestamp_millis(ms.max(0))
        .map(|time| time.format("%Y-%m-%dT%H:%M:%SZ").to_string())
}

fn received_ms(value: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(value)
        .ok()
        .map(|time| time.timestamp_millis())
}

/// A folder of a `mailFolders` or `childFolders` page. `parent` is the folder
/// whose children were listed, `None` for the top level (Graph names the
/// mailbox root as its parent, which has no place here). `well_known` is for
/// the caller to fill in.
pub fn parse_folder(value: &Value, parent: Option<&str>) -> Option<GraphFolder> {
    let id = value.get("id")?.as_str().filter(|id| !id.is_empty())?;
    let count = |name: &str| value.get(name).and_then(Value::as_i64).unwrap_or(0).max(0);
    Some(GraphFolder {
        id: id.to_owned(),
        display_name: value
            .get("displayName")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned(),
        parent_id: parent.map(str::to_owned),
        well_known: None,
        total_items: count("totalItemCount"),
        unread_items: count("unreadItemCount"),
        hidden: value.get("isHidden").and_then(Value::as_bool).unwrap_or(false),
    })
}

/// How many folders `childFolders` would list under this one.
pub fn folder_child_count(value: &Value) -> i64 {
    value.get("childFolderCount").and_then(Value::as_i64).unwrap_or(0)
}

/// A message of a delta page. `folder_id` stands in for a `parentFolderId`
/// the item leaves out.
pub fn parse_message_meta(value: &Value, folder_id: &str) -> Option<GraphMessageMeta> {
    let id = value.get("id")?.as_str().filter(|id| !id.is_empty())?;
    let flag = |name: &str| value.get(name).and_then(Value::as_bool).unwrap_or(false);
    let text = |name: &str| {
        value
            .get(name)
            .and_then(Value::as_str)
            .filter(|text| !text.is_empty())
            .map(str::to_owned)
    };
    Some(GraphMessageMeta {
        id: id.to_owned(),
        change_key: text("changeKey"),
        parent_folder_id: text("parentFolderId").unwrap_or_else(|| folder_id.to_owned()),
        is_read: flag("isRead"),
        flagged: value.pointer("/flag/flagStatus").and_then(Value::as_str) == Some("flagged"),
        is_draft: flag("isDraft"),
        has_attachments: flag("hasAttachments"),
        received_ms: value
            .get("receivedDateTime")
            .and_then(Value::as_str)
            .and_then(received_ms),
        internet_message_id: text("internetMessageId"),
    })
}

/// An item of a delta page: a message that changed, or `@removed`.
pub fn parse_delta_item(value: &Value, folder_id: &str) -> Option<DeltaItem> {
    if value.get("@removed").is_some() {
        let id = value.get("id")?.as_str().filter(|id| !id.is_empty())?;
        return Some(DeltaItem::Removed { id: id.to_owned() });
    }
    parse_message_meta(value, folder_id).map(DeltaItem::Upsert)
}

/// A delta page, with its links checked: they are handed back to
/// [`GraphMailApi::delta_page`] later, carrying the token, so a link that
/// leaves Graph's origin is refused now, before anything keeps it.
pub fn parse_delta_page(page: &Value, folder_id: &str) -> Result<DeltaPage> {
    let items = page
        .get("value")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|item| parse_delta_item(item, folder_id))
        .collect();
    let link = |name: &str| -> Result<Option<String>> {
        match page.get(name).and_then(Value::as_str) {
            Some(link) if endpoints::is_graph_url(link) => Ok(Some(link.to_owned())),
            Some(_) => Err(CoreError::Network(format!(
                "{SERVICE} linked to an address outside its own"
            ))),
            None => Ok(None),
        }
    };
    let next_link = link("@odata.nextLink")?;
    let delta_link = link("@odata.deltaLink")?;
    if next_link.is_none() && delta_link.is_none() {
        return Err(CoreError::Network(format!(
            "{SERVICE} ended a delta page with neither a next nor a delta link"
        )));
    }
    Ok(DeltaPage {
        items,
        next_link,
        delta_link,
    })
}

/// The `@odata.nextLink` of a page, if it is one of Graph's.
fn next_link(page: &Value) -> Result<Option<String>> {
    match page.get("@odata.nextLink").and_then(Value::as_str) {
        Some(link) if endpoints::is_graph_url(link) => Ok(Some(link.to_owned())),
        Some(_) => Err(CoreError::Network(format!(
            "{SERVICE} linked to an address outside its own"
        ))),
        None => Ok(None),
    }
}

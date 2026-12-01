//! Tests of the Graph mail REST client (`flectar_mail_core::graphmail`)
//! against an in-process mock of Graph and its token service.
//!
//! One mock server serves the whole module (the endpoint overrides are
//! process-wide environment variables, set once), on a thread of its own so
//! it outlives any single test's runtime. Tests do not share state: each uses
//! its own mailbox (and, where it counts token requests, its own tenant), and
//! the mock's behaviour is picked by the mailbox in the URL.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use base64::Engine as _;
use flectar_mail_core::accounts::credentials::{CredentialStore, Slot};
use flectar_mail_core::error::{CoreError, LimitKind, Result};
use flectar_mail_core::graphmail::{
    self, DeltaItem, DeltaStart, FailureScope, GraphMailApi, classify_failure, is_delta_expired,
    probe_registration,
};
use flectar_mail_core::net::proxy::Owner;
use flectar_mail_core::oauth::redirect::LoopbackRedirectBroker;
use flectar_mail_core::oauth::tokens::{GraphAppRegistration, TokenProvider};
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

const GOOD_SECRET: &str = "good-secret";
const BAD_SECRET: &str = "bad-secret-do-not-leak";

/* ---------------- the mock ---------------- */

#[derive(Clone, Debug)]
struct Seen {
    method: String,
    /// Path and query exactly as sent, after `/v1.0/users/{mailbox}` for
    /// Graph requests.
    rest: String,
    mailbox: String,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

impl Seen {
    fn bearer(&self) -> String {
        self.headers
            .get("authorization")
            .and_then(|value| value.strip_prefix("Bearer "))
            .unwrap_or_default()
            .to_owned()
    }

    fn json(&self) -> Value {
        serde_json::from_slice(&self.body).unwrap_or(Value::Null)
    }
}

struct Reply {
    status: u16,
    headers: Vec<(&'static str, String)>,
    body: Vec<u8>,
    /// Read the request, then close without answering.
    hang_up: bool,
    /// Send half of the body, wait this long, then send the rest.
    pause: Option<Duration>,
}

impl Reply {
    fn json(status: u16, body: Value) -> Self {
        Self {
            status,
            headers: vec![("Content-Type", "application/json".into())],
            body: body.to_string().into_bytes(),
            hang_up: false,
            pause: None,
        }
    }

    fn empty(status: u16) -> Self {
        Self {
            status,
            headers: Vec::new(),
            body: Vec::new(),
            hang_up: false,
            pause: None,
        }
    }

    fn bytes(body: &[u8]) -> Self {
        Self {
            status: 200,
            headers: vec![("Content-Type", "application/octet-stream".into())],
            body: body.to_vec(),
            hang_up: false,
            pause: None,
        }
    }

    fn pausing(mut self, pause: Duration) -> Self {
        self.pause = Some(pause);
        self
    }

    fn hang_up() -> Self {
        Self {
            hang_up: true,
            ..Self::empty(0)
        }
    }

    fn with(mut self, name: &'static str, value: &str) -> Self {
        self.headers.push((name, value.to_owned()));
        self
    }

    fn error(status: u16, code: &str, message: &str) -> Self {
        Self::json(status, json!({ "error": { "code": code, "message": message } }))
    }
}

struct State {
    base: String,
    graph_requests: Mutex<Vec<Seen>>,
    /// (tenant, form) of every token request.
    token_requests: Mutex<Vec<(String, HashMap<String, String>)>>,
    token_serial: Mutex<HashMap<String, u32>>,
    revoked: Mutex<HashSet<String>>,
    /// Per mailbox: requests being answered now, and the most there were at
    /// once. A request counts from its arrival until the last of its body is
    /// sent.
    in_flight: Mutex<HashMap<String, (usize, usize)>>,
}

impl State {
    fn enter(&self, mailbox: &str) {
        let mut in_flight = self.in_flight.lock().unwrap();
        let (now, most) = in_flight.entry(mailbox.to_owned()).or_default();
        *now += 1;
        *most = (*most).max(*now);
    }

    fn leave(&self, mailbox: &str) {
        if let Some((now, _)) = self.in_flight.lock().unwrap().get_mut(mailbox) {
            *now = now.saturating_sub(1);
        }
    }

    fn most_in_flight(&self, mailbox: &str) -> usize {
        self.in_flight.lock().unwrap().get(mailbox).map_or(0, |(_, most)| *most)
    }

    fn requests(&self, mailbox: &str) -> Vec<Seen> {
        self.graph_requests
            .lock()
            .unwrap()
            .iter()
            .filter(|seen| seen.mailbox == mailbox)
            .cloned()
            .collect()
    }

    fn token_requests(&self, tenant: &str) -> usize {
        self.token_requests
            .lock()
            .unwrap()
            .iter()
            .filter(|(seen, _)| seen == tenant)
            .count()
    }
}

fn state() -> &'static Arc<State> {
    static STATE: OnceLock<Arc<State>> = OnceLock::new();
    STATE.get_or_init(|| {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind the mock");
        listener.set_nonblocking(true).expect("non-blocking mock");
        let base = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
        // Read by the core on each request, and honoured only in debug builds
        // with the first of the three set, so a stray one never redirects a
        // token.
        std::env::set_var("DBX_MAIL_TEST_ENDPOINTS", "1");
        std::env::set_var("DBX_MAIL_GRAPH_BASE", &base);
        std::env::set_var("DBX_MAIL_AUTHORIZE_BASE", &base);
        let state = Arc::new(State {
            base,
            graph_requests: Mutex::default(),
            token_requests: Mutex::default(),
            token_serial: Mutex::default(),
            revoked: Mutex::default(),
            in_flight: Mutex::default(),
        });
        let served = state.clone();
        std::thread::spawn(move || {
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .expect("mock runtime")
                .block_on(serve(listener, served));
        });
        state
    })
}

async fn serve(listener: std::net::TcpListener, state: Arc<State>) {
    let listener = TcpListener::from_std(listener).expect("mock listener");
    loop {
        let Ok((stream, _)) = listener.accept().await else {
            continue;
        };
        let state = state.clone();
        tokio::spawn(async move {
            let _ = handle(stream, state).await;
        });
    }
}

async fn handle(mut stream: TcpStream, state: Arc<State>) -> std::io::Result<()> {
    let request = read_request(&mut stream).await?;
    let (target, method, headers, body) = request;
    let mailbox = target
        .strip_prefix("/v1.0/users/")
        .and_then(|tail| tail.split('/').next())
        .map(percent_decode);
    if let Some(mailbox) = &mailbox {
        state.enter(mailbox);
    }
    let leave = || {
        if let Some(mailbox) = &mailbox {
            state.leave(mailbox);
        }
    };
    let reply = route(&state, &method, &target, headers, body);
    if reply.hang_up {
        leave();
        return Ok(());
    }
    let mut head = format!(
        "HTTP/1.1 {} {}\r\nContent-Length: {}\r\nConnection: close\r\n",
        reply.status,
        reason(reply.status),
        reply.body.len()
    );
    for (name, value) in &reply.headers {
        head.push_str(&format!("{name}: {value}\r\n"));
    }
    head.push_str("\r\n");
    stream.write_all(head.as_bytes()).await?;
    let (first, rest) = match reply.pause {
        Some(_) => reply.body.split_at(reply.body.len() / 2),
        None => (reply.body.as_slice(), &[][..]),
    };
    stream.write_all(first).await?;
    if let Some(pause) = reply.pause {
        stream.flush().await?;
        tokio::time::sleep(pause).await;
    }
    // Counted until its last byte goes out, so a client that has the headers
    // and not yet the body is still being answered.
    leave();
    stream.write_all(rest).await?;
    stream.shutdown().await
}

fn reason(status: u16) -> &'static str {
    match status {
        200 => "OK",
        201 => "Created",
        202 => "Accepted",
        204 => "No Content",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        410 => "Gone",
        429 => "Too Many Requests",
        500 => "Internal Server Error",
        503 => "Service Unavailable",
        504 => "Gateway Timeout",
        _ => "Status",
    }
}

type RawRequest = (String, String, HashMap<String, String>, Vec<u8>);

async fn read_request(stream: &mut TcpStream) -> std::io::Result<RawRequest> {
    let mut buffer = Vec::new();
    let mut chunk = [0_u8; 8192];
    let head_end = loop {
        if let Some(at) = buffer.windows(4).position(|window| window == b"\r\n\r\n") {
            break at;
        }
        let read = stream.read(&mut chunk).await?;
        if read == 0 {
            return Err(std::io::ErrorKind::UnexpectedEof.into());
        }
        buffer.extend_from_slice(&chunk[..read]);
    };
    let head = String::from_utf8_lossy(&buffer[..head_end]).into_owned();
    let mut lines = head.split("\r\n");
    let mut start = lines.next().unwrap_or_default().split(' ');
    let method = start.next().unwrap_or_default().to_owned();
    let target = start.next().unwrap_or_default().to_owned();
    let headers: HashMap<String, String> = lines
        .filter_map(|line| line.split_once(':'))
        .map(|(name, value)| (name.trim().to_ascii_lowercase(), value.trim().to_owned()))
        .collect();
    let length = headers
        .get("content-length")
        .and_then(|value| value.parse::<usize>().ok())
        .unwrap_or(0);
    let mut body = buffer[head_end + 4..].to_vec();
    while body.len() < length {
        let read = stream.read(&mut chunk).await?;
        if read == 0 {
            return Err(std::io::ErrorKind::UnexpectedEof.into());
        }
        body.extend_from_slice(&chunk[..read]);
    }
    body.truncate(length);
    Ok((target, method, headers, body))
}

fn percent_decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        match bytes[at] {
            b'%' if at + 2 < bytes.len() => {
                let hex = std::str::from_utf8(&bytes[at + 1..at + 3]).unwrap_or("zz");
                match u8::from_str_radix(hex, 16) {
                    Ok(byte) => {
                        out.push(byte);
                        at += 3;
                    }
                    Err(_) => {
                        out.push(b'%');
                        at += 1;
                    }
                }
            }
            b'+' => {
                out.push(b' ');
                at += 1;
            }
            byte => {
                out.push(byte);
                at += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn route(
    state: &State,
    method: &str,
    target: &str,
    headers: HashMap<String, String>,
    body: Vec<u8>,
) -> Reply {
    let path = target.split('?').next().unwrap_or_default();
    if let Some(tenant) = path
        .strip_prefix('/')
        .and_then(|path| path.strip_suffix("/oauth2/v2.0/token"))
    {
        return token(state, tenant, &String::from_utf8_lossy(&body));
    }
    let Some(tail) = target.strip_prefix("/v1.0/users/") else {
        return Reply::error(404, "NotFound", "no such endpoint");
    };
    let (mailbox, rest) = match tail.find('/') {
        Some(at) => (percent_decode(&tail[..at]), tail[at..].to_owned()),
        None => (percent_decode(tail), String::new()),
    };
    let seen = Seen {
        method: method.to_owned(),
        rest,
        mailbox: mailbox.clone(),
        headers,
        body,
    };
    state.graph_requests.lock().unwrap().push(seen.clone());

    let bearer = seen.bearer();
    if !bearer.starts_with("tok-") || state.revoked.lock().unwrap().contains(&bearer) {
        return Reply::error(401, "InvalidAuthenticationToken", "Access token validation failure.");
    }
    graph(state, &seen)
}

fn token(state: &State, tenant: &str, form: &str) -> Reply {
    let form: HashMap<String, String> = form
        .split('&')
        .filter_map(|pair| pair.split_once('='))
        .map(|(name, value)| (percent_decode(name), percent_decode(value)))
        .collect();
    let secret = form.get("client_secret").cloned().unwrap_or_default();
    state
        .token_requests
        .lock()
        .unwrap()
        .push((tenant.to_owned(), form));
    if secret != GOOD_SECRET {
        return Reply::json(
            401,
            json!({ "error": "invalid_client", "error_description": "AADSTS7000215: Invalid client secret provided." }),
        );
    }
    let serial = {
        let mut serials = state.token_serial.lock().unwrap();
        let serial = serials.entry(tenant.to_owned()).or_default();
        *serial += 1;
        *serial
    };
    Reply::json(
        200,
        json!({ "token_type": "Bearer", "expires_in": 3600, "access_token": format!("tok-{tenant}-{serial}") }),
    )
}

fn page(items: Vec<Value>) -> Value {
    json!({ "value": items })
}

/// The behaviour of each mailbox the tests use.
fn graph(state: &State, seen: &Seen) -> Reply {
    let base = &state.base;
    let mailbox = seen.mailbox.as_str();
    let (path, query) = seen.rest.split_once('?').unwrap_or((seen.rest.as_str(), ""));
    let own = format!("{base}/v1.0/users/{mailbox}");
    let method = seen.method.as_str();
    match mailbox {
        "probe-ok@example.com" => Reply::json(200, page(vec![json!({ "id": "f1" })])),
        "probe-403@example.com" => Reply::error(403, "ErrorAccessDenied", "Access is denied. Check credentials and try again."),
        "probe-404@example.com" => Reply::error(404, "MailboxNotEnabledForRESTAPI", "The mailbox is either inactive, soft-deleted, or is hosted on-premise."),
        "probe-401@example.com" | "renew-fail@example.com" => Reply::error(
            401,
            "InvalidAuthenticationToken",
            &format!("token {} was refused", seen.bearer()),
        ),
        "renew@example.com" => {
            if state.requests(mailbox).len() == 1 {
                state.revoked.lock().unwrap().insert(seen.bearer());
                return Reply::error(401, "InvalidAuthenticationToken", "Lifetime validation failed, the token is expired.");
            }
            Reply::json(200, page(vec![]))
        }
        "ratelimit@example.com" => Reply::error(429, "TooManyRequests", "Please retry again later.").with("Retry-After", "12"),
        "ratelimit-503@example.com" => Reply::error(503, "serviceNotAvailable", "The service is unavailable."),
        "ratelimit-504@example.com" => Reply::error(504, "GatewayTimeout", "Timed out."),
        "err-500@example.com" => Reply::error(500, "InternalServerError", "Boom."),
        "drop@example.com" => Reply::hang_up(),
        "folders@example.com" => match (path, query) {
            ("/mailFolders", query) if query.contains("$skiptoken=p2") => Reply::json(
                200,
                page(vec![
                    json!({ "id": "sent-id", "displayName": "Sent Items", "childFolderCount": 0 }),
                    json!({ "id": "custom-id", "displayName": "Custom", "childFolderCount": 0, "isHidden": true }),
                ]),
            ),
            ("/mailFolders", _) => Reply::json(
                200,
                json!({
                    "value": [
                        { "id": "AAA=", "displayName": "Inbox", "parentFolderId": "root", "childFolderCount": 1, "totalItemCount": 10, "unreadItemCount": 3, "isHidden": false },
                        { "id": "sent-id", "displayName": "Sent Items", "parentFolderId": "root", "childFolderCount": 0, "totalItemCount": 4, "unreadItemCount": 0, "isHidden": false },
                    ],
                    "@odata.nextLink": format!("{own}/mailFolders?$skiptoken=p2"),
                }),
            ),
            ("/mailFolders/AAA%3D/childFolders", _) => Reply::json(
                200,
                page(vec![json!({ "id": "proj-id", "displayName": "Project", "parentFolderId": "AAA=", "childFolderCount": 1 })]),
            ),
            ("/mailFolders/proj-id/childFolders", _) => Reply::json(
                200,
                page(vec![json!({ "id": "deep-id", "displayName": "Deep", "childFolderCount": 0 })]),
            ),
            ("/mailFolders/inbox", _) => Reply::json(200, json!({ "id": "AAA=" })),
            ("/mailFolders/sentitems", _) => Reply::json(200, json!({ "id": "sent-id" })),
            _ => Reply::error(404, "ErrorItemNotFound", "The specified object was not found in the store."),
        },
        "folders-evil@example.com" => Reply::json(
            200,
            json!({ "value": [], "@odata.nextLink": "https://evil.example/v1.0/users/x/mailFolders?$skiptoken=1" }),
        ),
        "folders-deep@example.com" => {
            let level = |id: &str| {
                let n: u32 = id.trim_start_matches('d').parse().unwrap_or(0);
                json!({ "id": format!("d{}", n + 1), "displayName": format!("Level {}", n + 1), "childFolderCount": 1 })
            };
            if path == "/mailFolders" {
                Reply::json(200, page(vec![level("d0")]))
            } else if let Some(parent) = path
                .strip_prefix("/mailFolders/")
                .and_then(|rest| rest.strip_suffix("/childFolders"))
            {
                Reply::json(200, page(vec![level(parent)]))
            } else {
                Reply::error(404, "ErrorItemNotFound", "not found")
            }
        }
        "delta@example.com" | "delta-nofilter@example.com" => {
            if query.contains("$skiptoken=s2") {
                Reply::json(
                    200,
                    json!({
                        "value": [{
                            "id": "m3", "changeKey": "ck3", "parentFolderId": "F1", "isRead": true,
                            "flag": { "flagStatus": "notFlagged" }, "isDraft": true, "hasAttachments": false,
                            "receivedDateTime": "2024-01-03T10:00:00Z", "internetMessageId": "<m3@x>",
                        }],
                        "@odata.deltaLink": format!("{own}/mailFolders/F1/messages/delta?$deltatoken=d1"),
                    }),
                )
            } else if query.contains("$deltatoken=d1") {
                Reply::json(
                    200,
                    json!({ "value": [], "@odata.deltaLink": format!("{own}/mailFolders/F1/messages/delta?$deltatoken=d2") }),
                )
            } else {
                Reply::json(
                    200,
                    json!({
                        "value": [
                            {
                                "id": "m1", "changeKey": "ck1", "parentFolderId": "F1", "isRead": false,
                                "flag": { "flagStatus": "flagged" }, "isDraft": false, "hasAttachments": true,
                                "receivedDateTime": "2024-01-01T10:00:00Z", "internetMessageId": "<m1@x>",
                            },
                            { "id": "m2", "@removed": { "reason": "deleted" } },
                            { "id": "m4", "isRead": true, "receivedDateTime": "not a time" },
                            { "subject": "no id, skipped" },
                        ],
                        "@odata.nextLink": format!("{own}/mailFolders/F1/messages/delta?$skiptoken=s2"),
                    }),
                )
            }
        }
        "delta-410@example.com" => Reply::error(410, "syncStateNotFound", "The sync state generation is not found."),
        "delta-400@example.com" => Reply::error(400, "BadRequest", "Invalid skip token."),
        "delta-500@example.com" => Reply::error(500, "InternalServerError", "Boom."),
        "delta-nolink@example.com" => Reply::json(200, page(vec![])),
        "delta-evil@example.com" => Reply::json(
            200,
            json!({ "value": [], "@odata.deltaLink": "https://evil.example/v1.0/users/x/messages/delta?$deltatoken=1" }),
        ),
        "raw@example.com" => {
            if path == "/messages/AAMk%3D%2Fx%2By/$value" {
                Reply::bytes(b"Subject: hi\r\n\r\n\xff\xfe binary\r\n")
            } else {
                Reply::error(404, "ErrorItemNotFound", "The specified object was not found in the store.")
            }
        }
        "write@example.com" => match (method, path) {
            ("PATCH", "/messages/m1") => Reply::json(200, json!({ "id": "m1", "body": { "content": "<p>kept out of the way</p>" } })),
            ("POST", "/messages/m1/move") => Reply::json(201, json!({ "id": "m1-new" })),
            ("POST", "/messages/m1/permanentDelete") => Reply::empty(204),
            _ => Reply::error(404, "NotFound", "no such operation"),
        },
        "write-nomove@example.com" => Reply::json(201, json!({})),
        "write-legacy@example.com" | "write-legacy-many@example.com" => match (method, path) {
            ("POST", "/messages/m1/permanentDelete") => Reply::error(404, "NotFound", "Resource not found for the segment 'permanentDelete'."),
            ("DELETE", "/messages/m1") => Reply::empty(204),
            _ => Reply::error(404, "NotFound", "no such operation"),
        },
        "write-gone@example.com" => Reply::error(404, "ErrorItemNotFound", "The specified object was not found in the store."),
        "write-denied@example.com" => Reply::error(403, "ErrorAccessDenied", "Access is denied."),
        "send@example.com" => {
            if method == "POST" && path == "/sendMail" {
                Reply::empty(202)
            } else {
                Reply::error(404, "NotFound", "no such operation")
            }
        }
        "send-500@example.com" => Reply::error(500, "ErrorInternalServerError", "Boom."),
        "send-503@example.com" => Reply::error(503, "serviceNotAvailable", "Unavailable.").with("Retry-After", "3"),
        "send-503-plain@example.com" => Reply::error(503, "serviceNotAvailable", "Unavailable."),
        "send-429@example.com" => Reply::error(429, "ErrorSubmissionQuotaExceeded", "Quota.").with("Retry-After", "7"),
        "send-400@example.com" => Reply::error(400, "ErrorInvalidRecipients", "At least one recipient is not valid."),
        "send-drop@example.com" => Reply::hang_up(),
        // Answers slowly, in two halves, so a request is still being answered
        // after its headers are in.
        "gate@example.com" => Reply::bytes(&[b'x'; 2048]).pausing(Duration::from_millis(150)),
        "find-sent@example.com" => {
            let params: HashMap<&str, String> = query
                .split('&')
                .filter_map(|pair| pair.split_once('='))
                .map(|(name, value)| (name, percent_decode(value)))
                .collect();
            let asked_for_one_id = method == "GET"
                && path == "/mailFolders/sentitems/messages"
                && params.get("$select").map(String::as_str) == Some("id")
                && params.get("$top").map(String::as_str) == Some("1");
            if !asked_for_one_id {
                return Reply::error(400, "BadRequest", "not the lookup of one id in Sent Items");
            }
            match params.get("$filter").map(String::as_str) {
                Some("internetMessageId eq '<found@example.com>'") => Reply::json(200, page(vec![json!({ "id": "sent-1" })])),
                Some("internetMessageId eq '<o''brien@example.com>'") => Reply::json(200, page(vec![json!({ "id": "sent-quote" })])),
                _ => Reply::json(200, page(vec![])),
            }
        }
        "find-sent-404@example.com" => Reply::error(404, "ErrorItemNotFound", "The specified folder could not be found in the store."),
        "find-sent-nomailbox@example.com" => Reply::error(404, "MailboxNotEnabledForRESTAPI", "The mailbox is either inactive, soft-deleted, or is hosted on-premise."),
        "find-sent-403@example.com" => Reply::error(403, "ErrorAccessDenied", "Access is denied."),
        _ => Reply::error(404, "ResourceNotFound", "unscripted mailbox"),
    }
}

/* ---------------- fixtures ---------------- */

#[derive(Default)]
struct MemoryStore(Mutex<HashMap<(i64, Slot), String>>);

impl CredentialStore for MemoryStore {
    fn store(&self, account_id: i64, slot: Slot, secret: &str) -> Result<()> {
        self.0.lock().unwrap().insert((account_id, slot), secret.to_owned());
        Ok(())
    }

    fn load(&self, account_id: i64, slot: Slot) -> Result<String> {
        self.0
            .lock()
            .unwrap()
            .get(&(account_id, slot))
            .cloned()
            .ok_or_else(|| CoreError::Keyring("no such secret".into()))
    }

    fn delete(&self, account_id: i64, slot: Slot) -> Result<()> {
        self.0.lock().unwrap().remove(&(account_id, slot));
        Ok(())
    }

    fn delete_all(&self, account_id: i64) -> Result<()> {
        self.0.lock().unwrap().retain(|(id, _), _| *id != account_id);
        Ok(())
    }
}

fn registration(tenant: &str, secret: &str) -> GraphAppRegistration {
    GraphAppRegistration {
        tenant_id: tenant.into(),
        client_id: "client-1".into(),
        client_secret: secret.into(),
    }
}

async fn api(mailbox: &str, tenant: &str) -> GraphMailApi {
    api_for_account(1, mailbox, tenant).await
}

/// The request gate is shared by account id, so a test of the gate takes an
/// account id of its own.
async fn api_for_account(account_id: i64, mailbox: &str, tenant: &str) -> GraphMailApi {
    state();
    let tokens = TokenProvider::new(
        Arc::new(MemoryStore::default()),
        Arc::new(LoopbackRedirectBroker::default()),
    );
    tokens
        .store_graph_app_registration(account_id, &registration(tenant, GOOD_SECRET))
        .await
        .expect("store the registration");
    GraphMailApi::new(tokens, Owner::App, account_id, mailbox).expect("client")
}

fn own_link(mailbox: &str, tail: &str) -> String {
    format!("{}/v1.0/users/{mailbox}{tail}", state().base)
}

/* ---------------- probe ---------------- */

#[tokio::test]
async fn probe_registration_reads_the_mailbox_with_a_fresh_token() {
    let state = state();
    probe_registration(Owner::App, &registration("tenant-probe-ok", GOOD_SECRET), "probe-ok@example.com")
        .await
        .expect("probe");
    let seen = state.requests("probe-ok@example.com");
    assert_eq!(seen.len(), 1);
    assert_eq!(seen[0].method, "GET");
    assert_eq!(seen[0].rest, "/mailFolders?$top=1&$select=id");
    assert_eq!(seen[0].bearer(), "tok-tenant-probe-ok-1");
    let (_, form) = state
        .token_requests
        .lock()
        .unwrap()
        .iter()
        .find(|(tenant, _)| tenant == "tenant-probe-ok")
        .cloned()
        .expect("a token request");
    assert_eq!(form["grant_type"], "client_credentials");
    assert_eq!(form["scope"], "https://graph.microsoft.com/.default");
}

#[tokio::test]
async fn probe_registration_reports_a_failed_sign_in_without_the_secret() {
    let state = state();
    let error = probe_registration(Owner::App, &registration("tenant-probe-bad", BAD_SECRET), "probe-ok@example.com")
        .await
        .expect_err("sign-in must fail");
    let CoreError::Auth(text) = &error else {
        panic!("expected Auth, got {error:?}");
    };
    assert!(text.contains("sign-in failed"), "{text}");
    assert!(!text.contains(BAD_SECRET), "{text}");
    assert_eq!(state.token_requests("tenant-probe-bad"), 1);
}

#[tokio::test]
async fn probe_registration_names_the_missing_permission() {
    let error = probe_registration(Owner::App, &registration("tenant-probe-403", GOOD_SECRET), "probe-403@example.com")
        .await
        .expect_err("403 must fail");
    let CoreError::Auth(text) = &error else {
        panic!("expected Auth, got {error:?}");
    };
    assert!(text.contains("Mail.Read"), "{text}");
    assert!(text.contains("ApplicationAccessPolicy"), "{text}");
    assert!(text.contains("ErrorAccessDenied"), "{text}");
}

#[tokio::test]
async fn probe_registration_reports_a_missing_mailbox() {
    let error = probe_registration(Owner::App, &registration("tenant-probe-404", GOOD_SECRET), "probe-404@example.com")
        .await
        .expect_err("404 must fail");
    let CoreError::NotFound(text) = &error else {
        panic!("expected NotFound, got {error:?}");
    };
    assert!(text.contains("mailbox"), "{text}");
    assert!(text.contains("MailboxNotEnabledForRESTAPI"), "{text}");
}

#[tokio::test]
async fn probe_registration_refuses_a_rejected_fresh_token_without_echoing_it() {
    let state = state();
    let error = probe_registration(Owner::App, &registration("tenant-probe-401", GOOD_SECRET), "probe-401@example.com")
        .await
        .expect_err("401 must fail");
    let CoreError::Auth(text) = &error else {
        panic!("expected Auth, got {error:?}");
    };
    assert!(!text.contains("tok-"), "the token must not reach the message: {text}");
    // A token that was just issued and refused is not asked for again.
    assert_eq!(state.requests("probe-401@example.com").len(), 1);
    assert_eq!(state.token_requests("tenant-probe-401"), 1);
}

#[tokio::test]
async fn probe_rejects_a_mailbox_that_is_not_a_name() {
    state();
    for mailbox in ["", "  ", "..", "a b@example.com"] {
        assert!(
            probe_registration(Owner::App, &registration("tenant-x", GOOD_SECRET), mailbox)
                .await
                .is_err(),
            "{mailbox:?}"
        );
    }
}

#[tokio::test]
async fn probe_through_the_token_provider() {
    api("probe-ok@example.com", "tenant-probe-api")
        .await
        .probe()
        .await
        .expect("probe");
}

/* ---------------- the token ---------------- */

#[tokio::test]
async fn a_rejected_token_is_replaced_and_the_request_repeated_once() {
    let state = state();
    let api = api("renew@example.com", "tenant-renew").await;
    api.probe().await.expect("second attempt succeeds");
    let seen = state.requests("renew@example.com");
    assert_eq!(seen.len(), 2);
    assert_eq!(seen[0].bearer(), "tok-tenant-renew-1");
    assert_eq!(seen[1].bearer(), "tok-tenant-renew-2");
    assert_eq!(state.token_requests("tenant-renew"), 2);
}

#[tokio::test]
async fn a_token_refused_twice_is_an_auth_error_and_is_not_tried_again() {
    let state = state();
    let api = api("renew-fail@example.com", "tenant-renew-fail").await;
    let error = api.probe().await.expect_err("401 twice");
    let CoreError::Auth(text) = &error else {
        panic!("expected Auth, got {error:?}");
    };
    assert!(!text.contains("tok-"), "{text}");
    assert_eq!(state.requests("renew-fail@example.com").len(), 2);
    assert_eq!(state.token_requests("tenant-renew-fail"), 2);
}

/* ---------------- failures ---------------- */

#[tokio::test]
async fn throttling_carries_the_servers_wait() {
    let error = api("ratelimit@example.com", "tenant-main").await.probe().await.unwrap_err();
    match error {
        CoreError::RateLimited { service, kind, retry_after, .. } => {
            assert_eq!(service, "Microsoft Graph");
            assert_eq!(kind, LimitKind::Requests);
            assert_eq!(retry_after, Some(Duration::from_secs(12)));
        }
        other => panic!("expected RateLimited, got {other:?}"),
    }
    for mailbox in ["ratelimit-503@example.com", "ratelimit-504@example.com"] {
        match api(mailbox, "tenant-main").await.probe().await.unwrap_err() {
            CoreError::RateLimited { retry_after, .. } => assert_eq!(retry_after, None, "{mailbox}"),
            other => panic!("expected RateLimited for {mailbox}, got {other:?}"),
        }
    }
}

#[tokio::test]
async fn server_errors_and_lost_connections_are_network_errors() {
    for mailbox in ["err-500@example.com", "drop@example.com"] {
        let error = api(mailbox, "tenant-main").await.probe().await.unwrap_err();
        assert!(matches!(error, CoreError::Network(_)), "{mailbox}: {error:?}");
    }
}

#[test]
fn classify_failure_maps_statuses() {
    let wait = Some(Duration::from_secs(5));
    let class = |status, code: &str, scope| classify_failure(status, code, "message", wait, scope);
    assert!(matches!(class(401, "InvalidAuthenticationToken", FailureScope::Item), CoreError::Auth(_)));
    // A refusal about one item is that item's alone, in the words the action
    // queue and the send lookup match on; about the mailbox it is a sign-in fault.
    assert!(matches!(
        class(403, "ErrorAccessDenied", FailureScope::Item),
        CoreError::Other(text) if text.starts_with("Microsoft Graph 403: ErrorAccessDenied: message")
    ));
    assert!(matches!(class(403, "ErrorAccessDenied", FailureScope::Mailbox), CoreError::Auth(_)));
    assert!(matches!(class(404, "ErrorItemNotFound", FailureScope::Item), CoreError::NotFound(_)));
    assert!(matches!(class(404, "anything", FailureScope::Mailbox), CoreError::NotFound(_)));
    assert!(matches!(
        class(429, "TooManyRequests", FailureScope::Item),
        CoreError::RateLimited { retry_after, .. } if retry_after == wait
    ));
    assert!(matches!(class(503, "", FailureScope::Item), CoreError::RateLimited { .. }));
    assert!(matches!(class(504, "", FailureScope::Item), CoreError::RateLimited { .. }));
    assert!(matches!(class(500, "", FailureScope::Item), CoreError::Network(_)));
    assert!(matches!(class(502, "", FailureScope::Item), CoreError::Network(_)));
    assert!(matches!(class(400, "BadRequest", FailureScope::Item), CoreError::Other(_)));

    // A 401's own words are left out: they can quote the token.
    let text = classify_failure(401, "InvalidAuthenticationToken", "token tok-secret refused", None, FailureScope::Item).to_string();
    assert!(!text.contains("tok-secret"), "{text}");

    // Which 404s are about the mailbox.
    let item = classify_failure(404, "ErrorItemNotFound", "The specified object was not found", None, FailureScope::Item).to_string();
    assert!(!item.contains("mailbox"), "{item}");
    let mailbox = classify_failure(404, "ErrorInvalidUser", "x", None, FailureScope::Item).to_string();
    assert!(mailbox.contains("mailbox"), "{mailbox}");

    // Expired delta state is told apart, and only on a change feed.
    for (status, code, message) in [
        (410, "", ""),
        (410, "resyncRequired", ""),
        (404, "syncStateNotFound", ""),
        (400, "ErrorInvalidSyncStateData", ""),
        (400, "BadRequest", "The skip token is invalid."),
    ] {
        let error = classify_failure(status, code, message, None, FailureScope::Delta);
        assert!(is_delta_expired(&error), "{status} {code}: {error:?}");
        // Outside a change feed the same answers are ordinary failures.
        assert!(!is_delta_expired(&classify_failure(status, code, message, None, FailureScope::Item)));
    }
    assert!(!is_delta_expired(&classify_failure(404, "ErrorItemNotFound", "", None, FailureScope::Delta)));
    assert!(!is_delta_expired(&classify_failure(500, "", "", None, FailureScope::Delta)));
    assert!(!is_delta_expired(&CoreError::Other("something else".into())));
}

#[test]
fn error_bodies_are_read_without_trusting_them() {
    assert_eq!(
        graphmail::parse_error_body(r#"{"error":{"code":"ErrorAccessDenied","message":"Access\n is   denied."}}"#),
        ("ErrorAccessDenied".to_owned(), "Access is denied.".to_owned())
    );
    assert_eq!(
        graphmail::parse_error_body(r#"{"error":"invalid_client","error_description":"AADSTS7000215"}"#),
        ("invalid_client".to_owned(), "AADSTS7000215".to_owned())
    );
    assert_eq!(graphmail::parse_error_body("<html>not json</html>"), (String::new(), String::new()));
    let long = format!(r#"{{"error":{{"code":"c","message":"{}"}}}}"#, "x".repeat(5000));
    assert!(graphmail::parse_error_body(&long).1.chars().count() <= 201);
}

/* ---------------- folders ---------------- */

#[tokio::test]
async fn list_folders_nests_follows_pages_and_resolves_well_known_names() {
    let state = state();
    let api = api("folders@example.com", "tenant-main").await;
    let folders = api.list_folders().await.expect("folders");
    let ids: Vec<&str> = folders.iter().map(|folder| folder.id.as_str()).collect();
    // Parents before children; the second page's repeat of "sent-id" is one.
    assert_eq!(ids, ["AAA=", "sent-id", "custom-id", "proj-id", "deep-id"]);
    let parents: Vec<Option<&str>> = folders.iter().map(|folder| folder.parent_id.as_deref()).collect();
    assert_eq!(parents, [None, None, None, Some("AAA="), Some("proj-id")]);
    let well_known: Vec<Option<&str>> = folders.iter().map(|folder| folder.well_known.as_deref()).collect();
    assert_eq!(well_known, [Some("inbox"), Some("sentitems"), None, None, None]);
    assert_eq!((folders[0].total_items, folders[0].unread_items), (10, 3));
    assert_eq!(folders[0].display_name, "Inbox");
    assert!(folders[2].hidden && !folders[0].hidden);

    let seen = state.requests("folders@example.com");
    let first = &seen[0];
    assert_eq!(first.method, "GET");
    assert_eq!(
        first.rest,
        "/mailFolders?$top=100&$select=id,displayName,parentFolderId,childFolderCount,totalItemCount,unreadItemCount,isHidden"
    );
    assert_eq!(first.headers["prefer"], "odata.maxpagesize=100");
    // An id is one path segment, `=` and all.
    assert!(seen.iter().any(|request| request.rest.starts_with("/mailFolders/AAA%3D/childFolders?")));
    // All seven names are asked for, and the ones the mailbox lacks are
    // simply not there.
    for name in ["inbox", "sentitems", "drafts", "deleteditems", "junkemail", "archive", "outbox"] {
        assert!(
            seen.iter().any(|request| request.rest == format!("/mailFolders/{name}?$select=id")),
            "{name}"
        );
    }
}

#[tokio::test]
async fn list_folders_refuses_a_page_link_to_another_origin() {
    let state = state();
    let error = api("folders-evil@example.com", "tenant-main")
        .await
        .list_folders()
        .await
        .expect_err("foreign link");
    assert!(matches!(error, CoreError::Network(_)), "{error:?}");
    // Nothing else was asked for, and nothing was sent elsewhere.
    assert_eq!(state.requests("folders-evil@example.com").len(), 1);
}

#[tokio::test]
async fn list_folders_stops_at_the_depth_limit() {
    let folders = api("folders-deep@example.com", "tenant-main")
        .await
        .list_folders()
        .await
        .expect("folders");
    let ids: Vec<&str> = folders.iter().map(|folder| folder.id.as_str()).collect();
    assert_eq!(ids, ["d1", "d2", "d3", "d4", "d5", "d6", "d7", "d8"]);
    assert_eq!(folders[7].parent_id.as_deref(), Some("d7"));
}

/* ---------------- delta ---------------- */

#[tokio::test]
async fn delta_runs_fresh_continues_and_reads_removals() {
    let state = state();
    let api = api("delta@example.com", "tenant-main").await;

    let first = api
        .delta_page("F1", DeltaStart::Fresh { since_ms: Some(1_704_110_400_000) })
        .await
        .expect("first page");
    let seen = state.requests("delta@example.com");
    assert_eq!(
        seen[0].rest,
        "/mailFolders/F1/messages/delta?$select=id,changeKey,parentFolderId,isRead,flag,isDraft,hasAttachments,receivedDateTime,internetMessageId&$filter=receivedDateTime%20ge%202024-01-01T12%3A00%3A00Z"
    );
    assert_eq!(seen[0].headers["prefer"], "odata.maxpagesize=100");

    assert_eq!(first.items.len(), 3, "the item without an id is skipped");
    let DeltaItem::Upsert(m1) = &first.items[0] else {
        panic!("m1 is an upsert: {:?}", first.items[0]);
    };
    assert_eq!(m1.id, "m1");
    assert_eq!(m1.change_key.as_deref(), Some("ck1"));
    assert_eq!(m1.parent_folder_id, "F1");
    assert!(!m1.is_read && m1.flagged && !m1.is_draft && m1.has_attachments);
    assert_eq!(m1.received_ms, Some(1_704_103_200_000));
    assert_eq!(m1.internet_message_id.as_deref(), Some("<m1@x>"));
    assert_eq!(first.items[1], DeltaItem::Removed { id: "m2".into() });
    let DeltaItem::Upsert(m4) = &first.items[2] else {
        panic!("m4 is an upsert: {:?}", first.items[2]);
    };
    // What the item leaves out is read as unset, the folder as its own.
    assert_eq!((m4.parent_folder_id.as_str(), m4.is_read, m4.flagged, m4.received_ms), ("F1", true, false, None));
    assert_eq!(first.delta_link, None);
    let next = first.next_link.expect("more pages follow");

    let second = api.delta_page("F1", DeltaStart::Link(&next)).await.expect("second page");
    let DeltaItem::Upsert(m3) = &second.items[0] else {
        panic!("m3 is an upsert");
    };
    assert!(m3.is_read && m3.is_draft && !m3.flagged && !m3.has_attachments);
    assert_eq!(second.next_link, None);
    let delta = second.delta_link.expect("the round is complete");

    let later = api.delta_page("F1", DeltaStart::Link(&delta)).await.expect("later round");
    assert!(later.items.is_empty());
    assert_eq!(
        later.delta_link.as_deref(),
        Some(own_link("delta@example.com", "/mailFolders/F1/messages/delta?$deltatoken=d2").as_str())
    );
    // A link goes out as it came.
    let seen = state.requests("delta@example.com");
    assert_eq!(seen[1].rest, next.strip_prefix(&own_link("delta@example.com", "")).unwrap());
}

#[tokio::test]
async fn delta_without_a_boundary_has_no_filter() {
    let state = state();
    let api = api("delta-nofilter@example.com", "tenant-main-nofilter").await;
    api.delta_page("F1", DeltaStart::Fresh { since_ms: None }).await.expect("page");
    let seen = state.requests("delta-nofilter@example.com");
    assert_eq!(seen.len(), 1);
    assert!(seen[0].rest.starts_with("/mailFolders/F1/messages/delta?$select="), "{}", seen[0].rest);
    assert!(!seen[0].rest.contains("$filter"), "{}", seen[0].rest);
}

#[tokio::test]
async fn delta_refuses_links_to_other_origins_and_never_calls_them() {
    let state = state();
    let api = api("delta-evil@example.com", "tenant-main").await;
    // A link that is not Graph's is old state, which a fresh round replaces.
    for link in [
        "https://evil.example/v1.0/users/x/mailFolders/F1/messages/delta?$deltatoken=1",
        "http://127.0.0.1:1/v1.0/users/x/messages/delta",
        // Not the origin, however it starts.
        &format!("{}.evil.example/v1.0/x", state.base),
        &format!("{}@evil.example/v1.0/x", state.base),
    ] {
        let error = api.delta_page("F1", DeltaStart::Link(link)).await.expect_err(link);
        assert!(is_delta_expired(&error), "{link}: {error:?}");
    }
    assert!(state.requests("delta-evil@example.com").is_empty());

    // A page that hands out such a link is an error before anything keeps it.
    let error = api
        .delta_page("F1", DeltaStart::Fresh { since_ms: None })
        .await
        .expect_err("foreign deltaLink");
    assert!(matches!(error, CoreError::Network(_)), "{error:?}");
    assert!(!is_delta_expired(&error));
}

#[tokio::test]
async fn delta_expiry_is_told_apart_from_other_failures() {
    for mailbox in ["delta-410@example.com", "delta-400@example.com"] {
        let api = api(mailbox, "tenant-main").await;
        let link = own_link(mailbox, "/mailFolders/F1/messages/delta?$deltatoken=old");
        let error = api.delta_page("F1", DeltaStart::Link(&link)).await.expect_err(mailbox);
        assert!(is_delta_expired(&error), "{mailbox}: {error:?}");
        assert!(error.to_string().contains("expired"), "{error}");
    }
    let error = api("delta-500@example.com", "tenant-main")
        .await
        .delta_page("F1", DeltaStart::Fresh { since_ms: None })
        .await
        .unwrap_err();
    assert!(matches!(error, CoreError::Network(_)) && !is_delta_expired(&error), "{error:?}");
    let error = api("delta-nolink@example.com", "tenant-main")
        .await
        .delta_page("F1", DeltaStart::Fresh { since_ms: None })
        .await
        .unwrap_err();
    assert!(matches!(error, CoreError::Network(_)), "{error:?}");
}

/* ---------------- one message ---------------- */

#[tokio::test]
async fn raw_message_returns_the_bytes_untouched() {
    let state = state();
    let api = api("raw@example.com", "tenant-main").await;
    let bytes = api.raw_message("AAMk=/x+y").await.expect("raw");
    assert_eq!(bytes, b"Subject: hi\r\n\r\n\xff\xfe binary\r\n");
    assert_eq!(state.requests("raw@example.com")[0].rest, "/messages/AAMk%3D%2Fx%2By/$value");
    assert!(matches!(api.raw_message("missing").await, Err(CoreError::NotFound(_))));
    assert!(api.raw_message("").await.is_err());
}

#[tokio::test]
async fn message_actions_send_the_documented_requests() {
    let state = state();
    let api = api("write@example.com", "tenant-main").await;
    api.set_read("m1", true).await.expect("read");
    api.set_read("m1", false).await.expect("unread");
    api.set_flagged("m1", true).await.expect("flag");
    api.set_flagged("m1", false).await.expect("unflag");
    let moved = api.move_message("m1", "dest/1=").await.expect("move");
    assert_eq!(moved, "m1-new");
    api.delete_message("m1").await.expect("delete");

    let seen = state.requests("write@example.com");
    let calls: Vec<(String, String)> = seen
        .iter()
        .map(|request| (request.method.clone(), request.rest.clone()))
        .collect();
    assert_eq!(
        calls,
        [
            ("PATCH", "/messages/m1"),
            ("PATCH", "/messages/m1"),
            ("PATCH", "/messages/m1"),
            ("PATCH", "/messages/m1"),
            ("POST", "/messages/m1/move"),
            ("POST", "/messages/m1/permanentDelete"),
        ]
        .map(|(method, rest)| (method.to_owned(), rest.to_owned()))
    );
    assert_eq!(seen[0].json(), json!({ "isRead": true }));
    assert_eq!(seen[1].json(), json!({ "isRead": false }));
    assert_eq!(seen[2].json(), json!({ "flag": { "flagStatus": "flagged" } }));
    assert_eq!(seen[3].json(), json!({ "flag": { "flagStatus": "notFlagged" } }));
    assert_eq!(seen[4].json(), json!({ "destinationId": "dest/1=" }));
    assert!(seen[0].headers["content-type"].starts_with("application/json"));
}

#[tokio::test]
async fn a_move_without_a_new_id_is_an_error() {
    let error = api("write-nomove@example.com", "tenant-main")
        .await
        .move_message("m1", "d")
        .await
        .unwrap_err();
    assert!(matches!(error, CoreError::Network(_)), "{error:?}");
}

#[tokio::test]
async fn delete_falls_back_to_a_plain_delete_when_there_is_no_permanent_one() {
    let state = state();
    api("write-legacy@example.com", "tenant-main")
        .await
        .delete_message("m1")
        .await
        .expect("delete");
    let calls: Vec<(String, String)> = state
        .requests("write-legacy@example.com")
        .into_iter()
        .map(|request| (request.method, request.rest))
        .collect();
    assert_eq!(
        calls,
        [
            ("POST".to_owned(), "/messages/m1/permanentDelete".to_owned()),
            ("DELETE".to_owned(), "/messages/m1".to_owned()),
        ]
    );
}

#[tokio::test]
async fn delete_reports_a_missing_message_and_does_not_work_around_a_denial() {
    let state = state();
    let error = api("write-gone@example.com", "tenant-main").await.delete_message("m1").await.unwrap_err();
    assert!(matches!(error, CoreError::NotFound(_)), "{error:?}");
    let error = api("write-denied@example.com", "tenant-main").await.delete_message("m1").await.unwrap_err();
    assert!(matches!(&error, CoreError::Other(text) if text.starts_with("Microsoft Graph 403:")), "{error:?}");
    // A permission that is missing is not met by the weaker call.
    assert_eq!(state.requests("write-denied@example.com").len(), 1);
}

/* ---------------- send ---------------- */

#[tokio::test]
async fn send_mime_posts_the_message_as_base64_text() {
    let state = state();
    let mime: Vec<u8> = b"From: a@example.com\r\nTo: b@example.com\r\nSubject: =?utf-8?B?5L2g5aW9?=\r\n\r\nbody \xff\xfe\r\n".to_vec();
    api("send@example.com", "tenant-main").await.send_mime(&mime).await.expect("send");
    let seen = state.requests("send@example.com");
    assert_eq!(seen.len(), 1);
    assert_eq!((seen[0].method.as_str(), seen[0].rest.as_str()), ("POST", "/sendMail"));
    assert_eq!(seen[0].headers["content-type"], "text/plain");
    let body = String::from_utf8(seen[0].body.clone()).expect("the body is text");
    assert!(body.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '/' | '=')), "{body}");
    assert_eq!(base64::engine::general_purpose::STANDARD.decode(&body).unwrap(), mime);
    assert!(api("send@example.com", "tenant-main").await.send_mime(b"").await.is_err());
}

#[tokio::test]
async fn a_send_that_may_have_got_through_is_uncertain_and_never_repeated() {
    let state = state();
    for mailbox in ["send-500@example.com", "send-503-plain@example.com", "send-drop@example.com"] {
        let error = api(mailbox, "tenant-main").await.send_mime(b"Subject: x\r\n\r\ny").await.unwrap_err();
        assert!(matches!(error, CoreError::SendUncertain(_)), "{mailbox}: {error:?}");
        assert_eq!(state.requests(mailbox).len(), 1, "{mailbox} was repeated");
    }
}

#[tokio::test]
async fn a_send_the_server_refused_says_so() {
    let state = state();
    let error = api("send-429@example.com", "tenant-main").await.send_mime(b"Subject: x\r\n\r\ny").await.unwrap_err();
    assert!(
        matches!(&error, CoreError::RateLimited { retry_after, .. } if *retry_after == Some(Duration::from_secs(7))),
        "{error:?}"
    );
    let error = api("send-503@example.com", "tenant-main").await.send_mime(b"Subject: x\r\n\r\ny").await.unwrap_err();
    assert!(
        matches!(&error, CoreError::RateLimited { retry_after, .. } if *retry_after == Some(Duration::from_secs(3))),
        "{error:?}"
    );
    let error = api("send-400@example.com", "tenant-main").await.send_mime(b"Subject: x\r\n\r\ny").await.unwrap_err();
    assert!(matches!(error, CoreError::Other(_)), "{error:?}");
    for mailbox in ["send-429@example.com", "send-503@example.com", "send-400@example.com"] {
        assert_eq!(state.requests(mailbox).len(), 1, "{mailbox}");
    }
}

/* ---------------- pure helpers ---------------- */

#[test]
fn times_ids_and_mailboxes_are_written_for_a_url() {
    state();
    assert_eq!(graphmail::utc_iso(1_704_110_400_000).as_deref(), Some("2024-01-01T12:00:00Z"));
    assert_eq!(graphmail::utc_iso(1_704_110_400_999).as_deref(), Some("2024-01-01T12:00:00Z"));
    assert_eq!(graphmail::utc_iso(-5).as_deref(), Some("1970-01-01T00:00:00Z"));

    assert_eq!(graphmail::path_segment("AAMk=/x+y").unwrap(), "AAMk%3D%2Fx%2By");
    assert_eq!(graphmail::path_segment("a-b_c.d~e").unwrap(), "a-b_c.d~e");
    assert!(graphmail::path_segment("").is_err());
    assert!(graphmail::path_segment("..").is_err());

    let base = &state().base;
    assert_eq!(graphmail::user_url("user@example.com"), format!("{base}/v1.0/users/user@example.com"));
    assert_eq!(graphmail::user_url("a b/c?d"), format!("{base}/v1.0/users/a%20b%2Fc%3Fd"));

    let url = graphmail::delta_url("https://h/v1.0/users/u", "F=1", Some(1_704_110_400_000)).unwrap();
    assert!(url.starts_with("https://h/v1.0/users/u/mailFolders/F%3D1/messages/delta?$select=id,"), "{url}");
    assert!(url.ends_with("&$filter=receivedDateTime%20ge%202024-01-01T12%3A00%3A00Z"), "{url}");

    for mailbox in ["", "..", "a b@example.com", "a\u{0}b"] {
        let tokens = TokenProvider::new(Arc::new(MemoryStore::default()), Arc::new(LoopbackRedirectBroker::default()));
        assert!(GraphMailApi::new(tokens, Owner::App, 1, mailbox).is_err(), "{mailbox:?}");
    }
}

#[test]
fn folders_and_messages_are_read_from_json() {
    let folder = graphmail::parse_folder(
        &json!({ "id": "F", "displayName": "Inbox", "totalItemCount": 7, "unreadItemCount": -2, "isHidden": true, "childFolderCount": 2 }),
        Some("P"),
    )
    .unwrap();
    assert_eq!(
        (folder.id.as_str(), folder.display_name.as_str(), folder.parent_id.as_deref(), folder.total_items, folder.unread_items, folder.hidden),
        ("F", "Inbox", Some("P"), 7, 0, true)
    );
    assert_eq!(folder.well_known, None);
    assert_eq!(graphmail::folder_child_count(&json!({ "childFolderCount": 2 })), 2);
    assert_eq!(graphmail::folder_child_count(&json!({})), 0);
    assert!(graphmail::parse_folder(&json!({ "displayName": "no id" }), None).is_none());
    assert!(graphmail::parse_folder(&json!({ "id": "" }), None).is_none());

    assert_eq!(
        graphmail::parse_delta_item(&json!({ "id": "x", "@removed": { "reason": "changed" } }), "F"),
        Some(DeltaItem::Removed { id: "x".into() })
    );
    assert!(graphmail::parse_delta_item(&json!({ "@removed": {} }), "F").is_none());
    let Some(DeltaItem::Upsert(meta)) = graphmail::parse_delta_item(
        &json!({ "id": "x", "flag": { "flagStatus": "complete" }, "receivedDateTime": "2024-01-01T10:00:00+02:00" }),
        "F",
    ) else {
        panic!("an upsert");
    };
    // Only "flagged" is flagged; a time with an offset is the same instant.
    assert!(!meta.flagged);
    assert_eq!(meta.received_ms, Some(1_704_096_000_000));
    assert_eq!(meta.parent_folder_id, "F");
}

/* ---------------- the request gate ---------------- */

#[tokio::test]
async fn the_gate_is_held_until_the_body_has_been_read() {
    let state = state();
    let api = api_for_account(7001, "gate@example.com", "tenant-gate").await;
    let reads = (0..9).map(|n| {
        let api = api.clone();
        tokio::spawn(async move { api.raw_message(&format!("m{n}")).await })
    });
    for read in futures_util::future::join_all(reads).await {
        assert_eq!(read.expect("task").expect("read").len(), 2048);
    }
    // Three at a time is the mailbox's allowance. That requests did overlap
    // at all shows that the count could have been higher.
    let most = state.most_in_flight("gate@example.com");
    assert!((2..=3).contains(&most), "{most} requests were being answered at once");
}

#[tokio::test]
async fn a_delete_that_falls_back_never_holds_two_slots() {
    let state = state();
    let api = api_for_account(7002, "write-legacy-many@example.com", "tenant-main").await;
    let deletes = (0..9).map(|_| {
        let api = api.clone();
        tokio::spawn(async move { api.delete_message("m1").await })
    });
    // More deletes than slots: if each kept its slot for the second request,
    // the first three would wait on each other for good.
    let done = tokio::time::timeout(Duration::from_secs(20), futures_util::future::join_all(deletes))
        .await
        .expect("the deletes finished");
    for delete in done {
        delete.expect("task").expect("delete");
    }
    assert_eq!(state.requests("write-legacy-many@example.com").len(), 18);
}

/* ---------------- Sent Items lookup ---------------- */

#[tokio::test]
async fn find_in_sent_looks_up_one_message_id_in_sentitems() {
    let state = state();
    let api = api("find-sent@example.com", "tenant-main").await;
    // Found, whether the id comes with its angle brackets or without.
    for given in ["<found@example.com>", "found@example.com", "  <found@example.com> "] {
        assert_eq!(api.find_in_sent(given).await.expect(given).as_deref(), Some("sent-1"), "{given}");
    }
    assert_eq!(api.find_in_sent("<missing@example.com>").await.expect("missing"), None);
    // A quote in the id is doubled in the literal.
    assert_eq!(
        api.find_in_sent("<o'brien@example.com>").await.expect("quote").as_deref(),
        Some("sent-quote")
    );
    // An id that is a URL is only ever text in the filter.
    assert_eq!(api.find_in_sent("<https://evil.example/x@y>").await.expect("url"), None);

    let seen = state.requests("find-sent@example.com");
    assert_eq!(seen.len(), 6, "one request each");
    assert_eq!((seen[0].method.as_str(), seen[0].headers.contains_key("prefer")), ("GET", false));
    assert_eq!(
        seen[0].rest,
        "/mailFolders/sentitems/messages?$filter=internetMessageId%20eq%20%27%3Cfound%40example.com%3E%27&$select=id&$top=1"
    );
    assert_eq!(seen[0].rest, seen[1].rest);
    assert_eq!(seen[0].rest, seen[2].rest);
    assert!(seen[4].rest.contains("%27%3Co%27%27brien%40example.com%3E%27"), "{}", seen[4].rest);
    assert!(!seen[5].rest.contains("evil.example/"), "{}", seen[5].rest);
}

#[tokio::test]
async fn find_in_sent_is_none_without_a_sent_folder_and_an_error_for_the_rest() {
    let found = api("find-sent-404@example.com", "tenant-main").await.find_in_sent("<a@b>").await;
    assert!(matches!(found, Ok(None)), "{found:?}");

    // A mailbox that is not there is not the same as a folder that is not.
    let error = api("find-sent-nomailbox@example.com", "tenant-main")
        .await
        .find_in_sent("<a@b>")
        .await
        .unwrap_err();
    assert!(matches!(&error, CoreError::NotFound(text) if text.contains("mailbox")), "{error:?}");

    let error = api("find-sent-403@example.com", "tenant-main").await.find_in_sent("<a@b>").await.unwrap_err();
    assert!(
        matches!(&error, CoreError::Other(text) if text.starts_with("Microsoft Graph 403:")),
        "{error:?}"
    );

    let error = api("err-500@example.com", "tenant-main").await.find_in_sent("<a@b>").await.unwrap_err();
    assert!(matches!(error, CoreError::Network(_)), "{error:?}");
}

#[test]
fn sent_lookup_url_keeps_any_id_inside_one_query_value() {
    let user = graphmail::user_url("u@example.com");
    let head = format!("{user}/mailFolders/sentitems/messages?$filter=");
    let tail = "&$select=id&$top=1";
    for id in [
        "<plain@example.com>",
        "https://evil.example/",
        "x' or 1 eq 1 or 'y",
        "x&$select=body",
        "x#fragment",
        "x/../../../me",
        "a b?c=d",
        "\u{e9}\u{2603}@example.com",
    ] {
        let url = graphmail::sent_lookup_url(&user, id).expect(id);
        assert!(url.starts_with(&head) && url.ends_with(tail), "{id}: {url}");
        // What lies between is percent-encoded text and nothing that could
        // end the value, the query or the path.
        let value = &url[head.len()..url.len() - tail.len()];
        assert!(
            value.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '%' | '.' | '_' | '~' | '-')),
            "{id}: {value}"
        );
        assert_eq!(url.matches('?').count(), 1, "{url}");
        assert_eq!(url.matches('&').count(), 2, "{url}");
        assert!(!url.contains('#'), "{url}");
    }

    // The literal, once decoded: bracketed, quotes doubled.
    let url = graphmail::sent_lookup_url(&user, "x' or 1 eq 1 or 'y").unwrap();
    let value = &url[head.len()..url.len() - tail.len()];
    assert_eq!(percent_decode(value), "internetMessageId eq '<x'' or 1 eq 1 or ''y>'");
    assert_eq!(
        graphmail::sent_lookup_url(&user, "a@b").unwrap(),
        graphmail::sent_lookup_url(&user, "<a@b>").unwrap()
    );
    assert_eq!(
        graphmail::sent_lookup_url(&user, " <a@b>\t".trim_end_matches('\t')).unwrap(),
        graphmail::sent_lookup_url(&user, "<a@b>").unwrap()
    );

    for id in ["", "  ", "<>", "a\nb", "a\u{0}b", "a\tb", "a\u{7f}b", &"a".repeat(1025)] {
        assert!(graphmail::sent_lookup_url(&user, id).is_err(), "{:?}", id.chars().take(12).collect::<String>());
    }
    assert!(graphmail::sent_lookup_url(&user, &"a".repeat(1024)).is_ok());
    assert!(graphmail::sent_lookup_url(&user, &format!("<{}>", "a".repeat(1022))).is_ok());
}

//! Where Graph mail and its token service live. Release builds only ever
//! talk to Microsoft's fixed endpoints; a debug build may point them at a
//! mock server, but only when `DBX_MAIL_TEST_ENDPOINTS=1` is set as well,
//! so a stray variable never redirects a token.

/// Token service origin, before `/{tenant}/oauth2/v2.0/token`.
pub(crate) fn authority_base() -> String {
    #[cfg(debug_assertions)]
    if let Some(value) = test_override("DBX_MAIL_AUTHORIZE_BASE") {
        return value;
    }
    "https://login.microsoftonline.com".to_owned()
}

/// Graph origin, before `/v1.0/...`.
pub(crate) fn graph_base() -> String {
    #[cfg(debug_assertions)]
    if let Some(value) = test_override("DBX_MAIL_GRAPH_BASE") {
        return value;
    }
    "https://graph.microsoft.com".to_owned()
}

#[cfg(debug_assertions)]
fn test_override(name: &str) -> Option<String> {
    if std::env::var("DBX_MAIL_TEST_ENDPOINTS").ok().as_deref() != Some("1") {
        return None;
    }
    let value = std::env::var(name).ok()?;
    let value = value.trim().trim_end_matches('/');
    (!value.is_empty()).then(|| value.to_owned())
}

/// Whether `url` is one this module's endpoints can have produced: Graph
/// follows pages with absolute URLs, which must never leave the origin the
/// token is meant for.
pub(crate) fn is_graph_url(url: &str) -> bool {
    let base = graph_base();
    url == base || url.starts_with(&format!("{base}/"))
}

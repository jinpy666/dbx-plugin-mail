//! Changing a Graph mailbox's folder tree: a folder made, renamed, or
//! deleted for good.

use super::{FailureScope, GraphMailApi, SERVICE, path_segment};
use crate::error::{CoreError, Result};
use reqwest::Method;
use serde_json::{Value, json};

/// Graph refuses a display name longer than this.
const MAX_NAME_CHARS: usize = 255;
/// Graph keeps one folder per name among siblings and refuses a second.
#[cfg(test)]
const DUPLICATE_NAME_CODE: &str = "ErrorDuplicateDisplayName";

/// The name a folder is made or renamed with, checked before any request:
/// Graph's display names are one leaf, never a path.
fn checked_name(name: &str) -> Result<&str> {
    let name = name.trim();
    if name.is_empty() {
        return Err(CoreError::Other("folder name cannot be empty".into()));
    }
    if name.chars().count() > MAX_NAME_CHARS {
        return Err(CoreError::Other(format!(
            "folder name cannot be longer than {MAX_NAME_CHARS} characters"
        )));
    }
    if name.contains('/') {
        return Err(CoreError::Other(
            "folder names cannot contain the hierarchy separator \"/\"".into(),
        ));
    }
    if name.chars().any(char::is_control) {
        return Err(CoreError::Other(
            "folder name cannot contain control characters".into(),
        ));
    }
    Ok(name)
}

/// The id of a folder a request addresses, checked before it is put in a url.
fn checked_id(id: &str) -> Result<&str> {
    let id = id.trim();
    if id.is_empty() {
        return Err(CoreError::Other(
            "a Microsoft Graph folder id is missing".into(),
        ));
    }
    Ok(id)
}

/// The body of a folder's creation: its name, and the folder it goes inside
/// unless it is top level.
fn create_body(name: &str, parent_id: Option<&str>) -> Value {
    match parent_id {
        Some(parent_id) => json!({ "displayName": name, "parentFolderId": parent_id }),
        None => json!({ "displayName": name }),
    }
}

/// The body of a folder's rename.
fn rename_body(name: &str) -> Value {
    json!({ "displayName": name })
}

fn folder_url(api: &GraphMailApi, id: &str) -> Result<String> {
    Ok(format!("{}/mailFolders/{}", api.user_url(), path_segment(id)?))
}

/// Creates a folder named `name` under `parent_id` (top level when `None`)
/// and returns the id Graph gave it.
pub(crate) async fn create(
    api: &GraphMailApi,
    name: &str,
    parent_id: Option<&str>,
) -> Result<String> {
    let name = checked_name(name)?;
    let parent_id = parent_id.map(checked_id).transpose()?;
    let created = api
        .send_json(
            Method::POST,
            api.url("mailFolders"),
            create_body(name, parent_id),
            FailureScope::Item,
        )
        .await?;
    created
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| CoreError::Network(format!("{SERVICE} did not name the created folder")))
}

/// Renames the folder `id` to `name`.
pub(crate) async fn rename(api: &GraphMailApi, id: &str, name: &str) -> Result<()> {
    let name = checked_name(name)?;
    let url = folder_url(api, checked_id(id)?)?;
    api.send_json(Method::PATCH, url, rename_body(name), FailureScope::Item)
        .await
        .map(|_| ())
}

/// Deletes the folder `id` and the mail in it for good.
pub(crate) async fn delete(api: &GraphMailApi, id: &str) -> Result<()> {
    let url = folder_url(api, checked_id(id)?)?;
    api.send_bare(Method::DELETE, url, FailureScope::Item)
        .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn graph_folder_create_body_top_level_has_no_parent() {
        assert_eq!(
            create_body("Projects", None),
            json!({ "displayName": "Projects" })
        );
    }

    #[test]
    fn graph_folder_create_body_nested_names_the_parent() {
        assert_eq!(
            create_body("2026", Some("AAMkADparent=")),
            json!({ "displayName": "2026", "parentFolderId": "AAMkADparent=" })
        );
    }

    #[test]
    fn graph_folder_rename_body_is_the_display_name() {
        assert_eq!(rename_body("Archive"), json!({ "displayName": "Archive" }));
    }

    #[test]
    fn graph_folder_names_are_checked_before_a_request() {
        assert_eq!(checked_name("  Projects  ").unwrap(), "Projects");
        assert!(matches!(
            checked_name("   "),
            Err(CoreError::Other(message)) if message.contains("empty")
        ));
        assert!(matches!(
            checked_name(&"x".repeat(MAX_NAME_CHARS + 1)),
            Err(CoreError::Other(message)) if message.contains("255")
        ));
        assert_eq!(
            checked_name(&"x".repeat(MAX_NAME_CHARS)).unwrap().len(),
            MAX_NAME_CHARS
        );
        assert!(matches!(
            checked_name("Archive/2026"),
            Err(CoreError::Other(message)) if message.contains("separator")
        ));
        assert!(matches!(
            checked_name("bad\u{7}name"),
            Err(CoreError::Other(message)) if message.contains("control")
        ));
    }

    #[test]
    fn graph_folder_ids_are_checked_before_a_request() {
        assert_eq!(checked_id(" AAMkAD= ").unwrap(), "AAMkAD=");
        assert!(matches!(
            checked_id("   "),
            Err(CoreError::Other(message)) if message.contains("missing")
        ));
        assert!(path_segment(".").is_err());
    }

    #[test]
    fn graph_folder_rename_or_delete_of_a_missing_folder_is_not_found() {
        // What a 404 from `PATCH`/`DELETE .../mailFolders/{id}` becomes;
        // a missing folder is not a temporary failure to retry.
        let error = crate::graphmail::classify_failure(
            404,
            "ErrorItemNotFound",
            "The specified object was not found in the store.",
            None,
            FailureScope::Item,
        );
        assert!(matches!(error, CoreError::NotFound(_)), "{error:?}");
    }

    #[test]
    fn graph_folder_duplicate_name_is_other_with_graphs_code() {
        let error = crate::graphmail::classify_failure(
            409,
            DUPLICATE_NAME_CODE,
            "A folder with the specified display name already exists.",
            None,
            FailureScope::Item,
        );
        match error {
            CoreError::Other(message) => {
                assert!(message.contains(DUPLICATE_NAME_CODE), "{message}");
            }
            other => panic!("expected CoreError::Other, got {other:?}"),
        }
    }
}

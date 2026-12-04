//! flectar 模式的 `settings/get|set`。
//!
//! v1 前端只认 `model::Settings` 的十一个键；core 的 `Settings` 是超集，所以
//! 两端都用 [`super::convert::settings`] / [`apply_patch`] 这一对映射，避免
//! bootstrap 与单独读写设置时出现两套语义。
//!
//! 外观扩容键（W4-C）：`themePreset`/`customTheme`/`interfaceTextSize` 在
//! core 有对应字段，但 `model::Settings` 是并行波次的共享结构体，不能随加；
//! 因此 `view` 直接返回 JSON 形状，把这三个键在 JSON 层补上（bootstrap 的
//! `settings` 一并生效）。core 的 `InterfaceTextSize` 五档收敛为 v1 的
//! 三档（small/medium/large），larger/largest 读回时落到 large。
//!
//! v1 独有、core 没有等价项的键：
//! - `pageSize` 是纯界面偏好（v1 分页的每页条数），持久化在
//!   [`super::prefs`]，读写都与 core 设置合并；
//! - `syncScope`/`initialLimit`/`layout` 只对 legacy 引擎有意义，默认引擎
//!   忽略并回默认值（同步范围与回填策略由 core 按账户管理）。
//!
//! W6 扩容键：`networkProxy`（mode + manual 形状，来自 core
//! `network_settings`）与只读的 `networkProxyPasswordSaved`。写入走
//! core 的独立代理 API（`set_network_settings`），顶层可选参数
//! `proxyPassword` 控制手动代理密码（缺省保留 / 空串清除 / 非空覆盖）。

use std::sync::Arc;

use flectar_mail_core::models::{
    Corners, CustomTheme, InterfaceTextSize, ListDensity, MarkRead, MessageView,
};
use flectar_mail_core::net::proxy::{ProxyMode, ProxySettings};
use flectar_mail_core::ProxyPassword;
use serde_json::{json, Value};

use super::convert;
use super::prefs;
use super::EngineHandle;
use crate::{App, RpcError, RpcResult};

fn core_error(context: &str, error: flectar_mail_core::error::CoreError) -> RpcError {
    RpcError::internal(format!("{context}：{error}"))
}

/// core `Settings` + 网络代理 → v1 `Settings`，再合并插件侧界面偏好。
///
/// 返回 JSON 而不是 `model::Settings`：外观扩容键（themePreset/customTheme/
/// interfaceTextSize）与 W6 的网络代理键（networkProxy，core 的
/// `NetworkSettings.proxy` 独立于全局 Settings 存储）直接补在 JSON 层，
/// `model::Settings` 保持不动。
pub fn view(
    plugin_data_dir: &std::path::Path,
    settings: &flectar_mail_core::models::Settings,
    network: &flectar_mail_core::NetworkSettings,
) -> Value {
    let mut mapped = serde_json::to_value(convert::settings(settings)).unwrap_or_else(|_| json!({}));
    if let Some(object) = mapped.as_object_mut() {
        object.insert(
            "pageSize".into(),
            json!(prefs::load(plugin_data_dir).page_size),
        );
        object.insert("themePreset".into(), json!(settings.theme_preset));
        object.insert("customTheme".into(), custom_theme_view(&settings.custom_theme));
        object.insert(
            "interfaceTextSize".into(),
            json!(interface_text_size_v1(settings.interface_text_size)),
        );
        // 上游 #544：消息默认显示方式、纯文本等宽字体、界面圆角。
        object.insert("messageView".into(), json!(settings.message_view.as_str()));
        object.insert(
            "plainTextFixedWidth".into(),
            json!(settings.plain_text_fixed_width),
        );
        object.insert("corners".into(), json!(settings.corners.as_str()));
        // W6：应用级网络代理（与 core 设置页的 Network 页同源）。
        object.insert(
            "networkProxy".into(),
            serde_json::to_value(&network.proxy).unwrap_or_else(|_| json!({})),
        );
        object.insert(
            "networkProxyPasswordSaved".into(),
            json!(network.password_saved),
        );
    }
    mapped
}

/// core `InterfaceTextSize` 五档 → v1 三档；larger/largest 收敛到 large。
fn interface_text_size_v1(size: InterfaceTextSize) -> &'static str {
    match size {
        InterfaceTextSize::Smaller => "small",
        InterfaceTextSize::Default => "medium",
        InterfaceTextSize::Large | InterfaceTextSize::Larger | InterfaceTextSize::Largest => "large",
    }
}

/// v1 三档 → core `InterfaceTextSize`；非法值返回 None（保留原档位）。
fn interface_text_size_from_v1(value: &str) -> Option<InterfaceTextSize> {
    match value {
        "small" => Some(InterfaceTextSize::Smaller),
        "medium" => Some(InterfaceTextSize::Default),
        "large" => Some(InterfaceTextSize::Large),
        _ => None,
    }
}

/// core `CustomTheme`（十个扁平字段）→ v1 `{ light: {5 色}, dark: {5 色} }`。
fn custom_theme_view(theme: &CustomTheme) -> Value {
    fn slot(color: &str) -> Value {
        json!(color)
    }
    json!({
        "light": {
            "primary": slot(&theme.light_primary),
            "pageBackground": slot(&theme.light_page_background),
            "surface": slot(&theme.light_surface),
            "text": slot(&theme.light_text),
            "border": slot(&theme.light_border),
        },
        "dark": {
            "primary": slot(&theme.dark_primary),
            "pageBackground": slot(&theme.dark_page_background),
            "surface": slot(&theme.dark_surface),
            "text": slot(&theme.dark_text),
            "border": slot(&theme.dark_border),
        }
    })
}

/// 合法 hex 颜色：`#RGB` / `#RRGGBB`。
fn is_hex_color(value: &str) -> bool {
    let Some(body) = value.strip_prefix('#') else {
        return false;
    };
    (body.len() == 3 || body.len() == 6) && body.chars().all(|c| c.is_ascii_hexdigit())
}

/// v1 `customTheme` → core 的十个扁平字段。只覆盖传入的颜色槽；非法色值
/// 忽略（保留原值），与 [`apply_patch`] 的「不认识就不改」一致。
fn apply_custom_theme(theme: &mut CustomTheme, value: &Value) {
    fn slot(target: &mut String, source: Option<&Value>) {
        if let Some(color) = source.and_then(Value::as_str) {
            if is_hex_color(color) {
                *target = color.to_string();
            }
        }
    }
    if let Some(light) = value.get("light") {
        slot(&mut theme.light_primary, light.get("primary"));
        slot(&mut theme.light_page_background, light.get("pageBackground"));
        slot(&mut theme.light_surface, light.get("surface"));
        slot(&mut theme.light_text, light.get("text"));
        slot(&mut theme.light_border, light.get("border"));
    }
    if let Some(dark) = value.get("dark") {
        slot(&mut theme.dark_primary, dark.get("primary"));
        slot(&mut theme.dark_page_background, dark.get("pageBackground"));
        slot(&mut theme.dark_surface, dark.get("surface"));
        slot(&mut theme.dark_text, dark.get("text"));
        slot(&mut theme.dark_border, dark.get("border"));
    }
}

/// v1 `Settings` 补丁 → core `Settings`。只覆盖前端实际会写的键；非法枚举
/// 值忽略（保留原值），与原实现的「不认识就不改」一致。
pub(crate) fn apply_patch(settings: &mut flectar_mail_core::models::Settings, patch: &Value) {
    if let Some(value) = patch.get("theme").and_then(Value::as_str) {
        // "system" 是 v1 的「跟随宿主/系统」哨兵（convert::settings 读回时保留），
        // 不能当未知值忽略——否则用户选了跟随也存不进去，插件会一直钉在旧
        // 的 light/dark 上（宿主切主题不跟随）。
        if matches!(value, "light" | "dark" | "system") {
            settings.theme = value.to_string();
        }
    }
    if let Some(value) = patch.get("themePreset").and_then(Value::as_str) {
        if matches!(value, "default" | "teal" | "green" | "purple" | "custom") {
            settings.theme_preset = value.to_string();
        }
    }
    if let Some(value) = patch.get("customTheme") {
        apply_custom_theme(&mut settings.custom_theme, value);
    }
    if let Some(value) = patch.get("interfaceTextSize").and_then(Value::as_str) {
        if let Some(size) = interface_text_size_from_v1(value) {
            settings.interface_text_size = size;
        }
    }
    if let Some(value) = patch.get("messageView").and_then(Value::as_str) {
        if let Some(view) = MessageView::parse(value) {
            settings.message_view = view;
        }
    }
    if let Some(value) = patch.get("plainTextFixedWidth").and_then(Value::as_bool) {
        settings.plain_text_fixed_width = value;
    }
    if let Some(value) = patch.get("corners").and_then(Value::as_str) {
        if let Some(corners) = Corners::parse(value) {
            settings.corners = corners;
        }
    }
    if let Some(value) = patch.get("locale").and_then(Value::as_str) {
        // 与 convert::settings 的白名单对齐，避免写进前端不认识的 locale。
        // "host"（跟随 DBX 宿主）在 core 侧表达为 "system"（跟随系统）。
        match value {
            "zh-CN" | "zh-TW" | "en" | "es" | "it" | "ja" | "pt" => {
                settings.language = value.to_string();
            }
            "host" => settings.language = "system".into(),
            _ => {}
        }
    }
    if let Some(value) = patch.get("density").and_then(Value::as_str) {
        if let Some(density) = ListDensity::parse(value) {
            settings.list_density = density;
        }
    }
    if let Some(value) = patch.get("remoteImages").and_then(Value::as_bool) {
        settings.load_remote_images = value;
    }
    if let Some(value) = patch.get("markReadOnOpen").and_then(Value::as_bool) {
        settings.mark_read = if value {
            MarkRead::Immediately
        } else {
            MarkRead::Never
        };
    }
    if let Some(value) = patch.get("undoDelay").and_then(Value::as_i64) {
        settings.undo_send_seconds = value.clamp(0, 120);
    }
    if let Some(value) = patch.get("syncInterval").and_then(Value::as_i64) {
        settings.sync_interval_minutes = value.clamp(0, 240);
    }
    if let Some(value) = patch.get("conversations").and_then(Value::as_bool) {
        settings.conversation_view = value;
    }
    if let Some(value) = patch.get("previewLines").and_then(Value::as_i64) {
        settings.preview_lines = value.clamp(0, 3) as u8;
    }
    if let Some(value) = patch.get("showAvatars").and_then(Value::as_bool) {
        settings.show_avatars = value;
    }
    if let Some(value) = patch.get("groupMailByDate").and_then(Value::as_bool) {
        settings.group_mail_by_date = value;
    }
}

/// v1 `networkProxy` 补丁 → 合并进当前 core 代理设置。只覆盖传入的键；
/// 非法枚举/端口报 -32602；manual 模式下不完整（无主机或端口 0）拒绝，
/// 与 core `checked_settings` 的校验一致但给出更可读的错误码。
fn apply_network_proxy(proxy: &mut ProxySettings, patch: &Value) -> Result<(), RpcError> {
    if let Some(value) = patch.get("mode").filter(|value| !value.is_null()) {
        proxy.mode = serde_json::from_value(value.clone())
            .map_err(|_| RpcError::invalid("networkProxy.mode 只支持 system/direct/manual"))?;
    }
    if let Some(manual) = patch.get("manual") {
        let target = &mut proxy.manual;
        if let Some(value) = manual.get("kind").filter(|value| !value.is_null()) {
            target.kind = serde_json::from_value(value.clone()).map_err(|_| {
                RpcError::invalid("networkProxy.manual.kind 只支持 socks5/http/socks4a")
            })?;
        }
        if let Some(value) = manual.get("host").and_then(Value::as_str) {
            target.host = value.trim().to_string();
        }
        if let Some(value) = manual.get("port") {
            let invalid =
                || RpcError::invalid("networkProxy.manual.port 需要是 0-65535 之间的整数");
            let port = value.as_u64().ok_or_else(invalid)?;
            target.port = u16::try_from(port).map_err(|_| invalid())?;
        }
        if let Some(value) = manual.get("user").and_then(Value::as_str) {
            target.user = value.trim().to_string();
        }
        if let Some(value) = manual.get("bypass").and_then(Value::as_str) {
            target.bypass = value.to_string();
        }
    }
    if proxy.mode == ProxyMode::Manual && !proxy.manual.is_complete() {
        return Err(RpcError::invalid("networkProxy：手动代理需要填写主机和端口"));
    }
    Ok(())
}

/// `settings/get`：core 的全局设置映射到 v1 形状（含插件侧 `pageSize` 与
/// W6 的网络代理）。
pub fn get(app: &Arc<App>, handle: &EngineHandle) -> RpcResult {
    let core = handle.core();
    let (settings, network) = app.rt.block_on(async {
        let settings = core
            .get_settings()
            .await
            .map_err(|error| core_error("读取设置失败", error))?;
        // 代理读取失败不影响设置视图，只回默认值。
        let network = core.network_settings().await.unwrap_or_default();
        Ok::<_, RpcError>((settings, network))
    })?;
    Ok(json!({ "settings": view(&app.data_dir, &settings, &network) }))
}

/// `settings/set`：读-改-写 core 的全局设置；`pageSize` 落插件侧偏好，
/// 返回写入后的 v1 形状。
///
/// W6：`settings.networkProxy` 落 core 的独立代理 API
/// （`set_network_settings`，不在 core Settings 里），先于全局设置生效；
/// 顶层可选参数 `proxyPassword`（不在 settings 里）控制手动代理的密码：
/// 缺省 = 保留已存值，空串 = 清除，非空 = 设为新密码。
pub fn set(app: &Arc<App>, handle: &EngineHandle, params: &Value) -> RpcResult {
    let patch = params
        .get("settings")
        .cloned()
        .unwrap_or_else(|| params.clone());
    let proxy_password = match params.get("proxyPassword") {
        None => ProxyPassword::Keep,
        Some(value) => match value.as_str() {
            Some(text) if text.is_empty() => ProxyPassword::Remove,
            Some(text) => ProxyPassword::Set(text.to_string()),
            None => return Err(RpcError::invalid("proxyPassword 需要是字符串")),
        },
    };
    let proxy_touched =
        params.get("proxyPassword").is_some() || patch.get("networkProxy").is_some();
    let core = handle.core();
    let updated = app.rt.block_on(async {
        // 代理是 core 的独立 API，先落它（校验失败时不碰全局设置）。
        if proxy_touched {
            let mut network = core
                .network_settings()
                .await
                .map_err(|error| core_error("读取网络代理失败", error))?;
            if let Some(value) = patch.get("networkProxy") {
                apply_network_proxy(&mut network.proxy, value)?;
            }
            core.set_network_settings(network.proxy, proxy_password)
                .await
                .map_err(|error| core_error("保存网络代理失败", error))?;
        }
        let mut settings = core
            .get_settings()
            .await
            .map_err(|error| core_error("读取设置失败", error))?;
        apply_patch(&mut settings, &patch);
        core.set_settings(settings.clone())
            .await
            .map_err(|error| core_error("保存设置失败", error))?;
        Ok::<_, RpcError>(settings)
    })?;
    // core 保存代理时已自行重连；这里再刷新插件侧系统代理源缓存（含
    // 凭据回读），兜住 core 外的拨号路径。
    let _ = crate::proxy_state::proxy_state_refresh(app);
    if patch.get("pageSize").is_some() {
        prefs::save(&app.data_dir, &patch);
    }
    // 回读代理：proxyPassword 的存取会改变 passwordSaved 的回显。
    let network = app
        .rt
        .block_on(core.network_settings())
        .unwrap_or_default();
    Ok(json!({ "settings": view(&app.data_dir, &updated, &network) }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn patch_maps_every_v1_key_that_has_a_core_equivalent() {
        let mut settings = flectar_mail_core::models::Settings::default();
        apply_patch(
            &mut settings,
            &json!({
                "theme": "dark",
                "locale": "ja",
                "density": "compact",
                "remoteImages": false,
                "markReadOnOpen": false,
                "undoDelay": 999,
                "syncInterval": 30,
                "conversations": false,
                "previewLines": 2,
                "showAvatars": false,
                "groupMailByDate": false,
                "themePreset": "purple",
                "interfaceTextSize": "large",
                "messageView": "plainText",
                "plainTextFixedWidth": true,
                "corners": "large",
                // v1 独有键：接受但不改 core
                "syncScope": "all",
                "pageSize": 80,
            }),
        );
        assert_eq!(settings.theme, "dark");
        assert_eq!(settings.language, "ja");
        assert_eq!(settings.list_density, ListDensity::Compact);
        assert!(!settings.load_remote_images);
        assert_eq!(settings.mark_read, MarkRead::Never);
        assert_eq!(settings.undo_send_seconds, 120);
        assert_eq!(settings.sync_interval_minutes, 30);
        assert!(!settings.conversation_view);
        assert_eq!(settings.preview_lines, 2);
        assert!(!settings.show_avatars);
        assert!(!settings.group_mail_by_date);
        assert_eq!(settings.theme_preset, "purple");
        assert_eq!(settings.interface_text_size, InterfaceTextSize::Large);
        assert_eq!(settings.message_view, MessageView::PlainText);
        assert!(settings.plain_text_fixed_width);
        assert_eq!(settings.corners, Corners::Large);
    }

    #[test]
    fn patch_persists_follow_system_theme() {
        // 回归：从显式 light/dark 切回「跟随系统」必须能存进 core，读回仍是
        // system（前端据此跟随 DBX 宿主明暗），不能被当未知值忽略。
        let mut settings = flectar_mail_core::models::Settings::default();
        settings.theme = "dark".into();
        apply_patch(&mut settings, &json!({ "theme": "system" }));
        assert_eq!(settings.theme, "system");
        assert_eq!(convert::settings(&settings).theme, "system");

        apply_patch(&mut settings, &json!({ "theme": "light" }));
        assert_eq!(settings.theme, "light");
    }

    #[test]
    fn patch_maps_custom_theme_slots() {
        let mut settings = flectar_mail_core::models::Settings::default();
        apply_patch(
            &mut settings,
            &json!({
                "customTheme": {
                    "light": { "primary": "#0f766e", "pageBackground": "#eef2f1", "surface": "#ffffff",
                        "text": "#18201e", "border": "#d5dedb", "ignored": "#123456" },
                    "dark": { "primary": "#14b8a6", "pageBackground": "#101413", "surface": "#121817",
                        "text": "#e8efec", "border": "#2a332f" },
                },
            }),
        );
        assert_eq!(settings.custom_theme.light_primary, "#0f766e");
        assert_eq!(settings.custom_theme.light_page_background, "#eef2f1");
        assert_eq!(settings.custom_theme.light_surface, "#ffffff");
        assert_eq!(settings.custom_theme.light_text, "#18201e");
        assert_eq!(settings.custom_theme.light_border, "#d5dedb");
        assert_eq!(settings.custom_theme.dark_primary, "#14b8a6");
        assert_eq!(settings.custom_theme.dark_page_background, "#101413");
        assert_eq!(settings.custom_theme.dark_surface, "#121817");
        assert_eq!(settings.custom_theme.dark_text, "#e8efec");
        assert_eq!(settings.custom_theme.dark_border, "#2a332f");

        // 部分更新：只改传入的槽，非法色值（非 hex）与未知槽忽略。
        let before = settings.custom_theme.clone();
        apply_patch(
            &mut settings,
            &json!({
                "customTheme": {
                    "light": { "primary": "not-a-color", "border": "#12345678" },
                },
            }),
        );
        assert_eq!(settings.custom_theme.light_primary, before.light_primary);
        assert_eq!(settings.custom_theme.light_border, before.light_border);
        assert_eq!(settings.custom_theme.dark_primary, before.dark_primary);
    }

    #[test]
    fn unknown_values_leave_settings_untouched() {
        let mut settings = flectar_mail_core::models::Settings::default();
        let (theme, language, density, mark_read) = (
            settings.theme.clone(),
            settings.language.clone(),
            settings.list_density,
            settings.mark_read,
        );
        apply_patch(
            &mut settings,
            &json!({ "theme": "neon", "locale": "xx", "density": "huge", "markReadOnOpen": "yes" }),
        );
        assert_eq!(settings.theme, theme);
        assert_eq!(settings.language, language);
        assert_eq!(settings.list_density, density);
        assert_eq!(settings.mark_read, mark_read);

        // 外观扩容键：非法值同样不改 core。
        let (preset, size, custom) = (
            settings.theme_preset.clone(),
            settings.interface_text_size,
            settings.custom_theme.clone(),
        );
        apply_patch(
            &mut settings,
            &json!({ "themePreset": "rainbow", "interfaceTextSize": "giant", "customTheme": "blue" }),
        );
        assert_eq!(settings.theme_preset, preset);
        assert_eq!(settings.interface_text_size, size);
        assert_eq!(settings.custom_theme, custom);
    }

    #[test]
    fn view_merges_persisted_page_size_over_core_settings() {
        let dir = std::env::temp_dir().join(format!(
            "dbx-mail-engine-settings-view-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let core = flectar_mail_core::models::Settings::default();
        let network = flectar_mail_core::NetworkSettings::default();
        assert_eq!(
            view(&dir, &core, &network)
                .get("pageSize")
                .and_then(Value::as_i64),
            Some(60)
        );
        prefs::save(&dir, &json!({ "pageSize": 120 }));
        assert_eq!(
            view(&dir, &core, &network)
                .get("pageSize")
                .and_then(Value::as_i64),
            Some(120)
        );
        // 其它 v1 键仍来自 core。
        assert_eq!(
            view(&dir, &core, &network)
                .get("theme")
                .and_then(Value::as_str),
            Some(core.theme.as_str())
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn view_exports_appearance_keys() {
        let dir = std::env::temp_dir().join("dbx-mail-engine-settings-view-appearance");
        let mut core = flectar_mail_core::models::Settings::default();
        core.theme_preset = "teal".into();
        core.interface_text_size = InterfaceTextSize::Largest;
        core.custom_theme.light_primary = "#0f766e".into();
        core.custom_theme.dark_primary = "#14b8a6".into();
        let value = view(&dir, &core, &flectar_mail_core::NetworkSettings::default());
        assert_eq!(value.get("themePreset").and_then(Value::as_str), Some("teal"));
        // 五档收敛为三档：largest → large。
        assert_eq!(value.get("interfaceTextSize").and_then(Value::as_str), Some("large"));
        let custom = value.get("customTheme").expect("customTheme in view");
        assert_eq!(
            custom.pointer("/light/primary").and_then(Value::as_str),
            Some("#0f766e")
        );
        assert_eq!(
            custom.pointer("/dark/pageBackground").and_then(Value::as_str),
            Some("#111213")
        );
        // 其余 v1 键仍然齐全。
        assert_eq!(value.get("showAvatars").and_then(Value::as_bool), Some(true));
        assert!(value.get("previewLines").is_some());
    }

    #[test]
    fn view_exposes_network_proxy_and_password_flag() {
        // W6：networkProxy 形状与 core 的 serde 一致，passwordSaved 只读。
        let dir = std::env::temp_dir().join("dbx-mail-engine-settings-view-network");
        let core = flectar_mail_core::models::Settings::default();
        let mut network = flectar_mail_core::NetworkSettings::default();
        network.proxy.mode = flectar_mail_core::net::proxy::ProxyMode::Manual;
        network.proxy.manual.kind = flectar_mail_core::net::proxy::ProxyKind::Http;
        network.proxy.manual.host = "127.0.0.1".into();
        network.proxy.manual.port = 8080;
        network.proxy.manual.user = "u".into();
        network.password_saved = true;
        let value = view(&dir, &core, &network);
        let proxy = value.get("networkProxy").expect("networkProxy in view");
        assert_eq!(proxy.get("mode").and_then(Value::as_str), Some("manual"));
        assert_eq!(
            proxy.pointer("/manual/kind").and_then(Value::as_str),
            Some("http")
        );
        assert_eq!(proxy.pointer("/manual/port").and_then(Value::as_i64), Some(8080));
        assert_eq!(
            proxy.pointer("/manual/host").and_then(Value::as_str),
            Some("127.0.0.1")
        );
        assert_eq!(
            value
                .get("networkProxyPasswordSaved")
                .and_then(Value::as_bool),
            Some(true)
        );
    }

    #[test]
    fn network_proxy_patch_merges_and_validates() {
        let mut proxy = ProxySettings::default();
        // 只改传入的键：manual 补全后 mode 仍是 system。
        apply_network_proxy(&mut proxy, &json!({ "manual": { "host": "127.0.0.1", "port": 1080 } }))
            .expect("manual 补全应通过");
        assert_eq!(proxy.mode, ProxyMode::System);
        assert_eq!(proxy.manual.host, "127.0.0.1");
        assert_eq!(proxy.manual.port, 1080);
        // manual 模式下不完整拒绝。
        let error = apply_network_proxy(
            &mut proxy,
            &json!({ "mode": "manual", "manual": { "port": 0 } }),
        )
        .expect_err("缺主机的手动代理应拒绝");
        assert_eq!(error.code, -32602);
        // 非法枚举报 -32602 并点名键。
        for (patch, key) in [
            (json!({ "mode": "bogus" }), "mode"),
            (json!({ "manual": { "kind": "bogus" } }), "kind"),
            (json!({ "manual": { "port": 65536 } }), "port"),
        ] {
            let error =
                apply_network_proxy(&mut proxy, &patch).expect_err("非法补丁应拒绝");
            assert_eq!(error.code, -32602, "{error:?}");
            assert!(error.message.contains(key), "{}", error.message);
        }
        // 合法 manual 全量补丁通过并回显。
        apply_network_proxy(
            &mut proxy,
            &json!({
                "mode": "manual",
                "manual": { "kind": "socks4a", "host": " proxy.local ", "port": 1080, "user": "u", "bypass": "localhost" }
            }),
        )
        .expect("完整手动代理应通过");
        assert_eq!(proxy.mode, ProxyMode::Manual);
        assert_eq!(proxy.manual.host, "proxy.local");
    }
}

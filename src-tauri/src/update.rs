use std::sync::Mutex;
use tauri::{
    menu::{Menu, MenuItem, MenuItemKind},
    AppHandle, State, Wry,
};
use tauri_plugin_updater::{Update, UpdaterExt};

pub const CHECK_MENU_ID: &str = "check-for-updates";

#[derive(Default)]
pub struct FoundUpdate(Mutex<Option<Update>>);

/// The version a newer release has, if there is one.
#[tauri::command]
pub async fn check_for_update(
    app: AppHandle,
    found: State<'_, FoundUpdate>,
) -> Result<Option<String>, String> {
    let updater = app.updater().map_err(|e| e.to_string())?;
    let update = updater.check().await.map_err(|e| e.to_string())?;
    let version = update.as_ref().map(|u| u.version.clone());
    *found.0.lock().unwrap() = update;
    Ok(version)
}

/// Downloads the update last found, checks its signature and replaces the app on disk.
#[tauri::command]
pub async fn install_update(found: State<'_, FoundUpdate>) -> Result<(), String> {
    let update = found.0.lock().unwrap().clone();
    update
        .ok_or("There is no update to install.")?
        .download_and_install(|_, _| {}, || {})
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn restart(app: AppHandle) {
    app.request_restart();
}

pub fn menu(app: &AppHandle) -> tauri::Result<Menu<Wry>> {
    let menu = Menu::default(app)?;
    if let Some(MenuItemKind::Submenu(app_menu)) = menu.items()?.first() {
        let check =
            MenuItem::with_id(app, CHECK_MENU_ID, "Check for Updates…", true, None::<&str>)?;
        app_menu.insert(&check, 1)?;
    }
    Ok(menu)
}

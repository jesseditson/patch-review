use std::{fs, io::ErrorKind, path::PathBuf};
use tauri::{AppHandle, Manager};

fn state_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("state.json"))
}

#[tauri::command]
pub fn read_state(app: AppHandle) -> Result<Option<String>, String> {
    match fs::read_to_string(state_path(&app)?) {
        Ok(json) => Ok(Some(json)),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
pub fn write_state(app: AppHandle, json: String) -> Result<(), String> {
    let path = state_path(&app)?;
    let staged = path.with_extension("json.tmp");
    fs::write(&staged, json).map_err(|e| e.to_string())?;
    fs::rename(&staged, &path).map_err(|e| e.to_string())
}

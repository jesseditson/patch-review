mod github;
mod state;
mod update;

use tauri::Emitter;

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(update::FoundUpdate::default())
        .menu(update::menu)
        .on_menu_event(|app, event| {
            if event.id() == update::CHECK_MENU_ID {
                let _ = app.emit("check-for-updates", ());
            }
        })
        .invoke_handler(tauri::generate_handler![
            github::graphql,
            github::mutate,
            github::pr_diff,
            github::post_comment,
            github::merge_async,
            github::merge_async_status,
            github::open_on_github,
            state::read_state,
            state::write_state,
            update::check_for_update,
            update::install_update,
            update::restart,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Patch Review");
}

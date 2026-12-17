mod github;
mod state;

pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            github::graphql,
            github::pr_diff,
            github::post_suggestion,
            github::open_on_github,
            state::read_state,
            state::write_state,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Archival Review");
}

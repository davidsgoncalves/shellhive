mod agent_sessions;
mod antigravity;
mod bees;
mod chat;
mod codex;
mod connections;
mod db;
mod errors;
mod files;
mod hookclient;
mod hooks;
mod install;
mod integrations;
mod mcp;
mod opencode;
mod paths;
mod perf;
mod permissions;
mod plugins;
mod process;
mod pty;
mod sessions;
mod tabprocs;
mod topics;

use tauri::{Emitter, Manager};

/// Hook mode: the executable run by Claude Code in place of the hook scripts.
pub fn hook_client(kind: &str) -> i32 {
    hookclient::run(kind)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .manage(pty::PtyState::default())
        .manage(permissions::Permissions::default())
        .manage(codex::CodexSessions::default())
        .manage(antigravity::AntigravitySessions::default())
        .manage(opencode::OpencodeSessions::default())
        .manage(plugins::editor::Editors::default())
        .setup(|app| {
            // Before anything opens the data folder.
            paths::migrate_legacy_data();
            errors::init(app.package_info().version.to_string());
            perf::start();
            app.manage(db::open().map_err(|e| format!("database unavailable: {e}"))?);
            db::prune_events_in_background();
            if let Err(e) = hooks::write_scripts() {
                eprintln!("[setup] could not write hook scripts: {e}");
            }
            hooks::start_server(app.handle().clone());
            plugins::local::start(app.handle().clone());
            Ok(())
        })
        // The mini panel and detached terminals are asked to close with the
        // main window, but each has to close itself, and on Linux one could
        // linger and keep the process alive. The main window going away ends
        // the app outright.
        .on_window_event(|window, event| {
            if window.label() == "main" && matches!(event, tauri::WindowEvent::Destroyed) {
                window.app_handle().exit(0);
            }
        })
        .invoke_handler(tauri::generate_handler![
            topics::topic_create,
            topics::topic_tabs,
            pty::pty_spawn,
            pty::pty_write,
            pty::pty_resize,
            pty::pty_kill,
            hooks::hooks_setup,
            permissions::permission_decide,
            sessions::sessions_list,
            sessions::sessions_search,
            sessions::session_titles,
            chat::chat_read,
            chat::chat_save_image,
            chat::chat_media,
            hooks::codex_hooks_install,
            hooks::antigravity_hooks_install,
            antigravity::antigravity_start,
            antigravity::antigravity_send,
            antigravity::antigravity_interrupt,
            antigravity::antigravity_stop,
            codex::codex_start,
            codex::codex_send,
            codex::codex_interrupt,
            codex::codex_stop,
            opencode::opencode_start,
            opencode::opencode_send,
            opencode::opencode_interrupt,
            opencode::opencode_stop,
            opencode::opencode_attach_line,
            db::state_load,
            db::state_save,
            db::metrics_summary,
            connections::connections_check,
            bees::bee_runs_get,
            bees::bee_runs_set,
            bees::flow_runs_get,
            bees::flow_runs_set,
            integrations::integration_secret_set,
            integrations::integration_secret_status,
            integrations::integration_get,
            integrations::keep_awake,
            integrations::webhook_port,
            bees::bee_workdir,
            bees::bee_prepare_dir,
            bees::bee_command_run,
            mcp::bee_creator_tabs,
            mcp::bee_run_tabs,
            mcp::colony_tabs,
            sessions::session_last_reply,
            sessions::session_cache,
            sessions::subagent_transcript,
            tabprocs::tab_processes,
            tabprocs::process_kill,
            connections::mcp_status,
            errors::error_reports_get,
            errors::error_reports_set,
            errors::report_error,
            perf::perf_report,
            errors::error_log_tail,
            files::link_open,
            files::path_exists,
            files::drop_save,
            paths::path_check,
            paths::legacy_data_available,
            paths::legacy_data_reimport,
            paths::home_dir,
            install::install_kind,
            install::update_check,
            install::update_install,
            install::restart_app,
            plugins::editor::editor_submit,
            plugins::editor::editor_cancel,
            plugins::plugins_set_enabled,
            plugins::plugin_tool_result,
            plugins::git::git_info,
            plugins::git::git_tab_worktrees,
            plugins::git::git_worktree_info,
            plugins::git::git_refs,
            plugins::git::git_diff,
            plugins::git::git_apply,
            plugins::git::git_files,
            plugins::git::git_commit,
            plugins::git::git_push,
            plugins::git::git_conflict,
            plugins::git::git_resolve,
            plugins::git::git_worktree_add,
            plugins::git::git_worktree_check,
            plugins::git::git_worktree_remove,
            plugins::git::git_turns,
            plugins::git::git_undo_turn,
            plugins::git::git_agent_lines,
            plugins::welcome::welcome_day,
            plugins::welcome::welcome_github,
            plugins::welcome_jira::welcome_jira,
            plugins::welcome_jira::jira_import_welcome,
            plugins::jira::jira_call,
            plugins::local::local_plugins,
            plugins::local::local_plugins_folder,
            plugins::local::local_plugin_approve,
            plugins::local::local_plugin_remove,
            plugins::local::local_plugin_panel,
            plugins::local::local_plugin_run,
            plugins::local::plugin_storage_get,
            plugins::local::plugin_storage_set,
            plugins::local::plugin_events,
            files::save_text_file,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                opencode::stop_all(app);
            }
            // Cmd+Q and the Dock's Quit on macOS end the app here without
            // closing the main window first, so its close listener never
            // asks. While that window is up, hold the exit and let it ask;
            // it closes itself if the user agrees. Exits asked for in code
            // (`exit`, `restart`) carry a code and go through.
            if let tauri::RunEvent::ExitRequested {
                code: None, api, ..
            } = event
            {
                if app.get_webview_window("main").is_some() {
                    api.prevent_exit();
                    let _ = app.emit_to("main", "quit-requested", ());
                }
            }
        });
}

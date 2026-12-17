// Composition root: module declarations, the liveness probe, and the Tauri
// builder wiring. All domain logic lives in the sibling modules.

use std::time::Duration;
use tauri::Emitter;

mod arxiv;
mod cloud_sync;
mod db;
mod duplicates;
mod file_storage;
#[cfg(target_os = "linux")]
mod linux_cef;
#[cfg(target_os = "linux")]
mod linux_profile;
mod macos;
mod menu;
mod mendeley;
mod native_pdf;
mod proxy;
mod search;
mod system;
mod youdao;

#[tauri::command]
fn ping() -> &'static str {
    "lumora-ready"
}

const PREPARE_APP_EXIT_EVENT: &str = "lumora-prepare-app-exit";

#[tauri::command]
fn complete_app_exit(app: tauri::AppHandle) {
    app.exit(0);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(target_os = "linux")]
    if native_pdf::linux::run_worker_if_requested() {
        return;
    }
    let context = tauri::generate_context!();
    #[cfg(target_os = "linux")]
    let runtime = linux_profile::runtime(&context.config().identifier);
    #[cfg(not(target_os = "linux"))]
    let runtime = tauri_runtime_wry::Wry::default();

    #[cfg(target_os = "linux")]
    let startup = linux_cef::Startup::begin();
    let app = tauri::Builder::default()
        .runtime(runtime)
        .setup(|app| {
            #[cfg(desktop)]
            app.handle().plugin(
                tauri_plugin_window_state::Builder::default()
                    .with_state_flags(
                        tauri_plugin_window_state::StateFlags::SIZE
                            | tauri_plugin_window_state::StateFlags::POSITION
                            | tauri_plugin_window_state::StateFlags::MAXIMIZED,
                    )
                    .build(),
            )?;
            #[cfg(target_os = "macos")]
            {
                macos::enable_trackpad_pinch_zoom(app);
                native_pdf::layers::watch_pressure(app);
                macos::install_key_shortcut_monitor(app.handle().clone());
            }
            // macOS uses `app` above; other platforms have no native setup yet.
            #[cfg(not(target_os = "macos"))]
            let _ = app;
            Ok(())
        })
        .menu(menu::build_menu)
        .on_menu_event(|app, event| menu::handle_menu_event(app, event))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            ping,
            complete_app_exit,
            #[cfg(target_os = "linux")]
            linux_profile::legacy_webkit_profile,
            #[cfg(target_os = "linux")]
            linux_profile::legacy_webkit_attachment,
            system::linux_graphics_capability,
            #[cfg(any(target_os = "macos", target_os = "linux"))]
            native_pdf::native_pdf_close,
            #[cfg(target_os = "macos")]
            native_pdf::layers::pdfkit_layout,
            #[cfg(target_os = "macos")]
            native_pdf::layers::pdfkit_scroll,
            #[cfg(target_os = "macos")]
            native_pdf::layers::pdfkit_paint,
            native_pdf::native_pdf_open_path,
            #[cfg(target_os = "linux")]
            native_pdf::native_pdf_document_pages,
            native_pdf::native_pdf_stage_chunk,
            native_pdf::native_pdf_open_upload,
            native_pdf::native_pdf_render_page,
            #[cfg(target_os = "linux")]
            native_pdf::native_pdf_render_tile,
            native_pdf::native_pdf_page_text,
            #[cfg(target_os = "linux")]
            native_pdf::native_pdf_page_links,
            native_pdf::native_pdf_search,
            system::open_external_url,
            system::open_file_with_system,
            system::reveal_file_in_folder,
            youdao::translate_with_youdao,
            arxiv::search_arxiv_by_title,
            arxiv::fetch_arxiv_by_id,
            file_storage::store_pdf,
            file_storage::list_stored_pdfs,
            file_storage::read_stored_pdf,
            file_storage::read_stored_pdf_range,
            file_storage::stored_pdf_metadata,
            file_storage::delete_stored_pdf,
            file_storage::move_stored_pdf,
            file_storage::clone_stored_pdf,
            db::db_load_library,
            db::db_load_annotations,
            db::db_upsert_entities,
            db::db_delete_entities,
            db::db_get_meta,
            db::db_set_meta,
            search::db_search_library,
            search::db_search_snippets,
            search::db_index_paper_body,
            search::db_search_index_status,
            proxy::proxy_settings,
            proxy::set_proxy_settings,
            mendeley::mendeley_connect,
            mendeley::mendeley_status,
            mendeley::mendeley_disconnect,
            mendeley::mendeley_request,
            mendeley::mendeley_download_file,
            arxiv::download_arxiv_pdf,
            arxiv::download_arxiv_pdf_silent,
            cloud_sync::qiniu_sync_config,
            cloud_sync::qiniu_save_sync_config,
            cloud_sync::qiniu_test_sync_connection,
            cloud_sync::qiniu_disconnect_sync,
            cloud_sync::qiniu_upload_blob,
            cloud_sync::qiniu_upload_stored_blob,
            cloud_sync::qiniu_object_exists,
            cloud_sync::qiniu_list_blobs,
            cloud_sync::qiniu_download_blob,
            cloud_sync::qiniu_download_blob_to_files,
            cloud_sync::qiniu_delete_blob,
            cloud_sync::qiniu_sync_library,
            duplicates::cleanup_duplicate_downloads
        ])
        .build(context)
        .expect("error while building lumora");

    #[cfg(target_os = "linux")]
    startup.finish(&app);
    #[cfg(target_os = "linux")]
    let _pdf_memory_monitor = native_pdf::linux::watch_memory(&app);

    app.run(|app, event| {
        if let tauri::RunEvent::ExitRequested { code: None, api, .. } = event {
            api.prevent_exit();
            let _ = app.emit(PREPARE_APP_EXIT_EVENT, ());

            // If the WebView is already unavailable, do not leave a user who
            // pressed Cmd+Q with an application that can no longer exit.
            let fallback_handle = app.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_secs(1));
                fallback_handle.exit(0);
            });
        }
    });
}

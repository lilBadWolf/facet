// The desktop face: the same web app, in the system webview (WebView2 on Windows).
// It's served from a fixed http://localhost port rather than Tauri's custom scheme so the
// page keeps a secure context (microphone), the origin the MCP server's CORS already allows,
// and one stable origin for localStorage (settings, custom personas).
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod scan;
mod share;

use tauri::{Manager, RunEvent, WebviewUrl, WebviewWindowBuilder};

#[allow(dead_code)]
/// Release builds serve the embedded web/ files on this port.
const PORT: u16 = 47615;
#[allow(dead_code)]
/// Debug builds (`npm run dev`) load from serve.py instead, so edits show on Ctrl+R.
pub const DEV_URL: &str = "http://localhost:8766";

#[tauri::command]
fn share_status(share: tauri::State<'_, share::Share>) -> share::ShareStatus {
    share.status()
}

/// Save a file the page made (a persona or pack export) through the system Save dialog.
/// WebView2 ignores the page's download links, so exports come through here. Returns the
/// chosen path, or None if the user cancelled. Only the user picks where it goes.
#[tauri::command]
async fn save_file(app: tauri::AppHandle, name: String, contents: String) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let mut dialog = app.dialog().file().set_file_name(&name).add_filter("JSON", &["json"]);
    if let Ok(dir) = app.path().download_dir() {
        dialog = dialog.set_directory(dir);
    }
    let Some(picked) = dialog.blocking_save_file() else { return Ok(None) };
    let path = picked.into_path().map_err(|e| e.to_string())?;
    std::fs::write(&path, contents).map_err(|e| format!("couldn't write {}: {e}", path.display()))?;
    Ok(Some(path.display().to_string()))
}

/// Model servers on the local network (Settings → Scan).
#[tauri::command]
async fn scan_servers() -> Vec<scan::Found> {
    scan::scan().await
}

/// Facet boards on the local network (Studio → Send to device).
#[tauri::command]
async fn scan_devices() -> Vec<scan::Device> {
    scan::scan_devices().await
}

#[tauri::command]
async fn share_set(app: tauri::AppHandle, cfg: share::ShareConfig) -> share::ShareStatus {
    app.state::<share::Share>().apply(&app, cfg).await
}

/// Look for a newer release on GitHub; if there is one, ask, then install it and restart.
/// Quiet when offline or up to date. Release builds only: a dev build would "update" to the release.
#[cfg(not(debug_assertions))]
async fn check_update(app: tauri::AppHandle) {
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
    use tauri_plugin_updater::UpdaterExt;
    let Ok(updater) = app.updater() else { return };
    let update = match updater.check().await {
        Ok(Some(u)) => u,
        Ok(None) => return,
        Err(e) => { eprintln!("update check failed: {e}"); return }
    };
    let ask = app
        .dialog()
        .message(format!(
            "Facet {} is ready (you have {}). Install it now? Facet restarts when it's done.",
            update.version, update.current_version
        ))
        .title("Update available")
        .buttons(MessageDialogButtons::OkCancelCustom("Install".into(), "Later".into()));
    let yes = tauri::async_runtime::spawn_blocking(move || ask.blocking_show()).await.unwrap_or(false);
    if !yes { return }
    match update.download_and_install(|_, _| {}, || {}).await {
        Ok(()) => app.restart(),
        Err(e) => {
            app.dialog().message(format!("The update didn't install: {e}")).title("Update").show(|_| {});
        }
    }
}

fn main() {
    // TLS for "Share on network"; ring needs no extra build tools (cmake, nasm) on Windows.
    #[allow(deprecated)]
    let _ = rustls::crypto::ring::default_provider().install_default();

    let builder = tauri::Builder::default();
    #[cfg(debug_assertions)]
    let url = DEV_URL.parse().expect("valid url");
    #[cfg(not(debug_assertions))]
    let (url, builder) = (
        format!("http://localhost:{PORT}").parse().expect("valid url"),
        builder.plugin(tauri_plugin_localhost::Builder::new(PORT).build()),
    );
    builder
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .manage(share::Share::default())
        .invoke_handler(tauri::generate_handler![share_status, share_set, save_file, scan_servers, scan_devices])
        .setup(move |app| {
            let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
                .title("Facet")
                .inner_size(900.0, 760.0)
                .min_inner_size(360.0, 420.0)
                .background_color(tauri::window::Color(0, 0, 0, 255));
            // The face may speak before anyone has clicked in it: someone coming in (Always On) wakes
            // it and is greeted. WebView2 otherwise holds sound until a click. (Tauri's own
            // default arguments are kept: giving any replaces them.)
            #[cfg(windows)]
            let window = window.additional_browser_args(
                "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --autoplay-policy=no-user-gesture-required");
            window.build()?;
            #[cfg(not(debug_assertions))]
            tauri::async_runtime::spawn(check_update(app.handle().clone()));
            // Resume sharing if it was on when the app last closed.
            let handle = app.handle().clone();
            let saved = share::Share::load(&handle);
            if !saved.mode.is_empty() && saved.mode != "off" {
                handle.state::<share::Share>().mark_starting(&saved.mode);
                tauri::async_runtime::spawn(async move {
                    handle.state::<share::Share>().apply(&handle, saved).await;
                });
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Facet")
        .run(|app, event| {
            if let RunEvent::Exit = event {
                app.state::<share::Share>().stop();
            }
        });
}

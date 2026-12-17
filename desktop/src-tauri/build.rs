fn main() {
    // Declare the app's own commands so the capability can allow them by name (release
    // builds refuse undeclared commands from the page).
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(&["share_status", "share_set", "save_file", "scan_servers", "scan_devices"])),
    )
    .expect("failed to run tauri-build");
}

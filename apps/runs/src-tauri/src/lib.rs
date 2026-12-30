mod host;
mod reader;
mod share;
mod sources;
mod storage;
mod wsl_reader;

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde::Serialize;
use tauri::{Manager, WebviewWindowBuilder};

pub const PROFILE_ENV_VAR: &str = "RUNS_PROFILE";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProfilePaths {
    pub profile_dir: Option<PathBuf>,
    pub config_dir: PathBuf,
    pub data_dir: PathBuf,
    pub webview_data_dir: Option<PathBuf>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProfileInfo {
    pub app_name: String,
    pub profile_dir: Option<String>,
    pub config_dir: String,
    pub data_dir: String,
}

pub fn resolve_profile_paths(
    profile_env: Option<&str>,
    default_config: PathBuf,
    default_data: PathBuf,
) -> ProfilePaths {
    match profile_env.map(str::trim).filter(|value| !value.is_empty()) {
        Some(dir) => {
            let root = PathBuf::from(dir);
            ProfilePaths {
                config_dir: root.join("config"),
                data_dir: root.join("data"),
                webview_data_dir: Some(root.join("webview2")),
                profile_dir: Some(root),
            }
        }
        None => ProfilePaths {
            profile_dir: None,
            config_dir: default_config,
            data_dir: default_data,
            webview_data_dir: None,
        },
    }
}

pub fn ensure_profile_dirs(paths: &ProfilePaths) -> std::io::Result<()> {
    fs::create_dir_all(&paths.config_dir)?;
    fs::create_dir_all(&paths.data_dir)?;
    if let Some(webview_dir) = &paths.webview_data_dir {
        fs::create_dir_all(webview_dir)?;
    }
    Ok(())
}

fn path_to_string(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

#[tauri::command]
fn profile_info(app: tauri::AppHandle, state: tauri::State<'_, ProfilePaths>) -> ProfileInfo {
    let app_name = app
        .config()
        .product_name
        .clone()
        .unwrap_or_else(|| "Runs".to_owned());

    ProfileInfo {
        app_name,
        profile_dir: state.profile_dir.as_deref().map(path_to_string),
        config_dir: path_to_string(&state.config_dir),
        data_dir: path_to_string(&state.data_dir),
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .manage(sources::SourceFolders::default())
        .manage(Arc::new(wsl_reader::WslReaders::default()))
        .setup(|app| {
            let resolver = app.path();
            let default_config = resolver.app_config_dir()?;
            let default_data = resolver.app_data_dir()?;
            let profile_env = std::env::var(PROFILE_ENV_VAR).ok();
            let paths = resolve_profile_paths(profile_env.as_deref(), default_config, default_data);
            ensure_profile_dirs(&paths)?;

            let window_config = app
                .config()
                .app
                .windows
                .first()
                .cloned()
                .ok_or_else(|| std::io::Error::other("missing main window config"))?;

            let mut builder = WebviewWindowBuilder::from_config(app.handle(), &window_config)?;
            if let Some(webview_dir) = &paths.webview_data_dir {
                builder = builder.data_directory(webview_dir.clone());
                // A Mac's webview takes no data folder. Keep a scratch profile out of the
                // person's own web storage by saving none.
                #[cfg(target_os = "macos")]
                {
                    builder = builder.incognito(true);
                }
            }
            // The page's top bar leaves room for a Mac's window buttons and moves the window.
            #[cfg(target_os = "macos")]
            {
                builder = builder
                    .title_bar_style(tauri::TitleBarStyle::Overlay)
                    .traffic_light_position(tauri::LogicalPosition::new(14.0, 22.0))
                    .hidden_title(true);
            }
            builder.build()?;

            app.manage(paths);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            profile_info,
            sources::add_source_folder,
            sources::source_folders,
            sources::remove_source_folder,
            sources::sources_config_read,
            sources::sources_config_write,
            sources::machine_name,
            host::git_common_dirs,
            host::agy_summaries,
            host::wsl_sources,
            host::local_roots,
            reader::reader_stat,
            reader::reader_list,
            reader::reader_read,
            reader::reader_read_batch,
            reader::reader_snapshot_read,
            reader::reader_snapshot_write,
            share::share_state,
            share::share_set_address,
            share::share_send,
            share::share_delete,
            share::share_open,
            storage::storage_root,
            storage::storage_entry,
            storage::storage_names,
            storage::storage_make_root,
            storage::storage_make_dir,
            storage::storage_create,
            storage::storage_append,
            storage::storage_read_range,
            storage::storage_rename,
            storage::storage_remove_file,
            storage::storage_remove_empty_dir,
            wsl_reader::wsl_reader_scan,
            wsl_reader::wsl_reader_stop,
            wsl_reader::wsl_index_read
        ])
        .run(tauri::generate_context!())
        .expect("error while running Runs application");
}

#[cfg(test)]
mod tests {
    use super::{ensure_profile_dirs, resolve_profile_paths};
    use std::fs;
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(name: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        std::env::temp_dir().join(format!("runs-test-{name}-{nanos}"))
    }

    #[test]
    fn uses_default_dirs_when_runs_profile_is_unset_or_blank() {
        let default_cfg = PathBuf::from("/default/config");
        let default_data = PathBuf::from("/default/data");

        let unset = resolve_profile_paths(None, default_cfg.clone(), default_data.clone());
        assert_eq!(unset.profile_dir, None);
        assert_eq!(unset.config_dir, default_cfg);
        assert_eq!(unset.data_dir, default_data);
        assert_eq!(unset.webview_data_dir, None);

        let blank = resolve_profile_paths(Some("   "), default_cfg.clone(), default_data.clone());
        assert_eq!(blank, unset);
    }

    #[test]
    fn redirects_config_data_and_webview_dirs_under_runs_profile() {
        let default_cfg = PathBuf::from("/default/config");
        let default_data = PathBuf::from("/default/data");
        let paths = resolve_profile_paths(Some("  /tmp/runs-scratch  "), default_cfg, default_data);

        assert_eq!(paths.profile_dir, Some(PathBuf::from("/tmp/runs-scratch")));
        assert_eq!(paths.config_dir, PathBuf::from("/tmp/runs-scratch/config"));
        assert_eq!(paths.data_dir, PathBuf::from("/tmp/runs-scratch/data"));
        assert_eq!(
            paths.webview_data_dir,
            Some(PathBuf::from("/tmp/runs-scratch/webview2"))
        );
    }

    #[test]
    fn ensure_profile_dirs_creates_isolated_folders() {
        let root = temp_dir("profile");
        let paths = resolve_profile_paths(
            Some(&root.to_string_lossy()),
            PathBuf::from("/unused/config"),
            PathBuf::from("/unused/data"),
        );

        ensure_profile_dirs(&paths).expect("profile directories should be created");
        assert!(paths.config_dir.is_dir());
        assert!(paths.data_dir.is_dir());
        assert!(paths
            .webview_data_dir
            .as_ref()
            .is_some_and(|dir| dir.is_dir()));

        let _ = fs::remove_dir_all(&root);
    }
}

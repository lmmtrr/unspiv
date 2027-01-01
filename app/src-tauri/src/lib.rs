#[macro_use]
mod applog;
mod activity;
mod catalog;
mod assets;
mod assets_unreal;
mod binary;
mod bink_audio;
mod bink_video;
mod cri;
mod webm;
mod wem;
mod drop;
mod hca;
mod hca_tables;
mod image_file;
mod migoto;
mod model3d;
mod mp4;
mod stage_cache;
mod unreal;
mod unreal_glb;
mod unreal_maps;
mod unreal_pak;
mod unreal_sound;
mod loader;
mod error;
mod psd;
mod resources;
mod seven_zip;
mod stoppable;
mod storage;
mod temp;
mod texture_links;
mod tools;
mod unitypackage;
mod unity_project;
mod unity_yaml;
mod zip_names;

use tauri::{AppHandle, Manager, RunEvent};
pub(crate) use unspiv_core::{scenes, unity_stage};

use crate::error::CommandError;
use crate::storage::load_settings;
use crate::temp::{AppState, cleanup_instance_temp, sweep_stale_temp, temp_root};

pub(crate) fn framed_header(header: impl Into<Vec<u8>>, payload_len: usize) -> Vec<u8> {
    let mut header = header.into();
    while !header.len().is_multiple_of(4) {
        header.push(b' ');
    }
    let mut out = Vec::with_capacity(4 + header.len() + payload_len);
    out.extend_from_slice(&(header.len() as u32).to_le_bytes());
    out.extend_from_slice(&header);
    out
}

async fn run_blocking<T, E>(f: impl FnOnce() -> Result<T, E> + Send + 'static) -> Result<T, E>
where
    T: Send + 'static,
    E: From<String> + Send + 'static,
{
    crate::activity::spawn_blocking(f)
        .await
        .map_err(|e| E::from(e.to_string()))?
}

#[tauri::command]
fn session_reset(app_handle: AppHandle) {
    app_handle.state::<model3d::Model3dState>().clear();
    app_handle.state::<unreal::UnrealState>().clear();
    app_handle.state::<assets::AssetsState>().clear();
    app_handle.state::<bink_video::BinkState>().clear();
    catalog::reset(&app_handle);
}

#[tauri::command]
fn set_unitycn_key(key: String) -> Result<(), CommandError> {
    Ok(unityfs::unitycn::set_decrypt_key(key.as_bytes())?)
}

fn apply_unity_version(version: &str) -> Result<(), String> {
    let version = version.trim();
    let parsed = if version.is_empty() { None } else { Some(version.parse::<unityfs::UnityVersion>()?) };
    unityfs::version_detect::set_assumed_version(parsed);
    Ok(())
}

#[tauri::command]
fn set_unity_version(version: String) -> Result<(), CommandError> {
    Ok(apply_unity_version(&version)?)
}

fn load_managed(dir: &str) -> Result<(usize, usize), String> {
    if dir.is_empty() {
        unityfs::managed::install(None);
        return Ok((0, 0));
    }
    let assemblies = unityfs::managed::Assemblies::load_dir(std::path::Path::new(dir))?;
    let counts = (assemblies.module_count(), assemblies.type_count());
    unityfs::managed::install(Some(std::sync::Arc::new(assemblies)));
    Ok(counts)
}

#[tauri::command]
async fn set_managed_dir(dir: String) -> Result<(usize, usize), CommandError> {
    let counts = crate::activity::spawn_blocking(move || load_managed(&dir)).await.map_err(|e| e.to_string())??;
    Ok(counts)
}

#[tauri::command]
fn set_pak_key(key: String) -> Result<(), CommandError> {
    Ok(unrealfs::pak::set_aes_key(&key)?)
}

#[tauri::command]
fn set_hca_key(key: String) -> Result<(), CommandError> {
    Ok(hca::set_keys(&key)?)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    resources::limit_workers();
    tauri::Builder::default()
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .setup(|app| {
            #[cfg(debug_assertions)]
            if let Ok(dir) = app.path().app_log_dir() {
                applog::init(&dir);
            }
            resources::watch(temp_root());
            unspiv_core::dx_disasm::install();
            let settings = load_settings(app.handle());
            if let Some(key) = settings.as_ref().and_then(|s| s["unspiv_unitycn_key"].as_str()) {
                let _ = unityfs::unitycn::set_decrypt_key(key.as_bytes());
            }
            if let Some(key) = settings.as_ref().and_then(|s| s["unspiv_pak_key"].as_str()) {
                let _ = unrealfs::pak::set_aes_key(key);
            }
            if let Some(key) = settings.as_ref().and_then(|s| s["unspiv_hca_key"].as_str()) {
                let _ = hca::set_keys(key);
            }
            if let Some(version) = settings.as_ref().and_then(|s| s["unspiv_unity_version"].as_str()) {
                let _ = apply_unity_version(version);
            }
            if let Some(dir) = settings.as_ref().and_then(|s| s["unspiv_managed_dir"].as_str()).filter(|d| !d.is_empty()).map(str::to_string) {
                std::thread::spawn(move || load_managed(&dir));
            }
            let script = format!(
                "window.__UNSPIV_SETTINGS__ = {};",
                settings.clone().unwrap_or(serde_json::Value::Null)
            );
            let config = app
                .config()
                .app
                .windows
                .iter()
                .find(|w| w.label == "main")
                .cloned()
                .ok_or("Missing main window config")?;
            let window = tauri::WebviewWindowBuilder::from_config(app.handle(), &config)?
                .initialization_script(&script)
                .build()?;
            resources::limit_webview(&window);
            if settings.is_some() {
                let _ = window.clear_all_browsing_data();
            }
            let state = app.state::<AppState>();
            if state.instance_lock.lock().unwrap().is_some() {
                let own_dir = state.instance_dir.clone();
                std::thread::spawn(move || sweep_stale_temp(&temp_root(), &own_dir));
            }
            Ok(())
        })
        .manage(AppState::new())
        .manage(unity_project::PackageCache::default())
        .manage(drop::OpenJobs::default())
        .manage(catalog::CatalogState::default())
        .manage(model3d::Model3dState::default())
        .manage(unreal::UnrealState::default())
        .manage(assets::AssetsState::default())
        .manage(bink_video::BinkState::default())
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) = event {
                storage::allow_asset_paths(window.app_handle(), paths);
            }
        })
        .invoke_handler(tauri::generate_handler![
            drop::drop_open,
            drop::drop_cancel,
            drop::drop_verify,
            session_reset,
            set_unitycn_key,
            set_managed_dir,
            set_unity_version,
            set_pak_key,
            set_hca_key,
            catalog::stage::catalog_stage,
            catalog::stage::catalog_stage_limit,
            unreal::unreal_open,
            unreal::unreal_mesh,
            unreal::unreal_texture,
            unreal::unreal_animation,
            unreal::unreal_add_clip,
            unreal::unreal_free,
            assets::assets_open,
            assets::assets_preview,
            assets::assets_close,
            assets::assets_reserve_file,
            binary::export_source_file,
            assets::assets_export_hdr,
            binary::motion_files,
            migoto::mod_parts,
            unity_project::open_packaged_model,
            unity_project::unity_model,
            unity_project::unity_materials,
            unity_project::unity_clip,
            bink_video::bink_open,
            bink_video::bink_frame,
            bink_video::bink_audio,
            bink_video::bink_close,
            cri::acb_tracks,
            cri::usm_video,
            cri::usm_audio,
            cri::cri_read,
            cri::wem_read,
            binary::prepare_packed_file,
            binary::binary_read,
            image_file::image_decode,
            loader::handle_urls,
            storage::append_to_list,
            storage::get_export_dir,
            storage::open_export_dir,
            storage::open_nearest_dir,
            loader::fetch_url_bytes,
            loader::probe_unity_url,
            storage::list_dir_files,
            storage::get_file_stamp,
            storage::save_settings,
            storage::thumbnail_get,
            storage::thumbnail_put,
            storage::thumbnail_prune,
            storage::thumbnail_clear,
            storage::index_clear,
            catalog::sources::catalog_copy_entry,
            catalog::export::catalog_export_entries,
            catalog::sources::catalog_export_sources,
            catalog::open::catalog_compare,
            catalog::glb::catalog_export_glb,
            catalog::glb::catalog_export_posed_glb,
            catalog::export::catalog_export_cancel,
            catalog::open::startup_paths,
            applog::frontend_log,
            model3d::model3d_open,
            model3d::model3d_open_file,
            model3d::model3d_clip,
            model3d::model3d_mesh,
            model3d::model3d_texture,
            model3d::model3d_lightmap,
            model3d::model3d_texture_shared,
            model3d::model3d_mesh_shared,
            model3d::model3d_drop_prefetch,
            model3d::model3d_free
        ])
        .plugin(tauri_plugin_dialog::init())
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app_handle, event| {
            if let RunEvent::Exit = event {
                cleanup_instance_temp(&app_handle.state::<AppState>());
            }
        });
}

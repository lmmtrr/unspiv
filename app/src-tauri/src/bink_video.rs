use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};

use bink2::{Movie, Plane};
use tauri::ipc::Response;
use tauri::{AppHandle, State};

use crate::error::CommandError;
use crate::run_blocking;
use crate::storage::ensure_readable;

#[derive(Default)]
pub struct BinkState {
    movies: Mutex<HashMap<u32, Arc<Mutex<Movie>>>>,
    next: AtomicU32,
}

impl BinkState {
    pub fn clear(&self) {
        self.movies.lock().unwrap().clear();
    }
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BinkInfo {
    handle: u32,
    width: u32,
    height: u32,
    fps: f64,
    frame_count: usize,
    audio: bool,
}

fn packed(planes: &[Plane]) -> Vec<u8> {
    let mut out = Vec::with_capacity(planes.iter().map(|p| p.width * p.height).sum());
    for plane in planes {
        for row in plane.data.chunks_exact(plane.stride).take(plane.height) {
            out.extend_from_slice(&row[..plane.width]);
        }
    }
    out
}

#[tauri::command]
pub async fn bink_open(app: AppHandle, state: State<'_, BinkState>, path: String) -> Result<BinkInfo, CommandError> {
    let movie = run_blocking(move || -> Result<Movie, CommandError> {
        ensure_readable(&app, &path)?;
        Ok(Movie::open(Path::new(&path))?)
    })
    .await?;
    let handle = state.next.fetch_add(1, Ordering::Relaxed) + 1;
    let info = BinkInfo {
        handle,
        width: movie.width,
        height: movie.height,
        fps: movie.rate.0 as f64 / movie.rate.1 as f64,
        frame_count: movie.frame_count(),
        audio: !movie.tracks.is_empty(),
    };
    state.movies.lock().unwrap().insert(handle, Arc::new(Mutex::new(movie)));
    Ok(info)
}

#[tauri::command]
pub async fn bink_frame(webview: tauri::Webview, state: State<'_, BinkState>, handle: u32, index: usize, request_id: Option<u32>) -> Result<Response, CommandError> {
    let movie = state.movies.lock().unwrap().get(&handle).cloned().ok_or("the video is closed")?;
    let data = run_blocking(move || movie.lock().unwrap().show(index).map(packed)).await?;
    Ok(crate::model3d::transfer(&webview, data, request_id).await)
}

#[tauri::command]
pub async fn bink_audio(state: State<'_, BinkState>, handle: u32) -> Result<Response, CommandError> {
    let movie = state.movies.lock().unwrap().get(&handle).cloned().ok_or("the video is closed")?;
    let wav = run_blocking(move || {
        let mut movie = movie.lock().unwrap();
        let track = *movie.tracks.first().ok_or("the video has no audio")?;
        let packets = movie.audio(0)?;
        crate::bink_audio::packets_to_wav(track.channels as usize, track.rate, &packets).ok_or_else(|| "unsupported Bink audio".to_string())
    })
    .await?;
    Ok(Response::new(wav))
}

#[tauri::command]
pub fn bink_close(state: State<'_, BinkState>, handle: u32) {
    let movie = state.movies.lock().unwrap().remove(&handle);
    std::thread::spawn(move || drop(movie));
}

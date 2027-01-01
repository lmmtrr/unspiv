#![cfg_attr(not(debug_assertions), allow(dead_code))]

use std::fs::{File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_BYTES: u64 = 4 * 1024 * 1024;
const MAX_LINE: usize = 4 * 1024;

struct Sink {
    file: File,
    written: u64,
}

static SINK: OnceLock<Mutex<Sink>> = OnceLock::new();

macro_rules! applog {
    ($($t:tt)*) => {
        $crate::applog::write_line(&format!($($t)*))
    };
}

fn claim(dir: &Path) -> Option<(File, PathBuf)> {
    let path = dir.join("unspiv.log");
    let busy = OpenOptions::new().append(true).open(&path).is_ok_and(|f| f.try_lock().is_err());
    if busy {
        let path = dir.join(format!("unspiv-{}.log", std::process::id()));
        let file = File::create(&path).ok()?;
        let _ = file.try_lock();
        return Some((file, path));
    }
    let _ = std::fs::rename(&path, dir.join("unspiv.prev.log"));
    let file = File::create(&path).ok()?;
    let _ = file.try_lock();
    Some((file, path))
}

pub(crate) fn init(dir: &Path) -> Option<PathBuf> {
    unspiv_core::log::set_sink(write_line);
    std::fs::create_dir_all(dir).ok()?;
    let (file, path) = claim(dir)?;
    SINK.set(Mutex::new(Sink { file, written: 0 })).ok()?;
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let thread = std::thread::current();
        write_line(&format!("[panic] thread {}: {}", thread.name().unwrap_or("?"), info));
        previous(info);
    }));
    let epoch = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    write_line(&format!("[session] unspiv {} pid {} epoch {}", env!("CARGO_PKG_VERSION"), std::process::id(), epoch));
    Some(path)
}

pub(crate) fn write_line(line: &str) {
    eprintln!("{}", line);
    let Some(sink) = SINK.get() else { return };
    let Ok(mut sink) = sink.lock() else { return };
    if sink.written > MAX_BYTES {
        return;
    }
    let ms = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
    let secs = (ms / 1000) % 86400;
    let mut cut = line.len().min(MAX_LINE);
    while !line.is_char_boundary(cut) {
        cut -= 1;
    }
    let text = format!("{:02}:{:02}:{:02}.{:03} {}\n", secs / 3600, secs / 60 % 60, secs % 60, ms % 1000, &line[..cut]);
    sink.written += text.len() as u64;
    if sink.written > MAX_BYTES {
        let _ = sink.file.write_all(b"[log] size limit reached, further lines dropped\n");
        return;
    }
    let _ = sink.file.write_all(text.as_bytes());
}

#[tauri::command]
pub fn frontend_log(level: String, message: String) {
    if level == "info" {
        eprintln!("[front:info] {}", message);
        return;
    }
    write_line(&format!("[front:{}] {}", level, message));
}

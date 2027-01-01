use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::Instant;

use rayon::prelude::*;

const GLB_PARALLEL: usize = 4;

pub fn write_glbs<S: Sync>(
    jobs: &[(String, S)],
    dest: &Path,
    build: &(dyn Fn(&S) -> Result<Vec<u8>, String> + Sync),
    report: &(dyn Fn(usize, usize) + Sync),
    cancel: &AtomicBool,
) -> Result<(usize, Vec<String>), String> {
    let t = Instant::now();
    let total = jobs.len();
    let done = AtomicUsize::new(0);
    let reserved: Mutex<HashSet<PathBuf>> = Mutex::new(HashSet::new());
    let failed: Mutex<Vec<String>> = Mutex::new(Vec::new());
    report(0, total);
    let pool = crate::scan::worker_pool().num_threads(GLB_PARALLEL.min(rayon::current_num_threads()).max(1)).build().map_err(|e| e.to_string())?;
    let written = pool.install(|| {
        jobs.par_iter()
            .filter(|(name, source)| {
                if cancel.load(Ordering::Relaxed) {
                    return false;
                }
                let started = Instant::now();
                let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| build(source))).unwrap_or_else(|_| Err("panicked".into()));
                let ok = match result {
                    Ok(bytes) => {
                        let path = {
                            let mut reserved = reserved.lock().unwrap();
                            let path = unused_glb_path(dest, name, &reserved);
                            reserved.insert(path.clone());
                            path
                        };
                        let _ = std::fs::create_dir_all(dest);
                        match std::fs::write(&path, &bytes) {
                            Ok(()) => {
                                tracelog!("[catalog] glb {}: {} KB in {} ms", name, bytes.len() / 1024, started.elapsed().as_millis());
                                true
                            }
                            Err(err) => {
                                applog!("[catalog] glb write {}: {}", path.display(), err);
                                false
                            }
                        }
                    }
                    Err(err) => {
                        applog!("[catalog] glb {}: {}", name, err);
                        false
                    }
                };
                if !ok {
                    failed.lock().unwrap().push(name.clone());
                }
                report(done.fetch_add(1, Ordering::Relaxed) + 1, total);
                ok
            })
            .count()
    });
    tracelog!("[catalog] glb: {} / {} models in {} ms", written, total, t.elapsed().as_millis());
    Ok((written, failed.into_inner().unwrap()))
}

pub fn unused_glb_path(dest: &Path, name: &str, reserved: &HashSet<PathBuf>) -> PathBuf {
    let name = super::folder_name(name);
    let mut path = dest.join(format!("{}.glb", name));
    let mut n = 2;
    while reserved.contains(&path) || path.exists() {
        path = dest.join(format!("{} ({}).glb", name, n));
        n += 1;
    }
    path
}

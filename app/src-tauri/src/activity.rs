use std::sync::LazyLock;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::time::{Duration, Instant};

const QUIET_MS: u64 = 1500;
const POLL: Duration = Duration::from_millis(50);

static START: LazyLock<Instant> = LazyLock::new(Instant::now);
static RUNNING: AtomicUsize = AtomicUsize::new(0);
static ENDED_MS: AtomicU64 = AtomicU64::new(0);

fn now_ms() -> u64 {
    START.elapsed().as_millis() as u64
}

fn is_quiet(running: usize, ended: u64, now: u64) -> bool {
    running == 0 && now >= ended + QUIET_MS
}

struct Working;

impl Working {
    fn begin() -> Working {
        RUNNING.fetch_add(1, Ordering::SeqCst);
        Working
    }
}

impl Drop for Working {
    fn drop(&mut self) {
        ENDED_MS.store(now_ms(), Ordering::SeqCst);
        RUNNING.fetch_sub(1, Ordering::SeqCst);
    }
}

pub(crate) fn spawn_blocking<T: Send + 'static>(run: impl FnOnce() -> T + Send + 'static) -> tauri::async_runtime::JoinHandle<T> {
    let working = Working::begin();
    tauri::async_runtime::spawn_blocking(move || {
        let _working = working;
        run()
    })
}

pub(crate) fn wait_until_quiet(cancel: &AtomicBool) -> bool {
    wait_until_quiet_while(&|| !cancel.load(Ordering::Relaxed))
}

pub(crate) fn wait_until_quiet_while(wanted: &dyn Fn() -> bool) -> bool {
    while wanted() {
        if is_quiet(RUNNING.load(Ordering::SeqCst), ENDED_MS.load(Ordering::SeqCst), now_ms()) {
            return true;
        }
        std::thread::sleep(POLL);
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn it_is_quiet_only_a_while_after_the_last_work() {
        assert!(is_quiet(0, 0, QUIET_MS));
        assert!(!is_quiet(1, 0, QUIET_MS));
        assert!(!is_quiet(0, 100, 100 + QUIET_MS / 2));
        assert!(is_quiet(0, 100, 100 + QUIET_MS));
        assert!(!wait_until_quiet(&AtomicBool::new(true)));
    }
}

use std::io::{self, Read, Seek, SeekFrom};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

pub(crate) struct Stoppable<'a, R> {
    pub(crate) inner: R,
    pub(crate) cancel: &'a AtomicBool,
}

impl<R: Read> Read for Stoppable<'_, R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if self.cancel.load(Ordering::Relaxed) {
            return Err(io::Error::other("cancelled"));
        }
        self.inner.read(buf)
    }
}

impl<R: Seek> Seek for Stoppable<'_, R> {
    fn seek(&mut self, pos: SeekFrom) -> io::Result<u64> {
        self.inner.seek(pos)
    }
}

pub(crate) fn run_quiet(mut cmd: Command, cancel: &AtomicBool) -> bool {
    const MAX_WAIT: Duration = Duration::from_millis(50);
    let Ok(mut child) = cmd.stdout(Stdio::null()).stderr(Stdio::null()).spawn() else { return false };
    let mut wait = Duration::from_millis(1);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return status.success(),
            Ok(None) if !cancel.load(Ordering::Relaxed) => {
                std::thread::sleep(wait);
                wait = (wait * 2).min(MAX_WAIT);
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return false;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{Stoppable, run_quiet};
    use crate::tools::create_command;
    use std::io::Read;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::time::{Duration, Instant};

    #[test]
    fn a_reader_stops_in_the_middle() {
        let cancel = AtomicBool::new(false);
        let mut reader = Stoppable { inner: std::io::repeat(1), cancel: &cancel };
        assert_eq!(reader.read(&mut [0; 8]).unwrap(), 8);
        cancel.store(true, Ordering::Relaxed);
        assert!(std::io::copy(&mut reader, &mut std::io::sink()).is_err());
    }

    #[test]
    fn a_running_command_is_stopped() {
        let mut cmd = create_command(if cfg!(windows) { "ping" } else { "sleep" });
        if cfg!(windows) {
            cmd.args(["-n", "60", "127.0.0.1"]);
        } else {
            cmd.arg("60");
        }
        let cancel = AtomicBool::new(false);
        let started = Instant::now();
        std::thread::scope(|scope| {
            scope.spawn(|| {
                std::thread::sleep(Duration::from_millis(200));
                cancel.store(true, Ordering::Relaxed);
            });
            assert!(!run_quiet(cmd, &cancel));
        });
        assert!(started.elapsed() >= Duration::from_millis(200));
        assert!(started.elapsed() < Duration::from_secs(20));
    }
}

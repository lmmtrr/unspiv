use std::path::Path;
use std::time::Duration;

use unityfs::pressure::{self, Shortage};

use crate::error::CommandError;

const POLL: Duration = Duration::from_millis(50);
const DISK_POLLS: u32 = 20;
const RECOVERY: Duration = Duration::from_secs(3);
const OWN_PERCENT: u64 = 65;
const WEBVIEW_PERCENT: u64 = 50;
const STOP_PERCENT: u64 = 85;
const RESUME_PERCENT: u64 = 70;
const SYSTEM_SHARE: u64 = 16;
const SMALL_USE: u64 = 1 << 30;
const DISK_RESERVE: u64 = 1 << 30;
const PACKET_MAX: usize = 256 << 20;

struct Usage {
    own: u64,
    limit: u64,
    free: u64,
    total: u64,
}

impl Usage {
    fn is_low(&self, was_low: bool) -> bool {
        let percent = if was_low { RESUME_PERCENT } else { STOP_PERCENT };
        let reserve = self.total / SYSTEM_SHARE * if was_low { 3 } else { 2 } / 2;
        self.own > self.limit / 100 * percent || (self.free < reserve && self.own > SMALL_USE)
    }

    fn room(&self) -> u64 {
        self.limit.saturating_sub(self.own)
    }
}

fn shortage_error(shortage: Shortage) -> CommandError {
    match shortage {
        Shortage::Memory => CommandError::new(CommandError::LOW_MEMORY, "not enough memory"),
        Shortage::Disk => CommandError::new(CommandError::LOW_DISK, "not enough disk space"),
    }
}

pub(crate) fn check_trips(before: u64) -> Result<(), CommandError> {
    pressure::tripped_since(before).map_or(Ok(()), |shortage| Err(shortage_error(shortage)))
}

pub(crate) fn guarded<T, E: Into<CommandError>>(run: impl FnOnce() -> Result<T, E>) -> Result<T, CommandError> {
    let before = pressure::trips();
    let result = run();
    check_trips(before)?;
    result.map_err(Into::into)
}

pub(crate) fn make_room(release: impl FnOnce()) {
    if !pressure::is_memory_low() {
        return;
    }
    release();
    let started = std::time::Instant::now();
    while pressure::is_memory_low() && started.elapsed() < RECOVERY {
        std::thread::sleep(POLL);
    }
}

pub(crate) fn check_packet(len: usize) -> Result<(), CommandError> {
    if len > PACKET_MAX { Err(CommandError::new(CommandError::TOO_LARGE, format!("{} MB of data for the view", len >> 20))) } else { Ok(()) }
}

pub(crate) fn require_disk(dir: &Path, size: u64) -> Result<(), CommandError> {
    match system::free_disk(dir) {
        Some(free) if free < size.saturating_add(DISK_RESERVE) => Err(shortage_error(Shortage::Disk)),
        _ => Ok(()),
    }
}

pub(crate) fn limit_workers() {
    if let Err(e) = unspiv_core::scan::worker_pool().build_global() {
        applog!("[resources] worker threads keep their priority: {}", e);
    }
}

pub(crate) fn watch(temp: std::path::PathBuf) {
    let Some(total) = system::total_memory() else { return };
    let limit = total / 100 * OWN_PERCENT;
    if let Err(e) = system::limit_own_process(limit) {
        applog!("[resources] no memory limit for the app: {}", e);
    }
    let run = move || {
        let mut low = false;
        for turn in 0u32.. {
            if let Some((own, free)) = system::memory_use() {
                let usage = Usage { own, limit, free, total };
                low = usage.is_low(low);
                pressure::set_memory(low, usage.room());
            }
            if turn % DISK_POLLS == 0 {
                pressure::set_disk_low(system::free_disk(&temp).is_some_and(|free| free < DISK_RESERVE));
            }
            std::thread::sleep(POLL);
        }
    };
    if let Err(e) = std::thread::Builder::new().name("resources".to_string()).spawn(run) {
        applog!("[resources] no memory watch: {}", e);
    }
}

#[cfg(windows)]
pub(crate) fn limit_webview(window: &tauri::WebviewWindow) {
    let limited = window.with_webview(|platform| {
        let browser = || unsafe {
            let mut pid = 0;
            platform.controller().CoreWebView2()?.BrowserProcessId(&mut pid)?;
            windows_core::Result::Ok(pid)
        };
        let result = browser().map_err(|e| e.to_string()).and_then(|pid| {
            let total = system::total_memory().ok_or("unknown memory size")?;
            system::limit_process_tree(pid, total / 100 * WEBVIEW_PERCENT)
        });
        if let Err(e) = result {
            applog!("[resources] no memory limit for the webview: {}", e);
        }
    });
    if let Err(e) = limited {
        applog!("[resources] no memory limit for the webview: {}", e);
    }
}

#[cfg(not(windows))]
pub(crate) fn limit_webview(_window: &tauri::WebviewWindow) {}

#[cfg(windows)]
mod system {
    use std::mem::{size_of, zeroed};
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;

    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW, TH32CS_SNAPPROCESS};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT, JOB_OBJECT_LIMIT_JOB_MEMORY, JOB_OBJECT_LIMIT_PROCESS_MEMORY, JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation, SetInformationJobObject,
    };
    use windows_sys::Win32::System::ProcessStatus::{K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS, PROCESS_MEMORY_COUNTERS_EX};
    use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE};

    fn system_memory() -> Option<MEMORYSTATUSEX> {
        unsafe {
            let mut status: MEMORYSTATUSEX = zeroed();
            status.dwLength = size_of::<MEMORYSTATUSEX>() as u32;
            (GlobalMemoryStatusEx(&mut status) != 0).then_some(status)
        }
    }

    pub fn total_memory() -> Option<u64> {
        system_memory().map(|s| s.ullTotalPhys)
    }

    pub fn memory_use() -> Option<(u64, u64)> {
        let free = system_memory()?.ullAvailPhys;
        unsafe {
            let mut counters: PROCESS_MEMORY_COUNTERS_EX = zeroed();
            let size = size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32;
            let read = K32GetProcessMemoryInfo(GetCurrentProcess(), (&raw mut counters).cast::<PROCESS_MEMORY_COUNTERS>(), size);
            (read != 0).then_some((counters.PrivateUsage as u64, free))
        }
    }

    pub fn free_disk(dir: &Path) -> Option<u64> {
        let dir = dir.ancestors().find(|d| d.is_dir())?;
        let wide: Vec<u16> = dir.as_os_str().encode_wide().chain([0]).collect();
        let mut free = 0;
        let read = unsafe { GetDiskFreeSpaceExW(wide.as_ptr(), &mut free, std::ptr::null_mut(), std::ptr::null_mut()) };
        (read != 0).then_some(free)
    }

    fn failed(what: &str) -> String {
        format!("{}: {}", what, std::io::Error::last_os_error())
    }

    fn job(flags: JOB_OBJECT_LIMIT, limit: u64) -> Result<HANDLE, String> {
        unsafe {
            let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if job.is_null() {
                return Err(failed("CreateJobObject"));
            }
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = zeroed();
            info.BasicLimitInformation.LimitFlags = flags;
            info.ProcessMemoryLimit = limit as usize;
            info.JobMemoryLimit = limit as usize;
            let size = size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32;
            if SetInformationJobObject(job, JobObjectExtendedLimitInformation, (&raw const info).cast(), size) == 0 {
                let error = failed("SetInformationJobObject");
                CloseHandle(job);
                return Err(error);
            }
            Ok(job)
        }
    }

    pub fn limit_own_process(limit: u64) -> Result<(), String> {
        let job = job(JOB_OBJECT_LIMIT_PROCESS_MEMORY | JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK, limit)?;
        if unsafe { AssignProcessToJobObject(job, GetCurrentProcess()) } == 0 {
            return Err(failed("AssignProcessToJobObject"));
        }
        Ok(())
    }

    fn assign(job: HANDLE, pid: u32) -> Result<(), String> {
        unsafe {
            let process = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid);
            if process.is_null() {
                return Err(failed("OpenProcess"));
            }
            let assigned = AssignProcessToJobObject(job, process) != 0;
            let result = if assigned { Ok(()) } else { Err(failed("AssignProcessToJobObject")) };
            CloseHandle(process);
            result
        }
    }

    fn assign_alone(pid: u32, limit: u64) -> Result<(), String> {
        let job = job(JOB_OBJECT_LIMIT_PROCESS_MEMORY, limit)?;
        let result = assign(job, pid);
        unsafe { CloseHandle(job) };
        result
    }

    fn processes() -> Vec<(u32, u32)> {
        let mut found = Vec::new();
        unsafe {
            let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if snapshot == INVALID_HANDLE_VALUE {
                return found;
            }
            let mut entry: PROCESSENTRY32W = zeroed();
            entry.dwSize = size_of::<PROCESSENTRY32W>() as u32;
            let mut more = Process32FirstW(snapshot, &mut entry) != 0;
            while more {
                found.push((entry.th32ProcessID, entry.th32ParentProcessID));
                more = Process32NextW(snapshot, &mut entry) != 0;
            }
            CloseHandle(snapshot);
        }
        found
    }

    pub fn limit_process_tree(root: u32, limit: u64) -> Result<(), String> {
        let job = job(JOB_OBJECT_LIMIT_JOB_MEMORY, limit)?;
        assign(job, root)?;
        for (pid, _) in processes().into_iter().filter(|(_, parent)| *parent == root) {
            if let Err(e) = assign(job, pid).or_else(|_| assign_alone(pid, limit)) {
                applog!("[resources] webview process {} is not limited: {}", pid, e);
            }
        }
        Ok(())
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        const ROLE: &str = "UNSPIV_TEST_MEMORY_LIMIT";
        const LIMIT: u64 = 512 << 20;

        #[test]
        fn a_limited_process_cannot_take_more_memory() {
            if std::env::var_os(ROLE).is_some() {
                limit_own_process(LIMIT).unwrap();
                assert!(Vec::<u8>::new().try_reserve_exact(LIMIT as usize / 4).is_ok());
                assert!(Vec::<u8>::new().try_reserve_exact(LIMIT as usize * 2).is_err());
                return;
            }
            let name = std::thread::current().name().unwrap().to_string();
            let output = std::process::Command::new(std::env::current_exe().unwrap()).args(["--exact", &name]).env(ROLE, "1").output().unwrap();
            assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stdout));
            assert!(String::from_utf8_lossy(&output.stdout).contains("1 passed"));
        }

        #[test]
        fn a_running_process_can_be_limited() {
            let mut child = std::process::Command::new("ping").args(["-n", "30", "127.0.0.1"]).stdout(std::process::Stdio::null()).spawn().unwrap();
            let limited = limit_process_tree(child.id(), LIMIT);
            child.kill().unwrap();
            child.wait().unwrap();
            limited.unwrap();
        }

        #[test]
        fn a_process_of_another_job_can_be_limited() {
            let start = || std::process::Command::new("ping").args(["-n", "30", "127.0.0.1"]).stdout(std::process::Stdio::null()).spawn().unwrap();
            let (mut root, mut child) = (start(), start());
            let shared = job(JOB_OBJECT_LIMIT_JOB_MEMORY, LIMIT).unwrap();
            let other = job(JOB_OBJECT_LIMIT_JOB_MEMORY, LIMIT).unwrap();
            let prepared = assign(shared, root.id()).and_then(|_| assign(other, child.id()));
            let joined = assign(shared, child.id());
            let limited = assign_alone(child.id(), LIMIT);
            for process in [&mut root, &mut child] {
                process.kill().unwrap();
                process.wait().unwrap();
            }
            unsafe {
                CloseHandle(shared);
                CloseHandle(other);
            }
            prepared.unwrap();
            assert!(joined.is_err());
            limited.unwrap();
        }

        #[test]
        fn memory_and_disk_can_be_read() {
            let (own, free) = memory_use().unwrap();
            assert!(own > 0 && free < total_memory().unwrap());
            assert!(free_disk(&std::env::temp_dir().join("missing/dir")).unwrap() > 0);
        }
    }
}

#[cfg(not(windows))]
mod system {
    use std::path::Path;

    pub fn total_memory() -> Option<u64> {
        None
    }

    pub fn memory_use() -> Option<(u64, u64)> {
        None
    }

    pub fn free_disk(_dir: &Path) -> Option<u64> {
        None
    }

    pub fn limit_own_process(_limit: u64) -> Result<(), String> {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const GB: u64 = 1 << 30;

    fn is_low(own: u64, free: u64, was_low: bool) -> bool {
        Usage { own: own * GB, limit: 10 * GB, free: free * GB, total: 16 * GB }.is_low(was_low)
    }

    #[test]
    fn memory_is_low_near_the_limit_or_when_the_system_runs_out() {
        assert!(!is_low(8, 6, false));
        assert!(is_low(9, 6, false));
        assert!(is_low(3, 0, false));
        assert!(!is_low(1, 0, false));
        assert!(is_low(8, 6, true));
        assert!(!is_low(6, 6, true));
    }

    #[test]
    fn huge_packets_and_full_disks_are_refused() {
        assert!(check_packet(PACKET_MAX).is_ok());
        assert_eq!(check_packet(PACKET_MAX + 1).unwrap_err().code, CommandError::TOO_LARGE);
        #[cfg(windows)]
        assert_eq!(require_disk(&std::env::temp_dir(), u64::MAX).unwrap_err().code, CommandError::LOW_DISK);
    }
}

use std::fs;
use std::path::Path;
use std::sync::OnceLock;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use crate::seven_zip::{self, SevenZipProgress};
use crate::stoppable::{Stoppable, run_quiet};
use crate::{unitypackage, zip_names};

pub(crate) fn create_command(program: &str) -> std::process::Command {
    #[cfg_attr(not(target_os = "windows"), allow(unused_mut))]
    let mut cmd = std::process::Command::new(program);
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    cmd
}

pub(crate) fn extract_archive(path: &str, temp_dir: &Path, ext: &str, progress: &SevenZipProgress, cancel: &AtomicBool) -> Result<(), String> {
    if ext == "7z" {
        return seven_zip::extract(Path::new(path), temp_dir, progress, cancel).map_err(|e| format!("Failed to extract 7Z: {}", e));
    }
    if ext == "unitypackage" {
        return unitypackage::extract(Path::new(path), temp_dir, cancel).map_err(|e| format!("Failed to extract unitypackage: {}", e));
    }
    match zip_names::extract_non_ascii(Path::new(path), temp_dir, cancel) {
        Ok(true) => return Ok(()),
        Ok(false) => {}
        Err(e) if cancel.load(Ordering::Relaxed) || e.contains("unsafe path") => return Err(e),
        Err(e) => applog!("Failed to extract {:?} with decoded names: {}", path, e),
    }
    let tar = || {
        let mut cmd = create_command("tar");
        cmd.arg("-xf").arg(path).arg("-C").arg(temp_dir);
        run_quiet(cmd, cancel)
    };
    let windows = cfg!(target_os = "windows");
    let os_success = match ext {
        "zip" if windows => tar(),
        "zip" => {
            let mut unzip = create_command("unzip");
            unzip.arg("-q").arg(path).arg("-d").arg(temp_dir);
            run_quiet(unzip, cancel) || tar()
        }
        _ => false,
    };
    if os_success {
        return Ok(());
    }
    if cancel.load(Ordering::Relaxed) {
        return Err("cancelled".to_string());
    }
    match ext {
        "zip" => {
            let file =
                fs::File::open(path).map_err(|e| format!("Failed to open ZIP file: {}", e))?;
            let mut archive =
                zip::ZipArchive::new(Stoppable { inner: file, cancel }).map_err(|e| format!("Failed to read ZIP: {}", e))?;
            archive
                .extract(temp_dir)
                .map_err(|e| format!("Failed to extract ZIP: {}", e))?;
        }
        _ => unreachable!(),
    }
    Ok(())
}

pub(crate) fn archive_ext(path: &Path) -> Option<String> {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_lowercase())
        .filter(|e| matches!(e.as_str(), "zip" | "7z" | "unitypackage"))
}

const MAX_REDIRECTS: usize = 10;

fn http_client() -> Result<&'static reqwest::blocking::Client, String> {
    static CLIENT: OnceLock<reqwest::blocking::Client> = OnceLock::new();
    if let Some(client) = CLIENT.get() {
        return Ok(client);
    }
    let policy = reqwest::redirect::Policy::custom(|attempt| {
        let downgrade = attempt.url().scheme() == "http" && attempt.previous().last().is_some_and(|prev| prev.scheme() == "https");
        if attempt.previous().len() > MAX_REDIRECTS {
            attempt.error("Too many redirects")
        } else if !is_http_scheme(attempt.url()) {
            attempt.error("Redirect to unsupported scheme")
        } else if downgrade {
            attempt.error("Redirect from https to http")
        } else {
            attempt.follow()
        }
    });
    let client = reqwest::blocking::Client::builder()
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36")
        .connect_timeout(Duration::from_secs(30))
        .timeout(Duration::from_secs(600))
        .redirect(policy)
        .build()
        .map_err(|e| format!("Failed to create HTTP client: {}", e))?;
    Ok(CLIENT.get_or_init(|| client))
}

fn is_http_scheme(url: &url::Url) -> bool {
    matches!(url.scheme(), "http" | "https")
}

pub(crate) fn http_get(url: &str) -> Result<reqwest::blocking::Response, String> {
    let parsed = url::Url::parse(url).map_err(|e| format!("Invalid URL: {}", e))?;
    if !is_http_scheme(&parsed) {
        return Err(format!("Unsupported URL scheme: {}", parsed.scheme()));
    }
    let response = http_client()?.get(parsed).send().map_err(|e| format!("Request failed: {}", e))?;
    let status = response.status();
    if !status.is_success() {
        return Err(format!("HTTP error: {}", status));
    }
    Ok(response)
}

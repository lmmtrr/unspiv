use std::path::PathBuf;

use unspiv_core::unity::UnityScanner;
use unspiv_core::{ScanOptions, Scanner, scan_paths};

fn names(out: &unspiv_core::ScanOutput) -> Vec<String> {
    let mut v: Vec<String> = out.index.records.iter().map(|r| r.path.clone()).chain(out.index.ignored.iter().map(|f| f.path.clone())).collect();
    v.sort();
    v
}

#[test]
fn mixed_drop_does_not_walk_parent_of_dropped_file() {
    let base = std::env::temp_dir().join(format!("unspiv-scan-paths-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&base);
    std::fs::create_dir_all(base.join("dir")).unwrap();
    std::fs::create_dir_all(base.join("other")).unwrap();
    for f in ["dir/a.txt", "dropped.txt", "sibling.txt", "other/b.txt"] {
        std::fs::write(base.join(f), b"x").unwrap();
    }
    let scanners: [&dyn Scanner; 1] = [&UnityScanner];
    let paths: Vec<PathBuf> = vec![base.join("dir"), base.join("dropped.txt")];
    let out = scan_paths(&paths, &scanners, &ScanOptions { cache_dir: None, jobs: 0, cancel: None }, &|_, _| {});
    let _ = std::fs::remove_dir_all(&base);
    assert_eq!(names(&out), vec!["dir/a.txt".to_string(), "dropped.txt".to_string()]);
}

struct ByteScanner;

impl Scanner for ByteScanner {
    fn id(&self) -> &'static str {
        "bytes"
    }

    fn sniff(&self, _path: &std::path::Path, _head: &[u8]) -> bool {
        true
    }

    fn scan(&self, _path: &std::path::Path, _record: &mut unspiv_core::FileRecord) -> Result<(), String> {
        Ok(())
    }

    fn scan_bytes(&self, _path: &std::path::Path, bytes: &[u8], record: &mut unspiv_core::FileRecord) -> Result<(), String> {
        record.provides.push(String::from_utf8_lossy(bytes).into_owned());
        Ok(())
    }
}

#[test]
fn packed_files_are_scanned_cached_and_merged() {
    use unspiv_core::scan::{PackedSource, scan_packed};
    let base = std::env::temp_dir().join(format!("unspiv-scan-packed-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&base);
    std::fs::create_dir_all(base.join("dir")).unwrap();
    std::fs::write(base.join("dir/loose.bin"), b"x").unwrap();
    let files = vec![("b/two.bin".to_string(), 2), ("a/one.bin".to_string(), 1)];
    let read = |path: &str| if path.contains("one") { Ok(b"one".to_vec()) } else { Err("broken".to_string()) };
    let cache = base.join("cache");
    let scan = |name: &str, stamp: u64| {
        let root = base.join(name);
        scan_packed(&PackedSource { root: &root, stamp, files: &files, read: &read, cancel: None }, &ByteScanner, Some(&cache), &|_, _| {})
    };
    let first = scan("mount1", 7);
    let again = scan("mount2", 7);
    let changed = scan("mount2", 8);
    let scanners: [&dyn Scanner; 1] = [&ByteScanner];
    let root = std::fs::canonicalize(&base).unwrap();
    let root = PathBuf::from(root.to_string_lossy().trim_start_matches(r"\\?\"));
    let loose = scan_paths(&[base.join("dir")], &scanners, &ScanOptions { cache_dir: None, jobs: 0, cancel: None }, &|_, _| {});
    let mut packed = scan("mount3", 9);
    packed.index.root = root.join("mount3");
    let merged = loose.merge(packed);
    let _ = std::fs::remove_dir_all(&base);
    assert_eq!((first.scanned, again.scanned, again.reused, changed.scanned), (2, 0, 2, 2));
    assert_eq!(again.index.root, base.join("mount2"));
    assert_eq!(first.index.records[0].provides, ["one"]);
    assert_eq!(first.index.records[1].error.as_deref(), Some("broken"));
    assert_eq!(merged.index.root, root);
    assert_eq!(names(&merged), ["dir/loose.bin", "mount3/a/one.bin", "mount3/b/two.bin"]);
}

use std::path::PathBuf;

use unspiv_core::index::{INDEX_FORMAT, IgnoredFile, ImageUse, Rig, SkinnedMesh, PlacedModel, SubAsset, UnsetMesh, cache_file_in};
use unspiv_core::{FileRecord, Index};

fn sample() -> Index {
    let full = FileRecord {
        path: "a/b/モデル.bundle".to_string(),
        size: u64::MAX,
        mtime: -5,
        engine: "unity".to_string(),
        provides: vec!["cab-1".to_string(), String::new()],
        requires: vec!["cab-2".to_string()],
        types: vec![("Texture2D".to_string(), 3), ("Mesh".to_string(), u32::MAX)],
        hints: vec!["spine".to_string()],
        asset_name: Some("name".to_string()),
        objects: vec![SubAsset { file: "CAB-1".to_string(), path_id: i64::MIN, class_id: -1, name: "tex".to_string() }],
        skeletons: vec!["skel".to_string()],
        slot_prefabs: vec!["a_body".to_string()],
        rig: Some(Rig { bones: 40, body_words: 3, avatar: true }),
        meshes: vec![SkinnedMesh { name: "mesh".to_string(), bones: 40, size: u64::MAX }],
        unset_meshes: vec![UnsetMesh { name: "body".to_string(), bones: u32::MAX }],
        image_uses: vec![ImageUse { key: 1, path_id: i64::MIN }],
        prefabs: vec![SubAsset { file: "CAB-1".to_string(), path_id: 9, class_id: 1, name: "hero".to_string() }],
        placed: vec![PlacedModel { object: SubAsset { file: "level1".to_string(), path_id: 3, class_id: 1, name: "rival".to_string() }, active: true, looks: u64::MAX, shape: 7 }],
        shapes: vec![u64::MAX, 1],
        error: Some("bad".to_string()),
    };
    let empty = FileRecord { path: "c.uasset".to_string(), mtime: 1_797_153_749, engine: "unreal".to_string(), ..Default::default() };
    Index {
        format: INDEX_FORMAT,
        root: PathBuf::from(r"C:\data\root"),
        records: vec![full, empty],
        ignored: vec![IgnoredFile { path: "x.uexp".to_string(), size: 7, mtime: i64::MAX, cri: Some("acb".to_string()) }],
    }
}

fn temp_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("unspiv-index-cache-{}-{}", name, std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn cache_round_trips() {
    let dir = temp_dir("round");
    let index = sample();
    let file = cache_file_in(&dir, &index.root);
    std::fs::write(file.with_extension("json"), b"{}").unwrap();
    index.save(&file).unwrap();
    let loaded = Index::load(&file).unwrap();
    assert_eq!(serde_json::to_value(&loaded).unwrap(), serde_json::to_value(&index).unwrap());
    assert!(!file.with_extension("json").exists());
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn an_older_cache_is_read_without_the_rig_data() {
    let dir = temp_dir("older");
    let index = Index { format: 12, ..sample() };
    let file = cache_file_in(&dir, &index.root);
    index.save(&file).unwrap();
    let loaded = Index::load(&file).unwrap();
    assert_eq!((loaded.format, loaded.records.len(), &loaded.ignored), (12, 2, &vec![IgnoredFile { cri: None, ..index.ignored[0].clone() }]));
    let (old, new) = (&index.records[0], &loaded.records[0]);
    assert_eq!((&new.slot_prefabs, &new.error, &new.rig, new.meshes.len(), new.unset_meshes.len()), (&old.slot_prefabs, &old.error, &None, 0, 0));
    Index { format: 11, ..sample() }.save(&file).unwrap();
    assert!(Index::load(&file).is_none());
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn an_older_cache_looks_into_unknown_files_once_more() {
    let dir = temp_dir("cri");
    let (data, cache) = (dir.join("data"), dir.join("cache"));
    std::fs::create_dir_all(&data).unwrap();
    std::fs::write(data.join("voice.b"), b"AFS2\x02\x04\x02\0").unwrap();
    let options = unspiv_core::ScanOptions { cache_dir: Some(cache.clone()), jobs: 0, cancel: None };
    let scan = || unspiv_core::scan_paths(std::slice::from_ref(&data), &[], &options, &|_, _| {}).index;
    let index = scan();
    assert_eq!(index.ignored[0].cri.as_deref(), Some("awb"));
    let file = cache_file_in(&cache, &index.root);
    Index { format: 20, ..index }.save(&file).unwrap();
    assert_eq!(Index::load(&file).unwrap().ignored[0].cri, None);
    assert_eq!(scan().ignored[0].cri.as_deref(), Some("awb"));
    assert_eq!(Index::load(&file).unwrap().ignored[0].cri.as_deref(), Some("awb"));
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn damaged_cache_is_ignored() {
    let dir = temp_dir("damaged");
    let index = sample();
    let file = cache_file_in(&dir, &index.root);
    index.save(&file).unwrap();
    let bytes = std::fs::read(&file).unwrap();
    for cut in [0, 8, bytes.len() / 2, bytes.len() - 1] {
        std::fs::write(&file, &bytes[..cut]).unwrap();
        assert!(Index::load(&file).is_none(), "truncated at {cut}");
    }
    let mut extra = bytes.clone();
    extra.push(0);
    std::fs::write(&file, &extra).unwrap();
    assert!(Index::load(&file).is_none());
    let mut huge = bytes[..9].to_vec();
    huge.extend_from_slice(&[0xff; 9]);
    huge.push(0x01);
    std::fs::write(&file, &huge).unwrap();
    assert!(Index::load(&file).is_none());
    std::fs::remove_dir_all(&dir).unwrap();
}

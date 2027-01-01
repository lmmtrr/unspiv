use std::alloc::{GlobalAlloc, Layout, System};

pub mod seeds;

const MAX_ALLOCATION: usize = 512 << 20;

struct Limited;

unsafe impl GlobalAlloc for Limited {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        if layout.size() > MAX_ALLOCATION { std::ptr::null_mut() } else { unsafe { System.alloc(layout) } }
    }

    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        if layout.size() > MAX_ALLOCATION { std::ptr::null_mut() } else { unsafe { System.alloc_zeroed(layout) } }
    }

    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        if new_size > MAX_ALLOCATION { std::ptr::null_mut() } else { unsafe { System.realloc(ptr, layout, new_size) } }
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        unsafe { System.dealloc(ptr, layout) }
    }
}

#[global_allocator]
static ALLOCATOR: Limited = Limited;

pub fn unity_bundle(data: &[u8]) {
    let Ok(bundle) = unityfs::BundleFile::open(data.to_vec().into()) else { return };
    for i in 0..bundle.nodes.len().min(8) {
        let _ = bundle.read_node(i);
        let _ = bundle.read_node_range(i, 0, 256);
        let _ = bundle.read_node_range(i, 1, u64::MAX);
    }
}

pub fn unity_serialized(data: &[u8]) {
    let mut reader = unityfs::Reader::new(data.to_vec(), unityfs::UnityVersion::default());
    let file = unityfs::SerializedFile::read(&mut reader);
    for object in file.objects.iter().take(16) {
        let mut reader = unityfs::Reader { data: file.data.clone(), pos: 0, endian: file.endian, unity_version: file.unity_version.clone() };
        for (skip, packed) in [(&[][..], &[][..]), (&["m_Values", "m_Target"][..], &[][..]), (&[][..], &["m_Values"][..])] {
            reader.pos = 0;
            let _ = object.read_typetree_with(&mut reader, &file.ref_types, skip, packed);
        }
        reader.pos = 0;
        let _ = object.read_name(&mut reader, &file.ref_types);
    }
}

pub fn unreal_pak(data: &[u8]) {
    let Ok(pak) = unrealfs::pak::PakFile::parse(data, None) else { return };
    for entry in pak.entries.iter().take(16) {
        let _ = pak.relative_path(entry);
        let _ = pak.read(entry);
    }
}

pub fn unreal_iostore(data: &[u8]) {
    thread_local! {
        static DIR: tempfile::TempDir = tempfile::tempdir().unwrap();
    }
    DIR.with(|dir| {
        let utoc = dir.path().join("fuzz.utoc");
        std::fs::write(&utoc, data).unwrap();
        std::fs::write(dir.path().join("fuzz.ucas"), data).unwrap();
        let Ok(store) = unrealfs::iostore::IoStore::open(&utoc) else { return };
        for file in store.files.iter().take(16) {
            let _ = store.relative_path(&file.path);
            let _ = store.read(file.chunk);
        }
        for chunk in 0..4 {
            let _ = store.read(chunk);
            let _ = store.read_range(chunk, 1, 64);
        }
    });
}

pub fn unreal_usmap(data: &[u8]) {
    let Ok(mappings) = unrealfs::usmap::Mappings::parse(data) else { return };
    for name in mappings.structs.keys().take(16) {
        for index in [0, 1, usize::from(u16::MAX)] {
            let _ = mappings.property_at(name, index);
        }
    }
}

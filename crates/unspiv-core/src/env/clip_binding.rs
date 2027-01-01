use std::collections::HashSet;

use std::path::Path;
use std::sync::{Mutex, PoisonError};

use unityfs::metadata::Metadata;
use unityfs::objectreader::ObjectReader;
use unityfs::UnityValue;

const CLIP_TYPE_ID: i32 = 74;
const WINDOW: usize = 16 << 20;
const PAGE: usize = 4096;

const ANIMATOR_TYPE_ID: i32 = 95;
const MONO_BEHAVIOUR_TYPE_ID: i32 = 114;
const MUSCLES: std::ops::Range<i64> = 14..1000;
const TRANSFORM_TYPE_ID: i32 = 4;
const LEGACY_CURVE_FIELDS: [&str; 5] = ["m_RotationCurves", "m_PositionCurves", "m_ScaleCurves", "m_EulerCurves", "m_FloatCurves"];

#[derive(Debug, Default, Clone)]
pub struct ClipBindings {
    pub paths: HashSet<u32>,
    pub fields: HashSet<u32>,
    pub humanoid: bool,
    pub muscles: bool,
    pub names: Vec<String>,
    pub moves: bool,
    pub path_id: i64,
    pub clips: Vec<ClipBindings>,
}

impl ClipBindings {
    pub fn read(path: &Path) -> Result<Self, String> {
        let meta = Metadata::open(path)?.numbered();
        let mut out = Self::default();
        for entry in &meta.files {
            let mut objects: Vec<&ObjectReader> = entry.file.objects.iter().filter(|o| o.class_id == CLIP_TYPE_ID).collect();
            objects.sort_by_key(|o| o.byte_start);
            for window in windows(&objects) {
                let (start, end) = (window[0].byte_start, end_of(window[window.len() - 1]));
                load(meta.stored_bytes(entry, start as u64, (end - start) as u64));
                for obj in window {
                    let clip = meta.parse_object(entry, obj, &meta.object_bytes(entry, obj)?, &["m_MuscleClip"])?;
                    out.add(Self::of_clip(&clip, obj.path_id));
                }
                meta.forget_before(entry, end as u64);
            }
        }
        Ok(out)
    }

    fn of_clip(clip: &UnityValue, path_id: i64) -> Self {
        let mut one = Self { path_id, ..Self::default() };
        if let Some(name) = clip.get("m_Name").and_then(UnityValue::as_str).filter(|n| !n.is_empty()) {
            one.names.push(name.to_string());
        }
        for field in LEGACY_CURVE_FIELDS {
            let Some(UnityValue::Array(curves)) = clip.get(field) else { continue };
            for path in curves.iter().filter_map(|c| c.get("path").and_then(UnityValue::as_str)).filter(|p| !p.is_empty()) {
                one.paths.insert(crc32fast::hash(path.as_bytes()));
            }
            one.moves |= field != "m_FloatCurves" && !curves.is_empty();
        }
        let bindings = match clip.get("m_ClipBindingConstant").and_then(|c| c.get("genericBindings")) {
            Some(UnityValue::Array(bindings)) => bindings.as_slice(),
            _ => &[],
        };
        for b in bindings {
            let path = b.get("path").and_then(UnityValue::as_i64).unwrap_or(0) as u32;
            let type_id = b.get("typeID").and_then(UnityValue::as_i32).unwrap_or(-1);
            if type_id == MONO_BEHAVIOUR_TYPE_ID {
                one.fields.extend(b.get("attribute").and_then(UnityValue::as_i64).map(|a| a as u32));
            }
            one.moves |= type_id == TRANSFORM_TYPE_ID;
            one.muscles |= path == 0 && type_id == ANIMATOR_TYPE_ID && b.get("attribute").and_then(UnityValue::as_i64).is_some_and(|a| MUSCLES.contains(&a));
            if path != 0 {
                one.paths.insert(path);
            } else if type_id == ANIMATOR_TYPE_ID {
                one.humanoid = true;
                one.moves = true;
            }
        }
        one
    }

    pub fn add(&mut self, clip: Self) {
        self.paths.extend(&clip.paths);
        self.fields.extend(&clip.fields);
        self.names.extend(clip.names.iter().cloned());
        self.humanoid |= clip.humanoid;
        self.muscles |= clip.muscles;
        self.moves |= clip.moves;
        self.clips.push(clip);
    }

    pub fn alternatives(&self) -> &[Self] {
        if self.clips.iter().filter(|c| c.moves).count() > 1 { &self.clips } else { &[] }
    }

    pub fn touches(&self, in_model: impl Fn(&u32) -> bool) -> bool {
        self.humanoid || self.paths.is_empty() || self.paths.iter().any(in_model)
    }

    pub fn matches(&self, model_paths: &HashSet<u32>, model_humanoid: bool) -> bool {
        if self.humanoid && model_humanoid {
            return true;
        }
        if self.paths.is_empty() {
            return false;
        }
        let hit = self.paths.iter().filter(|p| model_paths.contains(p)).count();
        hit * 2 >= self.paths.len()
    }

    pub fn is_made_for(&self, model_paths: &HashSet<u32>, model_humanoid: bool) -> bool {
        let hit = self.paths.iter().filter(|p| model_paths.contains(p)).count();
        (model_humanoid || !self.muscles) && hit * 3 > self.paths.len() * 2
    }
}

fn end_of(obj: &ObjectReader) -> usize {
    obj.byte_start.saturating_add(obj.byte_size)
}

fn windows<'a, 'b>(objects: &'a [&'b ObjectReader]) -> Vec<&'a [&'b ObjectReader]> {
    let mut out = Vec::new();
    let mut from = 0;
    for i in 1..=objects.len() {
        if objects.get(i).is_none_or(|next| end_of(next) - objects[from].byte_start > WINDOW) {
            out.push(&objects[from..i]);
            from = i;
        }
    }
    out
}

static DISK: Mutex<()> = Mutex::new(());

fn load(bytes: &[u8]) {
    let _turn = DISK.lock().unwrap_or_else(PoisonError::into_inner);
    prefetch(bytes);
    std::hint::black_box(bytes.iter().step_by(PAGE).fold(0u8, |sum, b| sum ^ b));
}

#[cfg(windows)]
fn prefetch(bytes: &[u8]) {
    use windows_sys::Win32::System::Memory::{PrefetchVirtualMemory, WIN32_MEMORY_RANGE_ENTRY};
    use windows_sys::Win32::System::Threading::GetCurrentProcess;
    let range = WIN32_MEMORY_RANGE_ENTRY { VirtualAddress: bytes.as_ptr() as *mut _, NumberOfBytes: bytes.len() };
    unsafe { PrefetchVirtualMemory(GetCurrentProcess(), 1, &range, 0) };
}

#[cfg(not(windows))]
fn prefetch(_bytes: &[u8]) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_clip_is_made_for_a_model_that_has_most_of_its_bones() {
        let model: HashSet<u32> = (1..=20).collect();
        let clip = |paths: std::ops::RangeInclusive<u32>, muscles: bool| ClipBindings { paths: paths.collect(), humanoid: muscles, muscles, ..Default::default() };
        assert!(clip(1..=20, false).is_made_for(&model, false));
        assert!(clip(1..=29, false).is_made_for(&model, false));
        assert!(!clip(1..=30, false).is_made_for(&model, false));
        assert!(clip(19..=20, true).is_made_for(&model, true));
        assert!(!clip(19..=20, true).is_made_for(&model, false));
        assert!(!clip(30..=40, true).is_made_for(&model, true));
        assert!(!ClipBindings { humanoid: true, muscles: true, ..Default::default() }.is_made_for(&model, true));
        assert!(!ClipBindings::default().is_made_for(&model, true));
    }

    #[test]
    fn near_clips_are_loaded_together() {
        let object = |byte_start: usize, byte_size: usize| ObjectReader { byte_start, byte_size, path_id: 0, class_id: CLIP_TYPE_ID, serialized_type: None, version: 0 };
        let objects = [object(0, 10), object(16, WINDOW), object(WINDOW + 16, 10), object(WINDOW + 40, 10)];
        let refs: Vec<&ObjectReader> = objects.iter().collect();
        assert_eq!(windows(&refs).iter().map(|w| w.len()).collect::<Vec<_>>(), [1, 1, 2]);
        assert!(windows(&[]).is_empty());
    }
}

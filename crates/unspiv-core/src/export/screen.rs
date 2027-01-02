use std::collections::{HashMap, HashSet};
use std::hash::Hasher;
use std::path::{Path, PathBuf};

use rayon::prelude::*;

use super::{files_under, write_unique};
use crate::files::{move_file, same_content};
use crate::unity::model_files::ModelSearch;
use crate::workspace::{SHARE_DIR, Workspace};

#[derive(Clone)]
pub struct LinkedFile {
    pub path: PathBuf,
    pub objects: Option<HashMap<String, HashSet<i64>>>,
    pub fonts: HashSet<(String, i64)>,
    pub deps: Vec<PathBuf>,
    pub name_sources: Vec<PathBuf>,
}

type ObjectKey = (PathBuf, String, i64);

pub fn shared_fonts(screens: &[Vec<LinkedFile>]) -> HashSet<ObjectKey> {
    let mut seen = HashSet::new();
    let mut shared = HashSet::new();
    for f in screens.iter().flatten() {
        for (file, id) in &f.fonts {
            let key = (f.path.clone(), file.clone(), *id);
            if !seen.insert(key.clone()) {
                shared.insert(key);
            }
        }
    }
    shared
}

impl LinkedFile {
    pub fn split(self, shared: &HashSet<ObjectKey>) -> (Option<Self>, Option<Self>) {
        let Some(objects) = &self.objects else { return (Some(self), None) };
        let part = |wanted: bool| {
            let mut kept: HashMap<String, HashSet<i64>> = HashMap::new();
            for (file, ids) in objects {
                let ids: HashSet<i64> = ids.iter().copied().filter(|&id| shared.contains(&(self.path.clone(), file.clone(), id)) == wanted).collect();
                if !ids.is_empty() {
                    kept.insert(file.clone(), ids);
                }
            }
            (!kept.is_empty()).then(|| Self { objects: Some(kept), ..self.clone() })
        };
        (part(false), part(true))
    }
}

pub struct ScreenPlan {
    pub name: String,
    search: ModelSearch,
    files: Vec<LinkedFile>,
}

fn linked_file(ws: &Workspace, i: usize) -> LinkedFile {
    let index = &ws.graph.index;
    let path = |i: usize| index.abs_path(&index.records[i]);
    let record = &index.records[i];
    let is_image_source = |&f: &usize| f != i && ["Texture2D", "SpriteAtlas"].iter().any(|t| index.records[f].has_type(t));
    let deps = if record.has_type("Sprite") { ws.graph.closure(i).0.into_iter().filter(is_image_source).map(path).collect() } else { Vec::new() };
    let name_sources = if record.has_type("AnimationClip") { crate::unity::clip_name_sources(&ws.graph, i).into_iter().map(path).collect() } else { Vec::new() };
    LinkedFile { path: path(i), objects: None, fonts: HashSet::new(), deps, name_sources }
}

impl ScreenPlan {
    pub fn new(ws: &Workspace, e: &crate::CatalogEntry, name: String, known: &mut HashMap<usize, LinkedFile>) -> Self {
        let mut records = e.files_to_open(&ws.graph).0;
        records.retain(|&i| i != e.root);
        records.insert(0, e.root);
        let files = records.iter().map(|&i| known.entry(i).or_insert_with(|| linked_file(ws, i)).clone()).collect();
        Self { name, search: ModelSearch::new(&ws.graph, &records, None), files }
    }

    pub fn files(&self) -> Vec<LinkedFile> {
        let Some(parts) = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| self.search.run_screen())).unwrap_or(None) else {
            return self.files.clone();
        };
        self.files
            .iter()
            .filter_map(|f| {
                let mut objects: HashMap<String, HashSet<i64>> = HashMap::new();
                for (file, id) in parts.objects.get(&f.path)? {
                    objects.entry(file.clone()).or_default().insert(*id);
                }
                Some(LinkedFile { objects: Some(objects), fonts: parts.fonts.get(&f.path).cloned().unwrap_or_default(), ..f.clone() })
            })
            .collect()
    }
}

fn is_font(path: &Path) -> bool {
    path.extension().is_some_and(|e| ["ttf", "otf", "ttc"].iter().any(|font| e.eq_ignore_ascii_case(font)))
}

fn content_key(path: &Path) -> Option<(u64, u64)> {
    let data = std::fs::read(path).ok()?;
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    hasher.write(&data);
    Some((data.len() as u64, hasher.finish()))
}

fn split_screen(file: &Path) -> Option<(PathBuf, PathBuf)> {
    let mut parts = file.components();
    let screen = PathBuf::from(parts.next()?.as_os_str());
    Some((screen, parts.as_path().to_path_buf()))
}

pub fn place_screens(from: &Path, parent: &Path) -> usize {
    let mut files = files_under(from);
    files.sort_by_key(|f| (f.as_os_str().len() - split_screen(f).map_or(0, |(screen, _)| screen.as_os_str().len()), f.clone()));
    let keys: Vec<Option<(u64, u64)>> = files.par_iter().map(|f| is_font(f).then(|| content_key(&from.join(f))).flatten()).collect();
    let mut groups: Vec<Vec<usize>> = Vec::new();
    let mut by_key: HashMap<(u64, u64), usize> = HashMap::new();
    for (i, key) in keys.iter().enumerate() {
        match key.and_then(|k| by_key.get(&k)) {
            Some(&g) if same_content(&from.join(&files[groups[g][0]]), &from.join(&files[i])) => groups[g].push(i),
            _ => {
                if let Some(k) = key {
                    by_key.entry(*k).or_insert(groups.len());
                }
                groups.push(vec![i]);
            }
        }
    }
    let place = |file: &Path, screen: &Path, rel: &Path| -> bool {
        let to = parent.join(screen).join(rel);
        let Some(dir) = to.parent() else { return false };
        if !to.exists() {
            return std::fs::create_dir_all(dir).is_ok() && move_file(&from.join(file), &to);
        }
        let Some(name) = rel.file_name() else { return false };
        std::fs::read(from.join(file)).is_ok_and(|data| write_unique(dir, &name.to_string_lossy(), &data))
    };
    let mut written = 0;
    for group in groups {
        let parts: Vec<(PathBuf, PathBuf)> = group.iter().filter_map(|&i| split_screen(&files[i])).collect();
        let Some((first, rel)) = parts.first() else { continue };
        let screen = if parts.iter().any(|(screen, _)| screen != first) { Path::new(SHARE_DIR) } else { first };
        written += place(&files[group[0]], screen, rel) as usize;
    }
    written
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_font_of_several_screens_is_placed_once_and_images_stay_with_their_screen() {
        let dir = tempfile::tempdir().unwrap();
        let export = || {
            let from = dir.path().join(".export");
            for (file, data) in [("fox/bg.png", "one"), ("fox/a.ttf", "a"), ("fox/b.ttf", "b"), ("owl/bg.png", "one"), ("owl/a.ttf", "a"), ("owl/c.otf", "c"), ("_shared/c.otf", "d")] {
                let to = from.join(file);
                std::fs::create_dir_all(to.parent().unwrap()).unwrap();
                std::fs::write(to, data).unwrap();
            }
            place_screens(&from, &dir.path().join("out"));
            std::fs::remove_dir_all(from).unwrap();
            files_under(&dir.path().join("out")).iter().map(|f| f.to_string_lossy().replace('\\', "/")).collect::<Vec<_>>()
        };
        let expected = ["_shared/a.ttf", "_shared/c.otf", "fox/b.ttf", "fox/bg.png", "owl/bg.png", "owl/c.otf"];
        assert_eq!(export(), expected);
        assert_eq!(export(), expected);
    }

    fn linked(path: &str, ids: Option<&[i64]>, fonts: &[i64]) -> LinkedFile {
        let objects = ids.map(|ids| HashMap::from([("cab".to_string(), ids.iter().copied().collect())]));
        LinkedFile { path: path.into(), objects, fonts: fonts.iter().map(|&id| ("cab".to_string(), id)).collect(), deps: Vec::new(), name_sources: Vec::new() }
    }

    fn ids(f: Option<LinkedFile>) -> Vec<i64> {
        let mut ids: Vec<i64> = f.and_then(|f| f.objects).into_iter().flat_map(|o| o.into_values().flatten()).collect();
        ids.sort();
        ids
    }

    #[test]
    fn only_fonts_of_several_screens_are_shared() {
        let screens = [vec![linked("ui", Some(&[1, 2, 4]), &[2]), linked("fox", Some(&[9]), &[9])], vec![linked("ui", Some(&[2, 3, 4]), &[2]), linked("owl", Some(&[9]), &[9])]];
        let shared = shared_fonts(&screens);
        let split: Vec<(Vec<i64>, Vec<i64>)> = screens.into_iter().flatten().map(|f| f.split(&shared)).map(|(own, common)| (ids(own), ids(common))).collect();
        assert_eq!(split, [(vec![1, 4], vec![2]), (vec![9], vec![]), (vec![3, 4], vec![2]), (vec![9], vec![])]);
    }

    #[test]
    fn a_file_with_unknown_uses_stays_whole() {
        let (own, common) = linked("fox", None, &[]).split(&HashSet::new());
        assert!(own.is_some_and(|f| f.objects.is_none()) && common.is_none());
    }
}

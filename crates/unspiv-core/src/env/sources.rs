use std::collections::HashSet;
use std::path::PathBuf;

use rayon::prelude::*;
use unityfs::assets::AssetManager;
use unityfs::player::is_player_data;

pub fn open_sources<T: Send>(
    paths: &[PathBuf],
    parts: &[bool],
    open: impl Fn(&PathBuf) -> T + Sync,
    assets_of: impl Fn(&T) -> Option<&AssetManager> + Sync,
    open_reachable: impl Fn(&PathBuf, HashSet<(String, i64)>) -> T + Sync,
) -> Vec<T> {
    let is_main = |i: usize| i == 0 || parts.get(i).copied().unwrap_or(false);
    let mut loaded: Vec<Option<T>> = paths.par_iter().enumerate().map(|(i, path)| (is_main(i) || !is_player_data(path)).then(|| open(path))).collect();
    if loaded.iter().any(Option::is_none) {
        let targets: HashSet<(String, i64)> = loaded.iter().flatten().filter_map(&assets_of).flat_map(AssetManager::external_targets).collect();
        for (path, slot) in paths.iter().zip(&mut loaded) {
            slot.get_or_insert_with(|| open_reachable(path, targets.clone()));
        }
    }
    loaded.into_iter().flatten().collect()
}

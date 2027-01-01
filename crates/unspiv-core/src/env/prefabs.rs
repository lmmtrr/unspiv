use std::collections::{HashMap, HashSet};

use crate::catalog::natural_cmp;

pub struct Prefab<M> {
    pub name: String,
    pub parts: Vec<(String, M)>,
    pub skinned: bool,
    pub model_file: bool,
}

pub fn overlapping_prefabs<M: Eq + std::hash::Hash>(prefabs: &[Prefab<M>]) -> HashSet<usize> {
    let mut order: Vec<usize> = (0..prefabs.len()).collect();
    order.sort_by(|&a, &b| natural_cmp(&prefabs[a].name, &prefabs[b].name).then(a.cmp(&b)));
    let mut signatures = HashSet::new();
    let shown: Vec<usize> = order
        .into_iter()
        .filter(|&i| {
            let mut names: Vec<&str> = prefabs[i].parts.iter().map(|(name, _)| name.as_str()).collect();
            names.sort_unstable();
            names.dedup();
            !prefabs[i].skinned || signatures.insert(names)
        })
        .collect();
    let meshes: HashMap<usize, HashSet<&M>> = shown.iter().map(|&i| (i, prefabs[i].parts.iter().map(|(_, mesh)| mesh).collect())).collect();
    let names: HashSet<String> = shown.iter().map(|&i| prefabs[i].name.to_lowercase()).collect();
    let is_covered = |i: usize| {
        if high_detail_name(&prefabs[i].name).is_some_and(|high| names.contains(&high)) {
            return true;
        }
        shown.iter().any(|&other| {
            if i == other || !prefabs[other].skinned {
                return false;
            }
            let (part, whole) = (&meshes[&i], &meshes[&other]);
            let shared = part.intersection(whole).count();
            if prefabs[i].model_file && !prefabs[other].model_file {
                return shared * 2 > part.len();
            }
            part.len() < whole.len() && shared == part.len()
        })
    };
    let kept: HashSet<usize> = shown.iter().copied().filter(|&i| !is_covered(i)).collect();
    (0..prefabs.len()).filter(|i| !kept.contains(i)).collect()
}

fn high_detail_name(name: &str) -> Option<String> {
    let name = name.to_lowercase();
    let high: Vec<&str> = name.split('_').map(|token| if token == "low" { "high" } else { token }).collect();
    Some(high.join("_")).filter(|high| *high != name)
}

#[cfg(test)]
mod tests {
    use super::{Prefab, overlapping_prefabs};

    fn prefab(name: &str, parts: &[(&str, u32)], skinned: bool, model_file: bool) -> Prefab<u32> {
        Prefab { name: name.into(), parts: parts.iter().map(|(n, m)| (n.to_string(), *m)).collect(), skinned, model_file }
    }

    fn kept(prefabs: &[Prefab<u32>]) -> Vec<&str> {
        let dropped = overlapping_prefabs(prefabs);
        (0..prefabs.len()).filter(|i| !dropped.contains(i)).map(|i| prefabs[i].name.as_str()).collect()
    }

    #[test]
    fn one_variant_is_kept_and_its_sources_are_dropped() {
        let parts = [("body", 1), ("coat", 2), ("face", 3)];
        let prefabs = [
            prefab("outfit_b", &parts, true, false),
            prefab("outfit_a", &parts, true, false),
            prefab("source", &[("body", 1), ("coat", 2), ("eye", 4)], true, true),
            prefab("coat", &[("coat", 2)], false, false),
        ];
        assert_eq!(kept(&prefabs), ["outfit_a"]);
    }

    #[test]
    fn low_detail_prefabs_give_way_to_their_high_detail_counterpart() {
        let prefabs = [
            prefab("head_high_00", &[("head", 1), ("eye", 2)], true, false),
            prefab("head_low_00", &[("head", 3)], true, false),
            prefab("prop_low_00", &[("prop", 4)], true, false),
        ];
        assert_eq!(kept(&prefabs), ["head_high_00", "prop_low_00"]);
    }

    #[test]
    fn different_models_and_repeated_props_are_kept() {
        let prefabs = [
            prefab("a", &[("body", 1), ("coat", 2), ("hat", 5)], true, false),
            prefab("b", &[("body", 1), ("coat", 2), ("face", 3)], true, false),
            prefab("rock", &[("rock", 9)], false, false),
            prefab("rock", &[("rock", 9)], false, false),
        ];
        assert_eq!(kept(&prefabs), ["a", "b", "rock", "rock"]);
    }
}

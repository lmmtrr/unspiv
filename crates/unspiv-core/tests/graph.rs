mod common;

use common::*;

#[test]
fn resolves_deps_missing_and_builtin() {
    let g = graph(vec![
        unity("a").provides(&["cab-a"]).requires(&["cab-b", "cab-x", "unity default resources", "library/unity_builtin_extra"]),
        unity("b").provides(&["cab-b"]),
    ]);
    let (a, b) = (index_of(&g, "a"), index_of(&g, "b"));
    assert_eq!(g.deps(a), [b]);
    assert_eq!(g.missing(a), ["cab-x"]);
    assert_eq!(g.referrers(b), [a]);
    assert!(g.referrers(a).is_empty());
    assert_eq!(g.roots().collect::<Vec<_>>(), [a]);
}

#[test]
fn own_key_is_not_a_dependency() {
    let g = graph(vec![unity("a").provides(&["k"]).requires(&["k"])]);
    assert!(g.deps(0).is_empty());
    assert!(g.missing(0).is_empty());
}

#[test]
fn duplicate_keys_resolve_to_nearest_folder() {
    let g = graph(vec![
        unity("x/one/model").requires(&["shared"]),
        unity("x/two/model").requires(&["shared"]),
        unity("x/one/tex").provides(&["shared"]),
        unity("x/two/tex").provides(&["shared"]),
        unity("y/model").requires(&["shared"]),
    ]);
    assert_eq!(paths(&g, g.deps(index_of(&g, "x/one/model"))), ["x/one/tex"]);
    assert_eq!(paths(&g, g.deps(index_of(&g, "x/two/model"))), ["x/two/tex"]);
    assert_eq!(paths(&g, g.deps(index_of(&g, "y/model"))), ["x/one/tex"]);
    assert_eq!(g.providers_of("shared").len(), 2);
}

#[test]
fn closure_is_transitive_and_survives_cycles() {
    let g = graph(vec![
        unity("root").requires(&["a", "b"]),
        unity("a").provides(&["a"]).requires(&["c", "gone2"]),
        unity("b").provides(&["b"]).requires(&["c", "gone1"]),
        unity("c").provides(&["c"]).requires(&["a"]),
    ]);
    let (files, missing) = g.closure(index_of(&g, "root"));
    let mut got = paths(&g, &files);
    assert_eq!(got[0], "root");
    got.sort();
    assert_eq!(got, ["a", "b", "c", "root"]);
    assert_eq!(missing, ["gone1", "gone2"]);
    let (many, _) = g.closure_many(&[index_of(&g, "b"), index_of(&g, "a"), index_of(&g, "b")]);
    let mut many = paths(&g, &many);
    many.sort();
    assert_eq!(many, ["a", "b", "c"]);
}

#[test]
fn roots_of_shared_dependency() {
    let g = graph(vec![
        unity("m1").requires(&["mid"]),
        unity("m2").requires(&["mid"]),
        unity("mid").provides(&["mid"]).requires(&["leaf"]),
        unity("leaf").provides(&["leaf"]),
    ]);
    assert_eq!(paths(&g, &g.roots_of(index_of(&g, "leaf"))), ["m1", "m2"]);
    assert!(g.roots_of(index_of(&g, "m1")).is_empty());
}

#[test]
fn resolve_by_path_name_and_substring() {
    let g = graph(vec![unity("dir/Chara_A.bundle"), unity("dir/chara_b.bundle"), unity("other/item.bundle")]);
    assert_eq!(paths(&g, &g.resolve("chara_a.BUNDLE")), ["dir/Chara_A.bundle"]);
    assert_eq!(paths(&g, &g.resolve("dir\\chara_b.bundle")), ["dir/chara_b.bundle"]);
    assert_eq!(paths(&g, &g.resolve("chara")), ["dir/Chara_A.bundle", "dir/chara_b.bundle"]);
    assert!(g.resolve("nothing").is_empty());
}

#[test]
fn clip_name_sources_follow_referrers_then_similar_siblings() {
    let g = graph(vec![
        unity("chars/hero_clips").provides(&["cab-clips"]).types(&[("AnimationClip", 3)]),
        unity("chars/hero_controller").provides(&["cab-ctrl"]).requires(&["cab-clips"]).types(&[("AnimatorController", 1)]),
        unity("chars/hero_prefab").requires(&["cab-ctrl", "cab-mesh"]).types(&[("Transform", 40), ("Avatar", 1)]),
        unity("chars/hero_mesh").provides(&["cab-mesh"]).types(&[("Mesh", 2)]),
        unity("chars/villain_model").requires(&["cab-vmesh"]).types(&[("Transform", 30), ("Avatar", 1)]),
        unity("chars/villain_mesh").provides(&["cab-vmesh"]).types(&[("Mesh", 1)]),
        unity("chars/hero_skin").types(&[("Transform", 10)]),
        unity("chars/hero_texture").types(&[("Texture2D", 4)]),
        unity("other/hero_model").types(&[("Transform", 40), ("Avatar", 1)]),
    ]);
    let sources = unspiv_core::unity::clip_name_sources(&g, index_of(&g, "chars/hero_clips"));
    assert_eq!(paths(&g, &sources), ["chars/hero_prefab", "chars/hero_mesh", "chars/villain_model", "chars/villain_mesh", "chars/hero_skin", "other/hero_model"]);
}

#[test]
fn clip_name_sources_reach_other_folders_nearest_first() {
    let g = graph(vec![
        unity("game/motion/hero/hero_clips").types(&[("AnimationClip", 3)]),
        unity("game/motion/hero/hero_events").types(&[("MonoBehaviour", 1)]),
        unity("other/model/hero_model").types(&[("Transform", 40), ("Avatar", 1)]),
        unity("game/model/villain_model").types(&[("Transform", 40), ("Avatar", 1)]),
        unity("game/model/hero_model").requires(&["cab-mesh"]).types(&[("Transform", 40), ("Avatar", 1)]),
        unity("game/mesh/hero_mesh").provides(&["cab-mesh"]).types(&[("Mesh", 2)]),
        unity("game/motion/shared_rig").types(&[("Transform", 5)]),
        unity("game/model/hero_skin").types(&[("Transform", 10)]),
    ]);
    let sources = unspiv_core::unity::clip_name_sources(&g, index_of(&g, "game/motion/hero/hero_clips"));
    assert_eq!(paths(&g, &sources), ["game/motion/shared_rig", "game/model/hero_model", "game/mesh/hero_mesh", "game/model/villain_model", "game/model/hero_skin", "other/model/hero_model"]);
}

#[test]
fn missing_files_are_linked_by_the_objects_they_should_contain() {
    const IDS: [i64; 3] = [1 << 40, -(1 << 41), 1 << 42];
    let model = |path: &str, transforms: u32| unity(path).types(&[("GameObject", 10), ("SkinnedMeshRenderer", 1), ("Mesh", 1), ("Transform", transforms)]);
    let link = |wanted: &[i64]| {
        let mut g = graph(vec![model("model", 100).requires(&["cab-renamed"]), model("scene", 400), unity("other")]);
        let objects = [(index_of(&g, "model"), vec![]), (index_of(&g, "scene"), vec![IDS[0], IDS[1], 5]), (index_of(&g, "other"), vec![IDS[0]])];
        let objects = objects.into_iter().map(|(i, ids)| (i, ids.into_iter().collect())).collect();
        unspiv_core::unity::links::link_missing_by(&mut g, &objects, |_| [("cab-renamed".to_string(), wanted.iter().copied().collect())].into());
        g
    };
    let g = link(&IDS[..2]);
    let model = index_of(&g, "model");
    assert_eq!(paths(&g, g.deps(model)), ["scene"]);
    assert!(g.missing(model).is_empty());
    let found = detect(&g, &[&unspiv_core::unity::Model3dDetector]);
    assert_eq!(ids(&found), ["model"]);
    let partial = link(&IDS);
    assert_eq!(paths(&partial, partial.deps(model)), ["scene"]);
    assert_eq!(partial.missing(model), ["cab-renamed"]);
    let sequential = link(&[5]);
    assert!(sequential.deps(model).is_empty());
}

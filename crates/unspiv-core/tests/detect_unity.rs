mod common;

use common::*;
use unspiv_core::unity::detect::{hide_other_models, is_hidden, model3d_category};
use unspiv_core::unity::scan::{HINT_LIVE2D, HINT_MODEL_FILE, HINT_SPINE, HINT_UNREAD_IMAGE_USES};
use unspiv_core::unity::{AssetFileDetector, Model2dDetector, Model3dDetector};
use unspiv_core::Detector;

const ALL: &[&dyn Detector] = &[&Model3dDetector, &Model2dDetector, &AssetFileDetector];

fn prefab(path: &str) -> Rec {
    unity(path).types(&[("GameObject", 10), ("SkinnedMeshRenderer", 1)])
}

#[test]
fn model3d_needs_root_renderer_and_mesh_in_closure() {
    let g = graph(vec![
        prefab("chara/body").requires(&["mesh", "gone"]),
        unity("chara/mesh").provides(&["mesh"]).types(&[("Mesh", 1)]),
        prefab("nomesh/body"),
        unity("static/prop").types(&[("GameObject", 1), ("MeshRenderer", 1), ("Mesh", 1)]),
        unity("noren/obj").types(&[("GameObject", 1), ("Mesh", 1)]),
        unity("used/scene").requires(&["inner"]),
        prefab("used/inner").provides(&["inner"]).types(&[("Mesh", 1)]),
    ]);
    let found = detect(&g, &[&Model3dDetector]);
    let mut got = ids(&found);
    got.sort();
    assert_eq!(got, ["chara/body", "static/prop"]);
    let e = entry(&found, "chara/body");
    assert_eq!((e.kind.as_str(), e.file_count, e.missing_count), ("model3d", 2, 1));
}

#[test]
fn particle_effects_without_a_mesh_are_not_models() {
    let g = graph(vec![unity("spark").types(&[("GameObject", 3), ("ParticleSystem", 2)])]);
    assert!(detect(&g, &[&Model3dDetector]).is_empty());
}

#[test]
fn model3d_skips_closures_with_2d_content() {
    let g = graph(vec![
        prefab("l2d/prefab").requires(&["moc"]).types(&[("Mesh", 1)]),
        unity("l2d/moc").provides(&["moc"]).hint(HINT_LIVE2D),
        prefab("ui/prefab").requires(&["atlas"]).types(&[("Mesh", 1)]),
        unity("ui/atlas").provides(&["atlas"]).types(&[("Sprite", 3), ("SpriteAtlas", 1), ("RectTransform", 2)]),
    ]);
    assert!(detect(&g, &[&Model3dDetector]).is_empty());
}

#[test]
fn model3d_category_rules() {
    let character = unity("c").types(&[("SkinnedMeshRenderer", 2), ("Animator", 1), ("Transform", 60), ("MeshRenderer", 3)]);
    let g = graph(vec![
        character,
        unity("few_bones").types(&[("SkinnedMeshRenderer", 2), ("Animator", 1), ("Transform", 49)]),
        unity("timeline").types(&[("SkinnedMeshRenderer", 2), ("Animation", 1), ("Transform", 60), ("PlayableDirector", 1)]),
        unity("stage").types(&[("SkinnedMeshRenderer", 2), ("Animator", 1), ("Transform", 60), ("MeshRenderer", 100)]),
        unity("no_anim").types(&[("SkinnedMeshRenderer", 2), ("Transform", 60)]),
    ]);
    let cats: Vec<&str> = g.index.records.iter().map(model3d_category).collect();
    assert_eq!(cats, ["character", "other", "other", "other", "other"]);
}

#[test]
fn other_models_are_hidden_next_to_characters() {
    let hero = || unity("hero").types(&[("GameObject", 60), ("SkinnedMeshRenderer", 1), ("Animator", 1), ("Transform", 60), ("Mesh", 1)]);
    let prop = |path: &str| unity(path).types(&[("GameObject", 1), ("MeshRenderer", 1), ("Mesh", 1)]);
    let image = || unity("image").types(&[("Texture2D", 1)]).object("cab", 1, 28, "image");
    let shown = |g: &unspiv_core::DepGraph| {
        let mut found = detect(g, ALL);
        hide_other_models(&mut found, |e| e.id == "dropped");
        found.iter().filter(|e| !is_hidden(e)).map(|e| e.id.clone()).collect::<Vec<_>>()
    };
    assert_eq!(shown(&graph(vec![hero(), prop("prop"), prop("dropped"), image()])), ["dropped", "hero", "image#cab#1"]);
    assert_eq!(shown(&graph(vec![prop("prop"), image()])), ["image#cab#1", "prop"]);
}

#[test]
fn characters_need_a_body_or_an_avatar() {
    let model = |path: &str| unity(path).types(&[("SkinnedMeshRenderer", 1), ("Animator", 1), ("Transform", 60)]);
    let g = graph(vec![
        model("humanoid").rig(40, 8, false),
        model("creature").rig(40, 0, true),
        model("small_creature").rig(8, 3, false),
        model("curtain").rig(40, 0, false),
        model("shield").rig(1, 0, true),
        model("effect").rig(40, 8, true).types(&[("ParticleSystem", 31)]),
    ]);
    let cats: Vec<&str> = g.index.records.iter().map(model3d_category).collect();
    assert_eq!(cats, ["character", "character", "character", "other", "other", "other"]);
}

#[test]
fn body_words_are_read_from_bone_names() {
    use unspiv_core::unity::rig::body_words;
    let count = |names: &[&str]| body_words(names.iter().copied());
    assert_eq!(count(&["Bip001 L Thigh", "Bip001 R Thigh", "LeftUpperArm", "tail_01"]), 3);
    assert_eq!(count(&["左腕", "右腕", "頭"]), 2);
    assert_eq!(count(&["handle_01", "armor", "wheel_l", "cloth03", "Bone001"]), 1);
}

#[test]
fn a_prefab_with_unset_meshes_is_a_model() {
    let mut g = graph(vec![
        unity("hero").types(&[("GameObject", 9), ("SkinnedMeshRenderer", 2), ("Animator", 1), ("Transform", 60)]).unset_mesh("body", 30).unset_mesh("face", 3),
        unity("body").types(&[("Mesh", 1)]).mesh("body", 30, 100),
        unity("body_copy").types(&[("Mesh", 1), ("GameObject", 1)]).mesh("body", 30, 100),
        unity("other_rig").types(&[("Mesh", 1)]).mesh("body", 31, 100),
        unity("face_a").types(&[("Mesh", 1)]).mesh("face", 3, 50),
        unity("face_b").types(&[("Mesh", 1)]).mesh("face", 3, 60),
    ]);
    assert!(detect(&g, &[&Model3dDetector]).is_empty());
    unspiv_core::unity::links::link_unset_meshes(&mut g);
    let hero = index_of(&g, "hero");
    assert_eq!(paths(&g, g.deps(hero)), ["body"]);
    assert!(g.referrers(index_of(&g, "body")).is_empty());
    let found = detect(&g, &[&Model3dDetector]);
    assert_eq!(ids(&found), ["hero"]);
    assert_eq!(found[0].category.as_deref(), Some("character"));
}

#[test]
fn unset_meshes_of_different_sizes_are_linked_when_the_shape_is_the_same() {
    let mut g = graph(vec![
        unity("hero").types(&[("GameObject", 9), ("SkinnedMeshRenderer", 2)]).unset_mesh("face", 3).unset_mesh("hair", 9),
        unity("face_a").types(&[("Mesh", 1)]).mesh("face", 3, 60),
        unity("face_b").types(&[("Mesh", 1), ("GameObject", 1)]).mesh("face", 3, 50),
        unity("face_c").types(&[("Mesh", 1)]).mesh("face", 3, 50),
        unity("hair_a").types(&[("Mesh", 1)]).mesh("hair", 9, 70),
        unity("hair_b").types(&[("Mesh", 1)]).mesh("hair", 9, 80),
    ]);
    unspiv_core::unity::links::link_unset_meshes(&mut g);
    let hero = index_of(&g, "hero");
    assert!(g.deps(hero).is_empty());
    let shape = |path: &std::path::Path, _: &unspiv_core::index::UnsetMesh| vec![vec![vec![[f32::from(u8::from(path.ends_with("hair_b"))), 0.0, 0.0, 0.0, 0.0], [5.0; 5]]]];
    unspiv_core::unity::links::link_same_shapes_by(&mut g, &[hero], shape);
    assert_eq!(paths(&g, g.deps(hero)), ["face_c"]);
    let mut unread = graph(vec![unity("hero").unset_mesh("face", 3), unity("face_a").mesh("face", 3, 60), unity("face_b").mesh("face", 3, 50)]);
    unspiv_core::unity::links::link_same_shapes_by(&mut unread, &[0], |_, _| Vec::new());
    assert!(unread.deps(0).is_empty());
}

#[test]
fn shapes_are_asked_for_one_mesh_at_a_time_and_linked_when_all_are_known() {
    use unspiv_core::unity::links::{KnownShapes, link_known_shapes};
    let mut g = graph(vec![
        unity("hero").unset_mesh("face", 3).unset_mesh("hair", 9),
        unity("face_a").mesh("face", 3, 60),
        unity("face_b").mesh("face", 3, 50),
        unity("hair_a").mesh("hair", 9, 70),
        unity("hair_b").mesh("hair", 9, 80),
    ]);
    let mut known = KnownShapes::new();
    for file in ["face_b", "hair_a"] {
        let (mesh, _) = link_known_shapes(&mut g, &[0], &known).unwrap().read();
        assert!(g.deps(0).is_empty());
        assert!(file.starts_with(&mesh.name));
        known.insert(mesh, [index_of(&g, file)].into());
    }
    assert!(link_known_shapes(&mut g, &[0], &known).is_none());
    assert_eq!(paths(&g, g.deps(0)), ["face_b", "hair_a"]);
}

#[test]
fn the_most_common_shape_is_linked_when_three_files_have_it() {
    let linked = |kinds: &str| {
        let mut files = vec![unity("hero").unset_mesh("face", 3)];
        files.extend(kinds.char_indices().map(|(i, kind)| unity(&format!("{kind}{i}")).mesh("face", 3, 50 + i as u64)));
        let mut g = graph(files);
        let shape = |path: &std::path::Path, _: &unspiv_core::index::UnsetMesh| {
            let kind = path.to_string_lossy().bytes().next().unwrap();
            if kind == b'x' { Vec::new() } else { vec![vec![vec![[f32::from(kind), 0.0, 0.0, 0.0, 0.0], [500.0; 5]]]] }
        };
        unspiv_core::unity::links::link_same_shapes_by(&mut g, &[0], shape);
        paths(&g, g.deps(0)).join(",")
    };
    assert_eq!(linked("baaa"), "a1");
    assert_eq!(linked("aa"), "a0");
    assert_eq!(linked("baa"), "");
    assert_eq!(linked("aaabbb"), "");
    assert_eq!(linked("aaax"), "");
}

#[test]
fn meshes_look_the_same_despite_rounding_and_a_moved_submesh_border() {
    use unspiv_core::unity::links::looks_same;
    let row = |from: usize, to: usize| (from..to).map(|i| [i as f32, 0.0, 0.0, i as f32 / 64.0, 0.0]).collect::<Vec<_>>();
    let base = vec![row(0, 40), row(40, 64)];
    let moved = |by: [f32; 5]| base.iter().map(|s| s.iter().map(|p| std::array::from_fn(|k| p[k] + by[k])).collect()).collect::<Vec<Vec<[f32; 5]>>>();
    assert!(looks_same(&base, &moved([0.01, 0.0, 0.0, 0.0002, 0.0])));
    assert!(!looks_same(&base, &moved([0.0, 0.2, 0.0, 0.0, 0.0])));
    assert!(!looks_same(&base, &moved([0.0, 0.0, 0.0, 0.0, 0.01])));
    assert!(looks_same(&base, &vec![row(0, 41), row(41, 64)]));
    assert!(!looks_same(&base, &vec![row(40, 64), row(0, 40)]));
    assert!(!looks_same(&base, &vec![row(0, 40), row(40, 63)]));
    assert!(!looks_same(&base, &vec![row(0, 64)]));
}

#[test]
fn sprite_prefabs_are_2d_scenes() {
    let g = graph(vec![
        unity("page").requires(&["art"]).types(&[("GameObject", 2), ("SpriteRenderer", 1), ("Animator", 1)]),
        unity("art").provides(&["art"]).types(&[("Sprite", 1), ("Texture2D", 1)]),
        unity("no_image").types(&[("GameObject", 1), ("SpriteRenderer", 1)]),
        unity("room").requires(&["art"]).types(&[("GameObject", 9), ("SpriteRenderer", 3), ("MeshRenderer", 2), ("Mesh", 1)]),
    ]);
    let found = detect(&g, ALL);
    let models: Vec<(&str, Option<&str>)> = found.iter().filter(|e| e.kind == "model3d").map(|e| (e.id.as_str(), e.category.as_deref())).collect();
    assert_eq!(models, [("page", Some("2d")), ("room", Some("other"))]);
}

#[test]
fn images_of_a_sprite_prefab_stay_in_the_asset_list() {
    let g = graph(vec![
        unity("page").requires(&["art"]).types(&[("GameObject", 2), ("SpriteRenderer", 1)]),
        unity("art").provides(&["art"]).types(&[("Sprite", 1), ("Texture2D", 1)]),
    ]);
    assert_eq!(entry(&detect(&g, ALL), "art").kind, "assets");
}

#[test]
fn model2d_kinds_and_priority() {
    let g = graph(vec![
        unity("l2d").hint(HINT_LIVE2D).hint(HINT_SPINE),
        unity("spine").hint(HINT_SPINE),
        unity("ui").types(&[("Sprite", 1), ("SpriteAtlas", 1), ("RectTransform", 1)]),
        unity("sprite_only").types(&[("Sprite", 1), ("SpriteAtlas", 1)]),
        unreal("ue_spine").hint(HINT_SPINE),
    ]);
    let found = detect(&g, &[&Model2dDetector]);
    let kinds: Vec<(&str, &str)> = found.iter().map(|e| (e.id.as_str(), e.kind.as_str())).collect();
    assert_eq!(kinds, [("l2d", "live2d"), ("spine", "spine"), ("ui", "ugui")]);
    assert!(found.iter().all(|e| e.category.as_deref() == Some("2d")));
}

#[test]
fn spine_with_several_skeletons_splits_per_skeleton() {
    let g = graph(vec![
        unity("multi").hint(HINT_SPINE).skeletons(&["a.skel", "b.skel.bytes", "B.skel"]),
        unity("single").hint(HINT_SPINE).skeletons(&["s.skel"]),
    ]);
    let found = detect(&g, &[&Model2dDetector]);
    let scenes: Vec<(&str, &str, Option<&str>)> = found.iter().map(|e| (e.id.as_str(), e.name.as_str(), e.scene.as_deref())).collect();
    assert_eq!(scenes, [("multi#a", "a", Some("a")), ("multi#b", "b", Some("b")), ("single", "single", None)]);
    assert!(found.iter().all(|e| e.kind == "spine"));
}

#[test]
fn spine_files_in_their_own_bundles_are_one_entry() {
    let text = |path: &str| unity(path).types(&[("TextAsset", 1)]).object("CAB", 1, 49, "text");
    let image = |path: &str| unity(path).types(&[("Texture2D", 1)]).object("CAB", 1, 28, "image");
    let g = graph(vec![
        text("a/fox.atlas.unity3d").hint(HINT_SPINE),
        text("a/fox.skl.unity3d"),
        image("a/fox.unity3d"),
        text("a/owl.atlas.unity3d").hint(HINT_SPINE),
        text("a/owl.skel.unity3d").hint(HINT_SPINE),
        image("b/owl.unity3d"),
        text("a/moves.skl.unity3d"),
    ]);
    let found = detect(&g, ALL);
    let spines: Vec<(&str, &str, usize)> = found.iter().filter(|e| e.kind == "spine").map(|e| (e.id.as_str(), e.name.as_str(), e.file_count)).collect();
    assert_eq!(spines, [("a/fox.atlas.unity3d", "fox", 3), ("a/owl.atlas.unity3d", "owl", 2)]);
    let assets: Vec<&str> = found.iter().filter(|e| e.kind == "assets").map(|e| e.id.split('#').next().unwrap()).collect();
    assert_eq!(assets, ["b/owl.unity3d", "a/moves.skl.unity3d"]);
}

#[test]
fn live2d_with_several_models_splits_per_model() {
    let g = graph(vec![
        unity("multi").hint(HINT_LIVE2D).skeletons(&["fox", "owl"]),
        unity("single").hint(HINT_LIVE2D).skeletons(&["cat"]),
    ]);
    let found = detect(&g, &[&Model2dDetector]);
    let scenes: Vec<(&str, Option<&str>)> = found.iter().map(|e| (e.id.as_str(), e.scene.as_deref())).collect();
    assert_eq!(scenes, [("multi#fox", Some("fox")), ("multi#owl", Some("owl")), ("single", None)]);
    assert!(found.iter().all(|e| e.kind == "live2d"));
}

#[test]
fn model2d_keeps_outermost_candidate() {
    let g = graph(vec![
        unity("outer").hint(HINT_SPINE).requires(&["inner"]),
        unity("inner").provides(&["inner"]).hint(HINT_SPINE),
        unity("cycle_b").provides(&["cb"]).hint(HINT_SPINE).requires(&["ca"]),
        unity("cycle_a").provides(&["ca"]).hint(HINT_SPINE).requires(&["cb"]),
    ]);
    let found = detect(&g, &[&Model2dDetector]);
    assert_eq!(ids(&found), ["cycle_b", "outer"]);
    assert_eq!(entry(&found, "outer").file_count, 2);
}

#[test]
fn assets_exclude_files_inside_models() {
    let g = graph(vec![
        prefab("chara/body").requires(&["mesh", "tex"]),
        unity("chara/mesh").provides(&["mesh"]).types(&[("Mesh", 1)]),
        unity("chara/tex").provides(&["tex"]).types(&[("Texture2D", 1)]),
        unity("loose/tex").types(&[("Texture2D", 1)]),
        unity("loose/bgm").types(&[("AudioClip", 1)]),
        unity("loose/mesh").types(&[("Mesh", 1)]),
    ]);
    let found = detect(&g, ALL);
    let assets: Vec<&str> = found.iter().filter(|e| e.kind == "assets").map(|e| e.id.as_str()).collect();
    assert_eq!(assets, ["loose/bgm", "loose/tex"]);
    assert_eq!(entry(&found, "loose/tex").category.as_deref(), Some("asset"));
}

#[test]
fn assets_with_objects_split_per_object() {
    let g = graph(vec![
        unity("pack")
            .types(&[("Texture2D", 1), ("MonoBehaviour", 3)])
            .object("CAB-1", 10, 28, "face")
            .object("CAB-1", -5, 114, "config"),
        unity("data").types(&[("MonoBehaviour", 1)]).object("CAB-2", 1, 114, "only"),
    ]);
    let found = detect(&g, &[&AssetFileDetector]);
    let mut got = ids(&found);
    got.sort();
    assert_eq!(got, ["data#CAB-2#1", "pack#CAB-1#-5", "pack#CAB-1#10", "pack#monobehaviour"]);
    let unlisted = entry(&found, "pack#monobehaviour");
    assert!(unlisted.unlisted && unlisted.object.is_none());
    assert_eq!(entry(&found, "pack#CAB-1#10").name, "face");
}

#[test]
fn hash_only_file_uses_asset_name() {
    let g = graph(vec![
        unity("x/0123456789abcdef0123456789abcdef").types(&[("Texture2D", 1)]).asset_name("title_logo"),
        unity("x/icon_0123456789abcdef0123456789abcdef.bundle").types(&[("Texture2D", 1)]).asset_name("ignored"),
    ]);
    let found = detect(&g, &[&AssetFileDetector]);
    let names: Vec<&str> = found.iter().map(|e| e.name.as_str()).collect();
    assert_eq!(names, ["icon", "title_logo"]);
}

fn part(path: &str) -> Rec {
    unity(path).types(&[("GameObject", 10), ("SkinnedMeshRenderer", 1), ("Mesh", 1), ("Transform", 60)])
}

#[test]
fn model3d_merges_face_and_hair_into_body() {
    let g = graph(vec![
        part("m/chr_aaa-cstm-0001_body"),
        part("m/chr_aaa-cstm-0001_face").requires(&["baseface"]),
        part("m/chr_aaa-cstm-0001_hair"),
        part("m/chr_aaa-cstm-0002_body"),
        part("m/chr_aaa-base-0000_face").provides(&["baseface"]),
        part("m/chr_aaa-base-0000_hair"),
        part("m/chr_aaa-hair-0005_hair"),
        part("m/chr_bbb-base-0000_face"),
        part("m/chr_ccc-cstm-0001_body"),
        part("other/chr_aaa-base-0000_hair"),
    ]);
    let found = detect(&g, &[&Model3dDetector]);
    let mut got = ids(&found);
    got.sort();
    assert_eq!(
        got,
        ["m/chr_aaa-cstm-0001_body", "m/chr_aaa-cstm-0002_body", "m/chr_aaa-hair-0005_hair", "m/chr_bbb-base-0000_face", "m/chr_ccc-cstm-0001_body", "other/chr_aaa-base-0000_hair"]
    );
    let parts_of = |id: &str| paths(&g, &entry(&found, id).parts);
    assert_eq!(parts_of("m/chr_aaa-cstm-0001_body"), ["m/chr_aaa-cstm-0001_face", "m/chr_aaa-cstm-0001_hair"]);
    assert_eq!(parts_of("m/chr_aaa-cstm-0002_body"), ["m/chr_aaa-base-0000_face", "m/chr_aaa-base-0000_hair"]);
    assert!(parts_of("m/chr_ccc-cstm-0001_body").is_empty());
    let e = entry(&found, "m/chr_aaa-cstm-0001_body");
    assert_eq!((e.category.as_deref(), e.file_count), (Some("character"), 4));
    assert_eq!(entry(&found, "m/chr_ccc-cstm-0001_body").category.as_deref(), Some("other"));
    assert_eq!(entry(&found, "m/chr_aaa-hair-0005_hair").category.as_deref(), Some("other"));
}

#[test]
fn bodies_offer_every_head_of_their_family() {
    let files = ["m/x_parts_body_body2_0_0", "m/x_parts_body_body1_0_0", "m/x_parts_head_head10", "m/x_parts_head_head9", "m/x_parts_hat_body1_0_hat", "m/x_parts_hat_body3_0_hat", "m/y_parts_head_head1", "n/x_parts_head_head1"];
    let g = graph(files.iter().map(|f| part(f).types(&[("Animator", 1)])).collect());
    let mut found = detect(&g, &[&Model3dDetector]);
    let body = entry(&found, "m/x_parts_body_body1_0_0");
    assert_eq!(body.variants.iter().map(|v| v.name.as_str()).collect::<Vec<_>>(), ["head9", "head10", body.name.as_str()]);
    assert_eq!(body.default_variant(), Some(0));
    assert_eq!(paths(&g, &body.parts), ["m/x_parts_head_head9", "m/x_parts_hat_body1_0_hat"]);
    assert_eq!(paths(&g, &body.with_variant(2).unwrap().parts), ["m/x_parts_hat_body1_0_hat"]);
    assert_eq!(paths(&g, &entry(&found, "m/x_parts_body_body2_0_0").parts), ["m/x_parts_head_head9"]);
    let mut pieces: Vec<&str> = found.iter().filter(|e| e.piece).map(|e| e.id.as_str()).collect();
    pieces.sort();
    assert_eq!(pieces, ["m/x_parts_hat_body1_0_hat", "m/x_parts_head_head10", "m/x_parts_head_head9"]);
    unspiv_core::unity::detect::merge_models(&g, &mut found);
    assert_eq!(found.iter().filter(|e| !e.variants.is_empty()).count(), 2);
}

#[test]
fn bodies_offer_every_hair_of_their_owner() {
    let g = graph(vec![
        part("m/chr_aaa-cstm-0001_body"),
        part("m/chr_aaa-cstm-0001_hair"),
        part("m/chr_aaa-cstm-0002_body"),
        part("m/chr_aaa-base-0000_face"),
        part("m/chr_aaa-base-0000_hair"),
        part("m/chr_bbb-cstm-0001_body"),
        part("m/chr_bbb-cstm-0001_hair"),
        part("m/chr_ccc-cstm-0001_body"),
        part("m/chr_ccc-cstm-0001_face"),
        part("m/chr_ccc-cstm-0002_body"),
        part("m/chr_ccc-cstm-0002_hair"),
        part("m/plain-1_body"),
        part("m/plain-1_hair"),
        part("m/plain-2_hair"),
    ]);
    let found = detect(&g, &[&Model3dDetector]);
    let names = |id: &str| entry(&found, id).variants.iter().map(|v| v.name.as_str()).collect::<Vec<_>>();
    let default = |id: &str| entry(&found, id).default_variant();
    assert_eq!(names("m/chr_aaa-cstm-0001_body"), ["base-0000", "cstm-0001"]);
    assert_eq!((default("m/chr_aaa-cstm-0001_body"), default("m/chr_aaa-cstm-0002_body")), (Some(1), Some(0)));
    let other = entry(&found, "m/chr_aaa-cstm-0001_body").with_variant(0).unwrap();
    assert_eq!(paths(&g, &other.parts), ["m/chr_aaa-base-0000_face", "m/chr_aaa-base-0000_hair"]);
    assert!(names("m/chr_bbb-cstm-0001_body").is_empty());
    let bald = entry(&found, "m/chr_ccc-cstm-0001_body");
    assert_eq!(bald.variants.len(), 2);
    assert_eq!(bald.variants[bald.default_variant().unwrap()].name, bald.name);
    assert!(names("m/plain-1_body").is_empty());
}

#[test]
fn bodies_take_parts_moved_to_the_shared_folder() {
    let g = graph(vec![
        part("m/one/a/chr_aaa-cstm-0001_body"),
        part("m/one/a/chr_aaa-cstm-0009_hair"),
        part("m/two/a/chr_aaa-cstm-0002_body"),
        part("m/two/b/chr_aaa-cstm-0003_body"),
        part("m/_shared/a/chr_aaa-base-0000_face"),
        part("m/_shared/a/chr_aaa-base-0000_hair"),
        part("m/_shared/a/chr_aaa-cstm-0002_hair"),
        part("m/_shared/a/chr_bbb-base-0000_face"),
        part("n/one/a/chr_aaa-cstm-0004_body"),
    ]);
    let found = detect(&g, &[&Model3dDetector]);
    let parts_of = |id: &str| paths(&g, &entry(&found, id).parts);
    assert_eq!(parts_of("m/one/a/chr_aaa-cstm-0001_body"), ["m/_shared/a/chr_aaa-base-0000_face", "m/one/a/chr_aaa-cstm-0009_hair"]);
    assert_eq!(parts_of("m/two/a/chr_aaa-cstm-0002_body"), ["m/_shared/a/chr_aaa-base-0000_face", "m/_shared/a/chr_aaa-cstm-0002_hair"]);
    assert!(parts_of("m/two/b/chr_aaa-cstm-0003_body").is_empty());
    assert!(parts_of("n/one/a/chr_aaa-cstm-0004_body").is_empty());
    assert!(!ids(&found).contains(&"m/_shared/a/chr_aaa-base-0000_face"));
}

#[test]
fn bodies_offer_heads_moved_to_the_shared_folder() {
    let files = ["m/one/x_parts_body_body1_0_0", "m/two/x_parts_body_body2_0_0", "m/two/x_parts_hat_body2_0_hat", "m/_shared/x_parts_head_head1"];
    let g = graph(files.iter().map(|f| part(f).types(&[("Animator", 1)])).collect());
    let found = detect(&g, &[&Model3dDetector]);
    assert_eq!(paths(&g, &entry(&found, "m/one/x_parts_body_body1_0_0").parts), ["m/_shared/x_parts_head_head1"]);
    assert_eq!(paths(&g, &entry(&found, "m/two/x_parts_body_body2_0_0").parts), ["m/_shared/x_parts_head_head1", "m/two/x_parts_hat_body2_0_hat"]);
}

#[test]
fn model3d_merges_parts_by_prefab_name() {
    let g = graph(vec![
        part("m/rank3").slot_prefabs(&["x_a_body"]),
        part("m/rank03").slot_prefabs(&["x_a_hair"]),
        part("m/pack").slot_prefabs(&["x_b_body", "x_c_body"]),
        part("m/hair_pack").slot_prefabs(&["X_B_Hair", "X_C_Hair"]),
        part("m/mixed").slot_prefabs(&["x_a_hair", "x_d_hair"]),
        part("m/complete").slot_prefabs(&["x_e_body", "x_e_hair"]),
        part("m/extra").slot_prefabs(&["x_e_hair"]),
        part("other/rank03").slot_prefabs(&["x_a_hair"]),
    ]);
    let found = detect(&g, &[&Model3dDetector]);
    let mut got = ids(&found);
    got.sort();
    assert_eq!(got, ["m/complete", "m/extra", "m/mixed", "m/pack", "m/rank3", "other/rank03"]);
    let parts_of = |id: &str| paths(&g, &entry(&found, id).parts);
    assert_eq!(parts_of("m/rank3"), ["m/rank03"]);
    assert_eq!(parts_of("m/pack"), ["m/hair_pack"]);
    assert!(parts_of("m/complete").is_empty());
    let e = entry(&found, "m/rank3");
    assert_eq!((e.category.as_deref(), e.file_count), (Some("character"), 2));
}

#[test]
fn model3d_lists_characters_used_by_other_files() {
    let character = |path: &str| unity(path).types(&[("GameObject", 60), ("SkinnedMeshRenderer", 1), ("Mesh", 1), ("Animator", 1), ("Transform", 60)]);
    let g = graph(vec![
        character("m/outfit_a").provides(&["a"]).requires(&["b"]),
        character("m/outfit_b").provides(&["b"]).requires(&["shared"]),
        unity("m/shared").provides(&["shared"]).requires(&["b"]).types(&[("AnimationClip", 1)]),
        character("m/outfit_c").requires(&["a", "prop", "face"]),
        prefab("m/prop").provides(&["prop"]).types(&[("Mesh", 1)]),
        character("m/outfit_b_face").provides(&["face"]),
    ]);
    let found = detect(&g, &[&Model3dDetector]);
    assert_eq!(ids(&found), ["m/outfit_a", "m/outfit_b", "m/outfit_c"]);
}

#[test]
fn model3d_lists_a_prefab_instead_of_the_model_file_it_draws() {
    let file = |hash: char, name: &str| unity(&format!("m/{}", hash.to_string().repeat(32))).asset_name(name).types(&[("GameObject", 60), ("SkinnedMeshRenderer", 1), ("Mesh", 1), ("Animator", 1), ("Transform", 60)]);
    let source = |hash: char, name: &str, key: &str| file(hash, name).provides(&[key]).hint(HINT_MODEL_FILE);
    let g = graph(vec![
        file('a', "hero").requires(&["hero_source"]),
        source('b', "hero", "hero_source"),
        file('c', "rival").requires(&["other_source"]),
        source('d', "other", "other_source"),
        file('e', "twin").requires(&["twin_b"]),
        file('f', "twin").provides(&["twin_b"]),
        source('1', "pair", "pair_a").requires(&["pair_b"]),
        source('2', "pair", "pair_b"),
    ]);
    let found = detect(&g, &[&Model3dDetector]);
    let mut hashes: Vec<char> = ids(&found).iter().filter_map(|id| id.chars().last()).collect();
    hashes.sort();
    assert_eq!(hashes, ['1', '2', 'a', 'c', 'd', 'e', 'f']);
}

#[test]
fn a_prefab_with_a_longer_name_replaces_the_model_file_of_the_same_rig() {
    let model = |path: &str, bones: u32| unity(path).types(&[("GameObject", 60), ("SkinnedMeshRenderer", 1), ("Mesh", 1), ("Animator", 1), ("Transform", 60)]).rig(bones, 8, true);
    let source = |path: &str, key: &str, bones: u32| model(path, bones).provides(&[key]).hint(HINT_MODEL_FILE);
    let g = graph(vec![
        model("prefabs/pre_hero_x_coat_mod", 91).requires(&["coat", "plain", "hat"]),
        source("res/hero_coat", "coat", 91),
        source("res/hero_plain", "plain", 91),
        source("res/hero_x", "hat", 40),
    ]);
    let found = detect(&g, &[&Model3dDetector]);
    let mut got = ids(&found);
    got.sort();
    assert_eq!(got, ["prefabs/pre_hero_x_coat_mod", "res/hero_plain", "res/hero_x"]);
}

#[test]
fn a_prefab_without_clips_gets_the_clips_of_the_scenes_that_draw_its_model_file() {
    let model = |path: &str| unity(path).types(&[("GameObject", 60), ("SkinnedMeshRenderer", 1), ("Animator", 1), ("Transform", 60)]).rig(91, 8, true);
    let clips = |path: &str, key: &str| unity(path).provides(&[key]).types(&[("AnimationClip", 9)]);
    let g = graph(vec![
        model("prefabs/pre_hero_coat").requires(&["coat", "plain"]),
        model("prefabs/hero_plain").requires(&["plain", "plain_clips"]),
        model("res/hero_coat").provides(&["coat"]).hint(HINT_MODEL_FILE),
        model("res/hero_plain").provides(&["plain"]).hint(HINT_MODEL_FILE),
        unity("scenes/bath").requires(&["coat", "common"]).types(&[("AnimationClip", 1)]),
        clips("res/common", "common"),
        clips("res/plain_clips", "plain_clips"),
    ]);
    let found = |path: &str| paths(&g, &unspiv_core::unity::clips_of_same_model(&g, index_of(&g, path)));
    assert_eq!(found("prefabs/pre_hero_coat"), ["res/common"]);
    assert!(found("prefabs/hero_plain").is_empty());
}

#[test]
fn merge_models_joins_dropped_models_into_the_largest() {
    let model = |path: &str, transforms: u32| unity(path).types(&[("GameObject", 10), ("SkinnedMeshRenderer", 1), ("Mesh", 1), ("Transform", transforms)]);
    let g = graph(vec![
        model("d/parts_head_x", 200).requires(&["shader"]),
        model("d/parts_body_y", 400).requires(&["shader", "tex"]),
        unity("d/tex").provides(&["tex"]).types(&[("Texture2D", 1)]),
        unity("d/shader").provides(&["shader"]).types(&[("Shader", 1)]),
    ]);
    let mut found = detect(&g, ALL);
    unspiv_core::unity::detect::merge_models(&g, &mut found);
    let models: Vec<&str> = found.iter().filter(|e| e.kind == "model3d").map(|e| e.id.as_str()).collect();
    assert_eq!(models, ["d/parts_body_y"]);
    let e = entry(&found, "d/parts_body_y");
    assert_eq!(paths(&g, &e.parts), ["d/parts_head_x"]);
    assert_eq!((e.category.as_deref(), e.file_count), (Some("character"), 4));
}

fn merged_folder(animators: [u32; 2], part_bones: &[&str]) -> Vec<String> {
    let model = |path: &str, animators: u32| unity(path).types(&[("GameObject", 10), ("SkinnedMeshRenderer", 1), ("Mesh", 1), ("Transform", 100), ("Animator", animators)]);
    let g = graph(vec![model("d/body", animators[0]), model("d/head", animators[1]), model("d/sub/other", 1)]);
    let mut found = detect(&g, ALL);
    let body = index_of(&g, "d/body");
    unspiv_core::unity::detect::merge_folder_models_by(&g, &mut found, std::path::Path::new("d"), |i| {
        let names: &[&str] = if i == body { &["hips", "neck"] } else { part_bones };
        vec![names.iter().map(|n| n.to_string()).collect()]
    });
    found.iter().filter(|e| e.kind == "model3d").map(|e| e.id.clone()).collect()
}

#[test]
fn merge_folder_models_needs_one_animator_and_shared_bones() {
    assert_eq!(merged_folder([1, 0], &["neck", "hair"]), ["d/body", "d/sub/other"]);
    assert_eq!(merged_folder([1, 0], &["wheel"]), ["d/body", "d/head", "d/sub/other"]);
    assert_eq!(merged_folder([1, 1], &["neck"]), ["d/body", "d/head", "d/sub/other"]);
    assert_eq!(merged_folder([0, 0], &["neck"]), ["d/body", "d/head", "d/sub/other"]);
}

#[test]
fn merge_models_keeps_a_single_model() {
    let g = graph(vec![unity("d/only").types(&[("GameObject", 10), ("SkinnedMeshRenderer", 1), ("Mesh", 1)])]);
    let mut found = detect(&g, ALL);
    let before = found.len();
    unspiv_core::unity::detect::merge_models(&g, &mut found);
    assert_eq!(found.len(), before);
    assert!(entry(&found, "d/only").parts.is_empty());
}

fn model_with_images(kind: &str) -> Vec<Rec> {
    let prefab = unity("prefab").provides(&["cab-p"]).requires(&["cab-i"]).uses_image(1, 1);
    let prefab = match kind {
        "live2d" => prefab.hint(HINT_LIVE2D),
        "ugui" => prefab.types(&[("Sprite", 3), ("SpriteAtlas", 1), ("RectTransform", 2)]),
        _ => prefab.types(&[("GameObject", 2), ("MeshRenderer", 1), ("Mesh", 1)]),
    };
    let images = unity("images")
        .provides(&["cab-i"])
        .types(&[("Texture2D", 2), ("Sprite", 2), ("AudioClip", 1)])
        .object("CAB-i", 1, 28, "skin")
        .object("CAB-i", 2, 28, "poster")
        .object("CAB-i", 3, 213, "skin")
        .object("CAB-i", 4, 213, "icon")
        .object("CAB-i", 5, 83, "voice");
    vec![prefab, images]
}

#[test]
fn images_a_model_does_not_use_are_listed() {
    for kind in ["live2d", "model3d"] {
        let found = detect(&graph(model_with_images(kind)), ALL);
        assert_eq!(ids(&found), ["images#CAB-i#4", "images#CAB-i#2", "prefab"], "{kind}");
        assert!(found.iter().all(|e| e.beside_model == (e.id != "prefab")));
    }
    assert_eq!(ids(&detect(&graph(model_with_images("ugui")), ALL)), ["prefab"]);
}

#[test]
fn images_stay_with_the_model_when_its_links_are_unknown() {
    let mut unread = model_with_images("model3d");
    unread[0].0.hints.push(HINT_UNREAD_IMAGE_USES.to_string());
    assert_eq!(ids(&detect(&graph(unread), ALL)), ["prefab"]);
    let mut no_links = model_with_images("model3d");
    no_links[0].0.image_uses.clear();
    assert_eq!(ids(&detect(&graph(no_links), ALL)), ["prefab"]);
}

#[test]
fn a_copy_of_a_model_texture_is_not_an_unused_image() {
    let mut records = model_with_images("model3d");
    let mut copies = model_with_images("model3d");
    for (r, name) in copies.iter_mut().zip(["copy/prefab", "copy/images"]) {
        r.0.path = name.to_string();
    }
    copies[0].0.image_uses[0].path_id = 99;
    records.extend(copies);
    assert!(detect(&graph(records), ALL).iter().all(|e| e.name != "skin"));
}

#[test]
fn prefabs_of_a_large_bundle_are_listed_one_by_one() {
    let g = graph(vec![
        unity("data/all.bundle").requires(&["shaders"]).prefab("cab", 5, "hero").prefab("cab", -7, "rival"),
        unity("data/shaders.bundle").provides(&["shaders"]).types(&[("Shader", 1)]),
    ]);
    let found = detect(&g, ALL);
    let hero = found.iter().find(|e| e.name == "hero").unwrap();
    assert_eq!((hero.kind.as_str(), hero.category.as_deref(), hero.file_count), ("model3d", Some("character"), 2));
    let paths: Vec<_> = hero.closure(&g).0.into_iter().map(|i| hero.path_of(&g.index, i).to_string_lossy().replace('\\', "/")).collect();
    assert!(paths.iter().any(|p| p.ends_with("data/all.bundle#prefab=5")) && paths.iter().any(|p| p.ends_with("data/shaders.bundle")));
    assert_eq!(found.iter().filter(|e| e.kind == "model3d").count(), 2);
}

#[test]
fn characters_of_player_scenes_name_the_scene_they_stand_in() {
    let g = graph(vec![unity("data.unity3d").provides(&["globalgamemanagers", "level1"]).types(&[("GameObject", 900), ("Mesh", 9), ("SkinnedMeshRenderer", 9), ("MeshRenderer", 500)]).placed("level1", 5, "hero", 1)]);
    let found = detect(&g, ALL);
    let hero = found.iter().find(|e| e.name == "hero").unwrap();
    assert_eq!(hero.category.as_deref(), Some("character"));
    assert!(hero.path_of(&g.index, hero.root).to_string_lossy().ends_with("data.unity3d#prefab=5@level1"));
}

#[test]
fn characters_of_loose_scene_files_are_listed_once_per_game() {
    let g = graph(vec![
        unity("a/level1").provides(&["level1"]).requires(&["sharedassets1.assets"]).placed("level1", 5, "hero", 1),
        unity("a/level2").provides(&["level2"]).placed("level2", 6, "hero", 1).placed("level2", 7, "rival", 2),
        unity("a/sharedassets1.assets").provides(&["sharedassets1.assets"]).types(&[("Mesh", 1)]),
        unity("b/level1").provides(&["level1"]).placed("level1", 5, "hero", 1),
    ]);
    let found = detect(&g, ALL);
    assert_eq!(ids(&found.iter().filter(|e| e.kind == "model3d").cloned().collect::<Vec<_>>()), ["a/level1#level1#5", "b/level1#level1#5", "a/level2#level2#7"]);
    let hero = found.iter().find(|e| e.id == "a/level1#level1#5").unwrap();
    assert_eq!((hero.file_count, hero.files_to_open(&g)), (2, (vec![hero.root], Vec::new())));
}

#[test]
fn a_placed_character_gives_way_only_to_the_same_model_in_a_bundle() {
    let g = graph(vec![
        unity("a/level1").provides(&["level1"]).placed("level1", 5, "Hero", 1).placed("level1", 6, "rival", 2).placed("level1", 7, "hero", 3),
        unity("a/assets/all.bundle").prefab("cab", 9, "hero").shape(1),
        unity("ab/level1").provides(&["level1"]).placed("level1", 5, "hero", 1),
    ]);
    let found = detect(&g, ALL);
    assert_eq!(ids(&found.iter().filter(|e| e.kind == "model3d").cloned().collect::<Vec<_>>()), ["a/assets/all.bundle#cab#9", "a/level1#level1#7", "ab/level1#level1#5", "a/level1#level1#6"]);
}

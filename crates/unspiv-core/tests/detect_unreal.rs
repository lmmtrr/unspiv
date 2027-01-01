mod common;

use common::*;
use unspiv_core::unity::AssetFileDetector;
use unspiv_core::unreal::scan::{HINT_HUMANOID, HINT_LEVEL};
use unspiv_core::unreal::{UnrealModelDetector, UnrealSpineDetector};

const ATLAS: &str = "SpineAtlasAsset";
const SKELETON: &str = "SpineSkeletonDataAsset";

fn skm(path: &str) -> Rec {
    unreal(path).types(&[("SkeletalMesh", 1)])
}

#[test]
fn meshes_blueprints_and_unreached_meshes() {
    let g = graph(vec![
        unreal("Game/Chara/BP_Hero.uasset").types(&[("BlueprintGeneratedClass", 1)]).requires(&["ue:hero_skm"]),
        skm("Game/Chara/Hero_skm.uasset").provides(&["ue:hero_skm"]),
        unreal("Game/Empty/BP_Logic.uasset").types(&[("BlueprintGeneratedClass", 1)]),
        unreal("Game/Prop/Box.uasset").types(&[("StaticMesh", 1)]),
        unreal("Game/Anim/Run.uasset").types(&[("AnimSequence", 1)]).requires(&["ue:wolf_skm"]),
        skm("Game/Anim/Wolf_skm.uasset").provides(&["ue:wolf_skm"]),
        unity("Unity/mesh").types(&[("SkeletalMesh", 1)]),
    ]);
    let found = detect(&g, &[&UnrealModelDetector]);
    let mut got = ids(&found);
    got.sort();
    assert_eq!(got, ["Game/Anim/Wolf_skm.uasset", "Game/Chara/BP_Hero.uasset", "Game/Prop/Box.uasset"]);
    assert_eq!(entry(&found, "Game/Chara/BP_Hero.uasset").file_count, 2);
}

#[test]
fn levels_are_listed_without_hiding_their_meshes() {
    let g = graph(vec![
        unreal("Game/Maps/Town.umap").types(&[("World", 1)]).requires(&["ue:box"]).hint(HINT_LEVEL),
        unreal("Game/Maps/Logic.umap").types(&[("World", 1)]).requires(&["ue:box"]),
        unreal("Game/Prop/Box.uasset").types(&[("StaticMesh", 1)]).provides(&["ue:box"]),
    ]);
    let found = detect(&g, &[&UnrealModelDetector]);
    let mut got = ids(&found);
    got.sort();
    assert_eq!(got, ["Game/Maps/Town.umap", "Game/Prop/Box.uasset"]);
    assert_eq!(entry(&found, "Game/Maps/Town.umap").file_count, 2);
}

#[test]
fn textures_only_a_level_uses_stay_listed() {
    let g = graph(vec![
        unreal("Game/Maps/Town.umap").types(&[("World", 1), ("Texture2D", 2)]).requires(&["ue:box", "ue:spark"]).hint(HINT_LEVEL),
        unreal("Game/Prop/Box.uasset").types(&[("StaticMesh", 1)]).provides(&["ue:box"]).requires(&["ue:wood"]),
        unreal("Game/Prop/Wood.uasset").types(&[("Texture2D", 1)]).provides(&["ue:wood"]),
        unreal("Game/Fx/Spark.uasset").types(&[("Texture2D", 1)]).provides(&["ue:spark"]),
    ]);
    let found = detect(&g, &[&UnrealModelDetector, &AssetFileDetector]);
    let mut got = ids(&found);
    got.sort();
    assert_eq!(got, ["Game/Fx/Spark.uasset", "Game/Maps/Town.umap", "Game/Prop/Box.uasset"]);
}

#[test]
fn parts_merge_into_body_in_same_folder() {
    let g = graph(vec![
        skm("C/girl001_body01_skm.uasset"),
        skm("C/girl001_face01_skm.uasset"),
        skm("C/girl001_shoe_L_skm.uasset"),
        skm("C/girl001_shoe_R_skm.uasset"),
        skm("C/girl009_shoe_L_skm.uasset"),
        skm("D/girl001_face01_skm.uasset"),
    ]);
    let found = detect(&g, &[&UnrealModelDetector]);
    let mut got = ids(&found);
    got.sort();
    assert_eq!(got, ["C/girl001_body01_skm.uasset", "C/girl009_shoe_L_skm.uasset", "D/girl001_face01_skm.uasset"]);
    let body = entry(&found, "C/girl001_body01_skm.uasset");
    assert_eq!(paths(&g, &body.parts), ["C/girl001_face01_skm.uasset", "C/girl001_shoe_L_skm.uasset", "C/girl001_shoe_R_skm.uasset"]);
    assert_eq!(body.file_count, 4);
}

#[test]
fn hair_and_hat_merge_into_the_body_they_are_named_after() {
    let g = graph(vec![
        skm("C/SK_Girl_Body01.uasset"),
        skm("C/SK_Girl_Face01.uasset"),
        skm("C/SK_Girl_Hair01.uasset"),
        skm("C/SK_Girl_Hair02.uasset"),
        skm("C/SK_Girl_Hat01.uasset"),
        skm("C/SK_Boy_Hair01.uasset"),
    ]);
    let found = detect(&g, &[&UnrealModelDetector]);
    let mut got = ids(&found);
    got.sort();
    assert_eq!(got, ["C/SK_Boy_Hair01.uasset", "C/SK_Girl_Body01.uasset", "C/SK_Girl_Hair02.uasset"]);
    let body = entry(&found, "C/SK_Girl_Body01.uasset");
    assert_eq!(paths(&g, &body.parts), ["C/SK_Girl_Face01.uasset", "C/SK_Girl_Hair01.uasset", "C/SK_Girl_Hat01.uasset"]);
}

#[test]
fn part_slot_prefers_longest_shared_prefix() {
    let g = graph(vec![
        skm("C/girl001_01_body01_skm.uasset"),
        skm("C/girl001_02_face01_skm.uasset"),
        skm("C/girl001_01_face01_skm.uasset"),
    ]);
    let found = detect(&g, &[&UnrealModelDetector]);
    let body = entry(&found, "C/girl001_01_body01_skm.uasset");
    assert_eq!(paths(&g, &body.parts), ["C/girl001_01_face01_skm.uasset"]);
    assert_eq!(ids(&found).len(), 2);
}

#[test]
fn category_from_humanoid_hint_in_closure() {
    let g = graph(vec![
        unreal("BP_Npc.uasset").types(&[("BlueprintGeneratedClass", 1)]).requires(&["ue:npc"]),
        skm("Npc.uasset").provides(&["ue:npc"]).hint(HINT_HUMANOID),
        skm("Tree.uasset"),
        unreal("Seq.uasset").types(&[("StaticMesh", 1), ("LevelSequence", 1)]).requires(&["ue:npc"]),
    ]);
    let found = detect(&g, &[&UnrealModelDetector]);
    let cats: Vec<(&str, &str)> = found.iter().map(|e| (e.id.as_str(), e.category.as_deref().unwrap())).collect();
    assert_eq!(cats, [("BP_Npc.uasset", "character"), ("Seq.uasset", "other"), ("Tree.uasset", "other")]);
}

#[test]
fn a_body_without_a_blueprint_wears_the_head_that_shares_its_material() {
    let blueprint = |path: &str, meshes: &[&str]| unreal(path).types(&[("BlueprintGeneratedClass", 1)]).requires(meshes);
    let material = |key: &str| unreal(&format!("M/{}.uasset", &key[3..])).types(&[("MaterialInstanceConstant", 1)]).provides(&[key]);
    let body = |path: &str, materials: &[&str]| skm(path).requires(materials).hint(HINT_HUMANOID);
    let g = graph(vec![
        blueprint("C/BP_Girl.uasset", &["ue:girl", "ue:girl_face"]),
        body("C/Girl.uasset", &["ue:skin", "ue:hair"]).provides(&["ue:girl"]),
        skm("C/Girl_Face.uasset").provides(&["ue:girl_face"]).requires(&["ue:skin"]),
        blueprint("C/BP_Ghost.uasset", &["ue:ghost"]),
        body("C/Ghost.uasset", &["ue:skin", "ue:hair"]).provides(&["ue:ghost"]),
        blueprint("C/BP_Boy.uasset", &["ue:boy", "ue:boy_face"]),
        body("C/Boy.uasset", &["ue:tan"]).provides(&["ue:boy"]),
        skm("C/Boy_Face.uasset").provides(&["ue:boy_face"]).requires(&["ue:tan"]),
        blueprint("C/BP_Twin.uasset", &["ue:twin", "ue:twin_face"]),
        body("C/Twin.uasset", &["ue:tan"]).provides(&["ue:twin"]),
        skm("C/Twin_Face.uasset").provides(&["ue:twin_face"]).requires(&["ue:tan"]),
        body("S/Girl_Cut.uasset", &["ue:skin", "ue:hair"]),
        body("S/Stranger.uasset", &["ue:hair"]),
        body("S/Either.uasset", &["ue:tan"]),
        material("ue:skin"),
        material("ue:hair"),
        material("ue:tan"),
    ]);
    let found = detect(&g, &[&UnrealModelDetector]);
    let cut = entry(&found, "S/Girl_Cut.uasset");
    assert_eq!(paths(&g, &cut.parts), ["C/Girl_Face.uasset"]);
    assert_eq!(cut.file_count, 4);
    for id in ["S/Stranger.uasset", "S/Either.uasset", "C/BP_Ghost.uasset"] {
        assert!(entry(&found, id).parts.is_empty(), "{id}");
    }
}

#[test]
fn meshes_used_only_by_level_sequences_stay_listed() {
    let g = graph(vec![
        unreal("Seq/LS_Gacha.uasset").types(&[("SkeletalMesh", 1), ("LevelSequence", 1)]).requires(&["ue:hero", "ue:prop"]),
        skm("Chara/Hero.uasset").provides(&["ue:hero"]),
        unreal("BP_Prop.uasset").types(&[("BlueprintGeneratedClass", 1)]).requires(&["ue:prop"]),
        unreal("Prop.uasset").types(&[("StaticMesh", 1)]).provides(&["ue:prop"]),
    ]);
    let found = detect(&g, &[&UnrealModelDetector]);
    let mut got = ids(&found);
    got.sort();
    assert_eq!(got, ["BP_Prop.uasset", "Chara/Hero.uasset", "Seq/LS_Gacha.uasset"]);
}

#[test]
fn spine_pairs_skeleton_with_atlas() {
    let g = graph(vec![
        unreal("S/sp_boss003-data.uasset").types(&[(SKELETON, 1)]),
        unreal("S/sp_boss003-atlas.uasset").types(&[(ATLAS, 1)]),
        unreal("S/sp_boss004-data.uasset").types(&[(SKELETON, 1)]),
        unreal("S/sp_boss004-atlas.uasset").types(&[(ATLAS, 1)]),
        unreal("T/hero_skeleton.uasset").types(&[(SKELETON, 1)]),
        unreal("T/anything.uasset").types(&[(ATLAS, 1)]),
        unreal("U/lonely-data.uasset").types(&[(SKELETON, 1)]),
        unreal("V/both.uasset").types(&[(SKELETON, 1), (ATLAS, 1)]),
    ]);
    let found = detect(&g, &[&UnrealSpineDetector]);
    let got: Vec<(&str, &str, Vec<String>)> = found.iter().map(|e| (e.id.as_str(), e.name.as_str(), paths(&g, &e.parts))).collect();
    assert_eq!(
        got,
        [
            ("V/both.uasset", "both", vec![]),
            ("T/hero_skeleton.uasset", "hero", vec!["T/anything.uasset".to_string()]),
            ("S/sp_boss003-data.uasset", "sp_boss003", vec!["S/sp_boss003-atlas.uasset".to_string()]),
            ("S/sp_boss004-data.uasset", "sp_boss004", vec!["S/sp_boss004-atlas.uasset".to_string()]),
        ]
    );
}

#[test]
fn asset_media_follows_view_order() {
    let media = |types: &[(&str, u32)]| unspiv_core::unity::asset_media(&unreal("T/a.uasset").types(types).0);
    for t in ["Texture2D", "TextureCube", "Texture2DArray"] {
        assert_eq!(media(&[(t, 1)]), "image", "{t}");
    }
    assert_eq!(media(&[("PaperSpriteAtlas", 1), ("Texture2D", 2)]), "image");
    assert_eq!(media(&[("FileMediaSource", 1), ("SoundWave", 1)]), "audio");
    assert_eq!(media(&[("DataTable", 1)]), "data");
    assert_eq!(media(&[("PaperSprite", 1)]), "data");
    let unity_media = |types: &[(&str, u32)]| unspiv_core::unity::asset_media(&unity("a.bundle").types(types).0);
    assert_eq!(unity_media(&[("VideoClip", 1), ("AudioClip", 1)]), "audio");
    assert_eq!(unity_media(&[("Sprite", 1), ("Texture2D", 1)]), "image");
}

fn textured(path: &str, key: &str) -> Rec {
    skm(path).provides(&[key]).requires(&["ue:tex"])
}

fn variant_names(e: &unspiv_core::CatalogEntry) -> Vec<&str> {
    e.variants.iter().map(|v| v.name.as_str()).collect()
}

fn outfit(path: &str, meshes: &[&str]) -> Rec {
    unreal(path).types(&[("OutfitAsset", 1)]).requires(meshes)
}

#[test]
fn data_assets_define_the_combinations_of_a_body() {
    let g = graph(vec![
        unreal("T/Tex.uasset").types(&[("Texture2D", 1)]).provides(&["ue:tex"]),
        textured("A/SK_Guard_Body01.uasset", "ue:body"),
        textured("B/SK_001_Face01.uasset", "ue:face1"),
        textured("B/SK_001_HairA1.uasset", "ue:hair1"),
        textured("B/SK_002_Face01.uasset", "ue:face2"),
        skm("A/SK_Guard_Pose.uasset").provides(&["ue:pose"]).hint(HINT_HUMANOID),
        skm("A/SK_Guard_Tool.uasset").provides(&["ue:tool"]),
        outfit("D/One.uasset", &["ue:body", "ue:face1", "ue:hair1", "ue:pose"]),
        outfit("D/OneAgain.uasset", &["ue:body", "ue:face1", "ue:hair1"]),
        outfit("D/Two.uasset", &["ue:body", "ue:face2", "ue:pose", "ue:tool"]),
        outfit("D/Roster.uasset", &["ue:body", "ue:face1", "ue:face2"]),
        unreal("D/Level.umap").types(&[("World", 1)]).requires(&["ue:body", "ue:hair1"]),
    ]);
    let found = detect(&g, &[&UnrealModelDetector]);
    let body = entry(&found, "A/SK_Guard_Body01.uasset");
    assert_eq!(variant_names(body), ["001_Face01 + 001_HairA1", "002_Face01"]);
    assert_eq!(paths(&g, &body.parts), ["B/SK_001_Face01.uasset", "B/SK_001_HairA1.uasset"]);
    assert_eq!((body.default_variant(), body.file_count), (Some(0), 4));
    let other = body.with_variant(1).unwrap();
    assert_eq!((other.id.as_str(), paths(&g, &other.parts)), (body.id.as_str(), vec!["B/SK_002_Face01.uasset".to_string()]));
    assert!(body.with_variant(2).is_none());
    assert!(entry(&found, "A/SK_Guard_Pose.uasset").variants.is_empty());
    assert_eq!(listed(&g, ""), ["A/SK_Guard_Body01.uasset", "A/SK_Guard_Tool.uasset"]);
}

#[test]
fn folder_parts_choose_the_first_combination_and_stay_selectable() {
    let g = graph(vec![
        unreal("T/Tex.uasset").types(&[("Texture2D", 1)]).provides(&["ue:tex"]),
        textured("A/SK_Guard_Body01.uasset", "ue:body"),
        textured("A/SK_002_Face01.uasset", "ue:face2"),
        textured("B/SK_001_Face01.uasset", "ue:face1"),
        textured("B/SK_002_Hair01.uasset", "ue:hair2"),
        outfit("D/One.uasset", &["ue:body", "ue:face1"]),
        outfit("D/Two.uasset", &["ue:body", "ue:face2", "ue:hair2"]),
        outfit("D/Bald.uasset", &["ue:body", "ue:face2"]),
    ]);
    let found = detect(&g, &[&UnrealModelDetector]);
    let body = entry(&found, "A/SK_Guard_Body01.uasset");
    assert_eq!(variant_names(body), ["001_Face01", "002_Face01", "002_Face01 + 002_Hair01"]);
    assert_eq!(body.default_variant(), Some(2));
}

#[test]
fn a_single_combination_fills_the_body_without_a_choice() {
    let g = graph(vec![
        skm("A/SK_Guard_Body01.uasset").provides(&["ue:body"]),
        skm("B/SK_001_Hair01.uasset").provides(&["ue:hair"]),
        outfit("D/One.uasset", &["ue:body", "ue:hair"]),
    ]);
    let found = detect(&g, &[&UnrealModelDetector]);
    let body = entry(&found, "A/SK_Guard_Body01.uasset");
    assert_eq!(paths(&g, &body.parts), ["B/SK_001_Hair01.uasset"]);
    assert!(body.variants.is_empty());
}

#[test]
fn held_items_do_not_open_as_their_holder() {
    let g = graph(vec![
        skm("A/SK_Guard_Body01.uasset").provides(&["ue:body"]).hint(HINT_HUMANOID),
        skm("B/SK_001_Hair01.uasset").provides(&["ue:hair"]).hint(HINT_HUMANOID),
        skm("B/SK_Lamp01.uasset").provides(&["ue:lamp"]),
        outfit("D/One.uasset", &["ue:body", "ue:hair", "ue:lamp"]),
    ]);
    let found = detect(&g, &[&UnrealModelDetector]);
    assert_eq!(entry(&found, "A/SK_Guard_Body01.uasset").parts.len(), 2);
    assert!(entry(&found, "B/SK_Lamp01.uasset").parts.is_empty());
}

fn listed(g: &unspiv_core::DepGraph, keep: &str) -> Vec<String> {
    let mut found = detect(g, &[&UnrealModelDetector]);
    unspiv_core::unreal::variants::hide_pieces(&mut found, |e| e.id == keep);
    let mut out: Vec<String> = found.into_iter().map(|e| e.id).collect();
    out.sort();
    out
}

#[test]
fn clothes_without_a_body_are_listed_once_as_a_whole_character() {
    let g = graph(vec![
        skm("A/SK_Man_Up01.uasset").provides(&["ue:up"]),
        skm("A/SK_Man_Down01.uasset").provides(&["ue:down1"]),
        skm("A/SK_Man_Down02.uasset").provides(&["ue:down2"]),
        skm("B/SK_Man_HairA1.uasset").provides(&["ue:hair"]),
        outfit("D/One.uasset", &["ue:up", "ue:down1", "ue:hair"]),
        outfit("D/Two.uasset", &["ue:up", "ue:down2", "ue:hair"]),
    ]);
    let found = detect(&g, &[&UnrealModelDetector]);
    let up = entry(&found, "A/SK_Man_Up01.uasset");
    assert_eq!(variant_names(up), ["Down01 + HairA1", "Down02 + HairA1"]);
    assert_eq!(up.default_variant(), Some(0));
    assert_eq!(listed(&g, ""), ["A/SK_Man_Up01.uasset"]);
    assert_eq!(listed(&g, "A/SK_Man_Down02.uasset"), ["A/SK_Man_Down02.uasset", "A/SK_Man_Up01.uasset"]);
}

#[test]
fn an_item_that_a_character_also_goes_without_is_not_its_host() {
    let g = graph(vec![
        skm("A/SK_Man_Paper.uasset").provides(&["ue:paper"]),
        skm("A/SK_Man_Suit01.uasset").provides(&["ue:suit"]),
        skm("B/SK_Man_Hair01.uasset").provides(&["ue:hair"]),
        outfit("D/One.uasset", &["ue:suit", "ue:hair"]),
        outfit("D/Two.uasset", &["ue:suit", "ue:hair", "ue:paper"]),
    ]);
    let found = detect(&g, &[&UnrealModelDetector]);
    assert_eq!(variant_names(entry(&found, "A/SK_Man_Suit01.uasset")), ["Hair01", "Paper + Hair01"]);
    assert!(entry(&found, "A/SK_Man_Paper.uasset").parts.is_empty());
    assert_eq!(listed(&g, ""), ["A/SK_Man_Suit01.uasset"]);
}

#[test]
fn lone_pieces_are_hidden_but_bodies_stay() {
    let g = graph(vec![
        skm("A/SK_Man_Body01.uasset"),
        skm("B/SK_Man_Hair01.uasset"),
        skm("B/SK_Girl_FaceA_02.uasset"),
        skm("C/SK_Bird_Body01.uasset"),
        skm("C/SK_Lamp01.uasset"),
        unreal("C/Statue_Head.uasset").types(&[("StaticMesh", 1)]),
    ]);
    assert_eq!(listed(&g, ""), ["A/SK_Man_Body01.uasset", "C/SK_Bird_Body01.uasset", "C/SK_Lamp01.uasset", "C/Statue_Head.uasset"]);
}

#[test]
fn a_folder_of_pieces_only_keeps_them() {
    let g = graph(vec![skm("B/SK_Man_Hair01.uasset"), skm("B/SK_Man_Face01.uasset")]);
    assert_eq!(listed(&g, "").len(), 2);
}

#[test]
fn clothes_without_rig_hints_still_host_their_combination() {
    let g = graph(vec![
        skm("A/SK_Man_Up01.uasset").provides(&["ue:up"]),
        skm("B/SK_Man_Hair01.uasset").provides(&["ue:hair"]).hint(HINT_HUMANOID),
        outfit("D/One.uasset", &["ue:up", "ue:hair"]),
    ]);
    let found = detect(&g, &[&UnrealModelDetector]);
    assert_eq!(paths(&g, &entry(&found, "A/SK_Man_Up01.uasset").parts), ["B/SK_Man_Hair01.uasset"]);
}

#[test]
fn bodies_used_by_blueprints_are_listed_only_for_combinations_not_shown_there() {
    let bodies = |extra: Vec<Rec>| {
        let mut recs = vec![
            skm("A/SK_Man_Body01.uasset").provides(&["ue:body"]),
            skm("B/SK_One_Face01.uasset").provides(&["ue:face1"]),
            skm("B/SK_Two_Face01.uasset").provides(&["ue:face2"]),
            unreal("C/BP_One.uasset").types(&[("BlueprintGeneratedClass", 1)]).requires(&["ue:body", "ue:face1"]),
            outfit("D/One.uasset", &["ue:body", "ue:face1"]),
        ];
        recs.extend(extra);
        listed(&graph(recs), "")
    };
    assert_eq!(bodies(vec![]), ["C/BP_One.uasset"]);
    assert_eq!(bodies(vec![outfit("D/Two.uasset", &["ue:body", "ue:face2"])]), ["A/SK_Man_Body01.uasset", "C/BP_One.uasset"]);
}

#[test]
fn a_body_takes_the_head_with_its_name_and_number() {
    let g = graph(vec![
        skm("M/Body/SK_Man_Body07.uasset"),
        skm("M/Body/SK_Man_Body08.uasset"),
        skm("M/Body/SK_Man_Body09.uasset").provides(&["ue:body9"]),
        skm("M/Head/SK_Man_Head07.uasset"),
        skm("M/Head/SK_Man_Head09.uasset"),
        skm("M/Head/SK_Man_Head10.uasset").provides(&["ue:head10"]),
        skm("X/Y/Head/SK_Man_Head08.uasset"),
        outfit("D/One.uasset", &["ue:body9", "ue:head10"]),
    ]);
    let found = detect(&g, &[&UnrealModelDetector]);
    let parts = |id: &str| paths(&g, &entry(&found, id).parts);
    assert_eq!(parts("M/Body/SK_Man_Body07.uasset"), ["M/Head/SK_Man_Head07.uasset"]);
    assert!(parts("M/Body/SK_Man_Body08.uasset").is_empty());
    assert_eq!(parts("M/Body/SK_Man_Body09.uasset"), ["M/Head/SK_Man_Head10.uasset"]);
    assert_eq!(listed(&g, ""), ["M/Body/SK_Man_Body07.uasset", "M/Body/SK_Man_Body08.uasset", "M/Body/SK_Man_Body09.uasset"]);
}

#[test]
fn a_body_without_a_head_opens_through_the_blueprint_that_adds_one() {
    let blueprint = |path: &str, key: &str, meshes: &[&str]| unreal(path).types(&[("BlueprintGeneratedClass", 1)]).provides(&[key]).requires(meshes);
    let g = graph(vec![
        skm("A/Guard.uasset").provides(&["ue:body"]).hint(HINT_HUMANOID),
        skm("A/Other.uasset").provides(&["ue:other"]).hint(HINT_HUMANOID),
        skm("A/Face/Guard_FaceHigh.uasset").provides(&["ue:face"]),
        skm("A/Tool.uasset").provides(&["ue:tool"]),
        blueprint("B/Armed.uasset", "ue:armed", &["ue:body", "ue:face", "ue:tool"]),
        blueprint("B/Bare.uasset", "ue:bare", &["ue:body"]),
        blueprint("B/Cut.uasset", "ue:cut", &["ue:body", "ue:face"]),
        blueprint("B/Crowd.uasset", "ue:crowd", &["ue:other", "ue:body", "ue:face"]),
        unreal("C/Scene.uasset").types(&[("LevelSequence", 1)]).requires(&["ue:armed", "ue:bare", "ue:cut", "ue:crowd"]),
    ]);
    let found = detect(&g, &[&UnrealModelDetector]);
    let body = found.iter().find(|e| e.name == "Guard").unwrap();
    assert_eq!((body.id.as_str(), body.file_count), ("B/Cut.uasset", 3));
    assert_eq!(found.iter().find(|e| e.name == "Other").unwrap().id, "A/Other.uasset");
}

#[test]
fn a_face_named_after_another_body_is_not_borrowed() {
    let g = graph(vec![
        skm("A/SK_Boy_Body01.uasset"),
        skm("A/SK_Boy_Face01.uasset"),
        skm("A/SK_Lady.uasset"),
        skm("B/girl01h_body01.uasset"),
        skm("B/girl01_face01.uasset"),
    ]);
    let found = detect(&g, &[&UnrealModelDetector]);
    let parts = |id: &str| paths(&g, &entry(&found, id).parts);
    assert_eq!(parts("A/SK_Boy_Body01.uasset"), ["A/SK_Boy_Face01.uasset"]);
    assert!(parts("A/SK_Lady.uasset").is_empty());
    assert_eq!(parts("B/girl01h_body01.uasset"), ["B/girl01_face01.uasset"]);
}

#[test]
fn a_body_without_materials_opens_through_the_blueprint_that_dresses_it() {
    let material = |path: &str, key: &str| unreal(path).types(&[("MaterialInstanceConstant", 1)]).provides(&[key]);
    let blueprint = |path: &str, key: &str, uses: &[&str]| unreal(path).types(&[("BlueprintGeneratedClass", 1)]).provides(&[key]).requires(uses);
    let g = graph(vec![
        skm("A/Bare.uasset").provides(&["ue:bare"]).hint(HINT_HUMANOID),
        skm("A/Dressed.uasset").provides(&["ue:dressed"]).requires(&["ue:cloth"]).hint(HINT_HUMANOID),
        skm("F/Bare_Face01.uasset").provides(&["ue:face"]).requires(&["ue:skin"]).hint(HINT_HUMANOID),
        material("M/Cloth.uasset", "ue:cloth"),
        material("M/Skin.uasset", "ue:skin"),
        blueprint("B/Full.uasset", "ue:full", &["ue:bare", "ue:face", "ue:cloth", "ue:skin"]),
        blueprint("B/Plain.uasset", "ue:plain", &["ue:bare"]),
        blueprint("B/Crowd.uasset", "ue:crowd", &["ue:bare", "ue:dressed", "ue:cloth"]),
        blueprint("B/Tinted.uasset", "ue:tinted", &["ue:dressed", "ue:skin"]),
        unreal("C/Scene.uasset").types(&[("World", 1)]).requires(&["ue:full", "ue:plain", "ue:crowd", "ue:tinted"]),
    ]);
    let found = detect(&g, &[&UnrealModelDetector]);
    let id = |name: &str| found.iter().find(|e| e.name == name).unwrap().id.clone();
    assert_eq!(id("Bare"), "B/Full.uasset");
    assert_eq!(id("Dressed"), "A/Dressed.uasset");
}

#[test]
fn the_first_combination_shown_is_made_for_the_rig_of_the_body() {
    let part = |path: &str, key: &str, rig: &str| textured(path, key).requires(&["ue:tex", rig]);
    let g = graph(vec![
        unreal("T/tex.uasset").types(&[("Texture2D", 1)]).provides(&["ue:tex"]),
        unreal("S/Tall.uasset").types(&[("Skeleton", 1)]).provides(&["ue:tall"]),
        unreal("S/Small.uasset").types(&[("Skeleton", 1)]).provides(&["ue:small"]),
        part("A/SK_Man_Body01.uasset", "ue:body", "ue:tall"),
        part("B/SK_Boy_Head01.uasset", "ue:boy", "ue:small"),
        part("C/SK_Man_Head02.uasset", "ue:man", "ue:tall"),
        outfit("D/One.uasset", &["ue:body", "ue:boy"]),
        outfit("D/Two.uasset", &["ue:body", "ue:man"]),
    ]);
    let found = detect(&g, &[&UnrealModelDetector]);
    let body = entry(&found, "A/SK_Man_Body01.uasset");
    assert_eq!(paths(&g, &body.parts), ["C/SK_Man_Head02.uasset"]);
    assert_eq!(body.variants.len(), 2);
}

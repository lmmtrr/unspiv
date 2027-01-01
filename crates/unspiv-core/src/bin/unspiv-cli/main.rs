mod inspect;

#[global_allocator]
static GLOBAL: mimalloc::MiMalloc = mimalloc::MiMalloc;

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::time::Instant;

use unspiv_core::{Catalog, DepGraph, ScanOptions, Scanner, index, scan};
use unspiv_core::unity::{AssetFileDetector, Model2dDetector, Model3dDetector, UnityScanner, is_builtin_key};
use unspiv_core::unreal::{UnrealModelDetector, UnrealScanner, UnrealSpineDetector};
use clap::{Args, Parser, Subcommand};

#[derive(Parser)]
#[command(name = "unspiv", about = "Unity / Unreal アセットの索引・依存解決・一覧")]
struct Cli {
    #[command(subcommand)]
    cmd: Cmd,
}

#[derive(Args)]
struct Common {
    dir: PathBuf,
    #[arg(long)]
    no_cache: bool,
    #[arg(long)]
    cache_dir: Option<PathBuf>,
    #[arg(short, long, default_value_t = 0)]
    jobs: usize,
}

#[derive(Subcommand)]
enum Cmd {
    #[command(about = "フォルダを走査して読み込みエラーと見つからない依存を数える")]
    Scan {
        #[command(flatten)]
        common: Common,
        #[arg(long)]
        errors: bool,
    },
    #[command(about = "カタログの一覧 (アプリのシーン一覧と同じ検出)")]
    List {
        #[command(flatten)]
        common: Common,
        #[arg(long)]
        json: bool,
    },
    #[command(about = "ファイル/キーの依存・被依存・閉包を表示")]
    Deps {
        #[command(flatten)]
        common: Common,
        #[arg(required = true)]
        keys: Vec<String>,
        #[arg(short, long)]
        reverse: bool,
        #[arg(long)]
        roots: bool,
        #[arg(short, long)]
        tree: bool,
        #[arg(short, long, default_value_t = -1, allow_negative_numbers = true)]
        depth: i32,
    },
    #[command(about = "BASE (旧バージョン) と比べて追加・変更・削除されたカタログ項目を表示")]
    Diff {
        base: PathBuf,
        #[command(flatten)]
        common: Common,
        #[arg(long, default_value_t = 50)]
        limit: usize,
    },
    #[command(about = "モデル (キャラ) のアニメーションのファイルを、名前で選んで表示")]
    Clips {
        #[command(flatten)]
        common: Common,
        #[arg(required = true)]
        models: Vec<String>,
    },
    Anim {
        #[command(flatten)]
        common: Common,
        key: String,
        #[arg(long)]
        out: Option<PathBuf>,
    },
    #[command(flatten)]
    Inspect(inspect::Inspect),
}

fn build_graph(c: &Common) -> DepGraph {
    let (unity, unreal) = (UnityScanner, UnrealScanner);
    let scanners: [&dyn Scanner; 2] = [&unreal, &unity];
    let cache_dir = (!c.no_cache).then(|| c.cache_dir.clone().unwrap_or_else(index::default_cache_dir));
    let opts = ScanOptions { cache_dir, jobs: c.jobs, cancel: None };
    let t = Instant::now();
    let out = scan::scan_dir(&c.dir, &scanners, &opts, &|done, total| {
        if done % 500 == 0 || done == total {
            eprint!("\rscanning {}/{}", done, total);
            if done == total {
                eprintln!();
            }
        }
    });
    eprintln!(
        "scan: {} files ({} scanned, {} cached, {} ignored) in {:.2?}",
        out.index.records.len(),
        out.scanned,
        out.reused,
        out.ignored,
        t.elapsed()
    );
    let t = Instant::now();
    let mut g = DepGraph::build(out.index, is_builtin_key);
    unspiv_core::unity::links::link_missing(&mut g);
    eprintln!("graph: {:.2?}", t.elapsed());
    g
}

fn main() {
    unspiv_core::dx_disasm::install();
    let cli = Cli::parse();
    match cli.cmd {
        Cmd::Inspect(cmd) => {
            if let Err(e) = inspect::run(cmd) {
                eprintln!("{}", e);
                std::process::exit(1);
            }
        }
        Cmd::Scan { common, errors } => {
            let g = build_graph(&common);
            let recs = &g.index.records;
            let failed: Vec<_> = recs.iter().filter(|r| r.error.is_some()).collect();
            let roots = g.roots().count();
            let missing: HashSet<&String> = (0..g.len()).flat_map(|i| g.missing(i)).collect();
            println!("files: {}  roots: {}  errors: {}  missing keys: {}", recs.len(), roots, failed.len(), missing.len());
            if errors {
                for r in failed {
                    println!("  {}: {}", r.path, r.error.as_deref().unwrap_or(""));
                }
                for m in missing {
                    println!("  (missing) {}", m);
                }
            }
        }
        Cmd::List { common, json } => {
            let g = build_graph(&common);
            let t = Instant::now();
            let mut catalog = Catalog::build(&g, &[&Model3dDetector, &Model2dDetector, &UnrealModelDetector, &UnrealSpineDetector, &AssetFileDetector]);
            unspiv_core::unity::detect::merge_folder_models(&g, &mut catalog.entries, &g.index.root);
            unspiv_core::unity::detect::hide_other_models(&mut catalog.entries, |_| false);
            catalog.entries.retain(|e| !unspiv_core::unity::detect::is_hidden(e));
            eprintln!("catalog: {} entries in {:.2?}", catalog.entries.len(), t.elapsed());
            if json {
                println!("{}", serde_json::to_string_pretty(&catalog.entries).unwrap());
            } else {
                for e in &catalog.entries {
                    let miss = if e.missing_count > 0 { format!("  missing {}", e.missing_count) } else { String::new() };
                    let kind = match &e.category {
                        Some(c) => format!("{}/{}", e.kind, c),
                        None => e.kind.clone(),
                    };
                    println!("{:<18} {:<40} {:>4} files  {}{}", kind, e.name, e.file_count, e.id, miss);
                }
            }
        }
        Cmd::Diff { base, common, limit } => {
            let detectors: [&dyn unspiv_core::Detector; 5] = [&Model3dDetector, &Model2dDetector, &UnrealModelDetector, &UnrealSpineDetector, &AssetFileDetector];
            let old = build_graph(&Common { dir: base, no_cache: common.no_cache, cache_dir: common.cache_dir.clone(), jobs: common.jobs });
            let new = build_graph(&common);
            let t = Instant::now();
            let (old_catalog, new_catalog) = (Catalog::build(&old, &detectors), Catalog::build(&new, &detectors));
            let diff = unspiv_core::diff::diff_indexes(&new.index, &old.index);
            let changes = unspiv_core::diff::entry_changes(&new, &new_catalog, &diff);
            let removed = unspiv_core::diff::removed_entries(&old, &old_catalog, &diff);
            eprintln!("diff: {:.2?}", t.elapsed());
            let count = |c: unspiv_core::diff::Change| diff.files.iter().filter(|&&f| f == c).count();
            println!("files: added {} / changed {} / removed {}", count(unspiv_core::diff::Change::Added), count(unspiv_core::diff::Change::Changed), diff.removed.len());
            for (label, change) in [("added", unspiv_core::diff::Change::Added), ("changed", unspiv_core::diff::Change::Changed)] {
                let hits: Vec<_> = new_catalog.entries.iter().zip(&changes).filter(|(_, c)| **c == change).map(|(e, _)| e).collect();
                println!("{} entries: {}", label, hits.len());
                for e in hits.iter().take(limit) {
                    println!("  {:<18} {}", e.kind, e.name);
                }
            }
            println!("removed entries: {}", removed.len());
            for name in removed.iter().take(limit) {
                println!("  {}", name);
            }
        }
        Cmd::Clips { common, models } => show_clips(&common, &models),
        Cmd::Anim { common, key, out } => {
            let g = build_graph(&common);
            let Some(&root) = g.resolve(&key).first() else {
                eprintln!("見つかりません: {}", key);
                return;
            };
            let t = Instant::now();
            let sources: Vec<PathBuf> = unspiv_core::unity::clip_name_sources(&g, root).into_iter().map(|s| g.index.abs_path(&g.index.records[s])).collect();
            let path = g.index.abs_path(&g.index.records[root]);
            let am = unityfs::assets::AssetManager::open_path(&path).expect("open");
            let wanted = unityfs::anim::wanted_paths(&am);
            let mut names = unityfs::anim::ClipNames::collect(&am);
            println!("candidates {}, wanted {}, unresolved {}", sources.len(), wanted.len(), names.unresolved(&wanted));
            names.add_files(&sources, &wanted);
            println!("unresolved after search {}", names.unresolved(&wanted));
            eprintln!("names: {:.2?}", t.elapsed());
            for (file, sf) in &am.files {
                for obj in sf.objects.iter().filter(|o| o.class_id == 74) {
                    let Ok(clip) = am.read_object_value(file, 0, obj.path_id) else { continue };
                    let Some(yaml) = unityfs::anim::anim_yaml(&clip, &names, &sf.unity_version) else { continue };
                    let unresolved = yaml.matches("path: path_").count() + yaml.matches("missed_").count();
                    let curves = yaml.matches("  - curve:").count();
                    println!("{} curves {} unresolved {}", clip.get("m_Name").and_then(|n| n.as_str()).unwrap_or(""), curves, unresolved);
                    if let Some(dir) = &out {
                        let _ = std::fs::create_dir_all(dir);
                        let _ = std::fs::write(dir.join(format!("{}_{}.anim", clip.get("m_Name").and_then(|n| n.as_str()).unwrap_or("clip"), obj.path_id)), yaml);
                    }
                }
            }
        }
        Cmd::Deps { common, keys, reverse, roots, tree, depth } => {
            let mut g = build_graph(&common);
            let mut targets = Vec::new();
            for key in &keys {
                let hits = g.resolve(key);
                match hits.len() {
                    0 => eprintln!("見つかりません: {}", key),
                    n if n > 20 => {
                        eprintln!("{}: {} 件一致しました。もっと絞り込んでください", key, n);
                        for &h in hits.iter().take(20) {
                            eprintln!("  {}", g.index.records[h].path);
                        }
                    }
                    _ => targets.extend(hits),
                }
            }
            if targets.is_empty() {
                std::process::exit(1);
            }
            unspiv_core::unity::links::link_same_shapes(&mut g, &targets);
            for i in targets {
                let r = &g.index.records[i];
                if let Some(e) = &r.error {
                    eprintln!("警告: {} を読み込めませんでした ({})", r.path, e);
                }
                if reverse || roots {
                    println!("\n{}", r.path);
                    print_tree(&g, i, &|n| g.referrers(n).iter().map(|&x| Ok(x)).collect(), depth, "", &mut HashSet::new());
                    if roots {
                        for root in g.roots_of(i) {
                            show_closure(&g, root);
                        }
                    }
                } else if tree {
                    println!("\n{}", r.path);
                    let walk = |n: usize| {
                        let mut v: Vec<Result<usize, String>> = g.deps(n).iter().map(|&x| Ok(x)).collect();
                        v.extend(g.missing(n).iter().cloned().map(Err));
                        v
                    };
                    print_tree(&g, i, &walk, depth, "", &mut HashSet::new());
                } else {
                    show_closure(&g, i);
                }
            }
        }
    }
}

fn show_clips(common: &Common, wanted: &[String]) {
    use unspiv_core::clip_owner::{ClipFileName, NameWords, clips_of_model, is_claimed};
    use unspiv_core::env::clip_store::ClipStore;
    let g = build_graph(common);
    let index = &g.index;
    let catalog = Catalog::build(&g, &[&Model3dDetector]);
    let entries: Vec<_> = catalog.entries.iter().filter(|e| e.kind == unspiv_core::unity::KIND_MODEL3D && e.engine == "unity").collect();
    let t = Instant::now();
    let name = |i: usize| unspiv_core::naming::record_name(&index.records[i], &["AnimationClip"]);
    let unity: Vec<usize> = (0..index.records.len()).filter(|&i| index.records[i].engine == "unity").collect();
    let names = NameWords::new(unity.iter().map(|&i| (i, name(i), index.records[i].has_type("AnimationClip"))));
    let others = names.others(entries.iter().map(|e| e.name.as_str()));
    let clips: Vec<usize> = unity.into_iter().filter(|&i| index.records[i].has_type("AnimationClip")).collect();
    let files: Vec<ClipFileName> = clips.iter().map(|&i| ClipFileName { name: name(i), listed: true }).collect();
    let cache_dir = (!common.no_cache).then(|| common.cache_dir.clone().unwrap_or_else(index::default_cache_dir));
    let store = ClipStore::new(index, cache_dir.map(|dir| index::cache_file_in(&dir, &index.root)));
    eprintln!("names of {} files: {:.2?}", clips.len(), t.elapsed());
    for model in wanted {
        let Some(e) = entries.iter().find(|e| e.name == *model) else {
            eprintln!("見つかりません: {}", model);
            continue;
        };
        let (t, before) = (Instant::now(), store.read_bytes());
        let parts: Vec<String> = e.closure(&g).0.into_iter().map(name).collect();
        let identity = names.identity(&e.name, &parts, |files| store.clip_names(files, &|| true));
        let by_bones = identity.as_ref().is_none_or(|own| !own.proven);
        let own = identity.map(|own| own.word);
        let decided = store.read_bytes() - before;
        let mut picked: Vec<usize> = clips.iter().zip(clips_of_model(own.as_deref(), &others, &files)).filter(|(_, picked)| *picked).map(|(&i, _)| i).collect();
        store.read(&picked, &|| true);
        let named: HashSet<usize> = picked.iter().copied().collect();
        let folder = |i: usize| index.records[i].path.rsplit_once('/').map_or("", |(folder, _)| folder);
        let home = folder(e.root);
        let is_near = |i: usize| {
            let (parent, name) = folder(i).rsplit_once('/').unwrap_or(("", folder(i)));
            home.is_empty() || folder(i) == home || folder(i).starts_with(&format!("{home}/")) || (name.starts_with("_shared") && home.rsplit_once('/').map_or("", |(parent, _)| parent) == parent)
        };
        let main: Vec<(usize, PathBuf)> = std::iter::once(e.root).chain(e.parts.iter().copied()).map(|i| (i, index.abs_path(&index.records[i]))).collect();
        let fitting = if by_bones {
            store.own_clips_if_model_has_any(&main, &picked, &|| true).unwrap_or_default()
        } else if index.records[e.root].has_type("Avatar") {
            let doubtful: Vec<usize> = picked.iter().copied().filter(|&i| !is_near(i) || index.records[i].has_type("SkinnedMeshRenderer")).collect();
            store.own_clips(&main, &doubtful, &|| true).unwrap_or_default()
        } else {
            Default::default()
        };
        picked.retain(|i| fitting.get(i).is_none_or(|own| !own.clips.is_empty()));
        let mb = |bytes: u64| bytes / 1_000_000;
        eprintln!("{} ({}): {} files, {} MB read ({} MB to find the name), {:.2?}", model, own.as_deref().unwrap_or("-"), picked.len(), mb(store.read_bytes() - before), mb(decided), t.elapsed());
        let characters = entries.iter().filter(|e| e.category.as_deref() == Some(unspiv_core::unity::CATEGORY_CHARACTER)).map(|e| e.name.as_str());
        let rivals = own.as_deref().map(|own| names.rivals(&e.name, own, characters)).unwrap_or_default();
        let is_free = |i: usize| own.is_some() && !named.contains(&i) && is_near(i) && !index.records[i].has_type("SkinnedMeshRenderer") && !is_claimed(&name(i), &rivals);
        let unclaimed: Vec<usize> = clips.iter().copied().filter(|&i| is_free(i)).collect();
        let humanoid = main.iter().any(|(_, path)| unspiv_core::env::Environment::open_path(path).is_ok_and(|env| env.has_humanoid_avatar()));
        let (t, before) = (Instant::now(), store.read_bytes());
        let mut shared = HashMap::new();
        store.clips_of_skeleton(&main, humanoid, &unclaimed, &|| true, &|| true, &|_, _| {}, &mut |clips| shared.extend(clips));
        eprintln!("  same skeleton: {} clips in {} of {} files, {} MB read, {:.2?}", shared.values().map(|own| own.clips.len()).sum::<usize>(), shared.len(), unclaimed.len(), mb(store.read_bytes() - before), t.elapsed());
        for (i, own) in unclaimed.iter().filter_map(|i| Some((i, shared.get(i)?))) {
            println!("{}\t+\t{}\t{}/{}\t{}", model, index.records[*i].path, own.clips.len(), store.get(*i).clips.len(), own.names.first().map_or("", String::as_str));
        }
        for i in picked {
            println!("{}\t=\t{}\t{}/{}\t{}", model, index.records[i].path, fitting.get(&i).unwrap_or(store.get(i)).clips.len(), store.get(i).clips.len(), store.get(i).names.first().map_or("", String::as_str));
        }
    }
    store.save();
}

fn show_closure(g: &DepGraph, i: usize) {
    let (files, missing) = g.closure(i);
    println!("\n== {}  ({} ファイル)", g.index.records[i].path, files.len());
    for f in files {
        println!("  {}", g.index.records[f].path);
    }
    for m in missing {
        println!("  (見つからない) {}", m);
    }
}

fn print_tree(
    g: &DepGraph,
    n: usize,
    walk: &dyn Fn(usize) -> Vec<Result<usize, String>>,
    depth: i32,
    prefix: &str,
    seen: &mut HashSet<usize>,
) {
    let children = walk(n);
    if depth == 0 || children.is_empty() {
        return;
    }
    let count = children.len();
    for (k, c) in children.into_iter().enumerate() {
        let last = k + 1 == count;
        let mark = if last { "└ " } else { "├ " };
        match c {
            Err(key) => println!("{}{}(見つからない) {}", prefix, mark, key),
            Ok(c) => {
                let again = !seen.insert(c);
                println!("{}{}{}{}", prefix, mark, g.index.records[c].path, if again { "  (既出)" } else { "" });
                if !again {
                    let p = format!("{}{}", prefix, if last { "  " } else { "│ " });
                    print_tree(g, c, walk, depth - 1, &p, seen);
                }
            }
        }
    }
}

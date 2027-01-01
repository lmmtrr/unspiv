use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::{Path, PathBuf};
use std::time::Instant;

use clap::Subcommand;
use unityfs::assets::AssetManager;
use unityfs::metadata::Metadata;
use unityfs::{Bundle, Reader, SerializedFile, UnityValue, UnityVersion};
use unspiv_core::env::Environment;

#[derive(Subcommand)]
pub enum Inspect {
    #[command(about = "Unity バンドルを Environment で読み、オブジェクト数と JSON/バイナリ量を表示")]
    Dump {
        #[arg(long, help = "クリップを選んだときと同じ読み方 (クリップと階層だけ)")]
        clips: bool,
        #[arg(required = true)]
        files: Vec<PathBuf>,
        #[arg(long)]
        json: bool,
    },
    #[command(about = "getObjects の JSON で大きい部分を表示")]
    JsonSize {
        file: PathBuf,
        #[arg(long, default_value_t = 15)]
        top: usize,
    },
    #[command(about = "バンドルの container パスと main asset")]
    Container {
        #[arg(required = true)]
        files: Vec<PathBuf>,
        #[arg(long, default_value_t = 12)]
        limit: usize,
    },
    #[command(about = "MonoBehaviour のスクリプトフィールド名")]
    Fields {
        #[arg(required = true)]
        files: Vec<PathBuf>,
    },
    #[command(about = "オブジェクトの値を JSON で表示 (class で絞り込み、image data 等は省略)")]
    Objects {
        file: PathBuf,
        #[arg(long)]
        class: Vec<i32>,
    },
    #[command(about = "Unity アセットをフォルダへ展開 (アプリの stage と同じ処理)")]
    Extract {
        out: PathBuf,
        #[arg(required = true)]
        files: Vec<PathBuf>,
    },
    #[command(about = "ファイル群から GLB を組み立てる")]
    Glb {
        out: PathBuf,
        #[arg(required = true)]
        files: Vec<PathBuf>,
        #[arg(long = "part")]
        parts: Vec<PathBuf>,
        #[arg(long, help = "法線マップなどを入れない")]
        base_only: bool,
    },
    #[command(about = "Unity バージョンと、消されている場合に型ハッシュから推定した範囲")]
    Version {
        #[arg(required = true)]
        files: Vec<PathBuf>,
    },
    #[command(about = "外部 CAB への参照のうち、渡したファイルで解決できないもの")]
    Refs {
        #[arg(required = true)]
        files: Vec<PathBuf>,
    },
    #[command(about = "Texture2D/Sprite を全部デコードしてエラー・panic を数える")]
    Textures {
        #[arg(required = true)]
        paths: Vec<PathBuf>,
        #[arg(long)]
        stats: bool,
        #[arg(long)]
        limit: Option<usize>,
    },
    #[command(about = "AudioClip の形式とリソース先頭バイト")]
    Audio {
        #[arg(required = true)]
        files: Vec<PathBuf>,
        #[arg(long, default_value_t = 4)]
        limit: usize,
    },
    #[command(about = "Shader を ShaderLab 形式のテキストにして書き出す (--out なしは名前とサイズだけ)")]
    Shader {
        #[arg(required = true)]
        files: Vec<PathBuf>,
        #[arg(long)]
        out: Option<PathBuf>,
    },
    #[command(about = "Unreal フォルダのメッシュ・マテリアル・アニメを読む")]
    Unreal {
        dir: PathBuf,
        #[arg(long, default_value_t = 3)]
        anims: usize,
    },
}

pub fn run(cmd: Inspect) -> Result<(), String> {
    match cmd {
        Inspect::Dump { clips, files, json } => dump(&files, clips, json),
        Inspect::JsonSize { file, top } => json_size(&file, top),
        Inspect::Container { files, limit } => container(&files, limit),
        Inspect::Fields { files } => fields(&files),
        Inspect::Objects { file, class } => objects(&file, &class),
        Inspect::Extract { out, files } => extract(&out, &files),
        Inspect::Glb { out, files, parts, base_only } => glb(&out, &files, &parts, !base_only),
        Inspect::Version { files } => version(&files),
        Inspect::Refs { files } => refs(&files),
        Inspect::Textures { paths, stats, limit } => textures(&paths, stats, limit.unwrap_or(usize::MAX)),
        Inspect::Audio { files, limit } => audio(&files, limit),
        Inspect::Shader { files, out } => shader(&files, out.as_deref()),
        Inspect::Unreal { dir, anims } => unreal(&dir, anims),
    }
}

fn read(path: &Path) -> Result<Vec<u8>, String> {
    std::fs::read(path).map_err(|e| format!("{}: {}", path.display(), e))
}

fn file_name(path: &Path) -> String {
    path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
}

fn load_bundle(path: &Path, am: &mut AssetManager, raw: bool) -> Result<(), String> {
    let mut reader = Reader::new(read(path)?, UnityVersion::default());
    let bundle = Bundle::read(&mut reader).map_err(|e| format!("{}: {}", path.display(), e))?;
    for entry in bundle.files {
        if entry.name.ends_with(".resS") || entry.name.ends_with(".resource") {
            if raw {
                am.add_raw_file(entry.name, entry.data);
            }
        } else if entry.data.len() > 20 {
            let sf = SerializedFile::read(&mut Reader::new(entry.data, bundle.engine_version.clone()));
            am.add_file(entry.name, sf);
        }
    }
    Ok(())
}

fn dump(files: &[PathBuf], clips: bool, json: bool) -> Result<(), String> {
    for path in files {
        let t = Instant::now();
        let mut env = if clips { Environment::open_clips_lazy(path)? } else { Environment::open_path(path)? };
        let blobs: usize = env.take_blobs().iter().map(|b| b.len()).sum();
        let objects = env.getObjects();
        if json {
            println!("{}", objects);
            continue;
        }
        let parsed: serde_json::Value = serde_json::from_str(&objects).map_err(|e| e.to_string())?;
        let count = parsed.as_array().map(|a| a.len()).unwrap_or(0);
        println!("{:>6} objects {:>9} bytes json {:>9} bytes blobs {:>6} ms  {}", count, objects.len(), blobs, t.elapsed().as_millis(), path.display());
    }
    Ok(())
}

fn size_walk(v: &serde_json::Value, path: String, depth: usize, out: &mut BTreeMap<String, usize>) {
    let size = v.to_string().len();
    if depth >= 4 || size < 100_000 {
        *out.entry(path).or_default() += size;
        return;
    }
    match v {
        serde_json::Value::Object(m) => m.iter().for_each(|(k, c)| size_walk(c, format!("{}.{}", path, k), depth + 1, out)),
        serde_json::Value::Array(a) => a.iter().for_each(|c| size_walk(c, format!("{}[]", path), depth + 1, out)),
        _ => *out.entry(path).or_default() += size,
    }
}

fn json_size(path: &Path, top: usize) -> Result<(), String> {
    let env = Environment::new(read(path)?, None, Vec::new());
    let objects: serde_json::Value = serde_json::from_str(&env.getObjects()).map_err(|e| e.to_string())?;
    let mut out = BTreeMap::new();
    size_walk(&objects, String::new(), 0, &mut out);
    let mut v: Vec<_> = out.into_iter().collect();
    v.sort_by(|a, b| b.1.cmp(&a.1));
    for (k, s) in v.iter().take(top) {
        println!("{:>12} {}", s, k);
    }
    Ok(())
}

fn container(files: &[PathBuf], limit: usize) -> Result<(), String> {
    for path in files {
        let t = Instant::now();
        let meta = Metadata::open(path).map_err(|e| format!("{}: {}", path.display(), e))?;
        let mut names = Vec::new();
        let mut main = None;
        for entry in &meta.files {
            names.extend(meta.container(entry));
            main = main.or_else(|| meta.main_asset_name(entry));
        }
        println!("{} ms {} ({} entries, main {:?})", t.elapsed().as_millis(), file_name(path), names.len(), main);
        for n in names.iter().take(limit) {
            println!("    {}", n);
        }
    }
    Ok(())
}

fn fields(files: &[PathBuf]) -> Result<(), String> {
    for path in files {
        let meta = Metadata::open(path).map_err(|e| format!("{}: {}", path.display(), e))?;
        println!("{}", file_name(path));
        let mut seen = BTreeSet::new();
        for entry in &meta.files {
            for fields in entry.script_fields() {
                let fields: Vec<&str> = fields.into_iter().filter(|n| !n.starts_with("m_")).collect();
                if !fields.is_empty() && seen.insert(fields.join(",")) {
                    println!("    {}", fields.join(", "));
                }
            }
        }
    }
    Ok(())
}

fn extract(out: &Path, files: &[PathBuf]) -> Result<(), String> {
    for path in files {
        let t = Instant::now();
        let name = path.file_stem().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let dir = out.join(name.chars().take(40).collect::<String>());
        match unityfs::extract_unity_assets_from_path(path, &dir) {
            Ok(files) => println!("{:>5} ms {:>3} files  {}", t.elapsed().as_millis(), files.len(), path.display()),
            Err(e) => println!("ERR {} {}", path.display(), e),
        }
    }
    Ok(())
}

fn version(files: &[PathBuf]) -> Result<(), String> {
    for path in files {
        for entry in &unityfs::metadata::Metadata::open(path)?.files {
            let sf = &entry.file;
            let hashes: Vec<(i32, [u8; 16])> = sf.types.iter().map(|t| (t.class_id, t.hash)).collect();
            let range = match unityfs::version_detect::detect(&hashes, sf.version) {
                Some(d) => format!("hashes {}..{} ({}/{} types)", d.oldest, d.newest, d.matched, hashes.len()),
                None => "hashes unknown".to_string(),
            };
            println!("{} {:?}  {}  type tree {}  {} {}", sf.unity_version, sf.version_origin, range, sf.enable_type_tree, file_name(path), entry.name);
        }
    }
    Ok(())
}

fn glb(out: &Path, files: &[PathBuf], parts: &[PathBuf], maps: bool) -> Result<(), String> {
    let t = Instant::now();
    let paths: Vec<PathBuf> = files.iter().chain(parts).cloned().collect();
    let flags: Vec<bool> = files.iter().map(|_| false).chain(parts.iter().map(|_| true)).collect();
    let glb = unspiv_core::env::glb::build_glb_from_paths(&paths, &flags, maps)?;
    std::fs::write(out, &glb).map_err(|e| e.to_string())?;
    eprintln!("{}: {} KB in {} ms", out.display(), glb.len() / 1024, t.elapsed().as_millis());
    Ok(())
}

fn pptr_walk(v: &UnityValue, path: &str, out: &mut Vec<(String, i32)>) {
    match v {
        UnityValue::PPtr { file_id, path_id } if *file_id > 0 && *path_id != 0 => out.push((path.to_string(), *file_id)),
        UnityValue::Map(m) => m.iter().for_each(|(k, c)| pptr_walk(c, &format!("{}.{}", path, k), out)),
        UnityValue::Array(a) => a.iter().for_each(|c| pptr_walk(c, &format!("{}[]", path), out)),
        _ => {}
    }
}

fn objects(path: &Path, classes: &[i32]) -> Result<(), String> {
    let mut am = AssetManager::new();
    load_bundle(path, &mut am, false)?;
    for (name, sf) in am.files.iter() {
        for obj in sf.objects.iter().filter(|o| classes.is_empty() || classes.contains(&o.class_id)) {
            let Ok(v) = am.read_object_skipping(name, 0, obj.path_id, &["image data", "m_Script", "m_VertexData", "m_IndexBuffer"]) else { continue };
            println!("{} {} {}", obj.path_id, obj.class_id, serde_json::to_string(&v).unwrap_or_default());
        }
    }
    Ok(())
}

fn refs(files: &[PathBuf]) -> Result<(), String> {
    let mut am = AssetManager::new();
    for path in files {
        load_bundle(path, &mut am, false)?;
    }
    let have: HashSet<String> = am.files.keys().map(|k| k.to_lowercase()).collect();
    let mut agg: BTreeMap<(String, String), usize> = BTreeMap::new();
    for (name, sf) in am.files.iter() {
        for obj in sf.objects.iter() {
            let Ok(v) = am.read_object_value(name, 0, obj.path_id) else { continue };
            let mut found = Vec::new();
            pptr_walk(&v, "", &mut found);
            for (field, fid) in found {
                let Some(ext) = sf.externals.get(fid as usize - 1) else { continue };
                let cab = ext.path_name.replace('\\', "/").rsplit('/').next().unwrap_or("").to_lowercase();
                if have.contains(&cab) || cab.contains("unity default resources") || cab.contains("unity_builtin_extra") {
                    continue;
                }
                *agg.entry((format!("{}{}", obj.type_name(), field), cab)).or_default() += 1;
            }
        }
    }
    for ((field, cab), n) in agg {
        println!("{:>5}  {:<60} -> {}", n, field, cab);
    }
    Ok(())
}

fn texture_file(path: &Path, stats: bool, counts: &mut [usize; 3]) {
    let loaded = catch_unwind(|| {
        let mut am = AssetManager::new();
        load_bundle(path, &mut am, true).map(|_| am)
    });
    let am = match loaded {
        Ok(Ok(am)) => am,
        Ok(Err(_)) => return,
        Err(_) => {
            counts[2] += 1;
            println!("PANIC load {}", path.display());
            return;
        }
    };
    for (file, sf) in &am.files {
        for obj in sf.objects.iter().filter(|o| o.class_id == 28 || o.class_id == 213) {
            let r = catch_unwind(AssertUnwindSafe(|| -> Result<(), String> {
                let v = am.read_object_value(file, 0, obj.path_id)?;
                if obj.class_id != 28 {
                    return Ok(());
                }
                let (w, h, rgba) = unspiv_core::env::texture_rgba(&am, &v, obj.path_id, Some(file)).ok_or("decode failed")?;
                if stats {
                    let px = (rgba.len() / 4).max(1) as f64;
                    let clear = rgba.chunks(4).filter(|p| p[3] == 0).count() as f64;
                    let black = rgba.chunks(4).filter(|p| p[0] == 0 && p[1] == 0 && p[2] == 0).count() as f64;
                    let fmt = v.get("m_TextureFormat").map(|f| format!("{:?}", f)).unwrap_or_default();
                    println!("{}x{} len {} (expect {}) fmt {} alpha0 {:.0}% black {:.0}%  {}", w, h, rgba.len(), w * h * 4, fmt, clear * 100.0 / px, black * 100.0 / px, path.display());
                }
                Ok(())
            }));
            match r {
                Ok(Ok(())) => counts[0] += 1,
                Ok(Err(e)) => {
                    counts[1] += 1;
                    println!("ERR   {} {} {}: {}", path.display(), obj.class_id, obj.path_id, e);
                }
                Err(_) => {
                    counts[2] += 1;
                    println!("PANIC {} {} {}", path.display(), obj.class_id, obj.path_id);
                }
            }
        }
    }
}

fn texture_walk(path: &Path, stats: bool, counts: &mut [usize; 3], limit: &mut usize) {
    if *limit == 0 {
        return;
    }
    if path.is_dir() {
        let Ok(rd) = std::fs::read_dir(path) else { return };
        for e in rd.flatten() {
            texture_walk(&e.path(), stats, counts, limit);
        }
    } else {
        *limit -= 1;
        let unity = std::fs::File::open(path).ok().and_then(|mut f| {
            let mut head = [0u8; 8];
            std::io::Read::read_exact(&mut f, &mut head).ok().map(|_| &head == b"UnityFS\0")
        });
        if unity == Some(true) {
            texture_file(path, stats, counts);
        }
    }
}

fn textures(paths: &[PathBuf], stats: bool, mut limit: usize) -> Result<(), String> {
    let mut counts = [0; 3];
    for path in paths {
        texture_walk(path, stats, &mut counts, &mut limit);
    }
    println!("ok {} err {} panic {}", counts[0], counts[1], counts[2]);
    Ok(())
}

fn shader(files: &[PathBuf], out: Option<&Path>) -> Result<(), String> {
    for path in files {
        let mut am = AssetManager::new();
        load_bundle(path, &mut am, true)?;
        for (name, sf) in &am.files {
            for obj in sf.objects.iter().filter(|o| o.class_id == 48) {
                let t = Instant::now();
                let v = am.read_object_value(name, 0, obj.path_id)?;
                let title = unityfs::shader::shader_name(&v).unwrap_or_else(|| obj.path_id.to_string());
                let text = unityfs::shader::shader_text(&v, &sf.unity_version).unwrap_or_default();
                println!("{} {} bytes, {} ms", title, text.len(), t.elapsed().as_millis());
                if let Some(dir) = out {
                    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
                    let file = format!("{}_{}.shader", title.replace(['/', '\\', ':', '*', '?', '"', '<', '>', '|'], "_"), obj.path_id);
                    std::fs::write(dir.join(file), text).map_err(|e| e.to_string())?;
                }
            }
        }
    }
    Ok(())
}

fn audio(files: &[PathBuf], limit: usize) -> Result<(), String> {
    for path in files {
        let mut am = AssetManager::new();
        load_bundle(path, &mut am, true)?;
        let names: Vec<String> = am.files.keys().cloned().collect();
        for name in names {
            let ids: Vec<i64> = am.files[&name].objects.iter().filter(|o| o.class_id == 83).map(|o| o.path_id).collect();
            for (k, id) in ids.iter().take(limit).enumerate() {
                let v = am.read_object_value(&name, 0, *id)?;
                let res = v.get("m_Resource");
                let field = |key: &str| format!("{:?}", res.and_then(|r| r.get(key)));
                println!("{:?} fmt={:?} ch={:?} freq={:?} len={:?} src={} off={} size={}", v.get("m_Name"), v.get("m_CompressionFormat"), v.get("m_Channels"), v.get("m_Frequency"), v.get("m_Length"), field("m_Source"), field("m_Offset"), field("m_Size"));
                if k > 0 {
                    continue;
                }
                if let UnityValue::Map(m) = &v {
                    println!("  keys {:?}", m.keys().collect::<Vec<_>>());
                }
                let (Some(UnityValue::String(s)), Some(o)) = (res.and_then(|r| r.get("m_Source")), res.and_then(|r| r.get("m_Offset"))) else { continue };
                let o = match o {
                    UnityValue::UInt64(x) => *x as usize,
                    UnityValue::Int64(x) => *x as usize,
                    _ => 0,
                };
                let Some(raw) = s.rsplit('/').next().and_then(|n| am.raw_files.get(n)) else { continue };
                let head = &raw[o.min(raw.len())..(o + 96).min(raw.len())];
                println!("  head {:02x?}", head);
                println!("  ascii {:?}", String::from_utf8_lossy(&head[..head.len().min(4)]));
            }
            println!("{} audio clips in {}", ids.len(), name);
        }
    }
    Ok(())
}

fn unreal_walk(dir: &Path, root: &Path, env: &mut unrealfs::UeEnvironment) -> Result<(), String> {
    for e in std::fs::read_dir(dir).map_err(|e| e.to_string())?.flatten() {
        let p = e.path();
        if p.is_dir() {
            unreal_walk(&p, root, env)?;
        } else if unrealfs::is_unreal_file(&p.to_string_lossy()) {
            let rel = p.strip_prefix(root).map_err(|e| e.to_string())?.to_string_lossy().replace('\\', "/");
            env.add_file(&rel, read(&p)?);
        }
    }
    Ok(())
}

fn unreal(root: &Path, anims: usize) -> Result<(), String> {
    let t = Instant::now();
    let mut env = unrealfs::UeEnvironment::default();
    unreal_walk(root, root, &mut env)?;
    println!("needs mappings: {}  errors: {:?}", env.needs_mappings(), env.errors());
    for m in &env.meshes() {
        match env.load_mesh(&m.path) {
            Ok(d) => {
                let mats: Vec<_> = d.materials.iter().filter_map(|s| s.material.clone()).collect();
                println!("mesh {} ({}): {} verts, {} bones, {} morphs, {} materials", m.path, d.version, d.positions.len() / 3, d.bones.len(), d.morphs.len(), mats.len());
                for mat in mats.iter().take(2) {
                    let info = env.material_info(mat);
                    let tex: Vec<_> = info.iter().flat_map(|i| i.textures.iter().map(|t| format!("{}={}", t.name, t.texture))).collect();
                    println!("    {} -> {:?}", mat, tex);
                    if let Some(first) = info.as_ref().and_then(|i| i.textures.first()) {
                        match env.texture(&first.texture) {
                            Ok(t) => println!("    texture {}x{} {}", t.width, t.height, t.format),
                            Err(e) => println!("    texture error {}", e),
                        }
                    }
                }
            }
            Err(e) => println!("mesh {} error {}", m.path, e),
        }
    }
    let list = env.animation_list();
    println!("{} animations", list.len());
    for a in list.iter().take(anims) {
        match env.sample_animation(&a.path, &[]) {
            Ok(s) => println!("  {} {} frames {} bones {} curves", a.path, s.info.num_frames, s.bones.len(), s.curves.len()),
            Err(e) => println!("  {} error {}", a.path, e),
        }
    }
    println!("{:.2?}", t.elapsed());
    Ok(())
}

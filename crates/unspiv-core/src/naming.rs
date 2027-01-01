const EXTENSIONS: &[&str] = &[".bundle", ".assetbundle", ".unity3d", ".ab", ".assets", ".asset", ".bytes", ".uasset", ".umap"];

pub fn stem(file_name: &str) -> &str {
    let lower = file_name.to_ascii_lowercase();
    for ext in EXTENSIONS {
        if lower.ends_with(ext) {
            return &file_name[..file_name.len() - ext.len()];
        }
    }
    file_name
}

pub fn hash32(file_name: &str) -> Option<&str> {
    let s = stem(file_name);
    if s.len() < 32 {
        return None;
    }
    let tail = &s[s.len() - 32..];
    let ok = tail.bytes().all(|b| b.is_ascii_hexdigit());
    let boundary = s.len() == 32 || s[..s.len() - 32].ends_with('_');
    (ok && boundary).then_some(tail)
}

pub fn is_hash_only(file_name: &str) -> bool {
    hash32(file_name).is_some_and(|h| h.len() == stem(file_name).len())
}

pub fn record_name(record: &crate::FileRecord, type_names: &[&str]) -> String {
    match &record.asset_name {
        Some(name) if is_hash_only(record.file_name()) => name.clone(),
        _ => display_name(record.file_name(), type_names),
    }
}

pub fn display_name(file_name: &str, type_names: &[&str]) -> String {
    let mut s = stem(file_name);
    if let Some(h) = hash32(s) {
        s = s[..s.len() - h.len()].trim_end_matches('_');
    }
    for t in type_names {
        if let Some(rest) = s.strip_suffix(t).and_then(|r| r.strip_suffix('_')) {
            s = strip_count(rest);
            break;
        }
    }
    for ext in INNER_EXTENSIONS {
        if let Some(rest) = s.strip_suffix(ext).filter(|r| !r.is_empty()) {
            s = rest;
            break;
        }
    }
    if s.is_empty() { stem(file_name).to_string() } else { s.to_string() }
}

const INNER_EXTENSIONS: &[&str] = &[".prefab", ".asset", ".model3", ".moc3", ".cdi3", ".skel", ".skl", ".atlas"];

fn strip_count(s: &str) -> &str {
    if let Some(pos) = s.rfind("_x") {
        let digits = &s[pos + 2..];
        if !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()) {
            return &s[..pos];
        }
    }
    s
}

pub fn skeleton_stem(name: &str) -> &str {
    let lower = name.to_ascii_lowercase();
    [".skel.bytes", ".json.bytes", ".json.txt", ".skel", ".json", ".bytes", ".txt"]
        .iter()
        .find(|ext| lower.ends_with(*ext))
        .map_or(name, |ext| &name[..name.len() - ext.len()])
}

#[cfg(test)]
mod tests {
    use super::*;

    const TYPES: &[&str] = &["GameObject", "Material", "Texture2D", "AnimationClip"];

    #[test]
    fn strips_hash_and_type() {
        assert_eq!(display_name("BastiSSR01_GameObject__0ed9edb7137fc1cd33ec61b427bd8c7a.bundle", TYPES), "BastiSSR01");
        assert_eq!(display_name("c_Helena_dorm_x14_Material__a81eaea32120d6796f40efd0a1cc97d3.bundle", TYPES), "c_Helena_dorm");
        assert_eq!(
            display_name("Control_BastiSSR01_Sit_0_End_L_x26_AnimationClip__7630b0a34189eaba6ccd802aace1a021.bundle", TYPES),
            "Control_BastiSSR01_Sit_0_End_L"
        );
    }

    #[test]
    fn keeps_unknown_suffix() {
        assert_eq!(display_name("hero_mesh.unity3d", TYPES), "hero_mesh");
        assert_eq!(display_name("x_Shader__b9dbad4ed32aa63eca841419e995c15c.bundle", TYPES), "x_Shader");
        assert_eq!(display_name("1039_ext_prefab.assetbundle", TYPES), "1039_ext_prefab");
        assert_eq!(display_name("l2d_100.prefab_ae9f930cb72fe8eb10d7e8d569202cef.bundle", TYPES), "l2d_100");
    }

    #[test]
    fn hash_only() {
        assert_eq!(hash32("b9dbad4ed32aa63eca841419e995c15c"), Some("b9dbad4ed32aa63eca841419e995c15c"));
        assert_eq!(display_name("b9dbad4ed32aa63eca841419e995c15c.bundle", TYPES), "b9dbad4ed32aa63eca841419e995c15c");
        assert_eq!(hash32("ab9dbad4ed32aa63eca841419e995c15c"), None);
    }
}

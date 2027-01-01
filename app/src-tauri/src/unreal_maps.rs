use std::collections::HashMap;

use regex::Regex;
use unrealfs::material::{MaterialInfo, TextureParam};
use unrealfs::texture::DecodedTexture;

#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct Channel {
    pub texture: String,
    pub index: usize,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct Surface {
    pub occlusion: Option<Channel>,
    pub roughness: Option<Channel>,
    pub metallic: Option<Channel>,
}

#[derive(Debug, Default, PartialEq)]
pub struct Maps {
    pub normal: Option<String>,
    pub surface: Surface,
    pub emission: Option<String>,
    pub emissive: [f32; 3],
}

pub struct MapPickers {
    normal_param: Regex,
    normal_texture: Regex,
    detail: Regex,
    occlusion: Regex,
    roughness: Regex,
    metallic: Regex,
    emission: Regex,
    emissive_color: Regex,
    emissive_strength: Regex,
}

fn file_name(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

fn stem(path: &str) -> String {
    let name = file_name(path);
    name.rsplit_once('_').map_or(name, |(s, _)| s).to_lowercase()
}

fn packed_order(name: &str) -> Option<String> {
    name.split(|c: char| !c.is_ascii_alphanumeric()).find_map(|token| {
        let letters = token.replace("AO", "A").replace('O', "A");
        let unique = letters.chars().enumerate().all(|(i, c)| "ARMEHS".contains(c) && !letters[..i].contains(c));
        ((3..=4).contains(&letters.len()) && unique && letters.contains('R') && letters.contains('M')).then_some(letters)
    })
}

pub fn is_packed(name: &str) -> bool {
    packed_order(name).is_some_and(|order| order.contains('A'))
}

fn packed_layout(order: &str) -> Option<[usize; 3]> {
    (order.len() == 3).then_some([order.find('A')?, order.find('R')?, order.find('M')?])
}

impl MapPickers {
    pub fn new() -> Self {
        let single = |words: &str| Regex::new(&format!(r"(?i)^({words})(_?(map|tex(ture)?))?(_?\d+)?$")).unwrap();
        Self {
            normal_param: single("(base_?)?normals?"),
            normal_texture: Regex::new(r"(?i)(_n|_nrm|_normal)$").unwrap(),
            detail: Regex::new(r"(?i)detail|noise|flow|wave|water|mask").unwrap(),
            occlusion: single("ao|(ambient_?)?occlusion"),
            roughness: single("rough(ness)?"),
            metallic: single("metal(lic|ness)?"),
            emission: single("(emissive|emission)(_?colou?r)?"),
            emissive_color: Regex::new(r"(?i)^(emissive|emission)(_?colou?r)?$").unwrap(),
            emissive_strength: Regex::new(r"(?i)^(emissive|emission)_?(intensity|strength|power|scale|level|brightness)$").unwrap(),
        }
    }

    pub fn pick(&self, info: &MaterialInfo, base: Option<&str>) -> Maps {
        let related = |texture: &str| base.is_some_and(|b| stem(b) == stem(texture));
        let find = |param: &Regex| {
            let matching = || info.textures.iter().filter(|t| param.is_match(&t.name) && Some(t.texture.as_str()) != base);
            matching().find(|t| related(&t.texture)).or_else(|| matching().next()).map(|t| t.texture.clone())
        };
        let by_suffix = || info.textures.iter().find(|t| self.normal_texture.is_match(file_name(&t.texture)) && !self.detail.is_match(&t.name) && related(&t.texture)).map(|t| t.texture.clone());
        let order_of = |t: &TextureParam| packed_order(&t.name).or_else(|| packed_order(file_name(&t.texture).rsplit('_').next()?));
        let packed = info.textures.iter().filter(|t| Some(t.texture.as_str()) != base && related(&t.texture)).find_map(|t| {
            let order = order_of(t)?;
            let disputed = info.textures.iter().any(|o| o.texture == t.texture && order_of(o).is_some_and(|other| other != order));
            Some((t.texture.clone(), packed_layout(&order).filter(|_| !disputed)?))
        });
        let channel = |param: &Regex, slot: usize| {
            let from_packed = packed.as_ref().map(|(texture, layout)| Channel { texture: texture.clone(), index: layout[slot] });
            from_packed.or_else(|| find(param).map(|texture| Channel { texture, index: 0 }))
        };
        let emission = find(&self.emission);
        let color = info.vectors.iter().find(|v| self.emissive_color.is_match(&v.name)).map_or([1.0; 3], |v| [v.value[0], v.value[1], v.value[2]]);
        let strength = info.scalars.iter().find(|s| self.emissive_strength.is_match(&s.name)).map_or(1.0, |s| s.value);
        let emissive = color.map(|c| Some(c * strength).filter(|v| v.is_finite()).unwrap_or(0.0).max(0.0));
        Maps {
            normal: find(&self.normal_param).or_else(by_suffix),
            surface: Surface { occlusion: channel(&self.occlusion, 0), roughness: channel(&self.roughness, 1), metallic: channel(&self.metallic, 2) },
            emission: emission.filter(|_| emissive != [0.0; 3]),
            emissive,
        }
    }
}

impl Surface {
    pub fn channels(&self) -> impl Iterator<Item = &Channel> {
        [&self.occlusion, &self.roughness, &self.metallic].into_iter().flatten()
    }

    pub fn is_empty(&self) -> bool {
        self.channels().next().is_none()
    }

    pub fn bake(&self, decoded: &HashMap<String, DecodedTexture>) -> Option<(usize, usize, Vec<u8>)> {
        let sources = [&self.occlusion, &self.roughness, &self.metallic].map(|c| c.as_ref().and_then(|c| Some((decoded.get(&c.texture)?, c.index))));
        let width = sources.iter().flatten().map(|(t, _)| t.width).max()?;
        let height = sources.iter().flatten().map(|(t, _)| t.height).max()?;
        let mut rgba = vec![255u8; width * height * 4];
        for (slot, source) in sources.iter().enumerate() {
            let Some((texture, index)) = source else { continue };
            for (i, px) in rgba.chunks_exact_mut(4).enumerate() {
                let (x, y) = (i % width * texture.width / width, i / width * texture.height / height);
                px[slot] = texture.rgba[(y * texture.width + x) * 4 + index];
            }
        }
        Some((width, height, rgba))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use unrealfs::material::{ScalarParam, VectorParam};

    fn material(textures: &[(&str, &str)]) -> MaterialInfo {
        let textures = textures.iter().map(|(n, t)| TextureParam { name: n.to_string(), texture: t.to_string() }).collect();
        MaterialInfo { textures, ..Default::default() }
    }

    fn channel(texture: &str, index: usize) -> Option<Channel> {
        Some(Channel { texture: texture.into(), index })
    }

    #[test]
    fn packed_names_spell_their_channels() {
        let layout = |name: &str| packed_order(name).and_then(|o| packed_layout(&o));
        assert_eq!(layout("ORM"), Some([0, 1, 2]));
        assert_eq!(layout("sp_ARM"), Some([0, 1, 2]));
        assert_eq!(layout("MRAO"), Some([2, 1, 0]));
        for name in ["MaterialMap", "MAER", "MASK", "Normal", "arm", "RM", "Ramp"] {
            assert_eq!(layout(name), None, "{name}");
        }
    }

    #[test]
    fn packed_maps_of_other_models_are_ignored() {
        let info = material(&[("sp_ARM", "/g/gun_b_r"), ("ORM", "/g/gun_a_r"), ("NormalMap", "/g/gun_a_n")]);
        let maps = MapPickers::new().pick(&info, Some("/g/gun_a_d"));
        assert_eq!(maps.normal.as_deref(), Some("/g/gun_a_n"));
        assert_eq!(maps.surface, Surface { occlusion: channel("/g/gun_a_r", 0), roughness: channel("/g/gun_a_r", 1), metallic: channel("/g/gun_a_r", 2) });
        assert!(MapPickers::new().pick(&info, Some("/g/gun_c_d")).surface.is_empty());
    }

    #[test]
    fn a_texture_named_with_two_layouts_is_left_out() {
        let info = material(&[("ARM", "/g/a_r"), ("MAER", "/g/a_r")]);
        assert!(MapPickers::new().pick(&info, Some("/g/a_d")).surface.is_empty());
    }

    #[test]
    fn unknown_packing_and_detail_normals_are_left_out() {
        let info = material(&[("MaterialMap", "/g/a_r"), ("DetailNormal", "/g/a_n"), ("EmissiveMap", "/g/a_e")]);
        assert_eq!(MapPickers::new().pick(&info, Some("/g/a_d")), Maps { emission: Some("/g/a_e".into()), emissive: [1.0; 3], ..Default::default() });
    }

    #[test]
    fn emission_uses_the_color_and_strength() {
        let mut info = material(&[("Emissive", "/g/a_e")]);
        info.vectors.push(VectorParam { name: "EmissiveColor".into(), value: [1.0, 0.5, 0.0, 1.0] });
        info.scalars.push(ScalarParam { name: "EmissiveIntensity".into(), value: 4.0 });
        assert_eq!(MapPickers::new().pick(&info, None).emissive, [4.0, 2.0, 0.0]);
        info.scalars[0].value = 0.0;
        assert_eq!(MapPickers::new().pick(&info, None).emission, None);
    }

    #[test]
    fn separate_maps_are_baked_into_one_image() {
        let texture = |w: usize, h: usize, v: u8| DecodedTexture { width: w, height: h, format: String::new(), rgba: vec![v; w * h * 4] };
        let decoded = HashMap::from([("r".to_string(), texture(4, 4, 90)), ("m".to_string(), texture(2, 2, 200))]);
        let surface = Surface { occlusion: channel("missing", 0), roughness: channel("r", 0), metallic: channel("m", 0) };
        let (w, h, rgba) = surface.bake(&decoded).unwrap();
        assert_eq!((w, h), (4, 4));
        assert!(rgba.chunks_exact(4).all(|p| p == [255, 90, 200, 255]));
    }
}

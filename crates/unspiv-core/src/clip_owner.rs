use std::collections::{BTreeMap, HashMap, HashSet};

const MIN_SHARE: f64 = 0.2;
const MIN_RARITY: f64 = 3.0;
const FEW_FILES: f64 = 5.0;
const MIN_CONSTANCY: f64 = 0.3;
const SAMPLE: usize = 16;

pub struct ClipFileName {
    pub name: String,
    pub listed: bool,
}

#[derive(Debug, PartialEq)]
pub struct Identity {
    pub word: String,
    pub proven: bool,
}

pub struct NameWords {
    total: usize,
    files: HashMap<String, usize>,
    clip_files: HashMap<String, Vec<usize>>,
}

impl NameWords {
    pub fn new(files: impl IntoIterator<Item = (usize, String, bool)>) -> Self {
        let mut out = Self { total: 0, files: HashMap::new(), clip_files: HashMap::new() };
        for (id, name, has_clips) in files {
            out.total += 1;
            for word in words(&name).into_iter().filter(|word| can_be_name(word)).collect::<HashSet<_>>() {
                if has_clips {
                    out.clip_files.entry(word.clone()).or_default().push(id);
                }
                *out.files.entry(word).or_default() += 1;
            }
        }
        out
    }

    pub fn identity(&self, model: &str, parts: &[String], read: impl Fn(&[usize]) -> Option<Vec<Vec<String>>>) -> Option<Identity> {
        let mut candidates = self.candidates(model);
        if candidates.is_empty() {
            candidates = self.shared_words(parts);
        }
        let mut best: Option<(f64, &String)> = None;
        let mut unproven = Vec::new();
        for (weight, word) in &candidates {
            if best.is_some_and(|(score, _)| score >= *weight) {
                break;
            }
            match constancy(word, &read(&sample(&self.clip_files[word]))?, self.clip_files[word].len()) {
                Some(constancy) if constancy >= MIN_CONSTANCY && best.is_none_or(|(score, _)| weight * constancy > score) => best = Some((weight * constancy, word)),
                Some(_) => {}
                None => unproven.push((*weight, word.clone())),
            }
        }
        best.map(|(_, word)| Identity { word: word.clone(), proven: true }).or_else(|| self.guess(&unproven).map(|word| Identity { word, proven: false }))
    }

    pub fn others<'a>(&self, models: impl IntoIterator<Item = &'a str>) -> HashSet<String> {
        models.into_iter().filter_map(|model| self.guess(&self.candidates(model))).collect()
    }

    pub fn rivals<'a>(&self, model: &str, own: &str, models: impl IntoIterator<Item = &'a str>) -> HashSet<String> {
        let mine: HashSet<String> = words(model).into_iter().chain([own.to_string()]).collect();
        let of_other = |other: &str| {
            let mut candidates = self.candidates(other);
            if candidates.iter().any(|(_, word)| word == own) {
                return None;
            }
            candidates.retain(|(_, word)| !mine.contains(word));
            self.guess(&candidates)
        };
        models.into_iter().filter_map(of_other).collect()
    }

    fn guess(&self, candidates: &[(f64, String)]) -> Option<String> {
        let score = |(weight, word): &(f64, String)| weight * self.clip_files[word].len() as f64 / (self.files[word] as f64 + FEW_FILES);
        candidates.iter().max_by(|a, b| score(a).total_cmp(&score(b)).then_with(|| b.1.cmp(&a.1))).map(|(_, word)| word.clone())
    }

    fn candidates(&self, model: &str) -> Vec<(f64, String)> {
        if crate::naming::is_hash_only(model) {
            return Vec::new();
        }
        let unique: HashSet<String> = words(model).into_iter().filter(|word| self.clip_files.contains_key(word)).collect();
        by_weight(unique.into_iter().map(|word| (self.rarity(&word), word)))
    }

    fn shared_words(&self, parts: &[String]) -> Vec<(f64, String)> {
        let mut counts: BTreeMap<String, usize> = BTreeMap::new();
        for part in parts.iter().filter(|part| !crate::naming::is_hash_only(part)) {
            for word in words(part).into_iter().collect::<HashSet<_>>() {
                *counts.entry(word).or_default() += 1;
            }
        }
        let share = |count: usize| count as f64 / parts.len() as f64;
        let kept = counts.into_iter().filter(|(word, count)| share(*count) >= MIN_SHARE && self.clip_files.contains_key(word) && self.rarity(word) >= MIN_RARITY);
        by_weight(kept.map(|(word, count)| (self.rarity(&word) * share(count), word)))
    }

    fn rarity(&self, word: &str) -> f64 {
        ((self.total as f64 + 1.0) / self.files[word] as f64).ln()
    }
}

fn by_weight(words: impl Iterator<Item = (f64, String)>) -> Vec<(f64, String)> {
    let mut out: Vec<(f64, String)> = words.collect();
    out.sort_by(|a, b| b.0.total_cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    out
}

fn sample(files: &[usize]) -> Vec<usize> {
    let count = files.len().min(SAMPLE);
    (0..count).map(|i| files[i * files.len() / count]).collect()
}

fn constancy(word: &str, files: &[Vec<String>], total: usize) -> Option<f64> {
    let hits = files.iter().filter(|clips| clips.len() > 1).map(|clips| (clips.iter().filter(|name| has_word(name, |w| w == word)).count(), clips.len()));
    let (constant, present) = hits.fold((0, 0), |(constant, present), (hits, all)| (constant + usize::from(hits == all), present + usize::from(hits > 0)));
    (present > 0).then(|| constant as f64 / (present as f64 + files.len() as f64 / total as f64))
}

fn has_word(name: &str, is_wanted: impl Fn(&str) -> bool) -> bool {
    words(name).iter().any(|word| is_wanted(word))
}

pub fn clips_of_model(own: Option<&str>, others: &HashSet<String>, files: &[ClipFileName]) -> Vec<bool> {
    let of_other = |f: &ClipFileName| has_word(&f.name, |word| Some(word) != own && others.contains(word));
    let named: Vec<bool> = files.iter().map(|f| is_named_after(own, &f.name)).collect();
    if !files.iter().zip(&named).any(|(f, &named)| f.listed && !named && of_other(f)) {
        return files.iter().zip(named).map(|(f, named)| f.listed || named).collect();
    }
    if named.contains(&true) {
        return named;
    }
    files.iter().map(|f| f.listed && !of_other(f)).collect()
}

pub fn is_claimed(name: &str, rivals: &HashSet<String>) -> bool {
    has_word(name, |word| rivals.contains(word))
}

pub fn is_named_after(own: Option<&str>, name: &str) -> bool {
    own.is_some_and(|own| has_word(name, |word| word == own))
}

fn can_be_name(word: &str) -> bool {
    word.len() != 1 && !word.chars().all(char::is_numeric)
}

fn words(name: &str) -> Vec<String> {
    let chars: Vec<char> = name.chars().collect();
    let mut words = Vec::new();
    let mut word = String::new();
    for (i, &c) in chars.iter().enumerate() {
        let starts_word = i > 0 && {
            let prev = chars[i - 1];
            let next_is_lower = chars.get(i + 1).is_some_and(|n| n.is_lowercase());
            prev.is_numeric() != c.is_numeric() || (c.is_uppercase() && (prev.is_lowercase() || (prev.is_uppercase() && next_is_lower)))
        };
        if (starts_word || !c.is_alphanumeric()) && !word.is_empty() {
            words.push(std::mem::take(&mut word));
        }
        if c.is_alphanumeric() {
            word.extend(c.to_lowercase());
        }
    }
    if !word.is_empty() {
        words.push(word);
    }
    words
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    const MODELS: [&str; 4] = ["c_Fox01_model", "FoxDorm_Bedroom", "c_Owl01_model", "Lamp"];
    const FILES: [(&str, &[&str]); 7] = [
        ("c_Fox01_Idle", &["c_Fox01_Bedroom_1", "c_Fox01_Idle"]),
        ("Menu_Fox02_Sit", &["Menu_Fox02_Sit", "Menu_Fox02_Run"]),
        ("Fox01_Gen", &["turn_gen", "run_gen"]),
        ("c_Owl01_Idle", &["c_Owl01_Idle", "c_Owl01_Bedroom_1"]),
        ("c_Owl02_Bedroom", &["c_Owl02_Bedroom_1", "c_Owl02_Sit"]),
        ("c_Crow01_Idle", &["c_Crow01_Idle", "c_Crow01_Run"]),
        ("wave", &["wave"]),
    ];

    fn names() -> NameWords {
        let clips = FILES.iter().enumerate().map(|(i, (name, _))| (i, name.to_string(), true));
        NameWords::new(clips.chain(MODELS.iter().enumerate().map(|(i, m)| (FILES.len() + i, m.to_string(), false))))
    }

    fn clip_names(files: &[usize]) -> Option<Vec<Vec<String>>> {
        Some(files.iter().map(|&i| FILES[i].1.iter().map(|c| c.to_string()).collect()).collect())
    }

    fn picked(model: &str) -> Vec<&'static str> {
        let names = names();
        let own = names.identity(model, &[], clip_names).map(|own| own.word);
        let files = FILES.map(|(name, _)| ClipFileName { name: name.to_string(), listed: true });
        let picked = clips_of_model(own.as_deref(), &names.others(MODELS), &files);
        FILES.iter().zip(picked).filter(|(_, picked)| *picked).map(|((name, _), _)| *name).collect()
    }

    #[test]
    fn names_are_split_into_words() {
        assert_eq!(words("c_RedFoxSSR0102_runL"), ["c", "red", "fox", "ssr", "0102", "run", "l"]);
        assert_eq!(words("ABCWalk 歩く"), ["abc", "walk", "歩く"]);
    }

    #[test]
    fn a_mixed_folder_gives_every_clip_of_the_character_and_no_other() {
        for model in ["c_Fox01_model", "FoxDorm_Bedroom"] {
            assert_eq!(picked(model), ["c_Fox01_Idle", "Menu_Fox02_Sit", "Fox01_Gen"]);
        }
        assert_eq!(picked("c_Owl01_model"), ["c_Owl01_Idle", "c_Owl02_Bedroom"]);
    }

    #[test]
    fn a_model_no_clip_is_named_after_keeps_the_clips_of_nobody() {
        assert_eq!(picked("Lamp"), ["c_Crow01_Idle", "wave"]);
    }

    #[test]
    fn only_words_that_tell_models_apart_belong_to_another_character() {
        let clips = ["Rig_Fox_walk", "Rig_Owl_walk", "Rig_wave", "Rig_run", "Rig_jump"];
        let models = ["Rig_Fox_a", "Rig_Fox_b", "Rig_Owl_a"];
        let names = NameWords::new(clips.iter().map(|name| (name, true)).chain(models.iter().map(|name| (name, false))).enumerate().map(|(i, (name, clip))| (i, name.to_string(), clip)));
        let free = |model: &str, own: &str| {
            let rivals = names.rivals(model, own, models);
            clips.into_iter().filter(|name| !is_claimed(name, &rivals)).collect::<Vec<_>>()
        };
        assert_eq!(free("Rig_Fox_a", "fox"), ["Rig_Fox_walk", "Rig_wave", "Rig_run", "Rig_jump"]);
        assert_eq!(free("Rig_Owl_a", "owl"), ["Rig_Owl_walk", "Rig_wave", "Rig_run", "Rig_jump"]);
    }

    #[test]
    fn hashes_and_single_letters_are_not_names() {
        let hash = "0123c49053fe9b551a340c3c2e934d4b";
        assert_eq!(names().identity(hash, &[], clip_names), None);
        assert_eq!(names().identity("c_Lamp", &[], clip_names), None);
    }

    #[test]
    fn a_nameless_model_is_named_after_most_of_its_files() {
        let files = (0..100).map(|i| (100 + i, format!("Box{i}"), false));
        let clips = FILES.iter().enumerate().map(|(i, (name, _))| (i, name.to_string(), true));
        let names = NameWords::new(clips.chain(files));
        let parts = ["Fox01_body", "Fox01_face", "Shadow", "Owl_toy", "Eye", "Hair"].map(String::from);
        assert_eq!(names.identity("0123c49053fe9b551a340c3c2e934d4b", &parts, clip_names), Some(Identity { word: "fox".to_string(), proven: true }));
    }

    #[test]
    fn only_the_files_that_can_decide_are_read() {
        let read = RefCell::new(Vec::new());
        let clips = (0..9).map(|i| (i, format!("Fox_Idle{i}"), true)).chain((9..300).map(|i| (i, format!("Common_{i}"), true)));
        let names = NameWords::new(clips);
        let own = names.identity("Common_Fox", &[], |files| {
            read.borrow_mut().extend_from_slice(files);
            Some(files.iter().map(|_| vec!["Fox_a".to_string(), "Fox_b".to_string()]).collect())
        });
        assert_eq!(own.map(|own| own.word).as_deref(), Some("fox"));
        assert_eq!(read.into_inner(), (0..9).collect::<Vec<_>>());
        assert_eq!(names.identity("Common_Fox", &[], |_| None), None);
    }

    #[test]
    fn a_word_that_only_some_clips_share_is_not_a_name() {
        let names = NameWords::new((0..100).map(|i| (i, format!("Idle{i}"), true)).chain([(100, "Box".to_string(), false)]));
        let own = names.identity("Idle_box", &[], |files| {
            assert_eq!(files.len(), SAMPLE);
            Some(files.iter().map(|_| vec!["Fox_Idle".to_string(), "Fox_Run".to_string()]).collect())
        });
        assert_eq!(own, None);
    }

    #[test]
    fn files_with_one_clip_are_judged_by_the_file_names() {
        let names = NameWords::new([(0, "Fox_walk".to_string(), true), (1, "Fox_run".to_string(), true), (2, "Fox_model".to_string(), false)]);
        assert_eq!(names.identity("Fox_model", &[], |files| Some(files.iter().map(|_| vec!["Fox_walk".to_string()]).collect())), Some(Identity { word: "fox".to_string(), proven: false }));
    }

    #[test]
    fn a_folder_of_one_character_keeps_all_listed_clips() {
        let file = |name: &str, listed: bool| ClipFileName { name: name.to_string(), listed };
        assert_eq!(clips_of_model(Some("fox"), &HashSet::from(["fox".to_string()]), &[file("Fox_a", true), file("wave", true), file("blink", false)]), [true, true, false]);
        assert_eq!(clips_of_model(None, &HashSet::new(), &[file("walk", true), file("run", true)]), [true, true]);
    }
}

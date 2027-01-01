use std::collections::{BTreeSet, HashMap, HashSet};

use rayon::prelude::*;

use crate::index::Index;

pub struct DepGraph {
    pub index: Index,
    providers: HashMap<String, Vec<usize>>,
    deps: Vec<Vec<usize>>,
    missing: Vec<Vec<String>>,
    referrers: Vec<Vec<usize>>,
}

impl DepGraph {
    pub fn build(index: Index, is_builtin: impl Fn(&str) -> bool + Sync) -> Self {
        let n = index.records.len();
        let mut providers: HashMap<String, Vec<usize>> = HashMap::new();
        for (i, r) in index.records.iter().enumerate() {
            for k in &r.provides {
                providers.entry(k.clone()).or_default().push(i);
            }
        }
        let (deps, missing): (Vec<Vec<usize>>, Vec<Vec<String>>) = index
            .records
            .par_iter()
            .enumerate()
            .map(|(i, r)| {
                let mut d = BTreeSet::new();
                let mut m = Vec::new();
                for k in &r.requires {
                    match providers.get(k).map(|c| nearest(&r.path, c, &index)) {
                        Some(j) if j != i => {
                            d.insert(j);
                        }
                        Some(_) => {}
                        None if is_builtin(k) => {}
                        None => m.push(k.clone()),
                    }
                }
                (d.into_iter().collect(), m)
            })
            .unzip();
        let mut referrers: Vec<Vec<usize>> = vec![Vec::new(); n];
        for (i, d) in deps.iter().enumerate() {
            for &j in d {
                referrers[j].push(i);
            }
        }
        Self { index, providers, deps, missing, referrers }
    }

    pub fn link(&mut self, from: usize, to: usize, resolved: Option<&str>) {
        if from != to && !self.deps[from].contains(&to) {
            self.deps[from].push(to);
            self.deps[from].sort_unstable();
            self.referrers[to].push(from);
            self.referrers[to].sort_unstable();
        }
        self.missing[from].retain(|k| Some(k.as_str()) != resolved);
    }

    pub fn attach(&mut self, from: usize, to: usize) {
        if from != to && !self.deps[from].contains(&to) {
            self.deps[from].push(to);
            self.deps[from].sort_unstable();
        }
    }

    pub fn len(&self) -> usize {
        self.index.records.len()
    }

    pub fn is_empty(&self) -> bool {
        self.index.records.is_empty()
    }

    pub fn deps(&self, i: usize) -> &[usize] {
        &self.deps[i]
    }

    pub fn missing(&self, i: usize) -> &[String] {
        &self.missing[i]
    }

    pub fn referrers(&self, i: usize) -> &[usize] {
        &self.referrers[i]
    }

    pub fn providers_of(&self, key: &str) -> &[usize] {
        self.providers.get(key).map_or(&[], |c| c.as_slice())
    }

    pub fn provider_of(&self, key: &str, from: &str) -> Option<usize> {
        self.providers.get(key).map(|c| nearest(from, c, &self.index))
    }

    pub fn closure(&self, i: usize) -> (Vec<usize>, Vec<String>) {
        self.closure_many(&[i])
    }

    pub fn closure_many(&self, starts: &[usize]) -> (Vec<usize>, Vec<String>) {
        let mut order = Vec::new();
        let mut seen = HashSet::new();
        let mut missing = BTreeSet::new();
        for &i in starts {
            if !seen.insert(i) {
                continue;
            }
            let mut stack = vec![i];
            while let Some(n) = stack.pop() {
                order.push(n);
                missing.extend(self.missing[n].iter().cloned());
                for &d in self.deps[n].iter().rev() {
                    if seen.insert(d) {
                        stack.push(d);
                    }
                }
            }
        }
        (order, missing.into_iter().collect())
    }

    pub fn roots_of(&self, i: usize) -> Vec<usize> {
        let mut roots = Vec::new();
        let mut seen = HashSet::from([i]);
        let mut stack = vec![i];
        while let Some(n) = stack.pop() {
            if self.referrers[n].is_empty() && n != i {
                roots.push(n);
            }
            for &r in &self.referrers[n] {
                if seen.insert(r) {
                    stack.push(r);
                }
            }
        }
        roots.sort();
        roots
    }

    pub fn roots(&self) -> impl Iterator<Item = usize> + '_ {
        (0..self.len()).filter(|&i| self.referrers[i].is_empty())
    }

    pub fn resolve(&self, key: &str) -> Vec<usize> {
        let key = key.replace('\\', "/");
        let base = key.rsplit('/').next().unwrap_or(&key).to_lowercase();
        let recs = &self.index.records;
        let exact: Vec<_> = (0..recs.len())
            .filter(|&i| recs[i].path.eq_ignore_ascii_case(&key) || recs[i].file_name().eq_ignore_ascii_case(&base))
            .collect();
        if !exact.is_empty() {
            return exact;
        }
        if let Some(h) = crate::naming::hash32(&base) {
            let hits: Vec<_> = (0..recs.len())
                .filter(|&i| crate::naming::hash32(&recs[i].file_name().to_lowercase()) == Some(h))
                .collect();
            if !hits.is_empty() {
                return hits;
            }
        }
        (0..recs.len()).filter(|&i| recs[i].path.to_lowercase().contains(&base)).collect()
    }
}

fn nearest(from: &str, candidates: &[usize], index: &Index) -> usize {
    if candidates.len() == 1 {
        return candidates[0];
    }
    let from_dir = from.rsplit_once('/').map(|(d, _)| d);
    let dir_depth = |p: &str| match (from_dir, p.rsplit_once('/')) {
        (Some(a), Some((b, _))) => a.split('/').zip(b.split('/')).take_while(|(x, y)| x == y).count(),
        _ => 0,
    };
    let mut best = candidates[0];
    let mut best_depth = dir_depth(&index.records[best].path);
    for &c in &candidates[1..] {
        let d = dir_depth(&index.records[c].path);
        if d > best_depth {
            best = c;
            best_depth = d;
        }
    }
    best
}

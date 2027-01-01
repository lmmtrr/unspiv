use std::collections::{HashMap, VecDeque};

const PINNED_MAX: usize = 2;

pub struct StageCache<T> {
    entries: HashMap<String, T>,
    lru: VecDeque<String>,
    pinned: VecDeque<String>,
    limit: usize,
}

impl<T> Default for StageCache<T> {
    fn default() -> Self {
        Self { entries: HashMap::new(), lru: VecDeque::new(), pinned: VecDeque::new(), limit: 0 }
    }
}

impl<T: Clone> StageCache<T> {
    pub fn get(&mut self, id: &str, pin: bool) -> Option<T> {
        let hit = self.entries.get(id).cloned()?;
        self.touch(id, pin);
        Some(hit)
    }

    pub fn insert(&mut self, id: String, value: T, pin: bool) -> (T, Vec<T>) {
        if let Some(existing) = self.get(&id, pin) {
            let mut evicted = self.evict();
            evicted.push(value);
            return (existing, evicted);
        }
        self.entries.insert(id.clone(), value.clone());
        self.touch(&id, pin);
        (value, self.evict())
    }

    pub fn set_limit(&mut self, limit: usize) -> Vec<T> {
        self.limit = limit;
        self.evict()
    }

    pub fn clear(&mut self) -> Vec<T> {
        self.lru.clear();
        self.pinned.clear();
        self.entries.drain().map(|(_, v)| v).collect()
    }

    fn touch(&mut self, id: &str, pin: bool) {
        if !pin && self.pinned.iter().any(|p| p == id) {
            return;
        }
        self.lru.retain(|x| x != id);
        self.pinned.retain(|x| x != id);
        if pin {
            self.pinned.push_back(id.to_string());
            while self.pinned.len() > PINNED_MAX {
                let old = self.pinned.pop_front().unwrap();
                self.lru.push_back(old);
            }
        } else {
            self.lru.push_back(id.to_string());
        }
    }

    fn evict(&mut self) -> Vec<T> {
        let mut out = Vec::new();
        while self.lru.len() > self.limit.max(1) {
            let id = self.lru.pop_front().unwrap();
            out.extend(self.entries.remove(&id));
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::StageCache;

    #[test]
    fn keeps_limit_unpinned_and_two_pinned() {
        let mut c = StageCache::default();
        assert!(c.set_limit(2).is_empty());
        assert!(c.insert("a".into(), 1, true).1.is_empty());
        assert!(c.insert("t1".into(), 10, false).1.is_empty());
        assert!(c.insert("t2".into(), 20, false).1.is_empty());
        assert_eq!(c.insert("t3".into(), 30, false).1, vec![10]);
        assert_eq!(c.get("a", false), Some(1));
        assert_eq!(c.insert("t4".into(), 40, false).1, vec![20]);
        assert_eq!(c.get("a", false), Some(1));
        assert!(c.insert("b".into(), 2, true).1.is_empty());
        assert_eq!(c.insert("c".into(), 3, true).1, vec![30]);
        assert_eq!(c.get("a", false), Some(1));
        assert_eq!(c.set_limit(0), vec![40]);
        assert_eq!(c.get("b", false), Some(2));
        assert_eq!(c.get("c", false), Some(3));
    }

    #[test]
    fn duplicate_insert_returns_existing() {
        let mut c = StageCache::default();
        c.set_limit(4);
        c.insert("a".into(), 1, false);
        let (kept, dropped) = c.insert("a".into(), 2, true);
        assert_eq!((kept, dropped), (1, vec![2]));
        assert_eq!(c.set_limit(0), Vec::<i32>::new());
    }
}

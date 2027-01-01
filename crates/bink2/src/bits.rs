use std::sync::LazyLock;

const PADDING: usize = 16;
const UNARY_MAX: u32 = 12;

pub(crate) struct Codebook {
    width: u32,
    entries: Vec<(u8, u8)>,
}

impl Codebook {
    fn new(codes: &[(u32, u32)]) -> Codebook {
        let width = codes.iter().map(|c| c.1).max().unwrap_or(0);
        let mut entries = vec![(0, 0); 1 << width];
        for (symbol, &(code, bits)) in codes.iter().enumerate() {
            for high in 0..1u32 << (width - bits) {
                entries[(code | high << bits) as usize] = (symbol as u8, bits as u8);
            }
        }
        Codebook { width, entries }
    }
}

pub(crate) static RUNS_A: LazyLock<Codebook> = LazyLock::new(|| {
    Codebook::new(&[(0x01, 1), (0x04, 3), (0x00, 4), (0x08, 4), (0x02, 5), (0x32, 7), (0x0A, 5), (0x12, 6), (0x3A, 7), (0x7A, 8), (0xFA, 8), (0x72, 7), (0x06, 3), (0x1A, 6)])
});
pub(crate) static RUNS_B: LazyLock<Codebook> = LazyLock::new(|| {
    Codebook::new(&[(0x01, 1), (0x00, 3), (0x04, 4), (0x2C, 9), (0x6C, 9), (0x0C, 7), (0x4C, 7), (0xAC, 9), (0xEC, 8), (0x12C, 9), (0x16C, 9), (0x1AC, 9), (0x02, 2), (0x1C, 5)])
});
pub(crate) static VECTORS: LazyLock<Codebook> = LazyLock::new(|| {
    Codebook::new(&[(0x01, 1), (0x06, 3), (0x0C, 5), (0x1C, 5), (0x18, 7), (0x38, 7), (0x58, 7), (0x78, 7), (0x68, 7), (0x48, 7), (0x28, 7), (0x08, 7), (0x14, 5), (0x04, 5), (0x02, 3), (0x00, 4)])
});

pub(crate) fn padded(data: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(data.len() + PADDING);
    out.extend_from_slice(data);
    out.resize(data.len() + PADDING, 0);
    out
}

pub(crate) struct Bits<'a> {
    data: &'a [u8],
    pos: usize,
    end: usize,
}

impl<'a> Bits<'a> {
    pub(crate) fn new(padded: &'a [u8], start: usize, end: usize) -> Option<Bits<'a>> {
        (start <= end && end + PADDING <= padded.len()).then_some(Bits { data: padded, pos: start * 8, end: end * 8 })
    }

    pub(crate) fn left(&self) -> usize {
        self.end - self.pos
    }

    #[inline(always)]
    fn peek(&self) -> u32 {
        let at = self.pos >> 3;
        let bytes: [u8; 8] = self.data[at..at + 8].try_into().unwrap();
        (u64::from_le_bytes(bytes) >> (self.pos & 7)) as u32
    }

    #[inline(always)]
    fn skip(&mut self, count: u32) -> Option<()> {
        self.pos += count as usize;
        if self.pos <= self.end {
            Some(())
        } else {
            self.pos = self.end;
            None
        }
    }

    #[inline(always)]
    pub(crate) fn take(&mut self, count: u32) -> Option<u32> {
        let value = self.peek() & ((1 << count) - 1);
        self.skip(count)?;
        Some(value)
    }

    #[inline(always)]
    pub(crate) fn flag(&mut self) -> Option<bool> {
        Some(self.take(1)? != 0)
    }

    #[inline(always)]
    pub(crate) fn zeros(&mut self, max: u32) -> Option<u32> {
        let count = self.peek().trailing_zeros().min(max);
        self.skip(if count < max { count + 1 } else { max })?;
        Some(count)
    }

    #[inline(always)]
    fn ones(&mut self, max: u32) -> Option<u32> {
        let count = self.peek().trailing_ones().min(max);
        self.skip(if count < max { count + 1 } else { max })?;
        Some(count)
    }

    #[inline(always)]
    pub(crate) fn symbol(&mut self, book: &Codebook) -> Option<u32> {
        let (symbol, bits) = book.entries[(self.peek() & ((1 << book.width) - 1)) as usize];
        if bits == 0 {
            return None;
        }
        self.skip(bits as u32)?;
        Some(symbol as u32)
    }

    #[inline(always)]
    pub(crate) fn magnitude(&mut self, base: u32) -> Option<i32> {
        let prefix = self.ones(UNARY_MAX)? + base;
        if prefix < 4 {
            return Some(prefix as i32);
        }
        Some((1 << (prefix - 3)) + self.take(prefix - 3)? as i32 + 2)
    }

    #[inline(always)]
    pub(crate) fn signed(&mut self, value: i32) -> Option<i32> {
        Some(if self.flag()? { -value } else { value })
    }

    pub(crate) fn vector(&mut self) -> Option<i32> {
        match self.symbol(&VECTORS)? as i32 {
            symbol @ 0..=7 => Some(symbol),
            symbol @ 8..=14 => Some(symbol - 15),
            _ => {
                let bits = self.zeros(UNARY_MAX)? + 4;
                let value = self.take(bits)? as i32 + (1 << bits) - 1;
                Some(if value & 1 != 0 { -(value >> 1) - 1 } else { value >> 1 })
            }
        }
    }

    pub(crate) fn edge_flags(&mut self, count: usize) -> Option<Vec<bool>> {
        let mut out = Vec::with_capacity(count + 1);
        out.push(false);
        if !self.flag()? {
            for _ in 0..count {
                out.push(self.flag()?);
            }
            return Some(out);
        }
        let mut last = false;
        let mut turned = false;
        while out.len() <= count {
            let left = count + 1 - out.len();
            let run = self.flag()?;
            last = if turned { !last } else { self.flag()? };
            if !run {
                out.push(last);
                for _ in 0..(left - 1).min(4) {
                    out.push(self.flag()?);
                }
                turned = false;
                continue;
            }
            let bits = match left {
                ..4 => 2,
                4..16 => 4,
                _ => 5,
            };
            let mut length = (bits as usize + if turned { 1 } else { 2 }).min(left);
            if length != left {
                let more = self.take(bits)?;
                length += more as usize;
                turned = more != (1 << bits) - 1;
            }
            out.extend(std::iter::repeat_n(last, length.min(left)));
        }
        Some(out)
    }
}

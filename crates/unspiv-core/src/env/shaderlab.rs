#[derive(Debug, Clone, PartialEq)]
enum Token {
    Word(String),
    Str(String),
    Sym(char),
}

#[derive(Debug, Clone, Default)]
pub(crate) struct StateValue {
    pub val: Option<f64>,
    pub name: String,
}

#[derive(Debug, Clone, Default)]
pub(crate) struct RenderState {
    pub z_write: Option<StateValue>,
    pub z_test: Option<StateValue>,
    pub src_blend: Option<StateValue>,
    pub dst_blend: Option<StateValue>,
    pub cull: Option<StateValue>,
}

#[derive(Debug, Default)]
pub(crate) struct Pass {
    pub tags: Vec<(String, String)>,
    pub state: RenderState,
}

#[derive(Debug, Default)]
pub(crate) struct ShaderLab {
    pub name: String,
    pub tags: Vec<(String, String)>,
    pub passes: Vec<Pass>,
}

const PROGRAM_BLOCKS: [(&str, &str); 6] = [
    ("CGPROGRAM", "ENDCG"),
    ("CGINCLUDE", "ENDCG"),
    ("HLSLPROGRAM", "ENDHLSL"),
    ("HLSLINCLUDE", "ENDHLSL"),
    ("GLSLPROGRAM", "ENDGLSL"),
    ("GLSLINCLUDE", "ENDGLSL"),
];

const BLEND_FACTORS: [&str; 11] = [
    "zero",
    "one",
    "dstcolor",
    "srccolor",
    "oneminusdstcolor",
    "srcalpha",
    "oneminussrccolor",
    "dstalpha",
    "oneminusdstalpha",
    "srcalphasaturate",
    "oneminussrcalpha",
];

const COMPARISONS: [&str; 9] = ["disabled", "never", "less", "equal", "lequal", "greater", "notequal", "gequal", "always"];

fn is_word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'.'
}

fn find_from(src: &[u8], from: usize, needle: &[u8]) -> Option<usize> {
    src.get(from..)?.windows(needle.len()).position(|w| w == needle).map(|p| from + p)
}

fn tokenize(src: &[u8]) -> Vec<Token> {
    let mut tokens = Vec::new();
    let mut i = 0;
    while i < src.len() {
        let b = src[i];
        if b.is_ascii_whitespace() {
            i += 1;
        } else if src[i..].starts_with(b"//") {
            i = find_from(src, i, b"\n").unwrap_or(src.len());
        } else if src[i..].starts_with(b"/*") {
            i = find_from(src, i + 2, b"*/").map_or(src.len(), |e| e + 2);
        } else if b == b'"' {
            let start = i + 1;
            i = start;
            while i < src.len() && src[i] != b'"' {
                i += if src[i] == b'\\' { 2 } else { 1 };
            }
            tokens.push(Token::Str(String::from_utf8_lossy(&src[start..i.min(src.len())]).into_owned()));
            i += 1;
        } else if is_word_byte(b) {
            let start = i;
            while i < src.len() && is_word_byte(src[i]) {
                i += 1;
            }
            let word = String::from_utf8_lossy(&src[start..i]).into_owned();
            match PROGRAM_BLOCKS.iter().find(|(begin, _)| word.eq_ignore_ascii_case(begin)) {
                Some((_, end)) => i = find_from(src, i, end.as_bytes()).map_or(src.len(), |e| e + end.len()),
                None => tokens.push(Token::Word(word)),
            }
        } else {
            tokens.push(Token::Sym(b as char));
            i += 1;
        }
    }
    tokens
}

struct Parser {
    tokens: Vec<Token>,
    pos: usize,
}

impl Parser {
    fn peek(&self) -> Option<&Token> {
        self.tokens.get(self.pos)
    }

    fn peek_word(&self) -> Option<&str> {
        match self.peek() {
            Some(Token::Word(w)) => Some(w),
            _ => None,
        }
    }

    fn next(&mut self) -> Option<Token> {
        let token = self.tokens.get(self.pos).cloned();
        self.pos += 1;
        token
    }

    fn eat(&mut self, sym: char) -> bool {
        let found = self.peek() == Some(&Token::Sym(sym));
        if found {
            self.pos += 1;
        }
        found
    }

    fn skip_block(&mut self) {
        let mut depth = 1;
        while let Some(token) = self.next() {
            match token {
                Token::Sym('{') => depth += 1,
                Token::Sym('}') if depth == 1 => return,
                Token::Sym('}') => depth -= 1,
                _ => {}
            }
        }
    }

    fn tags(&mut self) -> Vec<(String, String)> {
        let mut out = Vec::new();
        if !self.eat('{') {
            return out;
        }
        while let Some(token) = self.next() {
            match token {
                Token::Sym('}') => break,
                Token::Str(key) if self.eat('=') => {
                    if let Some(Token::Str(value)) = self.next() {
                        out.push((key, value));
                    }
                }
                _ => {}
            }
        }
        out
    }

    fn factor(&mut self) -> Option<StateValue> {
        self.state_value(&BLEND_FACTORS)
    }

    fn state_value(&mut self, names: &[&str]) -> Option<StateValue> {
        if self.eat('[') {
            let Some(Token::Word(name)) = self.next() else { return None };
            self.eat(']');
            return Some(StateValue { val: None, name });
        }
        let lower = self.peek_word()?.to_ascii_lowercase();
        let val = match lower.as_str() {
            "off" => 0.0,
            "on" => 1.0,
            _ => names.iter().position(|f| *f == lower)? as f64,
        };
        self.pos += 1;
        Some(StateValue { val: Some(val), name: String::new() })
    }

    fn blend(&mut self, state: &mut RenderState) {
        let target = self.peek_word().filter(|w| w.bytes().all(|b| b.is_ascii_digit())).map(str::to_string);
        if target.is_some() {
            self.pos += 1;
        }
        let pair = if self.peek_word().is_some_and(|w| w.eq_ignore_ascii_case("off")) {
            self.pos += 1;
            Some((StateValue { val: Some(1.0), name: String::new() }, StateValue { val: Some(0.0), name: String::new() }))
        } else {
            self.factor().zip(self.factor())
        };
        if self.eat(',') {
            self.factor();
            self.factor();
        }
        if let Some((src, dst)) = pair.filter(|_| target.as_deref().is_none_or(|t| t == "0")) {
            state.src_blend = Some(src);
            state.dst_blend = Some(dst);
        }
    }

    fn body(&mut self, tags: &mut Vec<(String, String)>, state: &mut RenderState, mut passes: Option<&mut Vec<Pass>>) {
        while let Some(token) = self.next() {
            let word = match token {
                Token::Sym('}') => return,
                Token::Sym('{') => {
                    self.skip_block();
                    continue;
                }
                Token::Word(w) => w.to_ascii_lowercase(),
                _ => continue,
            };
            match word.as_str() {
                "tags" => tags.extend(self.tags()),
                "blend" => self.blend(state),
                "zwrite" => state.z_write = self.factor(),
                "cull" => state.cull = self.state_value(&["off", "front", "back"]),
                "ztest" => state.z_test = self.state_value(&COMPARISONS),
                "pass" if passes.is_some() && self.eat('{') => {
                    let mut pass = Pass { tags: Vec::new(), state: state.clone() };
                    self.body(&mut pass.tags, &mut pass.state, None);
                    if let Some(passes) = passes.as_deref_mut() {
                        passes.push(pass);
                    }
                }
                _ => {}
            }
        }
    }
}

pub(crate) fn parse(src: &[u8]) -> ShaderLab {
    let mut parser = Parser { tokens: tokenize(src), pos: 0 };
    let mut out = ShaderLab::default();
    while let Some(token) = parser.next() {
        let Token::Word(word) = token else { continue };
        if word.eq_ignore_ascii_case("shader") && out.name.is_empty() {
            if let Some(Token::Str(name)) = parser.peek().cloned() {
                parser.pos += 1;
                out.name = name;
            }
        } else if word.eq_ignore_ascii_case("subshader") && parser.eat('{') {
            let mut state = RenderState::default();
            parser.body(&mut out.tags, &mut state, Some(&mut out.passes));
            break;
        }
    }
    out
}

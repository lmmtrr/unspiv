const TOKEN_RE = /\s*(\(|\)|&&|\|\||==|!=|!|'[^']*'|"[^"]*"|[A-Za-z_][\w.]*|\S)/g;

function tokenize(src) {
  const tokens = [];
  let match;
  TOKEN_RE.lastIndex = 0;
  while ((match = TOKEN_RE.exec(src)) !== null) {
    tokens.push(match[1]);
  }
  return tokens;
}

function parseLiteral(token) {
  if (token.startsWith("'") || token.startsWith('"')) return token.slice(1, -1);
  if (token === 'true') return true;
  if (token === 'false') return false;
  const n = Number(token);
  return Number.isNaN(n) ? token : n;
}

export function parseWhenClause(src) {
  if (!src || !src.trim()) {
    return { evaluate: () => true, keys: [], source: src ?? '' };
  }
  const tokens = tokenize(src);
  const keys = new Set();
  let pos = 0;
  const peek = () => tokens[pos];
  const next = () => tokens[pos++];
  function parsePrimary() {
    const token = next();
    if (token === '(') {
      const expr = parseOr();
      if (next() !== ')') throw new Error(`when 句の括弧が閉じていません: ${src}`);
      return expr;
    }
    if (token === '!') {
      const inner = parsePrimary();
      return (get) => !inner(get);
    }
    if (!/^[A-Za-z_]/.test(token ?? '')) {
      throw new Error(`when 句を解析できません: '${token}' (${src})`);
    }
    const key = token;
    keys.add(key);
    if (peek() === '==' || peek() === '!=') {
      const op = next();
      const raw = next();
      if (raw === undefined || raw === '(' || raw === ')' || raw === '&&' || raw === '||' || raw === '!' || raw === '==' || raw === '!=') {
        throw new Error(`when 句の '${op}' の右辺がありません: ${src}`);
      }
      const value = parseLiteral(raw);
      return op === '=='
        ? (get) => get(key) === value
        : (get) => get(key) !== value;
    }
    return (get) => !!get(key);
  }
  function parseAnd() {
    let left = parsePrimary();
    while (peek() === '&&') {
      next();
      const right = parsePrimary();
      const l = left;
      left = (get) => l(get) && right(get);
    }
    return left;
  }
  function parseOr() {
    let left = parseAnd();
    while (peek() === '||') {
      next();
      const right = parseAnd();
      const l = left;
      left = (get) => l(get) || right(get);
    }
    return left;
  }
  const evaluate = parseOr();
  if (pos !== tokens.length) throw new Error(`when 句に余分なトークンがあります: ${src}`);
  return { evaluate, keys: [...keys], source: src };
}

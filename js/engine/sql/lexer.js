// SQL Lexer：識別字（未加引號者轉小寫）、字串、數字、運算子、$$ 字串、註解。

export class SqlError extends Error {
  constructor(message, { detail = null, hint = null, position = null, code = null } = {}) {
    super(message);
    this.detail = detail;
    this.hint = hint;
    this.position = position;
    this.code = code;
  }
}

export class Unsupported extends Error {}

export function lex(sql) {
  const toks = [];
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const ch = sql[i];
    if (/\s/.test(ch)) { i++; continue; }
    if (ch === '-' && sql[i + 1] === '-') { while (i < n && sql[i] !== '\n') i++; continue; }
    if (ch === '/' && sql[i + 1] === '*') { const e = sql.indexOf('*/', i + 2); i = e < 0 ? n : e + 2; continue; }
    const start = i;
    if (ch === "'" || ((ch === 'E' || ch === 'e') && sql[i + 1] === "'")) {
      if (ch !== "'") i++;
      i++;
      let v = '';
      for (;;) {
        if (i >= n) throw new SqlError('unterminated quoted string at or near "' + sql.slice(start) + '"', { position: start + 1 });
        if (sql[i] === "'") { if (sql[i + 1] === "'") { v += "'"; i += 2; continue; } i++; break; }
        v += sql[i++];
      }
      toks.push({ t: 'str', v, pos: start });
      continue;
    }
    if (ch === '$') {
      const m = sql.slice(i).match(/^\$([A-Za-z_]*)\$/);
      if (m) {
        const tag = m[0];
        const e = sql.indexOf(tag, i + tag.length);
        if (e < 0) throw new SqlError(`unterminated dollar-quoted string at or near "${sql.slice(i, i + 20)}"`, { position: start + 1 });
        toks.push({ t: 'str', v: sql.slice(i + tag.length, e), pos: start });
        i = e + tag.length;
        continue;
      }
      if (/\d/.test(sql[i + 1])) { let j = i + 1; while (j < n && /\d/.test(sql[j])) j++; toks.push({ t: 'param', v: sql.slice(i, j), pos: start }); i = j; continue; }
    }
    if (ch === '"') {
      i++;
      let v = '';
      for (;;) {
        if (i >= n) throw new SqlError('unterminated quoted identifier at or near "' + sql.slice(start) + '"', { position: start + 1 });
        if (sql[i] === '"') { if (sql[i + 1] === '"') { v += '"'; i += 2; continue; } i++; break; }
        v += sql[i++];
      }
      toks.push({ t: 'id', v, q: true, pos: start, raw: sql.slice(start, i) });
      continue;
    }
    if (/\d/.test(ch) || (ch === '.' && /\d/.test(sql[i + 1]))) {
      let j = i;
      while (j < n && /[\d.]/.test(sql[j])) j++;
      if (/[eE]/.test(sql[j]) && /[\d+-]/.test(sql[j + 1])) { j += 2; while (j < n && /\d/.test(sql[j])) j++; }
      toks.push({ t: 'num', v: Number(sql.slice(i, j)), raw: sql.slice(i, j), pos: start });
      i = j;
      continue;
    }
    if (/[A-Za-z_\u0080-￿]/.test(ch)) {
      let j = i;
      while (j < n && /[A-Za-z0-9_$\u0080-￿]/.test(sql[j])) j++;
      const raw = sql.slice(i, j);
      toks.push({ t: 'id', v: raw.toLowerCase(), q: false, pos: start, raw });
      i = j;
      continue;
    }
    const three = sql.slice(i, i + 3);
    const two = sql.slice(i, i + 2);
    if (['<=>'].includes(three)) { toks.push({ t: 'op', v: three, pos: start }); i += 3; continue; }
    if (['::', '<>', '!=', '<=', '>=', '||', '~~'].includes(two)) { toks.push({ t: 'op', v: two, pos: start }); i += 2; continue; }
    if ('=<>+-*/%(),;.[]~'.includes(ch)) { toks.push({ t: 'op', v: ch, pos: start }); i++; continue; }
    throw new SqlError(`syntax error at or near "${ch}"`, { position: start + 1 });
  }
  toks.push({ t: 'eof', v: '', pos: n });
  return toks;
}

/** 以分號切分多個敘述（忽略字串、註解、$$ 內的分號） */
export function splitStatements(sql) {
  const out = [];
  let cur = '';
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const ch = sql[i];
    if (ch === "'" || ch === '"') {
      const q = ch;
      let j = i + 1;
      while (j < n && !(sql[j] === q && sql[j + 1] !== q)) { if (sql[j] === q) j++; j++; }
      cur += sql.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if (ch === '-' && sql[i + 1] === '-') { const e = sql.indexOf('\n', i); const j = e < 0 ? n : e; cur += sql.slice(i, j); i = j; continue; }
    if (ch === '$') {
      const m = sql.slice(i).match(/^\$([A-Za-z_]*)\$/);
      if (m) { const e = sql.indexOf(m[0], i + m[0].length); const j = e < 0 ? n : e + m[0].length; cur += sql.slice(i, j); i = j; continue; }
    }
    if (ch === ';') { out.push(cur); cur = ''; i++; continue; }
    cur += ch;
    i++;
  }
  if (cur.trim()) out.push(cur);
  return out.filter((s) => s.trim());
}

/** 判斷 psql 緩衝區是否已含完整敘述（遇到不在引號中的分號） */
export function hasTerminator(sql) {
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const ch = sql[i];
    if (ch === "'" || ch === '"') {
      const q = ch;
      let j = i + 1;
      while (j < n) { if (sql[j] === q) { if (sql[j + 1] === q) { j += 2; continue; } break; } j++; }
      if (j >= n) return false;
      i = j + 1;
      continue;
    }
    if (ch === '-' && sql[i + 1] === '-') { const e = sql.indexOf('\n', i); if (e < 0) return false; i = e; continue; }
    if (ch === '$') {
      const m = sql.slice(i).match(/^\$([A-Za-z_]*)\$/);
      if (m) { const e = sql.indexOf(m[0], i + m[0].length); if (e < 0) return false; i = e + m[0].length; continue; }
    }
    if (ch === ';') return true;
    i++;
  }
  return false;
}

// SQL Parser：遞迴下降，涵蓋 DBA 日常管理常用語法子集。
// 不支援的語法會丟出 Unsupported，由上層明確告知「模擬器尚未支援」，絕不捏造成功結果。

import { lex, SqlError, Unsupported } from './lexer.js';

const RESERVED_STOP = new Set(['from', 'where', 'group', 'order', 'limit', 'offset', 'having', 'union', 'join', 'inner', 'left', 'right', 'full', 'cross', 'on', 'as', 'and', 'or', 'not', 'into', 'values', 'returning', 'for', 'window', 'fetch']);

class Cursor {
  constructor(sql) {
    this.sql = sql;
    this.toks = lex(sql);
    this.i = 0;
  }
  peek(o = 0) { return this.toks[Math.min(this.i + o, this.toks.length - 1)]; }
  next() { return this.toks[this.i++]; }
  eof() { return this.peek().t === 'eof' || (this.peek().t === 'op' && this.peek().v === ';'); }
  isKw(v, o = 0) { const t = this.peek(o); return t.t === 'id' && !t.q && t.v === v; }
  isOp(v, o = 0) { const t = this.peek(o); return t.t === 'op' && t.v === v; }
  acceptKw(...vs) { if (vs.every((v, k) => this.isKw(v, k))) { this.i += vs.length; return true; } return false; }
  acceptOp(v) { if (this.isOp(v)) { this.i++; return true; } return false; }
  fail(tok = this.peek()) {
    const near = tok.t === 'eof' ? 'end of input' : `"${tok.raw ?? (tok.t === 'str' ? `'${tok.v}'` : tok.v)}"`;
    if (tok.t === 'eof') throw new SqlError('syntax error at end of input', { position: this.sql.length + 1 });
    throw new SqlError(`syntax error at or near ${near}`, { position: tok.pos + 1 });
  }
  expectKw(...vs) { for (const v of vs) { if (!this.isKw(v)) this.fail(); this.i++; } }
  expectOp(v) { if (!this.isOp(v)) this.fail(); this.i++; }
  ident() {
    const t = this.peek();
    if (t.t !== 'id') this.fail();
    this.i++;
    return t.v;
  }
  /** 物件名稱：name 或 schema.name */
  qname() {
    const a = this.ident();
    if (this.acceptOp('.')) {
      const b = this.ident();
      if (this.acceptOp('.')) { const c = this.ident(); return { db: a, schema: b, name: c }; }
      return { schema: a, name: b };
    }
    return { schema: null, name: a };
  }
  identList() {
    const out = [this.ident()];
    while (this.acceptOp(',')) out.push(this.ident());
    return out;
  }
  qnameList() {
    const out = [this.qname()];
    while (this.acceptOp(',')) out.push(this.qname());
    return out;
  }
  end() {
    this.acceptOp(';');
    if (this.peek().t !== 'eof') this.fail();
  }
  /** 收集直到逗號或右括號（深度 0）為止的原始文字 */
  rawUntil(stops) {
    let depth = 0;
    const start = this.peek().pos;
    let endPos = start;
    while (!this.eof()) {
      const t = this.peek();
      if (depth === 0 && t.t === 'op' && (t.v === ',' || t.v === ')')) break;
      if (depth === 0 && t.t === 'id' && !t.q && stops.has(t.v)) break;
      if (t.t === 'op' && t.v === '(') depth++;
      if (t.t === 'op' && t.v === ')') depth--;
      this.i++;
      const nt = this.peek();
      endPos = nt.pos;
    }
    return this.sql.slice(start, endPos).trim();
  }
  literalValue() {
    const t = this.peek();
    if (t.t === 'str') { this.i++; return t.v; }
    if (t.t === 'num') { this.i++; return t.raw; }
    if (t.t === 'op' && t.v === '-' && this.peek(1).t === 'num') { this.i += 2; return '-' + this.toks[this.i - 1].raw; }
    if (t.t === 'id') { this.i++; return t.q ? t.v : t.raw; }
    this.fail();
  }
}

// ------------------------------------------------------------ 運算式

function parseExpr(c) { return parseOr(c); }
function parseOr(c) {
  let l = parseAnd(c);
  while (c.acceptKw('or')) l = { k: 'bin', op: 'or', l, r: parseAnd(c) };
  return l;
}
function parseAnd(c) {
  let l = parseNot(c);
  while (c.acceptKw('and')) l = { k: 'bin', op: 'and', l, r: parseNot(c) };
  return l;
}
function parseNot(c) {
  if (c.acceptKw('not')) return { k: 'un', op: 'not', e: parseNot(c) };
  return parseCmp(c);
}
function parseCmp(c) {
  let l = parseConcat(c);
  for (;;) {
    const t = c.peek();
    if (t.t === 'op' && ['=', '<>', '!=', '<', '>', '<=', '>='].includes(t.v)) { c.next(); l = { k: 'bin', op: t.v === '!=' ? '<>' : t.v, l, r: parseConcat(c) }; continue; }
    if (c.isKw('is')) {
      c.next();
      const not = c.acceptKw('not');
      if (c.acceptKw('null')) { l = { k: 'is', e: l, not, what: 'null' }; continue; }
      if (c.acceptKw('true')) { l = { k: 'is', e: l, not, what: 'true' }; continue; }
      if (c.acceptKw('false')) { l = { k: 'is', e: l, not, what: 'false' }; continue; }
      if (c.acceptKw('distinct', 'from')) { l = { k: 'bin', op: not ? 'isnotdistinct' : 'isdistinct', l, r: parseConcat(c) }; continue; }
      c.fail();
    }
    let not = false;
    if (c.isKw('not') && (c.isKw('like', 1) || c.isKw('ilike', 1) || c.isKw('in', 1) || c.isKw('between', 1))) { c.next(); not = true; }
    if (c.acceptKw('like') || c.isOp('~~') && c.next()) { l = { k: 'like', e: l, pat: parseConcat(c), not, ci: false }; continue; }
    if (c.acceptKw('ilike')) { l = { k: 'like', e: l, pat: parseConcat(c), not, ci: true }; continue; }
    if (c.acceptKw('in')) {
      c.expectOp('(');
      if (c.isKw('select')) throw new Unsupported('子查詢（subquery）');
      const list = [parseExpr(c)];
      while (c.acceptOp(',')) list.push(parseExpr(c));
      c.expectOp(')');
      l = { k: 'in', e: l, list, not };
      continue;
    }
    if (c.acceptKw('between')) {
      const lo = parseConcat(c);
      c.expectKw('and');
      const hi = parseConcat(c);
      l = { k: 'between', e: l, lo, hi, not };
      continue;
    }
    if (t.t === 'op' && t.v === '~') throw new Unsupported('正規表示式運算子 ~');
    return l;
  }
}
function parseConcat(c) {
  let l = parseAdd(c);
  while (c.acceptOp('||')) l = { k: 'bin', op: '||', l, r: parseAdd(c) };
  return l;
}
function parseAdd(c) {
  let l = parseMul(c);
  for (;;) {
    if (c.acceptOp('+')) l = { k: 'bin', op: '+', l, r: parseMul(c) };
    else if (c.acceptOp('-')) l = { k: 'bin', op: '-', l, r: parseMul(c) };
    else return l;
  }
}
function parseMul(c) {
  let l = parseUnary(c);
  for (;;) {
    if (c.acceptOp('*')) l = { k: 'bin', op: '*', l, r: parseUnary(c) };
    else if (c.acceptOp('/')) l = { k: 'bin', op: '/', l, r: parseUnary(c) };
    else if (c.acceptOp('%')) l = { k: 'bin', op: '%', l, r: parseUnary(c) };
    else return l;
  }
}
function parseUnary(c) {
  if (c.acceptOp('-')) return { k: 'un', op: '-', e: parseUnary(c) };
  if (c.acceptOp('+')) return parseUnary(c);
  return parsePostfix(c);
}
function parseTypeName(c) {
  let name = c.ident();
  if (name === 'double' && c.acceptKw('precision')) name = 'double precision';
  if (name === 'character' && c.acceptKw('varying')) name = 'character varying';
  if ((name === 'timestamp' || name === 'time') && c.isKw('with')) { c.expectKw('with', 'time', 'zone'); name += 'tz'; }
  if (c.acceptOp('(')) { while (!c.acceptOp(')')) c.next(); }
  if (c.acceptOp('[')) { c.expectOp(']'); name += '[]'; }
  return name;
}
function parsePostfix(c) {
  let e = parsePrimary(c);
  while (c.acceptOp('::')) e = { k: 'cast', e, type: parseTypeName(c) };
  return e;
}
const NOPAREN_FUNCS = new Set(['current_user', 'session_user', 'current_role', 'current_date', 'current_timestamp', 'current_time', 'localtimestamp', 'current_catalog', 'user']);
function parsePrimary(c) {
  const t = c.peek();
  if (t.t === 'num') { c.next(); return { k: 'lit', v: t.v }; }
  if (t.t === 'str') { c.next(); return { k: 'lit', v: t.v, str: true }; }
  if (t.t === 'op' && t.v === '*') { c.next(); return { k: 'star' }; }
  if (t.t === 'op' && t.v === '(') {
    c.next();
    if (c.isKw('select')) throw new Unsupported('子查詢（subquery）');
    const e = parseExpr(c);
    c.expectOp(')');
    return e;
  }
  if (t.t === 'id') {
    if (!t.q) {
      if (t.v === 'null') { c.next(); return { k: 'lit', v: null }; }
      if (t.v === 'true') { c.next(); return { k: 'lit', v: true }; }
      if (t.v === 'false') { c.next(); return { k: 'lit', v: false }; }
      if (t.v === 'case') return parseCase(c);
      if (t.v === 'interval' && c.peek(1).t === 'str') { c.next(); const s = c.next(); return { k: 'lit', v: s.v, interval: true }; }
      if (NOPAREN_FUNCS.has(t.v) && !c.isOp('(', 1)) { c.next(); return { k: 'fn', name: t.v === 'user' ? 'current_user' : t.v, args: [] }; }
      if (t.v === 'exists') throw new Unsupported('EXISTS 子查詢');
      if (t.v === 'array') throw new Unsupported('ARRAY 建構式');
    }
    c.next();
    if (c.isOp('(')) {
      c.next();
      const fn = { k: 'fn', name: t.v, args: [], distinct: false };
      if (c.acceptOp(')')) return maybeOver(c, fn);
      if (c.acceptKw('distinct')) fn.distinct = true;
      if (c.isOp('*') && c.isOp(')', 1)) { c.i += 2; fn.star = true; return maybeOver(c, fn); }
      fn.args.push(parseExpr(c));
      while (c.acceptOp(',')) fn.args.push(parseExpr(c));
      if (c.isKw('order')) throw new Unsupported('彙總函數內的 ORDER BY');
      c.expectOp(')');
      return maybeOver(c, fn);
    }
    if (c.isOp('.')) {
      c.next();
      if (c.acceptOp('*')) return { k: 'star', table: t.v };
      const col = c.ident();
      if (c.isOp('(')) throw new Unsupported('schema 限定的函數呼叫');
      return { k: 'col', table: t.v, name: col };
    }
    return { k: 'col', name: t.v };
  }
  c.fail();
}
function maybeOver(c, fn) {
  if (c.isKw('over')) throw new Unsupported('Window Function（OVER）');
  if (c.isKw('filter')) throw new Unsupported('FILTER 子句');
  return fn;
}
function parseCase(c) {
  c.expectKw('case');
  let subject = null;
  if (!c.isKw('when')) subject = parseExpr(c);
  const whens = [];
  while (c.acceptKw('when')) {
    const cond = parseExpr(c);
    c.expectKw('then');
    whens.push({ cond, val: parseExpr(c) });
  }
  let els = null;
  if (c.acceptKw('else')) els = parseExpr(c);
  c.expectKw('end');
  return { k: 'case', subject, whens, els };
}

// ------------------------------------------------------------ SELECT

function parseSelect(c) {
  c.expectKw('select');
  const st = { type: 'select', distinct: false, cols: [], from: null, where: null, groupBy: [], having: null, orderBy: [], limit: null, offset: null };
  if (c.acceptKw('distinct')) st.distinct = true;
  c.acceptKw('all');
  if (!c.eof()) {
    do {
      const e = parseExpr(c);
      let alias = null;
      if (c.acceptKw('as')) alias = c.ident();
      else if (c.peek().t === 'id' && !RESERVED_STOP.has(c.peek().v)) alias = c.ident();
      st.cols.push({ e, alias });
    } while (c.acceptOp(','));
  }
  if (c.acceptKw('into')) throw new Unsupported('SELECT INTO');
  if (c.acceptKw('from')) {
    if (c.isOp('(')) throw new Unsupported('FROM 子查詢');
    const q = c.qname();
    if (c.isOp('(')) throw new Unsupported('集合回傳函數（set-returning function）作為 FROM');
    let alias = null;
    if (c.acceptKw('as')) alias = c.ident();
    else if (c.peek().t === 'id' && !RESERVED_STOP.has(c.peek().v)) alias = c.ident();
    st.from = { ...q, alias };
    if (c.isOp(',') || ['join', 'inner', 'left', 'right', 'full', 'cross', 'natural'].some((k) => c.isKw(k))) {
      throw new Unsupported('JOIN / 多資料表查詢（將於第七章效能分析模組開放）');
    }
  }
  if (c.acceptKw('where')) st.where = parseExpr(c);
  if (c.acceptKw('group', 'by')) { do st.groupBy.push(parseExpr(c)); while (c.acceptOp(',')); }
  if (c.acceptKw('having')) st.having = parseExpr(c);
  if (c.isKw('union') || c.isKw('intersect') || c.isKw('except')) throw new Unsupported('UNION / INTERSECT / EXCEPT');
  if (c.acceptKw('order', 'by')) {
    do {
      const e = parseExpr(c);
      let desc = false;
      if (c.acceptKw('desc')) desc = true; else c.acceptKw('asc');
      let nulls = null;
      if (c.acceptKw('nulls')) nulls = c.ident();
      st.orderBy.push({ e, desc, nulls });
    } while (c.acceptOp(','));
  }
  if (c.acceptKw('limit')) { if (c.acceptKw('all')) st.limit = null; else st.limit = Number(c.literalValue()); }
  if (c.acceptKw('offset')) st.offset = Number(c.literalValue());
  if (c.acceptKw('limit')) st.limit = Number(c.literalValue());
  if (c.isKw('for')) throw new Unsupported('SELECT ... FOR UPDATE（將於第五章 Lock 模組開放）');
  c.end();
  return st;
}

// ------------------------------------------------------------ DDL / DCL

const ROLE_FLAGS = {
  superuser: ['super', true], nosuperuser: ['super', false], createdb: ['createdb', true], nocreatedb: ['createdb', false],
  createrole: ['createrole', true], nocreaterole: ['createrole', false], inherit: ['inherit', true], noinherit: ['inherit', false],
  login: ['login', true], nologin: ['login', false], replication: ['replication', true], noreplication: ['replication', false],
  bypassrls: ['bypassrls', true], nobypassrls: ['bypassrls', false],
};

function parseRoleOptions(c) {
  const opts = {};
  c.acceptKw('with');
  while (!c.eof()) {
    const t = c.peek();
    if (t.t !== 'id') c.fail();
    if (ROLE_FLAGS[t.v]) { c.next(); const [k, v] = ROLE_FLAGS[t.v]; opts[k] = v; continue; }
    if (c.acceptKw('connection', 'limit')) { opts.connlimit = Number(c.literalValue()); continue; }
    if (c.acceptKw('encrypted')) { /* PASSWORD 隨後 */ }
    if (c.acceptKw('password')) {
      if (c.acceptKw('null')) opts.password = null;
      else { const v = c.peek(); if (v.t !== 'str') c.fail(); c.next(); opts.password = v.v; }
      continue;
    }
    if (c.acceptKw('valid', 'until')) { opts.validUntil = c.literalValue(); continue; }
    if (c.acceptKw('in', 'role') || c.acceptKw('in', 'group')) { opts.inRole = c.identList(); continue; }
    if (c.acceptKw('role') || c.acceptKw('user')) { opts.members = c.identList(); continue; }
    if (c.acceptKw('admin')) { opts.admins = c.identList(); continue; }
    if (c.acceptKw('sysid')) { c.literalValue(); continue; }
    c.fail();
  }
  return opts;
}

const PRIV_LETTER = {
  select: 'r', insert: 'a', update: 'w', delete: 'd', truncate: 'D', references: 'x', trigger: 't', maintain: 'm',
  usage: 'U', create: 'C', connect: 'c', temporary: 'T', temp: 'T', execute: 'X',
};

function parseGrantRevoke(c, isGrant) {
  c.next();
  let grantOptionFor = false;
  if (!isGrant && c.acceptKw('grant', 'option', 'for')) grantOptionFor = true;
  // 判斷是權限授權還是角色授權：在 TO/FROM 之前是否出現 ON
  let j = c.i;
  let hasOn = false;
  while (c.toks[j] && c.toks[j].t !== 'eof') {
    const t = c.toks[j];
    if (t.t === 'id' && !t.q && t.v === 'on') { hasOn = true; break; }
    if (t.t === 'id' && !t.q && (t.v === (isGrant ? 'to' : 'from'))) break;
    j++;
  }
  if (!hasOn) {
    const roles = c.identList();
    c.expectKw(isGrant ? 'to' : 'from');
    const grantees = granteeList(c);
    let admin = false;
    if (c.acceptKw('with')) { c.ident(); c.acceptKw('option'); c.acceptKw('true'); admin = true; }
    c.acceptKw('granted'); if (c.isKw('by')) { c.next(); c.ident(); }
    c.acceptKw('cascade'); c.acceptKw('restrict');
    c.end();
    return { type: isGrant ? 'grant_role' : 'revoke_role', roles, grantees, admin };
  }
  const privs = [];
  if (c.acceptKw('all')) { c.acceptKw('privileges'); privs.push('ALL'); }
  else {
    do {
      const p = c.ident();
      if (!(p in PRIV_LETTER)) throw new SqlError(`unrecognized privilege type "${p}"`);
      if (c.isOp('(')) throw new Unsupported('欄位層級權限（column privileges）');
      privs.push(p);
    } while (c.acceptOp(','));
  }
  c.expectKw('on');
  let objType = 'table';
  let objects = [];
  if (c.acceptKw('all', 'tables', 'in', 'schema')) { objType = 'all_tables'; objects = c.identList(); }
  else if (c.acceptKw('all', 'sequences', 'in', 'schema') || c.acceptKw('all', 'functions', 'in', 'schema')) throw new Unsupported('ALL SEQUENCES / FUNCTIONS 授權');
  else if (c.acceptKw('database')) { objType = 'database'; objects = c.identList(); }
  else if (c.acceptKw('schema')) { objType = 'schema'; objects = c.identList(); }
  else if (c.acceptKw('tablespace')) { objType = 'tablespace'; objects = c.identList(); }
  else if (['sequence', 'function', 'procedure', 'routine', 'language', 'type', 'domain', 'foreign', 'large', 'parameter'].some((k) => c.isKw(k))) throw new Unsupported(`GRANT ON ${c.peek().raw.toUpperCase()}`);
  else { c.acceptKw('table'); objects = c.qnameList(); }
  c.expectKw(isGrant ? 'to' : 'from');
  const grantees = granteeList(c);
  let withGrant = false;
  if (isGrant && c.acceptKw('with', 'grant', 'option')) withGrant = true;
  if (c.acceptKw('granted', 'by')) c.ident();
  const cascade = c.acceptKw('cascade');
  c.acceptKw('restrict');
  c.end();
  return { type: isGrant ? 'grant' : 'revoke', privs, objType, objects, grantees, withGrant, grantOptionFor, cascade };
}

function granteeList(c) {
  const out = [];
  do {
    c.acceptKw('group');
    if (c.acceptKw('public')) out.push('PUBLIC');
    else if (c.acceptKw('current_user') || c.acceptKw('current_role')) out.push({ special: 'current_user' });
    else if (c.acceptKw('session_user')) out.push({ special: 'session_user' });
    else out.push(c.ident());
  } while (c.acceptOp(','));
  return out;
}

function parseCreate(c) {
  c.expectKw('create');
  const orReplace = c.acceptKw('or', 'replace');
  if (c.acceptKw('database')) {
    const name = c.ident();
    const opts = {};
    c.acceptKw('with');
    while (!c.eof()) {
      const k = c.ident();
      if (k === 'connection') { c.expectKw('limit'); c.acceptOp('='); opts.connlimit = Number(c.literalValue()); continue; }
      c.acceptOp('=');
      if (c.acceptKw('default')) { opts[k] = 'default'; continue; }
      opts[k] = c.literalValue();
    }
    c.end();
    return { type: 'create_database', name, opts };
  }
  if (c.acceptKw('schema')) {
    const ifNotExists = c.acceptKw('if', 'not', 'exists');
    let name = null;
    let auth = null;
    if (c.acceptKw('authorization')) auth = c.ident();
    else {
      name = c.ident();
      if (c.acceptKw('authorization')) auth = c.ident();
    }
    if (!c.eof()) throw new Unsupported('CREATE SCHEMA 內嵌物件定義');
    c.end();
    return { type: 'create_schema', name: name ?? auth, auth, ifNotExists };
  }
  if (c.acceptKw('role') || c.isKw('user') || c.isKw('group')) {
    const isUser = c.isKw('user');
    if (c.isKw('user') || c.isKw('group')) c.next();
    if (c.isKw('mapping')) throw new Unsupported('CREATE USER MAPPING');
    const name = c.ident();
    const opts = parseRoleOptions(c);
    c.end();
    if (isUser && opts.login === undefined) opts.login = true;
    return { type: 'create_role', name, opts };
  }
  if (c.acceptKw('tablespace')) {
    const name = c.ident();
    let owner = null;
    if (c.acceptKw('owner')) owner = c.ident();
    c.expectKw('location');
    const loc = c.peek();
    if (loc.t !== 'str') c.fail();
    c.next();
    if (c.acceptKw('with')) throw new Unsupported('CREATE TABLESPACE ... WITH 選項');
    c.end();
    return { type: 'create_tablespace', name, owner, location: loc.v };
  }
  let temp = false;
  if (c.acceptKw('temp') || c.acceptKw('temporary')) temp = true;
  if (c.acceptKw('unlogged')) throw new Unsupported('UNLOGGED TABLE');
  if (c.acceptKw('table')) {
    const ifNotExists = c.acceptKw('if', 'not', 'exists');
    const q = c.qname();
    if (c.acceptKw('as')) throw new Unsupported('CREATE TABLE AS');
    c.expectOp('(');
    const cols = [];
    const constraints = [];
    do {
      if (c.isKw('primary') || c.isKw('unique') || c.isKw('constraint') || c.isKw('foreign') || c.isKw('check')) {
        constraints.push(c.rawUntil(new Set()));
        continue;
      }
      const name = c.ident();
      const type = c.rawUntil(new Set(['not', 'null', 'primary', 'unique', 'default', 'references', 'check', 'constraint', 'generated', 'collate']));
      const col = { name, type: type.toLowerCase(), notnull: false, pk: false, unique: false, def: null };
      while (!c.isOp(',') && !c.isOp(')') && !c.eof()) {
        if (c.acceptKw('not', 'null')) col.notnull = true;
        else if (c.acceptKw('null')) col.notnull = false;
        else if (c.acceptKw('primary', 'key')) { col.pk = true; col.notnull = true; }
        else if (c.acceptKw('unique')) col.unique = true;
        else if (c.acceptKw('default')) col.def = c.rawUntil(new Set(['not', 'null', 'primary', 'unique', 'references', 'check', 'constraint']));
        else { c.rawUntil(new Set(['not', 'null', 'primary', 'unique', 'default'])); }
      }
      if (!type) throw new SqlError(`syntax error at or near "${c.peek().v}"`, { position: c.peek().pos + 1 });
      cols.push(col);
    } while (c.acceptOp(','));
    c.expectOp(')');
    let tablespace = null;
    if (c.acceptKw('tablespace')) tablespace = c.ident();
    if (!c.eof()) throw new Unsupported('CREATE TABLE 進階選項（PARTITION / WITH / INHERITS）');
    c.end();
    return { type: 'create_table', ...q, cols, constraints, ifNotExists, tablespace, temp };
  }
  if (c.acceptKw('unique')) {
    if (c.isKw('index')) throw new Unsupported('CREATE UNIQUE INDEX（將於第四章 AP 需求單模組開放）');
  }
  if (c.isKw('index')) throw new Unsupported('CREATE INDEX（將於第四章 AP 需求單模組開放）');
  if (c.isKw('extension')) throw new Unsupported('CREATE EXTENSION（將於第七章效能分析模組開放）');
  if (c.isKw('view') || c.isKw('function') || c.isKw('trigger') || c.isKw('procedure') || c.isKw('sequence') || c.isKw('publication') || c.isKw('subscription') || c.isKw('materialized')) {
    throw new Unsupported(`CREATE ${c.peek().raw.toUpperCase()}`);
  }
  void orReplace;
  c.fail();
}

function parseDrop(c) {
  c.expectKw('drop');
  let kind;
  if (c.acceptKw('database')) kind = 'database';
  else if (c.acceptKw('schema')) kind = 'schema';
  else if (c.acceptKw('role') || c.acceptKw('user') || c.acceptKw('group')) kind = 'role';
  else if (c.acceptKw('table')) kind = 'table';
  else if (c.acceptKw('tablespace')) kind = 'tablespace';
  else if (c.isKw('index') || c.isKw('view') || c.isKw('function') || c.isKw('extension') || c.isKw('owned')) throw new Unsupported(`DROP ${c.peek().raw.toUpperCase()}`);
  else c.fail();
  const ifExists = c.acceptKw('if', 'exists');
  const names = kind === 'table' ? c.qnameList() : c.identList();
  let force = false;
  if (kind === 'database' && c.acceptOp('(')) { c.expectKw('force'); c.expectOp(')'); force = true; }
  if (kind === 'database' && c.acceptKw('with')) { c.expectOp('('); c.expectKw('force'); c.expectOp(')'); force = true; }
  const cascade = c.acceptKw('cascade');
  c.acceptKw('restrict');
  c.end();
  return { type: 'drop', kind, names, ifExists, cascade, force };
}

function parseAlter(c) {
  c.expectKw('alter');
  if (c.acceptKw('system')) {
    if (c.acceptKw('set')) {
      const name = c.ident();
      if (!c.acceptKw('to')) c.expectOp('=');
      if (c.acceptKw('default')) { c.end(); return { type: 'alter_system', name, reset: true }; }
      const vals = [c.literalValue()];
      while (c.acceptOp(',')) vals.push(c.literalValue());
      c.end();
      return { type: 'alter_system', name, value: vals.join(', ') };
    }
    c.expectKw('reset');
    if (c.acceptKw('all')) { c.end(); return { type: 'alter_system', all: true, reset: true }; }
    const name = c.ident();
    c.end();
    return { type: 'alter_system', name, reset: true };
  }
  if (c.acceptKw('role') || c.acceptKw('user') || c.acceptKw('group')) {
    const name = c.ident();
    if (c.acceptKw('rename', 'to')) { const to = c.ident(); c.end(); return { type: 'alter_role', name, renameTo: to }; }
    if (c.acceptKw('set')) {
      const param = c.ident();
      if (!c.acceptKw('to')) c.expectOp('=');
      const v = c.literalValue();
      c.end();
      return { type: 'alter_role_set', name, param, value: v };
    }
    if (c.isKw('reset')) throw new Unsupported('ALTER ROLE ... RESET');
    if (c.isKw('in')) throw new Unsupported('ALTER ROLE ... IN DATABASE');
    const opts = parseRoleOptions(c);
    c.end();
    return { type: 'alter_role', name, opts };
  }
  if (c.acceptKw('database')) {
    const name = c.ident();
    if (c.acceptKw('owner', 'to')) { const o = c.ident(); c.end(); return { type: 'alter_database', name, owner: o }; }
    if (c.acceptKw('rename', 'to')) { const to = c.ident(); c.end(); return { type: 'alter_database', name, renameTo: to }; }
    if (c.acceptKw('connection', 'limit') || (c.acceptKw('with') && c.acceptKw('connection', 'limit'))) { const n = Number(c.literalValue()); c.end(); return { type: 'alter_database', name, connlimit: n }; }
    if (c.acceptKw('allow_connections')) { const v = c.literalValue(); c.end(); return { type: 'alter_database', name, allowConn: /^(true|on|1)$/i.test(v) }; }
    throw new Unsupported('ALTER DATABASE 其他選項');
  }
  if (c.acceptKw('schema')) {
    const name = c.ident();
    if (c.acceptKw('owner', 'to')) { const o = c.ident(); c.end(); return { type: 'alter_schema', name, owner: o }; }
    if (c.acceptKw('rename', 'to')) { const to = c.ident(); c.end(); return { type: 'alter_schema', name, renameTo: to }; }
    c.fail();
  }
  if (c.acceptKw('table')) {
    c.acceptKw('if', 'exists');
    const q = c.qname();
    if (c.acceptKw('owner', 'to')) { const o = c.ident(); c.end(); return { type: 'alter_table_owner', ...q, owner: o }; }
    if (c.acceptKw('set', 'tablespace')) { const ts = c.ident(); c.end(); return { type: 'alter_table_tablespace', ...q, tablespace: ts }; }
    throw new Unsupported('ALTER TABLE 欄位異動（將於第四章 AP 需求單模組開放）');
  }
  if (c.isKw('default')) throw new Unsupported('ALTER DEFAULT PRIVILEGES（將於第十章資安模組開放）');
  throw new Unsupported(`ALTER ${c.peek().raw?.toUpperCase() ?? ''}`);
}

function parseSet(c) {
  c.expectKw('set');
  let local = false;
  if (c.acceptKw('session')) {
    if (c.acceptKw('authorization')) throw new Unsupported('SET SESSION AUTHORIZATION');
  } else if (c.acceptKw('local')) local = true;
  if (c.acceptKw('role')) {
    let role;
    if (c.acceptKw('none')) role = null;
    else { const t = c.peek(); if (t.t === 'str') { c.next(); role = t.v; } else role = c.ident(); }
    c.end();
    return { type: 'set_role', role };
  }
  if (c.acceptKw('transaction')) throw new Unsupported('SET TRANSACTION（將於第五章開放）');
  if (c.acceptKw('time', 'zone')) {
    const v = c.literalValue();
    c.end();
    return { type: 'set', name: 'timezone', value: v, local };
  }
  const name = c.ident();
  if (!c.acceptKw('to')) c.expectOp('=');
  if (c.acceptKw('default')) { c.end(); return { type: 'reset', name }; }
  const vals = [c.literalValue()];
  while (c.acceptOp(',')) vals.push(c.literalValue());
  c.end();
  return { type: 'set', name, value: vals.join(', '), local };
}

function parseInsert(c) {
  c.expectKw('insert');
  c.expectKw('into');
  const q = c.qname();
  let cols = null;
  if (c.acceptOp('(')) { cols = c.identList(); c.expectOp(')'); }
  if (c.isKw('select')) throw new Unsupported('INSERT ... SELECT');
  if (c.acceptKw('default', 'values')) { c.end(); return { type: 'insert', ...q, cols, rows: [[]] }; }
  c.expectKw('values');
  const rows = [];
  do {
    c.expectOp('(');
    const r = [parseExpr(c)];
    while (c.acceptOp(',')) r.push(parseExpr(c));
    c.expectOp(')');
    rows.push(r);
  } while (c.acceptOp(','));
  if (c.isKw('on') || c.isKw('returning')) throw new Unsupported('ON CONFLICT / RETURNING');
  c.end();
  return { type: 'insert', ...q, cols, rows };
}

function parseUpdate(c) {
  c.expectKw('update');
  const q = c.qname();
  c.expectKw('set');
  const sets = [];
  do {
    const col = c.ident();
    c.expectOp('=');
    sets.push({ col, e: parseExpr(c) });
  } while (c.acceptOp(','));
  if (c.isKw('from')) throw new Unsupported('UPDATE ... FROM');
  let where = null;
  if (c.acceptKw('where')) where = parseExpr(c);
  if (c.isKw('returning')) throw new Unsupported('RETURNING');
  c.end();
  return { type: 'update', ...q, sets, where };
}

function parseDelete(c) {
  c.expectKw('delete');
  c.expectKw('from');
  const q = c.qname();
  if (c.isKw('using')) throw new Unsupported('DELETE ... USING');
  let where = null;
  if (c.acceptKw('where')) where = parseExpr(c);
  if (c.isKw('returning')) throw new Unsupported('RETURNING');
  c.end();
  return { type: 'delete', ...q, where };
}

function parseVacuumAnalyze(c) {
  const verb = c.ident();
  const opts = { full: false, analyze: verb === 'analyze', verbose: false, freeze: false };
  if (c.acceptOp('(')) {
    do {
      const o = c.ident();
      if (o in opts) opts[o] = true;
      if (!c.isOp(',') && !c.isOp(')')) c.literalValue();
    } while (c.acceptOp(','));
    c.expectOp(')');
  }
  for (;;) {
    if (c.acceptKw('full')) opts.full = true;
    else if (c.acceptKw('freeze')) opts.freeze = true;
    else if (c.acceptKw('verbose')) opts.verbose = true;
    else if (c.acceptKw('analyze') || c.acceptKw('analyse')) opts.analyze = true;
    else break;
  }
  const tables = c.eof() ? [] : c.qnameList();
  c.end();
  return { type: verb === 'vacuum' ? 'vacuum' : 'analyze', opts, tables };
}

// ------------------------------------------------------------ 進入點

export function parseStatement(sql) {
  const c = new Cursor(sql);
  const t = c.peek();
  if (t.t === 'eof') return { type: 'empty' };
  if (t.t !== 'id') {
    if (t.t === 'op' && t.v === '(') throw new Unsupported('括號包住的查詢');
    c.fail();
  }
  switch (t.v) {
    case 'select': return parseSelect(c);
    case 'table': { c.next(); const q = c.qname(); c.end(); return { type: 'select', distinct: false, cols: [{ e: { k: 'star' } }], from: { ...q, alias: null }, where: null, groupBy: [], having: null, orderBy: [], limit: null, offset: null }; }
    case 'show': {
      c.next();
      if (c.acceptKw('all')) { c.end(); return { type: 'show', all: true }; }
      let name;
      if (c.acceptKw('time', 'zone')) name = 'timezone';
      else if (c.acceptKw('transaction', 'isolation', 'level')) name = 'transaction_isolation';
      else name = c.ident();
      c.end();
      return { type: 'show', name };
    }
    case 'set': return parseSet(c);
    case 'reset': {
      c.next();
      if (c.acceptKw('role')) { c.end(); return { type: 'set_role', role: null }; }
      if (c.acceptKw('all')) { c.end(); return { type: 'reset', all: true }; }
      const name = c.ident();
      c.end();
      return { type: 'reset', name };
    }
    case 'begin': case 'start': {
      c.next();
      if (t.v === 'start') c.expectKw('transaction'); else { c.acceptKw('transaction') || c.acceptKw('work'); }
      let isolation = null;
      if (c.acceptKw('isolation', 'level')) {
        isolation = c.ident();
        if (isolation === 'read' || isolation === 'repeatable') isolation += ' ' + c.ident();
      }
      c.acceptKw('read', 'write'); c.acceptKw('read', 'only');
      c.end();
      return { type: 'begin', isolation };
    }
    case 'commit': case 'end': { c.next(); c.acceptKw('transaction') || c.acceptKw('work'); if (c.isKw('prepared')) throw new Unsupported('COMMIT PREPARED'); c.end(); return { type: 'commit' }; }
    case 'rollback': case 'abort': {
      c.next(); c.acceptKw('transaction') || c.acceptKw('work');
      if (c.isKw('to') || c.isKw('prepared')) throw new Unsupported('ROLLBACK TO SAVEPOINT / PREPARED');
      c.end(); return { type: 'rollback' };
    }
    case 'savepoint': case 'release': throw new Unsupported('SAVEPOINT（將於第五章開放）');
    case 'create': return parseCreate(c);
    case 'drop': return parseDrop(c);
    case 'alter': return parseAlter(c);
    case 'grant': return parseGrantRevoke(c, true);
    case 'revoke': return parseGrantRevoke(c, false);
    case 'insert': return parseInsert(c);
    case 'update': return parseUpdate(c);
    case 'delete': return parseDelete(c);
    case 'checkpoint': c.next(); c.end(); return { type: 'checkpoint' };
    case 'vacuum': case 'analyze': case 'analyse': return parseVacuumAnalyze(c);
    case 'truncate': throw new Unsupported('TRUNCATE（將於第四章開放）');
    case 'explain': throw new Unsupported('EXPLAIN / EXPLAIN ANALYZE（將於第七章效能分析模組開放）');
    case 'reindex': case 'cluster': throw new Unsupported(`${t.raw.toUpperCase()}（將於第六章維護模組開放）`);
    case 'copy': throw new Unsupported('COPY');
    case 'lock': throw new Unsupported('LOCK TABLE（將於第五章開放）');
    case 'with': throw new Unsupported('WITH（CTE）');
    case 'comment': case 'do': case 'call': case 'prepare': case 'execute': case 'listen': case 'notify': case 'refresh': case 'security': case 'import':
      throw new Unsupported(t.raw.toUpperCase());
    default:
      c.fail();
  }
}

export { PRIV_LETTER };

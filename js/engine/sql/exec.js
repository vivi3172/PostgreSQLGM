// SQL 執行器：對模擬 catalog 執行敘述，並回報語意資訊供任務驗證（非關鍵字比對）。

import { SqlError, Unsupported } from './lexer.js';
import { parseStatement, PRIV_LETTER } from './parser.js';
import { Ts, Interval, parseInterval, toComparable } from './values.js';
import { getParam, parseValue, formatValue, PARAMS } from '../params.js';
import { sizePretty, deepClone, fmtPgTs } from '../util.js';
import { parseHba, parseIdent, hbaRuleRow } from '../auth.js';
import {
  effective, pendingRestart, settingSource, readConfig, confPaths, reloadConfig, isMember,
  hasDbPriv, hasSchemaPriv, hasTablePriv, dbAcl, schemaAcl, tableAcl, dbBytes, tableBytes, tableRowCount,
  profileOf, vfsOf, log, ROLE_ATTR_DEFAULT, syncApps, closeConnection,
} from '../world.js';
import { hasPerm } from '../fs.js';

// ============================================================ 共用

const AGGS = new Set(['count', 'sum', 'avg', 'min', 'max', 'string_agg', 'bool_and', 'bool_or']);
const SUPERUSER_ONLY_GUC = new Set(['data_directory', 'config_file', 'hba_file', 'ident_file', 'external_pid_file']);

function role(ctx) { return ctx.cat.roles[ctx.sess.currentRole]; }
function isSuper(ctx) { return !!role(ctx)?.super; }
function requireDb(ctx) { return ctx.cat.databases[ctx.sess.db]; }
function stmtNeedsNoTx(ctx, what) {
  if (ctx.sess.tx) throw new SqlError(`${what} cannot run inside a transaction block`);
}
function roleOid(cat, name) { return cat.roles[name]?.oid ?? 0; }
function roleByOid(cat, oid) { return Object.entries(cat.roles).find(([, r]) => r.oid === oid)?.[0] ?? null; }

export function gucValue(ctx, name) {
  const p = getParam(name);
  if (!p) return undefined;
  const key = p.name.toLowerCase();
  if (key in ctx.sess.gucs) return ctx.sess.gucs[key];
  return effective(ctx.server, key);
}
export function showGuc(ctx, name) {
  if (name.toLowerCase() === 'transaction_isolation') return ctx.sess.tx?.isolation ?? gucValue(ctx, 'default_transaction_isolation');
  if (name.toLowerCase() === 'is_superuser') return isSuper(ctx) ? 'on' : 'off';
  if (name.toLowerCase() === 'session_authorization') return ctx.sess.sessionUser;
  if (name.toLowerCase() === 'role') return ctx.sess.currentRole === ctx.sess.sessionUser ? 'none' : ctx.sess.currentRole;
  const p = getParam(name);
  if (!p) throw new SqlError(`unrecognized configuration parameter "${name}"`);
  if (SUPERUSER_ONLY_GUC.has(p.name) && !isSuper(ctx) && !isMember(ctx.cat, ctx.sess.currentRole, 'pg_read_all_settings')) {
    throw new SqlError(`permission denied to examine "${p.name}"`, { detail: 'Only roles with privileges of the "pg_read_all_settings" role may examine this parameter.' });
  }
  return formatValue(p, gucValue(ctx, p.name));
}

function searchPath(ctx) {
  const raw = String(gucValue(ctx, 'search_path'));
  return raw.split(',').map((s) => s.trim().replace(/^"(.*)"$/, '$1')).map((s) => (s === '$user' ? ctx.sess.currentRole : s));
}

function resolveTable(ctx, q, { forCreate = false } = {}) {
  const db = requireDb(ctx);
  if (q.db && q.db !== ctx.sess.db) throw new SqlError(`cross-database references are not implemented: "${q.db}.${q.schema}.${q.name}"`);
  if (q.schema) {
    const sch = db.schemas[q.schema];
    if (!sch) throw new SqlError(`schema "${q.schema}" does not exist`);
    return { schemaName: q.schema, sch, table: sch.tables[q.name] || null };
  }
  const path = searchPath(ctx);
  if (forCreate) {
    const first = path.find((s) => db.schemas[s]);
    if (!first) throw new SqlError('no schema has been selected to create in');
    return { schemaName: first, sch: db.schemas[first], table: db.schemas[first].tables[q.name] || null };
  }
  for (const s of path) {
    const sch = db.schemas[s];
    if (sch?.tables[q.name]) return { schemaName: s, sch, table: sch.tables[q.name] };
  }
  return { schemaName: null, sch: null, table: null };
}

function relationNotFound(q) {
  return new SqlError(`relation "${q.schema ? q.schema + '.' : ''}${q.name}" does not exist`);
}

function checkTableAccess(ctx, schemaName, t, letter) {
  const user = ctx.sess.currentRole;
  if (!hasSchemaPriv(ctx.cat, ctx.sess.db, schemaName, user, 'U')) throw new SqlError(`permission denied for schema ${schemaName}`);
  if (!hasTablePriv(ctx.cat, t, user, letter)) throw new SqlError(`permission denied for table ${t.name}`);
}

// ============================================================ 運算式求值

function colNameOf(e) {
  if (e.k === 'col') return e.name;
  if (e.k === 'fn') return e.name;
  if (e.k === 'cast') return e.e.k === 'lit' ? e.type.replace(/\[\]$/, '') : colNameOf(e.e);
  if (e.k === 'case') return 'case';
  return '?column?';
}

function hasAgg(e) {
  if (!e || typeof e !== 'object') return false;
  if (e.k === 'fn' && AGGS.has(e.name)) return true;
  return ['l', 'r', 'e', 'pat', 'lo', 'hi', 'subject', 'els'].some((k) => hasAgg(e[k])) || (e.args || []).some(hasAgg) || (e.list || []).some(hasAgg) || (e.whens || []).some((w) => hasAgg(w.cond) || hasAgg(w.val));
}

function likeToRegex(pat, ci) {
  const re = String(pat).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*').replace(/_/g, '.');
  return new RegExp(`^${re}$`, ci ? 'is' : 's');
}

function cmp(a, b) {
  const x = toComparable(a);
  const y = toComparable(b);
  if (typeof x === 'number' && typeof y === 'string' && y.trim() !== '' && !isNaN(Number(y))) return x - Number(y);
  if (typeof y === 'number' && typeof x === 'string' && x.trim() !== '' && !isNaN(Number(x))) return Number(x) - y;
  if (typeof x === 'boolean' || typeof y === 'boolean') return (x === true ? 1 : 0) - (y === true ? 1 : 0);
  if (x < y) return -1;
  if (x > y) return 1;
  return 0;
}

function truthy(v) {
  if (v === 't' || v === 'true' || v === 'on') return true;
  return v === true;
}

function castValue(v, type) {
  if (v === null) return null;
  const t = type.toLowerCase();
  if (['int', 'int4', 'integer', 'bigint', 'int8', 'smallint', 'int2'].includes(t)) {
    const n = Number(typeof v === 'object' ? toComparable(v) : v);
    if (!Number.isFinite(n)) throw new SqlError(`invalid input syntax for type ${t === 'int' || t === 'int4' ? 'integer' : t}: "${v}"`);
    return Math.round(n);
  }
  if (['numeric', 'decimal', 'float', 'float8', 'real', 'double precision', 'float4'].includes(t)) {
    const n = Number(v);
    if (!Number.isFinite(n)) throw new SqlError(`invalid input syntax for type ${t}: "${v}"`);
    return n;
  }
  if (['text', 'varchar', 'character varying', 'name', 'regclass', 'regrole', 'regnamespace', 'char', 'bpchar', 'inet', 'oid'].includes(t)) {
    if (t === 'oid') return Number(v);
    return String(v);
  }
  if (t === 'interval') { const iv = v instanceof Interval ? v : parseInterval(v); if (!iv) throw new SqlError(`invalid input syntax for type interval: "${v}"`); return iv; }
  if (t === 'bool' || t === 'boolean') return truthy(v) || v === 'yes' || v === 1;
  if (t === 'timestamptz' || t === 'timestamp' || t === 'date' || t === 'pg_lsn' || t === 'xid' || t === 'regproc' || t === 'json' || t === 'jsonb') return v;
  return v;
}

export function evalExpr(ctx, e, row, group = null) {
  switch (e.k) {
    case 'lit': return e.interval ? parseInterval(e.v) : e.v;
    case 'col': {
      if (!row || !(e.name in row)) {
        throw new SqlError(`column "${e.table ? e.table + '.' : ''}${e.name}" does not exist`);
      }
      return row[e.name];
    }
    case 'star': throw new SqlError('syntax error at or near "*"');
    case 'cast': return castValue(evalExpr(ctx, e.e, row, group), e.type);
    case 'un': {
      const v = evalExpr(ctx, e.e, row, group);
      if (e.op === 'not') return v === null ? null : !truthy(v);
      if (v === null) return null;
      if (v instanceof Interval) return new Interval(-v.ms);
      return -Number(v);
    }
    case 'is': {
      const v = evalExpr(ctx, e.e, row, group);
      let r;
      if (e.what === 'null') r = v === null || v === undefined;
      else if (e.what === 'true') r = truthy(v);
      else r = v === false || v === 'f';
      return e.not ? !r : r;
    }
    case 'like': {
      const v = evalExpr(ctx, e.e, row, group);
      const p = evalExpr(ctx, e.pat, row, group);
      if (v === null || p === null) return null;
      const r = likeToRegex(p, e.ci).test(String(v));
      return e.not ? !r : r;
    }
    case 'in': {
      const v = evalExpr(ctx, e.e, row, group);
      if (v === null) return null;
      const r = e.list.some((x) => cmp(v, evalExpr(ctx, x, row, group)) === 0);
      return e.not ? !r : r;
    }
    case 'between': {
      const v = evalExpr(ctx, e.e, row, group);
      const r = cmp(v, evalExpr(ctx, e.lo, row, group)) >= 0 && cmp(v, evalExpr(ctx, e.hi, row, group)) <= 0;
      return e.not ? !r : r;
    }
    case 'case': {
      const subj = e.subject ? evalExpr(ctx, e.subject, row, group) : undefined;
      for (const w of e.whens) {
        const c = evalExpr(ctx, w.cond, row, group);
        if (e.subject ? cmp(subj, c) === 0 : truthy(c)) return evalExpr(ctx, w.val, row, group);
      }
      return e.els ? evalExpr(ctx, e.els, row, group) : null;
    }
    case 'bin': {
      if (e.op === 'and') {
        const l = evalExpr(ctx, e.l, row, group);
        if (l !== null && !truthy(l)) return false;
        const r = evalExpr(ctx, e.r, row, group);
        if (r !== null && !truthy(r)) return false;
        return l === null || r === null ? null : true;
      }
      if (e.op === 'or') {
        const l = evalExpr(ctx, e.l, row, group);
        if (truthy(l)) return true;
        const r = evalExpr(ctx, e.r, row, group);
        if (truthy(r)) return true;
        return l === null || r === null ? null : false;
      }
      const l = evalExpr(ctx, e.l, row, group);
      const r = evalExpr(ctx, e.r, row, group);
      if (e.op === 'isdistinct') return cmp(l, r) !== 0 || (l === null) !== (r === null);
      if (e.op === 'isnotdistinct') return !(cmp(l, r) !== 0 || (l === null) !== (r === null));
      if (l === null || r === null) return null;
      switch (e.op) {
        case '=': return cmp(l, r) === 0;
        case '<>': return cmp(l, r) !== 0;
        case '<': return cmp(l, r) < 0;
        case '>': return cmp(l, r) > 0;
        case '<=': return cmp(l, r) <= 0;
        case '>=': return cmp(l, r) >= 0;
        case '||': return String(l === true ? 'true' : l === false ? 'false' : l) + String(r === true ? 'true' : r === false ? 'false' : r);
        case '+':
          if (l instanceof Ts && r instanceof Interval) return new Ts(l.ms + r.ms);
          if (l instanceof Interval && r instanceof Interval) return new Interval(l.ms + r.ms);
          return Number(l) + Number(r);
        case '-': {
          if (l instanceof Ts && r instanceof Ts) return new Interval(l.ms - r.ms);
          if (l instanceof Ts && r instanceof Interval) return new Ts(l.ms - r.ms);
          if (l instanceof Ts && typeof r === 'string') { const iv = parseInterval(r); if (iv) return new Ts(l.ms - iv.ms); }
          if (l instanceof Interval && r instanceof Interval) return new Interval(l.ms - r.ms);
          return Number(l) - Number(r);
        }
        case '*':
          if (l instanceof Interval) return new Interval(l.ms * Number(r));
          return Number(l) * Number(r);
        case '/': {
          if (Number(r) === 0) throw new SqlError('division by zero');
          const v = Number(l) / Number(r);
          return Number.isInteger(Number(l)) && Number.isInteger(Number(r)) && !String(l).includes('.') ? Math.trunc(v) : v;
        }
        case '%': return Number(l) % Number(r);
        default: throw new Unsupported(`運算子 ${e.op}`);
      }
    }
    case 'fn': return callFn(ctx, e, row, group);
    default: throw new Unsupported(`運算式 ${e.k}`);
  }
}

function aggregate(ctx, e, group) {
  if (!group) throw new SqlError(`aggregate functions are not allowed in this context`);
  if (e.name === 'count') {
    if (e.star) return group.length;
    const vals = group.map((r) => evalExpr(ctx, e.args[0], r)).filter((v) => v !== null);
    return e.distinct ? new Set(vals.map(String)).size : vals.length;
  }
  const vals = group.map((r) => evalExpr(ctx, e.args[0], r)).filter((v) => v !== null && v !== undefined);
  if (!vals.length) return null;
  switch (e.name) {
    case 'sum': return vals.reduce((a, b) => a + Number(b), 0);
    case 'avg': return Number((vals.reduce((a, b) => a + Number(b), 0) / vals.length).toFixed(16));
    case 'min': return vals.reduce((a, b) => (cmp(a, b) <= 0 ? a : b));
    case 'max': return vals.reduce((a, b) => (cmp(a, b) >= 0 ? a : b));
    case 'string_agg': { const sep = evalExpr(ctx, e.args[1], group[0]); return vals.map(String).join(sep); }
    case 'bool_and': return vals.every(truthy);
    case 'bool_or': return vals.some(truthy);
    default: return null;
  }
}

function lsnOf(server) {
  const b = 0x1a2b3c8 + server.stats.walBytes;
  return `0/${b.toString(16).toUpperCase()}`;
}

function requireSuper(ctx, fname) {
  if (!isSuper(ctx)) throw new SqlError(`permission denied for function ${fname}`);
}

function signalBackend(ctx, pid, terminate) {
  const s = ctx.server;
  const fname = terminate ? 'pg_terminate_backend' : 'pg_cancel_backend';
  const bgPid = Object.values(s.bgPids || {}).includes(Number(pid));
  const conn = s.connections.find((c) => c.pid === Number(pid));
  if (!conn) {
    if (bgPid) { ctx.notices.push(`WARNING:  PID ${pid} is not a PostgreSQL backend process`); return false; }
    ctx.notices.push(`WARNING:  PID ${pid} is not a PostgreSQL backend process`);
    return false;
  }
  const me = ctx.sess.currentRole;
  const targetSuper = ctx.cat.roles[conn.user]?.super;
  if (!isSuper(ctx)) {
    if (targetSuper) throw new SqlError(`permission denied to ${terminate ? 'terminate' : 'cancel'} process`, { detail: `Only roles with the SUPERUSER attribute may ${terminate ? 'terminate' : 'cancel'} processes of roles with the SUPERUSER attribute.` });
    if (!isMember(ctx.cat, me, conn.user) && !isMember(ctx.cat, me, 'pg_signal_backend')) {
      throw new SqlError(`permission denied to ${terminate ? 'terminate' : 'cancel'} process`, { detail: `Only roles with privileges of the role whose process is being ${terminate ? 'terminated' : 'canceled'} or with privileges of the "pg_signal_backend" role may ${terminate ? 'terminate' : 'cancel'} this process.` });
    }
  }
  ctx.info.signals.push({ pid: conn.pid, terminate, user: conn.user, app: conn.app, state: conn.state, self: conn.pid === ctx.sess.pid });
  if (terminate) {
    log(ctx.world, s, 'FATAL:  terminating connection due to administrator command', conn.pid);
    if (conn.state.startsWith('idle in transaction')) {
      const app = s.apps.find((a) => a.name === conn.app);
      if (app) app.txDone = true;
    }
    closeConnection(ctx.world, s, conn.pid);
    if (conn.player) s.terminatedPids = [...(s.terminatedPids || []), conn.pid].slice(-50);
  } else if (conn.state === 'active') {
    log(ctx.world, s, 'ERROR:  canceling statement due to user request', conn.pid);
    conn.state = 'idle';
    conn.stateChange = ctx.world.now;
    const app = s.apps.find((a) => a.name === conn.app);
    if (app) app.active = Math.max(0, (app.active || 0) - 1);
  }
  return true;
}

function privCheck(ctx, args, kind) {
  let user;
  let obj;
  let priv;
  if (args.length === 3) [user, obj, priv] = args; else { user = ctx.sess.currentRole; [obj, priv] = args; }
  if (!ctx.cat.roles[user]) throw new SqlError(`role "${user}" does not exist`);
  const privs = String(priv).toLowerCase().split(',').map((p) => p.trim().replace(/ with grant option$/, ''));
  return privs.some((p) => {
    const letter = PRIV_LETTER[p];
    if (!letter) throw new SqlError(`unrecognized privilege type: "${p}"`);
    if (kind === 'database') {
      if (!ctx.cat.databases[obj]) throw new SqlError(`database "${obj}" does not exist`);
      return hasDbPriv(ctx.cat, obj, user, letter);
    }
    if (kind === 'schema') {
      if (!requireDb(ctx).schemas[obj]) throw new SqlError(`schema "${obj}" does not exist`);
      return hasSchemaPriv(ctx.cat, ctx.sess.db, obj, user, letter);
    }
    const parts = String(obj).split('.');
    const q = parts.length === 2 ? { schema: parts[0], name: parts[1] } : { schema: null, name: parts[0] };
    const r = resolveTable(ctx, q);
    if (!r.table) throw relationNotFound(q);
    return hasTablePriv(ctx.cat, r.table, user, letter);
  });
}

function relSize(ctx, name, which) {
  const parts = String(name).split('.');
  const q = parts.length === 2 ? { schema: parts[0], name: parts[1] } : { schema: null, name: parts[0] };
  const sys = SYSTEM_RELATIONS[q.name];
  if (sys && (!q.schema || q.schema === 'pg_catalog')) return which === 'index' ? 16384 : 8192 * 3;
  const r = resolveTable(ctx, q);
  if (!r.table) throw relationNotFound(q);
  const b = tableBytes(r.table);
  if (which === 'heap') return b.heap;
  if (which === 'index') return b.index;
  if (which === 'table') return b.heap + b.toast;
  return b.heap + b.index + b.toast;
}

function callFn(ctx, e, row, group) {
  if (AGGS.has(e.name)) return aggregate(ctx, e, group);
  const args = e.args.map((a) => evalExpr(ctx, a, row, group));
  const s = ctx.server;
  ctx.info.funcs.push(e.name);
  const nargs = (n) => { if (args.length !== n) throw new SqlError(`function ${e.name}(${args.map(() => 'unknown').join(', ')}) does not exist`, { hint: 'No function matches the given name and argument types. You might need to add explicit type casts.' }); };
  switch (e.name) {
    case 'version': nargs(0); return profileOf(s).versionString;
    case 'current_database': case 'current_catalog': return ctx.sess.db;
    case 'current_user': case 'current_role': return ctx.sess.currentRole;
    case 'session_user': return ctx.sess.sessionUser;
    case 'current_schema': {
      const db = requireDb(ctx);
      return searchPath(ctx).find((x) => db.schemas[x]) ?? null;
    }
    case 'now': case 'current_timestamp': case 'transaction_timestamp': case 'statement_timestamp': case 'clock_timestamp': case 'localtimestamp':
      return new Ts(ctx.sess.tx?.start ?? ctx.world.now);
    case 'current_date': return fmtPgTs(ctx.world.now).slice(0, 10);
    case 'pg_postmaster_start_time': return new Ts(s.service.since);
    case 'pg_conf_load_time': return new Ts(s.service.since);
    case 'inet_server_port': return ctx.sess.via === 'socket' ? null : Number(effective(s, 'port'));
    case 'inet_server_addr': return ctx.sess.via === 'socket' ? null : (ctx.sess.clientAddr === '::1' ? '::1' : '127.0.0.1');
    case 'inet_client_addr': return ctx.sess.via === 'socket' ? null : ctx.sess.clientAddr;
    case 'inet_client_port': return ctx.sess.via === 'socket' ? null : 50432;
    case 'pg_backend_pid': return ctx.sess.pid;
    case 'pg_is_in_recovery': return false;
    case 'pg_current_wal_lsn': case 'pg_current_wal_insert_lsn': case 'pg_current_wal_flush_lsn': return lsnOf(s);
    case 'pg_walfile_name': return '000000010000000000000001';
    case 'pg_current_xact_id': case 'txid_current': return (s.stats.xid = (s.stats.xid || 1004321) + 1);
    case 'pg_reload_conf': {
      requireSuper(ctx, 'pg_reload_conf');
      reloadConfig(ctx.world, s);
      ctx.info.reload = true;
      return true;
    }
    case 'pg_rotate_logfile': requireSuper(ctx, 'pg_rotate_logfile'); return effective(s, 'logging_collector') === 'on';
    case 'current_setting': {
      const p = getParam(args[0]);
      if (!p) { if (args[1] === true) return null; throw new SqlError(`unrecognized configuration parameter "${args[0]}"`); }
      return showGuc(ctx, p.name);
    }
    case 'set_config': {
      execSet(ctx, { name: args[0], value: String(args[1]), local: !!args[2] });
      return showGuc(ctx, args[0]);
    }
    case 'pg_database_size': {
      const db = typeof args[0] === 'number' ? Object.values(ctx.cat.databases).find((d) => d.oid === args[0]) : ctx.cat.databases[args[0]];
      if (!db) throw new SqlError(`database "${args[0]}" does not exist`);
      return dbBytes(db);
    }
    case 'pg_relation_size': return relSize(ctx, args[0], 'heap');
    case 'pg_table_size': return relSize(ctx, args[0], 'table');
    case 'pg_indexes_size': return relSize(ctx, args[0], 'index');
    case 'pg_total_relation_size': return relSize(ctx, args[0], 'total');
    case 'pg_tablespace_size': {
      const ts = ctx.cat.tablespaces[args[0]];
      if (!ts) throw new SqlError(`tablespace "${args[0]}" does not exist`);
      if (args[0] === 'pg_default') return Object.values(ctx.cat.databases).filter((d) => d.tablespace === 'pg_default').reduce((a, d) => a + dbBytes(d), 0);
      if (args[0] === 'pg_global') return 565 * 1024;
      let b = 0;
      for (const d of Object.values(ctx.cat.databases)) {
        if (d.tablespace === args[0]) b += dbBytes(d);
        else for (const sc of Object.values(d.schemas)) for (const t of Object.values(sc.tables)) if (t.tablespace === args[0]) { const x = tableBytes(t); b += x.heap + x.index; }
      }
      return b;
    }
    case 'pg_size_pretty': return args[0] === null ? null : sizePretty(Number(args[0]));
    case 'pg_size_bytes': {
      const m = String(args[0]).trim().match(/^(\d+(?:\.\d+)?)\s*(bytes|b|kb|mb|gb|tb)?$/i);
      if (!m) throw new SqlError(`invalid size: "${args[0]}"`);
      const mult = { bytes: 1, b: 1, kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3, tb: 1024 ** 4 }[(m[2] || 'bytes').toLowerCase()];
      return Math.round(Number(m[1]) * mult);
    }
    case 'pg_terminate_backend': return signalBackend(ctx, args[0], true);
    case 'pg_cancel_backend': return signalBackend(ctx, args[0], false);
    case 'has_table_privilege': return privCheck(ctx, args, 'table');
    case 'has_schema_privilege': return privCheck(ctx, args, 'schema');
    case 'has_database_privilege': return privCheck(ctx, args, 'database');
    case 'pg_has_role': {
      let user; let r;
      if (args.length === 3) [user, r] = args; else { user = ctx.sess.currentRole; [r] = args; }
      if (!ctx.cat.roles[r]) throw new SqlError(`role "${r}" does not exist`);
      return isMember(ctx.cat, user, r);
    }
    case 'pg_get_userbyid': return roleByOid(ctx.cat, Number(args[0])) ?? `unknown (OID=${args[0]})`;
    case 'pg_encoding_to_char': return Number(args[0]) === 6 ? 'UTF8' : '';
    case 'upper': return args[0] === null ? null : String(args[0]).toUpperCase();
    case 'lower': return args[0] === null ? null : String(args[0]).toLowerCase();
    case 'length': case 'char_length': return args[0] === null ? null : [...String(args[0])].length;
    case 'coalesce': return args.find((a) => a !== null && a !== undefined) ?? null;
    case 'nullif': return cmp(args[0], args[1]) === 0 ? null : args[0];
    case 'greatest': return args.filter((a) => a !== null).reduce((a, b) => (cmp(a, b) >= 0 ? a : b));
    case 'least': return args.filter((a) => a !== null).reduce((a, b) => (cmp(a, b) <= 0 ? a : b));
    case 'round': { if (args[0] === null) return null; const d = Number(args[1] ?? 0); return Number(Number(args[0]).toFixed(d)); }
    case 'abs': return Math.abs(Number(args[0]));
    case 'concat': return args.filter((a) => a !== null).map(String).join('');
    case 'left': return String(args[0]).slice(0, Number(args[1]));
    case 'substr': case 'substring': return String(args[0]).substr(Number(args[1]) - 1, args[2] === undefined ? undefined : Number(args[2]));
    case 'quote_ident': return /^[a-z_][a-z0-9_]*$/.test(args[0]) ? args[0] : `"${String(args[0]).replace(/"/g, '""')}"`;
    case 'pg_typeof': return typeof args[0] === 'number' ? (Number.isInteger(args[0]) ? 'integer' : 'numeric') : args[0] instanceof Ts ? 'timestamp with time zone' : args[0] instanceof Interval ? 'interval' : typeof args[0] === 'boolean' ? 'boolean' : 'text';
    case 'age': if (args[0] instanceof Ts) return new Interval(ctx.world.now - args[0].ms); return 1500000;
    case 'extract': case 'date_part': case 'date_trunc': case 'to_char':
      throw new Unsupported(`函數 ${e.name}()`);
    default:
      throw new SqlError(`function ${e.name}(${args.map((a) => (typeof a === 'number' ? 'integer' : 'unknown')).join(', ')}) does not exist`, { hint: 'No function matches the given name and argument types. You might need to add explicit type casts.' });
  }
}

// ============================================================ 系統檢視

const encodingNum = 6;
function bgRows(ctx) {
  const s = ctx.server;
  const rows = [];
  const types = ['autovacuum launcher', 'logical replication launcher', 'checkpointer', 'background writer', 'walwriter'];
  for (const t of types) {
    const pid = s.bgPids?.[t];
    if (!pid) continue;
    rows.push({
      datid: null, datname: null, pid, leader_pid: null, usesysid: t === 'logical replication launcher' ? 10 : null, usename: t === 'logical replication launcher' ? 'postgres' : null,
      application_name: '', client_addr: null, client_hostname: null, client_port: null, backend_start: new Ts(s.service.since), xact_start: null, query_start: null, state_change: null,
      wait_event_type: 'Activity', wait_event: { 'autovacuum launcher': 'AutovacuumMain', 'logical replication launcher': 'LogicalLauncherMain', checkpointer: 'CheckpointerMain', 'background writer': 'BgwriterHibernate', walwriter: 'WalWriterMain' }[t],
      state: null, backend_xid: null, backend_xmin: null, query_id: null, query: '', backend_type: t,
    });
  }
  return rows;
}

function activityRows(ctx) {
  const s = ctx.server;
  const me = ctx.sess.currentRole;
  const privileged = isSuper(ctx) || isMember(ctx.cat, me, 'pg_read_all_stats');
  const rows = s.connections.map((c) => {
    const self = c.pid === ctx.sess.pid;
    const visible = privileged || isMember(ctx.cat, me, c.user);
    const db = ctx.cat.databases[c.db];
    return {
      datid: db?.oid ?? null, datname: c.db, pid: c.pid, leader_pid: null, usesysid: roleOid(ctx.cat, c.user), usename: c.user,
      application_name: c.app, client_addr: visible ? c.clientAddr : null, client_hostname: null, client_port: visible ? c.clientPort : null,
      backend_start: visible ? new Ts(c.backendStart) : null,
      xact_start: visible ? (self ? new Ts(ctx.sess.tx?.start ?? ctx.world.now) : c.xactStart ? new Ts(c.xactStart) : null) : null,
      query_start: visible ? new Ts(self ? ctx.world.now : c.queryStart) : null,
      state_change: visible ? new Ts(self ? ctx.world.now : c.stateChange) : null,
      wait_event_type: self ? null : visible ? c.waitEventType : null, wait_event: self ? null : visible ? c.waitEvent : null,
      state: visible ? (self ? 'active' : c.state) : null,
      backend_xid: null, backend_xmin: visible && (self || c.state !== 'idle') ? 1004321 : null, query_id: null,
      query: visible ? (self ? ctx.sql.trim() : c.query) : '<insufficient privilege>',
      backend_type: 'client backend',
    };
  });
  return [...bgRows(ctx), ...rows];
}

function settingRows(ctx) {
  const sup = isSuper(ctx);
  return Object.values(PARAMS).map((p) => {
    const v = gucValue(ctx, p.name);
    const src = p.name.toLowerCase() in ctx.sess.gucs ? { source: 'session' } : settingSource(ctx.server, p.name);
    return {
      name: p.name.toLowerCase() === 'timezone' ? 'TimeZone' : p.name.toLowerCase() === 'datestyle' ? 'DateStyle' : p.name,
      setting: String(v ?? ''), unit: p.unit, category: p.category, short_desc: p.short_desc, extra_desc: null,
      context: p.context, vartype: p.vartype, source: src.source, min_val: p.min !== undefined ? String(p.min) : null, max_val: p.max !== undefined ? String(p.max) : null,
      enumvals: p.enumvals ? `{${p.enumvals.join(',')}}` : null, boot_val: String(p.boot), reset_val: String(effective(ctx.server, p.name) ?? ''),
      sourcefile: sup ? src.file ?? null : null, sourceline: sup ? src.line ?? null : null, pending_restart: pendingRestart(ctx.server, p.name),
    };
  }).sort((a, b) => a.name.localeCompare(b.name));
}

function requireSuperView(ctx, name) {
  if (!isSuper(ctx)) throw new SqlError(`permission denied for view ${name}`);
}

function schemaRows(ctx) {
  const db = requireDb(ctx);
  const rows = [
    { oid: 11, nspname: 'pg_catalog', nspowner: 10, nspacl: '{postgres=UC/postgres,=U/postgres}' },
    { oid: 99, nspname: 'pg_toast', nspowner: 10, nspacl: null },
    { oid: 13212, nspname: 'information_schema', nspowner: 10, nspacl: '{postgres=UC/postgres,=U/postgres}' },
  ];
  for (const [name, sch] of Object.entries(db.schemas)) {
    rows.push({ oid: sch.oid ?? 0, nspname: name, nspowner: roleOid(ctx.cat, sch.owner), nspacl: sch.acl || name === 'public' ? aclText(schemaAcl(ctx.sess.db, sch, name), sch.owner === 'pg_database_owner' ? 'pg_database_owner' : sch.owner, true) : null });
  }
  return rows;
}

export function aclText(acl, grantor, braces = false) {
  const order = 'arwdDxtmXUCTc';
  const parts = Object.entries(acl).map(([g, privs]) => `${g === 'PUBLIC' ? '' : g}=${[...privs].sort((a, b) => order.indexOf(a) - order.indexOf(b)).join('')}/${grantor}`);
  return braces ? `{${parts.join(',')}}` : parts.join('\n');
}

function userTables(ctx) {
  const db = requireDb(ctx);
  const out = [];
  for (const [sname, sch] of Object.entries(db.schemas)) for (const t of Object.values(sch.tables)) out.push({ sname, sch, t });
  return out;
}

const CATALOG_TABLES = ['pg_statistic', 'pg_type', 'pg_attribute', 'pg_class', 'pg_authid', 'pg_database', 'pg_proc', 'pg_index', 'pg_namespace', 'pg_tablespace'];

const SYSTEM_RELATIONS = {
  pg_stat_activity: (ctx) => activityRows(ctx),
  pg_settings: (ctx) => settingRows(ctx),
  pg_file_settings: (ctx) => {
    requireSuperView(ctx, 'pg_file_settings');
    return readConfig(ctx.world, ctx.server).fileSettings;
  },
  pg_hba_file_rules: (ctx) => {
    requireSuperView(ctx, 'pg_hba_file_rules');
    const file = confPaths(ctx.server).hba;
    const text = vfsOf(ctx.world, ctx.server).get(file)?.content ?? '';
    return parseHba(text).map((r, i) => ({ rule_number: r.error ? null : i + 1, file_name: file, ...hbaRuleRow(r) }));
  },
  pg_ident_file_mappings: (ctx) => {
    requireSuperView(ctx, 'pg_ident_file_mappings');
    const file = confPaths(ctx.server).ident;
    const text = vfsOf(ctx.world, ctx.server).get(file)?.content ?? '';
    return parseIdent(text).map((r, i) => ({ map_number: r.error ? null : i + 1, file_name: file, line_number: r.line_number, map_name: r.map_name, sys_name: r.sys_name, pg_username: r.pg_username, error: r.error }));
  },
  pg_database: (ctx) => Object.entries(ctx.cat.databases).map(([n, d]) => ({
    oid: d.oid, datname: n, datdba: roleOid(ctx.cat, d.owner), encoding: encodingNum, datlocprovider: 'c', datistemplate: d.isTemplate, datallowconn: d.allowConn,
    dathasloginevt: false, datconnlimit: d.connlimit, datfrozenxid: 731, datminmxid: 1, dattablespace: ctx.cat.tablespaces[d.tablespace]?.oid ?? 1663,
    datcollate: d.locale, datctype: d.locale, datlocale: null, daticurules: null, datcollversion: null, datacl: d.acl ? aclText(d.acl, d.owner, true) : null,
  })).sort((a, b) => a.oid - b.oid),
  pg_roles: (ctx) => Object.entries(ctx.cat.roles).map(([n, r]) => ({
    rolname: n, rolsuper: r.super, rolinherit: r.inherit, rolcreaterole: r.createrole, rolcreatedb: r.createdb, rolcanlogin: r.login,
    rolreplication: r.replication, rolconnlimit: r.connlimit, rolpassword: '********', rolvaliduntil: r.validUntil, rolbypassrls: r.bypassrls, rolconfig: r.config ? `{${Object.entries(r.config).map(([k, v]) => `${k}=${v}`).join(',')}}` : null, oid: r.oid,
  })).sort((a, b) => a.oid - b.oid),
  pg_user: (ctx) => Object.entries(ctx.cat.roles).filter(([, r]) => r.login).map(([n, r]) => ({
    usename: n, usesysid: r.oid, usecreatedb: r.createdb, usesuper: r.super, userepl: r.replication, usebypassrls: r.bypassrls, passwd: '********', valuntil: r.validUntil, useconfig: null,
  })),
  pg_authid: (ctx) => {
    if (!isSuper(ctx)) throw new SqlError('permission denied for table pg_authid');
    return Object.entries(ctx.cat.roles).map(([n, r]) => ({
      oid: r.oid, rolname: n, rolsuper: r.super, rolinherit: r.inherit, rolcreaterole: r.createrole, rolcreatedb: r.createdb, rolcanlogin: r.login,
      rolreplication: r.replication, rolbypassrls: r.bypassrls, rolconnlimit: r.connlimit,
      rolpassword: r.password ? 'SCRAM-SHA-256$4096:' + btoa(n + '-salt').slice(0, 22) + '$' + btoa(n + r.password).slice(0, 30) + '...' : null, rolvaliduntil: r.validUntil,
    }));
  },
  pg_auth_members: (ctx) => {
    const rows = [];
    for (const [n, r] of Object.entries(ctx.cat.roles)) for (const m of r.memberOf || []) rows.push({ oid: 0, roleid: roleOid(ctx.cat, m), member: r.oid, grantor: 10, admin_option: false, inherit_option: r.inherit, set_option: true });
    return rows;
  },
  pg_namespace: (ctx) => schemaRows(ctx),
  pg_tables: (ctx) => [
    ...CATALOG_TABLES.map((t) => ({ schemaname: 'pg_catalog', tablename: t, tableowner: 'postgres', tablespace: ['pg_authid', 'pg_database', 'pg_tablespace'].includes(t) ? 'pg_global' : null, hasindexes: true, hasrules: false, hastriggers: false, rowsecurity: false })),
    ...userTables(ctx).map(({ sname, t }) => ({ schemaname: sname, tablename: t.name, tableowner: t.owner, tablespace: t.tablespace, hasindexes: (t.indexes?.length || 0) > 0, hasrules: false, hastriggers: false, rowsecurity: false })),
  ],
  pg_class: (ctx) => {
    const rows = [];
    for (const { sname, sch, t } of userTables(ctx)) {
      const b = tableBytes(t);
      rows.push({ oid: t.oid ?? 0, relname: t.name, relnamespace: sch.oid ?? 2200, relkind: 'r', relowner: roleOid(ctx.cat, t.owner), reltablespace: t.tablespace ? ctx.cat.tablespaces[t.tablespace]?.oid ?? 0 : 0, relpages: Math.ceil(b.heap / 8192), reltuples: tableRowCount(t), relhasindex: (t.indexes?.length || 0) > 0, relpersistence: 'p', schemaname_hint: sname });
      for (const ix of t.indexes || []) rows.push({ oid: 0, relname: ix, relnamespace: sch.oid ?? 2200, relkind: 'i', relowner: roleOid(ctx.cat, t.owner), reltablespace: 0, relpages: Math.ceil(b.index / 8192 / (t.indexes.length || 1)), reltuples: tableRowCount(t), relhasindex: false, relpersistence: 'p' });
    }
    return rows.map(({ schemaname_hint, ...r }) => r);
  },
  pg_indexes: (ctx) => userTables(ctx).flatMap(({ sname, t }) => (t.indexes || []).map((ix) => ({
    schemaname: sname, tablename: t.name, indexname: ix, tablespace: null,
    indexdef: `CREATE UNIQUE INDEX ${ix} ON ${sname}.${t.name} USING btree (${t.columns.find((c) => c.pk)?.name ?? t.columns[0]?.name})`,
  }))),
  pg_stat_user_tables: (ctx) => userTables(ctx).map(({ sname, t }) => ({
    relid: t.oid ?? 0, schemaname: sname, relname: t.name, seq_scan: t.sample ? 1832 : 0, seq_tup_read: t.sample ? tableRowCount(t) * 3 : 0,
    idx_scan: t.sample ? 9123440 : 0, n_tup_ins: tableRowCount(t), n_tup_upd: t.sample ? Math.round(tableRowCount(t) * 0.3) : 0, n_tup_del: 0,
    n_live_tup: tableRowCount(t), n_dead_tup: t.deadTuples ?? 0,
    last_vacuum: t.lastVacuum ? new Ts(t.lastVacuum) : null, last_autovacuum: t.sample ? new Ts(ctx.world.now - 3 * 3600000) : null,
    last_analyze: t.lastAnalyze ? new Ts(t.lastAnalyze) : null, last_autoanalyze: t.sample ? new Ts(ctx.world.now - 3 * 3600000) : null,
    vacuum_count: t.vacuumCount ?? 0, autovacuum_count: t.sample ? 214 : 0,
  })),
  pg_stat_database: (ctx) => [
    { datid: 0, datname: null, numbackends: 0, xact_commit: 0, xact_rollback: 0, blks_read: 120, blks_hit: 4500, tup_returned: 0, tup_fetched: 0, tup_inserted: 0, tup_updated: 0, tup_deleted: 0, conflicts: 0, temp_files: 0, temp_bytes: 0, deadlocks: 0, stats_reset: null },
    ...Object.entries(ctx.cat.databases).filter(([, d]) => d.allowConn || true).map(([n, d]) => {
      const busy = n === 'orderdb' ? (ctx.server.env === 'PROD' ? 1 : 0.3) : 0.001;
      return {
        datid: d.oid, datname: n, numbackends: ctx.server.connections.filter((c) => c.db === n).length,
        xact_commit: Math.round(ctx.server.stats.xactCommit * busy * 1000) + (n === ctx.sess.db ? 12 : 0), xact_rollback: Math.round(30 * busy * 100),
        blks_read: Math.round(8800000 * busy), blks_hit: Math.round(990000000 * busy), tup_returned: Math.round(5e9 * busy), tup_fetched: Math.round(8e8 * busy),
        tup_inserted: Math.round(2.1e7 * busy), tup_updated: Math.round(4.5e6 * busy), tup_deleted: Math.round(1.2e5 * busy), conflicts: 0,
        temp_files: Math.round(220 * busy), temp_bytes: Math.round(9.5e9 * busy), deadlocks: Math.round(3 * busy), stats_reset: null,
      };
    }),
  ],
  pg_tablespace: (ctx) => Object.entries(ctx.cat.tablespaces).map(([n, t]) => ({ oid: t.oid, spcname: n, spcowner: roleOid(ctx.cat, t.owner), spcacl: t.acl ? aclText(t.acl, t.owner, true) : null, spcoptions: null })),
  pg_locks: (ctx) => {
    const rows = [];
    const db = requireDb(ctx);
    for (const c of ctx.server.connections) {
      if (c.pid === ctx.sess.pid) {
        rows.push({ locktype: 'relation', database: db.oid, relation: 12073, page: null, tuple: null, virtualxid: null, transactionid: null, classid: null, objid: null, objsubid: null, virtualtransaction: `3/${c.pid % 100}`, pid: c.pid, mode: 'AccessShareLock', granted: true, fastpath: true, waitstart: null });
        rows.push({ locktype: 'virtualxid', database: null, relation: null, page: null, tuple: null, virtualxid: `3/${c.pid % 100}`, transactionid: null, classid: null, objid: null, objsubid: null, virtualtransaction: `3/${c.pid % 100}`, pid: c.pid, mode: 'ExclusiveLock', granted: true, fastpath: true, waitstart: null });
      } else if (c.state !== 'idle') {
        rows.push({ locktype: 'virtualxid', database: null, relation: null, page: null, tuple: null, virtualxid: `${c.pid % 9 + 4}/${c.pid % 1000}`, transactionid: null, classid: null, objid: null, objsubid: null, virtualtransaction: `${c.pid % 9 + 4}/${c.pid % 1000}`, pid: c.pid, mode: 'ExclusiveLock', granted: true, fastpath: true, waitstart: null });
        if (c.state.startsWith('idle in')) rows.push({ locktype: 'transactionid', database: null, relation: null, page: null, tuple: null, virtualxid: null, transactionid: 1004300 + (c.pid % 20), classid: null, objid: null, objsubid: null, virtualtransaction: `${c.pid % 9 + 4}/${c.pid % 1000}`, pid: c.pid, mode: 'ExclusiveLock', granted: true, fastpath: false, waitstart: null });
      }
    }
    return rows;
  },
  pg_stat_replication: () => [],
  pg_replication_slots: () => [],
  pg_stat_wal_receiver: () => [],
  pg_extension: () => [{ oid: 13581, extname: 'plpgsql', extowner: 10, extnamespace: 11, extrelocatable: false, extversion: '1.0', extconfig: null, extcondition: null }],
  pg_available_extensions: () => [
    { name: 'plpgsql', default_version: '1.0', installed_version: '1.0', comment: 'PL/pgSQL procedural language' },
    { name: 'pg_stat_statements', default_version: '1.11', installed_version: null, comment: 'track planning and execution statistics of all SQL statements executed' },
    { name: 'pgcrypto', default_version: '1.3', installed_version: null, comment: 'cryptographic functions' },
  ],
};

const COLUMNS = {
  pg_stat_activity: ['datid', 'datname', 'pid', 'leader_pid', 'usesysid', 'usename', 'application_name', 'client_addr', 'client_hostname', 'client_port', 'backend_start', 'xact_start', 'query_start', 'state_change', 'wait_event_type', 'wait_event', 'state', 'backend_xid', 'backend_xmin', 'query_id', 'query', 'backend_type'],
  pg_settings: ['name', 'setting', 'unit', 'category', 'short_desc', 'extra_desc', 'context', 'vartype', 'source', 'min_val', 'max_val', 'enumvals', 'boot_val', 'reset_val', 'sourcefile', 'sourceline', 'pending_restart'],
  pg_file_settings: ['sourcefile', 'sourceline', 'seqno', 'name', 'setting', 'applied', 'error'],
  pg_hba_file_rules: ['rule_number', 'file_name', 'line_number', 'type', 'database', 'user_name', 'address', 'netmask', 'auth_method', 'options', 'error'],
  pg_ident_file_mappings: ['map_number', 'file_name', 'line_number', 'map_name', 'sys_name', 'pg_username', 'error'],
  pg_stat_replication: ['pid', 'usesysid', 'usename', 'application_name', 'client_addr', 'client_hostname', 'client_port', 'backend_start', 'backend_xmin', 'state', 'sent_lsn', 'write_lsn', 'flush_lsn', 'replay_lsn', 'write_lag', 'flush_lag', 'replay_lag', 'sync_priority', 'sync_state', 'reply_time'],
  pg_replication_slots: ['slot_name', 'plugin', 'slot_type', 'datoid', 'database', 'temporary', 'active', 'active_pid', 'xmin', 'catalog_xmin', 'restart_lsn', 'confirmed_flush_lsn', 'wal_status', 'safe_wal_size', 'two_phase', 'inactive_since', 'conflicting', 'invalidation_reason', 'failover', 'synced'],
  pg_stat_wal_receiver: ['pid', 'status', 'receive_start_lsn', 'receive_start_tli', 'written_lsn', 'flushed_lsn', 'received_tli', 'last_msg_send_time', 'last_msg_receipt_time', 'latest_end_lsn', 'latest_end_time', 'slot_name', 'sender_host', 'sender_port', 'conninfo'],
  pg_locks: ['locktype', 'database', 'relation', 'page', 'tuple', 'virtualxid', 'transactionid', 'classid', 'objid', 'objsubid', 'virtualtransaction', 'pid', 'mode', 'granted', 'fastpath', 'waitstart'],
};

const INFO_SCHEMA = {
  tables: (ctx) => userTables(ctx).map(({ sname, t }) => ({ table_catalog: ctx.sess.db, table_schema: sname, table_name: t.name, table_type: 'BASE TABLE' })),
  schemata: (ctx) => schemaRows(ctx).map((r) => ({ catalog_name: ctx.sess.db, schema_name: r.nspname, schema_owner: roleByOid(ctx.cat, r.nspowner) ?? 'pg_database_owner' })),
  columns: (ctx) => userTables(ctx).flatMap(({ sname, t }) => t.columns.map((c, i) => ({ table_catalog: ctx.sess.db, table_schema: sname, table_name: t.name, column_name: c.name, ordinal_position: i + 1, column_default: c.def, is_nullable: c.notnull ? 'NO' : 'YES', data_type: c.type }))),
  role_table_grants: (ctx) => tableGrantRows(ctx),
  table_privileges: (ctx) => tableGrantRows(ctx),
};

const PRIV_NAME = { r: 'SELECT', a: 'INSERT', w: 'UPDATE', d: 'DELETE', D: 'TRUNCATE', x: 'REFERENCES', t: 'TRIGGER', m: 'MAINTAIN' };
function tableGrantRows(ctx) {
  const rows = [];
  for (const { sname, t } of userTables(ctx)) {
    for (const [g, privs] of Object.entries(tableAcl(t))) {
      for (const p of privs) if (PRIV_NAME[p]) rows.push({ grantor: t.owner, grantee: g, table_catalog: ctx.sess.db, table_schema: sname, table_name: t.name, privilege_type: PRIV_NAME[p], is_grantable: g === t.owner ? 'YES' : 'NO', with_hierarchy: p === 'r' ? 'YES' : 'NO' });
    }
  }
  return rows;
}

function relationRows(ctx, from) {
  const schema = from.schema;
  if (schema === 'information_schema') {
    const f = INFO_SCHEMA[from.name];
    if (!f) throw new Unsupported(`information_schema.${from.name}`);
    ctx.info.relations.push(`information_schema.${from.name}`);
    return { rows: f(ctx), columns: null, system: true };
  }
  if ((!schema || schema === 'pg_catalog') && SYSTEM_RELATIONS[from.name]) {
    ctx.info.relations.push(from.name);
    const rows = SYSTEM_RELATIONS[from.name](ctx);
    return { rows, columns: COLUMNS[from.name] ?? null, system: true };
  }
  if ((!schema || schema === 'pg_catalog') && /^pg_/.test(from.name)) {
    throw new Unsupported(`系統檢視 ${from.name}`);
  }
  const r = resolveTable(ctx, from);
  if (!r.table) throw relationNotFound(from);
  checkTableAccess(ctx, r.schemaName, r.table, 'r');
  ctx.info.relations.push(`${r.schemaName}.${r.table.name}`);
  ctx.info.userTables.push({ schema: r.schemaName, name: r.table.name });
  const cols = r.table.columns.map((c) => c.name);
  if (r.table.sample) {
    const rows = r.table.sample.map((arr) => Object.fromEntries(cols.map((c, i) => [c, arr[i]])));
    return { rows, columns: cols, sample: r.table };
  }
  return { rows: r.table.rows.map((x) => ({ ...x })), columns: cols };
}

// ============================================================ SELECT

function execSelect(ctx, st) {
  let source = { rows: [{}], columns: [] };
  if (st.from) source = relationRows(ctx, st.from);
  let rows = source.rows;
  const allCols = source.columns ?? (rows[0] ? Object.keys(rows[0]) : []);
  if (st.where) rows = rows.filter((r) => truthy(evalExpr(ctx, st.where, r)));

  // 展開 *
  const outCols = [];
  for (const c of st.cols) {
    if (c.e.k === 'star') {
      if (!st.from) throw new SqlError('SELECT * with no tables specified is not valid');
      for (const name of allCols) outCols.push({ e: { k: 'col', name }, alias: null });
    } else outCols.push(c);
  }
  const names = outCols.map((c) => c.alias ?? colNameOf(c.e));
  const aggregating = st.groupBy.length > 0 || outCols.some((c) => hasAgg(c.e)) || (st.having && hasAgg(st.having));

  let results;
  if (aggregating) {
    // 檢查非彙總欄位必須在 GROUP BY 內
    const groupNames = st.groupBy.map((g0) => {
      const g = g0.k === 'lit' && typeof g0.v === 'number' && outCols[g0.v - 1] ? outCols[g0.v - 1].e : g0;
      return g.k === 'col' ? g.name : JSON.stringify(g);
    });
    const checkCols = (e) => {
      if (!e || typeof e !== 'object') return;
      if (e.k === 'fn' && AGGS.has(e.name)) return;
      if (e.k === 'col' && !groupNames.includes(e.name) && !groupNames.includes(JSON.stringify(e))) {
        const alias = outCols.find((oc) => oc.alias === e.name);
        if (!alias) throw new SqlError(`column "${st.from?.alias ?? st.from?.name}.${e.name}" must appear in the GROUP BY clause or be used in an aggregate function`);
      }
      for (const k of ['l', 'r', 'e', 'pat', 'lo', 'hi']) checkCols(e[k]);
      (e.args || []).forEach(checkCols);
    };
    outCols.forEach((c) => { if (!groupNames.includes(JSON.stringify(c.e))) checkCols(c.e); });
    const groups = new Map();
    if (st.groupBy.length === 0) groups.set('all', rows);
    else {
      for (const r of rows) {
        const key = JSON.stringify(st.groupBy.map((g) => {
          if (g.k === 'lit' && typeof g.v === 'number') return String(evalExpr(ctx, outCols[g.v - 1].e, r));
          const al = g.k === 'col' && !(g.name in r) ? outCols.find((oc) => oc.alias === g.name) : null;
          return String(evalExpr(ctx, al ? al.e : g, r));
        }));
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(r);
      }
    }
    results = [];
    for (const g of groups.values()) {
      const rep = g[0] ?? Object.fromEntries(allCols.map((c) => [c, null]));
      if (st.having && !truthy(evalExpr(ctx, st.having, rep, g))) continue;
      results.push({ src: rep, group: g, out: outCols.map((c) => evalExpr(ctx, c.e, rep, g)) });
    }
  } else {
    results = rows.map((r) => ({ src: r, group: null, out: outCols.map((c) => evalExpr(ctx, c.e, r)) }));
  }
  if (st.distinct) {
    const seen = new Set();
    results = results.filter((r) => { const k = JSON.stringify(r.out.map(String)); if (seen.has(k)) return false; seen.add(k); return true; });
  }
  if (st.orderBy.length) {
    const keyOf = (res, ob) => {
      if (ob.e.k === 'lit' && typeof ob.e.v === 'number') return res.out[ob.e.v - 1];
      if (ob.e.k === 'col') {
        const aliasIdx = outCols.findIndex((oc) => oc.alias === ob.e.name);
        if (aliasIdx >= 0) return res.out[aliasIdx];
        const inSrc = res.src && ob.e.name in res.src;
        const idx = names.indexOf(ob.e.name);
        if (!inSrc && idx >= 0) return res.out[idx];
      }
      return evalExpr(ctx, ob.e, res.src, res.group);
    };
    results.sort((a, b) => {
      for (const ob of st.orderBy) {
        const x = keyOf(a, ob);
        const y = keyOf(b, ob);
        if (x === null && y === null) continue;
        if (x === null) return ob.desc ? -1 : 1;
        if (y === null) return ob.desc ? 1 : -1;
        const c = cmp(x, y);
        if (c !== 0) return ob.desc ? -c : c;
      }
      return 0;
    });
  }
  if (st.offset) results = results.slice(st.offset);
  if (st.limit !== null && st.limit !== undefined) results = results.slice(0, st.limit);
  const outRows = results.map((r) => r.out);
  const columns = names.map((n, i) => ({ name: n, align: outRows.some((r) => typeof r[i] === 'number') ? 'right' : 'left' }));
  if (source.sample && !aggregating) {
    ctx.simNotes.push(`[模擬器] ${source.sample.name} 為大量資料模擬表（實際約 ${source.sample.rowCount.toLocaleString()} 筆），此處僅顯示樣本資料。正式環境請務必加 WHERE / LIMIT，避免一次撈出百萬筆資料拖垮連線與網路。`);
  }
  if (source.sample && aggregating) {
    // count(*) 等彙總：以實際筆數回報
    outCols.forEach((c, i) => {
      if (c.e.k === 'fn' && c.e.name === 'count' && st.groupBy.length === 0 && !st.where) outRows.forEach((r) => { r[i] = source.sample.rowCount; });
    });
    if (st.where || st.groupBy.length) ctx.simNotes.push('[模擬器] 大量資料模擬表的 WHERE / GROUP BY 彙總僅以樣本資料計算。');
    if (!st.where && !st.groupBy.length && outCols.some((c) => c.e.k === 'fn' && c.e.name === 'count')) {
      ctx.simNotes.push(`[模擬器] 實務提醒：在 ${source.sample.rowCount.toLocaleString()} 筆的資料表上執行 count(*) 需要掃描整張表（PostgreSQL 沒有像 MSSQL 那樣直接維護精確筆數），正式環境估算筆數可改查 pg_class.reltuples 或 pg_stat_user_tables.n_live_tup。`);
      ctx.info.fullScan = source.sample.name;
    }
  }
  return { kind: 'rows', columns, rows: outRows };
}

// ============================================================ SET / SHOW

function execSet(ctx, st) {
  const p = getParam(st.name);
  if (!p) {
    if (st.name.includes('.')) { ctx.sess.gucs[st.name.toLowerCase()] = st.value; return { kind: 'tag', tag: 'SET' }; }
    throw new SqlError(`unrecognized configuration parameter "${st.name}"`);
  }
  if (p.context === 'internal') throw new SqlError(`parameter "${p.name}" cannot be changed`);
  if (p.context === 'postmaster') throw new SqlError(`parameter "${p.name}" cannot be changed without restarting the server`);
  if (p.context === 'sighup') throw new SqlError(`parameter "${p.name}" cannot be changed now`);
  if (p.context === 'superuser-backend' || p.context === 'backend') throw new SqlError(`parameter "${p.name}" cannot be set after connection start`);
  if (p.context === 'superuser' && !isSuper(ctx)) throw new SqlError(`permission denied to set parameter "${p.name}"`);
  const pv = parseValue(p, st.value);
  if (pv.error) throw new SqlError(pv.error, { hint: pv.hint });
  ctx.sess.gucs[p.name.toLowerCase()] = pv.value;
  ctx.info.set = p.name;
  return { kind: 'tag', tag: 'SET' };
}

function execShow(ctx, st) {
  if (st.all) {
    const rows = settingRows(ctx).map((r) => {
      const p = getParam(r.name);
      let v;
      try { v = showGuc(ctx, r.name); } catch { v = '<insufficient privilege>'; }
      return [r.name, v, p.short_desc];
    });
    ctx.info.showAll = true;
    return { kind: 'rows', columns: [{ name: 'name' }, { name: 'setting' }, { name: 'description' }], rows };
  }
  const v = showGuc(ctx, st.name);
  const p = getParam(st.name);
  ctx.info.show = p ? p.name : st.name.toLowerCase();
  return { kind: 'rows', columns: [{ name: p ? p.name.toLowerCase() : st.name.toLowerCase() }], rows: [[v]] };
}

// ============================================================ DDL

function newOid(ctx) { return ctx.cat.nextOid++; }
const dataDirOf = (s) => profileOf(s).dataDir;

function applyRoleOpts(ctx, r, opts, name) {
  for (const k of ['super', 'createdb', 'createrole', 'inherit', 'login', 'replication', 'bypassrls']) if (opts[k] !== undefined) r[k] = opts[k];
  if (opts.connlimit !== undefined) r.connlimit = opts.connlimit;
  if (opts.password !== undefined) r.password = opts.password;
  if (opts.validUntil !== undefined) r.validUntil = opts.validUntil;
  if (opts.inRole) for (const g of opts.inRole) { if (!ctx.cat.roles[g]) throw new SqlError(`role "${g}" does not exist`); if (!r.memberOf.includes(g)) r.memberOf.push(g); }
  if (opts.members) for (const m of opts.members) { const mr = ctx.cat.roles[m]; if (!mr) throw new SqlError(`role "${m}" does not exist`); if (!mr.memberOf.includes(name)) mr.memberOf.push(name); }
}

function checkRoleAdmin(ctx, opts, verb) {
  const me = role(ctx);
  if (me.super) return;
  if (!me.createrole) throw new SqlError(`permission denied to ${verb} role`, { detail: `Only roles with the CREATEROLE attribute may ${verb} roles.` });
  if (opts.super) throw new SqlError(`permission denied to ${verb} role`, { detail: 'Only roles with the SUPERUSER attribute may create roles with the SUPERUSER attribute.' });
  if (opts.replication || opts.bypassrls) throw new SqlError(`permission denied to ${verb} role`, { detail: 'Only roles with the REPLICATION / BYPASSRLS attribute may grant it.' });
}

function execCreateRole(ctx, st) {
  if (ctx.cat.roles[st.name]) throw new SqlError(`role "${st.name}" already exists`);
  if (st.name.startsWith('pg_')) throw new SqlError(`role name "${st.name}" is reserved`, { detail: 'Role names starting with "pg_" are reserved.' });
  if (['public', 'none'].includes(st.name)) throw new SqlError(`role name "${st.name}" is reserved`);
  checkRoleAdmin(ctx, st.opts, 'create');
  const r = { ...deepClone(ROLE_ATTR_DEFAULT), oid: newOid(ctx), memberOf: [] };
  ctx.cat.roles[st.name] = r;
  applyRoleOpts(ctx, r, st.opts, st.name);
  if (st.opts.password && !r.login) ctx.simNotes.push('[模擬器] 提醒：這個角色是 NOLOGIN，設定密碼也無法登入。若是應用程式帳號請加上 LOGIN（或改用 CREATE USER）。');
  ctx.info.objects.push({ kind: 'role', name: st.name });
  return { kind: 'tag', tag: 'CREATE ROLE' };
}

function execAlterRole(ctx, st) {
  const r = ctx.cat.roles[st.name];
  if (!r) throw new SqlError(`role "${st.name}" does not exist`);
  if (st.renameTo) {
    if (st.name === ctx.sess.sessionUser) throw new SqlError('session user cannot be renamed');
    if (ctx.cat.roles[st.renameTo]) throw new SqlError(`role "${st.renameTo}" already exists`);
    if (!isSuper(ctx) && !role(ctx).createrole) throw new SqlError('permission denied to rename role');
    ctx.cat.roles[st.renameTo] = r;
    delete ctx.cat.roles[st.name];
    for (const x of Object.values(ctx.cat.roles)) x.memberOf = x.memberOf.map((m) => (m === st.name ? st.renameTo : m));
    if (r.password) ctx.notices.push('NOTICE:  MD5 password cleared because of role rename');
    return { kind: 'tag', tag: 'ALTER ROLE' };
  }
  const selfPwOnly = st.name === ctx.sess.currentRole && Object.keys(st.opts).every((k) => k === 'password');
  if (!selfPwOnly) {
    checkRoleAdmin(ctx, st.opts, 'alter');
    if (r.super && !isSuper(ctx)) throw new SqlError('permission denied to alter role', { detail: 'Only roles with the SUPERUSER attribute may alter roles with the SUPERUSER attribute.' });
  }
  applyRoleOpts(ctx, r, st.opts, st.name);
  ctx.info.objects.push({ kind: 'role', name: st.name, altered: Object.keys(st.opts) });
  return { kind: 'tag', tag: 'ALTER ROLE' };
}

function roleDependencies(ctx, name) {
  const deps = [];
  const other = {};
  for (const [dn, d] of Object.entries(ctx.cat.databases)) {
    if (d.owner === name) deps.push(`owner of database ${dn}`);
    if (d.acl && d.acl[name]) deps.push(`privileges for database ${dn}`);
    for (const [sn, sch] of Object.entries(d.schemas)) {
      const inCur = dn === ctx.sess.db;
      const add = (txt) => { if (inCur) deps.push(txt); else other[dn] = (other[dn] || 0) + 1; };
      if (sch.owner === name) add(`owner of schema ${sn}`);
      if (sch.acl && sch.acl[name]) add(`privileges for schema ${sn}`);
      for (const t of Object.values(sch.tables)) {
        if (t.owner === name) add(`owner of table ${sn === 'public' ? '' : sn + '.'}${t.name}`);
        if (t.acl && t.acl[name]) add(`privileges for table ${sn === 'public' ? '' : sn + '.'}${t.name}`);
      }
    }
  }
  for (const [tn, t] of Object.entries(ctx.cat.tablespaces)) {
    if (t.owner === name) deps.push(`owner of tablespace ${tn}`);
    if (t.acl && t.acl[name]) deps.push(`privileges for tablespace ${tn}`);
  }
  for (const [dn, n] of Object.entries(other)) deps.push(`${n} object${n > 1 ? 's' : ''} in database ${dn}`);
  return deps;
}

function execDropRole(ctx, name, ifExists) {
  const r = ctx.cat.roles[name];
  if (!r) {
    if (ifExists) { ctx.notices.push(`NOTICE:  role "${name}" does not exist, skipping`); return; }
    throw new SqlError(`role "${name}" does not exist`);
  }
  if (name === ctx.sess.currentRole) throw new SqlError('current user cannot be dropped');
  if (name === ctx.sess.sessionUser) throw new SqlError('session user cannot be dropped');
  if (name.startsWith('pg_') || name === 'postgres' && r.oid === 10) throw new SqlError(`cannot drop role ${name} because it is required by the database system`);
  if (!isSuper(ctx) && !role(ctx).createrole) throw new SqlError('permission denied to drop role', { detail: 'Only roles with the CREATEROLE attribute and the ADMIN option on the target roles may drop roles.' });
  const deps = roleDependencies(ctx, name);
  if (deps.length) throw new SqlError(`role "${name}" cannot be dropped because some objects depend on it`, { detail: deps.join('\n') });
  delete ctx.cat.roles[name];
  for (const x of Object.values(ctx.cat.roles)) x.memberOf = x.memberOf.filter((m) => m !== name);
  ctx.info.objects.push({ kind: 'role', name, dropped: true });
}

function execCreateDatabase(ctx, st) {
  stmtNeedsNoTx(ctx, 'CREATE DATABASE');
  const me = role(ctx);
  if (!me.super && !me.createdb) throw new SqlError('permission denied to create database');
  if (ctx.cat.databases[st.name]) throw new SqlError(`database "${st.name}" already exists`);
  const tpl = st.opts.template ?? 'template1';
  const src = ctx.cat.databases[tpl];
  if (!src) throw new SqlError(`template database "${tpl}" does not exist`);
  if (!src.isTemplate && !me.super && src.owner !== ctx.sess.currentRole) throw new SqlError(`permission denied to copy database "${tpl}"`);
  const users = ctx.server.connections.filter((c) => c.db === tpl && c.pid !== ctx.sess.pid);
  if (users.length) throw new SqlError(`source database "${tpl}" is being accessed by other users`, { detail: `There ${users.length === 1 ? 'is 1 other session' : `are ${users.length} other sessions`} using the database.` });
  let owner = ctx.sess.currentRole;
  if (st.opts.owner && st.opts.owner !== 'default') {
    owner = st.opts.owner;
    if (!ctx.cat.roles[owner]) throw new SqlError(`role "${owner}" does not exist`);
    if (!me.super && !isMember(ctx.cat, ctx.sess.currentRole, owner)) throw new SqlError(`must be able to SET ROLE "${owner}"`);
  }
  const ts = st.opts.tablespace && st.opts.tablespace !== 'default' ? st.opts.tablespace : 'pg_default';
  if (!ctx.cat.tablespaces[ts]) throw new SqlError(`tablespace "${ts}" does not exist`);
  if (st.opts.encoding && !/^utf-?8$/i.test(st.opts.encoding)) throw new Unsupported(`ENCODING ${st.opts.encoding}（模擬器僅支援 UTF8）`);
  const db = deepClone(src);
  db.oid = newOid(ctx);
  db.owner = owner;
  db.isTemplate = false;
  db.allowConn = true;
  db.acl = null;
  db.tablespace = ts;
  db.connlimit = st.opts.connlimit ?? -1;
  ctx.cat.databases[st.name] = db;
  const s = ctx.server;
  const fs = vfsOf(ctx.world, s);
  const p = profileOf(s);
  const sep = s.os === 'linux' ? '/' : '\\';
  fs.put(`${p.dataDir}${sep}base${sep}${db.oid}`, { type: 'dir', owner: s.os === 'linux' ? 'postgres' : 'NT AUTHORITY\\NETWORK SERVICE', group: s.os === 'linux' ? 'postgres' : '', mode: 0o700 });
  s.stats.walBytes += 7.5 * 2 ** 20;
  ctx.info.objects.push({ kind: 'database', name: st.name, owner, tablespace: ts });
  return { kind: 'tag', tag: 'CREATE DATABASE' };
}

function execDropDatabase(ctx, name, ifExists, force) {
  stmtNeedsNoTx(ctx, 'DROP DATABASE');
  const db = ctx.cat.databases[name];
  if (!db) {
    if (ifExists) { ctx.notices.push(`NOTICE:  database "${name}" does not exist, skipping`); return; }
    throw new SqlError(`database "${name}" does not exist`);
  }
  if (!isSuper(ctx) && !isMember(ctx.cat, ctx.sess.currentRole, db.owner)) throw new SqlError(`must be owner of database ${name}`);
  if (db.isTemplate) throw new SqlError('cannot drop a template database');
  if (name === ctx.sess.db) throw new SqlError('cannot drop the currently open database');
  const others = ctx.server.connections.filter((c) => c.db === name);
  if (others.length && !force) {
    throw new SqlError(`database "${name}" is being accessed by other users`, { detail: `There ${others.length === 1 ? 'is 1 other session' : `are ${others.length} other sessions`} using the database.` });
  }
  for (const c of others) {
    log(ctx.world, ctx.server, 'FATAL:  terminating connection due to administrator command', c.pid);
    closeConnection(ctx.world, ctx.server, c.pid);
    if (c.player) ctx.server.terminatedPids = [...(ctx.server.terminatedPids || []), c.pid];
  }
  delete ctx.cat.databases[name];
  const s = ctx.server;
  const p = profileOf(s);
  const sep = s.os === 'linux' ? '/' : '\\';
  vfsOf(ctx.world, s).remove(`${p.dataDir}${sep}base${sep}${db.oid}`);
  ctx.info.objects.push({ kind: 'database', name, dropped: true, hadConnections: others.length });
}

function execCreateSchema(ctx, st) {
  const db = requireDb(ctx);
  if (db.schemas[st.name]) {
    if (st.ifNotExists) { ctx.notices.push(`NOTICE:  schema "${st.name}" already exists, skipping`); return { kind: 'tag', tag: 'CREATE SCHEMA' }; }
    throw new SqlError(`schema "${st.name}" already exists`);
  }
  if (st.name.startsWith('pg_')) throw new SqlError(`unacceptable schema name "${st.name}"`, { detail: 'The prefix "pg_" is reserved for system schemas.' });
  if (!hasDbPriv(ctx.cat, ctx.sess.db, ctx.sess.currentRole, 'C')) throw new SqlError(`permission denied for database ${ctx.sess.db}`);
  const owner = st.auth ?? ctx.sess.currentRole;
  if (!ctx.cat.roles[owner]) throw new SqlError(`role "${owner}" does not exist`);
  if (st.auth && !isSuper(ctx) && !isMember(ctx.cat, ctx.sess.currentRole, owner)) throw new SqlError(`must be able to SET ROLE "${owner}"`);
  db.schemas[st.name] = { oid: newOid(ctx), owner, acl: null, tables: {} };
  ctx.info.objects.push({ kind: 'schema', name: st.name, db: ctx.sess.db, owner });
  return { kind: 'tag', tag: 'CREATE SCHEMA' };
}

function execDropSchema(ctx, name, ifExists, cascade) {
  const db = requireDb(ctx);
  const sch = db.schemas[name];
  if (!sch) {
    if (ifExists) { ctx.notices.push(`NOTICE:  schema "${name}" does not exist, skipping`); return; }
    throw new SqlError(`schema "${name}" does not exist`);
  }
  const owner = sch.owner === 'pg_database_owner' ? db.owner : sch.owner;
  if (!isSuper(ctx) && !isMember(ctx.cat, ctx.sess.currentRole, owner)) throw new SqlError(`must be owner of schema ${name}`);
  const tables = Object.keys(sch.tables);
  if (tables.length && !cascade) {
    throw new SqlError(`cannot drop schema ${name} because other objects depend on it`, { detail: tables.map((t) => `table ${name}.${t} depends on schema ${name}`).join('\n'), hint: 'Use DROP ... CASCADE to drop the dependent objects too.' });
  }
  if (tables.length) ctx.notices.push(`NOTICE:  drop cascades to ${tables.length} other object${tables.length > 1 ? 's' : ''}\nDETAIL:  ${tables.map((t) => `drop cascades to table ${name}.${t}`).join('\n')}`);
  delete db.schemas[name];
  ctx.info.objects.push({ kind: 'schema', name, dropped: true });
}

function execCreateTable(ctx, st) {
  if (st.temp) throw new Unsupported('TEMP TABLE（將於第八章 TempDB 對照模組開放）');
  const r = resolveTable(ctx, st, { forCreate: true });
  if (r.table) {
    if (st.ifNotExists) { ctx.notices.push(`NOTICE:  relation "${st.name}" already exists, skipping`); return { kind: 'tag', tag: 'CREATE TABLE' }; }
    throw new SqlError(`relation "${st.name}" already exists`);
  }
  if (!hasSchemaPriv(ctx.cat, ctx.sess.db, r.schemaName, ctx.sess.currentRole, 'C')) throw new SqlError(`permission denied for schema ${r.schemaName}`);
  if (st.tablespace) {
    const ts = ctx.cat.tablespaces[st.tablespace];
    if (!ts) throw new SqlError(`tablespace "${st.tablespace}" does not exist`);
    if (!isSuper(ctx) && ts.owner !== ctx.sess.currentRole && !(ts.acl?.[ctx.sess.currentRole] || []).includes('C')) throw new SqlError(`permission denied for tablespace ${st.tablespace}`);
  }
  const names = new Set();
  for (const c of st.cols) { if (names.has(c.name)) throw new SqlError(`column "${c.name}" specified more than once`); names.add(c.name); }
  const indexes = [];
  if (st.cols.some((c) => c.pk) || st.constraints.some((x) => /^primary/i.test(x))) indexes.push(`${st.name}_pkey`);
  st.cols.filter((c) => c.unique).forEach((c) => indexes.push(`${st.name}_${c.name}_key`));
  r.sch.tables[st.name] = { name: st.name, oid: newOid(ctx), owner: ctx.sess.currentRole, columns: st.cols, rows: [], tablespace: st.tablespace, acl: null, indexes, serial: {} };
  ctx.server.stats.walBytes += 64 * 1024;
  ctx.info.objects.push({ kind: 'table', name: st.name, schema: r.schemaName, db: ctx.sess.db, tablespace: st.tablespace });
  return { kind: 'tag', tag: 'CREATE TABLE' };
}

function execDropTable(ctx, q, ifExists, cascade) {
  const r = resolveTable(ctx, q);
  if (!r.table) {
    if (ifExists) { ctx.notices.push(`NOTICE:  table "${q.name}" does not exist, skipping`); return; }
    throw new SqlError(`table "${q.name}" does not exist`);
  }
  if (!isSuper(ctx) && !isMember(ctx.cat, ctx.sess.currentRole, r.table.owner)) throw new SqlError(`must be owner of table ${q.name}`);
  void cascade;
  delete r.sch.tables[q.name];
  ctx.info.objects.push({ kind: 'table', name: q.name, schema: r.schemaName, dropped: true, rows: tableRowCount(r.table) });
}

function execCreateTablespace(ctx, st) {
  stmtNeedsNoTx(ctx, 'CREATE TABLESPACE');
  if (!isSuper(ctx)) throw new SqlError(`permission denied to create tablespace "${st.name}"`, { hint: 'Must be superuser to create a tablespace.' });
  if (ctx.cat.tablespaces[st.name]) throw new SqlError(`tablespace "${st.name}" already exists`);
  if (st.name.startsWith('pg_')) throw new SqlError(`unacceptable tablespace name "${st.name}"`, { detail: 'The prefix "pg_" is reserved for system tablespaces.' });
  const s = ctx.server;
  const fs = vfsOf(ctx.world, s);
  const loc = st.location;
  const win = s.os === 'windows';
  const isAbs = win ? /^[A-Za-z]:[\\/]/.test(loc) : loc.startsWith('/');
  if (!isAbs) throw new SqlError('tablespace location must be an absolute path');
  const path = fs.resolve(loc);
  const node = fs.get(path);
  if (!node) throw new SqlError(`directory "${loc}" does not exist`, { hint: 'Create this directory for the tablespace before restarting the server.'.replace('before restarting the server', 'first') });
  if (node.type !== 'dir') throw new SqlError(`"${loc}" exists but is not a directory`);
  const dataDir = profileOf(s).dataDir;
  if (fs.key(path).startsWith(fs.key(dataDir))) ctx.notices.push('WARNING:  tablespace location should not be inside the data directory');
  if (!win && node.owner !== 'postgres') throw new SqlError(`could not set permissions on directory "${loc}": Operation not permitted`);
  if (win && !node.pgWritable && !fs.key(path).startsWith(fs.key(dataDirOf(s)))) {
    throw new SqlError(`could not set permissions on directory "${loc.replace(/\\/g, '/')}": Permission denied`);
  }
  if (!win && !hasPerm(node, { name: 'postgres', groups: ['postgres'] }, 'w')) throw new SqlError(`could not set permissions on directory "${loc}": Permission denied`);
  const verDir = `${path}${win ? '\\' : '/'}PG_17_202406281`;
  if (fs.get(verDir)) throw new SqlError(`directory "${verDir}" already in use as a tablespace`);
  const owner = st.owner ?? ctx.sess.currentRole;
  if (!ctx.cat.roles[owner]) throw new SqlError(`role "${owner}" does not exist`);
  const oid = newOid(ctx);
  if (!win) node.mode = 0o700;
  fs.put(verDir, { type: 'dir', owner: win ? 'NT AUTHORITY\\NETWORK SERVICE' : 'postgres', group: win ? '' : 'postgres', mode: 0o700 });
  fs.put(`${dataDir}${win ? '\\' : '/'}pg_tblspc${win ? '\\' : '/'}${oid}`, { type: 'link', owner: win ? 'NT AUTHORITY\\NETWORK SERVICE' : 'postgres', group: win ? '' : 'postgres', mode: 0o777, target: path });
  ctx.cat.tablespaces[st.name] = { oid, owner, location: path, acl: null };
  ctx.info.objects.push({ kind: 'tablespace', name: st.name, location: path });
  return { kind: 'tag', tag: 'CREATE TABLESPACE' };
}

function execDropTablespace(ctx, name, ifExists) {
  stmtNeedsNoTx(ctx, 'DROP TABLESPACE');
  const ts = ctx.cat.tablespaces[name];
  if (!ts) {
    if (ifExists) { ctx.notices.push(`NOTICE:  tablespace "${name}" does not exist, skipping`); return; }
    throw new SqlError(`tablespace "${name}" does not exist`);
  }
  if (['pg_default', 'pg_global'].includes(name)) throw new SqlError(`cannot drop tablespace ${name} because it is required by the database system`);
  if (!isSuper(ctx) && ts.owner !== ctx.sess.currentRole) throw new SqlError(`must be owner of tablespace ${name}`);
  for (const d of Object.values(ctx.cat.databases)) {
    if (d.tablespace === name) throw new SqlError(`tablespace "${name}" is not empty`);
    for (const sc of Object.values(d.schemas)) for (const t of Object.values(sc.tables)) if (t.tablespace === name) throw new SqlError(`tablespace "${name}" is not empty`);
  }
  delete ctx.cat.tablespaces[name];
  const fs = vfsOf(ctx.world, ctx.server);
  const win = ctx.server.os === 'windows';
  fs.remove(`${ts.location}${win ? '\\' : '/'}PG_17_202406281`);
  fs.remove(`${profileOf(ctx.server).dataDir}${win ? '\\' : '/'}pg_tblspc${win ? '\\' : '/'}${ts.oid}`);
  ctx.info.objects.push({ kind: 'tablespace', name, dropped: true });
}

// ============================================================ GRANT / REVOKE

const APPLICABLE = {
  table: ['r', 'a', 'w', 'd', 'D', 'x', 't', 'm'],
  all_tables: ['r', 'a', 'w', 'd', 'D', 'x', 't', 'm'],
  database: ['C', 'T', 'c'],
  schema: ['U', 'C'],
  tablespace: ['C'],
};
const OBJ_WORD = { table: 'relation', all_tables: 'relation', database: 'database', schema: 'schema', tablespace: 'tablespace' };

function resolveGrantees(ctx, list) {
  return list.map((g) => {
    if (g === 'PUBLIC') return 'PUBLIC';
    if (typeof g === 'object') return g.special === 'session_user' ? ctx.sess.sessionUser : ctx.sess.currentRole;
    if (!ctx.cat.roles[g]) throw new SqlError(`role "${g}" does not exist`);
    return g;
  });
}

function modifyAcl(getAcl, setAcl, letters, grantees, grant) {
  const acl = deepClone(getAcl());
  for (const g of grantees) {
    const cur = new Set(acl[g] || []);
    for (const l of letters) { if (grant) cur.add(l); else cur.delete(l); }
    if (cur.size) acl[g] = [...cur]; else delete acl[g];
  }
  setAcl(acl);
}

function execGrant(ctx, st) {
  const grant = st.type === 'grant';
  const grantees = resolveGrantees(ctx, st.grantees);
  const applicable = APPLICABLE[st.objType];
  let letters;
  if (st.privs[0] === 'ALL') letters = applicable;
  else {
    letters = st.privs.map((p) => PRIV_LETTER[p]);
    const bad = st.privs.find((p) => !applicable.includes(PRIV_LETTER[p]));
    if (bad) throw new SqlError(`invalid privilege type ${bad.toUpperCase()} for ${OBJ_WORD[st.objType]}`);
  }
  const me = ctx.sess.currentRole;
  const ownerCheck = (owner, kindWord, name) => {
    if (isSuper(ctx) || isMember(ctx.cat, me, owner)) return;
    throw new SqlError(`permission denied for ${kindWord} ${name}`);
  };
  const touched = [];
  if (st.objType === 'database') {
    for (const n of st.objects) {
      const d = ctx.cat.databases[n];
      if (!d) throw new SqlError(`database "${n}" does not exist`);
      ownerCheck(d.owner, 'database', n);
      modifyAcl(() => dbAcl(d), (a) => { d.acl = a; }, letters, grantees, grant);
      touched.push({ kind: 'database', name: n });
    }
  } else if (st.objType === 'schema') {
    const db = requireDb(ctx);
    for (const n of st.objects) {
      const sch = db.schemas[n];
      if (!sch) throw new SqlError(`schema "${n}" does not exist`);
      ownerCheck(sch.owner === 'pg_database_owner' ? db.owner : sch.owner, 'schema', n);
      modifyAcl(() => schemaAcl(ctx.sess.db, sch, n), (a) => { sch.acl = a; }, letters, grantees, grant);
      touched.push({ kind: 'schema', name: n, db: ctx.sess.db });
    }
  } else if (st.objType === 'tablespace') {
    for (const n of st.objects) {
      const t = ctx.cat.tablespaces[n];
      if (!t) throw new SqlError(`tablespace "${n}" does not exist`);
      ownerCheck(t.owner, 'tablespace', n);
      modifyAcl(() => t.acl ?? { [t.owner]: ['C'] }, (a) => { t.acl = a; }, letters, grantees, grant);
      touched.push({ kind: 'tablespace', name: n });
    }
  } else {
    const db = requireDb(ctx);
    let tables = [];
    if (st.objType === 'all_tables') {
      for (const sn of st.objects) {
        const sch = db.schemas[sn];
        if (!sch) throw new SqlError(`schema "${sn}" does not exist`);
        tables.push(...Object.values(sch.tables).map((t) => ({ t, sn })));
      }
      if (!tables.length) ctx.simNotes.push('[模擬器] 提醒：此 schema 目前沒有任何資料表，ALL TABLES IN SCHEMA 只對「現有」資料表生效；未來新建的資料表需要另外 GRANT 或設定 ALTER DEFAULT PRIVILEGES。');
    } else {
      for (const q of st.objects) {
        const r = resolveTable(ctx, q);
        if (!r.table) throw relationNotFound(q);
        tables.push({ t: r.table, sn: r.schemaName });
      }
    }
    for (const { t, sn } of tables) {
      ownerCheck(t.owner, 'table', t.name);
      modifyAcl(() => tableAcl(t), (a) => { t.acl = a; }, letters, grantees, grant);
      touched.push({ kind: 'table', name: t.name, schema: sn, db: ctx.sess.db });
    }
  }
  ctx.info.grant = { grant, letters, grantees, objType: st.objType, objects: touched };
  return { kind: 'tag', tag: grant ? 'GRANT' : 'REVOKE' };
}

function execGrantRole(ctx, st) {
  const grant = st.type === 'grant_role';
  const me = role(ctx);
  for (const r of st.roles) {
    if (!ctx.cat.roles[r]) throw new SqlError(`role "${r}" does not exist`);
    if (!me.super && (!me.createrole || ctx.cat.roles[r].super)) throw new SqlError(`permission denied to ${grant ? 'grant' : 'revoke'} role "${r}"`, { detail: `Only roles with the ADMIN option on role "${r}" may ${grant ? 'grant' : 'revoke'} this role.` });
  }
  const grantees = resolveGrantees(ctx, st.grantees);
  for (const r of st.roles) {
    for (const g of grantees) {
      if (g === 'PUBLIC') throw new SqlError('role "public" does not exist');
      const gr = ctx.cat.roles[g];
      if (grant) {
        if (g === r || isMember(ctx.cat, r, g)) throw new SqlError(`role "${r}" is a member of role "${g}"`);
        if (gr.memberOf.includes(r)) { ctx.notices.push(`NOTICE:  role "${g}" has already been granted membership in role "${r}" by role "${ctx.sess.currentRole}"`); continue; }
        gr.memberOf.push(r);
      } else {
        if (!gr.memberOf.includes(r)) { ctx.notices.push(`WARNING:  role "${g}" has not been granted membership in role "${r}" by role "${ctx.sess.currentRole}"`); continue; }
        gr.memberOf = gr.memberOf.filter((m) => m !== r);
      }
    }
  }
  ctx.info.grantRole = { grant, roles: st.roles, grantees };
  return { kind: 'tag', tag: grant ? 'GRANT ROLE' : 'REVOKE ROLE' };
}

// ============================================================ DML（玩家自建資料表）

function coerce(col, v, tname) {
  if (v === null) return null;
  const t = col.type;
  if (/^(int|integer|bigint|smallint|serial|bigserial|int4|int8|int2)/.test(t)) {
    const n = Number(v);
    if (typeof v === 'boolean' || !Number.isFinite(n) || !Number.isInteger(n)) throw new SqlError(`invalid input syntax for type ${/big/.test(t) ? 'bigint' : 'integer'}: "${v}"`);
    return n;
  }
  if (/^(numeric|decimal|real|double|float)/.test(t)) {
    const n = Number(v);
    if (!Number.isFinite(n)) throw new SqlError(`invalid input syntax for type numeric: "${v}"`);
    return n;
  }
  if (/^bool/.test(t)) {
    if (typeof v === 'boolean') return v;
    if (/^(t|true|yes|on|1)$/i.test(String(v))) return true;
    if (/^(f|false|no|off|0)$/i.test(String(v))) return false;
    throw new SqlError(`invalid input syntax for type boolean: "${v}"`);
  }
  if (/^varchar\((\d+)\)|^character varying\((\d+)\)/.test(t)) {
    const m = t.match(/\((\d+)\)/);
    if (String(v).length > Number(m[1])) throw new SqlError(`value too long for type character varying(${m[1]})`);
  }
  void tname;
  return v instanceof Ts ? String(v) : typeof v === 'object' ? String(v) : v;
}

function nonSampleTable(ctx, q, letter) {
  const r = resolveTable(ctx, q);
  if (!r.table) throw relationNotFound(q);
  checkTableAccess(ctx, r.schemaName, r.table, letter);
  if (r.table.sample) throw new Unsupported(`對大量資料模擬表 ${r.table.name} 執行資料異動（批次更新與 Lock 評估將於第四、五章開放）`);
  return r;
}

function execInsert(ctx, st) {
  const r = nonSampleTable(ctx, st, 'a');
  const t = r.table;
  const cols = st.cols ?? t.columns.map((c) => c.name);
  for (const c of cols) if (!t.columns.find((x) => x.name === c)) throw new SqlError(`column "${c}" of relation "${t.name}" does not exist`);
  const newRows = [];
  for (const vals of st.rows) {
    if (vals.length > cols.length) throw new SqlError('INSERT has more expressions than target columns');
    const row = {};
    for (const col of t.columns) {
      const idx = cols.indexOf(col.name);
      let v = idx >= 0 && idx < vals.length ? evalExpr(ctx, vals[idx], {}) : undefined;
      if (v === undefined) {
        if (/serial/.test(col.type) || /nextval|identity/i.test(col.def ?? '') || /generated/.test(col.type)) {
          t.serial = t.serial || {};
          v = t.serial[col.name] = (t.serial[col.name] || 0) + 1;
        } else if (col.def !== null && col.def !== undefined) {
          v = /^now\(\)|current_timestamp$/i.test(col.def) ? String(new Ts(ctx.world.now)) : col.def.replace(/^'(.*)'$/, '$1');
        } else v = null;
      }
      row[col.name] = coerce(col, v, t.name);
    }
    for (const col of t.columns) {
      if (col.notnull && row[col.name] === null) {
        throw new SqlError(`null value in column "${col.name}" of relation "${t.name}" violates not-null constraint`, { detail: `Failing row contains (${t.columns.map((c) => (row[c.name] === null ? 'null' : row[c.name])).join(', ')}).` });
      }
      if (col.pk || col.unique) {
        const dup = [...t.rows, ...newRows].find((x) => x[col.name] === row[col.name]);
        if (dup) throw new SqlError(`duplicate key value violates unique constraint "${t.name}_${col.pk ? 'pkey' : col.name + '_key'}"`, { detail: `Key (${col.name})=(${row[col.name]}) already exists.` });
      }
    }
    newRows.push(row);
  }
  t.rows.push(...newRows);
  ctx.server.stats.walBytes += newRows.length * 200;
  ctx.info.dml = { op: 'insert', table: t.name, schema: r.schemaName, rows: newRows.length };
  return { kind: 'tag', tag: `INSERT 0 ${newRows.length}` };
}

function execUpdate(ctx, st) {
  const r = nonSampleTable(ctx, st, 'w');
  const t = r.table;
  if (st.where) checkTableAccess(ctx, r.schemaName, t, 'r');
  let n = 0;
  for (const row of t.rows) {
    if (st.where && !truthy(evalExpr(ctx, st.where, row))) continue;
    for (const s of st.sets) {
      const col = t.columns.find((c) => c.name === s.col);
      if (!col) throw new SqlError(`column "${s.col}" of relation "${t.name}" does not exist`);
      row[s.col] = coerce(col, evalExpr(ctx, s.e, row), t.name);
    }
    n++;
  }
  ctx.server.stats.walBytes += n * 200;
  ctx.info.dml = { op: 'update', table: t.name, rows: n, noWhere: !st.where };
  if (!st.where) ctx.simNotes.push('[模擬器] 注意：這個 UPDATE 沒有 WHERE 條件，會更新整張表的每一筆資料！');
  return { kind: 'tag', tag: `UPDATE ${n}` };
}

function execDelete(ctx, st) {
  const r = nonSampleTable(ctx, st, 'd');
  const t = r.table;
  if (st.where) checkTableAccess(ctx, r.schemaName, t, 'r');
  const before = t.rows.length;
  t.rows = t.rows.filter((row) => st.where && !truthy(evalExpr(ctx, st.where, row)));
  const n = before - t.rows.length;
  ctx.info.dml = { op: 'delete', table: t.name, rows: n, noWhere: !st.where };
  if (!st.where) ctx.simNotes.push('[模擬器] 注意：這個 DELETE 沒有 WHERE 條件，整張表的資料都被刪除了！');
  return { kind: 'tag', tag: `DELETE ${n}` };
}

// ============================================================ 其他

function execAlterSystem(ctx, st) {
  stmtNeedsNoTx(ctx, 'ALTER SYSTEM');
  const fs = vfsOf(ctx.world, ctx.server);
  const path = confPaths(ctx.server).auto;
  const node = fs.get(path);
  const header = '# Do not edit this file manually!\n# It will be overwritten by the ALTER SYSTEM command.\n';
  const entries = [];
  for (const line of (node?.content ?? '').split('\n')) {
    const m = line.match(/^\s*([A-Za-z_][\w.]*)\s*=\s*'(.*)'\s*$/);
    if (m) entries.push([m[1], m[2]]);
  }
  if (st.all) {
    if (!isSuper(ctx)) throw new SqlError('permission denied to perform ALTER SYSTEM RESET ALL');
    fs.file(path, header, ...(ctx.server.os === 'linux' ? ['postgres', 'postgres', 0o600] : ['NT AUTHORITY\\NETWORK SERVICE', '', 0o600]));
    ctx.info.alterSystem = { all: true, reset: true };
    return { kind: 'tag', tag: 'ALTER SYSTEM' };
  }
  const p = getParam(st.name);
  if (!p) throw new SqlError(`unrecognized configuration parameter "${st.name}"`);
  if (!isSuper(ctx)) throw new SqlError(`permission denied to set parameter "${p.name}"`);
  if (p.context === 'internal') throw new SqlError(`parameter "${p.name}" cannot be changed`);
  if (['data_directory', 'config_file', 'hba_file', 'ident_file'].includes(p.name)) throw new SqlError(`parameter "${p.name}" cannot be changed`);
  const idx = entries.findIndex(([k]) => k.toLowerCase() === p.name.toLowerCase());
  if (st.reset) {
    if (idx >= 0) entries.splice(idx, 1);
  } else {
    const pv = parseValue(p, st.value);
    if (pv.error) throw new SqlError(pv.error, { hint: pv.hint });
    const raw = String(st.value).replace(/'/g, "''");
    if (idx >= 0) entries[idx][1] = raw; else entries.push([p.name, raw]);
  }
  const content = header + entries.map(([k, v]) => `${k} = '${v}'`).join('\n') + (entries.length ? '\n' : '');
  if (node) node.content = content; else fs.file(path, content, 'postgres', 'postgres', 0o600);
  node && (node.mtime = ctx.world.now);
  ctx.info.alterSystem = { name: p.name, value: st.value, reset: !!st.reset, context: p.context };
  return { kind: 'tag', tag: 'ALTER SYSTEM' };
}

function execAlterDatabase(ctx, st) {
  const d = ctx.cat.databases[st.name];
  if (!d) throw new SqlError(`database "${st.name}" does not exist`);
  if (!isSuper(ctx) && !isMember(ctx.cat, ctx.sess.currentRole, d.owner)) throw new SqlError(`must be owner of database ${st.name}`);
  if (st.owner) { if (!ctx.cat.roles[st.owner]) throw new SqlError(`role "${st.owner}" does not exist`); d.owner = st.owner; }
  if (st.connlimit !== undefined) d.connlimit = st.connlimit;
  if (st.allowConn !== undefined) d.allowConn = st.allowConn;
  if (st.renameTo) {
    if (st.name === ctx.sess.db) throw new SqlError('current database cannot be renamed');
    if (ctx.server.connections.some((c) => c.db === st.name)) throw new SqlError(`database "${st.name}" is being accessed by other users`, { detail: 'There is 1 other session using the database.' });
    if (ctx.cat.databases[st.renameTo]) throw new SqlError(`database "${st.renameTo}" already exists`);
    ctx.cat.databases[st.renameTo] = d;
    delete ctx.cat.databases[st.name];
  }
  ctx.info.objects.push({ kind: 'database', name: st.renameTo ?? st.name, altered: true, owner: st.owner });
  return { kind: 'tag', tag: 'ALTER DATABASE' };
}

function execAlterSchema(ctx, st) {
  const db = requireDb(ctx);
  const sch = db.schemas[st.name];
  if (!sch) throw new SqlError(`schema "${st.name}" does not exist`);
  const owner = sch.owner === 'pg_database_owner' ? db.owner : sch.owner;
  if (!isSuper(ctx) && !isMember(ctx.cat, ctx.sess.currentRole, owner)) throw new SqlError(`must be owner of schema ${st.name}`);
  if (st.owner) { if (!ctx.cat.roles[st.owner]) throw new SqlError(`role "${st.owner}" does not exist`); sch.owner = st.owner; }
  if (st.renameTo) { if (db.schemas[st.renameTo]) throw new SqlError(`schema "${st.renameTo}" already exists`); db.schemas[st.renameTo] = sch; delete db.schemas[st.name]; }
  ctx.info.objects.push({ kind: 'schema', name: st.renameTo ?? st.name, altered: true, owner: st.owner });
  return { kind: 'tag', tag: 'ALTER SCHEMA' };
}

function execAlterTable(ctx, st) {
  const r = resolveTable(ctx, st);
  if (!r.table) throw relationNotFound(st);
  if (!isSuper(ctx) && !isMember(ctx.cat, ctx.sess.currentRole, r.table.owner)) throw new SqlError(`must be owner of table ${st.name}`);
  if (st.type === 'alter_table_owner') {
    if (!ctx.cat.roles[st.owner]) throw new SqlError(`role "${st.owner}" does not exist`);
    if (r.table.acl && r.table.acl[r.table.owner]) { r.table.acl[st.owner] = r.table.acl[r.table.owner]; delete r.table.acl[r.table.owner]; }
    r.table.owner = st.owner;
  } else {
    if (!ctx.cat.tablespaces[st.tablespace]) throw new SqlError(`tablespace "${st.tablespace}" does not exist`);
    if (r.table.sample) ctx.simNotes.push('[模擬器] 警告：ALTER TABLE ... SET TABLESPACE 會以 ACCESS EXCLUSIVE lock 鎖住資料表並完整複製資料，大表在正式環境需安排停機時段。');
    r.table.tablespace = st.tablespace === 'pg_default' ? null : st.tablespace;
  }
  ctx.info.objects.push({ kind: 'table', name: st.name, altered: true });
  return { kind: 'tag', tag: 'ALTER TABLE' };
}

function execCheckpoint(ctx) {
  if (!isSuper(ctx) && !isMember(ctx.cat, ctx.sess.currentRole, 'pg_checkpoint')) throw new SqlError('permission denied to execute CHECKPOINT command', { detail: 'Only roles with privileges of the "pg_checkpoint" role may execute this command.' });
  const s = ctx.server;
  if (effective(s, 'log_checkpoints') === 'on') {
    log(ctx.world, s, 'LOG:  checkpoint starting: immediate force wait', s.bgPids.checkpointer);
    log(ctx.world, s, 'LOG:  checkpoint complete: wrote 42 buffers (0.3%); 0 WAL file(s) added, 0 removed, 1 recycled; write=0.004 s, sync=0.002 s, total=0.019 s; sync files=11, longest=0.001 s, average=0.001 s; distance=412 kB, estimate=412 kB; lsn=0/1A9F2D0, redo lsn=0/1A9F278', s.bgPids.checkpointer);
  }
  ctx.info.checkpoint = true;
  return { kind: 'tag', tag: 'CHECKPOINT' };
}

function execVacuum(ctx, st) {
  if (st.type === 'vacuum') stmtNeedsNoTx(ctx, 'VACUUM');
  const db = requireDb(ctx);
  let targets = [];
  if (st.tables.length) {
    for (const q of st.tables) {
      const r = resolveTable(ctx, q);
      if (!r.table) throw relationNotFound(q);
      targets.push({ ...r });
    }
  } else {
    for (const [sn, sch] of Object.entries(db.schemas)) for (const t of Object.values(sch.tables)) targets.push({ schemaName: sn, sch, table: t });
  }
  for (const { schemaName, table: t } of targets) {
    if (!isSuper(ctx) && !isMember(ctx.cat, ctx.sess.currentRole, t.owner) && !hasTablePriv(ctx.cat, t, ctx.sess.currentRole, 'm')) {
      ctx.notices.push(`WARNING:  permission denied to ${st.type} "${t.name}", skipping it`);
      continue;
    }
    if (st.type === 'vacuum') {
      if (st.opts.verbose) ctx.notices.push(`INFO:  vacuuming "${ctx.sess.db}.${schemaName}.${t.name}"\nINFO:  finished vacuuming "${ctx.sess.db}.${schemaName}.${t.name}": index scans: 1\ntuples: ${t.deadTuples ?? 0} removed, ${tableRowCount(t)} remain, 0 are dead but not yet removable`);
      if (st.opts.full && t.sample) t.heapBytes = Math.round(t.heapBytes * 0.97);
      t.deadTuples = 0;
      t.lastVacuum = ctx.world.now;
      t.vacuumCount = (t.vacuumCount || 0) + 1;
    }
    if (st.opts.analyze || st.type === 'analyze') t.lastAnalyze = ctx.world.now;
  }
  ctx.info.maintenance = { op: st.type, full: st.opts.full, tables: targets.map((x) => x.table.name) };
  if (st.opts.full) ctx.simNotes.push('[模擬器] VACUUM FULL 會重寫整張表並持有 ACCESS EXCLUSIVE lock（期間讀寫都會被擋），且需要額外與資料表等量的磁碟空間。');
  return { kind: 'tag', tag: st.type === 'vacuum' ? 'VACUUM' : 'ANALYZE' };
}

// ============================================================ 進入點

/**
 * 執行單一 SQL 敘述。
 * ctx: { world, server, sess, sql }
 * 回傳 { result, notices, simNotes, info } ；錯誤以 SqlError / Unsupported 丟出
 */
export function executeStatement(world, server, sess, sql) {
  const info = { stmt: null, relations: [], funcs: [], objects: [], userTables: [], signals: [] };
  const ctx = { world, server, sess, sql, notices: [], simNotes: [], info, cat: sess.tx ? sess.tx.catalog : server.catalog };
  const st = parseStatement(sql);
  info.stmt = st.type;
  if (st.type === 'empty') return { result: { kind: 'empty' }, ...ctx };

  if (sess.tx?.state === 'failed' && !['commit', 'rollback'].includes(st.type)) {
    throw new SqlError('current transaction is aborted, commands ignored until end of transaction block');
  }
  let result;
  switch (st.type) {
    case 'select': result = execSelect(ctx, st); break;
    case 'show': result = execShow(ctx, st); break;
    case 'set': result = execSet(ctx, st); break;
    case 'reset': {
      if (st.all) ctx.sess.gucs = {};
      else {
        const p = getParam(st.name);
        if (!p) throw new SqlError(`unrecognized configuration parameter "${st.name}"`);
        delete ctx.sess.gucs[p.name.toLowerCase()];
      }
      result = { kind: 'tag', tag: 'RESET' };
      break;
    }
    case 'set_role': {
      if (st.role === null) ctx.sess.currentRole = ctx.sess.sessionUser;
      else {
        if (!ctx.cat.roles[st.role]) throw new SqlError(`role "${st.role}" does not exist`);
        if (!ctx.cat.roles[ctx.sess.sessionUser]?.super && !isMember(ctx.cat, ctx.sess.sessionUser, st.role)) throw new SqlError(`permission denied to set role "${st.role}"`);
        ctx.sess.currentRole = st.role;
      }
      info.setRole = ctx.sess.currentRole;
      result = { kind: 'tag', tag: 'SET' };
      break;
    }
    case 'begin':
      if (sess.tx) { ctx.notices.push('WARNING:  there is already a transaction in progress'); }
      else sess.tx = { state: 'active', catalog: deepClone(server.catalog), start: world.now, isolation: st.isolation ?? gucValue(ctx, 'default_transaction_isolation') };
      result = { kind: 'tag', tag: 'BEGIN' };
      break;
    case 'commit':
      if (!sess.tx) { ctx.notices.push('WARNING:  there is no transaction in progress'); result = { kind: 'tag', tag: 'COMMIT' }; }
      else if (sess.tx.state === 'failed') { sess.tx = null; result = { kind: 'tag', tag: 'ROLLBACK' }; info.rolledBack = true; }
      else { server.catalog = sess.tx.catalog; sess.tx = null; result = { kind: 'tag', tag: 'COMMIT' }; info.committed = true; }
      break;
    case 'rollback':
      if (!sess.tx) ctx.notices.push('WARNING:  there is no transaction in progress');
      sess.tx = null;
      info.rolledBack = true;
      result = { kind: 'tag', tag: 'ROLLBACK' };
      break;
    case 'create_database': result = execCreateDatabase(ctx, st); break;
    case 'create_schema': result = execCreateSchema(ctx, st); break;
    case 'create_role': result = execCreateRole(ctx, st); break;
    case 'create_table': result = execCreateTable(ctx, st); break;
    case 'create_tablespace': result = execCreateTablespace(ctx, st); break;
    case 'alter_role': result = execAlterRole(ctx, st); break;
    case 'alter_role_set': {
      const r = ctx.cat.roles[st.name];
      if (!r) throw new SqlError(`role "${st.name}" does not exist`);
      if (!isSuper(ctx)) throw new SqlError('permission denied to alter role');
      const p = getParam(st.param);
      if (!p) throw new SqlError(`unrecognized configuration parameter "${st.param}"`);
      r.config = { ...(r.config || {}), [p.name]: st.value };
      result = { kind: 'tag', tag: 'ALTER ROLE' };
      break;
    }
    case 'alter_database': result = execAlterDatabase(ctx, st); break;
    case 'alter_schema': result = execAlterSchema(ctx, st); break;
    case 'alter_table_owner': case 'alter_table_tablespace': result = execAlterTable(ctx, st); break;
    case 'alter_system': result = execAlterSystem(ctx, st); break;
    case 'drop': {
      for (const n of st.names) {
        if (st.kind === 'database') execDropDatabase(ctx, n, st.ifExists, st.force);
        else if (st.kind === 'role') execDropRole(ctx, n, st.ifExists);
        else if (st.kind === 'schema') execDropSchema(ctx, n, st.ifExists, st.cascade);
        else if (st.kind === 'table') execDropTable(ctx, n, st.ifExists, st.cascade);
        else if (st.kind === 'tablespace') execDropTablespace(ctx, n, st.ifExists);
      }
      result = { kind: 'tag', tag: `DROP ${st.kind === 'role' ? 'ROLE' : st.kind.toUpperCase()}` };
      break;
    }
    case 'grant': case 'revoke': result = execGrant(ctx, st); break;
    case 'grant_role': case 'revoke_role': result = execGrantRole(ctx, st); break;
    case 'insert': result = execInsert(ctx, st); break;
    case 'update': result = execUpdate(ctx, st); break;
    case 'delete': result = execDelete(ctx, st); break;
    case 'checkpoint': result = execCheckpoint(ctx); break;
    case 'vacuum': case 'analyze': result = execVacuum(ctx, st); break;
    default: throw new Unsupported(st.type);
  }
  // 角色、權限變動會影響 AP 新連線
  if (['create_role', 'alter_role', 'grant', 'revoke', 'grant_role', 'revoke_role', 'create_database', 'drop', 'commit'].includes(st.type) && !sess.tx) syncApps(world, server);
  return { result, ...ctx };
}

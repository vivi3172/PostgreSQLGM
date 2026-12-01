// psql 用戶端模擬：連線、提示字元、多行輸入、meta-command、結果格式化。

import { executeStatement, aclText, gucValue } from './sql/exec.js';
import { SqlError, Unsupported, hasTerminator, splitStatements } from './sql/lexer.js';
import { psqlTable, psqlExpanded, sizePretty } from './util.js';
import {
  authenticate, openConnection, closeConnection, profileOf, effective, dbBytes, tableBytes, tableRowCount, dbAcl, isMember,
} from './world.js';

const out = (text, cls = 'out') => ({ text, cls });

/** 建立連線；回傳 { psql } | { error } | { needPassword, retry(pw) } */
export function psqlConnect(engine, server, opts) {
  const { user, db, host, port = 5432, password, osUser, noPassword, app = 'psql' } = opts;
  const p = profileOf(server);
  const win = server.os === 'windows';
  const viaSocket = !win && (!host || host.startsWith('/'));
  const addr = viaSocket ? null : (host === '127.0.0.1' ? '127.0.0.1' : host === 'localhost' || !host ? '::1' : host === server.ip || host === server.hostname ? server.ip : host);
  const target = viaSocket
    ? `connection to server on socket "/var/run/postgresql/.s.PGSQL.${port}" failed`
    : `connection to server at "${host || 'localhost'}" (${addr}), port ${port} failed`;
  if (!viaSocket && addr !== '::1' && addr !== '127.0.0.1' && addr !== server.ip) {
    return { error: `psql: error: could not translate host name "${host}" to address: Name or service not known` };
  }
  const ev = (ok, error) => engine.emit(server, 'psql.connect', { user, db, osUser, via: viaSocket ? 'socket' : 'tcp', ok, error: error ?? null });
  if (!server.installed || server.service.state !== 'running' || Number(port) !== Number(effective(server, 'port'))) {
    ev(false, 'server_down');
    if (viaSocket) return { error: `psql: error: ${target}: No such file or directory\n\tIs the server running locally and accepting connections on that socket?` };
    const winCode = win ? ' (0x0000274D/10061)' : '';
    const second = !host || host === 'localhost' ? `\nconnection to server at "${host || 'localhost'}" (127.0.0.1), port ${port} failed: Connection refused${winCode}\n\tIs the server running on that host and accepting TCP/IP connections?` : '';
    return { error: `psql: error: ${target}: Connection refused${winCode}\n\tIs the server running on that host and accepting TCP/IP connections?${second}` };
  }
  const req = { type: viaSocket ? 'local' : 'host', addr: addr ?? null, user, db, osUser, password, port };
  const r = authenticate(engine.world, server, req);
  if (r.needPassword) {
    if (noPassword) { ev(false, 'no_password'); return { error: `psql: error: ${target}: fe_sendauth: no password supplied` }; }
    return {
      needPassword: true,
      prompt: `Password for user ${user}: `,
      retry: (pw) => psqlConnect(engine, server, { ...opts, password: pw }),
    };
  }
  if (!r.ok) {
    ev(false, r.message || r.error);
    if (r.error === 'refused') return { error: `psql: error: ${target}: Connection refused\n\tIs the server running on that host and accepting TCP/IP connections?` };
    return { error: `psql: error: ${target}: FATAL:  ${r.message}${r.detail ? `\nDETAIL:  ${r.detail}` : ''}` };
  }
  const conn = openConnection(engine.world, server, { user, db, app, addr: viaSocket ? null : addr, player: true });
  ev(true);
  const psql = new Psql(engine, server, { user, db, conn, viaSocket, host: host || (win ? 'localhost' : null), addr, port, password, osUser, banner: p.psqlBanner, opts });
  return { psql };
}

export class Psql {
  constructor(engine, server, { user, db, conn, viaSocket, host, addr, port, password, osUser, banner, opts }) {
    this.engine = engine;
    this.server = server;
    this.connectOpts = opts;
    this.password = password;
    this.osUser = osUser;
    this.viaSocket = viaSocket;
    this.host = host;
    this.addr = addr;
    this.port = port;
    this.buffer = '';
    this.expanded = false;
    this.timing = false;
    this.connected = true;
    this.history = [];
    this.bannerText = banner;
    this.sess = { sessionUser: user, currentRole: user, db, pid: conn.pid, gucs: {}, tx: null, via: viaSocket ? 'socket' : 'tcp', clientAddr: addr };
    this.pending = null;
  }

  get world() { return this.engine.world; }

  banner() {
    const lines = [this.bannerText];
    if (this.server.os === 'windows') {
      lines.push('WARNING: Console code page (437) differs from Windows code page (1252)', '         8-bit characters might not work correctly. See psql reference', '         page "Notes for Windows users" for details.');
    }
    if (!this.viaSocket && this.server.os === 'linux' && effective(this.server, 'ssl') === 'on') lines.push('SSL connection (protocol: TLSv1.3, cipher: TLS_AES_256_GCM_SHA384, compression: off, ALPN: postgresql)');
    lines.push('Type "help" for help.', '');
    return lines.join('\n');
  }

  prompt() {
    if (!this.connected) return '!?> ';
    const db = this.sess.db;
    const sup = this.server.catalog.roles[this.sess.currentRole]?.super || this.server.catalog.roles[this.sess.sessionUser]?.super;
    const tx = this.sess.tx ? (this.sess.tx.state === 'failed' ? '!' : '*') : '';
    const cont = this.buffer ? '-' : '=';
    let mark = cont;
    if (this.buffer) {
      const q = (this.buffer.match(/'/g) || []).length % 2 === 1;
      if (q) mark = "'";
      else if ((this.buffer.match(/\(/g) || []).length > (this.buffer.match(/\)/g) || []).length) mark = '(';
    }
    return `${db}${mark}${tx}${sup ? '#' : '>'} `;
  }

  conn() { return this.server.connections.find((c) => c.pid === this.sess.pid); }

  /** 連線是否仍存活；若已斷線輸出 psql 的斷線訊息並嘗試重連 */
  checkAlive(res) {
    if (!this.connected) {
      res.push(out('You are currently not connected to a database.', 'err'));
      return false;
    }
    const alive = this.server.service.state === 'running' && this.conn();
    if (alive) return true;
    const terminated = (this.server.terminatedPids || []).includes(this.sess.pid);
    if (terminated) res.push(out('FATAL:  terminating connection due to administrator command', 'err'));
    res.push(out('server closed the connection unexpectedly\n\tThis probably means the server terminated abnormally\n\tbefore or while processing the request.', 'err'));
    const r = psqlConnect(this.engine, this.server, { ...this.connectOpts, user: this.sess.sessionUser, db: this.sess.db, password: this.password, noPassword: true });
    if (r.psql) {
      this.sess.pid = r.psql.sess.pid;
      this.sess.tx = null;
      this.sess.currentRole = this.sess.sessionUser;
      res.push(out('The connection to the server was lost. Attempting reset: Succeeded.', 'err'));
    } else {
      this.connected = false;
      res.push(out('The connection to the server was lost. Attempting reset: Failed.', 'err'));
    }
    this.engine.emit(this.server, 'psql.lost', { reconnected: !!r.psql });
    return false;
  }

  close() {
    if (this.connected) closeConnection(this.world, this.server, this.sess.pid);
    this.connected = false;
  }

  /** 處理一行輸入。回傳 { lines, exit, prompt?, shellEscape?, clear? } */
  input(line) {
    const res = [];
    const trimmed = line.trim();
    if (!this.buffer && trimmed.startsWith('\\')) return this.meta(trimmed, res);
    if (!this.buffer && /^(help|exit|quit)$/i.test(trimmed)) {
      if (/^help$/i.test(trimmed)) {
        res.push(out('You are using psql, the command-line interface to PostgreSQL.\nType:  \\copyright for distribution terms\n       \\h for help with SQL commands\n       \\? for help with psql commands\n       \\g or terminate with semicolon to execute query\n       \\q to quit'));
        return { lines: res };
      }
      this.close();
      return { lines: res, exit: true };
    }
    // 行內 meta-command（例如 SELECT 1 \gx）
    let gx = false;
    let text = line;
    const m = line.match(/^(.*?)\\(g|gx|x)\s*$/);
    if (m && m[2] !== 'x') { text = m[1] + ';'; gx = m[2] === 'gx'; }
    if (!trimmed && !this.buffer) return { lines: res };
    this.buffer += (this.buffer ? '\n' : '') + text;
    if (!hasTerminator(this.buffer)) return { lines: res };
    const sql = this.buffer;
    this.buffer = '';
    this.history.push(sql);
    const stmts = splitStatements(sql);
    for (const st of stmts) {
      if (!this.checkAlive(res)) break;
      this.runSql(st, res, gx);
    }
    return { lines: res };
  }

  runSql(sql, res, forceExpanded = false) {
    const engine = this.engine;
    const s = this.server;
    const t0 = 0.3 + (sql.length % 17) / 10;
    const c = this.conn();
    if (c) { c.query = sql.trim(); c.queryStart = this.world.now; c.state = 'active'; }
    const risk = engine.lastRisk;
    try {
      const r = executeStatement(this.world, s, this.sess, sql);
      for (const n of r.notices) res.push(out(n, 'notice'));
      const result = r.result;
      if (result.kind === 'rows') {
        res.push(out(this.expanded || forceExpanded ? psqlExpanded(result.columns, result.rows) : psqlTable(result.columns, result.rows)));
        res.push(out(''));
      } else if (result.kind === 'tag') res.push(out(result.tag));
      for (const n of r.simNotes) res.push(out(n, 'sim'));
      if (this.timing) res.push(out(`Time: ${t0.toFixed(3)} ms`));
      engine.emit(s, 'sql', { ok: true, sql: sql.trim(), user: this.sess.currentRole, sessionUser: this.sess.sessionUser, db: this.sess.db, inTx: !!this.sess.tx, risk: risk?.level ?? null, ...r.info, rowCount: result.rows?.length ?? null, resultRows: result.kind === 'rows' ? result.rows.slice(0, 50) : null, resultCols: result.kind === 'rows' ? result.columns.map((x) => x.name) : null });
      if (r.info.setRole !== undefined) { /* prompt 依 currentRole 變化 */ }
    } catch (e) {
      if (e instanceof Unsupported) {
        res.push(out(`[模擬器] 尚未支援：${e.message}。此指令「沒有」被執行，資料庫狀態未改變。`, 'sim'));
        engine.emit(s, 'sql', { ok: false, unsupported: true, sql: sql.trim(), db: this.sess.db, user: this.sess.currentRole });
      } else if (e instanceof SqlError) {
        res.push(out(`ERROR:  ${e.message}`, 'err'));
        if (e.detail) res.push(out(`DETAIL:  ${e.detail}`, 'err'));
        if (e.hint) res.push(out(`HINT:  ${e.hint}`, 'err'));
        if (e.position) {
          const before = sql.replace(/^\s+/, '');
          const lead = sql.length - before.length;
          const pos = e.position - lead;
          const lineStart = before.lastIndexOf('\n', pos - 1) + 1;
          const lineNo = before.slice(0, pos).split('\n').length;
          const lineText = before.split('\n')[lineNo - 1];
          const prefix = `LINE ${lineNo}: `;
          res.push(out(`${prefix}${lineText}\n${' '.repeat(prefix.length + Math.max(0, pos - lineStart - 1))}^`, 'err'));
        }
        if (this.sess.tx) this.sess.tx.state = 'failed';
        log(this, `ERROR:  ${e.message}`);
        engine.emit(s, 'sql', { ok: false, error: e.message, sql: sql.trim(), db: this.sess.db, user: this.sess.currentRole });
      } else {
        res.push(out(`[模擬器] 內部錯誤：${e.message}（請回報此問題）`, 'sim'));
        console.error(e);
      }
    }
    const c2 = this.conn();
    if (c2) {
      c2.state = this.sess.tx ? (this.sess.tx.state === 'failed' ? 'idle in transaction (aborted)' : 'idle in transaction') : 'idle';
      c2.stateChange = this.world.now;
      c2.xactStart = this.sess.tx ? this.sess.tx.start : null;
      c2.waitEventType = 'Client';
      c2.waitEvent = 'ClientRead';
    }
  }

  // ------------------------------------------------------------ meta-commands

  meta(cmdline, res) {
    const [cmd, ...args] = cmdline.split(/\s+/);
    const s = this.server;
    const cat = () => (this.sess.tx ? this.sess.tx.catalog : s.catalog);
    const needConn = !['\\c', '\\connect', '\\q', '\\?', '\\x', '\\timing', '\\echo', '\\h', '\\!', '\\r', '\\p', '\\s', '\\help', '\\copyright'].includes(cmd);
    if (needConn && !this.checkAlive(res)) return { lines: res };
    const emitMeta = () => this.engine.emit(s, 'psql.meta', { cmd: cmd.replace(/\+$/, ''), args, db: this.sess.db, user: this.sess.currentRole });
    const pattern = args[0] ? new RegExp('^' + args[0].replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$') : null;
    switch (cmd) {
      case '\\q': this.close(); return { lines: res, exit: true };
      case '\\?':
        res.push(out(META_HELP));
        return { lines: res };
      case '\\h': case '\\help':
        res.push(out('[模擬器] 本模擬器的 \\h 僅提供精簡說明。常用語法：\n  CREATE DATABASE name [OWNER role] [TEMPLATE template] [TABLESPACE ts]\n  CREATE SCHEMA name [AUTHORIZATION role]\n  CREATE ROLE name [WITH] [LOGIN] [PASSWORD \'...\'] [CREATEDB] ...\n  GRANT privileges ON {DATABASE|SCHEMA|TABLE|ALL TABLES IN SCHEMA} ... TO role\n  REVOKE privileges ON ... FROM role\n  ALTER SYSTEM SET name = value\n  CREATE TABLESPACE name LOCATION \'/path\'\n完整語法請參考官方文件：https://www.postgresql.org/docs/17/sql-commands.html', 'sim'));
        return { lines: res };
      case '\\x': {
        const v = args[0];
        this.expanded = v === 'on' ? true : v === 'off' ? false : v === 'auto' ? false : !this.expanded;
        res.push(out(`Expanded display is ${this.expanded ? 'on' : 'off'}.`));
        return { lines: res };
      }
      case '\\timing': {
        const v = args[0];
        this.timing = v === 'on' ? true : v === 'off' ? false : !this.timing;
        res.push(out(`Timing is ${this.timing ? 'on' : 'off'}.`));
        return { lines: res };
      }
      case '\\echo': res.push(out(args.join(' '))); return { lines: res };
      case '\\r': this.buffer = ''; res.push(out('Query buffer reset (cleared).')); return { lines: res };
      case '\\p': res.push(out(this.buffer || this.history.at(-1) || 'Query buffer is empty.')); return { lines: res };
      case '\\s': res.push(out(this.history.join('\n'))); return { lines: res };
      case '\\!': return { lines: res, shellEscape: args.join(' ') };
      case '\\conninfo': {
        emitMeta();
        const ssl = !this.viaSocket && s.os === 'linux' && effective(s, 'ssl') === 'on' ? '\nSSL connection (protocol: TLSv1.3, cipher: TLS_AES_256_GCM_SHA384, compression: off, ALPN: postgresql)' : '';
        res.push(out(this.viaSocket
          ? `You are connected to database "${this.sess.db}" as user "${this.sess.sessionUser}" via socket in "/var/run/postgresql" at port "${this.port}".`
          : `You are connected to database "${this.sess.db}" as user "${this.sess.sessionUser}" on host "${this.host}" (address "${this.addr}") at port "${this.port}".${ssl}`));
        return { lines: res };
      }
      case '\\c': case '\\connect': {
        const db = args[0] && args[0] !== '-' ? args[0] : this.sess.db;
        const user = args[1] && args[1] !== '-' ? args[1] : this.sess.sessionUser;
        const r = psqlConnect(this.engine, s, { ...this.connectOpts, user, db, password: user === this.sess.sessionUser ? this.password : undefined });
        const finish = (rr) => {
          if (rr.error) {
            res.push(out(rr.error.replace(/^psql: error: /, ''), 'err'));
            res.push(out('Previous connection kept', 'err'));
            return { lines: res };
          }
          closeConnection(this.world, s, this.sess.pid);
          this.sess = rr.psql.sess;
          this.password = rr.psql.password;
          this.connected = true;
          res.push(out(`You are now connected to database "${db}" as user "${user}".`));
          this.engine.emit(s, 'psql.meta', { cmd: '\\c', args, db, user });
          return { lines: res };
        };
        if (r.needPassword) {
          return { lines: res, prompt: { text: r.prompt, mask: true, handler: (pw) => { const res2 = []; const rr = r.retry(pw); res.length = 0; const f = finish(rr); return { lines: [...res2, ...f.lines] }; } } };
        }
        return finish(r);
      }
      case '\\password': {
        const user = args[0] || this.sess.currentRole;
        return {
          lines: res,
          prompt: {
            text: `Enter new password for user "${user}": `, mask: true,
            handler: (p1) => ({
              lines: [],
              prompt: {
                text: 'Enter it again: ', mask: true,
                handler: (p2) => {
                  if (p1 !== p2) return { lines: [out('Passwords didn\'t match.', 'err')] };
                  const r2 = [];
                  this.runSql(`ALTER ROLE ${user} PASSWORD '${p1.replace(/'/g, "''")}';`, r2);
                  return { lines: r2.filter((x) => x.text !== 'ALTER ROLE') };
                },
              },
            }),
          },
        };
      }
      case '\\l': case '\\l+': case '\\list': {
        emitMeta();
        const plus = cmd.endsWith('+');
        const c = cat();
        const rows = Object.entries(c.databases).filter(([n]) => !pattern || pattern.test(n)).sort(([a], [b]) => a.localeCompare(b)).map(([n, d]) => {
          const base = [n, d.owner, 'UTF8', 'libc', d.locale, d.locale, '', '', d.acl ? aclText(d.acl, d.owner) : ''];
          if (plus) base.push(sizePretty(dbBytes(d)), d.tablespace, n === 'postgres' ? 'default administrative connection database' : n.startsWith('template') ? (n === 'template0' ? 'unmodifiable empty database' : 'default template for new databases') : '');
          return base;
        });
        const cols = ['Name', 'Owner', 'Encoding', 'Locale Provider', 'Collate', 'Ctype', 'Locale', 'ICU Rules', 'Access privileges'].map((n) => ({ name: n }));
        if (plus) cols.push({ name: 'Size' }, { name: 'Tablespace' }, { name: 'Description' });
        res.push(out(psqlTable(cols, rows, { title: 'List of databases' })));
        res.push(out(''));
        return { lines: res };
      }
      case '\\du': case '\\du+': case '\\dg': case '\\dg+': {
        emitMeta();
        const c = cat();
        const showSys = cmd.includes('S');
        const rows = Object.entries(c.roles).filter(([n]) => (showSys || !n.startsWith('pg_')) && (!pattern || pattern.test(n))).sort(([a], [b]) => a.localeCompare(b)).map(([n, r]) => {
          const attrs = [];
          if (r.super) attrs.push('Superuser');
          if (!r.inherit) attrs.push('No inheritance');
          if (r.createrole) attrs.push('Create role');
          if (r.createdb) attrs.push('Create DB');
          if (!r.login) attrs.push('Cannot login');
          if (r.replication) attrs.push('Replication');
          if (r.bypassrls) attrs.push('Bypass RLS');
          let txt = attrs.join(', ');
          if (r.connlimit >= 0) txt += (txt ? '\n' : '') + `${r.connlimit} connection${r.connlimit === 1 ? '' : 's'}`;
          if (r.validUntil) txt += (txt ? '\n' : '') + `Password valid until ${r.validUntil}`;
          return [n, txt];
        });
        res.push(out(psqlTable([{ name: 'Role name' }, { name: 'Attributes' }], rows, { title: 'List of roles', footer: false })));
        res.push(out(''));
        const members = Object.entries(c.roles).filter(([n, r]) => !n.startsWith('pg_') && r.memberOf.length);
        if (members.length) res.push(out(`[模擬器] PostgreSQL 16+ 的 \\du 已不顯示「Member of」欄位，查詢角色成員關係請用 \\drg。`, 'sim'));
        return { lines: res };
      }
      case '\\drg': {
        emitMeta();
        const c = cat();
        const rows = [];
        for (const [n, r] of Object.entries(c.roles)) if (!n.startsWith('pg_') || cmd === '\\drgS') for (const m of r.memberOf) rows.push([n, m, r.inherit ? 'INHERIT, SET' : 'SET', 'postgres']);
        res.push(out(psqlTable([{ name: 'Role name' }, { name: 'Member of' }, { name: 'Options' }, { name: 'Grantor' }], rows.sort(), { title: 'List of role grants' })));
        res.push(out(''));
        return { lines: res };
      }
      case '\\dn': case '\\dn+': {
        emitMeta();
        const db = cat().databases[this.sess.db];
        const plus = cmd.endsWith('+');
        const rows = Object.entries(db.schemas).filter(([n]) => !pattern || pattern.test(n)).sort(([a], [b]) => a.localeCompare(b)).map(([n, sc]) => {
          const r = [n, sc.owner];
          if (plus) {
            const acl = sc.acl ?? (n === 'public' ? { pg_database_owner: ['U', 'C'], PUBLIC: ['U'] } : null);
            r.push(acl ? aclText(acl, sc.owner) : '', n === 'public' ? 'standard public schema' : '');
          }
          return r;
        });
        const cols = [{ name: 'Name' }, { name: 'Owner' }];
        if (plus) cols.push({ name: 'Access privileges' }, { name: 'Description' });
        res.push(out(psqlTable(cols, rows, { title: 'List of schemas' })));
        res.push(out(''));
        return { lines: res };
      }
      case '\\dt': case '\\dt+': case '\\d': case '\\d+': {
        emitMeta();
        const db = cat().databases[this.sess.db];
        if ((cmd === '\\d' || cmd === '\\d+') && args[0]) return this.describe(args[0], res, db);
        const plus = cmd.endsWith('+');
        let rows = [];
        const schPattern = args[0]?.includes('.') ? args[0].split('.')[0] : null;
        const tPattern = args[0]?.includes('.') ? args[0].split('.')[1] : args[0];
        const tRe = tPattern ? new RegExp('^' + tPattern.replace(/\*/g, '.*') + '$') : null;
        const path = String(gucValue({ sess: this.sess, server: s }, 'search_path')).split(',').map((x) => x.trim().replace(/"/g, '')).map((x) => (x === '$user' ? this.sess.currentRole : x));
        for (const [sn, sc] of Object.entries(db.schemas)) {
          if (schPattern ? !(schPattern === '*' || schPattern === sn) : !path.includes(sn)) continue;
          for (const t of Object.values(sc.tables)) {
            if (tRe && !tRe.test(t.name)) continue;
            const r = [sn, t.name, 'table', t.owner];
            if (plus) { const b = tableBytes(t); r.push('permanent', 'heap', sizePretty(b.heap + b.index), ''); }
            rows.push(r);
          }
        }
        rows = rows.sort((a, b) => (a[0] + a[1]).localeCompare(b[0] + b[1]));
        if (!rows.length) {
          res.push(out(args[0] ? `Did not find any relation named "${args[0]}".` : 'Did not find any relations.', 'err'));
          return { lines: res };
        }
        const cols = [{ name: 'Schema' }, { name: 'Name' }, { name: 'Type' }, { name: 'Owner' }];
        if (plus) cols.push({ name: 'Persistence' }, { name: 'Access method' }, { name: 'Size' }, { name: 'Description' });
        res.push(out(psqlTable(cols, rows, { title: 'List of relations' })));
        res.push(out(''));
        return { lines: res };
      }
      case '\\dp': case '\\z': {
        emitMeta();
        const db = cat().databases[this.sess.db];
        const rows = [];
        const [dpSch, dpTab] = args[0]?.includes('.') ? args[0].split('.') : [null, args[0]];
        const dpRe = (x) => new RegExp('^' + x.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
        for (const [sn, sc] of Object.entries(db.schemas)) for (const t of Object.values(sc.tables)) {
          if (dpSch && !dpRe(dpSch).test(sn)) continue;
          if (dpTab && !dpRe(dpTab).test(t.name)) continue;
          rows.push([sn, t.name, 'table', t.acl ? aclText(t.acl, t.owner) : '', '', '']);
        }
        res.push(out(psqlTable([{ name: 'Schema' }, { name: 'Name' }, { name: 'Type' }, { name: 'Access privileges' }, { name: 'Column privileges' }, { name: 'Policies' }], rows, { title: 'Access privileges' })));
        res.push(out(''));
        return { lines: res };
      }
      case '\\db': case '\\db+': {
        emitMeta();
        const rows = Object.entries(cat().tablespaces).map(([n, t]) => [n, t.owner, t.location]);
        res.push(out(psqlTable([{ name: 'Name' }, { name: 'Owner' }, { name: 'Location' }], rows, { title: 'List of tablespaces' })));
        res.push(out(''));
        return { lines: res };
      }
      case '\\dx': {
        emitMeta();
        res.push(out(psqlTable([{ name: 'Name' }, { name: 'Version' }, { name: 'Schema' }, { name: 'Description' }], [['plpgsql', '1.0', 'pg_catalog', 'PL/pgSQL procedural language']], { title: 'List of installed extensions' })));
        res.push(out(''));
        return { lines: res };
      }
      case '\\encoding': res.push(out('UTF8')); return { lines: res };
      default:
        res.push(out(`invalid command ${cmd}\nTry \\? for help.`, 'err'));
        return { lines: res };
    }
  }

  describe(name, res, db) {
    const [sn, tn] = name.includes('.') ? name.split('.') : [null, name];
    let found = null;
    for (const [schema, sc] of Object.entries(db.schemas)) {
      if (sn && sn !== schema) continue;
      if (sc.tables[tn]) { found = { schema, t: sc.tables[tn] }; break; }
    }
    if (!found) {
      res.push(out(`Did not find any relation named "${name}".`, 'err'));
      return { lines: res };
    }
    const { schema, t } = found;
    const rows = t.columns.map((c) => [c.name, c.type, '', c.notnull ? 'not null' : '', c.def ?? '']);
    let text = psqlTable([{ name: 'Column' }, { name: 'Type' }, { name: 'Collation' }, { name: 'Nullable' }, { name: 'Default' }], rows, { title: `Table "${schema}.${t.name}"`, footer: false });
    if (t.indexes?.length) text += '\nIndexes:\n' + t.indexes.map((ix) => `    "${ix}" ${ix.endsWith('_pkey') ? 'PRIMARY KEY' : 'UNIQUE CONSTRAINT'}, btree (${ix.endsWith('_pkey') ? (t.columns.find((c) => c.pk)?.name ?? t.columns[0].name) : ix.replace(`${t.name}_`, '').replace(/_key$/, '')})`).join('\n');
    if (t.tablespace) text += `\nTablespace: "${t.tablespace}"`;
    res.push(out(text));
    res.push(out(''));
    void tableRowCount; void dbAcl; void isMember;
    return { lines: res };
  }
}

function log(psql, msg) {
  void psql; void msg;
}

const META_HELP = `General
  \\q                     quit psql
  \\! [COMMAND]           execute command in shell
Informational
  (options: S = show system objects, + = additional detail)
  \\d[+]  NAME            describe table
  \\db[+]                 list tablespaces
  \\dg[S+] / \\du[S+]      list roles
  \\drg[S]                list role grants
  \\dn[+]                 list schemas
  \\dp / \\z               list table access privileges
  \\dt[+] [PATTERN]       list tables
  \\dx                    list extensions
  \\l[+]                  list databases
Connection
  \\c[onnect] [DBNAME [USER]]   connect to new database
  \\conninfo              display information about current connection
  \\password [USERNAME]   securely change the password for a user
Formatting / Misc
  \\x [on|off]            toggle expanded output
  \\timing [on|off]       toggle timing of commands
  \\echo TEXT  \\r  \\p  \\s
[模擬器] 以上為本模擬器支援的 meta-command。`;

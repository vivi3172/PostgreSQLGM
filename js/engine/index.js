// Engine：模擬世界的唯一入口。UI 與測試都透過此 API 操作，不直接修改 world。

import { createWorld, emit as worldEmit, dropPlayerConnections, metrics, syncApps, updateAppStatus, serverId } from './world.js';
import { LinuxShell } from './shell/linux.js';
import { WindowsShell } from './shell/windows.js';
import { assessRisk, needsConfirm } from './risk.js';

export class Engine {
  constructor(world = null, { clock = () => Date.now() } = {}) {
    this.clock = clock;
    this.world = world ?? createWorld({ now: clock() });
    dropPlayerConnections(this.world);
    this.listeners = new Set();
    this.lastRisk = null;
  }

  tick() {
    this.world.now = Math.max(this.world.now + 1, this.clock());
  }

  server(id) { return this.world.servers[id]; }
  serverFor(env, os) { return this.world.servers[serverId(env, os)]; }

  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }

  emit(server, type, data = {}) {
    const ev = worldEmit(this.world, server, type, data);
    for (const fn of this.listeners) fn(ev);
    return ev;
  }

  /** 編輯器存檔後的副作用（例如重新評估 AP 狀態） */
  afterChange(server) { updateAppStatus(this.world, server, true); }

  metrics(id) { return metrics(this.server(id)); }

  newSession(id) { return new TermSession(this, this.server(id)); }

  /** 定期推進（背景 AP 連線池重連等） */
  heartbeat() {
    this.tick();
    for (const s of Object.values(this.world.servers)) if (s.service.state === 'running') syncApps(this.world, s);
  }
}

/** 一個終端機分頁：shell 與（可選的）psql 堆疊 */
export class TermSession {
  constructor(engine, server) {
    this.engine = engine;
    this.server = server;
    this.shell = server.os === 'linux' ? new LinuxShell(engine, server) : new WindowsShell(engine, server);
    this.psql = null;
    this.pending = null;
    this.history = [];
  }

  mode() { return this.psql ? 'psql' : this.server.os === 'linux' ? 'bash' : 'ps'; }

  promptText() {
    if (this.pending) return this.pending.text;
    return this.psql ? this.psql.prompt() : this.shell.prompt();
  }

  isMasked() { return !!this.pending?.mask; }

  /** 執行前的風險評估（多行 SQL 會合併 buffer 判斷） */
  assess(line) {
    if (this.pending) return { level: 'green', reason: '', confirm: false };
    let text = line;
    if (this.psql) {
      if (this.psql.buffer) text = this.psql.buffer + '\n' + line;
      if (!text.trim().startsWith('\\') && !/;\s*$|\\g/.test(text.trim())) return { level: 'green', reason: '', confirm: false };
    }
    const risk = assessRisk(text, this.mode());
    return { ...risk, confirm: needsConfirm(risk, this.server.env) };
  }

  /**
   * 執行一行輸入。opts.confirmed=true 代表玩家已通過風險確認。
   * 回傳 { lines:[{text,cls}], clear, editor }
   */
  exec(line, { confirmed = false, cancelled = false } = {}) {
    this.engine.tick();
    if (this.pending) {
      const p = this.pending;
      this.pending = null;
      const r = p.handler(line);
      return this.absorb(r);
    }
    const risk = this.assess(line);
    this.engine.lastRisk = risk;
    if (cancelled) {
      this.engine.emit(this.server, 'risk.cancelled', { line, level: risk.level, mode: this.mode() });
      return { lines: [{ text: '[模擬器] 已取消執行。謹慎是好習慣。', cls: 'sim' }] };
    }
    this.history.push(line);
    const mode = this.mode();
    let r;
    if (this.psql) {
      r = this.psql.input(line);
      if (r.shellEscape !== undefined) {
        const sr = this.shell.run(r.shellEscape);
        r = { lines: [...(r.lines || []), ...sr.lines] };
      }
      if (r.exit) this.psql = null;
    } else {
      r = this.shell.run(line);
    }
    if (line.trim()) this.engine.emit(this.server, 'cmd', { line: line.trim(), mode, risk: risk.level, confirmed, user: this.shell.cur?.user ?? 'Administrator' });
    return this.absorb(r);
  }

  absorb(r) {
    const result = { lines: r.lines || [], clear: !!r.clear, editor: r.editor || null };
    if (r.psql) {
      this.psql = r.psql;
      result.lines.push({ text: r.psql.banner(), cls: 'out' });
    }
    if (r.prompt) this.pending = r.prompt;
    return result;
  }

  /** Tab 補全候選 */
  complete(prefix) {
    const words = prefix.split(/\s+/);
    const last = words[words.length - 1];
    let cands = [];
    if (this.psql) {
      if (words.length === 1 && last.startsWith('\\')) cands = ['\\l', '\\du', '\\dn', '\\dt', '\\d', '\\db', '\\dp', '\\drg', '\\dx', '\\c', '\\conninfo', '\\x', '\\timing', '\\password', '\\q', '\\?'];
      else {
        const kw = ['SELECT', 'FROM', 'WHERE', 'SHOW', 'CREATE', 'DATABASE', 'SCHEMA', 'ROLE', 'USER', 'TABLE', 'TABLESPACE', 'GRANT', 'REVOKE', 'ALTER', 'SYSTEM', 'DROP', 'LOGIN', 'PASSWORD', 'OWNER', 'LOCATION', 'CONNECT', 'USAGE', 'ON', 'TO', 'ALL', 'TABLES', 'IN', 'ORDER', 'BY', 'LIMIT',
          'pg_stat_activity', 'pg_settings', 'pg_database', 'pg_roles', 'pg_hba_file_rules', 'pg_file_settings', 'pg_tablespace', 'pg_stat_database', 'pg_stat_user_tables', 'pg_locks', 'pg_size_pretty', 'pg_database_size', 'pg_total_relation_size', 'pg_reload_conf()', 'pg_terminate_backend', 'pg_cancel_backend', 'version()', 'current_setting', 'pending_restart'];
        const cat = this.server.catalog;
        if (cat) kw.push(...Object.keys(cat.databases), ...Object.keys(cat.roles).filter((r) => !r.startsWith('pg_')));
        const upper = last === last.toUpperCase() && /[A-Z]/.test(last);
        cands = kw.filter((k) => k.toLowerCase().startsWith(last.toLowerCase())).map((k) => (/^[A-Z]+$/.test(k) && !upper ? k.toLowerCase() : k));
      }
    } else if (words.length === 1) {
      cands = this.server.os === 'linux'
        ? ['ls', 'cd', 'cat', 'less', 'tail', 'head', 'grep', 'sudo', 'su', 'systemctl', 'journalctl', 'psql', 'pg_lsclusters', 'pg_ctlcluster', 'pg_isready', 'ps', 'top', 'free', 'df', 'du', 'ss', 'find', 'chmod', 'chown', 'nano', 'whoami', 'hostname', 'export', 'echo', 'clear', 'apt', 'mkdir', 'cp']
        : ['Get-Service', 'Start-Service', 'Stop-Service', 'Restart-Service', 'Get-Process', 'Get-ChildItem', 'Get-Content', 'Set-Location', 'Select-String', 'Get-NetTCPConnection', 'Test-NetConnection', 'Get-PSDrive', 'Get-Volume', 'Get-CimInstance', 'Get-Counter', 'Get-EventLog', 'Get-WinEvent', 'notepad', 'hostname', 'whoami', 'netstat', 'sc.exe', 'cls'];
      cands = cands.filter((c) => c.toLowerCase().startsWith(last.toLowerCase()));
    } else {
      // 路徑補全
      const fs = this.shell.fs;
      const sep = this.server.os === 'linux' ? '/' : '\\';
      const clean = last.replace(/^["']/, '');
      const idx = clean.lastIndexOf(sep);
      const dirPart = idx >= 0 ? clean.slice(0, idx + 1) : '';
      const base = idx >= 0 ? clean.slice(idx + 1) : clean;
      const dir = fs.resolve(dirPart || '.', this.shell.cwd ?? this.shell.cur.cwd, this.server.os === 'linux' ? this.shell.user.home : undefined);
      try {
        cands = fs.list(dir).map((n) => fs.basename(n.path) + (n.type === 'dir' ? sep : '')).filter((n) => (this.server.os === 'linux' ? n.startsWith(base) : n.toLowerCase().startsWith(base.toLowerCase()))).map((n) => dirPart + n);
      } catch { cands = []; }
    }
    return { word: last, candidates: cands.slice(0, 40) };
  }
}

export { serverId };

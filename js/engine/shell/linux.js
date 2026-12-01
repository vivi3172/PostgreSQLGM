// Ubuntu 24.04 LTS Bash 模擬器（含 sudo / su、systemd、檔案權限、PostgreSQL 管理工具）

import { shellSplit, splitOutsideQuotes, fmtLsDate, humanSize, fmtSystemd, fmtDuration, padLeft, padRight } from '../util.js';
import { hasPerm, canTraverse, modeString, parseChmod } from '../fs.js';
import {
  vfsOf, profileOf, linuxUser, startService, stopService, restartService, reloadConfig, effective, serverLogText,
  diskUsage, memInfo, cpuPct, clusterBytes, walBytes, dbBytes, installLinux, emit, log, closeConnection, syncApps,
} from '../world.js';
import { ok, fail, unsupported, grepText, headText, tailText, lines, join } from './common.js';
import { psqlConnect } from '../psql.js';

const DEFAULT_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/usr/games:/usr/local/games:/snap/bin';
const BUILTINS = new Set(['cd', 'pwd', 'echo', 'export', 'exit', 'logout', 'history', 'type', 'help', 'clear', 'unset', 'alias', 'source']);
const SYSTEM_CMDS = new Set(['ls', 'cat', 'less', 'more', 'head', 'tail', 'grep', 'egrep', 'wc', 'sort', 'uniq', 'env', 'printenv', 'which', 'whoami', 'id', 'hostname', 'uname', 'date', 'uptime',
  'sudo', 'su', 'systemctl', 'journalctl', 'ps', 'pgrep', 'top', 'free', 'df', 'du', 'ss', 'find', 'chmod', 'chown', 'mkdir', 'touch', 'cp', 'mv', 'rm', 'nano', 'vi', 'vim', 'apt', 'apt-get', 'dpkg',
  'kill', 'ip', 'ufw', 'tee', 'stat', 'file', 'lsb_release', 'nproc', 'lscpu', 'vmstat', 'iostat', 'netstat', 'lsof', 'htop', 'man', 'locate', 'awk', 'sed', 'cut', 'tr', 'xargs', 'watch', 'ping', 'curl', 'wget', 'tar', 'gzip', 'ln', 'rmdir', 'basename', 'dirname', 'true', 'false', 'sleep']);
const PG_WRAPPERS = new Set(['psql', 'pg_lsclusters', 'pg_ctlcluster', 'pg_createcluster', 'pg_dropcluster', 'pg_dump', 'pg_dumpall', 'pg_restore', 'pg_basebackup', 'pg_isready', 'createdb', 'createuser', 'vacuumdb', 'reindexdb']);

export class LinuxShell {
  constructor(engine, server) {
    this.engine = engine;
    this.server = server;
    this.frames = [this.frame('dba')];
    this.history = [];
  }

  frame(user, cwd = null) {
    const u = linuxUser(this.server, user);
    return {
      user,
      cwd: cwd ?? u.home,
      env: { PATH: DEFAULT_PATH, HOME: u.home, USER: user, LOGNAME: user, SHELL: '/bin/bash', LANG: 'C.UTF-8', PWD: cwd ?? u.home, ...(user === 'postgres' ? { PGDATA: '' } : {}) },
    };
  }

  get cur() { return this.frames[this.frames.length - 1]; }
  get world() { return this.engine.world; }
  get fs() { return vfsOf(this.world, this.server); }
  get user() { return linuxUser(this.server, this.cur.user) ?? { name: this.cur.user, groups: [] }; }

  prompt() {
    const f = this.cur;
    const home = linuxUser(this.server, f.user)?.home;
    const cwd = home && (f.cwd === home || f.cwd.startsWith(home + '/')) ? '~' + f.cwd.slice(home.length) : f.cwd;
    return `${f.user}@${this.server.hostname}:${cwd}${f.user === 'root' ? '#' : '$'} `;
  }

  emit(type, data) { this.engine.emit(this.server, type, { user: this.cur.user, ...data }); }

  // ------------------------------------------------------------ 主流程

  run(line) {
    this.history.push(line);
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) return { lines: [] };
    const outLines = [];
    const push = (r) => {
      if (r.stdout) outLines.push({ text: r.stdout.replace(/\n$/, ''), cls: 'out' });
      if (r.stderr) outLines.push({ text: r.stderr.replace(/\n$/, ''), cls: 'err' });
      if (r.sim) outLines.push({ text: r.sim, cls: 'sim' });
    };
    // 支援 && 與 ;
    const seqs = [];
    for (const part of splitOutsideQuotes(trimmed, ';')) {
      const ands = splitOutsideQuotes(part, '&&');
      ands.forEach((a, i) => seqs.push({ cmd: a.trim(), and: i > 0 }));
    }
    let last = { code: 0 };
    for (const s of seqs) {
      if (!s.cmd) continue;
      if (s.and && last.code !== 0) continue;
      last = this.pipeline(s.cmd);
      push(last);
      if (last.psql || last.editor || last.prompt || last.clear || last.frameChanged) break;
    }
    return { lines: outLines, psql: last.psql, editor: last.editor, prompt: last.prompt, clear: last.clear };
  }

  pipeline(cmdline) {
    // 重新導向
    let redirect = null;
    let errNull = false;
    let text = cmdline.replace(/\s2>\s*\/dev\/null/g, () => { errNull = true; return ''; }).replace(/\s2>&1/g, '');
    const rm = text.match(/^(.*?)(>>?)\s*(\S+)\s*$/);
    if (rm && !/^\s*(echo|printf)?.*['"][^'"]*>[^'"]*['"]\s*$/.test(text)) {
      redirect = { append: rm[2] === '>>', path: rm[3] };
      text = rm[1];
    }
    const stages = splitOutsideQuotes(text, '|').map((x) => x.trim());
    let stdin = null;
    let res = ok();
    let errs = '';
    for (let i = 0; i < stages.length; i++) {
      res = this.exec(stages[i], stdin, i < stages.length - 1);
      if (res.stderr) errs += res.stderr.endsWith('\n') ? res.stderr : res.stderr + '\n';
      if (res.psql || res.editor || res.prompt || res.clear) return res;
      stdin = res.stdout ?? '';
    }
    res = { ...res, stderr: errNull ? '' : errs };
    if (redirect) {
      const path = this.fs.resolve(redirect.path, this.cur.cwd, this.user.home);
      if (path === '/dev/null') return { ...res, stdout: '' };
      const node = this.fs.get(path);
      const parent = this.fs.get(this.fs.parent(path));
      const u = this.user;
      const writable = node ? hasPerm(node, u, 'w') && canTraverse(this.fs, path, u) : parent && hasPerm(parent, u, 'w') && hasPerm(parent, u, 'x');
      if (!writable) return { stdout: '', stderr: `-bash: ${redirect.path}: Permission denied`, code: 1, sim: this.cur.user !== 'root' && /^sudo\b/.test(cmdline) ? '[模擬器] 提示：重新導向（> / >>）是由「目前的 shell」以你自己的身分開檔，sudo 只套用在左邊的指令上。可改用：echo "..." | sudo tee -a 檔案' : undefined };
      const content = (redirect.append && node ? node.content ?? '' : '') + (res.stdout ?? '');
      if (node) { node.content = content; node.mtime = this.world.now; } else this.fs.file(path, content, u.name, u.name === 'root' ? 'root' : u.groups[0], 0o664);
      this.emit('fs.write', { path });
      return { ...res, stdout: '' };
    }
    return res;
  }

  /** 展開 $VAR / ${VAR}（單引號內不展開，與 bash 相同） */
  expandVars(line) {
    let outS = '';
    let q = null;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (q === "'") { if (ch === "'") q = null; outS += ch; continue; }
      if (ch === "'" && !q) { q = "'"; outS += ch; continue; }
      if (ch === '"') { q = q === '"' ? null : '"'; outS += ch; continue; }
      if (ch === '$') {
        const m = line.slice(i).match(/^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/);
        if (m) { outS += this.cur.env[m[1]] ?? ''; i += m[0].length - 1; continue; }
      }
      outS += ch;
    }
    return outS;
  }

  exec(cmdline, stdin, piped) {
    const sp = shellSplit(this.expandVars(cmdline));
    if (sp.error) return fail('-bash: syntax error: unexpected end of file (unterminated quote)');
    let argv = sp.args;
    if (!argv.length) return ok();
    // 環境變數指派 VAR=value cmd
    const envOverride = {};
    while (argv.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[0])) {
      const [k, ...v] = argv.shift().split('=');
      envOverride[k] = v.join('=');
    }
    if (!argv.length) {
      Object.assign(this.cur.env, envOverride);
      return ok();
    }
    if (argv[0] === 'll') argv = ['ls', '-alF', ...argv.slice(1)];
    return this.runAs(this.cur.user, argv, stdin, { piped, envOverride });
  }

  // ------------------------------------------------------------ 指令分派

  runAs(userName, argv, stdin, opts = {}) {
    const [cmd, ...args] = argv;
    const prevUser = this.cur.user;
    const swap = userName !== this.cur.user;
    if (swap) this.cur.user = userName;
    try {
      return this.dispatch(cmd, args, stdin, opts);
    } finally {
      if (swap) this.cur.user = prevUser;
    }
  }

  resolveCmd(cmd) {
    if (cmd.includes('/')) {
      const path = this.fs.resolve(cmd, this.cur.cwd, this.user.home);
      const node = this.fs.get(path);
      if (!node) return { error: `-bash: ${cmd}: No such file or directory` };
      if (node.type === 'dir') return { error: `-bash: ${cmd}: Is a directory` };
      if (!hasPerm(node, this.user, 'x')) return { error: `-bash: ${cmd}: Permission denied` };
      return { name: path.split('/').pop(), path };
    }
    if (BUILTINS.has(cmd) || SYSTEM_CMDS.has(cmd)) return { name: cmd, path: `/usr/bin/${cmd}` };
    if (PG_WRAPPERS.has(cmd) && this.server.installed) return { name: cmd, path: `/usr/bin/${cmd}` };
    const path = (this.cur.env.PATH || '').split(':');
    for (const d of path) {
      const node = this.fs.get(`${d}/${cmd}`);
      if (node && node.type === 'file') return { name: cmd, path: `${d}/${cmd}` };
    }
    return { error: null };
  }

  notFound(cmd) {
    if (cmd === 'psql' || PG_WRAPPERS.has(cmd)) {
      return fail(`Command '${cmd}' not found, but can be installed with:\nsudo apt install postgresql-client-common`, 127);
    }
    if (['pg_ctl', 'initdb', 'postgres', 'pg_controldata', 'pg_upgrade', 'pg_waldump', 'pg_rewind'].includes(cmd)) {
      return { stdout: '', stderr: `${cmd}: command not found`, code: 127, sim: this.server.installed ? `[模擬器] 提示：Ubuntu 的 PostgreSQL 伺服器端工具放在 ${profileOf(this.server).binDir}，預設不在 PATH 中。可使用完整路徑，或改用 Debian/Ubuntu 的包裝工具 pg_ctlcluster / pg_lsclusters。` : undefined };
    }
    if (cmd === 'Get-Service' || /^[A-Z][a-z]+-[A-Z]/.test(cmd)) return { stdout: '', stderr: `${cmd}: command not found`, code: 127, sim: '[模擬器] 這是 PowerShell 指令；目前是 Linux Bash 環境。可在上方切換到 Windows 伺服器。' };
    return fail(`${cmd}: command not found`, 127);
  }

  dispatch(cmd, args, stdin, opts) {
    const r = this.resolveCmd(cmd);
    if (r.error) return fail(r.error, 126);
    if (!r.name) return this.notFound(cmd);
    const name = r.name;
    const binDir = profileOf(this.server).binDir;
    if (r.path.startsWith(binDir + '/')) return this.pgBinary(name, args);
    if (r.path === '/usr/share/postgresql-common/pgdg/apt.postgresql.org.sh') return this.pgdgScript(args);
    const scriptNode = this.fs.get(r.path);
    if (scriptNode && !scriptNode.binary && /^#!\/bin\/(ba)?sh/.test(scriptNode.content ?? '') && !r.path.startsWith('/usr/')) return this.runScript(r.path, scriptNode);
    const h = this['c_' + name.replace(/-/g, '_')];
    if (h) return h.call(this, args, stdin, opts);
    if (['awk', 'sed', 'cut', 'tr', 'xargs', 'watch', 'ping', 'curl', 'wget', 'tar', 'gzip', 'ln', 'man', 'source', 'alias', 'unset', 'stat', 'file', 'vmstat', 'iostat', 'lscpu', 'basename', 'dirname', 'sleep', 'rmdir', 'pg_dump', 'pg_dumpall', 'pg_restore', 'pg_basebackup', 'createdb', 'createuser', 'vacuumdb', 'reindexdb', 'pg_createcluster', 'pg_dropcluster'].includes(name)) {
      return unsupported(`${name}（${['pg_dump', 'pg_dumpall', 'pg_restore', 'pg_basebackup'].includes(name) ? '備份還原將於第八章開放' : '此教學階段未模擬'}）`);
    }
    return unsupported(name);
  }

  /** 執行簡單 shell script（逐行執行，不支援流程控制） */
  runScript(path, node) {
    this.emit('script.run', { path });
    let o = '';
    let e = '';
    let code = 0;
    for (const raw of (node.content || '').split('\n')) {
      const l = raw.trim();
      if (!l || l.startsWith('#')) continue;
      if (/^(if|for|while|case|function)\b/.test(l)) return { stdout: o, stderr: e, code: 1, sim: '[模擬器] 腳本中的流程控制（if/for/while）尚未支援模擬，已停止執行。' };
      const r = this.pipeline(l);
      o += r.stdout || '';
      if (r.stderr) e += r.stderr.endsWith('\n') ? r.stderr : r.stderr + '\n';
      code = r.code;
    }
    return { stdout: o, stderr: e, code };
  }

  // ------------------------------------------------------------ 檔案工具

  abs(p) { return this.fs.resolve(p, this.cur.cwd, this.user.home); }

  access(path, want, cmdName, { quiet = false } = {}) {
    const node = this.fs.get(path);
    if (!canTraverse(this.fs, path, this.user)) return { err: `${cmdName}: ${quiet ? '' : `cannot access '${path}': `}Permission denied` };
    if (!node) return { err: null, missing: true };
    if (want && !hasPerm(node, this.user, want)) return { err: 'denied', node };
    return { node };
  }

  content(node) {
    if (node.gen === 'pglog') {
      return serverLogText(this.server, node.logFrom ?? 0);
    }
    if (node.gen === 'syslog') return this.server.journal.map((j) => j.text).join('\n') + '\n';
    if (node.binary) return '\u0000\u0000\u0000ELF\u0002\u0001\u0001 (binary file)\n';
    return node.content ?? '';
  }

  readFile(arg, cmdName) {
    const path = this.abs(arg);
    const a = this.access(path, 'r', cmdName);
    if (a.err && a.err !== 'denied') return { error: `${cmdName}: ${arg}: Permission denied` };
    if (a.missing) return { error: `${cmdName}: ${arg}: No such file or directory` };
    if (a.err === 'denied') return { error: `${cmdName}: ${arg}: Permission denied` };
    if (a.node.type === 'dir') return { error: `${cmdName}: ${arg}: Is a directory` };
    this.emit('fs.read', { path });
    return { text: this.content(a.node), path };
  }

  c_pwd() { return ok(this.cur.cwd + '\n'); }

  c_cd(args) {
    const target = args[0] === undefined || args[0] === '~' ? this.user.home : args[0] === '-' ? (this.cur.oldpwd || this.cur.cwd) : args[0];
    const path = this.abs(target);
    const node = this.fs.get(path);
    if (!canTraverse(this.fs, path, this.user) || (node && node.type === 'dir' && !hasPerm(node, this.user, 'x'))) return fail(`-bash: cd: ${args[0]}: Permission denied`);
    if (!node) return fail(`-bash: cd: ${args[0]}: No such file or directory`);
    if (node.type === 'link') { this.cur.oldpwd = this.cur.cwd; this.cur.cwd = node.target; return ok(); }
    if (node.type !== 'dir') return fail(`-bash: cd: ${args[0]}: Not a directory`);
    this.cur.oldpwd = this.cur.cwd;
    this.cur.cwd = path;
    this.cur.env.PWD = path;
    this.emit('fs.cd', { path });
    return ok();
  }

  sizeOf(node) {
    if (node.type === 'dir') return 4096;
    if (node.type === 'socket' || node.type === 'link') return 0;
    if (node.size) return node.size;
    return new TextEncoder().encode(this.content(node)).length;
  }

  c_ls(args) {
    const flags = new Set();
    const paths = [];
    for (const a of args) {
      if (a.startsWith('--')) { if (a === '--all') flags.add('a'); continue; }
      if (a.startsWith('-') && a.length > 1) for (const ch of a.slice(1)) flags.add(ch); else paths.push(a);
    }
    if (!paths.length) paths.push('.');
    const long = flags.has('l');
    const all = flags.has('a') || flags.has('A');
    const human = flags.has('h');
    let outText = '';
    let errText = '';
    const fmtEntry = (n, name) => {
      if (!long) return name;
      const size = this.sizeOf(n);
      return `${modeString(n)}${n.type === 'dir' ? ' 2' : ' 1'} ${padRight(n.owner, 8)} ${padRight(n.group || n.owner, 8)} ${padLeft(human ? humanSize(size) : size, human ? 4 : 8)} ${fmtLsDate(n.mtime)} ${name}${n.type === 'link' ? ` -> ${n.target}` : ''}${flags.has('F') && n.type === 'dir' ? '/' : ''}`;
    };
    paths.forEach((p, idx) => {
      const path = this.abs(p);
      const node = this.fs.get(path);
      if (!canTraverse(this.fs, path, this.user)) { errText += `ls: cannot access '${p}': Permission denied\n`; return; }
      if (!node) { errText += `ls: cannot access '${p}': No such file or directory\n`; return; }
      if (node.type !== 'dir' || flags.has('d')) { outText += fmtEntry(node, p) + '\n'; return; }
      if (!hasPerm(node, this.user, 'r')) { errText += `ls: cannot open directory '${p}': Permission denied\n`; this.emit('fs.list', { path, ok: false }); return; }
      let entries = this.fs.list(path);
      if (!all) entries = entries.filter((e) => !this.fs.basename(e.path).startsWith('.'));
      if (paths.length > 1) outText += (idx ? '\n' : '') + `${p}:\n`;
      const rows = entries.map((e) => fmtEntry(e, this.fs.basename(e.path)));
      if (long) {
        outText += `total ${entries.length * 4}\n`;
        if (all) rows.unshift(fmtEntry(node, '.'), fmtEntry(this.fs.get(this.fs.parent(path) ?? '/') ?? node, '..'));
        outText += rows.join('\n') + (rows.length ? '\n' : '');
      } else outText += rows.join('  ') + (rows.length ? '\n' : '');
      this.emit('fs.list', { path, ok: true });
    });
    return { stdout: outText, stderr: errText, code: errText ? 2 : 0 };
  }

  c_cat(args, stdin) {
    if (!args.length) return ok(stdin ?? '');
    let o = '';
    let e = '';
    for (const a of args.filter((x) => !x.startsWith('-'))) {
      const r = this.readFile(a, 'cat');
      if (r.error) e += r.error + '\n'; else o += r.text;
    }
    return { stdout: o, stderr: e, code: e ? 1 : 0 };
  }

  c_less(args, stdin) {
    const r = this.c_cat(args, stdin);
    return { ...r, sim: r.code === 0 ? '[模擬器] less 為分頁檢視器（實際環境按 q 離開、/ 搜尋、G 跳到結尾）；此處直接顯示全文。' : undefined };
  }
  c_more(args, stdin) { return this.c_less(args, stdin); }

  numOpt(args, def) {
    let n = def;
    const files = [];
    let follow = false;
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === '-n') n = Number(args[++i]);
      else if (/^-n\d+$/.test(a)) n = Number(a.slice(2));
      else if (/^-\d+$/.test(a)) n = Number(a.slice(1));
      else if (a === '-f' || a === '-F' || a === '--follow') follow = true;
      else if (a.startsWith('-')) { /* ignore */ } else files.push(a);
    }
    return { n, files, follow };
  }

  c_head(args, stdin) {
    const { n, files } = this.numOpt(args, 10);
    if (!files.length) return ok(headText(stdin ?? '', n));
    const r = this.readFile(files[0], 'head');
    return r.error ? fail(r.error) : ok(headText(r.text, n));
  }

  c_tail(args, stdin) {
    const { n, files, follow } = this.numOpt(args, 10);
    if (!files.length) return ok(tailText(stdin ?? '', n));
    const r = this.readFile(files[0], 'tail');
    if (r.error) return fail(r.error);
    this.emit('log.tail', { path: r.path });
    return { ...ok(tailText(r.text, n)), sim: follow ? '[模擬器] tail -f 會持續追蹤新寫入的內容（實際環境按 Ctrl+C 結束）；此處顯示目前的最後幾行，之後可再次執行查看最新內容。' : undefined };
  }

  c_grep(args, stdin) {
    const o = {};
    const rest = [];
    let recursive = false;
    for (const a of args) {
      if (a.startsWith('-') && a.length > 1 && !rest.length) {
        for (const ch of a.slice(1)) { if (ch === 'r' || ch === 'R') recursive = true; else o[ch] = true; }
      } else rest.push(a);
    }
    if (!rest.length) return fail('Usage: grep [OPTION]... PATTERNS [FILE]...', 2);
    const [pattern, ...files] = rest;
    if (this._egrep) o.E = true;
    if (!files.length) {
      const g = grepText(stdin ?? '', pattern, o);
      if (g.error) return fail(g.error, 2);
      return { stdout: g.text, stderr: '', code: g.count ? 0 : 1 };
    }
    let outText = '';
    let errText = '';
    let total = 0;
    const targets = [];
    for (const f of files) {
      const path = this.abs(f);
      const node = this.fs.get(path);
      if (node?.type === 'dir') {
        if (!recursive) { errText += `grep: ${f}: Is a directory\n`; continue; }
        for (const n of this.fs.walk(path)) if (n.type === 'file' && !n.binary) targets.push({ label: n.path, path: n.path });
      } else targets.push({ label: f, path: f });
    }
    const multi = targets.length > 1 || recursive;
    for (const t of targets) {
      const r = this.readFile(t.path, 'grep');
      if (r.error) { errText += r.error + '\n'; continue; }
      const g = grepText(r.text, pattern, o);
      if (g.error) return fail(g.error, 2);
      total += g.count;
      if (o.c) outText += multi ? `${t.label}:${g.count}\n` : g.text;
      else outText += multi ? lines(g.text).map((l) => `${t.label}:${l}`).join('\n') + (g.count ? '\n' : '') : g.text;
    }
    return { stdout: outText, stderr: errText, code: total ? 0 : 1 };
  }
  c_egrep(args, stdin) { this._egrep = true; try { return this.c_grep(args, stdin); } finally { this._egrep = false; } }

  c_wc(args, stdin) {
    const files = args.filter((a) => !a.startsWith('-'));
    const text = files.length ? this.readFile(files[0], 'wc').text ?? '' : stdin ?? '';
    const l = lines(text).length;
    if (args.includes('-l')) return ok(`${l}${files.length ? ' ' + files[0] : ''}\n`);
    const w = text.split(/\s+/).filter(Boolean).length;
    return ok(`${padLeft(l, 7)} ${padLeft(w, 7)} ${padLeft(text.length, 7)}${files.length ? ' ' + files[0] : ''}\n`);
  }

  c_sort(args, stdin) {
    let l = lines(stdin ?? '');
    if (args.includes('-n')) l.sort((a, b) => parseFloat(a) - parseFloat(b)); else l.sort();
    if (args.includes('-r')) l.reverse();
    return ok(join(l));
  }
  c_uniq(args, stdin) {
    const l = lines(stdin ?? '');
    return ok(join(l.filter((x, i) => i === 0 || x !== l[i - 1])));
  }

  c_echo(args) {
    let nl = true;
    if (args[0] === '-n') { nl = false; args = args.slice(1); }
    if (args[0] === '-e') args = args.slice(1);
    return ok(args.join(' ') + (nl ? '\n' : ''));
  }

  c_env() {
    this.emit('env.view', {});
    return ok(Object.entries(this.cur.env).map(([k, v]) => `${k}=${v}`).join('\n') + '\n');
  }
  c_printenv(args) {
    if (args[0]) { this.emit('env.view', { name: args[0] }); return this.cur.env[args[0]] !== undefined ? ok(this.cur.env[args[0]] + '\n') : { stdout: '', stderr: '', code: 1 }; }
    return this.c_env();
  }

  c_export(args) {
    for (const a of args) {
      const [k, ...v] = a.split('=');
      if (v.length) this.cur.env[k] = v.join('=');
      if (k === 'PATH') this.emit('env.path', { value: this.cur.env.PATH });
    }
    return ok();
  }

  c_which(args) {
    let o = '';
    let code = 0;
    for (const a of args.filter((x) => !x.startsWith('-'))) {
      const r = this.resolveCmd(a);
      if (r.name && !BUILTINS.has(a)) o += r.path + '\n'; else code = 1;
    }
    this.emit('which', { args });
    return { stdout: o, stderr: '', code };
  }
  c_type(args) {
    const a = args[0];
    if (BUILTINS.has(a)) return ok(`${a} is a shell builtin\n`);
    const r = this.resolveCmd(a);
    return r.name ? ok(`${a} is ${r.path}\n`) : fail(`-bash: type: ${a}: not found`);
  }

  c_whoami() { this.emit('whoami', {}); return ok(this.cur.user + '\n'); }

  c_id(args) {
    const name = args.find((a) => !a.startsWith('-')) ?? this.cur.user;
    const u = linuxUser(this.server, name);
    if (!u) return fail(`id: '${name}': no such user`);
    const gid = { root: 0, dba: 1000, postgres: 113 }[name];
    const gidOf = { root: 0, adm: 4, sudo: 27, 'ssl-cert': 110, dba: 1000, postgres: 113 };
    this.emit('id', { target: name });
    return ok(`uid=${u.uid}(${name}) gid=${gid}(${u.groups[0]}) groups=${u.groups.map((g) => `${gidOf[g]}(${g})`).join(',')}\n`);
  }

  c_hostname(args) {
    this.emit('hostname', {});
    if (args.includes('-I') || args.includes('-i')) return ok(`${this.server.ip} \n`);
    return ok(this.server.hostname + '\n');
  }

  c_uname(args) {
    if (args.includes('-a')) return ok(`Linux ${this.server.hostname} 6.8.0-87-generic #88-Ubuntu SMP PREEMPT_DYNAMIC x86_64 x86_64 x86_64 GNU/Linux\n`);
    if (args.includes('-r')) return ok('6.8.0-87-generic\n');
    return ok('Linux\n');
  }
  c_lsb_release() { return ok('Distributor ID:\tUbuntu\nDescription:\tUbuntu 24.04.3 LTS\nRelease:\t24.04\nCodename:\tnoble\n'); }
  c_date() { return ok(`${fmtSystemd(this.world.now)}\n`); }
  c_uptime() { return ok(` ${fmtSystemd(this.world.now).split(' ')[2]} up 12 days,  3:04,  1 user,  load average: ${(cpuPct(this.server) / 40).toFixed(2)}, 0.05, 0.01\n`); }
  c_nproc() { return ok(`${this.server.env === 'PROD' ? 16 : 4}\n`); }

  c_clear() { return { stdout: '', stderr: '', code: 0, clear: true }; }
  c_history() { return ok(this.history.map((h, i) => `${padLeft(i + 1, 5)}  ${h}`).join('\n') + '\n'); }
  c_help() {
    return { stdout: '', stderr: '', code: 0, sim: '[模擬器] 支援的 Linux 指令：pwd ls cd cat less head tail grep wc sort echo env export which whoami id hostname uname date\n  sudo su exit systemctl journalctl ps pgrep top free df du ss find chmod chown mkdir touch cp mv rm nano vi\n  apt apt-get dpkg kill ip ufw tee lsb_release nproc clear history\n  PostgreSQL：psql pg_lsclusters pg_ctlcluster pg_isready，以及 /usr/lib/postgresql/17/bin/ 下的 pg_ctl、pg_controldata\n  支援 | 管線、&& 、; 、> / >> 重新導向、2>/dev/null' };
  }

  c_exit() {
    if (this.frames.length > 1) {
      const f = this.frames.pop();
      this.emit('shell.exit', { from: f.user });
      return ok('logout\n', { frameChanged: true });
    }
    return { stdout: '', stderr: '', code: 0, sim: '[模擬器] 這是主要登入 Shell（SSH 工作階段），此處不會中斷連線。' };
  }
  c_logout() { return this.c_exit(); }

  // ------------------------------------------------------------ 身分切換

  c_sudo(args, stdin, opts) {
    if (this.cur.user !== 'root' && !this.user.groups.includes('sudo')) {
      return fail(`${this.cur.user} is not in the sudoers file.  This incident will be reported.`);
    }
    let target = 'root';
    let login = false;
    const rest = [...args];
    while (rest.length && rest[0].startsWith('-')) {
      const a = rest.shift();
      if (a === '-u') target = rest.shift();
      else if (a.startsWith('-u') && a.length > 2) target = a.slice(2);
      else if (a === '-i' || a === '--login') login = true;
      else if (a === '-iu') { login = true; target = rest.shift(); }
      else if (a === '-l') return ok(`Matching Defaults entries for ${this.cur.user} on ${this.server.hostname}:\n    env_reset, mail_badpass, secure_path=/usr/local/sbin\\:/usr/local/bin\\:/usr/sbin\\:/usr/bin\\:/sbin\\:/bin\\:/snap/bin, use_pty\n\nUser ${this.cur.user} may run the following commands on ${this.server.hostname}:\n    (ALL : ALL) ALL\n`);
      else if (a === '-s') login = true;
      else if (a === '-E' || a === '-H') { /* ignore */ }
      else return fail(`sudo: invalid option -- '${a.replace(/^-+/, '')}'`);
    }
    if (!linuxUser(this.server, target)) return fail(`sudo: unknown user ${target}\nsudo: error initializing audit plugin sudoers_audit`);
    this.emit('sudo', { target, login, cmd: rest[0] ?? null });
    if (!rest.length) {
      if (!login) return fail('usage: sudo -h | -K | -k | -V\nusage: sudo -v [-ABknS] [-g group] [-h host] [-p prompt] [-u user]\nusage: sudo [-ABbEHnPS] [-C num] [-D directory] [-g group] [-h host] [-p prompt] [-R directory] [-T timeout] [-u user] [VAR=value] [-i | -s] [command [arg ...]]');
      this.frames.push(this.frame(target));
      this.emit('shell.switch', { to: target, via: 'sudo -i' });
      return ok('', { frameChanged: true });
    }
    const savedPath = this.cur.env.PATH;
    this.cur.env.PATH = DEFAULT_PATH.replace(':/usr/games:/usr/local/games', '');
    try {
      return this.runAs(target, rest, stdin, { ...opts, viaSudo: true });
    } finally {
      this.cur.env.PATH = savedPath;
    }
  }

  c_su(args) {
    const login = args.includes('-') || args.includes('-l') || args.includes('--login');
    const target = args.find((a) => !a.startsWith('-')) ?? 'root';
    if (!linuxUser(this.server, target)) return fail(`su: user ${target} does not exist or the user entry does not contain all the required fields`);
    if (this.cur.user !== 'root') {
      this.emit('su.denied', { target });
      return {
        stdout: '', stderr: '', code: 1,
        prompt: { text: 'Password: ', mask: true, handler: () => ({ lines: [{ text: 'su: Authentication failure', cls: 'err' }, { text: `[模擬器] 提示：Ubuntu 的 ${target} 帳號預設沒有可用密碼（鎖定），請改用 sudo -i -u ${target} 或 sudo su - ${target}。`, cls: 'sim' }] }) },
      };
    }
    const f = this.frame(target, login ? null : this.cur.cwd);
    this.frames.push(f);
    this.emit('shell.switch', { to: target, via: 'su' });
    return ok('', { frameChanged: true });
  }

  // ------------------------------------------------------------ 權限修改

  c_chmod(args) {
    const rec = args.includes('-R');
    const rest = args.filter((a) => a !== '-R' && a !== '-v');
    if (rest.length < 2) return fail("chmod: missing operand\nTry 'chmod --help' for more information.");
    const [spec, ...files] = rest;
    let err = '';
    for (const f of files) {
      const path = this.abs(f);
      const node = this.fs.get(path);
      if (!canTraverse(this.fs, path, this.user)) { err += `chmod: cannot access '${f}': Permission denied\n`; continue; }
      if (!node) { err += `chmod: cannot access '${f}': No such file or directory\n`; continue; }
      if (this.cur.user !== 'root' && node.owner !== this.cur.user) { err += `chmod: changing permissions of '${f}': Operation not permitted\n`; continue; }
      const targets = rec ? this.fs.walk(path) : [node];
      for (const n of targets) {
        const m = parseChmod(spec, n.mode);
        if (m === null) return fail(`chmod: invalid mode: '${spec}'\nTry 'chmod --help' for more information.`);
        n.mode = m;
      }
      this.emit('fs.chmod', { path, mode: node.mode.toString(8), recursive: rec });
    }
    return { stdout: '', stderr: err, code: err ? 1 : 0 };
  }

  c_chown(args) {
    const rec = args.includes('-R');
    const rest = args.filter((a) => a !== '-R' && a !== '-v');
    if (rest.length < 2) return fail("chown: missing operand\nTry 'chown --help' for more information.");
    const [spec, ...files] = rest;
    const [u, g] = spec.split(/[:.]/);
    if (u && !linuxUser(this.server, u)) return fail(`chown: invalid user: '${spec}'`);
    if (g && !['root', 'adm', 'sudo', 'dba', 'postgres', 'ssl-cert'].includes(g)) return fail(`chown: invalid group: '${spec}'`);
    let err = '';
    for (const f of files) {
      const path = this.abs(f);
      const node = this.fs.get(path);
      if (!node) { err += `chown: cannot access '${f}': No such file or directory\n`; continue; }
      if (this.cur.user !== 'root') { err += `chown: changing ownership of '${f}': Operation not permitted\n`; continue; }
      for (const n of rec ? this.fs.walk(path) : [node]) {
        if (u) n.owner = u;
        if (g) n.group = g; else if (spec.endsWith(':') && u) n.group = linuxUser(this.server, u).groups[0];
      }
      this.emit('fs.chown', { path, owner: node.owner, group: node.group, recursive: rec });
    }
    return { stdout: '', stderr: err, code: err ? 1 : 0 };
  }

  c_mkdir(args) {
    const p = args.includes('-p');
    let err = '';
    for (const f of args.filter((a) => !a.startsWith('-'))) {
      const path = this.abs(f);
      if (this.fs.get(path)) { if (!p) err += `mkdir: cannot create directory '${f}': File exists\n`; continue; }
      const parent = this.fs.parent(path);
      let anc = parent;
      while (anc && !this.fs.get(anc)) { if (!p) break; anc = this.fs.parent(anc); }
      const pnode = this.fs.get(anc);
      if (!p && !this.fs.get(parent)) { err += `mkdir: cannot create directory '${f}': No such file or directory\n`; continue; }
      if (!pnode || !hasPerm(pnode, this.user, 'w') || !canTraverse(this.fs, path, this.user)) { err += `mkdir: cannot create directory '${f}': Permission denied\n`; continue; }
      this.fs.mkdirp(path, this.cur.user, this.user.groups[0], 0o755);
      this.emit('fs.mkdir', { path });
    }
    return { stdout: '', stderr: err, code: err ? 1 : 0 };
  }

  c_touch(args) {
    let err = '';
    for (const f of args.filter((a) => !a.startsWith('-'))) {
      const path = this.abs(f);
      const node = this.fs.get(path);
      if (node) { if (hasPerm(node, this.user, 'w')) node.mtime = this.world.now; else err += `touch: cannot touch '${f}': Permission denied\n`; continue; }
      const parent = this.fs.get(this.fs.parent(path));
      if (!parent) { err += `touch: cannot touch '${f}': No such file or directory\n`; continue; }
      if (!hasPerm(parent, this.user, 'w')) { err += `touch: cannot touch '${f}': Permission denied\n`; continue; }
      this.fs.file(path, '', this.cur.user, this.user.groups[0], 0o664);
    }
    return { stdout: '', stderr: err, code: err ? 1 : 0 };
  }

  c_cp(args) {
    const pres = args.some((a) => /^-[a-z]*[pa]/.test(a));
    const rest = args.filter((a) => !a.startsWith('-'));
    if (rest.length < 2) return fail("cp: missing destination file operand");
    const [src, dst] = rest;
    const r = this.readFile(src, 'cp');
    if (r.error) return fail(r.error.replace('cp: ', "cp: cannot open '").replace(/: Permission denied$/, "' for reading: Permission denied"));
    let path = this.abs(dst);
    if (this.fs.isDir(path)) path = `${path}/${this.fs.basename(r.path)}`;
    const parent = this.fs.get(this.fs.parent(path));
    if (!parent) return fail(`cp: cannot create regular file '${dst}': No such file or directory`);
    const existing = this.fs.get(path);
    if ((existing && !hasPerm(existing, this.user, 'w')) || (!existing && !hasPerm(parent, this.user, 'w'))) return fail(`cp: cannot create regular file '${dst}': Permission denied`);
    const srcNode = this.fs.get(r.path);
    this.fs.file(path, srcNode.gen ? r.text : srcNode.content, pres ? srcNode.owner : this.cur.user, pres ? srcNode.group : this.user.groups[0], pres ? srcNode.mode : srcNode.mode & 0o775);
    this.emit('fs.copy', { from: r.path, to: path });
    return ok();
  }

  c_mv(args) {
    const rest = args.filter((a) => !a.startsWith('-'));
    if (rest.length < 2) return fail('mv: missing destination file operand');
    const src = this.abs(rest[0]);
    let dst = this.abs(rest[1]);
    const node = this.fs.get(src);
    if (!node) return fail(`mv: cannot stat '${rest[0]}': No such file or directory`);
    const sp = this.fs.get(this.fs.parent(src));
    if (!hasPerm(sp, this.user, 'w')) return fail(`mv: cannot move '${rest[0]}' to '${rest[1]}': Permission denied`);
    if (this.fs.isDir(dst)) dst = `${dst}/${this.fs.basename(src)}`;
    const dp = this.fs.get(this.fs.parent(dst));
    if (!dp || !hasPerm(dp, this.user, 'w')) return fail(`mv: cannot move '${rest[0]}' to '${rest[1]}': Permission denied`);
    for (const n of this.fs.walk(src)) {
      const np = dst + n.path.slice(src.length);
      this.fs.put(np, { ...n });
    }
    this.fs.remove(src);
    this.emit('fs.move', { from: src, to: dst });
    return ok();
  }

  c_rm(args) {
    const flags = args.filter((a) => a.startsWith('-')).join('');
    const rec = /r|R/.test(flags);
    const force = /f/.test(flags);
    let err = '';
    for (const f of args.filter((a) => !a.startsWith('-'))) {
      const path = this.abs(f);
      const node = this.fs.get(path);
      if (!node) { if (!force) err += `rm: cannot remove '${f}': No such file or directory\n`; continue; }
      if (path === '/') { err += "rm: it is dangerous to operate recursively on '/'\nrm: use --no-preserve-root to override this failsafe\n"; continue; }
      if (node.type === 'dir' && !rec) { err += `rm: cannot remove '${f}': Is a directory\n`; continue; }
      const parent = this.fs.get(this.fs.parent(path));
      if (!hasPerm(parent, this.user, 'w') || !canTraverse(this.fs, path, this.user)) { err += `rm: cannot remove '${f}': Permission denied\n`; continue; }
      const dataDir = profileOf(this.server).dataDir;
      const hitsData = path === dataDir || path.startsWith(dataDir + '/') || dataDir.startsWith(path + '/');
      this.fs.remove(path);
      this.emit('fs.remove', { path, recursive: rec, dataDir: hitsData });
      if (hitsData && this.server.installed) {
        this.server.dataDestroyed = true;
        log(this.world, this.server, 'PANIC:  could not open file "global/pg_control": No such file or directory');
        if (this.server.service.state === 'running') {
          for (const c of this.server.connections) if (c.player) this.server.terminatedPids = [...(this.server.terminatedPids || []), c.pid];
          this.server.connections = [];
          this.server.service.state = 'failed';
          this.server.service.failReason = 'data_removed';
          emit(this.world, this.server, 'service.failed', { reason: 'data_removed' });
        }
        err += '';
        return { stdout: '', stderr: err, code: 0, sim: '[模擬器] 你剛剛刪除了 PostgreSQL 資料目錄（PGDATA）！資料庫已毀損，在真實環境中只能從備份還原。（可在「設定」重置模擬環境）' };
      }
    }
    return { stdout: '', stderr: err, code: err ? 1 : 0 };
  }

  c_tee(args, stdin) {
    const append = args.includes('-a');
    let err = '';
    for (const f of args.filter((a) => !a.startsWith('-'))) {
      const path = this.abs(f);
      const node = this.fs.get(path);
      const parent = this.fs.get(this.fs.parent(path));
      if ((node && !hasPerm(node, this.user, 'w')) || (!node && (!parent || !hasPerm(parent, this.user, 'w')))) { err += `tee: ${f}: Permission denied\n`; continue; }
      if (node) { node.content = (append ? node.content ?? '' : '') + (stdin ?? ''); node.mtime = this.world.now; } else this.fs.file(path, stdin ?? '', this.cur.user, this.user.groups[0], 0o644);
      this.emit('fs.write', { path });
    }
    return { stdout: stdin ?? '', stderr: err, code: err ? 1 : 0 };
  }

  editor(args, name) {
    const f = args.find((a) => !a.startsWith('-') && !a.startsWith('+'));
    if (!f) return unsupported(`${name}（請指定檔案，例如 ${name} /etc/postgresql/17/main/pg_hba.conf）`);
    const path = this.abs(f);
    const node = this.fs.get(path);
    const user = this.user;
    if (!canTraverse(this.fs, path, user)) return fail(`[ Error reading ${f}: Permission denied ]`);
    if (node && node.type === 'dir') return fail(`[ "${f}" is a directory ]`);
    if (node && !hasPerm(node, user, 'r')) return fail(`[ Error reading ${f}: Permission denied ]`);
    const parent = this.fs.get(this.fs.parent(path));
    const canWrite = node ? hasPerm(node, user, 'w') : !!parent && hasPerm(parent, user, 'w');
    this.emit('fs.open', { path, canWrite });
    return {
      stdout: '', stderr: '', code: 0,
      editor: {
        path, title: `${name} ${f}`, content: node ? this.content(node) : '', readonly: !canWrite, user: user.name,
        save: (text) => {
          const n = this.fs.get(path);
          if (!(n ? hasPerm(n, user, 'w') : parent && hasPerm(parent, user, 'w'))) return { ok: false, message: `[ Error writing ${f}: Permission denied ]` };
          if (n) { n.content = text; n.mtime = this.world.now; } else this.fs.file(path, text, user.name, user.groups[0], 0o644);
          this.emit('fs.write', { path, via: 'editor' });
          this.engine.afterChange?.(this.server);
          return { ok: true, message: `[ Wrote ${lines(text).length} lines ]` };
        },
      },
    };
  }
  c_nano(args) { return this.editor(args, 'nano'); }
  c_vi(args) { return this.editor(args, 'vi'); }
  c_vim(args) { return this.editor(args, 'vim'); }

  c_find(args) {
    let start = '.';
    let i = 0;
    if (args[0] && !args[0].startsWith('-')) { start = args[0]; i = 1; }
    let nameRe = null;
    let type = null;
    let maxdepth = Infinity;
    for (; i < args.length; i++) {
      const a = args[i];
      if (a === '-name' || a === '-iname') { const g = args[++i]; nameRe = new RegExp('^' + g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', a === '-iname' ? 'i' : ''); }
      else if (a === '-type') type = args[++i];
      else if (a === '-maxdepth') maxdepth = Number(args[++i]);
      else if (a === '-print') { /* default */ }
      else return unsupported(`find 選項 ${a}`);
    }
    const root = this.abs(start);
    if (!this.fs.get(root)) return fail(`find: '${start}': No such file or directory`);
    const user = this.user;
    const outL = [];
    const errL = [];
    const depthOf = (p) => (p === root ? 0 : p.slice(root === '/' ? 0 : root.length).split('/').filter(Boolean).length);
    const visit = (path) => {
      const node = this.fs.get(path);
      const d = depthOf(path);
      if ((!nameRe || nameRe.test(this.fs.basename(path) || '/')) && (!type || (type === 'f' && node.type === 'file') || (type === 'd' && node.type === 'dir'))) {
        outL.push(start.startsWith('/') ? path : path === root ? start : start.replace(/\/$/, '') + path.slice(root.length));
      }
      if (node.type !== 'dir' || d >= maxdepth) return;
      if (!hasPerm(node, user, 'r') || !hasPerm(node, user, 'x')) { errL.push(`find: '${path}': Permission denied`); return; }
      for (const c of this.fs.list(path)) visit(c.path);
    };
    visit(root);
    this.emit('fs.find', { root, pattern: nameRe?.source ?? null, found: outL.length, denied: errL.length });
    return { stdout: join(outL), stderr: join(errL), code: errL.length ? 1 : 0 };
  }

  c_locate() { return fail("Command 'locate' not found, but can be installed with:\nsudo apt install plocate", 127); }

  // ------------------------------------------------------------ 系統資源

  procList() {
    const s = this.server;
    const p = profileOf(s);
    const procs = [
      { user: 'root', pid: 1, ppid: 0, cmd: '/sbin/init', start: '11月19', cpu: 0, mem: 0.1, rss: 12800 },
      { user: 'root', pid: 412, ppid: 1, cmd: '/usr/lib/systemd/systemd-journald', start: '11月19', cpu: 0, mem: 0.2, rss: 30212 },
      { user: 'root', pid: 803, ppid: 1, cmd: 'sshd: /usr/sbin/sshd -D [listener] 0 of 10-100 startups', start: '11月19', cpu: 0, mem: 0.1, rss: 9120 },
      { user: 'root', pid: 811, ppid: 1, cmd: '/usr/sbin/cron -f -P', start: '11月19', cpu: 0, mem: 0, rss: 2800 },
      { user: 'dba', pid: 1502, ppid: 1490, cmd: '-bash', start: '09:00', cpu: 0, mem: 0, rss: 5300 },
    ];
    if (s.service.state === 'running') {
      const pm = s.service.pid;
      const mem = Number(effective(s, 'shared_buffers')) * 8 / 1024 / 1024 / (s.env === 'PROD' ? 64 : 16) * 100 * 0.1;
      procs.push({ user: 'postgres', pid: pm, ppid: 1, cmd: `${p.binDir}/postgres -D ${p.dataDir} -c config_file=${p.confDir}/postgresql.conf`, start: '09:00', cpu: 0, mem: +mem.toFixed(1), rss: 31000 });
      for (const [t, pid] of Object.entries(s.bgPids)) procs.push({ user: 'postgres', pid, ppid: pm, cmd: `postgres: ${p.clusterName}: ${t} `, start: '09:00', cpu: 0, mem: 0.1, rss: 8000 });
      for (const c of s.connections) {
        const where = c.clientAddr ? `${c.clientAddr}(${c.clientPort})` : '[local]';
        const st = c.state === 'active' ? (c.query.split(/\s+/)[0] || 'SELECT').toUpperCase() : c.state;
        procs.push({ user: 'postgres', pid: c.pid, ppid: pm, cmd: `postgres: ${p.clusterName}: ${c.user} ${c.db} ${where} ${st}`, start: '10:12', cpu: c.state === 'active' ? 6.5 : 0, mem: 0.1, rss: 14000 });
      }
    }
    return procs;
  }

  c_ps(args) {
    const a = args.join(' ');
    const procs = this.procList();
    this.emit('proc.list', { args: a });
    if (/aux|-aux|axu/.test(a) || a === '' || a === '-e') {
      const head = 'USER         PID %CPU %MEM    VSZ   RSS TTY      STAT START   TIME COMMAND';
      const rows = procs.map((p) => `${padRight(p.user, 8)} ${padLeft(p.pid, 7)} ${padLeft(p.cpu.toFixed(1), 4)} ${padLeft(p.mem.toFixed(1), 4)} ${padLeft(220000, 6)} ${padLeft(p.rss, 5)} ?        Ss   ${padRight(p.start, 5)}   0:00 ${p.cmd}`);
      rows.push(`${padRight(this.cur.user, 8)} ${padLeft(9999, 7)}  0.0  0.0  11000  4400 pts/0    R+   10:15   0:00 ps ${a}`);
      return ok([head, ...rows].join('\n') + '\n');
    }
    if (/-ef|-fe|-f/.test(a)) {
      let list = procs;
      const um = a.match(/-u\s*(\S+)|-fu\s*(\S+)/);
      if (um) list = procs.filter((p) => p.user === (um[1] || um[2]));
      const head = 'UID          PID    PPID  C STIME TTY          TIME CMD';
      return ok([head, ...list.map((p) => `${padRight(p.user, 8)} ${padLeft(p.pid, 7)} ${padLeft(p.ppid, 7)}  0 ${padRight(p.start, 5)} ?        00:00:00 ${p.cmd}`)].join('\n') + '\n');
    }
    const cm = a.match(/-C\s*(\S+)/);
    if (cm) {
      const list = procs.filter((p) => p.cmd.includes(cm[1]));
      return ok(['    PID TTY          TIME CMD', ...list.map((p) => `${padLeft(p.pid, 7)} ?        00:00:00 ${cm[1]}`)].join('\n') + '\n');
    }
    return unsupported(`ps ${a}（可使用 ps aux 或 ps -ef）`);
  }

  c_pgrep(args) {
    const pat = args.filter((a) => !a.startsWith('-')).pop();
    const full = args.includes('-a') || args.includes('-l');
    const um = args.indexOf('-u');
    let list = this.procList();
    if (um >= 0) list = list.filter((p) => p.user === args[um + 1]);
    if (pat && pat !== args[um + 1]) list = list.filter((p) => p.cmd.includes(pat));
    this.emit('proc.list', { args: 'pgrep ' + args.join(' ') });
    return list.length ? ok(list.map((p) => (full ? `${p.pid} ${p.cmd}` : `${p.pid}`)).join('\n') + '\n') : { stdout: '', stderr: '', code: 1 };
  }

  c_top(args) {
    const s = this.server;
    const m = memInfo(s);
    const cpu = cpuPct(s);
    const mib = (b) => (b / 2 ** 20).toFixed(1);
    const head = [
      `top - ${fmtSystemd(this.world.now).split(' ')[2]} up 12 days,  3:04,  1 user,  load average: ${(cpu / 25).toFixed(2)}, ${(cpu / 30).toFixed(2)}, ${(cpu / 40).toFixed(2)}`,
      `Tasks: ${140 + this.procList().length} total,   1 running, ${139 + this.procList().length} sleeping,   0 stopped,   0 zombie`,
      `%Cpu(s): ${padLeft((cpu * 0.8).toFixed(1), 4)} us, ${padLeft((cpu * 0.2).toFixed(1), 4)} sy,  0.0 ni, ${padLeft((100 - cpu).toFixed(1), 4)} id,  0.2 wa,  0.0 hi,  0.0 si,  0.0 st`,
      `MiB Mem : ${padLeft(mib(m.total), 8)} total, ${padLeft(mib(m.free), 8)} free, ${padLeft(mib(m.used), 8)} used, ${padLeft(mib(m.cache + m.shared), 8)} buff/cache`,
      `MiB Swap: ${padLeft(mib(m.swapTotal), 8)} total, ${padLeft(mib(m.swapTotal), 8)} free,      0.0 used. ${padLeft(mib(m.total - m.used), 8)} avail Mem`,
      '',
      '    PID USER      PR  NI    VIRT    RES    SHR S  %CPU  %MEM     TIME+ COMMAND',
    ];
    const procs = this.procList().sort((a, b) => b.cpu - a.cpu).slice(0, 15).map((p) => `${padLeft(p.pid, 7)} ${padRight(p.user, 8)}  20   0  220000 ${padLeft(p.rss, 6)}  12000 ${p.cpu > 0 ? 'R' : 'S'} ${padLeft(p.cpu.toFixed(1), 5)} ${padLeft(p.mem.toFixed(1), 5)}   0:00.12 ${p.cmd.startsWith('postgres:') || p.cmd.includes('/postgres ') ? 'postgres' : p.cmd.split(/\s+/)[0].split('/').pop()}`);
    this.emit('res.cpu', {});
    this.emit('res.mem', { via: 'top' });
    const batch = args.some((a) => /b/.test(a));
    return { ...ok([...head, ...procs].join('\n') + '\n'), sim: batch ? undefined : '[模擬器] top 為即時更新畫面（按 q 離開，按 P 依 CPU 排序、M 依記憶體排序）；此處顯示一次快照，等同 top -b -n 1。' };
  }
  c_htop() { return fail("Command 'htop' not found, but can be installed with:\nsudo apt install htop", 127); }

  c_free(args) {
    const m = memInfo(this.server);
    const h = args.includes('-h');
    const g = args.includes('-g');
    const f = (b) => (h ? humanSize(b).replace(/([KMGT])$/, '$1i').replace(/^0$/, '0B') : g ? String(Math.round(b / 2 ** 30)) : args.includes('-m') ? String(Math.round(b / 2 ** 20)) : String(Math.round(b / 1024)));
    this.emit('res.mem', { via: 'free' });
    const W = 12;
    return ok([
      `${' '.repeat(15)}${padLeft('total', W)}${padLeft('used', W)}${padLeft('free', W)}${padLeft('shared', W)}${padLeft('buff/cache', W)}${padLeft('available', W)}`,
      `Mem:${' '.repeat(11)}${padLeft(f(m.total), W)}${padLeft(f(m.used), W)}${padLeft(f(m.free), W)}${padLeft(f(m.shared), W)}${padLeft(f(m.cache + m.shared), W)}${padLeft(f(m.total - m.used), W)}`,
      `Swap:${' '.repeat(10)}${padLeft(f(m.swapTotal), W)}${padLeft(h ? '0B' : '0', W)}${padLeft(f(m.swapTotal), W)}`,
    ].join('\n') + '\n');
  }

  c_df(args) {
    const h = args.includes('-h') || args.includes('-hT') || args.includes('-Th');
    const T = args.some((a) => /T/.test(a));
    const path = args.find((a) => !a.startsWith('-'));
    let mounts = diskUsage(this.server);
    if (path) {
      const abs = this.abs(path);
      const m = [...mounts].sort((a, b) => b.mount.length - a.mount.length).find((x) => abs === x.mount || abs.startsWith(x.mount === '/' ? '/' : x.mount + '/'));
      mounts = m ? [m] : [];
    }
    const f = (b) => (h ? humanSize(b) : String(Math.round(b / 1024)));
    const head = `Filesystem     ${T ? 'Type ' : ''}${h ? ' Size  Used Avail' : '1K-blocks      Used Available'} Use% Mounted on`;
    const rows = [];
    if (!path) rows.push(`tmpfs          ${T ? 'tmpfs' : ''}${h ? '  1.6G  1.2M  1.6G' : '  1638400      1228   1637172'}   1% /run`);
    for (const m of mounts) rows.push(`${padRight(m.dev, 14)} ${T ? padRight(m.fstype, 5) : ''}${padLeft(f(m.size), h ? 5 : 9)} ${padLeft(f(m.used), h ? 5 : 9)} ${padLeft(f(m.avail), h ? 5 : 9)} ${padLeft(m.pct + '%', 4)} ${m.mount}`);
    this.emit('res.disk', { via: 'df', path: path ?? null });
    return ok([head, ...rows].join('\n') + '\n');
  }

  dirBytes(path) {
    const s = this.server;
    const p = profileOf(s);
    if (path === p.dataDir) return clusterBytes(s);
    if (path === `${p.dataDir}/pg_wal`) return walBytes(s);
    if (path === `${p.dataDir}/base`) return Object.values(s.catalog?.databases ?? {}).reduce((a, d) => a + dbBytes(d), 0);
    const m = path.match(new RegExp(`^${p.dataDir.replace(/\//g, '\\/')}/base/(\\d+)$`));
    if (m) { const d = Object.values(s.catalog.databases).find((x) => String(x.oid) === m[1]); if (d) return dbBytes(d); }
    if (path === '/var/lib/postgresql' || path === `/var/lib/postgresql/${p.major}`) return clusterBytes(s) + 8192;
    let b = 0;
    for (const n of this.fs.walk(path)) if (n.type === 'file') b += this.sizeOf(n);
    return b + 4096;
  }

  c_du(args) {
    const s = args.some((a) => /s/.test(a) && a.startsWith('-'));
    const h = args.some((a) => /h/.test(a) && a.startsWith('-'));
    const md = args.find((a) => a.startsWith('--max-depth='));
    const paths = args.filter((a) => !a.startsWith('-'));
    if (!paths.length) paths.push('.');
    const f = (b) => (h ? humanSize(b) : String(Math.ceil(b / 1024)));
    let o = '';
    let e = '';
    for (const pth of paths) {
      const abs = this.abs(pth);
      const node = this.fs.get(abs);
      if (!node) { e += `du: cannot access '${pth}': No such file or directory\n`; continue; }
      const denied = this.fs.walk(abs).filter((n) => n.type === 'dir' && (!hasPerm(n, this.user, 'r') || !hasPerm(n, this.user, 'x')));
      if (denied.length && this.cur.user !== 'root') {
        for (const d of denied.slice(0, 3)) e += `du: cannot read directory '${d.path}': Permission denied\n`;
        o += `${f(4096)}\t${pth}\n`;
        this.emit('res.du', { path: abs, ok: false });
        continue;
      }
      if (md || !s) {
        for (const c of this.fs.list(abs).filter((n) => n.type === 'dir')) o += `${f(this.dirBytes(c.path))}\t${pth.replace(/\/$/, '')}/${this.fs.basename(c.path)}\n`;
      }
      o += `${f(this.dirBytes(abs))}\t${pth}\n`;
      this.emit('res.du', { path: abs, ok: true });
    }
    return { stdout: o, stderr: e, code: e ? 1 : 0 };
  }

  c_ss(args) {
    const a = args.join('');
    const s = this.server;
    const listening = /l/.test(a);
    const showProc = /p/.test(a);
    const root = this.cur.user === 'root';
    const port = Number(s.installed ? effective(s, 'port') : 5432);
    const rows = [];
    const proc = (name, pid, fd, owner) => (showProc && (root || this.cur.user === owner) ? `users:(("${name}",pid=${pid},fd=${fd}))` : '');
    rows.push(['LISTEN', '0', '4096', '127.0.0.53%lo:53', '0.0.0.0:*', proc('systemd-resolve', 655, 14, 'systemd-resolve')]);
    rows.push(['LISTEN', '0', '4096', '0.0.0.0:22', '0.0.0.0:*', proc('sshd', 803, 3, 'root')]);
    if (s.service.state === 'running') {
      const la = String(effective(s, 'listen_addresses'));
      const pm = s.service.pid;
      if (la === '*' || la.includes('0.0.0.0')) {
        rows.push(['LISTEN', '0', '200', `0.0.0.0:${port}`, '0.0.0.0:*', proc('postgres', pm, 6, 'postgres')]);
        rows.push(['LISTEN', '0', '200', `[::]:${port}`, '[::]:*', proc('postgres', pm, 7, 'postgres')]);
      } else {
        rows.push(['LISTEN', '0', '200', `127.0.0.1:${port}`, '0.0.0.0:*', proc('postgres', pm, 7, 'postgres')]);
        rows.push(['LISTEN', '0', '200', `[::1]:${port}`, '[::]:*', proc('postgres', pm, 6, 'postgres')]);
      }
    }
    rows.push(['LISTEN', '0', '4096', '[::]:22', '[::]:*', proc('sshd', 803, 4, 'root')]);
    if (!listening) {
      for (const c of s.connections.filter((x) => x.clientAddr && !x.player)) rows.push(['ESTAB', '0', '0', `${s.ip}:${port}`, `${c.clientAddr}:${c.clientPort}`, proc('postgres', c.pid, 9, 'postgres')]);
      rows.push(['ESTAB', '0', '36', `${s.ip}:22`, '10.10.0.88:51022', proc('sshd', 1490, 4, 'root')]);
    }
    this.emit('net.ss', { args: a });
    const w = [6, 6, 6, 22, 20];
    const head = `${padRight('State', 7)}${padRight('Recv-Q', 7)}${padRight('Send-Q', 7)}${padLeft('Local Address:Port', 22)} ${padLeft('Peer Address:Port', 20)}${showProc ? 'Process' : ''}`;
    const body = rows.filter((r) => (listening ? r[0] === 'LISTEN' : true)).map((r) => `${padRight(r[0], 7)}${padRight(r[1], 7)}${padRight(r[2], 7)}${padLeft(r[3], 22)} ${padLeft(r[4], 20)}${r[5] ? ' ' + r[5] : ''}`);
    void w;
    return { ...ok([head, ...body].join('\n') + '\n'), sim: showProc && !root ? '[模擬器] 提示：非 root 使用者執行 ss -p 看不到其他使用者（postgres、root）程序的名稱與 PID，可改用 sudo ss -lntp。' : undefined };
  }
  c_netstat() { return fail("Command 'netstat' not found, but can be installed with:\nsudo apt install net-tools", 127, { sim: '[模擬器] 現代 Linux 建議改用 ss（例如 ss -lntp）。' }); }
  c_lsof() { return unsupported('lsof（請改用 ss -lntp 或 ps）'); }

  c_ip(args) {
    if (args[0] === 'a' || args[0] === 'addr' || args[0] === 'address') {
      return ok(`1: lo: <LOOPBACK,UP,LOWER_UP> mtu 65536 qdisc noqueue state UNKNOWN group default qlen 1000\n    inet 127.0.0.1/8 scope host lo\n    inet6 ::1/128 scope host noprefixroute\n2: ens160: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 qdisc mq state UP group default qlen 1000\n    inet ${this.server.ip}/16 brd 10.10.255.255 scope global ens160\n`);
    }
    return unsupported(`ip ${args.join(' ')}`);
  }

  c_ufw(args) {
    if (this.cur.user !== 'root') return fail('ERROR: You need to be root to run this script');
    if (args[0] === 'status') return ok('Status: inactive\n', { sim: '[模擬器] 本實驗室的防火牆由網路設備統一管理，主機 ufw 未啟用。' });
    return unsupported(`ufw ${args.join(' ')}`);
  }

  // ------------------------------------------------------------ systemd

  unitOf(name) {
    if (!name) return null;
    const n = name.replace(/\.service$/, '');
    const p = profileOf(this.server);
    if (n === p.umbrellaUnit) return 'umbrella';
    if (n === p.serviceUnit) return 'cluster';
    if (/^postgres(ql)?(@.*)?$/.test(n)) return 'unknown-pg';
    return 'other';
  }

  c_systemctl(args) {
    const opts = args.filter((a) => a.startsWith('-'));
    const [verb, ...units] = args.filter((a) => !a.startsWith('-'));
    const s = this.server;
    const p = profileOf(s);
    if (!verb) return unsupported('systemctl（請指定 status / start / stop / restart / reload）');
    if (verb === 'list-units' || verb === 'list-unit-files') {
      this.emit('service.list', {});
      if (!s.installed) return ok('  UNIT LOAD ACTIVE SUB DESCRIPTION\n0 loaded units listed.\n');
      const st = s.service.state === 'running' ? 'active   running' : s.service.state === 'failed' ? 'failed   failed ' : 'inactive dead   ';
      return ok(`  UNIT                          LOAD   ACTIVE   SUB     DESCRIPTION\n  postgresql.service            loaded active   exited  PostgreSQL RDBMS\n  ${padRight(p.serviceUnit + '.service', 29)} loaded ${st} PostgreSQL Cluster ${p.major}-main\n  ssh.service                   loaded active   running OpenBSD Secure Shell server\n  cron.service                  loaded active   running Regular background program processing daemon\n`);
    }
    const unit = units[0];
    const kind = this.unitOf(unit);
    const unitName = unit ? (unit.endsWith('.service') ? unit : unit + '.service') : '';
    if (!unit) return fail(`Too few arguments.`);
    if (kind === 'other' || kind === 'unknown-pg' || !s.installed) {
      if (verb === 'status') return fail(`Unit ${unitName} could not be found.`, 4, { sim: kind === 'unknown-pg' && s.installed ? `[模擬器] 提示：Ubuntu 的服務名稱是 postgresql（總管單元）與 ${p.serviceUnit}（實際叢集）。` : undefined });
      return fail(`Failed to ${verb} ${unitName}: Unit ${unitName} not found.`, 5);
    }
    const isRoot = this.cur.user === 'root';
    const needsRoot = ['start', 'stop', 'restart', 'reload', 'enable', 'disable', 'try-restart', 'reload-or-restart'].includes(verb);
    if (needsRoot && !isRoot) {
      this.emit('service.denied', { verb });
      return fail(`Failed to ${verb} ${unitName}: Interactive authentication required.\nSee system logs and 'systemctl status ${unitName}' for details.`, 1, { sim: '[模擬器] 提示：管理系統服務需要 root 權限，請加上 sudo。' });
    }
    const quietStatus = opts.includes('--no-pager') || true;
    void quietStatus;
    switch (verb) {
      case 'status': return this.systemctlStatus(kind);
      case 'is-active': {
        this.emit('service.status', { unit: kind, via: 'is-active' });
        const a = kind === 'umbrella' ? 'active' : s.service.state === 'running' ? 'active' : s.service.state === 'failed' ? 'failed' : 'inactive';
        return { stdout: a + '\n', stderr: '', code: a === 'active' ? 0 : 3 };
      }
      case 'is-enabled': this.emit('service.status', { unit: kind, via: 'is-enabled' }); return ok(s.service.enabled ? (kind === 'umbrella' ? 'enabled\n' : 'enabled-runtime\n') : 'disabled\n');
      case 'start': {
        if (this.server.dataDestroyed) return this.failStart(unitName);
        const r = startService(this.world, s, { via: 'systemctl' });
        this.emit('service.start', { unit: kind, ok: r.ok });
        if (!r.ok) return kind === 'umbrella' ? ok() : this.failStart(unitName);
        return ok();
      }
      case 'stop': {
        stopService(this.world, s);
        this.emit('service.stop', { unit: kind });
        return ok();
      }
      case 'restart': case 'try-restart': case 'reload-or-restart': {
        if (this.server.dataDestroyed) { stopService(this.world, s); return this.failStart(unitName); }
        const r = restartService(this.world, s);
        this.emit('service.restart', { unit: kind, ok: r.ok });
        if (!r.ok) return kind === 'umbrella' ? { ...ok(), sim: undefined } : this.failStart(unitName);
        return ok();
      }
      case 'reload': {
        if (s.service.state !== 'running') return fail(`${unitName} is not active, cannot reload.`, 1);
        const r = reloadConfig(this.world, s);
        this.emit('service.reload', { unit: kind, ok: r.ok });
        return ok();
      }
      case 'enable': s.service.enabled = true; this.emit('service.enable', {}); return ok(kind === 'cluster' ? '' : 'Synchronizing state of postgresql.service with SysV service script with /usr/lib/systemd/systemd-sysv-install.\nExecuting: /usr/lib/systemd/systemd-sysv-install enable postgresql\n');
      case 'disable': s.service.enabled = false; this.emit('service.disable', {}); return ok('Synchronizing state of postgresql.service with SysV service script with /usr/lib/systemd/systemd-sysv-install.\nExecuting: /usr/lib/systemd/systemd-sysv-install disable postgresql\nRemoved "/etc/systemd/system/multi-user.target.wants/postgresql.service".\n');
      default: return unsupported(`systemctl ${verb}`);
    }
  }

  failStart(unitName) {
    const p = profileOf(this.server);
    return fail(`Job for ${p.serviceUnit}.service failed because the service did not take the steps required by its unit configuration.\nSee "systemctl status ${p.serviceUnit}.service" and "journalctl -xeu ${p.serviceUnit}.service" for details.`, 1);
  }

  systemctlStatus(kind) {
    const s = this.server;
    const p = profileOf(s);
    this.emit('service.status', { unit: kind, via: 'status', state: s.service.state });
    const since = `${fmtSystemd(s.service.since)}; ${fmtDuration(this.world.now - s.service.since)} ago`;
    if (kind === 'umbrella') {
      return ok(`● postgresql.service - PostgreSQL RDBMS
     Loaded: loaded (/usr/lib/systemd/system/postgresql.service; ${s.service.enabled ? 'enabled' : 'disabled'}; preset: enabled)
     Active: active (exited) since ${fmtSystemd(this.server.installedAt ?? s.service.since)}; ${fmtDuration(this.world.now - (this.server.installedAt ?? s.service.since))} ago
    Process: 905 ExecStart=/bin/true (code=exited, status=0/SUCCESS)
   Main PID: 905 (code=exited, status=0/SUCCESS)
        CPU: 1ms

${this.journalFor('postgresql', 2)}`, {
        sim: `[模擬器] 注意：postgresql.service 只是「總管單元」（ExecStart=/bin/true），永遠顯示 active (exited)，並不代表資料庫真的在執行！請查看 ${p.serviceUnit} 或執行 pg_lsclusters。`,
      });
    }
    const state = s.service.state;
    const dot = state === 'running' ? '●' : state === 'failed' ? '×' : '○';
    let active;
    if (state === 'running') active = `active (running) since ${since}`;
    else if (state === 'failed') active = `failed (Result: protocol) since ${since}`;
    else active = `inactive (dead) since ${since}`;
    let body = `${dot} ${p.serviceUnit}.service - PostgreSQL Cluster ${p.major}-main
     Loaded: loaded (/usr/lib/systemd/system/postgresql@.service; enabled-runtime; preset: enabled)
     Active: ${active}
       Docs: man:pg_ctlcluster(8)
`;
    if (state === 'running') {
      const procs = this.procList().filter((x) => x.user === 'postgres');
      body += `    Process: ${s.service.pid - 6} ExecStart=/usr/bin/pg_ctlcluster --skip-systemctl-redirect ${p.major}-main start (code=exited, status=0/SUCCESS)
   Main PID: ${s.service.pid} (postgres)
      Tasks: ${procs.length} (limit: 18994)
     Memory: ${(28 + s.connections.length * 2.4).toFixed(1)}M (peak: ${(32 + s.connections.length * 2.6).toFixed(1)}M)
        CPU: ${180 + s.connections.length * 13}ms
     CGroup: /system.slice/system-postgresql.slice/${p.serviceUnit}.service
${procs.slice(0, 12).map((x, i, arr) => `             ${i === arr.length - 1 ? '└─' : '├─'}${x.pid} ${x.cmd.startsWith('postgres:') ? `"${x.cmd}"` : x.cmd}`).join('\n')}
`;
    } else if (state === 'failed') {
      body += `    Process: ${this.world.pidSeq} ExecStart=/usr/bin/pg_ctlcluster --skip-systemctl-redirect ${p.major}-main start (code=exited, status=1/FAILURE)
        CPU: 41ms
`;
    } else {
      body += `   Duration: 2h 12min
    Process: ${this.world.pidSeq} ExecStop=/usr/bin/pg_ctlcluster --skip-systemctl-redirect -m fast ${p.major}-main stop (code=exited, status=0/SUCCESS)
   Main PID: ${this.world.pidSeq - 3} (code=exited, status=0/SUCCESS)
        CPU: 1.204s
`;
    }
    body += '\n' + this.journalFor(p.serviceUnit, 4);
    return { stdout: body + '\n', stderr: '', code: state === 'running' ? 0 : 3 };
  }

  journalFor(unit, n) {
    return this.server.journal.filter((j) => j.unit === unit || (unit === 'postgresql' && false)).slice(-n).map((j) => j.text).join('\n');
  }

  c_journalctl(args) {
    let unit = null;
    let n = null;
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === '-u' || a === '--unit') unit = args[++i];
      else if (a.startsWith('--unit=')) unit = a.slice(7);
      else if (/^-[a-z]*u$/.test(a)) unit = args[++i];
      else if (a === '-n' || a === '--lines') n = Number(args[++i]);
      else if (/^-n\d+$/.test(a)) n = Number(a.slice(2));
      else if (a === '-e') n = n ?? 30;
    }
    if (args.some((a) => /x?e/.test(a.replace(/^-+/, '')) && a.startsWith('-') && !a.startsWith('--'))) n = n ?? 30;
    const s = this.server;
    let entries = s.journal;
    const p = profileOf(s);
    if (unit) {
      const u = unit.replace(/\.service$/, '');
      if (u === 'postgresql') entries = entries.filter((j) => j.unit === 'postgresql');
      else entries = entries.filter((j) => j.unit === u);
    }
    if (n) entries = entries.slice(-n);
    this.emit('journal.read', { unit: unit?.replace(/\.service$/, '') ?? null });
    if (!entries.length) return ok('-- No entries --\n', { sim: unit && unit.replace(/\.service$/, '') === 'postgresql' && s.installed ? `[模擬器] 提示：PostgreSQL 叢集的實際日誌在 ${p.serviceUnit}，而資料庫本身的訊息寫在 ${p.logFile}。` : undefined });
    return ok(entries.map((j) => j.text).join('\n') + '\n', { sim: unit ? `[模擬器] 提示：journalctl 只記錄 systemd 層級的啟動／停止事件；SQL 錯誤、連線失敗等資料庫訊息請看 ${p.logFile}。` : undefined });
  }

  // ------------------------------------------------------------ kill

  c_kill(args) {
    let sig = 'TERM';
    const pids = [];
    for (const a of args) {
      if (/^-(\d+|[A-Z]+)$/.test(a)) { const v = a.slice(1); sig = { 9: 'KILL', 1: 'HUP', 15: 'TERM', 2: 'INT', 3: 'QUIT' }[v] ?? v.replace(/^SIG/, ''); }
      else if (a === '-s') { /* next */ } else pids.push(Number(a));
    }
    const s = this.server;
    let err = '';
    for (const pid of pids) {
      const procs = this.procList();
      const proc = procs.find((x) => x.pid === pid);
      if (!proc) { err += `-bash: kill: (${pid}) - No such process\n`; continue; }
      if (this.cur.user !== 'root' && this.cur.user !== proc.user) { err += `-bash: kill: (${pid}) - Operation not permitted\n`; continue; }
      this.emit('proc.kill', { pid, sig, target: proc.cmd });
      if (pid === s.service.pid) {
        if (sig === 'HUP') { reloadConfig(this.world, s); continue; }
        if (sig === 'KILL') {
          for (const c of s.connections) if (c.player) s.terminatedPids = [...(s.terminatedPids || []), c.pid];
          s.connections = [];
          s.service.state = 'failed';
          s.service.failReason = 'killed';
          s.service.pid = null;
          s.bgPids = {};
          emit(this.world, s, 'service.failed', { reason: 'killed' });
          continue;
        }
        stopService(this.world, s, { mode: sig === 'INT' ? 'fast' : sig === 'QUIT' ? 'immediate' : 'smart' });
        continue;
      }
      const conn = s.connections.find((c) => c.pid === pid);
      if (conn) {
        if (sig === 'KILL') {
          log(this.world, s, `LOG:  server process (PID ${pid}) was terminated by signal 9: Killed`);
          log(this.world, s, 'LOG:  terminating any other active server processes');
          log(this.world, s, 'LOG:  all server processes terminated; reinitializing');
          log(this.world, s, `LOG:  database system was interrupted; last known up at ${fmtSystemd(this.world.now - 60000)}`);
          log(this.world, s, 'LOG:  database system was not properly shut down; automatic recovery in progress');
          log(this.world, s, 'LOG:  redo starts at 0/1A2B3C8');
          log(this.world, s, 'LOG:  redo done at 0/1A9F2D0 system usage: CPU: user: 0.00 s, system: 0.00 s, elapsed: 0.01 s');
          log(this.world, s, 'LOG:  database system is ready to accept connections');
          for (const c of s.connections) if (c.player) s.terminatedPids = [...(s.terminatedPids || []), c.pid];
          s.connections = [];
          emit(this.world, s, 'service.crash_recovery', { pid });
          syncApps(this.world, s);
        } else {
          log(this.world, s, 'FATAL:  terminating connection due to administrator command', pid);
          closeConnection(this.world, s, pid);
          if (conn.player) s.terminatedPids = [...(s.terminatedPids || []), pid];
        }
      }
    }
    return { stdout: '', stderr: err, code: err ? 1 : 0 };
  }

  // ------------------------------------------------------------ 套件

  c_apt(args) { return this.apt(args, 'apt'); }
  c_apt_get(args) { return this.apt(args, 'apt-get'); }

  apt(args, name) {
    const s = this.server;
    const verb = args.find((a) => !a.startsWith('-'));
    const pkgs = args.filter((a) => !a.startsWith('-') && a !== verb);
    const root = this.cur.user === 'root';
    const lockErr = `E: Could not open lock file /var/lib/dpkg/lock-frontend - open (13: Permission denied)\nE: Unable to acquire the dpkg frontend lock (/var/lib/dpkg/lock-frontend), are you root?`;
    if (verb === 'list') {
      if (!args.includes('--installed')) return unsupported('apt list（請使用 apt list --installed）');
      let o = 'Listing... Done\n';
      if (s.pgCommon) o += 'postgresql-common/noble-pgdg,now 278.pgdg24.04+1 all [installed]\npostgresql-client-common/noble-pgdg,now 278.pgdg24.04+1 all [installed,automatic]\n';
      if (s.installed) o += `postgresql-17/noble-pgdg,now ${profileOf(s).version}-1.pgdg24.04+1 amd64 [installed]\npostgresql-client-17/noble-pgdg,now ${profileOf(s).version}-1.pgdg24.04+1 amd64 [installed,automatic]\nlibpq5/noble-pgdg,now ${profileOf(s).version}-1.pgdg24.04+1 amd64 [installed,automatic]\n`;
      o += 'openssh-server/noble-updates,now 1:9.6p1-3ubuntu13.14 amd64 [installed]\n';
      this.emit('pkg.list', {});
      return ok(o);
    }
    if (verb === 'policy' || verb === 'search' || verb === 'show') {
      const pk = pkgs[0] || '';
      if (/postgresql-17/.test(pk) && !s.pgdgRepo) return ok(`${pk}:\n  Installed: (none)\n  Candidate: (none)\n  Version table:\n`, { sim: '[模擬器] Ubuntu 24.04 官方套件庫只有 PostgreSQL 16；要安裝 17 版必須先加入 PostgreSQL 官方 PGDG 套件庫。' });
      return ok(`${pk}:\n  Installed: ${s.installed && /postgresql/.test(pk) ? profileOf(s).version + '-1.pgdg24.04+1' : '(none)'}\n  Candidate: ${profileOf(s).version}-1.pgdg24.04+1\n`);
    }
    if (verb === 'update') {
      if (!root) return fail('Reading package lists... Done\nE: Could not open lock file /var/lib/apt/lists/lock - open (13: Permission denied)\nE: Unable to lock directory /var/lib/apt/lists/\nW: Problem unlinking the file /var/cache/apt/pkgcache.bin - RemoveCaches (13: Permission denied)\nW: Problem unlinking the file /var/cache/apt/srcpkgcache.bin - RemoveCaches (13: Permission denied)', 100);
      s.aptUpdated = true;
      this.emit('pkg.update', {});
      return ok(`Hit:1 http://archive.ubuntu.com/ubuntu noble InRelease\nGet:2 http://archive.ubuntu.com/ubuntu noble-updates InRelease [126 kB]\nGet:3 http://security.ubuntu.com/ubuntu noble-security InRelease [126 kB]\n${s.pgdgRepo ? 'Hit:4 https://apt.postgresql.org/pub/repos/apt noble-pgdg InRelease\n' : ''}Fetched 252 kB in 1s (215 kB/s)\nReading package lists... Done\nBuilding dependency tree... Done\nReading state information... Done\n12 packages can be upgraded. Run 'apt list --upgradable' to see them.\n`);
    }
    if (verb === 'install') {
      if (!root) return fail(lockErr, 100);
      if (!pkgs.length) return ok('0 upgraded, 0 newly installed, 0 to remove and 12 not upgraded.\n');
      let o = 'Reading package lists... Done\nBuilding dependency tree... Done\nReading state information... Done\n';
      const yes = args.includes('-y') || args.includes('--yes');
      for (const pk of pkgs) {
        if (pk === 'postgresql-common') {
          if (s.pgCommon) { o += 'postgresql-common is already the newest version (257build1.1).\n'; continue; }
          s.pgCommon = true;
          this.fs.mkdirp('/usr/share/postgresql-common/pgdg');
          this.fs.file('/usr/share/postgresql-common/pgdg/apt.postgresql.org.sh', '#!/bin/sh\n# script to add apt.postgresql.org to sources.list\n', 'root', 'root', 0o755);
          o += 'The following NEW packages will be installed:\n  postgresql-client-common postgresql-common ssl-cert\n0 upgraded, 3 newly installed, 0 to remove and 12 not upgraded.\nSetting up postgresql-client-common (257build1.1) ...\nSetting up postgresql-common (257build1.1) ...\nCreated symlink /etc/systemd/system/multi-user.target.wants/postgresql.service → /usr/lib/systemd/system/postgresql.service.\n';
          this.emit('pkg.install', { pkg: pk, ok: true });
          continue;
        }
        if (pk === 'postgresql' || pk === 'postgresql-16') {
          this.emit('pkg.install', { pkg: pk, ok: false, reason: 'wrong_version' });
          return { stdout: o, stderr: '', code: 1, sim: `[模擬器] 已中止：Ubuntu 24.04 官方套件庫的「${pk}」會安裝 PostgreSQL 16，但公司標準是 PostgreSQL 17。請先加入 PGDG 套件庫，再安裝 postgresql-17。（真實環境中 apt 會直接安裝 16 版，造成版本不符。）` };
        }
        const m = pk.match(/^postgresql-(\d+)$/);
        if (m) {
          if (!s.pgdgRepo || !s.aptUpdated) {
            this.emit('pkg.install', { pkg: pk, ok: false, reason: 'no_repo' });
            return { stdout: o, stderr: `E: Unable to locate package ${pk}`, code: 100 };
          }
          if (Number(m[1]) !== s.pgMajor) return unsupported(`安裝 PostgreSQL ${m[1]}（本實驗室基準版本為 ${s.pgMajor}）`);
          if (s.installed) { o += `${pk} is already the newest version (${profileOf(s).version}-1.pgdg24.04+1).\n0 upgraded, 0 newly installed, 0 to remove and 12 not upgraded.\n`; continue; }
          if (!yes) o += 'Do you want to continue? [Y/n] Y\n';
          const p = profileOf(s);
          o += `The following additional packages will be installed:\n  libllvm19 libpq5 postgresql-client-${p.major} sysstat\nThe following NEW packages will be installed:\n  libllvm19 libpq5 postgresql-${p.major} postgresql-client-${p.major} sysstat\n0 upgraded, 5 newly installed, 0 to remove and 12 not upgraded.\nNeed to get 46.1 MB of archives.\nAfter this operation, 202 MB of additional disk space will be used.\nGet:1 https://apt.postgresql.org/pub/repos/apt noble-pgdg/main amd64 postgresql-${p.major} amd64 ${p.version}-1.pgdg24.04+1 [17.8 MB]\nFetched 46.1 MB in 4s (11.5 MB/s)\nSetting up postgresql-client-${p.major} (${p.version}-1.pgdg24.04+1) ...\nSetting up postgresql-${p.major} (${p.version}-1.pgdg24.04+1) ...\nCreating new PostgreSQL cluster ${p.major}/main ...\n${p.binDir}/initdb -D ${p.dataDir} --auth-local peer --auth-host scram-sha-256 --no-instructions\nThe files belonging to this database system will be owned by user "postgres".\nThis user must also own the server process.\n\nThe database cluster will be initialized with locale "C.UTF-8".\nThe default database encoding has accordingly been set to "UTF8".\nThe default text search configuration will be set to "english".\n\nData page checksums are disabled.\n\nfixing permissions on existing directory ${p.dataDir} ... ok\ncreating subdirectories ... ok\nselecting dynamic shared memory implementation ... posix\nselecting default "max_connections" ... 100\nselecting default "shared_buffers" ... 128MB\nselecting default time zone ... Asia/Taipei\ncreating configuration files ... ok\nrunning bootstrap script ... ok\nperforming post-bootstrap initialization ... ok\nsyncing data to disk ... ok\nProcessing triggers for man-db (2.12.0-4build2) ...\nProcessing triggers for libc-bin (2.39-0ubuntu8.6) ...\n`;
          installLinux(this.world, s);
          s.installedAt = this.world.now;
          this.emit('pkg.install', { pkg: pk, ok: true });
          continue;
        }
        if (['htop', 'net-tools', 'plocate', 'sysstat'].includes(pk)) return unsupported(`安裝 ${pk}（本實驗室不需要額外工具）`);
        return { stdout: o, stderr: `E: Unable to locate package ${pk}`, code: 100 };
      }
      return ok(o);
    }
    if (['remove', 'purge', 'upgrade', 'full-upgrade', 'dist-upgrade', 'autoremove'].includes(verb)) {
      if (!root) return fail(lockErr, 100);
      return unsupported(`apt ${verb}（版本升級與移除將於第十章開放）`);
    }
    return unsupported(`${name} ${args.join(' ')}`);
  }

  c_dpkg(args) {
    if (args[0] === '-l') {
      const s = this.server;
      let o = 'Desired=Unknown/Install/Remove/Purge/Hold\n| Status=Not/Inst/Conf-files/Unpacked/halF-conf/Half-inst/trig-aWait/Trig-pend\n|/ Err?=(none)/Reinst-required (Status,Err: uppercase=bad)\n||/ Name                     Version                 Architecture Description\n+++-========================-=======================-============-=================================\n';
      if (s.pgCommon) o += 'ii  postgresql-common        257build1.1             all          PostgreSQL database-cluster manager\n';
      if (s.installed) o += `ii  postgresql-${s.pgMajor}            ${profileOf(s).version}-1.pgdg24.04+1    amd64        The World's Most Advanced Open Source Relational Database\nii  postgresql-client-${s.pgMajor}     ${profileOf(s).version}-1.pgdg24.04+1    amd64        front-end programs for PostgreSQL ${s.pgMajor}\n`;
      o += 'ii  openssh-server           1:9.6p1-3ubuntu13.14    amd64        secure shell (SSH) server\n';
      this.emit('pkg.list', {});
      return ok(o);
    }
    return unsupported(`dpkg ${args.join(' ')}`);
  }

  pgdgScript(args) {
    const s = this.server;
    if (this.cur.user !== 'root') return fail('This script must be run as root (try sudo)', 1);
    s.pgdgRepo = true;
    s.aptUpdated = true;
    this.fs.file('/etc/apt/sources.list.d/pgdg.sources', 'Types: deb\nURIs: https://apt.postgresql.org/pub/repos/apt\nSuites: noble-pgdg\nComponents: main\nSigned-By: /usr/share/postgresql-common/pgdg/apt.postgresql.org.gpg\n', 'root', 'root', 0o644);
    this.emit('pkg.repo', { repo: 'pgdg' });
    return ok(`This script will enable the PostgreSQL APT repository on apt.postgresql.org on
your system. The distribution codename used will be noble-pgdg.

${args.includes('-y') ? '' : 'Press Enter to continue, or Ctrl-C to abort.\n\n'}Using keyring /usr/share/postgresql-common/pgdg/apt.postgresql.org.gpg
Writing /etc/apt/sources.list.d/pgdg.sources ...

Running apt-get update ...
Hit:1 http://archive.ubuntu.com/ubuntu noble InRelease
Get:2 https://apt.postgresql.org/pub/repos/apt noble-pgdg InRelease [107 kB]
Get:3 https://apt.postgresql.org/pub/repos/apt noble-pgdg/main amd64 Packages [372 kB]
Fetched 479 kB in 2s (240 kB/s)
Reading package lists... Done

You can now start installing packages from apt.postgresql.org.

Have a look at https://wiki.postgresql.org/wiki/Apt for more information;
for example, you can install PostgreSQL 17 by running
"apt install postgresql-17".
`);
  }

  // ------------------------------------------------------------ PostgreSQL 工具

  c_pg_lsclusters() {
    const s = this.server;
    const p = profileOf(s);
    this.emit('service.status', { unit: 'cluster', via: 'pg_lsclusters', state: s.service.state });
    const st = s.service.state === 'running' ? 'online' : 'down';
    const port = effective(s, 'port') ?? 5432;
    return ok(`Ver Cluster Port Status Owner    Data directory              Log file\n${p.major}  main    ${port} ${padRight(st, 6)} postgres ${p.dataDir} ${p.logFile}\n`);
  }

  c_pg_ctlcluster(args) {
    const [ver, cl, action] = args.filter((a) => !a.startsWith('-'));
    const s = this.server;
    const p = profileOf(s);
    if (!ver || !cl || !action) return fail('Usage: /usr/bin/pg_ctlcluster <version> <cluster> <action> [-- <pg_ctl options>]');
    if (String(ver) !== String(p.major) || cl !== 'main') return fail(`Error: specified cluster '${ver} ${cl}' does not exist`);
    if (action === 'status') {
      this.emit('service.status', { unit: 'cluster', via: 'pg_ctlcluster', state: s.service.state });
      if (this.cur.user !== 'root' && this.cur.user !== 'postgres') return fail(`Error: could not open file ${p.dataDir}/postmaster.pid: Permission denied`, 4);
      if (s.service.state !== 'running') return { stdout: 'pg_ctl: no server running\n', stderr: '', code: 3 };
      return ok(`pg_ctl: server is running (PID: ${s.service.pid})\n${p.binDir}/postgres "-D" "${p.dataDir}" "-c" "config_file=${p.confDir}/postgresql.conf"\n`);
    }
    if (this.cur.user !== 'root' && this.cur.user !== 'postgres') return fail(`Error: You must run this program as the cluster owner (postgres) or root`);
    if (action === 'start') { const r = startService(this.world, s, { via: 'pg_ctlcluster' }); this.emit('service.start', { unit: 'cluster', ok: r.ok }); return r.ok ? ok() : fail(`Job for ${p.serviceUnit}.service failed because the service did not take the steps required by its unit configuration.`); }
    if (action === 'stop') { stopService(this.world, s); this.emit('service.stop', { unit: 'cluster' }); return ok(); }
    if (action === 'restart') { const r = restartService(this.world, s); this.emit('service.restart', { unit: 'cluster', ok: r.ok }); return r.ok ? ok() : fail(`Job for ${p.serviceUnit}.service failed.`); }
    if (action === 'reload') { if (s.service.state !== 'running') return fail('pg_ctl: PID file does not exist\nIs server running?'); reloadConfig(this.world, s); this.emit('service.reload', { unit: 'cluster', ok: true }); return ok(); }
    return fail(`Error: Invalid action '${action}'`);
  }

  pgBinary(name, args) {
    const s = this.server;
    const p = profileOf(s);
    const user = this.cur.user;
    if (args.includes('--version') || args.includes('-V')) { this.emit('pg.version', { via: `${name} --version` }); return ok(`${name} (PostgreSQL) ${p.version}\n`); }
    if (name === 'pg_ctl') {
      const action = args.find((a) => ['status', 'start', 'stop', 'restart', 'reload'].includes(a));
      const di = args.indexOf('-D');
      const dd = di >= 0 ? args[di + 1] : this.cur.env.PGDATA;
      if (!dd) return fail('pg_ctl: no database directory specified and environment variable PGDATA unset\nTry "pg_ctl --help" for more information.');
      if (user === 'root') return fail('pg_ctl: cannot be run as root\nPlease log in (using, e.g., "su") as the (unprivileged) user that will\nown the server process.');
      const ddAbs = this.abs(dd);
      if (ddAbs !== p.dataDir) return fail(`pg_ctl: directory "${dd}" does not exist`);
      if (user !== 'postgres') return fail(`pg_ctl: could not open PID file "${dd}/postmaster.pid": Permission denied`);
      this.emit('service.status', { unit: 'cluster', via: 'pg_ctl', action });
      if (action === 'status') {
        if (s.service.state !== 'running') return { stdout: 'pg_ctl: no server running\n', stderr: '', code: 3 };
        return ok(`pg_ctl: server is running (PID: ${s.service.pid})\n${p.binDir}/postgres "-D" "${p.dataDir}" "-c" "config_file=${p.confDir}/postgresql.conf"\n`);
      }
      if (action === 'reload') { reloadConfig(this.world, s); this.emit('service.reload', { unit: 'cluster', ok: true, via: 'pg_ctl' }); return ok('server signaled\n'); }
      return { stdout: '', stderr: '', code: 1, sim: `[模擬器] 在 Ubuntu 上請不要直接用 pg_ctl ${action} 由 systemd 管理的叢集，會讓 systemd 的狀態與實際不一致；請改用 sudo systemctl ${action} ${p.serviceUnit} 或 pg_ctlcluster ${p.major} main ${action}。` };
    }
    if (name === 'pg_controldata') {
      if (user !== 'postgres' && user !== 'root') return fail(`pg_controldata: error: could not open file "${p.dataDir}/global/pg_control" for reading: Permission denied`);
      this.emit('pg.controldata', {});
      return ok(`pg_control version number:            1700\nCatalog version number:               202406281\nDatabase system identifier:           7438291736152043521\nDatabase cluster state:               ${s.service.state === 'running' ? 'in production' : 'shut down'}\npg_control last modified:             ${fmtSystemd(s.service.since)}\nLatest checkpoint location:           0/1A2B3C8\nLatest checkpoint's REDO WAL file:    000000010000000000000001\nLatest checkpoint's TimeLineID:       1\nLatest checkpoint's NextXID:          0:1004321\nwal_level setting:                    replica\nmax_connections setting:              ${effective(s, 'max_connections')}\nData page checksum version:           0\n`);
    }
    if (name === 'psql') return this.c_psql(args);
    if (name === 'postgres' || name === 'initdb') return unsupported(`直接執行 ${name}（叢集已由 pg_createcluster / systemd 管理）`);
    if (args.includes('--version') || args.includes('-V')) return ok(`${name} (PostgreSQL) ${p.version}\n`);
    return unsupported(name);
  }

  c_pg_isready(args) {
    const s = this.server;
    const host = args.includes('-h') ? args[args.indexOf('-h') + 1] : null;
    this.emit('service.status', { unit: 'cluster', via: 'pg_isready' });
    const ready = s.service.state === 'running';
    const where = host ? `${host}:5432` : '/var/run/postgresql:5432';
    return { stdout: `${where} - ${ready ? 'accepting connections' : 'no response'}\n`, stderr: '', code: ready ? 0 : 2 };
  }

  c_psql(args) {
    const s = this.server;
    const o = { user: null, db: null, host: null, port: 5432, cmd: null, list: false, noPassword: false };
    const pos = [];
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === '-U' || a === '--username') o.user = args[++i];
      else if (a.startsWith('--username=')) o.user = a.split('=')[1];
      else if (/^-U./.test(a)) o.user = a.slice(2);
      else if (a === '-d' || a === '--dbname') o.db = args[++i];
      else if (a.startsWith('--dbname=')) o.db = a.split('=')[1];
      else if (a === '-h' || a === '--host') o.host = args[++i];
      else if (/^-h./.test(a)) o.host = a.slice(2);
      else if (a === '-p' || a === '--port') o.port = Number(args[++i]);
      else if (a === '-c' || a === '--command') o.cmd = args[++i];
      else if (a === '-l' || a === '--list') o.list = true;
      else if (a === '-w' || a === '--no-password') o.noPassword = true;
      else if (a === '-W' || a === '--password' || a === '-X' || a === '-q' || a === '-x' || a === '-t' || a === '-A') { /* 接受但忽略 */ }
      else if (a === '-V' || a === '--version') return ok(`psql (PostgreSQL) ${profileOf(s).version} (Ubuntu ${profileOf(s).version}-1.pgdg24.04+1)\n`, { meta: this.emit('pg.version', { via: 'psql --version' }) });
      else if (a === '--help' || a === '-?') return ok('psql is the PostgreSQL interactive terminal.\n\nUsage:\n  psql [OPTION]... [DBNAME [USERNAME]]\n\nGeneral options:\n  -c, --command=COMMAND    run only single command (SQL or internal) and exit\n  -d, --dbname=DBNAME      database name to connect to\n  -l, --list               list available databases, then exit\n\nConnection options:\n  -h, --host=HOSTNAME      database server host or socket directory\n  -p, --port=PORT          database server port\n  -U, --username=USERNAME  database user name\n  -w, --no-password        never prompt for password\n  -W, --password           force password prompt\n');
      else if (a.startsWith('-')) return fail(`psql: error: invalid option -- '${a.replace(/^-+/, '')}'\npsql: hint: Try "psql --help" for more information.`);
      else pos.push(a);
    }
    if (pos[0] && !o.db) o.db = pos[0];
    if (pos[1] && !o.user) o.user = pos[1];
    o.user = o.user ?? this.cur.env.PGUSER ?? this.cur.user;
    o.db = o.db ?? this.cur.env.PGDATABASE ?? o.user;
    if (o.list) o.cmd = '\\l';
    const password = this.cur.env.PGPASSWORD;
    return this.launchPsql({ ...o, password, osUser: this.cur.user });
  }

  launchPsql(o) {
    const r = psqlConnect(this.engine, this.server, o);
    const finish = (rr) => {
      if (rr.error) return { stdout: '', stderr: rr.error, code: 2 };
      if (o.cmd) {
        const res = rr.psql.input(o.cmd.trim().startsWith('\\') ? o.cmd : o.cmd.replace(/;?\s*$/, ';'));
        rr.psql.close();
        const outText = res.lines.filter((l) => l.cls !== 'err' && l.cls !== 'sim').map((l) => l.text).join('\n');
        const errText = res.lines.filter((l) => l.cls === 'err').map((l) => l.text).join('\n');
        const simText = res.lines.filter((l) => l.cls === 'sim').map((l) => l.text).join('\n');
        return { stdout: outText ? outText + '\n' : '', stderr: errText, code: errText ? 1 : 0, sim: simText || undefined };
      }
      return { stdout: '', stderr: '', code: 0, psql: rr.psql };
    };
    if (r.needPassword) {
      return {
        stdout: '', stderr: '', code: 0,
        prompt: {
          text: r.prompt, mask: true,
          handler: (pw) => {
            const rr = r.retry(pw);
            const f = finish(rr);
            const linesOut = [];
            if (f.stdout) linesOut.push({ text: f.stdout.replace(/\n$/, ''), cls: 'out' });
            if (f.stderr) linesOut.push({ text: f.stderr, cls: 'err' });
            if (f.sim) linesOut.push({ text: f.sim, cls: 'sim' });
            return { lines: linesOut, psql: f.psql };
          },
        },
      };
    }
    return finish(r);
  }
}

// Windows Server 2022 PowerShell 5.1 模擬器（EDB 安裝版 PostgreSQL）

import { splitOutsideQuotes, fmtWin, humanSize, padLeft, padRight, psTable } from '../util.js';
import {
  vfsOf, profileOf, startService, stopService, reloadConfig, effective, serverLogText,
  diskUsage, memInfo, cpuPct, installWindows,
} from '../world.js';
import { ok, fail, unsupported, grepText, lines, join } from './common.js';
import { psqlConnect } from '../psql.js';

const DEFAULT_PATH = 'C:\\Windows\\system32;C:\\Windows;C:\\Windows\\System32\\Wbem;C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\;C:\\Windows\\System32\\OpenSSH\\;C:\\Users\\Administrator\\AppData\\Local\\Microsoft\\WindowsApps';

const ALIASES = {
  ls: 'get-childitem', dir: 'get-childitem', gci: 'get-childitem', cd: 'set-location', sl: 'set-location', chdir: 'set-location', pwd: 'get-location', gl: 'get-location',
  cat: 'get-content', type: 'get-content', gc: 'get-content', cls: 'clear-host', clear: 'clear-host', echo: 'write-output', write: 'write-output',
  md: 'mkdir', cp: 'copy-item', copy: 'copy-item', mv: 'move-item', move: 'move-item', rm: 'remove-item', del: 'remove-item', erase: 'remove-item', rd: 'remove-item', rmdir: 'remove-item', ri: 'remove-item',
  ren: 'rename-item', sls: 'select-string', select: 'select-object', measure: 'measure-object', fl: 'format-list', ft: 'format-table', where: 'where-object', '?': 'where-object',
  sort: 'sort-object', gsv: 'get-service', sasv: 'start-service', spsv: 'stop-service', gps: 'get-process', ps: 'get-process', kill: 'stop-process', spps: 'stop-process',
  history: 'get-history', h: 'get-history', ghy: 'get-history', gcm: 'get-command', help: 'get-help', man: 'get-help', tnc: 'test-netconnection', gcim: 'get-ciminstance', gwmi: 'get-wmiobject',
  sc: 'set-content', ni: 'new-item', gi: 'get-item', saps: 'start-process', start: 'start-process', 'write-host': 'write-output',
};

export class WindowsShell {
  constructor(engine, server) {
    this.engine = engine;
    this.server = server;
    this.cwd = 'C:\\Users\\Administrator';
    this.env = { Path: DEFAULT_PATH, USERNAME: 'Administrator', COMPUTERNAME: server.hostname, USERPROFILE: 'C:\\Users\\Administrator', TEMP: 'C:\\Users\\ADMINI~1\\AppData\\Local\\Temp' };
    this.history = [];
    // 先前以 [Environment]::SetEnvironmentVariable 永久加入 PATH 者，新視窗會生效
    if (server.winPathExtra && /PostgreSQL\\\d+\\bin/i.test(server.winPathExtra)) this.env.Path += ';' + profileOf(server).binDir;
  }

  get world() { return this.engine.world; }
  get fs() { return vfsOf(this.world, this.server); }
  prompt() { return `PS ${this.cwd}> `; }
  emit(type, data) { this.engine.emit(this.server, type, { user: 'Administrator', ...data }); }
  abs(p) { return this.fs.resolve(p.replace(/^~/, 'C:\\Users\\Administrator'), this.cwd); }

  envGet(name) {
    const k = Object.keys(this.env).find((x) => x.toLowerCase() === name.toLowerCase());
    return k ? this.env[k] : undefined;
  }
  envSet(name, value) {
    const k = Object.keys(this.env).find((x) => x.toLowerCase() === name.toLowerCase()) ?? name;
    this.env[k] = value;
  }

  /** PowerShell 錯誤格式 */
  psError(cmdline, msg, category, fqid, target = '') {
    const first = cmdline.split(/\s+/)[0];
    return `${first} : ${msg}\nAt line:1 char:1\n+ ${cmdline}\n+ ${'~'.repeat(Math.min(cmdline.length, 40))}\n    + CategoryInfo          : ${category}: (${target}:String) [${first}], ${fqid.split(',')[0]}\n    + FullyQualifiedErrorId : ${fqid}`;
  }

  notRecognized(cmdline, name) {
    return `${name} : The term '${name}' is not recognized as the name of a cmdlet, function, script file, or operable program. Check the spelling of the name, or if a path was included, verify that the path is correct and try again.\nAt line:1 char:1\n+ ${cmdline}\n+ ${'~'.repeat(name.length)}\n    + CategoryInfo          : ObjectNotFound: (${name}:String) [], CommandNotFoundException\n    + FullyQualifiedErrorId : CommandNotFoundException`;
  }

  /** PowerShell 切字：支援 '...' "..."（展開 $env:X）、`跳脫 */
  split(line) {
    const out = [];
    let cur = '';
    let q = null;
    let has = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (q) {
        if (ch === q) { if (line[i + 1] === q) { cur += q; i++; continue; } q = null; continue; }
        if (q === '"' && ch === '`' && i + 1 < line.length) { cur += line[++i]; continue; }
        if (q === '"' && ch === '$') {
          const m = line.slice(i).match(/^\$env:([A-Za-z_][A-Za-z0-9_]*)/i);
          if (m) { cur += this.envGet(m[1]) ?? ''; i += m[0].length - 1; continue; }
        }
        cur += ch;
        continue;
      }
      if (ch === '"' || ch === "'") { q = ch; has = true; continue; }
      if (ch === '`' && i + 1 < line.length) { cur += line[++i]; continue; }
      if (/\s/.test(ch)) { if (cur || has) { out.push(cur); cur = ''; has = false; } continue; }
      if (ch === '$') {
        const m = line.slice(i).match(/^\$env:([A-Za-z_][A-Za-z0-9_]*)/i);
        if (m) { cur += this.envGet(m[1]) ?? ''; i += m[0].length - 1; continue; }
      }
      cur += ch;
    }
    if (cur || has) out.push(cur);
    return out;
  }

  run(line) {
    this.history.push(line);
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) return { lines: [] };
    const outLines = [];
    let last = null;
    for (const part of splitOutsideQuotes(trimmed, ';')) {
      if (!part.trim()) continue;
      last = this.pipeline(part.trim());
      if (last.stdout) outLines.push({ text: last.stdout.replace(/\n+$/, ''), cls: 'out' });
      if (last.stderr) outLines.push({ text: last.stderr.replace(/\n+$/, ''), cls: 'err' });
      if (last.warn) outLines.push({ text: last.warn, cls: 'warn' });
      if (last.sim) outLines.push({ text: last.sim, cls: 'sim' });
      if (last.psql || last.editor || last.prompt || last.clear) break;
    }
    return { lines: outLines, psql: last?.psql, editor: last?.editor, prompt: last?.prompt, clear: last?.clear };
  }

  pipeline(cmdline) {
    // $env:X 指派
    const asg = cmdline.match(/^\$env:([A-Za-z_][A-Za-z0-9_]*)\s*(\+?=)\s*(.+)$/i);
    if (asg) {
      const val = this.split(asg[3]).join(' ');
      const cur = this.envGet(asg[1]) ?? '';
      this.envSet(asg[1], asg[2] === '+=' ? cur + val : val);
      this.emit('env.set', { name: asg[1], value: this.envGet(asg[1]) });
      if (asg[1].toLowerCase() === 'path') this.emit('env.path', { value: this.envGet('Path') });
      return ok();
    }
    const envShow = cmdline.match(/^\$env:([A-Za-z_][A-Za-z0-9_]*)(\s+-split\s+['"];['"])?$/i);
    if (envShow) {
      const v = this.envGet(envShow[1]);
      this.emit('env.view', { name: envShow[1] });
      if (v === undefined) return ok();
      return ok((envShow[2] ? v.split(';').join('\n') : v) + '\n');
    }
    const sev = cmdline.match(/^\[Environment\]::SetEnvironmentVariable\(\s*['"](\w+)['"]\s*,\s*(.+?)\s*,\s*['"](Machine|User)['"]\s*\)$/i);
    if (sev) {
      if (sev[1].toLowerCase() === 'path') this.server.winPathExtra = sev[2];
      this.emit('env.persist', { name: sev[1], scope: sev[3] });
      return { ...ok(), sim: `[模擬器] 已設定 ${sev[3]} 層級環境變數 ${sev[1]}。注意：永久環境變數只會套用到「新開啟」的 PowerShell 視窗，目前這個視窗仍需另外設定 $env:${sev[1]}。` };
    }
    if (/^\$/.test(cmdline)) return unsupported('PowerShell 變數運算（僅支援 $env:XXX）');
    const stages = splitOutsideQuotes(cmdline, '|').map((s) => s.trim());
    let input = null;
    let res = ok();
    for (let i = 0; i < stages.length; i++) {
      res = this.exec(stages[i], input);
      if (res.psql || res.editor || res.prompt || res.clear) return res;
      if (res.code !== 0 && res.stderr && !res.objects) return res;
      input = res;
    }
    if (res.objects && res.render) return { ...res, stdout: res.render(res.objects) };
    return res;
  }

  exec(stage, input) {
    let argv = this.split(stage);
    if (!argv.length) return ok();
    if (argv[0] === '&' || argv[0] === '.') argv = argv.slice(1);
    let name = argv[0];
    const args = argv.slice(1);
    const lower = name.toLowerCase();
    const canonical = ALIASES[lower] ?? lower;
    // 外部程式（含路徑）
    if (name.includes('\\') || name.includes('/') || /\.exe$/i.test(name)) return this.external(stage, name, args);
    const h = this['c_' + canonical.replace(/-/g, '_').replace(/\./g, '_')];
    if (h) return h.call(this, args, input, stage);
    // PATH 中的外部程式
    const viaPath = this.findInPath(name);
    if (viaPath) return this.external(stage, viaPath, args);
    if (this.fs.get(`${this.cwd}\\${name}.exe`) || this.fs.get(`${this.cwd}\\${name}`)) {
      return fail(this.notRecognized(stage, name) + `\n\n\nSuggestion [3,General]: The command ${name} was not found, but does exist in the current location. Windows PowerShell does not load commands from the current location by default. If you trust this command, instead type: ".\\${name}". See "get-help about_Command_Precedence" for more details.`);
    }
    if (['systemctl', 'sudo', 'grep', 'journalctl', 'chmod', 'chown', 'df', 'free', 'top', 'ss', 'tail', 'apt', 'id', 'su'].includes(lower)) {
      return { ...fail(this.notRecognized(stage, name)), sim: '[模擬器] 這是 Linux 指令；目前是 Windows PowerShell 環境。可在上方切換到 Linux 伺服器，或參考指令速查的 Windows 對照。' };
    }
    if (lower === 'cmd' || lower === 'cmd.exe') return unsupported('開啟 CMD（模擬器使用 PowerShell；CMD 常用指令如 sc.exe、net、netstat、findstr、type、dir 也可直接在此執行）');
    return fail(this.notRecognized(stage, name));
  }

  findInPath(name) {
    const paths = (this.envGet('Path') || '').split(';').filter(Boolean);
    for (const d of paths) {
      for (const cand of [`${d.replace(/\\$/, '')}\\${name}`, `${d.replace(/\\$/, '')}\\${name}.exe`]) {
        const n = this.fs.get(cand);
        if (n && n.type === 'file') return n.path;
      }
    }
    return null;
  }

  // ------------------------------------------------------------ 外部程式

  external(stage, name, args) {
    const path = this.abs(name);
    const node = this.fs.get(path) ?? this.fs.get(path + '.exe');
    if (!node) return fail(this.notRecognized(stage, name));
    const base = node.path.split('\\').pop().toLowerCase().replace(/\.exe$/, '');
    const p = profileOf(this.server);
    if (base === p.installer.toLowerCase().replace(/\.exe$/, '')) return this.installer(args);
    if (base === 'psql') return this.psql(args);
    if (base === 'pg_ctl') return this.pgctl(args);
    if (base === 'pg_isready') { const r = this.server.service.state === 'running'; this.emit('service.status', { unit: 'cluster', via: 'pg_isready' }); return { stdout: `localhost:5432 - ${r ? 'accepting connections' : 'no response'}\n`, stderr: '', code: r ? 0 : 2 }; }
    if (args.includes('--version') || args.includes('-V')) { this.emit('pg.version', { via: `${base} --version` }); return ok(`${base} (PostgreSQL) ${p.version}\n`); }
    if (base === 'pgadmin4') return { ...ok(), sim: '[模擬器] pgAdmin 4 是圖形化管理工具（類似 SSMS），本模擬器不模擬 GUI。可在左側「Database Explorer」檢視物件樹，或使用 psql。' };
    if (['pg_dump', 'pg_dumpall', 'pg_restore', 'pg_basebackup'].includes(base)) return unsupported(`${base}（備份還原將於第八章開放）`);
    if (['sc', 'net', 'netstat', 'ipconfig', 'findstr', 'whoami', 'hostname', 'notepad', 'icacls'].includes(base)) {
      const h = this['c_' + base];
      if (h) return h.call(this, args, null, stage);
    }
    return unsupported(`執行 ${node.path}`);
  }

  installer(args) {
    const s = this.server;
    const opt = (n) => { const i = args.findIndex((a) => a.toLowerCase() === `--${n}`); return i >= 0 ? args[i + 1] : undefined; };
    if (s.installed) return { ...ok(), sim: '[模擬器] 此伺服器已安裝 PostgreSQL 17，安裝程式偵測到既有安裝並結束。' };
    if ((opt('mode') || '').toLowerCase() !== 'unattended') {
      return { ...ok(), sim: '[模擬器] 未指定 --mode unattended 時會開啟圖形化安裝精靈（選擇安裝目錄 → 元件 → Data Directory → 超級使用者密碼 → Port → Locale）。本模擬器不模擬 GUI，請改用無人值守安裝：\n  .\\' + profileOf(s).installer + ' --mode unattended --superpassword "<密碼>" --serverport 5432' };
    }
    const pw = opt('superpassword');
    if (!pw) return { stdout: '', stderr: 'Error: The superpassword option must be specified in unattended mode.', code: 1, sim: '[模擬器] 無人值守安裝必須以 --superpassword 指定 postgres 超級使用者密碼。' };
    const port = Number(opt('serverport') ?? 5432);
    if (port !== 5432) return unsupported('自訂 Port 安裝（本實驗室標準為 5432）');
    installWindows(this.world, s, { superpassword: pw });
    s.installedAt = this.world.now;
    this.emit('pkg.install', { pkg: 'postgresql-windows', ok: true });
    const p = profileOf(s);
    return {
      ...ok(),
      sim: `[模擬器] 安裝完成（實際的 EDB 安裝程式是 GUI 程式，從 PowerShell 執行會立即返回，建議使用 Start-Process -Wait）。\n  安裝目錄：${p.baseDir}\n  Data Directory：${p.dataDir}\n  Windows 服務：${p.serviceName}（自動啟動，以 NT AUTHORITY\\NetworkService 執行）\n  注意：安裝程式「不會」把 ${p.binDir} 加入 PATH。`,
    };
  }

  // ------------------------------------------------------------ 檔案

  content(node) {
    if (node.gen === 'pglog') return serverLogText(this.server, node.logFrom ?? 0);
    if (node.binary) return 'MZ\u0090\u0000\u0003 (binary file)';
    return node.content ?? '';
  }

  fileObjects(dir, recurse, filter) {
    const list = recurse ? this.fs.walk(dir).filter((n) => n.path !== this.fs.get(dir)?.path) : this.fs.list(dir);
    const re = filter ? new RegExp('^' + filter.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i') : null;
    return list.filter((n) => !re || re.test(n.path.split('\\').pop())).map((n) => ({
      Mode: n.type === 'dir' ? 'd-----' : '-a----', LastWriteTime: n.mtime, Length: n.type === 'dir' ? null : n.size ?? new TextEncoder().encode(this.content(n)).length,
      Name: n.path.split('\\').pop(), FullName: n.path, Directory: this.fs.parent(n.path), _file: true,
    }));
  }

  renderFiles(objs) {
    const groups = new Map();
    for (const o of objs) { if (!groups.has(o.Directory)) groups.set(o.Directory, []); groups.get(o.Directory).push(o); }
    let txt = '';
    for (const [dir, items] of groups) {
      txt += `\n\n    Directory: ${dir}\n\n\nMode                 LastWriteTime         Length Name\n----                 -------------         ------ ----\n`;
      txt += items.map((o) => `${o.Mode}        ${padRight(fmtWin(o.LastWriteTime).replace(/:\d\d$/, ''), 18)} ${padLeft(o.Length ?? '', 14)} ${o.Name}`).join('\n') + '\n';
    }
    return txt + '\n';
  }

  c_get_childitem(args, input, stage) {
    let path = null;
    let recurse = false;
    let filter = null;
    for (let i = 0; i < args.length; i++) {
      const a = args[i].toLowerCase();
      if (a === '-recurse' || a === '-r') recurse = true;
      else if (a === '-filter' || a === '-include') filter = args[++i];
      else if (a === '-path' || a === '-literalpath') path = args[++i];
      else if (a === '-force' || a === '-file' || a === '-directory') { /* ignore */ }
      else if (a.startsWith('-')) { /* ignore */ }
      else path = args[i];
    }
    if (path && /^env:$/i.test(path)) {
      this.emit('env.view', {});
      return ok('\nName                           Value\n----                           -----\n' + Object.entries(this.env).map(([k, v]) => `${padRight(k, 30)} ${v}`).join('\n') + '\n');
    }
    let dir = this.abs(path ?? '.');
    if (path && /[*?]/.test(path.split('\\').pop())) { filter = path.split('\\').pop(); dir = this.abs(path.split('\\').slice(0, -1).join('\\') || '.'); }
    const node = this.fs.get(dir);
    if (!node) return fail(this.psError(stage, `Cannot find path '${dir}' because it does not exist.`, 'ObjectNotFound', 'PathNotFound,Microsoft.PowerShell.Commands.GetChildItemCommand', dir));
    if (node.type !== 'dir') return { objects: [{ Mode: '-a----', LastWriteTime: node.mtime, Length: node.size ?? this.content(node).length, Name: node.path.split('\\').pop(), FullName: node.path, Directory: this.fs.parent(node.path), _file: true }], render: (o) => this.renderFiles(o), code: 0, stdout: '', stderr: '' };
    this.emit('fs.list', { path: node.path, ok: true });
    return { objects: this.fileObjects(node.path, recurse, filter), render: (o) => this.renderFiles(o), code: 0, stdout: '', stderr: '' };
  }

  c_set_location(args, input, stage) {
    const target = args.filter((a) => !a.startsWith('-'))[0] ?? 'C:\\Users\\Administrator';
    const path = this.abs(target);
    const node = this.fs.get(path);
    if (!node || node.type !== 'dir') return fail(this.psError(stage, `Cannot find path '${path}' because it does not exist.`, 'ObjectNotFound', 'PathNotFound,Microsoft.PowerShell.Commands.SetLocationCommand', path));
    this.cwd = node.path;
    this.emit('fs.cd', { path: node.path });
    return ok();
  }
  c_get_location() { return ok(`\nPath\n----\n${this.cwd}\n\n`); }

  c_get_content(args, input, stage) {
    let path = null;
    let tail = null;
    let head = null;
    let wait = false;
    for (let i = 0; i < args.length; i++) {
      const a = args[i].toLowerCase();
      if (a === '-tail' || a === '-last') tail = Number(args[++i]);
      else if (a === '-head' || a === '-totalcount' || a === '-first') head = Number(args[++i]);
      else if (a === '-wait') wait = true;
      else if (a === '-path' || a === '-literalpath') path = args[++i];
      else if (a === '-encoding') i++;
      else path = args[i];
    }
    if (!path && input?.objects?.length && input.objects[0].FullName) path = input.objects[0].FullName;
    if (!path) return unsupported('Get-Content（請指定檔案路徑）');
    const abs = this.abs(path);
    const node = this.fs.get(abs);
    if (!node) return fail(this.psError(stage, `Cannot find path '${abs}' because it does not exist.`, 'ObjectNotFound', 'PathNotFound,Microsoft.PowerShell.Commands.GetContentCommand', abs));
    if (node.type === 'dir') return fail(this.psError(stage, `Access to the path '${abs}' is denied.`, 'PermissionDenied', 'GetContentReaderUnauthorizedAccessError,Microsoft.PowerShell.Commands.GetContentCommand', abs));
    let l = lines(this.content(node));
    if (tail !== null) l = l.slice(Math.max(0, l.length - tail));
    if (head !== null) l = l.slice(0, head);
    this.emit('fs.read', { path: node.path });
    if (node.gen === 'pglog') this.emit('log.tail', { path: node.path });
    return { ...ok(join(l)), sim: wait ? '[模擬器] -Wait 會持續等待新內容（實際按 Ctrl+C 結束）；此處顯示目前內容。' : undefined };
  }

  c_select_string(args, input, stage) {
    let pattern = null;
    let path = null;
    let simple = false;
    let ctxNot = false;
    for (let i = 0; i < args.length; i++) {
      const a = args[i].toLowerCase();
      if (a === '-pattern') pattern = args[++i];
      else if (a === '-path') path = args[++i];
      else if (a === '-simplematch') simple = true;
      else if (a === '-notmatch') ctxNot = true;
      else if (a === '-casesensitive') { /* ignore */ }
      else if (pattern === null) pattern = args[i];
      else path = args[i];
    }
    if (pattern === null) return unsupported('Select-String（請指定 -Pattern）');
    if (path) {
      const abs = this.abs(path);
      const node = this.fs.get(abs);
      if (!node) return fail(this.psError(stage, `Cannot find path '${abs}' because it does not exist.`, 'ObjectNotFound', 'PathNotFound', abs));
      const g = grepText(this.content(node), pattern, { i: true, n: true, F: simple, E: true, v: ctxNot });
      this.emit('fs.read', { path: node.path });
      return ok(lines(g.text).map((l) => `\n${node.path.split('\\').pop()}:${l}`).join('') + '\n');
    }
    const text = input ? (input.objects && input.render ? input.render(input.objects) : input.stdout) : '';
    const g = grepText(text, pattern, { i: true, F: simple, E: true, v: ctxNot });
    return ok(g.text ? '\n' + g.text + '\n' : '');
  }

  c_findstr(args, input) {
    const flags = args.filter((a) => a.startsWith('/')).map((a) => a.toLowerCase());
    const rest = args.filter((a) => !a.startsWith('/'));
    const pattern = rest[0] ?? '';
    const text = input ? (input.objects && input.render ? input.render(input.objects) : input.stdout) : rest[1] ? this.content(this.fs.get(this.abs(rest[1])) ?? { content: '' }) : '';
    const g = grepText(text, pattern, { i: flags.includes('/i'), v: flags.includes('/v'), n: flags.includes('/n'), F: true });
    return { stdout: g.text, stderr: '', code: g.count ? 0 : 1 };
  }

  c_select_object(args, input) {
    let first = null;
    let last = null;
    let props = null;
    for (let i = 0; i < args.length; i++) {
      const a = args[i].toLowerCase();
      if (a === '-first') first = Number(args[++i]);
      else if (a === '-last') last = Number(args[++i]);
      else if (a === '-property') props = args[++i].split(',');
      else if (!a.startsWith('-')) props = args[i].split(',').map((x) => x.trim()).filter(Boolean);
    }
    if (input?.objects) {
      let objs = input.objects;
      if (first !== null) objs = objs.slice(0, first);
      if (last !== null) objs = objs.slice(-last);
      if (props && props[0] !== '*') {
        const cols = props;
        return { ...input, objects: objs, render: (o) => psTable(cols, o.map((x) => cols.map((c) => { const k = Object.keys(x).find((kk) => kk.toLowerCase() === c.toLowerCase()); const v = k ? x[k] : ''; return typeof v === 'number' && /time/i.test(c) ? fmtWin(v) : v; }))) };
      }
      return { ...input, objects: objs };
    }
    let l = lines(input?.stdout ?? '');
    if (first !== null) l = l.slice(0, first);
    if (last !== null) l = l.slice(-last);
    return ok(join(l));
  }

  c_sort_object(args, input) {
    if (!input?.objects) return input ?? ok();
    const prop = args.find((a) => !a.startsWith('-'));
    const desc = args.some((a) => a.toLowerCase() === '-descending');
    const objs = [...input.objects];
    if (prop) objs.sort((a, b) => { const k = Object.keys(a).find((x) => x.toLowerCase() === prop.toLowerCase()); return (a[k] > b[k] ? 1 : a[k] < b[k] ? -1 : 0) * (desc ? -1 : 1); });
    return { ...input, objects: objs };
  }

  c_where_object(args, input) {
    if (!input?.objects) return unsupported('Where-Object（僅支援物件管線，例如 Get-Service | Where-Object Status -eq Running）');
    const text = args.join(' ').replace(/^\{\s*|\s*\}$/g, '').replace(/\$_\./g, '');
    const m = text.match(/^(\w+)\s+-(eq|ne|like|notlike|match|gt|lt)\s+(.+)$/i);
    if (!m) return unsupported(`Where-Object 條件「${text}」`);
    const [, prop, op, rawV] = m;
    const v = rawV.replace(/^['"]|['"]$/g, '');
    const re = new RegExp('^' + v.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$', 'i');
    const objs = input.objects.filter((o) => {
      const k = Object.keys(o).find((x) => x.toLowerCase() === prop.toLowerCase());
      const val = String(o[k] ?? '');
      switch (op.toLowerCase()) {
        case 'eq': return val.toLowerCase() === v.toLowerCase();
        case 'ne': return val.toLowerCase() !== v.toLowerCase();
        case 'like': return re.test(val);
        case 'notlike': return !re.test(val);
        case 'match': return new RegExp(v, 'i').test(val);
        case 'gt': return Number(val) > Number(v);
        case 'lt': return Number(val) < Number(v);
        default: return false;
      }
    });
    return { ...input, objects: objs };
  }

  c_format_list(args, input) {
    if (!input?.objects) return input ?? ok();
    return { ...input, render: (objs) => '\n' + objs.map((o) => { const keys = Object.keys(o).filter((k) => !k.startsWith('_')); const w = Math.max(...keys.map((k) => k.length)); return keys.map((k) => `${padRight(k, w)} : ${typeof o[k] === 'number' && /time/i.test(k) ? fmtWin(o[k]) : o[k] ?? ''}`).join('\n'); }).join('\n\n') + '\n\n' };
  }
  c_format_table(args, input) { return input ?? ok(); }
  c_out_string(args, input) { return input ?? ok(); }

  c_measure_object(args, input) {
    if (args.some((a) => a.toLowerCase() === '-line')) {
      const n = lines(input?.stdout ?? '').length;
      return ok(`\nLines Words Characters Property\n----- ----- ---------- --------\n${padLeft(n, 5)}\n\n`);
    }
    const n = input?.objects ? input.objects.length : lines(input?.stdout ?? '').length;
    return ok(`\nCount    : ${n}\nAverage  :\nSum      :\nMaximum  :\nMinimum  :\nProperty :\n\n`);
  }

  c_write_output(args) { return ok(args.join(' ') + '\n'); }
  c_clear_host() { return { ...ok(), clear: true }; }
  c_get_history() { return ok('\n  Id CommandLine\n  -- -----------\n' + this.history.map((h, i) => `${padLeft(i + 1, 4)} ${h}`).join('\n') + '\n'); }
  c_hostname() { this.emit('hostname', {}); return ok(this.server.hostname + '\n'); }
  c_whoami() { this.emit('whoami', {}); return ok(`${this.server.hostname.toLowerCase()}\\administrator\n`); }
  c_exit() { return { ...ok(), sim: '[模擬器] 這是主要的遠端桌面 PowerShell 視窗，此處不會關閉。' }; }

  c_get_help() {
    return { ...ok(), sim: '[模擬器] 支援的 PowerShell 指令（含別名）：\n  Get-Service / Start-Service / Stop-Service / Restart-Service / Set-Service、sc.exe query、net start/stop\n  Get-Process、Get-ChildItem(ls,dir)、Set-Location(cd)、Get-Location(pwd)、Get-Content(cat,type) -Tail N\n  Select-String(sls)、findstr、Select-Object、Where-Object、Sort-Object、Format-List、Measure-Object\n  New-Item / mkdir、Copy-Item、Move-Item、Remove-Item、notepad\n  $env:Path、$env:Path += ";..."、$env:PGPASSWORD、Get-ChildItem env:\n  Get-NetTCPConnection、netstat -ano、Test-NetConnection、ipconfig\n  Get-PSDrive、Get-Volume、Get-CimInstance Win32_OperatingSystem / Win32_LogicalDisk、Get-Counter\n  Get-EventLog、Get-WinEvent、hostname、whoami\n  PostgreSQL：& "C:\\Program Files\\PostgreSQL\\17\\bin\\psql.exe" ...、pg_ctl.exe status' };
  }

  c_get_command(args, input, stage) {
    const name = args.find((a) => !a.startsWith('-'));
    if (!name) return unsupported('Get-Command（請指定名稱）');
    const p = this.findInPath(name);
    if (p) return ok(`\nCommandType     Name                                               Version    Source\n-----------     ----                                               -------    ------\nApplication     ${padRight(p.split('\\').pop(), 50)} 17.6.0.0   ${p}\n\n`);
    if (this['c_' + (ALIASES[name.toLowerCase()] ?? name.toLowerCase()).replace(/-/g, '_')]) return ok(`\nCommandType     Name\n-----------     ----\nCmdlet          ${name}\n\n`);
    return fail(this.psError(stage, `The term '${name}' is not recognized as the name of a cmdlet, function, script file, or operable program.`, 'ObjectNotFound', 'CommandNotFoundException,Microsoft.PowerShell.Commands.GetCommandCommand', name));
  }

  c_mkdir(args, input, stage) { return this.c_new_item(['-ItemType', 'Directory', ...args], input, stage); }

  c_new_item(args, input, stage) {
    let type = 'File';
    let path = null;
    let value = '';
    for (let i = 0; i < args.length; i++) {
      const a = args[i].toLowerCase();
      if (a === '-itemtype' || a === '-type') type = args[++i];
      else if (a === '-path') path = args[++i];
      else if (a === '-value') value = args[++i];
      else if (a === '-force' || a === '-name') { if (a === '-name') path = (path ? path + '\\' : '') + args[++i]; }
      else path = args[i];
    }
    if (!path) return unsupported('New-Item（請指定 -Path）');
    const abs = this.abs(path);
    if (this.fs.get(abs)) return fail(this.psError(stage, `An item with the specified name ${abs} already exists.`, 'ResourceExists', 'DirectoryExist,Microsoft.PowerShell.Commands.NewItemCommand', abs));
    if (!this.fs.get(abs.slice(0, 3))) return fail(this.psError(stage, `Cannot find drive. A drive with the name '${abs[0]}' does not exist.`, 'ObjectNotFound', 'DriveNotFoundException', abs[0]));
    if (/^dir/i.test(type)) this.fs.mkdirp(abs, 'BUILTIN\\Administrators', '', 0o777);
    else this.fs.file(abs, value, 'BUILTIN\\Administrators', '', 0o777);
    this.emit('fs.mkdir', { path: abs });
    const n = this.fs.get(abs);
    return ok(this.renderFiles([{ Mode: n.type === 'dir' ? 'd-----' : '-a----', LastWriteTime: n.mtime, Length: n.type === 'dir' ? null : 0, Name: abs.split('\\').pop(), Directory: this.fs.parent(abs) }]));
  }

  c_copy_item(args, input, stage) {
    const rest = args.filter((a) => !a.startsWith('-'));
    if (rest.length < 2) return unsupported('Copy-Item（需要來源與目的地）');
    const src = this.abs(rest[0]);
    let dst = this.abs(rest[1]);
    const node = this.fs.get(src);
    if (!node) return fail(this.psError(stage, `Cannot find path '${src}' because it does not exist.`, 'ObjectNotFound', 'PathNotFound,Microsoft.PowerShell.Commands.CopyItemCommand', src));
    if (this.fs.isDir(dst)) dst = `${dst}\\${src.split('\\').pop()}`;
    this.fs.file(dst, node.gen ? this.content(node) : node.content, 'BUILTIN\\Administrators', '', 0o777);
    this.emit('fs.copy', { from: src, to: dst });
    return ok();
  }

  c_move_item(args, input, stage) {
    const rest = args.filter((a) => !a.startsWith('-'));
    const src = this.abs(rest[0]);
    const node = this.fs.get(src);
    if (!node) return fail(this.psError(stage, `Cannot find path '${src}' because it does not exist.`, 'ObjectNotFound', 'PathNotFound', src));
    let dst = this.abs(rest[1]);
    if (this.fs.isDir(dst)) dst = `${dst}\\${src.split('\\').pop()}`;
    for (const n of this.fs.walk(src)) this.fs.put(dst + n.path.slice(src.length), { ...n });
    this.fs.remove(src);
    this.emit('fs.move', { from: src, to: dst });
    return ok();
  }
  c_rename_item(args, input, stage) {
    const rest = args.filter((a) => !a.startsWith('-'));
    const src = this.abs(rest[0]);
    return this.c_move_item([src, `${this.fs.parent(src)}\\${rest[1]}`], input, stage);
  }

  c_remove_item(args, input, stage) {
    const rec = args.some((a) => /^-r(ecurse)?$/i.test(a));
    const rest = args.filter((a) => !a.startsWith('-'));
    for (const r of rest) {
      const abs = this.abs(r);
      const node = this.fs.get(abs);
      if (!node) return fail(this.psError(stage, `Cannot find path '${abs}' because it does not exist.`, 'ObjectNotFound', 'PathNotFound,Microsoft.PowerShell.Commands.RemoveItemCommand', abs));
      if (node.type === 'dir' && this.fs.list(abs).length && !rec) return unsupported('互動確認（目錄非空，請加 -Recurse）');
      const p = profileOf(this.server);
      const hitsData = this.server.installed && (this.fs.key(abs) === this.fs.key(p.dataDir) || this.fs.key(abs).startsWith(this.fs.key(p.dataDir) + '\\') || this.fs.key(p.dataDir).startsWith(this.fs.key(abs) + '\\'));
      if (hitsData && this.server.service.state === 'running') {
        return fail(this.psError(stage, `Cannot remove item ${abs}: The process cannot access the file '${abs}' because it is being used by another process.`, 'WriteError', 'RemoveFileSystemItemIOError,Microsoft.PowerShell.Commands.RemoveItemCommand', abs));
      }
      this.fs.remove(abs);
      this.emit('fs.remove', { path: abs, recursive: rec, dataDir: hitsData });
      if (hitsData) { this.server.dataDestroyed = true; return { ...ok(), sim: '[模擬器] 你剛刪除了 PostgreSQL 資料目錄！真實環境中只能從備份還原。（可在「設定」重置模擬環境）' }; }
    }
    return ok();
  }

  c_notepad(args) {
    const f = args.find((a) => !a.startsWith('-'));
    if (!f) return unsupported('notepad（請指定檔案）');
    const path = this.abs(f);
    const node = this.fs.get(path);
    this.emit('fs.open', { path, canWrite: true });
    return {
      ...ok(),
      editor: {
        path, title: `Notepad - ${path.split('\\').pop()}`, content: node ? this.content(node) : '', readonly: false, user: 'Administrator',
        save: (text) => {
          const n = this.fs.get(path);
          if (n) { n.content = text; n.mtime = this.world.now; } else this.fs.file(path, text, 'BUILTIN\\Administrators', '', 0o777);
          this.emit('fs.write', { path, via: 'editor' });
          return { ok: true, message: '已儲存' };
        },
      },
    };
  }
  c_set_content(args, input, stage) {
    if (args.length === 0) return unsupported('Set-Content');
    return { ...unsupported('Set-Content（請使用 notepad 編輯設定檔）'), sim: '[模擬器] 注意：在 PowerShell 中「sc」是 Set-Content 的別名！查詢服務請使用 sc.exe query <服務名稱>。' + (stage ? '' : '') };
  }

  c_icacls(args) {
    const path = this.abs(args[0] ?? '.');
    const p = profileOf(this.server);
    const node = this.fs.get(path);
    if (!node) return fail(`${args[0]}: The system cannot find the file specified.\nSuccessfully processed 0 files; Failed processing 1 files`);
    const gi = args.findIndex((a) => a.toLowerCase() === '/grant');
    if (gi >= 0) {
      const spec = args[gi + 1] ?? '';
      if (/network service/i.test(spec) && /\(F\)|\bF\b|\(M\)|:M|:F/i.test(spec)) node.pgWritable = true;
      this.emit('fs.acl', { path, grant: spec });
      return ok(`processed file: ${path}\nSuccessfully processed 1 files; Failed processing 0 files\n`);
    }
    const isData = this.fs.key(path).startsWith(this.fs.key(p.dataDir)) || node.pgWritable;
    this.emit('fs.acl', { path });
    return ok(`${path} ${isData ? 'NT AUTHORITY\\NETWORK SERVICE:(OI)(CI)(F)\n' + ' '.repeat(path.length + 1) : ''}BUILTIN\\Administrators:(OI)(CI)(F)\n${' '.repeat(path.length + 1)}NT AUTHORITY\\SYSTEM:(OI)(CI)(F)\n${' '.repeat(path.length + 1)}CREATOR OWNER:(OI)(CI)(IO)(F)\n\nSuccessfully processed 1 files; Failed processing 0 files\n`);
  }

  // ------------------------------------------------------------ 服務

  services() {
    const s = this.server;
    const p = profileOf(s);
    const list = [
      { Status: 'Running', Name: 'Dnscache', DisplayName: 'DNS Client', StartType: 'Automatic' },
      { Status: 'Running', Name: 'EventLog', DisplayName: 'Windows Event Log', StartType: 'Automatic' },
      { Status: 'Running', Name: 'LanmanServer', DisplayName: 'Server', StartType: 'Automatic' },
      { Status: 'Stopped', Name: 'Spooler', DisplayName: 'Print Spooler', StartType: 'Disabled' },
      { Status: 'Running', Name: 'W32Time', DisplayName: 'Windows Time', StartType: 'Automatic' },
      { Status: 'Running', Name: 'WinRM', DisplayName: 'Windows Remote Management (WS-Management)', StartType: 'Automatic' },
      { Status: 'Stopped', Name: 'wuauserv', DisplayName: 'Windows Update', StartType: 'Manual' },
    ];
    if (s.installed) list.push({ Status: s.service.state === 'running' ? 'Running' : 'Stopped', Name: p.serviceName, DisplayName: p.displayName, StartType: s.service.enabled ? 'Automatic' : 'Manual' });
    return list.sort((a, b) => a.Name.localeCompare(b.Name));
  }

  renderServices(objs) {
    return psTable(['Status', 'Name', 'DisplayName'], objs.map((o) => [o.Status, o.Name, o.DisplayName]));
  }

  findServices(pattern) {
    const re = new RegExp('^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i');
    return this.services().filter((x) => re.test(x.Name) || re.test(x.DisplayName));
  }

  c_get_service(args, input, stage) {
    let name = null;
    for (let i = 0; i < args.length; i++) {
      const a = args[i].toLowerCase();
      if (a === '-name' || a === '-displayname') name = args[++i];
      else if (!a.startsWith('-')) name = args[i];
    }
    const svc = name ? this.findServices(name) : this.services();
    const isPg = svc.some((x) => x.Name.startsWith('postgresql'));
    this.emit('service.status', { unit: isPg ? 'cluster' : 'other', via: 'Get-Service', state: this.server.service.state, pattern: name });
    if (name && !svc.length) {
      return {
        stdout: '', code: 1,
        stderr: this.psError(stage, `Cannot find any service with service name '${name}'.`, 'ObjectNotFound', 'NoServiceFoundForGivenName,Microsoft.PowerShell.Commands.GetServiceCommand', name),
        sim: /postgres/i.test(name) && this.server.installed ? `[模擬器] 提示：EDB 安裝版的服務名稱是「${profileOf(this.server).serviceName}」，可用萬用字元查詢：Get-Service postgresql*` : undefined,
      };
    }
    return { objects: svc, render: (o) => this.renderServices(o), stdout: '', stderr: '', code: 0 };
  }

  pgService(name) {
    const p = profileOf(this.server);
    if (!name) return null;
    const svc = this.findServices(name);
    return svc.find((x) => x.Name === p.serviceName) ? p : svc.length ? 'other' : null;
  }

  serviceAction(verb, args, input, stage) {
    const name = args.filter((a) => !a.startsWith('-')).pop() ?? input?.objects?.[0]?.Name;
    const s = this.server;
    const p = this.pgService(name);
    if (!p) return fail(this.psError(stage, `Cannot find any service with service name '${name}'.`, 'ObjectNotFound', `NoServiceFoundForGivenName,Microsoft.PowerShell.Commands.${verb}ServiceCommand`, name));
    if (p === 'other') return unsupported(`操作非 PostgreSQL 的 Windows 服務 ${name}`);
    const label = `${p.displayName} (${p.serviceName})`;
    if (verb === 'Stop') {
      const was = s.service.state === 'running';
      stopService(this.world, s);
      this.emit('service.stop', { unit: 'cluster', via: 'Stop-Service' });
      return { ...ok(), warn: was ? `WARNING: Waiting for service '${label}' to stop...` : undefined };
    }
    if (verb === 'Start' || verb === 'Restart') {
      if (verb === 'Restart') stopService(this.world, s);
      const r = s.dataDestroyed ? { ok: false } : startService(this.world, s, { via: 'service' });
      if (s.dataDestroyed) s.service.state = 'stopped';
      this.emit(verb === 'Start' ? 'service.start' : 'service.restart', { unit: 'cluster', ok: r.ok, via: `${verb}-Service` });
      if (!r.ok) {
        s.service.state = 'stopped';
        return fail(this.psError(stage, `Service '${label}' cannot be started due to the following error: Cannot start service ${p.serviceName} on computer '.'.`, 'OpenError', `CouldNotStartService,Microsoft.PowerShell.Commands.${verb}ServiceCommand`, label), 1, { sim: '[模擬器] 提示：服務啟動失敗時，到 Data Directory 下的 log 資料夾查看最新的 PostgreSQL log，或用 Get-EventLog -LogName Application -Newest 10 查看事件記錄。' });
      }
      return { ...ok(), warn: `WARNING: Waiting for service '${label}' to start...` };
    }
    return unsupported(verb);
  }
  c_start_service(args, input, stage) { return this.serviceAction('Start', args, input, stage); }
  c_stop_service(args, input, stage) { return this.serviceAction('Stop', args, input, stage); }
  c_restart_service(args, input, stage) { return this.serviceAction('Restart', args, input, stage); }
  c_set_service(args) {
    const i = args.findIndex((a) => a.toLowerCase() === '-startuptype');
    if (i < 0) return unsupported('Set-Service（目前僅支援 -StartupType）');
    this.server.service.enabled = /auto/i.test(args[i + 1]);
    this.emit('service.enable', { enabled: this.server.service.enabled });
    return ok();
  }

  c_sc(args) {
    const verb = (args[0] || '').toLowerCase();
    const name = args[1];
    const p = profileOf(this.server);
    if (!name || name.toLowerCase() !== p.serviceName.toLowerCase() || !this.server.installed) return fail(`[SC] OpenService FAILED 1060:\n\nThe specified service does not exist as an installed service.\n`, 1060);
    const s = this.server;
    const state = s.service.state === 'running' ? '4  RUNNING' : '1  STOPPED';
    if (verb === 'query' || verb === 'queryex') {
      this.emit('service.status', { unit: 'cluster', via: 'sc.exe' });
      return ok(`\nSERVICE_NAME: ${p.serviceName}\n        TYPE               : 10  WIN32_OWN_PROCESS\n        STATE              : ${state}\n                                (STOPPABLE, NOT_PAUSABLE, ACCEPTS_SHUTDOWN)\n        WIN32_EXIT_CODE    : 0  (0x0)\n        SERVICE_EXIT_CODE  : 0  (0x0)\n        CHECKPOINT         : 0x0\n        WAIT_HINT          : 0x0\n${verb === 'queryex' ? `        PID                : ${s.service.pid ?? 0}\n        FLAGS              :\n` : ''}`);
    }
    if (verb === 'qc') {
      this.emit('service.status', { unit: 'cluster', via: 'sc.exe qc' });
      return ok(`[SC] QueryServiceConfig SUCCESS\n\nSERVICE_NAME: ${p.serviceName}\n        TYPE               : 10  WIN32_OWN_PROCESS\n        START_TYPE         : ${s.service.enabled ? '2   AUTO_START' : '3   DEMAND_START'}\n        ERROR_CONTROL      : 1   NORMAL\n        BINARY_PATH_NAME   : "${p.binDir}\\pg_ctl.exe" runservice -N "${p.serviceName}" -D "${p.dataDir}" -w\n        LOAD_ORDER_GROUP   :\n        TAG                : 0\n        DISPLAY_NAME       : ${p.displayName}\n        DEPENDENCIES       : RPCSS\n        SERVICE_START_NAME : NT AUTHORITY\\NetworkService\n`);
    }
    if (verb === 'stop' || verb === 'start') return this.serviceAction(verb === 'stop' ? 'Stop' : 'Start', [name], null, `sc.exe ${verb} ${name}`);
    return unsupported(`sc.exe ${verb}`);
  }

  c_net(args) {
    const verb = (args[0] || '').toLowerCase();
    const name = args.slice(1).join(' ');
    if (verb === 'start' || verb === 'stop') {
      const r = this.serviceAction(verb === 'stop' ? 'Stop' : 'Start', [name], null, `net ${verb} ${name}`);
      if (r.code !== 0) return r;
      const p = profileOf(this.server);
      return ok(`The ${p.displayName} service is ${verb === 'stop' ? 'stopping' : 'starting'}.\nThe ${p.displayName} service was ${verb === 'stop' ? 'stopped' : 'started'} successfully.\n\n`);
    }
    return unsupported(`net ${verb}`);
  }

  // ------------------------------------------------------------ 程序、網路、資源

  processes() {
    const s = this.server;
    const list = [
      { Handles: 1520, NPM: 30, PM: 12400, WS: 41000, CPU: 12.5, Id: 812, ProcessName: 'svchost' },
      { Handles: 2210, NPM: 41, PM: 98000, WS: 120000, CPU: 4.1, Id: 5204, ProcessName: 'powershell' },
      { Handles: 830, NPM: 22, PM: 8200, WS: 21000, CPU: 1.2, Id: 640, ProcessName: 'lsass' },
    ];
    if (s.service.state === 'running') {
      list.push({ Handles: 140, NPM: 10, PM: 2100, WS: 7400, CPU: 0.05, Id: s.service.pid - 4, ProcessName: 'pg_ctl' });
      list.push({ Handles: 231, NPM: 15, PM: 9876, WS: 19012, CPU: 0.48, Id: s.service.pid, ProcessName: 'postgres' });
      for (const pid of Object.values(s.bgPids)) list.push({ Handles: 180, NPM: 12, PM: 4300, WS: 11200, CPU: 0.02, Id: pid, ProcessName: 'postgres' });
      for (const c of s.connections) list.push({ Handles: 190, NPM: 12, PM: 5200, WS: 14800, CPU: c.state === 'active' ? 3.4 : 0.03, Id: c.pid, ProcessName: 'postgres' });
    }
    return list.sort((a, b) => a.ProcessName.localeCompare(b.ProcessName) || a.Id - b.Id);
  }

  c_get_process(args, input, stage) {
    const name = args.find((a) => !a.startsWith('-'));
    let list = this.processes();
    if (name) {
      const re = new RegExp('^' + name.replace(/\*/g, '.*') + '$', 'i');
      list = list.filter((x) => re.test(x.ProcessName));
      if (!list.length) return fail(this.psError(stage, `Cannot find a process with the name "${name}". Verify the process name and call the cmdlet again.`, 'ObjectNotFound', 'NoProcessFoundForGivenName,Microsoft.PowerShell.Commands.GetProcessCommand', name));
    }
    this.emit('proc.list', { args: `Get-Process ${name ?? ''}` });
    return {
      objects: list, code: 0, stdout: '', stderr: '',
      render: (o) => `\nHandles  NPM(K)    PM(K)      WS(K)     CPU(s)     Id  SI ProcessName\n-------  ------    -----      -----     ------     --  -- -----------\n${o.map((x) => `${padLeft(x.Handles, 7)} ${padLeft(x.NPM, 7)} ${padLeft(x.PM, 8)} ${padLeft(x.WS, 10)} ${padLeft(x.CPU.toFixed(2), 10)} ${padLeft(x.Id, 6)}   0 ${x.ProcessName}`).join('\n')}\n\n`,
    };
  }

  c_stop_process() { return unsupported('Stop-Process（強制結束 postgres 程序會觸發 crash recovery，正式環境請勿使用；中斷連線請用 pg_terminate_backend）'); }

  listenRows() {
    const s = this.server;
    if (s.service.state !== 'running') return [];
    const la = String(effective(s, 'listen_addresses'));
    const port = effective(s, 'port');
    if (la === '*' || la.includes('0.0.0.0')) return [['0.0.0.0', port], ['::', port]];
    return [['127.0.0.1', port], ['::1', port]];
  }

  c_netstat(args) {
    const s = this.server;
    const rows = [['TCP', '0.0.0.0:135', '0.0.0.0:0', 'LISTENING', 960], ['TCP', '0.0.0.0:3389', '0.0.0.0:0', 'LISTENING', 1104], ['TCP', '0.0.0.0:5985', '0.0.0.0:0', 'LISTENING', 4]];
    for (const [a, p] of this.listenRows()) rows.push(['TCP', a.includes(':') ? `[${a}]:${p}` : `${a}:${p}`, a.includes(':') ? '[::]:0' : '0.0.0.0:0', 'LISTENING', s.service.pid]);
    for (const c of s.connections.filter((x) => x.clientAddr && !x.player)) rows.push(['TCP', `${s.ip}:5432`, `${c.clientAddr}:${c.clientPort}`, 'ESTABLISHED', c.pid]);
    this.emit('net.ss', { args: 'netstat ' + args.join(' ') });
    return ok(`\nActive Connections\n\n  Proto  Local Address          Foreign Address        State           PID\n${rows.map((r) => `  ${padRight(r[0], 6)} ${padRight(r[1], 22)} ${padRight(r[2], 22)} ${padRight(r[3], 15)} ${r[4]}`).join('\n')}\n`);
  }

  c_get_nettcpconnection(args) {
    const s = this.server;
    const pi = args.findIndex((a) => a.toLowerCase() === '-localport');
    const port = pi >= 0 ? Number(args[pi + 1]) : null;
    let rows = this.listenRows().map(([a, p]) => [a, p, a.includes(':') ? '::' : '0.0.0.0', 0, 'Listen', s.service.pid]);
    rows = rows.concat(s.connections.filter((x) => x.clientAddr && !x.player).map((c) => [s.ip, 5432, c.clientAddr, c.clientPort, 'Established', c.pid]));
    if (port) rows = rows.filter((r) => Number(r[1]) === port);
    if (args.some((a) => /listen/i.test(a))) rows = rows.filter((r) => r[4] === 'Listen');
    this.emit('net.ss', { args: 'Get-NetTCPConnection ' + args.join(' ') });
    if (!rows.length) return fail(`Get-NetTCPConnection : No matching MSFT_NetTCPConnection objects found by CIM query for instances of the ROOT/StandardCimv2/MSFT_NetTCPConnection class on the  CIM server: SELECT * FROM MSFT_NetTCPConnection  WHERE ((LocalPort = ${port})). Verify query parameters and retry.`);
    return ok(psTable(['LocalAddress', 'LocalPort', 'RemoteAddress', 'RemotePort', 'State', 'AppliedSetting', 'OwningProcess'], rows.map((r) => [r[0], r[1], r[2], r[3], r[4], '', r[5]])));
  }

  c_test_netconnection(args) {
    const s = this.server;
    const host = args.find((a) => !a.startsWith('-') && !/^\d+$/.test(a)) ?? 'internetbeacon.msedge.net';
    const pi = args.findIndex((a) => a.toLowerCase() === '-port');
    const port = pi >= 0 ? Number(args[pi + 1]) : null;
    const local = ['localhost', '127.0.0.1', s.hostname.toLowerCase(), s.ip].includes(host.toLowerCase());
    if (!local) return unsupported(`連線到外部主機 ${host}`);
    const la = String(s.installed ? effective(s, 'listen_addresses') : '');
    const open = port === 5432 && s.service.state === 'running' && (host === 'localhost' || host === '127.0.0.1' || la === '*');
    this.emit('net.test', { host, port, ok: open });
    const addr = host === 'localhost' ? '::1' : host === s.hostname.toLowerCase() ? s.ip : host;
    if (!port) return ok(`\nComputerName           : ${host}\nRemoteAddress          : ${addr}\nInterfaceAlias         : Loopback Pseudo-Interface 1\nSourceAddress          : ${addr}\nPingSucceeded          : True\n\n`);
    return { ...ok(`\nComputerName     : ${host}\nRemoteAddress    : ${addr}\nRemotePort       : ${port}\nInterfaceAlias   : ${addr === s.ip ? 'Ethernet0' : 'Loopback Pseudo-Interface 1'}\nSourceAddress    : ${addr}\nTcpTestSucceeded : ${open ? 'True' : 'False'}\n\n`), warn: open ? undefined : `WARNING: TCP connect to (${addr} : ${port}) failed` };
  }

  c_ipconfig() {
    return ok(`\nWindows IP Configuration\n\n\nEthernet adapter Ethernet0:\n\n   Connection-specific DNS Suffix  . : corp.local\n   IPv4 Address. . . . . . . . . . . : ${this.server.ip}\n   Subnet Mask . . . . . . . . . . . : 255.255.0.0\n   Default Gateway . . . . . . . . . : 10.10.0.1\n`);
  }

  c_get_psdrive(args) {
    const name = (args.find((a) => !a.startsWith('-')) || '').replace(':', '').toUpperCase();
    let disks = diskUsage(this.server);
    if (name) disks = disks.filter((d) => d.dev === name);
    this.emit('res.disk', { via: 'Get-PSDrive' });
    return ok(`\nName           Used (GB)     Free (GB) Provider      Root                                               CurrentLocation\n----           ---------     --------- --------      ----                                               ---------------\n${disks.map((d) => `${padRight(d.dev, 14)} ${padLeft((d.used / 2 ** 30).toFixed(2), 9)} ${padLeft((d.avail / 2 ** 30).toFixed(2), 13)} FileSystem    ${padRight(d.mount, 50)} ${d.dev === 'C' ? this.cwd.slice(3) : ''}`).join('\n')}\n\n`);
  }

  c_get_volume() {
    this.emit('res.disk', { via: 'Get-Volume' });
    const disks = diskUsage(this.server);
    return ok(psTable(['DriveLetter', 'FriendlyName', 'FileSystemType', 'DriveType', 'HealthStatus', 'OperationalStatus', 'SizeRemaining', 'Size'], disks.map((d) => [d.dev, d.dev === 'C' ? '' : 'Data', 'NTFS', 'Fixed', 'Healthy', 'OK', humanSize(d.avail) + 'B', humanSize(d.size) + 'B'])));
  }

  c_get_ciminstance(args) {
    const cls = (args.find((a) => !a.startsWith('-')) || '').toLowerCase();
    const s = this.server;
    if (cls === 'win32_operatingsystem') {
      const m = memInfo(s);
      this.emit('res.mem', { via: 'Get-CimInstance' });
      return ok(`\nSystemDirectory        : C:\\Windows\\system32\nBuildNumber            : 20348\nVersion                : 10.0.20348\nCaption                : Microsoft Windows Server 2022 Standard\nTotalVisibleMemorySize : ${Math.round(m.total / 1024)}\nFreePhysicalMemory     : ${Math.round((m.free + m.cache) / 1024)}\nLastBootUpTime         : ${fmtWin(this.world.now - 12 * 86400000)}\n\n`);
    }
    if (cls === 'win32_logicaldisk') {
      this.emit('res.disk', { via: 'Get-CimInstance' });
      return ok(psTable(['DeviceID', 'DriveType', 'ProviderName', 'VolumeName', 'Size', 'FreeSpace'], diskUsage(s).map((d) => [d.dev + ':', 3, '', d.dev === 'C' ? '' : 'Data', Math.round(d.size), Math.round(d.avail)])));
    }
    if (cls === 'win32_processor') {
      this.emit('res.cpu', { via: 'Get-CimInstance' });
      return ok(`\nDeviceID Name                                      Caption                               MaxClockSpeed SocketDesignation Manufacturer\n-------- ----                                      -------                               ------------- ----------------- ------------\nCPU0     Intel(R) Xeon(R) Gold 6338 CPU @ 2.00GHz  Intel64 Family 6 Model 106 Stepping 6 1995          CPU 0             GenuineIntel\n\n`);
    }
    if (cls === 'win32_service') {
      return this.c_get_service(args.slice(1), null, 'Get-CimInstance');
    }
    return unsupported(`Get-CimInstance ${cls}`);
  }
  c_get_wmiobject(args) { return this.c_get_ciminstance(args); }

  c_get_counter(args) {
    const s = this.server;
    const q = args.join(' ');
    this.emit('res.cpu', { via: 'Get-Counter' });
    if (/processor/i.test(q) || !q) return ok(`\nTimestamp                 CounterSamples\n---------                 --------------\n${fmtWin(this.world.now)}       \\\\${s.hostname.toLowerCase()}\\processor(_total)\\% processor time :\n                          ${cpuPct(s).toFixed(4)}\n\n`);
    if (/memory/i.test(q)) { this.emit('res.mem', { via: 'Get-Counter' }); return ok(`\nTimestamp                 CounterSamples\n---------                 --------------\n${fmtWin(this.world.now)}       \\\\${s.hostname.toLowerCase()}\\memory\\available mbytes :\n                          ${Math.round((memInfo(s).free + memInfo(s).cache) / 2 ** 20)}\n\n`); }
    return unsupported(`Get-Counter ${q}`);
  }

  c_get_eventlog(args) {
    let logName = 'System';
    let newest = 20;
    let source = null;
    let entryType = null;
    for (let i = 0; i < args.length; i++) {
      const a = args[i].toLowerCase();
      if (a === '-logname') logName = args[++i];
      else if (a === '-newest') newest = Number(args[++i]);
      else if (a === '-source') source = args[++i];
      else if (a === '-entrytype') entryType = args[++i];
      else if (!a.startsWith('-')) logName = args[i];
    }
    let ev = this.server.winEvents.filter((e) => e.log.toLowerCase() === logName.toLowerCase());
    if (source) ev = ev.filter((e) => e.source.toLowerCase().includes(source.toLowerCase().replace(/\*/g, '')));
    if (entryType) ev = ev.filter((e) => e.entryType.toLowerCase() === entryType.toLowerCase());
    ev = ev.slice(-newest).reverse();
    this.emit('journal.read', { via: 'Get-EventLog', log: logName });
    if (!ev.length) return ok('', { sim: '[模擬器] 沒有符合條件的事件。' });
    return ok(`\n   Index Time          EntryType   Source                 InstanceID Message\n   ----- ----          ---------   ------                 ---------- -------\n${ev.map((e) => `${padLeft(e.index, 8)} ${fmtWin(e.t).slice(5, 16)}   ${padRight(e.entryType, 11)} ${padRight(e.source.length > 22 ? e.source.slice(0, 19) + '...' : e.source, 22)} ${padLeft(e.eventId === 7036 ? 1073748860 : e.eventId === 7024 ? 3221232496 : e.eventId, 10)} ${e.message.split('\r\n')[0]}`).join('\n')}\n\n`);
  }

  c_get_winevent(args) {
    const li = args.findIndex((a) => a.toLowerCase() === '-logname');
    const mi = args.findIndex((a) => a.toLowerCase() === '-maxevents');
    const logName = li >= 0 ? args[li + 1] : 'System';
    const n = mi >= 0 ? Number(args[mi + 1]) : 20;
    const ev = this.server.winEvents.filter((e) => e.log.toLowerCase() === logName.toLowerCase()).slice(-n).reverse();
    this.emit('journal.read', { via: 'Get-WinEvent', log: logName });
    return ok(`\n   ProviderName: ${ev[0]?.source ?? ''}\n\nTimeCreated                      Id LevelDisplayName Message\n-----------                      -- ---------------- -------\n${ev.map((e) => `${padRight(fmtWin(e.t), 32)} ${padLeft(e.eventId, 4)} ${padRight(e.entryType, 16)} ${e.message.split('\r\n')[0]}`).join('\n')}\n\n`);
  }

  c_start_process(args, input, stage) {
    const fi = args.findIndex((a) => a.toLowerCase() === '-filepath');
    const file = fi >= 0 ? args[fi + 1] : args.find((a) => !a.startsWith('-'));
    const ai = args.findIndex((a) => a.toLowerCase() === '-argumentlist');
    const argText = ai >= 0 ? args[ai + 1] : '';
    if (!file) return unsupported('Start-Process（請指定 -FilePath）');
    return this.external(stage, file, this.split(argText));
  }

  // ------------------------------------------------------------ PostgreSQL 工具

  pgctl(args) {
    const s = this.server;
    const p = profileOf(s);
    const action = args.find((a) => ['status', 'start', 'stop', 'restart', 'reload'].includes(a));
    const di = args.indexOf('-D');
    const dd = di >= 0 ? args[di + 1] : this.envGet('PGDATA');
    if (!dd) return fail('pg_ctl: no database directory specified and environment variable PGDATA unset\nTry "pg_ctl --help" for more information.');
    if (this.fs.key(this.abs(dd)) !== this.fs.key(p.dataDir)) return fail(`pg_ctl: directory "${dd}" does not exist`);
    if (action === 'status') {
      this.emit('service.status', { unit: 'cluster', via: 'pg_ctl' });
      if (s.service.state !== 'running') return { stdout: 'pg_ctl: no server running\n', stderr: '', code: 3 };
      return ok(`pg_ctl: server is running (PID: ${s.service.pid})\nC:/Program Files/PostgreSQL/${p.major}/bin/postgres.exe "-D" "${p.dataDir}"\n`);
    }
    if (action === 'reload') {
      if (s.service.state !== 'running') return fail(`pg_ctl: PID file "${p.dataDir}/postmaster.pid" does not exist\nIs server running?`);
      reloadConfig(this.world, s);
      this.emit('service.reload', { unit: 'cluster', ok: true, via: 'pg_ctl' });
      return ok('server signaled\n');
    }
    return { stdout: '', stderr: '', code: 1, sim: `[模擬器] 以 Windows 服務執行的 PostgreSQL 請用 ${action === 'stop' ? 'Stop-Service' : action === 'start' ? 'Start-Service' : 'Restart-Service'} ${p.serviceName} 管理；直接用 pg_ctl ${action} 會讓服務管理員的狀態與實際不一致。` };
  }

  psql(args) {
    const o = { user: null, db: null, host: null, port: 5432, cmd: null, noPassword: false };
    const pos = [];
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === '-U' || a === '--username') o.user = args[++i];
      else if (/^-U./.test(a)) o.user = a.slice(2);
      else if (a === '-d' || a === '--dbname') o.db = args[++i];
      else if (a === '-h' || a === '--host') o.host = args[++i];
      else if (a === '-p' || a === '--port') o.port = Number(args[++i]);
      else if (a === '-c' || a === '--command') o.cmd = args[++i];
      else if (a === '-l' || a === '--list') o.cmd = '\\l';
      else if (a === '-w') o.noPassword = true;
      else if (a === '-V' || a === '--version') { this.emit('pg.version', { via: 'psql --version' }); return ok(`psql (PostgreSQL) ${profileOf(this.server).version}\n`); }
      else if (a.startsWith('-')) { /* ignore */ } else pos.push(a);
    }
    if (pos[0] && !o.db) o.db = pos[0];
    if (pos[1] && !o.user) o.user = pos[1];
    o.user = o.user ?? this.envGet('PGUSER') ?? 'Administrator';
    o.db = o.db ?? this.envGet('PGDATABASE') ?? o.user;
    o.host = o.host ?? 'localhost';
    const password = this.envGet('PGPASSWORD');
    const r = psqlConnect(this.engine, this.server, { ...o, password, osUser: 'Administrator' });
    const finish = (rr) => {
      if (rr.error) return { stdout: '', stderr: rr.error, code: 2, sim: /user "Administrator"/.test(rr.error) ? '[模擬器] 提示：psql 未指定 -U 時，預設使用目前的 Windows 帳號名稱（Administrator）當作資料庫角色。請加上 -U postgres。' : undefined };
      if (o.cmd) {
        const res = rr.psql.input(o.cmd.trim().startsWith('\\') ? o.cmd : o.cmd.replace(/;?\s*$/, ';'));
        rr.psql.close();
        return { stdout: res.lines.filter((l) => l.cls === 'out' || l.cls === 'notice').map((l) => l.text).join('\n') + '\n', stderr: res.lines.filter((l) => l.cls === 'err').map((l) => l.text).join('\n'), code: 0, sim: res.lines.filter((l) => l.cls === 'sim').map((l) => l.text).join('\n') || undefined };
      }
      return { stdout: '', stderr: '', code: 0, psql: rr.psql };
    };
    if (r.needPassword) {
      return {
        stdout: '', stderr: '', code: 0,
        prompt: {
          text: r.prompt, mask: true,
          handler: (pw) => {
            const f = finish(r.retry(pw));
            const l = [];
            if (f.stdout && f.stdout.trim()) l.push({ text: f.stdout.replace(/\n$/, ''), cls: 'out' });
            if (f.stderr) l.push({ text: f.stderr, cls: 'err' });
            if (f.sim) l.push({ text: f.sim, cls: 'sim' });
            return { lines: l, psql: f.psql };
          },
        },
      };
    }
    return finish(r);
  }
}


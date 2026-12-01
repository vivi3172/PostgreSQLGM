// 虛擬檔案系統：Linux（區分大小寫、POSIX 權限）與 Windows（不分大小寫、反斜線）。
// 節點以 plain object 儲存在 server.fs.nodes，可直接序列化到 localStorage。

export function createFsData() {
  return { nodes: {} };
}

export class VFS {
  constructor(data, { windows = false, now = () => Date.now() } = {}) {
    this.data = data;
    this.windows = windows;
    this.sep = windows ? '\\' : '/';
    this.now = now;
  }

  key(path) { return this.windows ? path.toLowerCase() : path; }

  /** 轉為絕對、正規化路徑（處理 . 與 .. 與 ~） */
  resolve(path, cwd = this.windows ? 'C:\\' : '/', home = null) {
    let p = String(path ?? '');
    if (this.windows) {
      p = p.replace(/\//g, '\\');
      if (p === '~' || p.startsWith('~\\')) p = (home || 'C:\\Users\\Administrator') + p.slice(1);
      let drive;
      let rest;
      const m = p.match(/^([A-Za-z]):(.*)$/);
      if (m) { drive = m[1].toUpperCase(); rest = m[2]; if (!rest.startsWith('\\')) rest = '\\' + rest; }
      else if (p.startsWith('\\')) { drive = cwd[0].toUpperCase(); rest = p; }
      else { drive = cwd[0].toUpperCase(); rest = cwd.slice(2) + '\\' + p; }
      const parts = [];
      for (const seg of rest.split('\\')) {
        if (!seg || seg === '.') continue;
        if (seg === '..') parts.pop(); else parts.push(seg);
      }
      // 以實際存在節點的大小寫顯示
      let acc = `${drive}:`;
      for (const seg of parts) {
        const candidate = `${acc}\\${seg}`;
        const node = this.data.nodes[this.key(candidate)];
        acc = node ? node.path : candidate;
      }
      return parts.length ? acc : `${drive}:\\`;
    }
    if (p === '~' || p.startsWith('~/')) p = (home || '/root') + p.slice(1);
    const abs = p.startsWith('/') ? p : `${cwd.replace(/\/$/, '')}/${p}`;
    const parts = [];
    for (const seg of abs.split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') parts.pop(); else parts.push(seg);
    }
    return '/' + parts.join('/');
  }

  parent(path) {
    if (this.windows) {
      if (/^[A-Za-z]:\\?$/.test(path)) return null;
      const i = path.lastIndexOf('\\');
      if (i <= 2) return path.slice(0, 2) + '\\';
      return path.slice(0, i);
    }
    if (path === '/') return null;
    const i = path.lastIndexOf('/');
    return i === 0 ? '/' : path.slice(0, i);
  }

  basename(path) {
    const i = path.lastIndexOf(this.sep);
    return path.slice(i + 1);
  }

  get(path) { return this.data.nodes[this.key(path)] || null; }
  exists(path) { return !!this.get(path); }
  isDir(path) { return this.get(path)?.type === 'dir'; }

  /** 直接寫入節點（不檢查權限，供系統初始化使用） */
  put(path, node) {
    const parent = this.parent(path);
    if (parent && !this.exists(parent)) this.mkdirp(parent, node.owner, node.group, this.windows ? 0o777 : 0o755);
    this.data.nodes[this.key(path)] = { mtime: this.now(), ...node, path };
    return this.data.nodes[this.key(path)];
  }

  mkdirp(path, owner = 'root', group = 'root', mode = 0o755) {
    if (this.exists(path)) return this.get(path);
    const parent = this.parent(path);
    if (parent && parent !== path && !this.exists(parent)) this.mkdirp(parent, owner, group, mode);
    return this.put(path, { type: 'dir', owner, group, mode });
  }

  file(path, content, owner = 'root', group = 'root', mode = 0o644, extra = {}) {
    return this.put(path, { type: 'file', owner, group, mode, content, ...extra });
  }

  remove(path) {
    const k = this.key(path);
    const prefix = k + (this.windows ? '\\' : '/');
    for (const key of Object.keys(this.data.nodes)) {
      if (key === k || key.startsWith(prefix)) delete this.data.nodes[key];
    }
  }

  /** 目錄下直接子節點 */
  list(dir) {
    const k = this.key(dir);
    const prefix = k.endsWith(this.windows ? '\\' : '/') ? k : k + (this.windows ? '\\' : '/');
    const out = [];
    for (const [key, node] of Object.entries(this.data.nodes)) {
      if (key.startsWith(prefix) && key.length > prefix.length && !key.slice(prefix.length).includes(this.windows ? '\\' : '/')) {
        out.push(node);
      }
    }
    return out.sort((a, b) => this.basename(a.path).localeCompare(this.basename(b.path)));
  }

  /** 遞迴列出（find / Get-ChildItem -Recurse） */
  walk(dir) {
    const k = this.key(dir);
    const prefix = k.endsWith(this.windows ? '\\' : '/') ? k : k + (this.windows ? '\\' : '/');
    return Object.entries(this.data.nodes)
      .filter(([key]) => key === k || key.startsWith(prefix))
      .map(([, n]) => n)
      .sort((a, b) => a.path.localeCompare(b.path));
  }
}

// ---------- Linux 權限 ----------

/** user: { name, groups: [] } ；want: 'r'|'w'|'x' */
export function hasPerm(node, user, want) {
  if (!node) return false;
  if (user.name === 'root') {
    if (want !== 'x' || node.type === 'dir') return true;
    return (node.mode & 0o111) !== 0;
  }
  const bit = { r: 4, w: 2, x: 1 }[want];
  let cls;
  if (node.owner === user.name) cls = (node.mode >> 6) & 7;
  else if (user.groups.includes(node.group)) cls = (node.mode >> 3) & 7;
  else cls = node.mode & 7;
  return (cls & bit) !== 0;
}

/** 檢查路徑上每一層目錄的 x（搜尋）權限 */
export function canTraverse(vfs, path, user) {
  if (vfs.windows) return true;
  let cur = vfs.parent(path);
  const chain = [];
  while (cur) { chain.unshift(cur); cur = vfs.parent(cur); }
  for (const dir of chain) {
    const node = vfs.get(dir);
    if (!node) return false;
    if (!hasPerm(node, user, 'x')) return false;
  }
  return true;
}

export function modeString(node) {
  const t = node.type === 'dir' ? 'd' : node.type === 'socket' ? 's' : node.type === 'link' ? 'l' : '-';
  let s = '';
  for (let i = 2; i >= 0; i--) {
    const bits = (node.mode >> (i * 3)) & 7;
    s += (bits & 4 ? 'r' : '-') + (bits & 2 ? 'w' : '-') + (bits & 1 ? 'x' : '-');
  }
  return t + s;
}

/** 解析 chmod 模式：八進位（750）或符號（u+x,g-w,o=r） */
export function parseChmod(spec, current) {
  if (/^[0-7]{3,4}$/.test(spec)) return parseInt(spec, 8) & 0o7777;
  let mode = current;
  for (const clause of spec.split(',')) {
    const m = clause.match(/^([ugoa]*)([+\-=])([rwx]*)$/);
    if (!m) return null;
    const who = m[1] || 'a';
    const bits = (m[3].includes('r') ? 4 : 0) | (m[3].includes('w') ? 2 : 0) | (m[3].includes('x') ? 1 : 0);
    const shifts = [];
    if (who.includes('u') || who.includes('a')) shifts.push(6);
    if (who.includes('g') || who.includes('a')) shifts.push(3);
    if (who.includes('o') || who.includes('a')) shifts.push(0);
    for (const sh of shifts) {
      if (m[2] === '+') mode |= bits << sh;
      else if (m[2] === '-') mode &= ~(bits << sh);
      else mode = (mode & ~(7 << sh)) | (bits << sh);
    }
  }
  return mode;
}

// pg_hba.conf / pg_ident.conf 解析與認證比對（依 PostgreSQL 17 行為簡化實作）。

const CONN_TYPES = ['local', 'host', 'hostssl', 'hostnossl', 'hostgssenc', 'hostnogssenc'];
const METHODS = ['trust', 'reject', 'scram-sha-256', 'md5', 'password', 'gss', 'sspi', 'ident', 'peer', 'ldap', 'radius', 'cert', 'pam', 'bsd'];

function tokenize(line) {
  const tokens = [];
  const re = /"([^"]*)"|(\S+)/g;
  let m;
  while ((m = re.exec(line))) tokens.push(m[1] !== undefined ? { v: m[1], q: true } : { v: m[2], q: false });
  return tokens;
}

function ipv4ToInt(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4 || parts.some((p) => !/^\d{1,3}$/.test(p) || Number(p) > 255)) return null;
  return parts.reduce((acc, p) => (acc << 8) + Number(p), 0) >>> 0;
}

function parseAddress(tok, maskTok, nextTok) {
  const v = tok;
  if (['all', 'samehost', 'samenet'].includes(v)) return { kind: v };
  if (v.includes('/')) {
    const [ip, bits] = v.split('/');
    const b = Number(bits);
    if (ip.includes(':')) {
      if (!/^\d+$/.test(bits) || b > 128) return { error: `invalid CIDR mask in address "${v}"` };
      return { kind: 'ipv6', ip: ip.toLowerCase(), bits: b };
    }
    const n = ipv4ToInt(ip);
    if (n === null) return { error: `invalid IP address "${ip}": Name or service not known` };
    if (!/^\d+$/.test(bits) || b > 32) return { error: `invalid CIDR mask in address "${v}"` };
    return { kind: 'ipv4', net: n, bits: b, text: v };
  }
  if (maskTok) {
    const n = ipv4ToInt(v);
    const m = ipv4ToInt(maskTok);
    if (n === null || m === null) return { error: `invalid IP address "${v}": Name or service not known` };
    let bits = 0;
    for (let i = 31; i >= 0; i--) { if (m & (1 << i)) bits++; else break; }
    return { kind: 'ipv4', net: n, bits, text: `${v}/${bits}`, usedMask: true };
  }
  if (ipv4ToInt(v) !== null) return { error: `invalid IP mask "${nextTok ?? ''}": Name or service not known` };
  return { kind: 'hostname', name: v.toLowerCase() };
}

/** 解析 pg_hba.conf，回傳每一條規則（含錯誤） */
export function parseHba(text) {
  const rules = [];
  const lines = String(text ?? '').split('\n');
  lines.forEach((raw, idx) => {
    const line = raw.replace(/#.*$/, '').trim();
    if (!line) return;
    const t = tokenize(line);
    const rule = { line_number: idx + 1, raw: raw.trim(), error: null };
    const type = t[0].v;
    rule.type = type;
    if (!CONN_TYPES.includes(type)) { rule.error = `invalid connection type "${type}"`; rules.push(rule); return; }
    if (t.length < 2) { rule.error = 'end-of-line before database specification'; rules.push(rule); return; }
    rule.database = t[1].v.split(',');
    if (t.length < 3) { rule.error = 'end-of-line before role specification'; rules.push(rule); return; }
    rule.user_name = t[2].v.split(',');
    let i = 3;
    if (type !== 'local') {
      if (t.length < 4) { rule.error = 'end-of-line before IP address specification'; rules.push(rule); return; }
      let mask = null;
      if (t[4] && ipv4ToInt(t[4].v) !== null && !t[3].v.includes('/')) mask = t[4].v;
      const addr = parseAddress(t[3].v, mask, t[4]?.v);
      if (addr.error) { rule.error = addr.error; rules.push(rule); return; }
      rule.address = addr;
      i = mask ? 5 : 4;
    }
    if (t.length <= i) { rule.error = 'end-of-line before authentication method'; rules.push(rule); return; }
    const method = t[i].v;
    if (!METHODS.includes(method)) { rule.error = `invalid authentication method "${method}"`; rules.push(rule); return; }
    if (method === 'peer' && type !== 'local') { rule.error = 'peer authentication is only supported on local sockets'; }
    rule.method = method;
    rule.options = {};
    for (const o of t.slice(i + 1)) {
      const [k, ...v] = o.v.split('=');
      rule.options[k] = v.join('=');
    }
    rules.push(rule);
  });
  return rules;
}

export function parseIdent(text) {
  const maps = [];
  String(text ?? '').split('\n').forEach((raw, idx) => {
    const line = raw.replace(/#.*$/, '').trim();
    if (!line) return;
    const t = tokenize(line);
    const entry = { line_number: idx + 1, map_name: t[0]?.v, sys_name: t[1]?.v, pg_username: t[2]?.v, error: null };
    if (t.length < 3) entry.error = 'missing entry at end of line';
    if (t.length > 3) entry.error = `extra field "${t[3].v}" at end of line`;
    maps.push(entry);
  });
  return maps;
}

function addrMatch(addr, clientAddr, serverAddrs) {
  if (addr.kind === 'all') return true;
  if (addr.kind === 'samehost') return serverAddrs.includes(clientAddr);
  if (addr.kind === 'samenet') {
    const c = ipv4ToInt(clientAddr);
    return c !== null && serverAddrs.some((s) => { const n = ipv4ToInt(s); return n !== null && (n >>> 8) === (c >>> 8); });
  }
  if (addr.kind === 'ipv6') return clientAddr.includes(':') && clientAddr.toLowerCase() === addr.ip;
  if (addr.kind === 'ipv4') {
    const c = ipv4ToInt(clientAddr);
    if (c === null) return false;
    const mask = addr.bits === 0 ? 0 : (~0 << (32 - addr.bits)) >>> 0;
    return (c & mask) === (addr.net & mask);
  }
  return false;
}

/**
 * 依序尋找第一條符合的 hba 規則（first match wins）。
 * req: { type:'local'|'host', addr, ssl, user, db, replication, isMember(user, role) }
 */
export function matchHba(rules, req, serverAddrs = []) {
  for (const r of rules) {
    if (r.error) continue;
    if (r.type === 'local' && req.type !== 'local') continue;
    if (r.type !== 'local' && req.type === 'local') continue;
    if (r.type === 'hostssl' && !req.ssl) continue;
    if (r.type === 'hostnossl' && req.ssl) continue;
    if (r.type === 'hostgssenc') continue;
    const dbOk = r.database.some((d) => {
      if (d === 'all') return !req.replication;
      if (d === 'replication') return !!req.replication;
      if (d === 'sameuser') return req.db === req.user;
      if (d === 'samerole') return req.isMember(req.user, req.db);
      return !req.replication && d === req.db;
    });
    if (!dbOk) continue;
    const userOk = r.user_name.some((u) => {
      if (u === 'all') return true;
      if (u.startsWith('+')) return req.isMember(req.user, u.slice(1));
      return u === req.user;
    });
    if (!userOk) continue;
    if (r.type !== 'local' && !addrMatch(r.address, req.addr, serverAddrs)) continue;
    return r;
  }
  return null;
}

/** pg_ident 對應：mapName 下 sysUser 能否以 pgUser 登入 */
export function identAllows(identEntries, mapName, sysUser, pgUser) {
  return identEntries.some((e) => {
    if (e.error || e.map_name !== mapName) return false;
    if (e.sys_name.startsWith('/')) {
      try {
        const m = sysUser.match(new RegExp(e.sys_name.slice(1)));
        if (!m) return false;
        const target = e.pg_username.replace('\\1', m[1] ?? '');
        return target === pgUser || target === 'all';
      } catch { return false; }
    }
    return e.sys_name === sysUser && (e.pg_username === pgUser || e.pg_username === 'all');
  });
}

/** pg_hba_file_rules 顯示用 */
export function hbaRuleRow(r) {
  let address = null;
  let netmask = null;
  if (r.address) {
    if (r.address.kind === 'ipv4') {
      address = r.address.text.split('/')[0];
      const mask = r.address.bits === 0 ? 0 : (~0 << (32 - r.address.bits)) >>> 0;
      netmask = [24, 16, 8, 0].map((s) => (mask >>> s) & 255).join('.');
    } else if (r.address.kind === 'ipv6') {
      address = r.address.ip;
      netmask = r.address.bits === 128 ? 'ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff' : `/${r.address.bits}`;
    } else if (r.address.kind === 'hostname') address = r.address.name;
    else address = r.address.kind;
  }
  const opts = r.options && Object.keys(r.options).length ? `{${Object.entries(r.options).map(([k, v]) => `${k}=${v}`).join(',')}}` : null;
  return {
    line_number: r.line_number,
    type: r.type,
    database: r.database ? `{${r.database.join(',')}}` : null,
    user_name: r.user_name ? `{${r.user_name.join(',')}}` : null,
    address,
    netmask,
    auth_method: r.method ?? null,
    options: opts,
    error: r.error,
  };
}

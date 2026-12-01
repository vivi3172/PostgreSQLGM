// 共用工具：格式化、psql 表格輸出、大小換算。純函式，無 DOM 依賴。

export const deepClone = (o) => JSON.parse(JSON.stringify(o));

/** 依 PostgreSQL pg_size_pretty 的規則輸出（< 10240 維持原單位，四捨五入） */
export function sizePretty(bytes) {
  if (bytes === null || bytes === undefined) return null;
  const units = ['bytes', 'kB', 'MB', 'GB', 'TB', 'PB'];
  let v = Number(bytes);
  let i = 0;
  while (Math.abs(v) >= 10 * 1024 - 0.5 && i < units.length - 1) {
    v = v / 1024;
    i++;
  }
  return `${Math.round(v)} ${units[i]}`;
}

/** df -h / du -h 風格 */
export function humanSize(bytes) {
  const units = ['B', 'K', 'M', 'G', 'T'];
  let v = bytes;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  if (i === 0) return `${v}`;
  return v < 10 ? `${v.toFixed(1)}${units[i]}` : `${Math.round(v)}${units[i]}`;
}

const strWidth = (s) => {
  // 全形字（CJK）寬度 2
  let w = 0;
  for (const ch of String(s)) w += /[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6]/.test(ch) ? 2 : 1;
  return w;
};
const padR = (s, w) => s + ' '.repeat(Math.max(0, w - strWidth(s)));
const padL = (s, w) => ' '.repeat(Math.max(0, w - strWidth(s))) + s;
const center = (s, w) => {
  const total = Math.max(0, w - strWidth(s));
  const left = Math.floor(total / 2);
  return ' '.repeat(left) + s + ' '.repeat(total - left);
};

export function displayValue(v) {
  if (v === null || v === undefined) return '';
  if (v === true) return 't';
  if (v === false) return 'f';
  if (v instanceof Date) return v.toISOString();
  return String(v);
}

/**
 * psql aligned 格式。columns: [{name, align?:'left'|'right'}]，rows: array of arrays。
 * 支援多行 cell（以 + 續行），title 置中。
 */
export function psqlTable(columns, rows, { title = null, footer = true } = {}) {
  const cells = rows.map((r) => r.map((v) => displayValue(v).split('\n')));
  const widths = columns.map((c, i) =>
    Math.max(strWidth(c.name), ...cells.map((r) => Math.max(...r[i].map(strWidth))), 0),
  );
  const out = [];
  const totalWidth = widths.reduce((a, b) => a + b + 3, 0) - 1;
  if (title) out.push(center(title, totalWidth).replace(/\s+$/, ''));
  out.push(columns.map((c, i) => ' ' + center(c.name, widths[i]) + ' ').join('|').replace(/\s+$/, ''));
  out.push(widths.map((w) => '-'.repeat(w + 2)).join('+'));
  for (const r of cells) {
    const lines = Math.max(...r.map((c) => c.length));
    for (let l = 0; l < lines; l++) {
      const parts = r.map((c, i) => {
        const text = c[l] ?? '';
        const cont = l < c.length - 1 ? '+' : ' ';
        const body = columns[i].align === 'right' ? padL(text, widths[i]) : padR(text, widths[i]);
        return ' ' + body + cont;
      });
      out.push(parts.join('|').replace(/\s+$/, ''));
    }
  }
  if (footer) out.push(`(${rows.length} ${rows.length === 1 ? 'row' : 'rows'})`);
  return out.join('\n');
}

/** psql \x expanded 格式 */
export function psqlExpanded(columns, rows) {
  if (!rows.length) return '(0 rows)';
  const nameW = Math.max(...columns.map((c) => strWidth(c.name)));
  const out = [];
  rows.forEach((r, idx) => {
    const head = `-[ RECORD ${idx + 1} ]`;
    out.push(head + '-'.repeat(Math.max(1, nameW + 3 - head.length + 10)));
    columns.forEach((c, i) => out.push(`${padR(c.name, nameW)} | ${displayValue(r[i])}`));
  });
  return out.join('\n');
}

/** 一般欄位對齊表（PowerShell Format-Table 風格） */
export function psTable(columns, rows) {
  const widths = columns.map((c, i) => Math.max(strWidth(c), ...rows.map((r) => strWidth(String(r[i] ?? '')))));
  const line = (vals) => vals.map((v, i) => padR(String(v ?? ''), widths[i])).join(' ').replace(/\s+$/, '');
  return ['', line(columns), line(columns.map((c) => '-'.repeat(strWidth(c)))), ...rows.map(line), ''].join('\n');
}

export function padRight(s, w) { return padR(String(s), w); }
export function padLeft(s, w) { return padL(String(s), w); }

const WEEK = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const p2 = (n) => String(n).padStart(2, '0');

/** 模擬器時區固定為 Asia/Taipei (UTC+8)，避免依賴執行環境時區 */
function tw(ms) { return new Date(ms + 8 * 3600 * 1000); }

export function fmtPgTs(ms) {
  const d = tw(ms);
  return `${d.getUTCFullYear()}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}:${p2(d.getUTCSeconds())}.${String(d.getUTCMilliseconds()).padStart(3, '0')} CST`;
}
export function fmtPgTsTz(ms) {
  const d = tw(ms);
  return `${d.getUTCFullYear()}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}:${p2(d.getUTCSeconds())}.${String(d.getUTCMilliseconds()).padStart(3, '0')}000+08`;
}
export function fmtSyslog(ms) {
  const d = tw(ms);
  return `${MON[d.getUTCMonth()]} ${p2(d.getUTCDate())} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}:${p2(d.getUTCSeconds())}`;
}
export function fmtSystemd(ms) {
  const d = tw(ms);
  return `${WEEK[d.getUTCDay()]} ${d.getUTCFullYear()}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}:${p2(d.getUTCSeconds())} CST`;
}
export function fmtWin(ms) {
  const d = tw(ms);
  return `${d.getUTCFullYear()}/${p2(d.getUTCMonth() + 1)}/${p2(d.getUTCDate())} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}:${p2(d.getUTCSeconds())}`;
}
export function fmtLsDate(ms) {
  const d = tw(ms);
  return `${MON[d.getUTCMonth()]} ${String(d.getUTCDate()).padStart(2, ' ')} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}`;
}
export function fmtDuration(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}min ${s % 60}s`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m % 60}min`;
  return `${Math.floor(h / 24)} days`;
}

/** 簡單 glob（* ?）比對 */
export function globToRegex(glob, flags = '') {
  const re = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${re}$`, flags);
}

/** shell 風格切字：支援單/雙引號與跳脫 */
export function shellSplit(line) {
  const out = [];
  let cur = '';
  let quote = null;
  let has = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === quote) { quote = null; continue; }
      if (ch === '\\' && quote === '"' && i + 1 < line.length && /["\\$`]/.test(line[i + 1])) { cur += line[++i]; continue; }
      cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; has = true; continue; }
    if (ch === '\\' && i + 1 < line.length) { cur += line[++i]; has = true; continue; }
    if (/\s/.test(ch)) {
      if (cur.length || has) { out.push(cur); cur = ''; has = false; }
      continue;
    }
    cur += ch;
  }
  if (quote) return { error: 'unterminated quote' };
  if (cur.length || has) out.push(cur);
  return { args: out };
}

/** 以不在引號內的分隔字元切開（用於 pipe / && / ;） */
export function splitOutsideQuotes(line, sep) {
  const parts = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) { if (ch === quote) quote = null; cur += ch; continue; }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    if (line.startsWith(sep, i)) {
      if (sep === '|' && line[i + 1] === '|') { cur += '||'; i++; continue; }
      parts.push(cur); cur = ''; i += sep.length - 1; continue;
    }
    cur += ch;
  }
  parts.push(cur);
  return parts;
}

/** 決定性雜湊（字串 → 0..1） */
export function hash01(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
  return ((h >>> 0) % 100000) / 100000;
}

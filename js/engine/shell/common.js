// Shell 共用：輸出格式、文字過濾指令（grep / head / tail / wc / sort / uniq）

export const ok = (stdout = '', extra = {}) => ({ stdout, stderr: '', code: 0, ...extra });
export const fail = (stderr, code = 1, extra = {}) => ({ stdout: '', stderr, code, ...extra });

/** 統一的「模擬器不支援」訊息：絕不假裝成功 */
export const unsupported = (what) => ({ stdout: '', stderr: '', sim: `[模擬器] 尚未支援：${what}。此指令沒有被執行。`, code: 127 });

export function lines(text) {
  if (!text) return [];
  const arr = text.split('\n');
  if (arr[arr.length - 1] === '') arr.pop();
  return arr;
}
export const join = (arr) => (arr.length ? arr.join('\n') + '\n' : '');

export function grepText(text, pattern, { i = false, v = false, n = false, c = false, w = false, E = false, F = false } = {}) {
  let re;
  try {
    let src = F ? pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : E ? pattern : pattern.replace(/\\\|/g, '|').replace(/\\\(/g, '(').replace(/\\\)/g, ')');
    if (!E && !F) src = src.replace(/(?<!\\)\+/g, '\\+').replace(/(?<!\\)\?/g, '\\?');
    if (w) src = `\\b(?:${src})\\b`;
    re = new RegExp(src, i ? 'i' : '');
  } catch {
    return { error: `grep: Invalid regular expression` };
  }
  const out = [];
  lines(text).forEach((l, idx) => {
    const m = re.test(l);
    if (m !== v) out.push(n ? `${idx + 1}:${l}` : l);
  });
  if (c) return { text: `${out.length}\n`, count: out.length };
  return { text: join(out), count: out.length };
}

export function headText(text, n = 10) { return join(lines(text).slice(0, n)); }
export function tailText(text, n = 10) { const l = lines(text); return join(l.slice(Math.max(0, l.length - n))); }

// 極簡 DOM 工具與 Markdown 渲染（先跳脫再轉換，避免 XSS）

export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'html') el.innerHTML = v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, v);
  }
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function inline(s) {
  return s
    .replace(/`([^`]+)`/g, (_, c) => `<code>${c}</code>`)
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
}

/** 精簡 Markdown：標題、清單、引用、程式碼區塊、行內程式碼、粗體、連結 */
export function md(src) {
  const text = esc(src ?? '');
  const out = [];
  const lines = text.split('\n');
  let i = 0;
  let list = null;
  const closeList = () => { if (list) { out.push(`</${list}>`); list = null; } };
  while (i < lines.length) {
    const l = lines[i];
    if (l.startsWith('```')) {
      closeList();
      const buf = [];
      i++;
      while (i < lines.length && !lines[i].startsWith('```')) buf.push(lines[i++]);
      i++;
      out.push(`<pre class="code"><code>${buf.join('\n')}</code></pre>`);
      continue;
    }
    const hm = l.match(/^(#{1,4})\s+(.*)$/);
    if (hm) { closeList(); out.push(`<h${hm[1].length + 2}>${inline(hm[2])}</h${hm[1].length + 2}>`); i++; continue; }
    const lm = l.match(/^(\s*)[-*]\s+(.*)$/);
    if (lm) {
      if (list !== 'ul') { closeList(); out.push('<ul>'); list = 'ul'; }
      out.push(`<li${lm[1].length >= 2 ? ' class="sub"' : ''}>${inline(lm[2])}</li>`);
      i++;
      continue;
    }
    const om = l.match(/^\d+\.\s+(.*)$/);
    if (om) {
      if (list !== 'ol') { closeList(); out.push('<ol>'); list = 'ol'; }
      out.push(`<li>${inline(om[1])}</li>`);
      i++;
      continue;
    }
    if (l.startsWith('&gt; ')) { closeList(); out.push(`<blockquote>${inline(l.slice(5))}</blockquote>`); i++; continue; }
    if (!l.trim()) { closeList(); i++; continue; }
    closeList();
    out.push(`<p>${inline(l)}</p>`);
    i++;
  }
  closeList();
  return out.join('');
}

export function mdEl(src, cls = 'md') { return h('div', { class: cls, html: md(src) }); }

export function clear(el) { while (el.firstChild) el.removeChild(el.firstChild); return el; }

export function downloadText(filename, text, mime = 'text/plain') {
  const blob = new Blob([text], { type: `${mime};charset=utf-8` });
  const a = h('a', { href: URL.createObjectURL(blob), download: filename });
  document.body.append(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}

export const RISK_LABEL = { green: '唯讀', blue: '一般操作', yellow: '注意影響', red: '高風險' };

export function riskBadge(level) {
  return h('span', { class: `risk risk-${level}`, title: RISK_LABEL[level] }, RISK_LABEL[level]);
}

export function envBadge(env) { return h('span', { class: `env env-${env}` }, env); }

export function fmtBytes(b) {
  if (b === null || b === undefined) return '—';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = b;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v >= 100 ? Math.round(v) : v.toFixed(1)} ${u[i]}`;
}

/** SVG 折線圖（含面積） */
export function sparkline(values, { w = 160, h: ht = 40, max = null, color = 'var(--blue)', label = '' } = {}) {
  const vals = values.length ? values : [0];
  const m = max ?? Math.max(1, ...vals);
  const step = vals.length > 1 ? w / (vals.length - 1) : w;
  const pts = vals.map((v, i) => `${(i * step).toFixed(1)},${(ht - (Math.min(v, m) / m) * (ht - 2) - 1).toFixed(1)}`);
  const area = `0,${ht} ${pts.join(' ')} ${((vals.length - 1) * step).toFixed(1)},${ht}`;
  const svg = `<svg viewBox="0 0 ${w} ${ht}" preserveAspectRatio="none" class="spark" role="img" aria-label="${esc(label)}"><polygon points="${area}" fill="${color}" opacity="0.15"/><polyline points="${pts.join(' ')}" fill="none" stroke="${color}" stroke-width="1.5" vector-effect="non-scaling-stroke"/></svg>`;
  return h('div', { class: 'spark-wrap', html: svg });
}

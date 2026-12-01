// MSSQL 知識橋接、指令速查、DBA 手冊（學習筆記）

import { h, clear, mdEl, riskBadge, downloadText } from '../dom.js';
import { BRIDGE, DEEP_DIVES } from '../../game/content/bridge.js';
import { CHEATS } from '../../game/content/cheatsheet.js';
import { assessRisk } from '../../engine/risk.js';
import { QUESTS, taskById } from '../../game/game.js';
import { avatarSvg } from '../../game/content/npcs.js';

function searchBox(placeholder, value, onInput) {
  const i = h('input', { class: 'search', type: 'search', placeholder, value: value ?? '', 'aria-label': placeholder });
  i.addEventListener('input', () => onInput(i.value));
  return i;
}

export function renderBridge(app, root) {
  const wrap = h('div', { class: 'view bridge' });
  root.append(wrap);
  let q = app._bridgeQ ?? '';
  const list = h('div', { class: 'bridge-list' });
  const drawList = () => {
    clear(list);
    const kw = q.trim().toLowerCase();
    const items = BRIDGE.filter((b) => !kw || [b.mssql, b.pg, b.analogy, ...b.diff, b.cat].join(' ').toLowerCase().includes(kw));
    for (const b of items) {
      list.append(h('details', { class: 'bridge-item card' },
        h('summary', {}, h('span', { class: 'tag' }, b.cat), h('span', { class: 'ms' }, b.mssql), h('span', { class: 'arrow', 'aria-hidden': 'true' }, '→'), h('span', { class: 'pg' }, b.pg)),
        h('p', {}, h('strong', {}, '類比：'), b.analogy),
        h('div', { class: 'warn-box' }, h('strong', {}, '⚠ 實際差異（不要以為一樣）'), h('ul', {}, ...b.diff.map((d) => h('li', {}, mdEl(d, 'md inline'))))),
        h('div', { class: 'grid two' }, h('div', {}, h('div', { class: 'muted' }, 'MSSQL'), h('pre', { class: 'code' }, b.cmds.mssql)), h('div', {}, h('div', { class: 'muted' }, 'PostgreSQL'), h('pre', { class: 'code' }, b.cmds.pg))),
        b.quests.length ? h('div', { class: 'muted' }, '相關任務：', ...b.quests.map((id) => h('button', { class: 'link', onclick: () => { app._selQuest = id; app.go('map'); } }, `${id} ${taskById(id)?.title ?? ''}`))) : null));
    }
    if (!items.length) list.append(h('p', { class: 'muted' }, '找不到符合的對照。'));
  };
  wrap.append(
    h('div', { class: 'mentor-intro card' }, h('div', { html: avatarSvg('mentor', 'happy', 56) }), h('div', {}, h('strong', {}, '老周（MSSQL DBA 導師）：'), '這裡把你熟悉的 SQL Server 觀念對應到 PostgreSQL。記住，「對照」只是幫你建立直覺，每一項我都寫了實際差異，那才是轉型時最容易出事的地方。')),
    h('h1', { class: 'view-title' }, 'MSSQL → PostgreSQL 知識橋接'),
    searchBox('搜尋：例如 WAL、Login、TempDB、NOLOCK…', q, (v) => { q = v; app._bridgeQ = v; drawList(); }),
    list,
    h('h2', { class: 'section-title' }, 'MSSQL DBA 轉型必修觀念'),
    h('div', { class: 'deep' }, ...DEEP_DIVES.map((d) => h('details', { class: 'card' }, h('summary', {}, h('strong', {}, d.title)), mdEl(d.body)))));
  drawList();
  return {};
}

export function renderCheats(app, root) {
  const g = app.game;
  const wrap = h('div', { class: 'view cheats' });
  root.append(wrap);
  let q = '';
  let cat = app._cheatCat ?? '全部';
  const cats = ['全部', '★ 收藏', ...new Set(CHEATS.map((c) => c.cat))];
  const list = h('div', { class: 'cheat-list' });
  const draw = () => {
    clear(list);
    const kw = q.toLowerCase();
    const items = CHEATS.filter((c) => (cat === '全部' || c.cat === cat || (cat === '★ 收藏' && g.p.favorites.includes(c.cmd))) && (!kw || `${c.cmd} ${c.desc} ${c.cat}`.toLowerCase().includes(kw)));
    list.append(h('table', { class: 'tbl cheat-tbl' }, h('thead', {}, h('tr', {}, h('th', {}, ''), h('th', {}, '指令'), h('th', {}, '用途'), h('th', {}, '執行身分'), h('th', {}, '風險'))),
      h('tbody', {}, ...items.map((c) => {
        const fav = g.p.favorites.includes(c.cmd);
        const r = assessRisk(c.cmd, c.mode);
        return h('tr', {}, h('td', {}, h('button', { class: `star ${fav ? 'on' : ''}`, 'aria-label': fav ? '取消收藏' : '收藏', onclick: () => { g.toggleFavorite(c.cmd); draw(); } }, fav ? '★' : '☆')),
          h('td', {}, h('code', { class: 'cmd' }, c.cmd), h('button', { class: 'copy', title: '複製', onclick: () => { navigator.clipboard?.writeText(c.cmd).then(() => app.toast('已複製')).catch(() => app.toast('瀏覽器不允許複製，請手動選取', 'warn')); } }, '⧉')),
          h('td', {}, c.desc, h('div', { class: 'muted small' }, c.cat)), h('td', { class: 'small' }, c.as), h('td', {}, riskBadge(r.level)));
      }))));
  };
  wrap.append(h('h1', { class: 'view-title' }, '指令速查表'),
    h('p', { class: 'muted' }, '風險等級由模擬器的風險引擎自動判定：綠＝唯讀、藍＝一般異動、黃＝Lock / 效能 / 服務影響、紅＝資料遺失或服務中斷。'),
    h('div', { class: 'row' }, searchBox('搜尋指令或用途', '', (v) => { q = v; draw(); }), h('div', { class: 'chips' }, ...cats.map((c) => h('button', { class: `chip ${cat === c ? 'on' : ''}`, onclick: (e) => { cat = c; app._cheatCat = c; e.target.parentElement.querySelectorAll('.chip').forEach((x) => x.classList.toggle('on', x.textContent === c)); draw(); } }, c)))),
    list);
  draw();
  return {};
}

export function renderNotes(app, root) {
  const g = app.game;
  const wrap = h('div', { class: 'view notes' });
  root.append(wrap);
  let q = '';
  const list = h('div', { class: 'notes-list' });
  const draw = () => {
    clear(list);
    const kw = q.toLowerCase();
    const entries = g.p.journal.filter((j) => !kw || JSON.stringify(j).toLowerCase().includes(kw) || (g.p.notes[j.id] ?? '').toLowerCase().includes(kw));
    if (!entries.length) list.append(h('p', { class: 'muted' }, g.p.journal.length ? '沒有符合的筆記。' : '完成任務後，系統會自動產生學習筆記。'));
    for (const j of entries) {
      const ta = h('textarea', { class: 'note-ta', placeholder: '寫下你自己的筆記（支援 Markdown，會一起匯出）', 'aria-label': `${j.title} 個人筆記` });
      ta.value = g.p.notes[j.id] ?? '';
      ta.addEventListener('change', () => g.setNote(j.id, ta.value));
      list.append(h('details', { class: 'card note' },
        h('summary', {}, h('span', { class: `grade g-${j.grade}` }, j.grade), ` ${j.id} ${j.title}`, h('span', { class: 'muted small' }, ` ・ ${new Date(j.at).toLocaleString('zh-TW')}`)),
        j.points.length ? h('div', {}, h('h4', {}, '本次學習重點'), h('ul', {}, ...j.points.map((p) => h('li', {}, p)))) : null,
        j.commands.length ? h('div', {}, h('h4', {}, '使用過的指令'), h('table', { class: 'tbl' }, h('tbody', {}, ...j.commands.map((c) => h('tr', {}, h('td', { class: 'small' }, c.os === 'linux' ? '🐧' : '🪟', ` ${c.mode}`), h('td', {}, h('code', {}, c.line)), h('td', {}, riskBadge(c.risk))))))) : null,
        j.diff ? h('div', {}, h('h4', {}, 'Windows / Linux 差異'), mdEl(j.diff)) : null,
        j.mssql ? h('div', {}, h('h4', {}, 'MSSQL / PostgreSQL 差異'), mdEl(j.mssql)) : null,
        j.pitfalls.length ? h('div', {}, h('h4', {}, '容易犯錯的地方'), h('ul', {}, ...j.pitfalls.map((p) => h('li', {}, p)))) : null,
        j.prod.length ? h('div', {}, h('h4', {}, '正式環境注意事項'), h('ul', {}, ...j.prod.map((p) => h('li', {}, p)))) : null,
        j.sop.length ? h('div', {}, h('h4', {}, 'Troubleshooting SOP'), h('ul', {}, ...j.sop.map((p) => h('li', {}, p)))) : null,
        h('h4', {}, '我的筆記'), ta));
    }
  };
  wrap.append(h('h1', { class: 'view-title' }, 'DBA 手冊 ・ 個人知識庫'),
    h('div', { class: 'row' }, searchBox('搜尋筆記、指令…', '', (v) => { q = v; draw(); }),
      h('button', { class: 'btn btn-primary', onclick: () => downloadText(`pgdba-notes-${g.today()}.md`, g.exportMarkdown(), 'text/markdown') }, '⬇ 匯出 Markdown')),
    list);
  draw();
  void QUESTS;
  return {};
}

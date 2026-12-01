// 工作台：任務面板 + 多 Session 終端機 + SQL Editor + NPC 對話；雙環境對照模式

import { h, clear, mdEl, envBadge, esc } from '../dom.js';
import { MODES, QUESTS, taskById } from '../../game/game.js';
import { avatarSvg, NPCS } from '../../game/content/npcs.js';
import { chatItem, serverCard } from './dashboard.js';
import { serverId, SIM_PASSWORDS } from '../../engine/world.js';
import { splitStatements } from '../../engine/sql/lexer.js';
import { assessRisk, needsConfirm } from '../../engine/risk.js';
import { windowsProfile } from '../../engine/profiles.js';

const TABS = [
  ['goal', '任務'], ['knowledge', '相關知識'], ['mssql', 'MSSQL 對照'], ['windows', 'Windows 操作'], ['linux', 'Linux 操作'], ['sql', 'PostgreSQL SQL'], ['diff', '差異'], ['risk', '風險評估'], ['docs', '延伸文件'],
];

function osLabel(os) { return { linux: 'Linux', windows: 'Windows', both: 'Linux + Windows', any: 'Linux 或 Windows' }[os] ?? os; }

export function questPanel(app, { onlyTab = null } = {}) {
  const g = app.game;
  const t = g.activeTask();
  const panel = h('div', { class: 'quest-panel' });
  if (!t) {
    const avail = QUESTS.filter((q) => g.status(q.id) === 'available').slice(0, 4);
    panel.append(
      h('h2', {}, '尚未接受任務'),
      h('p', { class: 'muted' }, '你可以自由在終端機練習，或接受一個任務。任務會依你的實際操作（而不是關鍵字）判定完成與評分。'),
      ...avail.map((q) => h('button', { class: 'quest-pick', onclick: () => g.accept(q.id) }, h('strong', {}, `${q.id} ${q.title}`), h('span', { class: 'muted' }, q.goal))),
      h('a', { class: 'btn', href: '#/map' }, '開啟任務地圖'));
    return panel;
  }
  const qp = g.qp(t.id);
  const tab = app._qtab?.[t.id] ?? (onlyTab || 'goal');
  const states = g.objectiveStates(t.id);
  const done = states.filter((o) => o.done).length;
  const modeCfg = MODES[qp.mode ?? g.p.mode];
  const npc = NPCS[t.npc] ?? NPCS.boss;
  panel.append(
    h('div', { class: 'qp-head' },
      h('div', { class: 'qp-av', html: avatarSvg(t.npc, 'normal', 44) }),
      h('div', {}, h('div', { class: 'qp-id' }, t.kind === 'incident' ? '🚨 INCIDENT' : t.kind === 'drill' ? '📅 每日挑戰' : `任務 ${t.id}${t.boss ? ' ・ BOSS' : ''}`), h('h2', { class: 'qp-title' }, t.title),
        h('div', { class: 'qp-tags' }, t.env === 'ANY' ? null : envBadge(t.env), h('span', { class: 'tag' }, osLabel(t.os)), h('span', { class: 'tag' }, modeCfg.label), h('span', { class: 'tag' }, `${t.xp} XP`), h('span', { class: 'tag', style: { color: npc.color } }, npc.name)))),
    h('div', { class: 'progress-line' }, h('div', { class: 'bar' }, h('div', { class: 'fill', style: { width: `${(done / states.length) * 100}%` } })), h('span', {}, `${done}/${states.length}`)),
  );
  const tabsEl = h('div', { class: 'qtabs', role: 'tablist' }, ...TABS.filter(([k]) => k === 'goal' || k === 'docs' || t[k]).map(([k, label]) => h('button', { class: `qtab ${tab === k ? 'on' : ''}`, role: 'tab', 'aria-selected': String(tab === k), onclick: () => { app._qtab = { ...(app._qtab ?? {}), [t.id]: k }; app.view?.update?.(); } }, label)));
  panel.append(tabsEl);
  const body = h('div', { class: 'qtab-body', role: 'tabpanel' });
  if (tab === 'goal') {
    body.append(
      t.background ? h('div', { class: 'qp-bg' }, mdEl(t.background)) : null,
      h('div', { class: 'qp-goal' }, h('strong', {}, '🎯 任務目標：'), mdEl(t.goal)),
      h('ul', { class: 'objectives' }, ...states.map((o) => {
        if (o.type === 'answer') {
          return h('li', { class: `obj ${o.done ? 'done' : ''}` }, h('span', { class: 'chk', 'aria-hidden': 'true' }, o.done ? '✔' : '❓'), h('div', {}, h('div', {}, o.text),
            h('div', { class: 'answers' }, ...o.options.map((opt) => h('button', { class: `ans ${o.chosen === opt ? (opt === o.correct ? 'right' : 'wrong') : ''}`, disabled: o.done, onclick: () => { const ok = g.answer(o.id, opt); app.toast(ok ? '✔ 判斷正確' : '✘ 判斷錯誤，再想想（答錯會扣分）', ok ? 'good' : 'warn'); } }, opt)))));
        }
        return h('li', { class: `obj ${o.done ? 'done' : ''}` }, h('span', { class: 'chk', 'aria-hidden': 'true' }, o.done ? '✔' : '○'), h('span', {}, o.os ? h('span', { class: `os-tag os-${o.os}` }, o.os === 'linux' ? 'Linux' : 'Windows') : null, ' ', o.text, o.live ? h('span', { class: 'live', title: '狀態類目標：會即時檢查目前狀態' }, ' ●即時') : null));
      })),
      hintBox(app, t, qp),
      h('div', { class: 'qp-actions' }, h('button', { class: 'btn btn-ghost', onclick: () => { if (confirm('確定要放棄目前任務？進度會重置。')) g.abandon(); } }, '放棄任務')),
    );
  } else if (tab === 'docs') {
    body.append(h('ul', { class: 'docs' }, ...(t.docs ?? []).map((d) => h('li', {}, h('a', { href: d.url, target: '_blank', rel: 'noopener noreferrer' }, d.title)))), h('p', { class: 'muted' }, '教材依據 PostgreSQL 17 官方文件與 Ubuntu 24.04 / Windows Server 實際行為撰寫。'));
  } else {
    body.append(mdEl(t[tab]));
  }
  panel.append(body);
  return panel;
}

function hintBox(app, t, qp) {
  const g = app.game;
  const mode = MODES[qp.mode ?? g.p.mode];
  if (!mode.hints) return h('div', { class: 'hints exam' }, '📝 考核模式：不提供提示。');
  const stage = qp.hintStage ?? 0;
  const names = ['排查方向', '可能使用的指令', '完整操作'];
  return h('div', { class: 'hints' },
    h('div', { class: 'hints-head' }, '💡 提示', h('span', { class: 'muted' }, mode.hintMul < 1 ? '（教學模式扣分減半）' : '（使用提示會扣分）')),
    ...t.hints.map((txt, i) => (i < stage
      ? h('div', { class: 'hint open' }, h('strong', {}, `第 ${i + 1} 階段・${names[i]}：`), mdEl(txt))
      : i === stage ? h('button', { class: 'btn btn-small', onclick: () => g.useHint(i + 1) }, `顯示第 ${i + 1} 階段提示：${names[i]}`) : null)));
}

function sidePanel(app) {
  const g = app.game;
  const s = app.server;
  const pw = s.os === 'windows' ? (s.env === 'TEST' ? '安裝時你自訂的 superpassword' : SIM_PASSWORDS.windowsPostgres) : null;
  return h('div', { class: 'side-panel' },
    serverCard(app, s.id, { compact: true }),
    h('div', { class: 'srv-info' },
      h('div', {}, h('span', { class: 'k' }, 'IP'), s.ip),
      s.os === 'linux' ? h('div', {}, h('span', { class: 'k' }, '登入'), 'dba（sudo 群組，模擬已快取 sudo 密碼）') : h('div', {}, h('span', { class: 'k' }, '登入'), 'Administrator（RDP + PowerShell）'),
      pw ? h('div', {}, h('span', { class: 'k' }, 'postgres 密碼'), pw) : null,
      s.os === 'linux' ? h('div', { class: 'muted small' }, 'Linux 的 postgres 資料庫角色預設使用 peer 認證：sudo -u postgres psql') : null),
    h('h3', {}, 'NPC 對話'),
    h('div', { class: 'chat-list' }, ...g.p.chat.slice(-25).reverse().map(chatItem)));
}

function termArea(app, sid, { showSql = true } = {}) {
  const t = app.termsFor(sid);
  const s = app.game.world.servers[sid];
  const area = h('div', { class: `term-area env-${s.env}` });
  const tabs = h('div', { class: 'term-tabs', role: 'tablist' },
    h('span', { class: 'term-host' }, envBadge(s.env), ' ', s.os === 'linux' ? '🐧' : '🪟', ' ', h('strong', {}, s.hostname)),
    ...t.tabs.map((tab, i) => h('span', { class: `term-tab ${i === t.active ? 'on' : ''}` },
      h('button', { class: 'tab-btn', role: 'tab', 'aria-selected': String(i === t.active), onclick: () => { t.active = i; app.rerender(); } }, tab.label, tab.view.session.mode() === 'psql' ? ' (psql)' : ''),
      t.tabs.length > 1 ? h('button', { class: 'tab-x', 'aria-label': `關閉 ${tab.label}`, onclick: () => { app.closeTerm(sid, i); app.rerender(); } }, '×') : null)),
    h('button', { class: 'tab-add', title: '開新的 Session（例如模擬另一個使用者連線）', onclick: () => { app.addTerm(sid); app.rerender(); } }, '＋ Session'),
    showSql ? h('button', { class: `tab-sql ${app._sqlOpen ? 'on' : ''}`, onclick: () => { app._sqlOpen = !app._sqlOpen; app.rerender(); } }, 'SQL Editor') : null);
  const active = t.tabs[t.active];
  area.append(tabs, active.view.el);
  if (showSql && app._sqlOpen) area.append(sqlEditor(app, sid));
  setTimeout(() => { active.view.refreshPrompt(); active.view.out.scrollTop = active.view.out.scrollHeight; }, 0);
  return { area, focus: () => active.view.focus() };
}

function sqlEditor(app, sid) {
  const s = app.game.world.servers[sid];
  app.sqlState ??= {};
  const st = (app.sqlState[sid] ??= { sql: 'SELECT version();', db: 'postgres', pw: s.env === 'TEST' ? '' : SIM_PASSWORDS.windowsPostgres, out: '' });
  const ta = h('textarea', { class: 'sql-ta', spellcheck: 'false', 'aria-label': 'SQL 編輯器' });
  ta.value = st.sql;
  ta.addEventListener('input', () => { st.sql = ta.value; });
  const dbIn = h('input', { class: 'sql-db', value: st.db, 'aria-label': '資料庫', oninput: (e) => { st.db = e.target.value.trim() || 'postgres'; } });
  const pwIn = s.os === 'windows' ? h('input', { class: 'sql-pw', type: 'password', value: st.pw, placeholder: 'postgres 密碼', 'aria-label': 'postgres 密碼', oninput: (e) => { st.pw = e.target.value; } }) : null;
  const out = h('pre', { class: 'sql-out' }, st.out);
  const run = async () => {
    app.sqlSessions ??= {};
    let sess = app.sqlSessions[sid];
    if (!sess || sess.server !== s) sess = app.sqlSessions[sid] = app.game.engine.newSession(sid);
    const lines = [];
    const exec = (l, opts) => { const r = sess.exec(l, opts); lines.push(...r.lines.map((x) => x.text)); return r; };
    if (sess.mode() !== 'psql' || sess.psql?.sess.db !== st.db || !sess.psql?.connected) {
      if (sess.psql) exec('\\q');
      if (s.os === 'linux') exec(`sudo -u postgres psql -d ${st.db}`);
      else { exec(`& "${windowsProfile(s.pgMajor).binDir}\\psql.exe" -U postgres -d ${st.db}`); if (sess.pending) exec(st.pw); }
      if (sess.mode() !== 'psql') { st.out = lines.join('\n'); out.textContent = st.out; app.afterCommand(); return; }
      lines.length = 0;
    }
    const stmts = splitStatements(st.sql);
    let worst = { level: 'green', reason: '' };
    const order = ['green', 'blue', 'yellow', 'red'];
    for (const x of stmts) { const r = assessRisk(x.trim() + ';', 'psql'); if (order.indexOf(r.level) > order.indexOf(worst.level)) worst = r; }
    const text = stmts.map((x) => x.trim()).join(';\n') + ';';
    let cancelled = false;
    if (needsConfirm(worst, s.env)) cancelled = !(await app.confirmRisk({ risk: worst, server: s, line: text, mode: 'psql' }));
    exec(text, { confirmed: !cancelled, cancelled });
    st.out = lines.join('\n');
    out.textContent = st.out;
    app.afterCommand();
  };
  ta.addEventListener('keydown', (e) => { if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); run(); } });
  return h('div', { class: 'sql-editor' },
    h('div', { class: 'sql-bar' }, h('label', {}, '資料庫 ', dbIn), pwIn ? h('label', {}, '密碼 ', pwIn) : null, h('span', { class: 'muted small' }, s.os === 'linux' ? '以 sudo -u postgres psql 執行' : '以 psql -U postgres 執行'), h('button', { class: 'btn btn-primary btn-small', onclick: run }, '▶ 執行 (Ctrl+Enter)')),
    ta, out);
}

export function renderWorkbench(app, root) {
  const wrap = h('div', { class: 'view workbench' });
  root.append(wrap);
  const left = h('aside', { class: 'wb-left' });
  const right = h('aside', { class: 'wb-right' });
  const center = h('section', { class: 'wb-center' });
  const { area, focus } = termArea(app, app.server.id);
  center.append(area);
  wrap.append(left, center, right);
  const update = () => {
    clear(left).append(questPanel(app));
    clear(right).append(sidePanel(app));
  };
  update();
  setTimeout(focus, 30);
  return { update, tick: () => { clear(right).append(sidePanel(app)); } };
}

export function renderDual(app, root) {
  const wrap = h('div', { class: 'view dual' });
  root.append(wrap);
  const t = app.game.activeTask();
  const cols = ['linux', 'windows'].map((os) => {
    const sid = serverId(app.env, os);
    const { area } = termArea(app, sid, { showSql: false });
    const ref = t && t[os] ? h('details', { class: 'dual-ref', open: true }, h('summary', {}, `${os === 'linux' ? 'Linux' : 'Windows'} 操作參考（${t.title}）`), mdEl(t[os])) : null;
    return h('div', { class: 'dual-col' }, area, ref);
  });
  const head = h('div', { class: 'dual-head' },
    h('h1', { class: 'view-title' }, '雙環境對照模式'),
    h('p', { class: 'muted' }, `同時操作 ${app.env} 環境的 Linux 與 Windows 主機。上方切換環境即可換成其他環境的主機組。`),
    t ? h('div', { class: 'dual-diff' }, h('strong', {}, '差異說明：'), mdEl(t.diff ?? '—')) : null);
  wrap.append(head, h('div', { class: 'dual-grid' }, ...cols));
  return { update: () => {} };
}

void esc; void taskById;

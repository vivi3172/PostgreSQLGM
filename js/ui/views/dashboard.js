// DBA 戰情中心

import { h, clear, envBadge, fmtBytes, sparkline, mdEl } from '../dom.js';
import { levelOf, SKILLS, taskById, QUESTS, CHAPTERS } from '../../game/game.js';
import { avatarSvg, NPCS } from '../../game/content/npcs.js';
import { ENVS, OSES, serverId } from '../../engine/world.js';

export function chatItem(c) {
  const n = NPCS[c.npc] ?? NPCS.boss;
  return h('div', { class: 'chat-item' },
    h('div', { class: 'chat-av', html: avatarSvg(c.npc in NPCS ? c.npc : 'boss', c.mood, 40) }),
    h('div', { class: 'chat-body' }, h('div', { class: 'chat-name', style: { color: n.color } }, `${n.name}`, h('span', { class: 'chat-role' }, n.role)), h('div', { class: 'chat-text' }, c.text)));
}

export function serverCard(app, sid, { compact = false } = {}) {
  const s = app.game.world.servers[sid];
  const m = app.game.engine.metrics(sid);
  const hist = app.hist[sid] ?? [];
  const statusTxt = { running: '執行中', stopped: '已停止', failed: '啟動失敗', notinstalled: '未安裝' }[m.status];
  const pct = (v) => `${Math.round(v)}%`;
  const card = h('button', { class: `srv-card st-${m.status} ${app.env === s.env && app.os === s.os ? 'sel' : ''}`, onclick: () => { app.env = s.env; app.os = s.os; app.prefs().set('env', s.env); app.prefs().set('os', s.os); app.renderTop(); app.rerender(); }, 'aria-label': `${s.hostname} ${statusTxt}` },
    h('div', { class: 'srv-head' }, envBadge(s.env), h('span', { class: 'srv-os' }, s.os === 'linux' ? '🐧' : '🪟'), h('strong', {}, s.hostname), h('span', { class: `dot dot-${m.status}`, title: statusTxt })),
    h('div', { class: 'srv-status' }, statusTxt, s.installed ? ` ・ PostgreSQL ${s.pgMajor}` : ''),
    s.installed ? h('div', { class: 'srv-metrics' },
      h('div', {}, h('span', { class: 'k' }, 'CPU'), h('span', { class: 'v' }, pct(hist.at(-1)?.cpu ?? m.cpu))),
      h('div', {}, h('span', { class: 'k' }, '記憶體'), h('span', { class: 'v' }, pct(m.mem.used / m.mem.total * 100))),
      h('div', {}, h('span', { class: 'k' }, '磁碟'), h('span', { class: `v ${m.disk.pct > 80 ? 'bad' : ''}` }, pct(m.disk.pct))),
      h('div', {}, h('span', { class: 'k' }, '連線'), h('span', { class: `v ${m.maxConnections && m.connections / m.maxConnections > 0.7 ? 'bad' : ''}` }, `${m.connections}/${m.maxConnections}`))) : null,
    !compact && s.installed ? sparkline(hist.map((x) => x.cpu), { max: 100, label: 'CPU 趨勢', color: 'var(--blue)' }) : null,
    m.apps.length ? h('div', { class: 'srv-apps' }, ...m.apps.map((a) => h('span', { class: `app-chip ${a.ok ? 'ok' : 'bad'}`, title: a.error ?? '連線正常' }, `${a.ok ? '●' : '✕'} ${a.name}`))) : null);
  return card;
}

export function renderDashboard(app, root) {
  const g = app.game;
  const wrap = h('div', { class: 'view dashboard' });
  root.append(wrap);
  const draw = () => {
    clear(wrap);
    const lv = levelOf(g.p.xp);
    const active = g.activeTask();
    const drill = g.todaysDrill();
    const next = QUESTS.find((q) => g.status(q.id) === 'available');
    const safety = g.p.safety.n ? Math.round(g.p.safety.sum / g.p.safety.n) : null;
    wrap.append(
      h('h1', { class: 'view-title' }, 'DBA 戰情中心'),
      h('div', { class: 'grid dash-top' },
        h('section', { class: 'card player' },
          h('div', { class: 'player-head' }, h('div', { class: 'player-av', html: avatarSvg('mentor', 'happy', 56) }), h('div', {}, h('div', { class: 'muted' }, '你的職級'), h('div', { class: 'player-lv' }, `Lv.${lv.lv} ${lv.title}`), h('div', { class: 'muted' }, `${g.p.xp} XP ・ 完成任務 ${g.doneCount()} ・ 指令 ${g.p.stats.commands} 次`))),
          h('div', { class: 'skills-mini' }, ...Object.entries(SKILLS).map(([k, label]) => {
            const v = k === 'safety' ? (safety ?? 0) : Math.min(100, Math.round((g.p.profs[k] ?? 0) / 15));
            return h('div', { class: 'skill-row' }, h('span', {}, label), h('div', { class: 'bar' }, h('div', { class: `fill f-${k}`, style: { width: `${v}%` } })), h('span', { class: 'num' }, k === 'safety' ? (safety === null ? '—' : `${safety}`) : `${g.p.profs[k] ?? 0}`));
          }))),
        h('section', { class: 'card' },
          h('h2', {}, active ? '進行中的任務' : '下一個任務'),
          active ? h('div', {}, h('div', { class: 'task-title' }, active.title), mdEl(active.goal, 'md muted'), h('button', { class: 'btn btn-primary', onclick: () => app.go('work') }, '回到工作台 →'))
            : next ? h('div', {}, h('div', { class: 'task-title' }, `${next.id} ${next.title}`), mdEl(next.goal, 'md muted'), h('button', { class: 'btn btn-primary', onclick: () => g.accept(next.id) }, '接受任務'))
              : h('p', {}, '第一至三章已全部完成！更多章節開發中。'),
          h('hr'),
          h('h2', {}, '📅 今日挑戰'),
          h('div', { class: 'task-title' }, drill.title, ' ', envBadge(drill.env)),
          mdEl(drill.goal, 'md muted'),
          g.status(drill.id) === 'done' ? h('div', { class: 'ok-text' }, '✔ 今天已完成') : h('button', { class: 'btn', disabled: !g.isDone('1-4'), onclick: () => g.accept(drill.id), title: g.isDone('1-4') ? '' : '完成任務 1-4 後開放' }, g.isDone('1-4') ? '開始挑戰' : '🔒 完成 1-4 後開放')),
        h('section', { class: 'card chat-card' },
          h('h2', {}, 'NPC 訊息'),
          h('div', { class: 'chat-list' }, ...g.p.chat.slice(-6).reverse().map(chatItem), g.p.chat.length ? null : h('p', { class: 'muted' }, '還沒有訊息。到任務地圖接受第一個任務吧！')))),
      h('h2', { class: 'section-title' }, '伺服器狀態'),
      h('div', { class: 'srv-grid' }, ...ENVS.flatMap((e) => OSES.map((o) => serverCard(app, serverId(e, o))))),
      h('h2', { class: 'section-title' }, '章節進度'),
      h('div', { class: 'chapters-mini' }, ...CHAPTERS.map((c) => {
        const p = c.status === 'open' ? g.chapterProgress(c.id) : null;
        return h('a', { class: `ch-mini ${c.status}`, href: '#/map' }, h('div', { class: 'ch-no' }, `第 ${c.id} 章`), h('div', { class: 'ch-name' }, c.title), p ? h('div', { class: 'bar' }, h('div', { class: 'fill', style: { width: `${(p.done / p.total) * 100}%` } })) : h('span', { class: 'dev-tag' }, '開發中'));
      })),
      g.p.incidentsOpen.length ? h('div', { class: 'card alert-card' }, `🚨 有 ${g.p.incidentsOpen.length} 個未處理的 Incident：`, ...g.p.incidentsOpen.map((id) => h('button', { class: 'btn btn-danger', onclick: () => g.accept(id) }, taskById(id)?.title ?? id))) : null,
    );
  };
  draw();
  return { update: draw, tick: () => { if (!document.querySelector('dialog[open]')) draw(); } };
}

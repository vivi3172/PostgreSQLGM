// 學習地圖 / 任務公告板 / Incident 告警中心

import { h, clear, mdEl, envBadge } from '../dom.js';
import { CHAPTERS, QUESTS, INCIDENTS, DRILLS } from '../../game/game.js';
import { avatarSvg, NPCS } from '../../game/content/npcs.js';

const ST_ICON = { done: '✔', active: '▶', available: '●', locked: '🔒' };

function questDetail(app, q) {
  const g = app.game;
  const st = g.status(q.id);
  const qp = g.p.quests[q.id];
  const npc = NPCS[q.npc] ?? NPCS.boss;
  return h('div', { class: 'quest-detail card' },
    h('div', { class: 'qd-head' }, h('div', { html: avatarSvg(q.npc, 'normal', 48) }), h('div', {}, h('div', { class: 'muted' }, `${npc.name}・${npc.role}`), h('h2', {}, `${q.id} ${q.title}`), h('div', { class: 'qp-tags' }, q.env === 'ANY' ? null : envBadge(q.env), h('span', { class: 'tag' }, { linux: 'Linux', windows: 'Windows', both: 'Linux + Windows', any: 'Linux 或 Windows' }[q.os]), h('span', { class: 'tag' }, `${q.xp} XP`), q.boss ? h('span', { class: 'tag boss' }, 'BOSS') : null))),
    ...(q.story ?? []).map((s) => h('div', { class: 'story-line' }, h('span', { class: 'story-npc', style: { color: NPCS[s.npc]?.color } }, `${NPCS[s.npc]?.name ?? ''}：`), s.text)),
    h('div', { class: 'qp-goal' }, h('strong', {}, '🎯 '), mdEl(q.goal)),
    qp?.status === 'done' ? h('div', { class: 'result' }, h('span', { class: `grade g-${qp.grade}` }, qp.grade), ` 最佳 ${qp.bestScore ?? qp.score} 分`, qp.osDone ? h('span', { class: 'muted' }, `　${qp.osDone.linux ? '🐧✔' : ''} ${qp.osDone.windows ? '🪟✔' : ''}`) : null) : null,
    qp?.feedback ? h('ul', { class: 'feedback' }, ...qp.feedback.map((f) => h('li', { class: f.ok ? 'ok' : 'bad' }, `${f.ok ? '✔' : '✘'} ${f.text}`))) : null,
    h('div', { class: 'qp-actions' },
      st === 'locked' ? h('span', { class: 'muted' }, `🔒 需先完成：${q.requires.join('、')}`) : null,
      st === 'available' ? h('button', { class: 'btn btn-primary', onclick: () => g.accept(q.id) }, '接受任務') : null,
      st === 'active' ? h('button', { class: 'btn btn-primary', onclick: () => app.go('work') }, '前往工作台') : null,
      st === 'done' ? h('button', { class: 'btn', onclick: () => g.accept(q.id) }, '再玩一次（不重複給 XP）') : null));
}

export function renderMap(app, root) {
  const g = app.game;
  const wrap = h('div', { class: 'view map' });
  root.append(wrap);
  const draw = () => {
    clear(wrap);
    const sel = app._selQuest ? QUESTS.find((q) => q.id === app._selQuest) : null;
    const planned = CHAPTERS.filter((c) => c.status === 'dev').reduce((a, c) => a + c.planned.length, 0);
    wrap.append(
      h('h1', { class: 'view-title' }, '學習地圖 ・ 任務公告板'),
      h('p', { class: 'muted' }, `目前開放 ${QUESTS.length} 個可操作任務（第一至三章），另有 ${planned} 個規劃中任務（第四至十一章，標示「開發中」）。`),
      h('div', { class: 'map-layout' },
        h('div', { class: 'chapters' }, ...CHAPTERS.map((c) => {
          if (c.status === 'dev') {
            return h('section', { class: 'chapter dev' }, h('div', { class: 'ch-header' }, h('span', { class: 'ch-no' }, `第 ${c.id} 章`), h('h2', {}, c.title), h('span', { class: 'dev-tag' }, '開發中')), h('p', { class: 'muted' }, c.desc),
              h('ul', { class: 'planned' }, ...c.planned.map((p) => h('li', {}, h('span', { 'aria-hidden': 'true' }, '🚧 '), p))));
          }
          const p = g.chapterProgress(c.id);
          return h('section', { class: 'chapter' }, h('div', { class: 'ch-header' }, h('span', { class: 'ch-no' }, `第 ${c.id} 章`), h('h2', {}, c.title), h('span', { class: 'muted' }, `${p.done}/${p.total}`)), h('p', { class: 'muted' }, c.desc),
            h('div', { class: 'nodes' }, ...QUESTS.filter((q) => q.chapter === c.id).map((q) => {
              const st = g.status(q.id);
              const qp = g.p.quests[q.id];
              return h('button', { class: `node st-${st} ${q.boss ? 'boss' : ''} ${sel?.id === q.id ? 'sel' : ''}`, onclick: () => { app._selQuest = q.id; draw(); }, 'aria-label': `${q.id} ${q.title}（${st}）` },
                h('span', { class: 'node-ic' }, ST_ICON[st]), h('span', { class: 'node-id' }, q.id), h('span', { class: 'node-title' }, q.title), qp?.grade && st === 'done' ? h('span', { class: `grade g-${qp.grade}` }, qp.grade) : null);
            })));
        })),
        h('div', { class: 'detail-col' }, sel ? questDetail(app, sel) : h('div', { class: 'card muted' }, '點選左側任務查看詳情。'))));
  };
  draw();
  return { update: draw };
}

export function renderIncidents(app, root) {
  const g = app.game;
  const wrap = h('div', { class: 'view incidents' });
  root.append(wrap);
  const draw = () => {
    clear(wrap);
    const unlocked = g.chapterDone(1);
    wrap.append(
      h('h1', { class: 'view-title' }, 'Incident 告警中心'),
      h('p', { class: 'muted' }, '完成第一章後，值班期間會不定時收到 NOC 告警。Incident 不會直接告訴你根本原因，請自行蒐集證據、提出假設、修復並驗證。'),
      h('div', { class: 'card' },
        h('div', { class: 'row' },
          h('button', { class: 'btn btn-danger', disabled: !unlocked, onclick: () => { const r = g.triggerIncident(); app.toast(r.ok ? '🚨 告警已觸發！' : r.reason, r.ok ? 'bad' : 'warn'); draw(); } }, '🔔 模擬一則夜間告警'),
          h('label', { class: 'row' }, h('input', { type: 'checkbox', checked: app.prefs().get('randomIncidents', true), onchange: (e) => app.prefs().set('randomIncidents', e.target.checked) }), ' 值班期間隨機觸發告警'),
          unlocked ? null : h('span', { class: 'muted' }, '🔒 完成第一章後開放'))),
      h('h2', { class: 'section-title' }, '待處理'),
      g.p.incidentsOpen.length ? h('div', { class: 'inc-list' }, ...g.p.incidentsOpen.map((id) => incCard(app, INCIDENTS.find((x) => x.id === id), true))) : h('p', { class: 'muted' }, '目前沒有待處理的告警。'),
      h('h2', { class: 'section-title' }, '事件類型（已處理次數）'),
      h('div', { class: 'inc-list' }, ...INCIDENTS.map((i) => incCard(app, i, false))),
      h('h2', { class: 'section-title' }, '每日挑戰題庫'),
      h('div', { class: 'inc-list' }, ...DRILLS.map((d) => h('div', { class: 'card inc' }, h('div', { class: 'row' }, envBadge(d.env), h('strong', {}, d.title), g.todaysDrill().id === d.id ? h('span', { class: 'tag' }, '今日') : null), h('div', { class: 'muted' }, d.goal)))));
  };
  draw();
  return { update: draw };
}

function incCard(app, inc, open) {
  const g = app.game;
  const active = g.p.active === inc.id;
  return h('div', { class: `card inc ${open ? 'open' : ''}` },
    h('div', { class: 'row' }, h('span', { html: avatarSvg(inc.npc, open ? 'worried' : 'normal', 36) }), envBadge(inc.env), h('strong', {}, inc.title)),
    open ? h('p', {}, inc.story?.[0]?.text ?? '') : h('p', { class: 'muted' }, `已處理 ${g.p.incidentsDone[inc.id] ?? 0} 次`),
    open ? h('button', { class: 'btn btn-danger', onclick: () => (active ? app.go('work') : g.accept(inc.id)) }, active ? '回到工作台' : '接手處理') : null);
}

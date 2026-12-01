// 技能樹與成就、失敗紀錄、設定（匯出 / 匯入 / 重置）

import { h, clear, envBadge, downloadText } from '../dom.js';
import { LEVELS, SKILLS, ACHIEVEMENTS, QUESTS, CHAPTERS, levelOf, MODES } from '../../game/game.js';
import { alertDialog } from '../modals.js';

const SKILL_TREE = [
  { name: '服務管理', skill: 'windows', quests: ['1-3', '1-8', '1-10', '2-9'] },
  { name: 'Linux 操作', skill: 'linux', quests: ['2-1', '2-2', '2-3', '2-4', '2-5', '2-11', '2-12'] },
  { name: '資源與排查', skill: 'trouble', quests: ['2-6', '2-7', '2-8', '2-10', '2-14'] },
  { name: 'PostgreSQL 架構', skill: 'pg', quests: ['1-4', '1-5', '1-6', '1-7', '1-9', '2-13'] },
  { name: '物件與權限', skill: 'pg', quests: ['3-1', '3-2', '3-3', '3-4', '3-5'] },
  { name: '設定與認證', skill: 'pg', quests: ['3-6', '3-7', '3-8', '3-9', '3-10'] },
  { name: '監控', skill: 'trouble', quests: ['3-11', '3-12', '3-13'] },
];

export function renderSkills(app, root) {
  const g = app.game;
  const lv = levelOf(g.p.xp);
  const safety = g.p.safety.n ? Math.round(g.p.safety.sum / g.p.safety.n) : null;
  root.append(h('div', { class: 'view skills' },
    h('h1', { class: 'view-title' }, '技能樹與成就'),
    h('section', { class: 'card' }, h('h2', {}, 'DBA 職級'),
      h('ol', { class: 'levels' }, ...LEVELS.map((l) => h('li', { class: l.lv <= lv.lv ? 'reached' : '' }, h('strong', {}, `Lv.${l.lv}`), ` ${l.title}`, h('span', { class: 'muted' }, ` ${l.xp} XP`))))),
    h('section', { class: 'card' }, h('h2', {}, '熟練度'),
      ...Object.entries(SKILLS).map(([k, label]) => {
        const raw = k === 'safety' ? safety : g.p.profs[k] ?? 0;
        const pct = k === 'safety' ? (safety ?? 0) : Math.min(100, Math.round(raw / 15));
        return h('div', { class: 'skill-row big' }, h('span', {}, label), h('div', { class: 'bar' }, h('div', { class: `fill f-${k}`, style: { width: `${pct}%` } })), h('span', { class: 'num' }, k === 'safety' ? (safety === null ? '尚無資料' : `${safety} / 100`) : `${raw}`));
      }),
      h('p', { class: 'muted small' }, '正式環境安全意識 = 各任務安全分數的平均（錯誤環境異動、PROD 高風險指令、不必要的重啟都會扣分）。')),
    h('section', { class: 'card' }, h('h2', {}, '技能樹'),
      h('div', { class: 'tree-grid' }, ...SKILL_TREE.map((b) => {
        const done = b.quests.filter((id) => g.isDone(id)).length;
        return h('div', { class: `branch ${done === b.quests.length ? 'full' : ''}` }, h('div', { class: 'branch-name' }, b.name), h('div', { class: 'branch-nodes' }, ...b.quests.map((id) => { const q = QUESTS.find((x) => x.id === id); return h('span', { class: `leaf ${g.isDone(id) ? 'on' : ''}`, title: q?.title }, id); })), h('div', { class: 'muted small' }, `${done}/${b.quests.length}`));
      }))),
    h('section', { class: 'card' }, h('h2', {}, '成就徽章'),
      h('div', { class: 'ach-grid' }, ...ACHIEVEMENTS.map((a) => {
        const got = g.p.achievements[a.id];
        return h('div', { class: `ach ${got ? 'got' : ''}` }, h('div', { class: 'ach-ic', 'aria-hidden': 'true' }, got ? a.icon : '🔒'), h('div', { class: 'ach-t' }, a.title), h('div', { class: 'muted small' }, a.desc));
      }))),
    h('section', { class: 'card' }, h('h2', {}, '各作業系統完成紀錄'),
      h('table', { class: 'tbl' }, h('thead', {}, h('tr', {}, h('th', {}, '任務'), h('th', {}, 'Linux'), h('th', {}, 'Windows'), h('th', {}, '評價'))),
        h('tbody', {}, ...QUESTS.filter((q) => g.isDone(q.id)).map((q) => { const qp = g.p.quests[q.id]; return h('tr', {}, h('td', {}, `${q.id} ${q.title}`), h('td', {}, qp.osDone?.linux ? '✔' : '—'), h('td', {}, qp.osDone?.windows ? '✔' : '—'), h('td', {}, h('span', { class: `grade g-${qp.grade}` }, qp.grade))); }))))));
  void CHAPTERS;
  return {};
}

export function renderFailures(app, root) {
  const g = app.game;
  const wrap = h('div', { class: 'view failures' });
  root.append(wrap);
  let kind = '全部';
  const draw = () => {
    clear(wrap);
    const kinds = ['全部', ...new Set(g.p.failures.map((f) => f.kind))];
    const items = g.p.failures.filter((f) => kind === '全部' || f.kind === kind);
    wrap.append(h('h1', { class: 'view-title' }, '錯題與失敗紀錄'),
      h('p', { class: 'muted' }, '失敗是最好的老師。這裡記錄 SQL 錯誤、連線失敗、判斷錯誤、PROD 高風險操作等，方便你回顧。'),
      h('div', { class: 'chips' }, ...kinds.map((k) => h('button', { class: `chip ${k === kind ? 'on' : ''}`, onclick: () => { kind = k; draw(); } }, k))),
      items.length ? h('table', { class: 'tbl' }, h('thead', {}, h('tr', {}, h('th', {}, '時間'), h('th', {}, '類型'), h('th', {}, '環境'), h('th', {}, '內容'), h('th', {}, '任務'))),
        h('tbody', {}, ...items.slice(0, 200).map((f) => h('tr', {}, h('td', { class: 'small' }, new Date(f.t).toLocaleString('zh-TW')), h('td', {}, f.kind), h('td', {}, f.env ? envBadge(f.env) : '—', f.where ? h('div', { class: 'muted small' }, f.where) : null), h('td', {}, h('code', { class: 'wrap' }, f.text)), h('td', { class: 'small' }, f.quest ?? '—')))))
        : h('p', { class: 'muted' }, '目前沒有失敗紀錄。'));
  };
  draw();
  return { update: draw };
}

export function renderSettings(app, root) {
  const g = app.game;
  const file = h('input', { type: 'file', accept: 'application/json,.json', class: 'hidden', 'aria-label': '選擇進度檔' });
  file.addEventListener('change', async () => {
    const f = file.files?.[0];
    if (!f) return;
    try {
      g.importJson(await f.text());
      app.terms.clear();
      app.toast('✔ 進度已匯入', 'good');
      app.renderTop();
      app.rerender();
    } catch (e) {
      alertDialog('匯入失敗', e.message);
    }
    file.value = '';
  });
  root.append(h('div', { class: 'view settings' },
    h('h1', { class: 'view-title' }, '設定與進度'),
    h('section', { class: 'card' }, h('h2', {}, '學習模式'),
      ...Object.entries(MODES).map(([k, m]) => h('label', { class: 'radio-row' }, h('input', { type: 'radio', name: 'mode', checked: g.p.mode === k, onchange: () => { g.setMode(k); app.renderTop(); } }), h('strong', {}, m.label), h('span', { class: 'muted' }, ` ${m.desc}（XP ×${m.xpMul}）`))),
      h('p', { class: 'muted small' }, '模式在接受任務當下決定該任務的計分方式。')),
    h('section', { class: 'card' }, h('h2', {}, '進度管理'),
      h('p', {}, '進度（含六台模擬伺服器的完整狀態）自動儲存在這個瀏覽器的 localStorage，重新整理或關閉瀏覽器後仍會保留。換電腦或清除瀏覽器資料前請先匯出。'),
      g.saveFailed ? h('p', { class: 'warn-text' }, '⚠ 瀏覽器拒絕寫入 localStorage（可能是無痕模式或空間不足），請定期手動匯出進度。') : null,
      h('div', { class: 'row' },
        h('button', { class: 'btn btn-primary', onclick: () => downloadText(`pgdba-progress-${g.today()}.json`, g.exportJson(), 'application/json') }, '⬇ 匯出進度 (JSON)'),
        h('button', { class: 'btn', onclick: () => file.click() }, '⬆ 匯入進度'),
        h('button', { class: 'btn', onclick: () => downloadText(`pgdba-notes-${g.today()}.md`, g.exportMarkdown(), 'text/markdown') }, '⬇ 匯出學習筆記 (Markdown)'),
        h('button', { class: 'btn btn-danger', onclick: async () => {
          const ok = await alertDialog('重置全部進度？', '這會清除 XP、任務、筆記與所有模擬伺服器的狀態，無法復原。建議先匯出進度。', [{ label: '取消', value: false }, { label: '確定重置', value: true, danger: true }]);
          if (ok) { g.reset(); app.terms.clear(); app.renderTop(); app.go('dashboard'); app.rerender(); app.toast('已重置', 'warn'); }
        } }, '重置進度')),
      file),
    h('section', { class: 'card' }, h('h2', {}, '關於這個模擬器'),
      h('ul', {},
        h('li', {}, '所有終端機、psql 與伺服器都是瀏覽器內的「模擬器」，不會連線或操作你的電腦、任何真實 Shell 或資料庫。'),
        h('li', {}, '模擬基準：PostgreSQL 17.6、Ubuntu 24.04 LTS（PGDG 套件）、Windows Server 2022（EDB 安裝程式）。RHEL 系列差異以教材補充說明。'),
        h('li', {}, '不支援的指令或 SQL 會明確顯示「[模擬器] 尚未支援」，不會假裝成功。'),
        h('li', {}, '已知簡化：多個 Session 同時進行交易時的 MVCC 隔離、Lock 等待尚未完整模擬（第五章開發中）；大量資料表只保存樣本資料列。'),
        h('li', {}, '未來可擴充獨立的 Docker PostgreSQL Sandbox 作為真實實驗環境；模擬終端機不會宣稱為真實資料庫。'))),
  ));
  void LEVELS; void SKILLS; void ACHIEVEMENTS;
  return {};
}

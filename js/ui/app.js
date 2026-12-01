// 主程式：版面、路由、環境切換、終端機管理、心跳、通知

import { Game, MODES, levelOf } from '../game/game.js';
import { h, clear, envBadge } from './dom.js';
import { TerminalView } from './terminal.js';
import { confirmRisk, openEditor } from './modals.js';
import { serverId } from '../engine/world.js';
import * as dashboard from './views/dashboard.js';
import * as workbench from './views/workbench.js';
import * as map from './views/map.js';
import * as monitor from './views/monitor.js';
import * as library from './views/library.js';
import * as profile from './views/profile.js';

const ROUTES = [
  { id: 'dashboard', icon: '🛰️', label: '戰情中心', view: dashboard.renderDashboard },
  { id: 'map', icon: '🗺️', label: '任務地圖', view: map.renderMap },
  { id: 'work', icon: '💻', label: '工作台', view: workbench.renderWorkbench, keep: true },
  { id: 'dual', icon: '⚖️', label: '雙環境對照', view: workbench.renderDual, keep: true },
  { id: 'incidents', icon: '🚨', label: 'Incident 中心', view: map.renderIncidents },
  { id: 'monitor', icon: '📈', label: '監控中心', view: monitor.renderMonitor },
  { id: 'explorer', icon: '🗂️', label: 'Database Explorer', view: monitor.renderExplorer },
  { id: 'arch', icon: '🧩', label: '架構互動圖', view: monitor.renderArchitecture },
  { id: 'bridge', icon: '🌉', label: 'MSSQL 對照', view: library.renderBridge },
  { id: 'cheats', icon: '📋', label: '指令速查', view: library.renderCheats },
  { id: 'notes', icon: '📒', label: 'DBA 手冊', view: library.renderNotes },
  { id: 'skills', icon: '🏆', label: '技能與成就', view: profile.renderSkills },
  { id: 'failures', icon: '🧯', label: '失敗紀錄', view: profile.renderFailures },
  { id: 'settings', icon: '⚙️', label: '設定與進度', view: profile.renderSettings },
];

const prefs = {
  get(k, d) { try { return JSON.parse(localStorage.getItem('pgdba-ui-' + k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem('pgdba-ui-' + k, JSON.stringify(v)); } catch { /* ignore */ } },
};

class App {
  constructor(root) {
    this.root = root;
    this.game = new Game();
    this.env = prefs.get('env', 'TEST');
    this.os = prefs.get('os', 'linux');
    this.terms = new Map();
    this.hist = {};
    this.route = null;
    this.view = null;
    this.lastNotice = prefs.get('lastNotice', 0);
    this.build();
    this.game.on((info) => this.onGameChange(info));
    window.addEventListener('hashchange', () => this.navigate());
    this.navigate();
    this.sample();
    this.timer = setInterval(() => this.heartbeat(), 3000);
    window.addEventListener('beforeunload', () => this.game.saveNow());
  }

  get server() { return this.game.world.servers[serverId(this.env, this.os)]; }

  // ------------------------------------------------------------ 版面

  build() {
    this.levelEl = h('div', { class: 'lvl' });
    this.envSel = h('div', { class: 'seg', role: 'radiogroup', 'aria-label': '環境' });
    this.osSel = h('div', { class: 'seg', role: 'radiogroup', 'aria-label': '作業系統' });
    this.modeSel = h('select', { class: 'mode-sel', 'aria-label': '學習模式', onchange: (e) => this.game.setMode(e.target.value) },
      ...Object.entries(MODES).map(([k, m]) => h('option', { value: k }, m.label)));
    this.nav = h('nav', { class: 'nav', 'aria-label': '主選單' });
    this.main = h('main', { class: 'main', id: 'main' });
    this.toastBox = h('div', { class: 'toasts', 'aria-live': 'polite' });
    const top = h('header', { class: 'topbar' },
      h('a', { class: 'brand', href: '#/dashboard' }, h('span', { class: 'brand-logo', 'aria-hidden': 'true' }, '🐘'), h('span', { class: 'brand-text' }, 'PostgreSQL DBA Adventure')),
      this.levelEl,
      h('div', { class: 'top-ctl' }, h('span', { class: 'ctl-label' }, '環境'), this.envSel, h('span', { class: 'ctl-label' }, '主機'), this.osSel, this.modeSel));
    clear(this.root).append(top, h('div', { class: 'body' }, this.nav, this.main), this.toastBox);
    this.renderTop();
    this.renderNav();
  }

  renderTop() {
    const lv = levelOf(this.game.p.xp);
    clear(this.levelEl).append(
      h('span', { class: 'lvl-badge' }, `Lv.${lv.lv}`),
      h('div', { class: 'lvl-info' }, h('div', { class: 'lvl-title' }, lv.title), h('div', { class: 'xpbar', role: 'progressbar', 'aria-valuenow': lv.pct, 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-label': '經驗值' }, h('div', { class: 'xpfill', style: { width: `${lv.pct}%` } })), h('div', { class: 'xptext' }, lv.next ? `${this.game.p.xp} / ${lv.next.xp} XP` : `${this.game.p.xp} XP（最高職級）`)));
    clear(this.envSel).append(...['TEST', 'UAT', 'PROD'].map((e) => h('button', { class: `seg-btn env-btn envsel-${e} ${this.env === e ? 'on' : ''}`, role: 'radio', 'aria-checked': String(this.env === e), onclick: () => this.setEnv(e) }, e)));
    clear(this.osSel).append(...[['linux', '🐧 Linux'], ['windows', '🪟 Windows']].map(([o, l]) => h('button', { class: `seg-btn ${this.os === o ? 'on' : ''}`, role: 'radio', 'aria-checked': String(this.os === o), onclick: () => this.setOs(o) }, l)));
    this.modeSel.value = this.game.p.mode;
    document.body.dataset.env = this.env;
  }

  renderNav() {
    const cur = this.route?.id;
    const openInc = this.game.p.incidentsOpen.length;
    clear(this.nav).append(...ROUTES.map((r) => h('a', { href: `#/${r.id}`, class: `nav-item ${cur === r.id ? 'on' : ''}`, 'aria-current': cur === r.id ? 'page' : null },
      h('span', { class: 'nav-icon', 'aria-hidden': 'true' }, r.icon), h('span', { class: 'nav-label' }, r.label),
      r.id === 'incidents' && openInc ? h('span', { class: 'badge-dot' }, openInc) : null)));
  }

  setEnv(e) {
    if (e === this.env) return;
    this.env = e;
    prefs.set('env', e);
    this.renderTop();
    this.rerender();
    if (e === 'PROD') this.toast('⚠ 已切換到 PROD 正式環境，所有異動都需要再次確認。', 'warn');
  }

  setOs(o) {
    if (o === this.os) return;
    this.os = o;
    prefs.set('os', o);
    this.renderTop();
    this.rerender();
  }

  // ------------------------------------------------------------ 路由

  navigate() {
    const id = (location.hash.replace(/^#\//, '') || 'dashboard').split('?')[0];
    const route = ROUTES.find((r) => r.id === id) ?? ROUTES[0];
    this.route = route;
    this.renderNav();
    this.rerender();
    this.main.focus?.();
  }

  rerender() {
    this.view?.destroy?.();
    clear(this.main);
    this.view = this.route.view(this, this.main) ?? null;
  }

  go(id) { location.hash = `#/${id}`; }

  // ------------------------------------------------------------ 終端機

  termsFor(sid) {
    if (!this.terms.has(sid)) this.terms.set(sid, { tabs: [], active: 0, n: 0 });
    const t = this.terms.get(sid);
    if (!t.tabs.length) this.addTerm(sid);
    return t;
  }

  addTerm(sid) {
    const t = this.terms.get(sid) ?? this.terms.set(sid, { tabs: [], active: 0, n: 0 }).get(sid);
    const session = this.game.engine.newSession(sid);
    t.n += 1;
    const view = new TerminalView(this, session);
    t.tabs.push({ id: `${sid}-${t.n}`, label: `Session ${t.n}`, view });
    t.active = t.tabs.length - 1;
    return t.tabs[t.active];
  }

  closeTerm(sid, idx) {
    const t = this.terms.get(sid);
    if (!t) return;
    const [tab] = t.tabs.splice(idx, 1);
    tab?.view.session.psql?.close();
    t.active = Math.max(0, Math.min(t.active, t.tabs.length - 1));
  }

  confirmRisk(args) { return confirmRisk(args); }
  openEditor(editor, done) { openEditor(editor, done); }

  afterCommand() {
    this.syncNotices();
    this.flushToasts();
    this.view?.update?.();
  }

  // ------------------------------------------------------------ 遊戲狀態變化

  onGameChange(info) {
    if (info.accepted) {
      const t = this.game.activeTask();
      if (t && t.env !== 'ANY' && t.env !== this.env) { this.env = t.env; prefs.set('env', t.env); }
      if (t && (t.os === 'linux' || t.os === 'windows') && t.os !== this.os) { this.os = t.os; prefs.set('os', t.os); }
      this.renderTop();
      if (this.route.id !== 'work' && this.route.id !== 'dual') this.go('work'); else this.rerender();
      return;
    }
    if (info.completed) {
      this.renderTop();
      this.showResult();
    }
    if (info.incident) this.renderNav();
    this.flushToasts();
    clearTimeout(this._uT);
    this._uT = setTimeout(() => { this.renderTop(); this.renderNav(); this.view?.update ? this.view.update() : (this.route.keep ? null : this.rerender()); }, 120);
  }

  showResult() {
    const r = this.game.lastResult;
    if (!r) return;
    this.toast(`🎉 任務完成：評價 ${r.grade}（${r.total} 分）＋${r.xp} XP`, 'good');
  }

  syncNotices() {
    const ns = this.game.world.notices.filter((n) => n.id > this.lastNotice);
    if (!ns.length) return;
    for (const n of ns) {
      this.game.chat(n.npc, n.text, n.level === 'critical' ? 'worried' : n.level === 'warn' ? 'worried' : 'happy');
      if (n.level !== 'info') this.toast(`${n.level === 'critical' ? '🚨' : '⚠'} ${n.text.split('\n')[0]}`, n.level === 'critical' ? 'bad' : 'warn');
    }
    this.lastNotice = ns[ns.length - 1].id;
    prefs.set('lastNotice', this.lastNotice);
  }

  toast(text, kind = 'info') {
    const el = h('div', { class: `toast toast-${kind}`, role: 'status' }, text);
    this.toastBox.append(el);
    setTimeout(() => el.classList.add('fade'), 4500);
    setTimeout(() => el.remove(), 5200);
  }

  flushToasts() {
    const ts = this.game.toasts ?? [];
    this.game.toasts = [];
    for (const t of ts) this.toast(t.text, t.text.startsWith('🏆') ? 'good' : 'info');
  }

  // ------------------------------------------------------------ 心跳與監控取樣

  sample() {
    for (const [id] of Object.entries(this.game.world.servers)) {
      const m = this.game.engine.metrics(id);
      const arr = (this.hist[id] ??= []);
      const jitter = (v, p) => Math.max(0, v * (1 + (Math.random() - 0.5) * p));
      arr.push({ t: Date.now(), cpu: Math.min(100, jitter(m.cpu, 0.3)), conn: m.connections, tps: jitter(m.tps, 0.2), mem: m.mem.used / m.mem.total * 100, disk: m.disk.pct, locks: m.locks, wal: m.walBytes, db: m.dbBytes, status: m.status });
      if (arr.length > 60) arr.shift();
    }
  }

  heartbeat() {
    this.game.heartbeat();
    this.sample();
    this.syncNotices();
    if (prefs.get('randomIncidents', true) && this.game.chapterDone(1) && !this.game.p.incidentsOpen.length && Math.random() < 0.004) {
      const r = this.game.triggerIncident();
      if (r.ok) { this.toast('🚨 新的 Incident！請到 Incident 中心處理。', 'bad'); this.renderNav(); }
    }
    this.view?.tick?.();
  }

  prefs() { return prefs; }
}

function boot() {
  if (window.dbaApp) return;
  try {
    window.dbaApp = new App(document.getElementById('app'));
  } catch (e) {
    console.error(e);
    document.getElementById('app').innerHTML = `<div class="fatal"><h1>載入失敗</h1><p>${String(e.message).replace(/</g, '&lt;')}</p><p>若是進度檔損毀，可在瀏覽器開發者工具執行 <code>localStorage.removeItem('pgdba-adventure-v1')</code> 後重新整理。</p></div>`;
  }
}
if (document.readyState === 'loading') window.addEventListener('DOMContentLoaded', boot); else boot();

export { envBadge };

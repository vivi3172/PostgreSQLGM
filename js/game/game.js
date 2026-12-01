// 遊戲狀態：任務流程、XP、職級、成就、筆記、失敗紀錄、持久化

import { Engine } from '../engine/index.js';
import { notice as worldNotice, dropPlayerConnections } from '../engine/world.js';
import { evaluate, objectiveDone, score, MODES } from './quest-engine.js';
import { QUESTS, DRILLS, INCIDENTS, CHAPTERS, taskById, todaysDrill } from './content/chapters.js';
import { NPCS } from './content/npcs.js';

export const STORAGE_KEY = 'pgdba-adventure-v1';
export const SAVE_VERSION = 1;

export const LEVELS = [
  { lv: 1, title: 'DBA Trainee', xp: 0 },
  { lv: 2, title: 'Junior PostgreSQL DBA', xp: 500 },
  { lv: 3, title: 'PostgreSQL DBA', xp: 1400 },
  { lv: 4, title: 'Intermediate DBA', xp: 2800 },
  { lv: 5, title: 'Senior DBA', xp: 4800 },
  { lv: 6, title: 'Database Reliability Engineer', xp: 7500 },
  { lv: 7, title: 'PostgreSQL Master', xp: 11000 },
];

export function levelOf(xp) {
  let cur = LEVELS[0];
  for (const l of LEVELS) if (xp >= l.xp) cur = l;
  const next = LEVELS.find((l) => l.xp > xp) ?? null;
  return { ...cur, next, pct: next ? Math.round(((xp - cur.xp) / (next.xp - cur.xp)) * 100) : 100 };
}

export const SKILLS = {
  windows: 'Windows 熟練度', linux: 'Linux 熟練度', pg: 'PostgreSQL 熟練度', trouble: 'Troubleshooting 熟練度', safety: '正式環境安全意識',
};

export const ACHIEVEMENTS = [
  { id: 'first', icon: '🎖️', title: '報到完成', desc: '完成第一個任務', check: (g) => g.doneCount() >= 1 },
  { id: 'linux-install', icon: '🐧', title: 'apt 不是萬能', desc: '在 Linux 透過 PGDG 安裝 PostgreSQL 17', check: (g) => g.isDone('1-2') },
  { id: 'win-install', icon: '🪟', title: '無人值守', desc: '在 Windows 以無人值守模式安裝', check: (g) => g.isDone('1-3') },
  { id: 'ch1', icon: '🏁', title: '新手畢業', desc: '完成第一章', check: (g) => g.chapterDone(1) },
  { id: 'ch2', icon: '🧭', title: 'Linux 生存者', desc: '完成第二章', check: (g) => g.chapterDone(2) },
  { id: 'ch3', icon: '🗝️', title: '日常管理達人', desc: '完成第三章', check: (g) => g.chapterDone(3) },
  { id: 'nohint', icon: '🧠', title: '不看答案', desc: '在實戰或考核模式中不用提示完成 5 個任務', check: (g) => Object.values(g.p.quests).filter((q) => q.status === 'done' && !q.hintStage && q.mode !== 'teach').length >= 5 },
  { id: 'sgrade', icon: '🌟', title: 'S 級 DBA', desc: '取得 5 個 S 評價', check: (g) => Object.values(g.p.quests).filter((q) => q.grade === 'S').length >= 5 },
  { id: 'guardian', icon: '🛡️', title: 'PROD 守門員', desc: '在 PROD 主動取消一次高風險指令', check: (g) => g.p.stats.prodCancels >= 1 },
  { id: 'night', icon: '🌙', title: '夜班英雄', desc: '處理完成一個 Incident', check: (g) => Object.keys(g.p.incidentsDone).length >= 1 },
  { id: 'daily3', icon: '📅', title: '每日報到', desc: '完成 3 次每日挑戰', check: (g) => g.p.stats.drills >= 3 },
  { id: 'dual', icon: '⚖️', title: '雙棲 DBA', desc: 'Windows 與 Linux 熟練度都達到 300', check: (g) => g.p.profs.windows >= 300 && g.p.profs.linux >= 300 },
  { id: 'boss', icon: '👑', title: 'Boss 擊破', desc: '完成一個 Boss 關卡', check: (g) => QUESTS.some((q) => q.boss && g.isDone(q.id)) },
  { id: 'notes', icon: '📒', title: '筆記魔人', desc: '撰寫 5 則個人筆記', check: (g) => Object.values(g.p.notes).filter((n) => n && n.trim()).length >= 5 },
];

export function defaultProgress() {
  return {
    xp: 0,
    mode: 'teach',
    active: null,
    quests: {},
    profs: { windows: 0, linux: 0, pg: 0, trouble: 0, safety: 0 },
    safety: { sum: 0, n: 0 },
    achievements: {},
    notes: {},
    journal: [],
    favorites: [],
    failures: [],
    daily: {},
    incidentsDone: {},
    incidentsOpen: [],
    stats: { prodCancels: 0, drills: 0, commands: 0 },
    seenStory: {},
    chat: [],
    createdAt: Date.now(),
  };
}

const safeStorage = {
  get(k) { try { return globalThis.localStorage?.getItem(k) ?? null; } catch { return null; } },
  set(k, v) { try { globalThis.localStorage?.setItem(k, v); return true; } catch { return false; } },
  remove(k) { try { globalThis.localStorage?.removeItem(k); } catch { /* ignore */ } },
};

export class Game {
  constructor({ storage = safeStorage, clock = () => Date.now() } = {}) {
    this.storage = storage;
    this.clock = clock;
    this.listeners = new Set();
    this.load();
  }

  // ------------------------------------------------------------ 持久化

  load() {
    let data = null;
    const raw = this.storage.get(STORAGE_KEY);
    if (raw) { try { data = JSON.parse(raw); } catch { data = null; } }
    if (data && data.v === SAVE_VERSION && data.world && data.progress) {
      this.p = { ...defaultProgress(), ...data.progress };
      this.engine = new Engine(data.world, { clock: this.clock });
    } else {
      this.p = defaultProgress();
      this.engine = new Engine(null, { clock: this.clock });
    }
    this.unsub?.();
    this.unsub = this.engine.on((ev) => this.onEvent(ev));
  }

  snapshot() {
    const world = this.engine.world;
    const active = this.p.active ? this.p.quests[this.p.active] : null;
    const keepFrom = active?.startSeq ?? world.seq;
    const events = world.events.slice(-1500).map((e) => (e.seq <= keepFrom && e.resultRows ? { ...e, resultRows: null } : e));
    return { v: SAVE_VERSION, savedAt: this.clock(), world: { ...world, events }, progress: this.p };
  }

  save() {
    clearTimeout(this._saveT);
    this._saveT = setTimeout(() => this.saveNow(), 300);
  }

  saveNow() {
    const ok = this.storage.set(STORAGE_KEY, JSON.stringify(this.snapshot()));
    if (!ok) this.saveFailed = true;
    return ok;
  }

  exportJson() { return JSON.stringify(this.snapshot(), null, 0); }

  importJson(text) {
    const data = JSON.parse(text);
    if (data?.v !== SAVE_VERSION || !data.world?.servers || !data.progress) throw new Error('不是有效的 PostgreSQL DBA Adventure 進度檔');
    this.storage.set(STORAGE_KEY, JSON.stringify(data));
    this.load();
    dropPlayerConnections(this.engine.world);
    this.changed();
  }

  reset() {
    this.storage.remove(STORAGE_KEY);
    this.load();
    this.changed();
  }

  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  changed(info = {}) { this.save(); for (const fn of this.listeners) fn(info); }

  // ------------------------------------------------------------ 查詢

  get world() { return this.engine.world; }
  get mode() { return this.p.mode; }
  level() { return levelOf(this.p.xp); }
  qp(id) { return this.p.quests[id] ?? (this.p.quests[id] = { status: null }); }
  isDone(id) { return this.p.quests[id]?.status === 'done'; }
  doneCount() { return Object.values(this.p.quests).filter((q) => q.status === 'done').length; }
  chapterDone(ch) { return QUESTS.filter((q) => q.chapter === ch).every((q) => this.isDone(q.id)); }
  chapterProgress(ch) { const qs = QUESTS.filter((q) => q.chapter === ch); return { done: qs.filter((q) => this.isDone(q.id)).length, total: qs.length }; }

  status(id) {
    const t = taskById(id);
    if (!t) return 'missing';
    if (this.p.active === id) return 'active';
    if (t.kind === 'main') {
      if (this.isDone(id)) return 'done';
      return (t.requires ?? []).every((r) => this.isDone(r)) ? 'available' : 'locked';
    }
    if (t.kind === 'drill') return this.p.daily[this.today()]?.[id] ? 'done' : 'available';
    if (t.kind === 'incident') return this.p.incidentsOpen.includes(id) ? 'available' : this.p.incidentsDone[id] ? 'done' : 'locked';
    return 'locked';
  }

  today() { const d = new Date(this.clock()); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }
  todaysDrill() { return todaysDrill(new Date(this.clock())); }

  activeTask() { return this.p.active ? taskById(this.p.active) : null; }

  objectiveStates(id) {
    const t = taskById(id);
    const qp = this.p.quests[id];
    if (!t || !qp) return [];
    return t.objectives.map((o) => ({ ...o, done: qp.status === 'done' || objectiveDone(this.world, t, qp, o), chosen: qp.answers?.[o.id] ?? null }));
  }

  // ------------------------------------------------------------ 任務流程

  accept(id) {
    const t = taskById(id);
    if (!t) return;
    const st = this.status(id);
    if (st === 'locked') return;
    if (st === 'done' && t.kind !== 'drill' && t.kind !== 'main') return;
    this.p.active = id;
    const qp = this.qp(id);
    Object.assign(qp, { status: 'active', startSeq: this.world.seq, objDone: {}, answers: {}, answerTries: {}, hintStage: this.p.mode === 'teach' ? 0 : 0, mode: this.p.mode, startedAt: this.clock() });
    this.engine.tick();
    t.setup?.(this.engine);
    for (const line of t.story ?? []) this.chat(line.npc, line.text, line.mood, id);
    this.changed({ accepted: id });
  }

  abandon() {
    const id = this.p.active;
    if (!id) return;
    const qp = this.qp(id);
    qp.status = this.isDone(id) ? 'done' : null;
    this.p.active = null;
    this.changed({ abandoned: id });
  }

  useHint(stage) {
    const id = this.p.active;
    if (!id) return null;
    if (!MODES[this.p.mode].hints) return null;
    const qp = this.qp(id);
    qp.hintStage = Math.max(qp.hintStage ?? 0, stage);
    this.changed();
    return taskById(id).hints?.[stage - 1] ?? null;
  }

  answer(objId, option) {
    const id = this.p.active;
    if (!id) return false;
    const t = taskById(id);
    const obj = t.objectives.find((o) => o.id === objId);
    const qp = this.qp(id);
    qp.answerTries[objId] = (qp.answerTries[objId] ?? 0) + (qp.answers[objId] === obj.correct ? 0 : 1);
    qp.answers[objId] = option;
    const ok = option === obj.correct;
    if (!ok) this.fail({ kind: '判斷錯誤', text: `${t.title}：${obj.text} → 選了「${option}」`, env: t.env });
    this.checkActive();
    this.changed();
    return ok;
  }

  setMode(mode) { if (MODES[mode]) { this.p.mode = mode; this.changed(); } }

  /** 事件 → 任務進度、NPC 反應、失敗紀錄 */
  onEvent(ev) {
    if (ev.type === 'cmd') this.p.stats.commands++;
    if (ev.type === 'risk.cancelled' && ev.env === 'PROD' && ['red', 'yellow'].includes(ev.level)) this.p.stats.prodCancels++;
    this.trackFailure(ev);
    const t = this.activeTask();
    if (t) {
      for (const r of t.reactions ?? []) {
        const key = `${t.id}:${t.reactions.indexOf(r)}`;
        if (!this._reacted?.has(key) && r.on(ev)) { (this._reacted ??= new Set()).add(key); this.chat(r.npc, r.text, r.mood, t.id); }
      }
      // 錯誤環境的異動提醒
      if (ev.type === 'cmd' && t.env !== 'ANY' && ev.env !== t.env && ['blue', 'yellow', 'red'].includes(ev.risk)) {
        this.chat('boss', `注意！目前任務的環境是 ${t.env}，你剛剛在 ${ev.env}（${this.world.servers[ev.server]?.hostname}）執行了異動指令：${ev.line}`, ev.env === 'PROD' ? 'angry' : 'worried', t.id);
      }
    }
    this._pending = true;
    queueMicrotask(() => { if (this._pending) { this._pending = false; this.checkActive(); this.changed({ event: true }); } });
  }

  trackFailure(ev) {
    const server = this.world.servers[ev.server];
    const where = server ? `${ev.env} ${server.hostname}` : '';
    if (ev.type === 'sql' && ev.ok === false && !ev.unsupported) this.fail({ kind: 'SQL 錯誤', text: `${ev.sql} → ${ev.error}`, env: ev.env, where });
    if (ev.type === 'psql.connect' && !ev.ok) this.fail({ kind: '連線失敗', text: `${ev.user}@${ev.db}：${ev.error}`, env: ev.env, where });
    if (ev.type === 'service.failed') this.fail({ kind: '服務啟動失敗', text: ev.reason, env: ev.env, where });
    if (ev.type === 'cmd' && ev.env === 'PROD' && ev.risk === 'red') this.fail({ kind: 'PROD 高風險操作', text: ev.line, env: ev.env, where });
    if (ev.type === 'fs.remove' && ev.dataDir) this.fail({ kind: '刪除資料目錄', text: ev.path, env: ev.env, where });
  }

  fail(f) {
    this.p.failures.unshift({ t: this.clock(), quest: this.p.active, ...f });
    if (this.p.failures.length > 300) this.p.failures.length = 300;
  }

  checkActive() {
    const t = this.activeTask();
    if (!t) return;
    const qp = this.qp(t.id);
    const { newly, allDone } = evaluate(this.world, t, qp);
    for (const o of newly) this.toast(`✔ ${o.text}`);
    if (allDone) this.complete(t);
  }

  complete(t) {
    const qp = this.qp(t.id);
    const mode = qp.mode ?? this.p.mode;
    const sc = score(this.world, t, qp, mode);
    const prevBest = qp.bestScore ?? 0;
    Object.assign(qp, { status: 'done', completedAt: this.clock(), score: Math.max(sc.total, prevBest), lastScore: sc.total, grade: sc.grade, feedback: sc.feedback, safetyScore: sc.safety, bestScore: Math.max(prevBest, sc.total) });
    // 各作業系統的完成紀錄
    const osUsed = new Set(this.world.events.filter((e) => e.seq > qp.startSeq && e.env === t.env && e.os).map((e) => e.os));
    qp.osDone = { linux: t.os === 'linux' || t.os === 'both' || (t.os === 'any' && osUsed.has('linux')), windows: t.os === 'windows' || t.os === 'both' || (t.os === 'any' && osUsed.has('windows')) };
    let xp = sc.xp;
    if (t.kind === 'drill') { const d = (this.p.daily[this.today()] ??= {}); if (d[t.id]) xp = 0; d[t.id] = true; this.p.stats.drills++; }
    if (t.kind === 'incident') { this.p.incidentsDone[t.id] = (this.p.incidentsDone[t.id] ?? 0) + 1; this.p.incidentsOpen = this.p.incidentsOpen.filter((x) => x !== t.id); }
    if (t.kind === 'main' && prevBest) xp = 0; // 重玩不重複給 XP
    const before = this.level();
    this.p.xp += xp;
    for (const [k, w] of Object.entries(t.skills ?? {})) this.p.profs[k] = Math.round((this.p.profs[k] ?? 0) + sc.xp * w);
    this.p.safety.sum += sc.safety;
    this.p.safety.n += 1;
    this.p.active = null;
    this.writeJournal(t, qp, sc);
    const npc = NPCS[t.npc] ? t.npc : 'boss';
    const good = sc.feedback.filter((f) => f.ok).map((f) => `✔ ${f.text}`);
    const bad = sc.feedback.filter((f) => !f.ok).map((f) => `✘ ${f.text}`);
    this.chat(npc, `任務「${t.title}」完成！評價 ${sc.grade}（${sc.total} 分），獲得 ${xp} XP。\n${[...good, ...bad].join('\n')}`, sc.grade === 'S' || sc.grade === 'A' ? 'happy' : 'thinking', t.id);
    const after = this.level();
    if (after.lv > before.lv) this.chat('boss', `恭喜升級！你現在是 Lv.${after.lv} ${after.title}。`, 'happy');
    this.checkAchievements();
    this.lastResult = { task: t.id, ...sc, xp };
    this.changed({ completed: t.id });
  }

  checkAchievements() {
    for (const a of ACHIEVEMENTS) {
      if (!this.p.achievements[a.id] && a.check(this)) {
        this.p.achievements[a.id] = this.clock();
        this.toast(`🏆 解鎖成就：${a.title}`);
      }
    }
  }

  // ------------------------------------------------------------ Incident

  triggerIncident(id = null) {
    if (!this.chapterDone(1)) return { ok: false, reason: '完成第一章後才會開始接到值班告警。' };
    const pool = INCIDENTS.filter((i) => !this.p.incidentsOpen.includes(i.id) && this.p.active !== i.id);
    const inc = id ? INCIDENTS.find((i) => i.id === id) : pool[Math.floor(Math.random() * pool.length)];
    if (!inc) return { ok: false, reason: '目前沒有新的告警。' };
    this.engine.tick();
    const fired = inc.trigger(this.engine);
    if (!fired) return { ok: false, reason: '目標伺服器目前狀態不適合觸發此事件（例如服務未執行）。' };
    this.p.incidentsOpen.push(inc.id);
    this.chat(inc.npc, inc.story?.[0]?.text ?? inc.title, 'worried');
    this.changed({ incident: inc.id });
    return { ok: true, id: inc.id };
  }

  // ------------------------------------------------------------ 對話、筆記

  chat(npc, text, mood = 'normal', quest = null) {
    this.p.chat.push({ t: this.clock(), npc, text, mood, quest });
    if (this.p.chat.length > 200) this.p.chat.splice(0, this.p.chat.length - 200);
  }

  toast(text) { (this.toasts ??= []).push({ text, t: this.clock() }); }

  writeJournal(t, qp, sc) {
    const cmds = [];
    const seen = new Set();
    for (const e of this.world.events) {
      if (e.seq <= qp.startSeq || e.type !== 'cmd') continue;
      const key = `${e.os}|${e.mode}|${e.line}`;
      if (seen.has(key)) continue;
      seen.add(key);
      cmds.push({ os: e.os, mode: e.mode, line: e.line, risk: e.risk, env: e.env });
    }
    const entry = {
      id: t.id, title: t.title, at: this.clock(), grade: sc.grade, score: sc.total, env: t.env,
      points: t.summary?.points ?? [], pitfalls: t.summary?.pitfalls ?? [], prod: t.summary?.prod ?? [], sop: t.summary?.sop ?? [],
      diff: t.diff ?? '', mssql: t.mssql ?? '', commands: cmds.slice(-40), feedback: sc.feedback,
    };
    this.p.journal = this.p.journal.filter((j) => j.id !== t.id);
    this.p.journal.unshift(entry);
  }

  setNote(id, text) { this.p.notes[id] = text; this.checkAchievements(); this.changed(); }
  toggleFavorite(key) {
    const i = this.p.favorites.indexOf(key);
    if (i >= 0) this.p.favorites.splice(i, 1); else this.p.favorites.push(key);
    this.changed();
  }

  /** 匯出 Markdown 學習筆記 */
  exportMarkdown() {
    const lv = this.level();
    const lines = [`# PostgreSQL DBA Adventure 學習筆記`, '', `- 匯出時間：${new Date(this.clock()).toLocaleString('zh-TW')}`, `- 職級：Lv.${lv.lv} ${lv.title}（${this.p.xp} XP）`, ''];
    for (const j of this.p.journal) {
      lines.push(`## ${j.id} ${j.title}`, '', `評價 ${j.grade}（${j.score} 分）・環境 ${j.env}・${new Date(j.at).toLocaleString('zh-TW')}`, '');
      if (j.points.length) lines.push('### 本次學習重點', ...j.points.map((x) => `- ${x}`), '');
      if (j.commands.length) {
        lines.push('### 使用過的指令', '', '| OS | 模式 | 指令 | 風險 |', '|---|---|---|---|');
        for (const c of j.commands) lines.push(`| ${c.os} | ${c.mode} | \`${c.line.replace(/\|/g, '\\|')}\` | ${c.risk} |`);
        lines.push('');
      }
      if (j.diff) lines.push('### Windows / Linux 差異', j.diff, '');
      if (j.mssql) lines.push('### MSSQL / PostgreSQL 差異', j.mssql, '');
      if (j.pitfalls.length) lines.push('### 容易犯錯的地方', ...j.pitfalls.map((x) => `- ${x}`), '');
      if (j.prod.length) lines.push('### 正式環境注意事項', ...j.prod.map((x) => `- ${x}`), '');
      if (j.sop.length) lines.push('### Troubleshooting SOP', ...j.sop.map((x) => `- ${x}`), '');
      const note = this.p.notes[j.id];
      if (note?.trim()) lines.push('### 我的筆記', note.trim(), '');
    }
    const extra = Object.entries(this.p.notes).filter(([k, v]) => v?.trim() && !this.p.journal.some((j) => j.id === k));
    if (extra.length) { lines.push('## 其他筆記', ''); for (const [k, v] of extra) lines.push(`### ${k}`, v.trim(), ''); }
    return lines.join('\n');
  }

  /** 定期心跳：AP 連線池、隨機告警 */
  heartbeat() {
    this.engine.heartbeat();
    this.checkActive();
  }

  notices() { return this.world.notices; }
  pushNotice(n) { worldNotice(this.world, n); }
}

export { QUESTS, DRILLS, INCIDENTS, CHAPTERS, taskById, MODES };

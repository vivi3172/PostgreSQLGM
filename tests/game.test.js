import { test } from 'node:test';
import assert from 'node:assert/strict';
import { run, memoryStorage, BS } from './helpers.js';
import { Game, levelOf, STORAGE_KEY } from '../js/game/game.js';
import { QUESTS, DRILLS, INCIDENTS, CHAPTERS } from '../js/game/content/chapters.js';

const tick = () => new Promise((r) => setTimeout(r, 0));

function newGame() {
  let t = Date.UTC(2026, 11, 1, 1, 0, 0);
  const storage = memoryStorage();
  const g = new Game({ storage, clock: () => (t += 1000) });
  return { g, storage };
}

test('內容：至少 50 個規劃任務，第一至三章全部可玩且欄位完整', () => {
  const planned = CHAPTERS.filter((c) => c.status === 'dev').reduce((a, c) => a + c.planned.length, 0);
  assert.ok(QUESTS.length + planned >= 50, `規劃任務數 ${QUESTS.length + planned}`);
  assert.ok(QUESTS.length >= 35);
  for (const q of QUESTS) {
    for (const k of ['id', 'title', 'npc', 'env', 'os', 'story', 'goal', 'knowledge', 'mssql', 'windows', 'linux', 'sql', 'risk', 'objectives', 'hints', 'docs', 'summary']) {
      assert.ok(q[k] !== undefined && q[k] !== '', `${q.id} 缺少欄位 ${k}`);
    }
    assert.equal(q.hints.length, 3, `${q.id} 需要三階段提示`);
    for (const o of q.objectives) assert.ok(o.type === 'answer' ? o.options.includes(o.correct) : typeof o.check === 'function', `${q.id}/${o.id}`);
  }
  assert.ok(DRILLS.length >= 5 && INCIDENTS.length >= 3);
});

test('職級門檻', () => {
  assert.equal(levelOf(0).lv, 1);
  assert.equal(levelOf(500).title, 'Junior PostgreSQL DBA');
  assert.equal(levelOf(99999).lv, 7);
});

test('任務 1-1：依語意事件完成並計分、給 XP', async () => {
  const { g } = newGame();
  assert.equal(g.status('1-1'), 'available');
  assert.equal(g.status('1-2'), 'locked');
  g.setMode('practice');
  g.accept('1-1');
  const lx = g.engine.newSession('TEST-linux');
  const wn = g.engine.newSession('TEST-windows');
  run(lx, 'hostname', 'whoami');
  await tick();
  assert.equal(g.status('1-1'), 'active', 'Windows 目標尚未完成');
  run(wn, 'hostname', 'whoami');
  await tick();
  assert.equal(g.status('1-1'), 'done');
  const qp = g.p.quests['1-1'];
  assert.equal(qp.grade, 'S');
  assert.equal(g.p.xp, Math.round(60 * 1.2));
  assert.equal(g.status('1-2'), 'available');
  assert.ok(g.p.journal[0].commands.some((c) => c.line === 'hostname'));
});

test('在錯誤環境異動會扣分並由主管提醒', async () => {
  const { g } = newGame();
  g.p.quests['1-1'] = { status: 'done' };
  g.accept('1-2');
  const prod = g.engine.newSession('PROD-linux');
  run(prod, 'sudo systemctl reload postgresql@17-main');
  await tick();
  assert.ok(g.p.chat.some((c) => c.npc === 'boss' && /PROD/.test(c.text)));
  const lx = g.engine.newSession('TEST-linux');
  run(lx, 'sudo apt install -y postgresql-common', 'sudo /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh', 'sudo apt install -y postgresql-17', 'pg_lsclusters');
  await tick();
  const qp = g.p.quests['1-2'];
  assert.equal(qp.status, 'done');
  assert.ok(qp.score < 100);
  assert.ok(qp.feedback.some((f) => !f.ok && /非任務環境/.test(f.text)));
});

test('判斷題答錯扣分，答對才完成', async () => {
  const { g } = newGame();
  for (const id of ['1-1', '1-2', '1-3']) g.p.quests[id] = { status: 'done' };
  g.accept('1-4');
  assert.equal(g.answer('ans', 'master'), false);
  assert.equal(g.answer('ans', 'template1'), true);
  assert.equal(g.status('1-4'), 'active');
});

test('進度儲存、匯出、匯入、重置', async () => {
  const { g, storage } = newGame();
  g.accept('1-1');
  run(g.engine.newSession('TEST-linux'), 'hostname', 'whoami');
  run(g.engine.newSession('TEST-windows'), 'hostname', 'whoami');
  await tick();
  g.saveNow();
  assert.ok(storage.get(STORAGE_KEY));
  const exported = g.exportJson();

  let t2 = Date.UTC(2026, 11, 2);
  const g2 = new Game({ storage, clock: () => (t2 += 1000) });
  assert.equal(g2.isDone('1-1'), true, '重新整理後進度保留');

  g2.reset();
  assert.equal(g2.isDone('1-1'), false);
  g2.importJson(exported);
  assert.equal(g2.isDone('1-1'), true);
  assert.throws(() => g2.importJson('{"v":99}'), /不是有效/);
  assert.match(g2.exportMarkdown(), /## 1-1 報到第一天/);
});

test('世界狀態持久化：重新載入後伺服器狀態保留、玩家連線被清除', async () => {
  const { g, storage } = newGame();
  const s = g.engine.newSession('UAT-linux');
  run(s, 'sudo systemctl stop postgresql@17-main');
  run(g.engine.newSession('UAT-windows'), `& "C:${BS}Program Files${BS}PostgreSQL${BS}17${BS}bin${BS}psql.exe" -U postgres`, 'Dba#Lab2026');
  g.saveNow();
  const g2 = new Game({ storage });
  assert.equal(g2.world.servers['UAT-linux'].service.state, 'stopped');
  assert.equal(g2.world.servers['UAT-windows'].connections.filter((c) => c.player).length, 0);
});

test('Incident：觸發 PROD 連線告警並只清 report-tool', async () => {
  const { g } = newGame();
  for (const q of QUESTS.filter((x) => x.chapter === 1)) g.p.quests[q.id] = { status: 'done' };
  const r = g.triggerIncident('INC-prod-conn');
  assert.equal(r.ok, true);
  g.setMode('practice');
  g.accept('INC-prod-conn');
  const s = g.engine.newSession('PROD-linux');
  run(s, 'sudo -u postgres psql', `${BS}c orderdb`, 'SELECT application_name, state, count(*) FROM pg_stat_activity GROUP BY 1, 2;',
    "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = 'report-tool' AND state = 'idle' AND state_change < now() - interval '30 minutes';");
  await tick();
  assert.equal(g.status('INC-prod-conn'), 'done');
  assert.ok(g.p.incidentsDone['INC-prod-conn']);
});

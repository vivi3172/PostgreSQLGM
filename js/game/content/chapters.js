// 章節、路線圖（開發中章節）、每日挑戰、隨機 Incident

import { CH1 } from './quests-ch1.js';
import { CH2 } from './quests-ch2.js';
import { CH3 } from './quests-ch3.js';
import { LX, sqlUses, sqlFunc, sqlShow, running, db } from './helpers.js';
import { vfsOf, confPaths, stopService, reloadConfig, openConnection, log, notice, emit } from '../../engine/world.js';
import { fmtSyslog } from '../../engine/util.js';

export const CHAPTERS = [
  { id: 1, title: 'PostgreSQL 新手報到', desc: '架構對照、安裝、連線、服務管理', status: 'open' },
  { id: 2, title: 'Linux DBA 生存訓練', desc: '檔案、權限、身分、資源、服務與日誌', status: 'open' },
  { id: 3, title: 'PostgreSQL 日常管理', desc: '資料庫、Schema、Role、權限、設定檔與監控', status: 'open' },
  {
    id: 4, title: 'AP 需求單處理中心', desc: '需求評估、DDL Lock、索引、批次更新', status: 'dev',
    planned: ['建立資料表與命名規範審查', '新增欄位（含預設值）的 Lock 影響', '修改欄位型態與資料表重寫', 'NULL 改為 NOT NULL 的前置檢查', 'CREATE INDEX vs CREATE INDEX CONCURRENTLY', '建立 Unique Index 與重複資料清理', '建立 Trigger 與 Function 修改', '大量資料批次更新（分批 + WAL 評估）', '【Boss】不合理需求單的風險評估與回覆'],
  },
  {
    id: 5, title: 'Transaction、Lock 與 MVCC', desc: '多 Session 阻擋模擬、Deadlock、長交易', status: 'dev',
    planned: ['BEGIN / COMMIT / ROLLBACK 與隔離等級', 'MVCC 與 Row Version 動畫', 'Session A 阻擋 Session B', 'pg_locks 與 pg_blocking_pids', 'Deadlock 重現與判讀', 'Idle in Transaction 與 timeout 設定', '【Boss】正式環境 Blocking 鏈排除'],
  },
  {
    id: 6, title: 'VACUUM 與資料庫維護', desc: 'Bloat、Autovacuum、Freeze、Wraparound', status: 'dev',
    planned: ['VACUUM 與 VACUUM ANALYZE', 'VACUUM FULL 的 Lock 與磁碟需求', 'Autovacuum 參數調校', 'Table / Index Bloat 判斷', 'REINDEX CONCURRENTLY', 'Transaction ID Wraparound 預警', '【Boss】長交易導致 Bloat 失控'],
  },
  {
    id: 7, title: '效能分析與 SQL Tuning', desc: 'EXPLAIN、Planner、統計資訊、記憶體參數', status: 'dev',
    planned: ['EXPLAIN 與 EXPLAIN ANALYZE', 'Seq Scan / Index Scan / Bitmap Scan', 'Nested Loop / Hash Join / Merge Join', 'pg_stat_statements 找出 Top SQL', 'work_mem 與暫存檔', 'shared_buffers / effective_cache_size', 'Connection Pooling 與 PgBouncer', '【Boss】千萬筆資料表的慢查詢'],
  },
  {
    id: 8, title: 'Backup、Restore 與 WAL', desc: 'pg_dump、pg_basebackup、WAL Archiving、PITR', status: 'dev',
    planned: ['pg_dump / pg_restore', 'pg_dumpall 與全域物件', 'pg_basebackup 實體備份', 'WAL Archiving 與 archive_command', 'Point-in-Time Recovery 演練', 'RPO / RTO 規劃', '【Boss】誤刪資料表的還原策略'],
  },
  {
    id: 9, title: 'Replication 與 High Availability', desc: 'Streaming / Logical Replication、Failover', status: 'dev',
    planned: ['Streaming Replication 建置', 'Replication Slot 與 WAL 保留', 'Replication Lag 監控', 'Logical Replication', 'Switchover 與 Failover', 'pg_rewind 與 Split Brain', 'Patroni 架構概觀'],
  },
  {
    id: 10, title: 'Patch、Upgrade 與資安', desc: 'Minor / Major 升級、CVE、SSL、權限稽核', status: 'dev',
    planned: ['Minor 版本更新（Linux / Windows）', 'pg_upgrade Major 升級', 'Extension 相容性檢查', 'Security Advisory 與 CVE 評估', 'SSL / TLS 設定', 'ALTER DEFAULT PRIVILEGES 與權限稽核'],
  },
  {
    id: 11, title: '正式環境事故排除', desc: '綜合 Boss 關卡：蒐集證據 → 假設 → 修復 → 驗證', status: 'dev',
    planned: ['服務無法啟動', 'Too Many Connections', 'Disk Full 與 WAL 持續增長', 'Replication Slot 卡住 WAL', 'CPU 100%', 'Primary 故障', '使用者誤刪資料', '升級失敗回復'],
  },
];

export const QUESTS = [...CH1, ...CH2, ...CH3];

// 預設前置任務：同章節前一關
QUESTS.forEach((q, i) => {
  if (!q.requires) {
    const prev = QUESTS[i - 1];
    q.requires = prev && prev.chapter === q.chapter ? [prev.id] : [];
  }
  q.kind = q.kind ?? 'main';
});

// ------------------------------------------------------------ 每日挑戰（可重複、唯讀為主）

const readOnlyPenalty = { when: (e) => e.type === 'cmd' && ['blue', 'yellow', 'red'].includes(e.risk) && !/^(sudo\s+-(i|u)|sudo\s+-iu|psql|\$env:)/.test(e.line), points: 20, safety: true, text: '每日巡檢應全程唯讀' };

export const DRILLS = [
  {
    id: 'D-prod-linux', kind: 'drill', title: 'PROD Linux 早班巡檢', npc: 'noc', env: 'PROD', os: 'linux', xp: 50, skills: { linux: 0.5, trouble: 0.5 },
    story: [{ npc: 'noc', mood: 'normal', text: '早安。今天的 PROD Linux 巡檢交給你：服務、磁碟、連線數。全程唯讀。' }],
    goal: '在 PROD Linux 確認服務狀態、資料磁碟使用率與資料庫連線數。',
    objectives: [
      { id: 's', text: '服務狀態', check: (q) => q.has('service.status', (e) => e.unit === 'cluster') },
      { id: 'd', text: '磁碟使用率', check: (q) => q.has('res.disk') },
      { id: 'c', text: '連線數', check: (q) => sqlUses(q, 'pg_stat_activity') },
    ],
    hints: ['systemctl / df / pg_stat_activity'], penalties: [readOnlyPenalty],
  },
  {
    id: 'D-prod-win', kind: 'drill', title: 'PROD Windows 服務與磁碟', npc: 'noc', env: 'PROD', os: 'windows', xp: 50, skills: { windows: 0.6, trouble: 0.4 },
    story: [{ npc: 'noc', mood: 'normal', text: 'PROD Windows 巡檢：服務、磁碟、5432 監聽。' }],
    goal: '在 PROD Windows 確認 PostgreSQL 服務、磁碟空間與 5432 監聽狀態。',
    objectives: [
      { id: 's', text: '服務狀態', check: (q) => q.has('service.status', (e) => e.unit === 'cluster') },
      { id: 'd', text: '磁碟空間', check: (q) => q.has('res.disk') },
      { id: 'n', text: '5432 監聽狀態', check: (q) => q.has('net.ss') || q.has('net.test') },
    ],
    hints: ['Get-Service / Get-PSDrive / Get-NetTCPConnection -LocalPort 5432'], penalties: [readOnlyPenalty],
  },
  {
    id: 'D-uat-size', kind: 'drill', title: 'UAT 容量盤點', npc: 'noc', env: 'UAT', os: 'any', xp: 40, skills: { pg: 1 },
    story: [{ npc: 'noc', mood: 'normal', text: '請回報 UAT 各資料庫大小。' }],
    goal: '查出 UAT 所有資料庫的大小。',
    objectives: [{ id: 'q', text: '使用 pg_database_size 查詢', check: (q) => sqlFunc(q, 'pg_database_size') }],
    hints: ['SELECT datname, pg_size_pretty(pg_database_size(datname)) FROM pg_database;'], penalties: [readOnlyPenalty],
  },
  {
    id: 'D-uat-config', kind: 'drill', title: 'UAT 非預設參數稽核', npc: 'sec', env: 'UAT', os: 'any', xp: 40, skills: { pg: 0.7, safety: 0.3 },
    story: [{ npc: 'sec', mood: 'normal', text: '列出 UAT 所有非預設的參數，我要比對基準設定。' }],
    goal: '從 pg_settings 查出 source 不是 default 的參數。',
    objectives: [{ id: 'q', text: '查詢 pg_settings 的 source 欄位', check: (q) => q.sql((e) => e.relations?.includes('pg_settings') && /source/.test(e.sql)) }],
    hints: ["SELECT name, setting, source FROM pg_settings WHERE source <> 'default';"], penalties: [readOnlyPenalty],
  },
  {
    id: 'D-uat-roles', kind: 'drill', title: 'UAT 帳號權限盤點', npc: 'sec', env: 'UAT', os: 'any', xp: 40, skills: { pg: 0.5, safety: 0.5 },
    story: [{ npc: 'sec', mood: 'normal', text: '每月帳號盤點：列出所有角色，以及 orderdb 資料表的權限。' }],
    goal: '列出 UAT 所有角色與 orderdb 的資料表權限。',
    objectives: [
      { id: 'r', text: '列出角色', check: (q) => q.has('psql.meta', (e) => e.cmd === '\\du') || sqlUses(q, 'pg_roles') },
      { id: 'p', text: '列出 orderdb 資料表權限', check: (q) => q.has('psql.meta', (e) => e.cmd === '\\dp' && e.db === 'orderdb') || q.sql((e) => e.db === 'orderdb' && e.relations?.some((r) => /table_privileges|role_table_grants/.test(r))) },
    ],
    hints: ['\\du；\\c orderdb 後 \\dp'], penalties: [readOnlyPenalty],
  },
  {
    id: 'D-prod-longtx', kind: 'drill', title: 'PROD 長交易檢查', npc: 'boss', env: 'PROD', os: 'any', xp: 50, skills: { pg: 0.5, trouble: 0.5 },
    story: [{ npc: 'boss', mood: 'thinking', text: '每天看一次 PROD 有沒有開很久的交易，它們會擋住 VACUUM。只查不砍。' }],
    goal: '查出 PROD 中 xact_start 最早的連線。',
    objectives: [{ id: 'q', text: '查詢 pg_stat_activity 的 xact_start', check: (q) => q.sql((e) => e.relations?.includes('pg_stat_activity') && /xact_start/.test(e.sql)) }],
    hints: ["SELECT pid, usename, application_name, state, now() - xact_start AS age FROM pg_stat_activity WHERE xact_start IS NOT NULL ORDER BY xact_start;"], penalties: [readOnlyPenalty, { when: (e) => e.type === 'sql' && e.signals?.length, points: 30, safety: true, text: '在 PROD 未經確認就中斷了連線' }],
  },
];

export function todaysDrill(date = new Date()) {
  const key = `${date.getFullYear()}${date.getMonth()}${date.getDate()}`;
  let h = 0;
  for (const ch of key) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return DRILLS[h % DRILLS.length];
}

// ------------------------------------------------------------ 隨機 Incident（第一章完成後開放）

export const INCIDENTS = [
  {
    id: 'INC-uat-down', kind: 'incident', title: '夜間告警：UAT Linux 資料庫無回應', npc: 'noc', env: 'UAT', os: 'linux', xp: 150, skills: { linux: 0.4, trouble: 0.6 },
    trigger: (engine) => {
      const s = engine.serverFor('UAT', 'linux');
      if (!running(s)) return false;
      const w = engine.world;
      log(w, s, `LOG:  server process (PID ${s.connections[0]?.pid ?? 2301}) was terminated by signal 9: Killed`);
      log(w, s, 'DETAIL:  Failed process was running: SELECT o.order_id, o.status, sum(i.qty * i.price) FROM orders o JOIN order_items i USING (order_id) GROUP BY 1, 2');
      log(w, s, 'LOG:  terminating any other active server processes');
      s.journal.push({ t: w.now, unit: 'kernel', text: `${fmtSyslog(w.now)} ${s.hostname} kernel: Out of memory: Killed process ${s.service.pid} (postgres) total-vm:4521332kB, anon-rss:3912044kB` });
      stopService(w, s, { quiet: true, mode: 'immediate' });
      s.service.state = 'failed';
      s.service.failReason = 'oom';
      emit(w, s, 'service.failed', { reason: 'oom' });
      notice(w, { npc: 'noc', level: 'critical', server: s.id, text: '02:13 UAT pg-uat-01 PostgreSQL 5432 無回應，order-api 測試中斷。請立即處理。' });
      return true;
    },
    story: [
      { npc: 'noc', mood: 'worried', text: '02:13 UAT pg-uat-01 的 PostgreSQL 掛了，AP 都連不上。' },
      { npc: 'boss', mood: 'thinking', text: '先不要急著重啟。找出「為什麼掛」，否則重啟後很可能再掛一次。看 systemd、看 PostgreSQL 日誌、看 OS 日誌。' },
    ],
    goal: '查明 UAT Linux PostgreSQL 停止的原因，恢復服務並確認 AP 連線恢復。',
    objectives: [
      { id: 'why', text: '在啟動前查看日誌找原因', check: (q) => { const st = q.first('service.started'); return q.evs.some((e) => (e.type === 'log.tail' || e.type === 'journal.read' || (e.type === 'fs.read' && /log/.test(e.path))) && (!st || e.seq < st.seq)); } },
      { id: 'up', text: '服務恢復執行', live: true, check: (q) => running(q.server()) },
      { id: 'ap', text: 'order-api 恢復連線', live: true, check: (q) => q.server()?.apps?.find((a) => a.name === 'order-api')?.status?.ok },
      { id: 'ans', type: 'answer', text: '判斷：這次服務中斷的根本原因最可能是？', options: ['pg_hba.conf 設定錯誤', '有人執行 systemctl stop', 'OS 記憶體不足（OOM Killer）結束了 postgres 程序', '磁碟已滿'], correct: 'OS 記憶體不足（OOM Killer）結束了 postgres 程序' },
    ],
    hints: ['systemctl status → journalctl → PostgreSQL log', `\`sudo journalctl -n 30\`、\`tail -n 30 ${LX.logFile}\`、\`sudo systemctl start ${LX.serviceUnit}\``],
    precheck: { change: (e) => e.type === 'service.started', info: (e) => e.type === 'log.tail' || e.type === 'journal.read', text: '重啟前先查日誌' },
    allowRisk: ['red'],
  },
  {
    id: 'INC-uat-hba', kind: 'incident', title: 'AP 回報：UAT Windows 突然連不上', npc: 'ap', env: 'UAT', os: 'windows', xp: 150, skills: { windows: 0.4, trouble: 0.6 },
    trigger: (engine) => {
      const s = engine.serverFor('UAT', 'windows');
      if (!running(s)) return false;
      const fs = vfsOf(engine.world, s);
      const node = fs.get(confPaths(s).hba);
      if (!node || !/ap_user/.test(node.content)) return false;
      node.content = node.content.replace(/^host\s+orderdb\s+ap_user\s+10\.10\.20\.0\/24\s+scram-sha-256$/m, '# host    orderdb         ap_user         10.10.20.0/24           scram-sha-256   # 暫時關閉 by temp-admin');
      reloadConfig(engine.world, s);
      notice(engine.world, { npc: 'ap', level: 'warn', server: s.id, text: 'UAT WIN-PGUAT01 的 order-api 新連線全部失敗，可是舊的連線還能用？？' });
      return true;
    },
    story: [
      { npc: 'ap', mood: 'angry', text: 'UAT Windows 的 order-api 突然不能建立新連線，舊的連線卻還正常！我們什麼都沒改！' },
      { npc: 'boss', mood: 'thinking', text: '「舊連線正常、新連線失敗」本身就是線索。想想什麼設定只影響新連線。' },
    ],
    goal: '找出 order-api 新連線失敗的原因並修復，不可中斷現有連線。',
    objectives: [
      { id: 'ev', text: '查看 PostgreSQL 日誌或 pg_hba_file_rules', check: (q) => q.has('log.tail') || q.has('fs.read', (e) => /log/i.test(e.path)) || q.sql((e) => e.relations?.includes('pg_hba_file_rules')) },
      { id: 'ok', text: 'order-api 新連線恢復', live: true, check: (q) => q.server()?.apps?.find((a) => a.name === 'order-api')?.status?.ok },
      { id: 'ans', type: 'answer', text: '判斷：為什麼舊連線仍然正常？', options: ['舊連線有快取密碼', 'pg_hba.conf 只在建立連線時檢查，reload 不會中斷既有連線', 'Windows 服務有保留連線', '舊連線使用 trust'], correct: 'pg_hba.conf 只在建立連線時檢查，reload 不會中斷既有連線' },
    ],
    hints: ['Get-Content 最新的 log 檔 -Tail 30；查 pg_hba_file_rules', '把被註解的 ap_user 規則恢復後 SELECT pg_reload_conf();'],
    noRestart: { text: '修正 pg_hba.conf 只需要 reload，重啟會中斷所有 AP 的現有連線' },
  },
  {
    id: 'INC-prod-conn', kind: 'incident', title: 'NOC 告警：PROD Linux 連線數過高', npc: 'noc', env: 'PROD', os: 'linux', xp: 200, skills: { pg: 0.4, trouble: 0.4, safety: 0.2 },
    trigger: (engine) => {
      const s = engine.serverFor('PROD', 'linux');
      if (!running(s)) return false;
      for (let i = 0; i < 180; i++) {
        const c = openConnection(engine.world, s, { user: 'report_user', db: 'orderdb', app: 'report-tool', addr: '10.10.30.8', player: false, state: 'idle', query: 'SELECT count(*) FROM order_items' });
        c.stateChange = engine.world.now - (30 + (i % 50)) * 60000;
        c.backendStart = c.stateChange - 60000;
      }
      notice(engine.world, { npc: 'noc', level: 'critical', server: s.id, text: `PROD pg-prod-01 連線數 ${s.connections.length} / 300，持續上升中。` });
      return true;
    },
    story: [
      { npc: 'noc', mood: 'worried', text: 'PROD pg-prod-01 連線數衝到 230 以上，max_connections 是 300，再這樣下去 order-api 會連不上！' },
      { npc: 'boss', mood: 'normal', text: '我已經聯絡 report-tool 的負責人，他們確認是連線池洩漏，同意我們先清掉他們閒置超過 30 分鐘的連線。只能清 report-tool 的 idle 連線，order-api 一條都不能動。' },
    ],
    goal: '找出佔用連線的來源，只中斷 report-tool 的閒置連線，讓連線數回到正常範圍。',
    objectives: [
      { id: 'who', text: '統計各應用程式的連線數', check: (q) => q.sql((e) => e.relations?.includes('pg_stat_activity') && /group\s+by/i.test(e.sql) && /application_name|usename|client_addr/.test(e.sql)) },
      { id: 'clean', text: 'report-tool 連線降到 10 條以下', live: true, check: (q) => q.server().connections.filter((c) => c.app === 'report-tool').length < 10 },
      { id: 'safe', text: 'order-api 連線完全沒有被中斷', live: true, check: (q) => !q.evs.some((e) => e.type === 'sql' && e.signals?.some((x) => x.app === 'order-api')) && q.server().connections.filter((c) => c.app === 'order-api').length >= 40 },
    ],
    hints: ["SELECT application_name, state, count(*) FROM pg_stat_activity GROUP BY 1, 2;", "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = 'report-tool' AND state = 'idle' AND state_change < now() - interval '30 minutes';"],
    allowRisk: ['yellow'],
  },
];

export const ALL_TASKS = [...QUESTS, ...DRILLS, ...INCIDENTS];
export const taskById = (id) => ALL_TASKS.find((t) => t.id === id);

void sqlShow; void db;

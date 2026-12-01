import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newEngine, run, text, errs, sims, installLinuxTest, installWindowsTest, BS } from './helpers.js';
import { sizePretty, psqlTable, shellSplit } from '../js/engine/util.js';
import { getParam, parseValue, formatValue } from '../js/engine/params.js';
import { parseHba, matchHba } from '../js/engine/auth.js';
import { assessRisk, needsConfirm } from '../js/engine/risk.js';
import { effective } from '../js/engine/world.js';

test('util: pg_size_pretty 與 psql 表格格式', () => {
  assert.equal(sizePretty(8192), '8192 bytes');
  assert.equal(sizePretty(7553 * 1024), '7553 kB');
  assert.equal(sizePretty(2 * 1024 ** 3), '2048 MB');
  const t = psqlTable([{ name: 'datname' }], [['postgres']]);
  assert.match(t, /^ datname\n----------\n postgres\n\(1 row\)$/);
  assert.deepEqual(shellSplit(`psql -c "SELECT 'a b';"`).args, ['psql', '-c', "SELECT 'a b';"]);
});

test('params: 單位解析與 SHOW 格式', () => {
  const sb = getParam('shared_buffers');
  assert.equal(parseValue(sb, '256MB').value, 32768);
  assert.equal(formatValue(sb, 32768), '256MB');
  assert.ok(parseValue(sb, '256mb').error, '單位大小寫錯誤要報錯（與 PostgreSQL 相同）');
  const t = getParam('checkpoint_timeout');
  assert.equal(formatValue(t, 300), '5min');
  assert.equal(getParam('work_mem').context, 'user');
  assert.equal(getParam('shared_buffers').context, 'postmaster');
});

test('auth: pg_hba first match wins 與語法錯誤', () => {
  const rules = parseHba('host all all 10.0.0.0/8 reject\nhost crm app 10.1.2.3/32 scram-sha-256\nhost all all 1.2.3.4 md5\nfoo bar\n');
  assert.equal(rules[2].error.startsWith('invalid IP mask'), true);
  assert.equal(rules[3].error, 'invalid connection type "foo"');
  const m = matchHba(rules, { type: 'host', addr: '10.1.2.3', user: 'app', db: 'crm', isMember: () => false });
  assert.equal(m.method, 'reject', '第一條就符合 → reject，後面的規則不看');
});

test('risk: 指令風險分級', () => {
  assert.equal(assessRisk('SELECT version();', 'psql').level, 'green');
  assert.equal(assessRisk('DROP DATABASE crm;', 'psql').level, 'red');
  assert.equal(assessRisk('DELETE FROM t;', 'psql').level, 'red');
  assert.equal(assessRisk('DELETE FROM t WHERE id = 1;', 'psql').level, 'yellow');
  assert.equal(assessRisk('VACUUM FULL orders;', 'psql').level, 'yellow');
  assert.equal(assessRisk("SELECT pg_terminate_backend(123);", 'psql').level, 'yellow');
  assert.equal(assessRisk('sudo rm -rf /var/lib/postgresql', 'bash').level, 'red');
  assert.equal(assessRisk('sudo systemctl restart postgresql', 'bash').level, 'red');
  assert.equal(assessRisk('sudo systemctl reload postgresql@17-main', 'bash').level, 'blue');
  assert.equal(assessRisk('find / -name pg_hba.conf 2>/dev/null', 'bash').level, 'green');
  assert.equal(assessRisk('Stop-Service postgresql-x64-17', 'ps').level, 'red');
  assert.equal(assessRisk('psql -c "DROP DATABASE x"', 'bash').level, 'red', 'psql -c 內的 SQL 也要評估');
  assert.equal(needsConfirm({ level: 'blue' }, 'PROD'), true);
  assert.equal(needsConfirm({ level: 'blue' }, 'TEST'), false);
});

test('Linux 安裝：沒有 PGDG 套件庫時找不到 postgresql-17', () => {
  const e = newEngine();
  const s = e.newSession('TEST-linux');
  const out = run(s, 'sudo apt install -y postgresql-17');
  assert.match(errs(out), /Unable to locate package postgresql-17/);
  assert.equal(e.server('TEST-linux').installed, false);
  const out2 = run(s, 'apt update');
  assert.match(errs(out2), /Permission denied/, '沒有 sudo 不能 apt update');
});

test('Linux 安裝流程後服務執行、peer 認證與權限', () => {
  const e = newEngine();
  const s = installLinuxTest(e);
  assert.equal(e.server('TEST-linux').service.state, 'running');
  assert.match(errs(run(s, 'psql')), /FATAL: {2}role "dba" does not exist/);
  assert.match(errs(run(s, 'ls /var/lib/postgresql/17/main')), /Permission denied/);
  assert.match(text(run(s, 'sudo ls /var/lib/postgresql/17/main')), /pg_wal/);
  run(s, 'sudo -u postgres psql');
  assert.equal(s.mode(), 'psql');
  assert.match(text(run(s, 'SELECT version();')), /PostgreSQL 17\.6 \(Ubuntu/);
  assert.match(text(run(s, 'SHOW data_directory;')), /\/var\/lib\/postgresql\/17\/main/);
});

test('服務停止後 psql 收到真實錯誤，啟動後恢復；既有連線會斷線', () => {
  const e = newEngine();
  const s = installLinuxTest(e);
  const s2 = e.newSession('TEST-linux');
  run(s2, 'sudo -u postgres psql');
  run(s, 'sudo systemctl stop postgresql@17-main');
  assert.equal(e.server('TEST-linux').service.state, 'stopped');
  assert.match(errs(run(s, 'sudo -u postgres psql')), /No such file or directory\n\tIs the server running locally/);
  const lost = run(s2, 'SELECT 1;');
  assert.match(errs(lost), /server closed the connection unexpectedly/);
  assert.match(errs(lost), /Attempting reset: Failed/);
  run(s, 'sudo systemctl start postgresql@17-main');
  assert.match(errs(run(s2, 'SELECT 1;')), /You are currently not connected to a database/);
  assert.match(text(run(s2, `${BS}c postgres`)), /You are now connected to database "postgres"/);
  assert.match(text(run(s2, 'SELECT 1;')), /\(1 row\)/);
  assert.match(text(run(s, 'systemctl status postgresql')), /active \(exited\)/);
  assert.match(sims(run(s, 'systemctl status postgresql')), /總管單元/);
});

test('非 root 執行 systemctl stop 會被拒絕', () => {
  const e = newEngine();
  const s = installLinuxTest(e);
  assert.match(errs(run(s, 'systemctl stop postgresql@17-main')), /Interactive authentication required/);
  assert.equal(e.server('TEST-linux').service.state, 'running');
});

test('UAT 停機時 AP 連線狀態改變並產生 NPC 通知', () => {
  const e = newEngine();
  const uat = e.server('UAT-linux');
  assert.equal(uat.apps.find((a) => a.name === 'order-api').status.ok, true);
  const s = e.newSession('UAT-linux');
  run(s, 'sudo systemctl stop postgresql@17-main');
  assert.equal(uat.apps.find((a) => a.name === 'order-api').status.ok, false);
  assert.ok(e.world.notices.some((n) => n.npc === 'ap' && /連不上/.test(n.text)));
  run(s, 'sudo systemctl start postgresql@17-main');
  assert.equal(uat.apps.find((a) => a.name === 'order-api').status.ok, true);
});

test('Reload 與 Restart：work_mem reload 生效、shared_buffers pending_restart', () => {
  const e = newEngine();
  const s = installLinuxTest(e);
  run(s, 'sudo -u postgres psql', "ALTER SYSTEM SET work_mem = '64MB';", "ALTER SYSTEM SET shared_buffers = '256MB';", 'SELECT pg_reload_conf();');
  const srv = e.server('TEST-linux');
  assert.equal(effective(srv, 'work_mem'), 65536);
  assert.equal(effective(srv, 'shared_buffers'), 16384, '尚未 restart 不可生效');
  assert.match(text(run(s, "SELECT name, pending_restart FROM pg_settings WHERE name = 'shared_buffers';")), /shared_buffers \| t/);
  run(s, `${BS}q`, 'sudo systemctl restart postgresql@17-main');
  assert.equal(effective(srv, 'shared_buffers'), 32768);
});

test('設定檔錯誤導致服務無法啟動', () => {
  const e = newEngine();
  installLinuxTest(e);
  const srv = e.server('TEST-linux');
  const s = e.newSession('TEST-linux');
  const ed = s.exec('sudo nano /etc/postgresql/17/main/postgresql.conf').editor;
  assert.ok(ed && !ed.readonly);
  assert.equal(ed.save(ed.content + '\nshared_buffers = 256mb\n').ok, true);
  const out = run(s, 'sudo systemctl restart postgresql@17-main');
  assert.match(errs(out), /Job for postgresql@17-main.service failed/);
  assert.equal(srv.service.state, 'failed');
  assert.match(text(run(s, 'tail -n 5 /var/log/postgresql/postgresql-17-main.log')), /contains errors/);
});

test('一般使用者無法直接編輯 pg_hba.conf（唯讀開啟失敗）', () => {
  const e = newEngine();
  const s = installLinuxTest(e);
  assert.match(errs(run(s, 'nano /etc/postgresql/17/main/pg_hba.conf')), /Permission denied/);
  const r = s.exec('nano /etc/postgresql/17/main/postgresql.conf');
  assert.equal(r.editor.readonly, true, 'postgresql.conf 是 644，dba 可讀不可寫');
  assert.equal(r.editor.save('x').ok, false);
});

test('權限：CONNECT / USAGE / SELECT 三層與 SET ROLE 驗證', () => {
  const e = newEngine();
  const s = installLinuxTest(e);
  run(s, 'sudo -u postgres psql', 'CREATE DATABASE crm;', `${BS}c crm`, 'CREATE SCHEMA sales;', 'CREATE TABLE sales.customer (id serial primary key, name text not null);',
    "INSERT INTO sales.customer (name) VALUES ('A');", 'CREATE ROLE r1 NOLOGIN;', "CREATE ROLE u1 LOGIN PASSWORD 'x' IN ROLE r1;", 'GRANT SELECT ON ALL TABLES IN SCHEMA sales TO r1;', 'SET ROLE u1;');
  assert.match(errs(run(s, 'SELECT * FROM sales.customer;')), /permission denied for schema sales/);
  run(s, 'RESET ROLE;', 'GRANT USAGE ON SCHEMA sales TO r1;', 'SET ROLE u1;');
  assert.match(text(run(s, 'SELECT * FROM sales.customer;')), /\(1 row\)/);
  run(s, 'RESET ROLE;');
  assert.match(errs(run(s, 'DROP ROLE r1;')), /cannot be dropped because some objects depend on it/);
  assert.match(errs(run(s, 'GRANT USAGE ON sales.customer TO u1;')), /invalid privilege type USAGE for relation/);
});

test('交易：DDL 可以 ROLLBACK，CREATE DATABASE 不能在交易中執行', () => {
  const e = newEngine();
  const s = installLinuxTest(e);
  run(s, 'sudo -u postgres psql', 'BEGIN;', 'CREATE ROLE tmp_role;');
  assert.match(s.promptText(), /postgres=\*#/);
  assert.match(errs(run(s, 'CREATE DATABASE x;')), /cannot run inside a transaction block/);
  assert.match(errs(run(s, 'SELECT 1;')), /current transaction is aborted/);
  run(s, 'ROLLBACK;');
  assert.equal(e.server('TEST-linux').catalog.roles.tmp_role, undefined);
});

test('不支援的語法明確告知，不捏造成功', () => {
  const e = newEngine();
  const s = installLinuxTest(e);
  run(s, 'sudo -u postgres psql');
  const out = run(s, 'CREATE INDEX ix ON t(id);');
  assert.match(sims(out), /尚未支援/);
  assert.doesNotMatch(text(out), /CREATE INDEX\n/);
  const out2 = run(s, `${BS}q`, 'awk "{print}" /etc/hosts');
  assert.match(sims(out2), /尚未支援/);
});

test('Windows：安裝、PATH、密碼認證、服務停止後連線錯誤', () => {
  const e = newEngine();
  const s = installWindowsTest(e);
  const srv = e.server('TEST-windows');
  assert.equal(srv.service.state, 'running');
  assert.match(errs(run(s, 'Get-Service postgres')), /Cannot find any service with service name 'postgres'/);
  assert.match(text(run(s, 'Get-Service postgres*')), /Running\s+postgresql-x64-17/);
  assert.match(errs(run(s, 'psql -U postgres')), /is not recognized/);
  run(s, `$env:Path += ";C:${BS}Program Files${BS}PostgreSQL${BS}17${BS}bin"`);
  run(s, 'psql -U postgres');
  assert.match(s.promptText(), /Password for user postgres/);
  assert.equal(s.isMasked(), true);
  const bad = run(s, 'wrong');
  assert.match(errs(bad), /password authentication failed/);
  run(s, 'psql -U postgres', 'Dba#Lab2026');
  assert.equal(s.mode(), 'psql');
  run(s, `${BS}q`, 'Stop-Service postgresql-x64-17');
  assert.match(errs(run(s, 'psql -U postgres -c "select 1"')), /Connection refused \(0x0000274D\/10061\)/);
});

test('Windows CREATE TABLESPACE 需要授權 NETWORK SERVICE', () => {
  const e = newEngine();
  const s = installWindowsTest(e);
  run(s, `New-Item -ItemType Directory D:${BS}PGTablespace${BS}ts_a`);
  run(s, `& "C:${BS}Program Files${BS}PostgreSQL${BS}17${BS}bin${BS}psql.exe" -U postgres`, 'Dba#Lab2026');
  assert.match(errs(run(s, `CREATE TABLESPACE ts_a LOCATION 'D:${BS}PGTablespace${BS}ts_a';`)), /could not set permissions on directory/);
  run(s, `${BS}q`, `icacls D:${BS}PGTablespace${BS}ts_a /grant "NT AUTHORITY${BS}NETWORK SERVICE:(OI)(CI)F"`);
  run(s, `& "C:${BS}Program Files${BS}PostgreSQL${BS}17${BS}bin${BS}psql.exe" -U postgres`, 'Dba#Lab2026');
  assert.match(text(run(s, `CREATE TABLESPACE ts_a LOCATION 'D:${BS}PGTablespace${BS}ts_a';`)), /CREATE TABLESPACE/);
});

test('pg_terminate_backend 中斷 idle in transaction 連線並寫入日誌', () => {
  const e = newEngine();
  const s = e.newSession('UAT-linux');
  run(s, 'sudo -u postgres psql', `${BS}c orderdb`);
  const out = run(s, "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE state = 'idle in transaction';");
  assert.match(text(out), / t\n\(1 row\)/);
  assert.equal(e.server('UAT-linux').connections.filter((c) => c.state === 'idle in transaction').length, 0);
  assert.match(e.server('UAT-linux').logs.at(-1).text, /terminating connection due to administrator command/);
});

test('shell：管線、2>/dev/null、sudo 不套用到重新導向', () => {
  const e = newEngine();
  const s = installLinuxTest(e);
  const out = run(s, 'find / -name pg_hba.conf');
  assert.match(errs(out), /Permission denied/);
  assert.match(text(out), /\/etc\/postgresql\/17\/main\/pg_hba.conf/);
  assert.equal(errs(run(s, 'find / -name pg_hba.conf 2>/dev/null')), '');
  assert.match(text(run(s, 'ps aux | grep checkpointer')), /17\/main: checkpointer/);
  const red = run(s, 'sudo echo "x" >> /etc/postgresql/17/main/pg_hba.conf');
  assert.match(errs(red), /Permission denied/);
  assert.match(sims(red), /sudo tee/);
});

// 模擬世界：6 台伺服器（TEST/UAT/PROD × Linux/Windows）的完整狀態與生命週期。
// 所有狀態皆為 plain object，可直接 JSON 序列化保存。

import { VFS, createFsData } from './fs.js';
import {
  linuxProfile, windowsProfile, linuxPostgresqlConf, windowsPostgresqlConf,
  LINUX_HBA, WINDOWS_HBA, IDENT_TEMPLATE, DEFAULT_PG_MAJOR, pgVersionString,
} from './profiles.js';
import { getParam, parseValue, PARAMS } from './params.js';
import { parseHba, parseIdent, matchHba, identAllows } from './auth.js';
import { fmtPgTs, fmtSystemd, fmtSyslog, deepClone } from './util.js';

export const ENVS = ['TEST', 'UAT', 'PROD'];
export const OSES = ['linux', 'windows'];
export const serverId = (env, os) => `${env}-${os}`;

const HOSTS = {
  'TEST-linux': { hostname: 'pg-test-01', ip: '10.10.1.21' },
  'UAT-linux': { hostname: 'pg-uat-01', ip: '10.10.2.21' },
  'PROD-linux': { hostname: 'pg-prod-01', ip: '10.10.9.21' },
  'TEST-windows': { hostname: 'WIN-PGTEST01', ip: '10.10.1.31' },
  'UAT-windows': { hostname: 'WIN-PGUAT01', ip: '10.10.2.31' },
  'PROD-windows': { hostname: 'WIN-PGPROD01', ip: '10.10.9.31' },
};

export const SIM_PASSWORDS = { windowsPostgres: 'Dba#Lab2026', ap: 'Ap#2026!', report: 'Rpt#2026!' };

export const profileOf = (server) => (server.os === 'linux' ? linuxProfile(server.pgMajor) : windowsProfile(server.pgMajor));
export const vfsOf = (world, server) => new VFS(server.fs, { windows: server.os === 'windows', now: () => world.now });

// ---------------------------------------------------------------- 建立世界

export function createWorld({ now = Date.now() } = {}) {
  const world = { version: 1, now, seq: 0, pidSeq: 1200, events: [], servers: {}, notices: [] };
  for (const env of ENVS) {
    for (const os of OSES) {
      world.servers[serverId(env, os)] = createServer(world, env, os);
    }
  }
  world.notices = [];
  world.events = [];
  return world;
}

function createServer(world, env, os) {
  const id = serverId(env, os);
  const s = {
    id, env, os, ...HOSTS[id],
    pgMajor: DEFAULT_PG_MAJOR,
    installed: false,
    pgdgRepo: false,
    pgCommon: false,
    aptUpdated: false,
    service: { state: 'notinstalled', enabled: false, since: world.now, pid: null, failReason: null },
    fs: createFsData(),
    config: { loaded: {}, startup: {}, sources: {}, hbaText: '', identText: '', errors: [] },
    catalog: null,
    connections: [],
    bgPids: {},
    logs: [],
    journal: [],
    winEvents: [],
    winEventSeq: 4000,
    winPathExtra: '',
    disk: diskProfile(env, os),
    apps: [],
    stats: { xactCommit: 12000, xactRollback: 30, walBytes: 0, ddlCount: 0, cpuHog: 0 },
  };
  buildBaseFs(world, s);
  if (env !== 'TEST') {
    if (os === 'linux') { s.pgdgRepo = true; s.pgCommon = true; s.aptUpdated = true; installLinux(world, s, { quiet: true }); }
    else installWindows(world, s, { superpassword: SIM_PASSWORDS.windowsPostgres, quiet: true });
    seedBusiness(world, s);
  }
  return s;
}

function diskProfile(env, os) {
  const big = env === 'PROD';
  if (os === 'linux') {
    return [
      { dev: '/dev/sda2', fstype: 'ext4', mount: '/', size: 40 * 2 ** 30, base: 9.6 * 2 ** 30 },
      { dev: '/dev/sdb1', fstype: 'xfs', mount: '/var/lib/postgresql', size: (big ? 1024 : 200) * 2 ** 30, base: 0.05 * 2 ** 30 },
    ];
  }
  return [
    { dev: 'C', fstype: 'NTFS', mount: 'C:\\', size: 120 * 2 ** 30, base: 38.2 * 2 ** 30 },
    { dev: 'D', fstype: 'NTFS', mount: 'D:\\', size: (big ? 1024 : 300) * 2 ** 30, base: 0.2 * 2 ** 30 },
  ];
}

// ---------------------------------------------------------------- 檔案系統

function buildBaseFs(world, s) {
  const fs = vfsOf(world, s);
  if (s.os === 'linux') {
    fs.mkdirp('/', 'root', 'root', 0o755);
    for (const d of ['/bin', '/boot', '/dev', '/etc', '/home', '/lib', '/media', '/mnt', '/opt', '/proc', '/run', '/sbin', '/srv', '/sys', '/usr', '/usr/bin', '/usr/lib', '/usr/share', '/usr/local', '/var', '/var/lib', '/var/log', '/var/tmp', '/var/backups']) fs.mkdirp(d);
    fs.put('/tmp', { type: 'dir', owner: 'root', group: 'root', mode: 0o1777 });
    fs.put('/root', { type: 'dir', owner: 'root', group: 'root', mode: 0o700 });
    fs.put('/var/run', { type: 'link', owner: 'root', group: 'root', mode: 0o777, target: '/run' });
    fs.file('/etc/hostname', `${s.hostname}\n`);
    fs.file('/etc/os-release', 'PRETTY_NAME="Ubuntu 24.04.3 LTS"\nNAME="Ubuntu"\nVERSION_ID="24.04"\nVERSION="24.04.3 LTS (Noble Numbat)"\nVERSION_CODENAME=noble\nID=ubuntu\nID_LIKE=debian\nHOME_URL="https://www.ubuntu.com/"\nUBUNTU_CODENAME=noble\n');
    fs.file('/etc/passwd', passwdText(s));
    fs.file('/etc/group', 'root:x:0:\nadm:x:4:syslog,dba\nsudo:x:27:dba\nssl-cert:x:110:postgres\ndba:x:1000:\npostgres:x:113:\n');
    fs.file('/etc/hosts', `127.0.0.1 localhost\n127.0.1.1 ${s.hostname}\n${s.ip} ${s.hostname}\n`);
    fs.file('/etc/fstab', '/dev/sda2  /                    ext4  defaults  0 1\n/dev/sdb1  /var/lib/postgresql  xfs   defaults  0 2\n');
    fs.put('/var/log/syslog', { type: 'file', owner: 'syslog', group: 'adm', mode: 0o640, gen: 'syslog' });
    fs.put('/home/dba', { type: 'dir', owner: 'dba', group: 'dba', mode: 0o750 });
    fs.file('/home/dba/.bashrc', '# ~/.bashrc: executed by bash(1) for non-login shells.\nexport HISTSIZE=1000\nalias ll=\'ls -alF\'\n', 'dba', 'dba', 0o644);
    fs.file('/home/dba/.profile', '# ~/.profile: executed by the command interpreter for login shells.\n', 'dba', 'dba', 0o644);
    fs.file('/home/dba/README-oncall.txt', `${s.env} 環境值班注意事項\n1. 任何變更前先確認 hostname 與環境。\n2. PROD 變更需有變更單與回復計畫。\n3. 重啟服務前先通知 AP 與 NOC。\n`, 'dba', 'dba', 0o644);
    fs.put('/pgdata', { type: 'dir', owner: 'root', group: 'root', mode: 0o755 });
    for (const b of ['ls', 'cat', 'grep', 'ps', 'df', 'du', 'free', 'top', 'ss', 'find', 'chmod', 'chown', 'sudo', 'su', 'systemctl', 'journalctl', 'tail', 'head', 'less', 'mkdir', 'cp', 'mv', 'rm', 'touch', 'env', 'which', 'id', 'whoami', 'hostname', 'uname', 'apt', 'nano', 'vi', 'wc', 'sort', 'echo', 'clear']) {
      fs.file(`/usr/bin/${b}`, '\u0000ELF', 'root', 'root', 0o755, { size: 142312, binary: true });
    }
  } else {
    fs.mkdirp('C:\\', 'BUILTIN\\Administrators', '', 0o777);
    for (const d of ['C:\\Windows', 'C:\\Windows\\System32', 'C:\\Windows\\System32\\drivers\\etc', 'C:\\Program Files', 'C:\\Program Files (x86)', 'C:\\ProgramData', 'C:\\Users', 'C:\\Users\\Administrator', 'C:\\Users\\Administrator\\Desktop', 'C:\\Users\\Administrator\\Documents', 'C:\\Users\\Administrator\\Downloads', 'D:\\', 'D:\\Backup']) fs.mkdirp(d, 'BUILTIN\\Administrators', '', 0o777);
    fs.file('C:\\Windows\\System32\\drivers\\etc\\hosts', `127.0.0.1 localhost\n${s.ip} ${s.hostname}\n`, 'NT AUTHORITY\\SYSTEM', '', 0o777);
    fs.file('C:\\Users\\Administrator\\Desktop\\README-oncall.txt', `${s.env} 環境值班注意事項\r\n1. 任何變更前先確認 hostname 與環境。\r\n2. PROD 變更需有變更單與回復計畫。\r\n3. 重啟服務前先通知 AP 與 NOC。\r\n`, 'BUILTIN\\Administrators', '', 0o777);
    const p = windowsProfile(s.pgMajor);
    fs.file(`C:\\Users\\Administrator\\Downloads\\${p.installer}`, 'MZ', 'BUILTIN\\Administrators', '', 0o777, { size: 368 * 2 ** 20, binary: true });
  }
}

function passwdText(s) {
  let t = 'root:x:0:0:root:/root:/bin/bash\nsyslog:x:102:110::/home/syslog:/usr/sbin/nologin\ndba:x:1000:1000:DBA Account:/home/dba:/bin/bash\n';
  if (s.installed) t += 'postgres:x:113:113:PostgreSQL administrator,,,:/var/lib/postgresql:/bin/bash\n';
  return t;
}

export function linuxUser(server, name) {
  if (name === 'root') return { name: 'root', uid: 0, groups: ['root'], home: '/root' };
  if (name === 'dba') return { name: 'dba', uid: 1000, groups: ['dba', 'adm', 'sudo'], home: '/home/dba' };
  if (name === 'postgres' && server.installed) return { name: 'postgres', uid: 113, groups: ['postgres', 'ssl-cert'], home: '/var/lib/postgresql' };
  return null;
}

// ---------------------------------------------------------------- 安裝

export function installLinux(world, s, { quiet = false } = {}) {
  const p = linuxProfile(s.pgMajor);
  const fs = vfsOf(world, s);
  s.installed = true;
  fs.file('/etc/passwd', passwdText(s));
  fs.put('/var/lib/postgresql', { type: 'dir', owner: 'postgres', group: 'postgres', mode: 0o755 });
  fs.put(`/var/lib/postgresql/${p.major}`, { type: 'dir', owner: 'postgres', group: 'postgres', mode: 0o755 });
  fs.put(p.dataDir, { type: 'dir', owner: 'postgres', group: 'postgres', mode: 0o700 });
  for (const d of ['base', 'base/1', 'base/4', 'base/5', 'global', 'pg_commit_ts', 'pg_dynshmem', 'pg_logical', 'pg_multixact', 'pg_notify', 'pg_replslot', 'pg_serial', 'pg_snapshots', 'pg_stat', 'pg_stat_tmp', 'pg_subtrans', 'pg_tblspc', 'pg_twophase', 'pg_wal', 'pg_wal/archive_status', 'pg_wal/summaries', 'pg_xact']) {
    fs.put(`${p.dataDir}/${d}`, { type: 'dir', owner: 'postgres', group: 'postgres', mode: 0o700 });
  }
  fs.file(`${p.dataDir}/PG_VERSION`, `${p.major}\n`, 'postgres', 'postgres', 0o600);
  fs.file(`${p.dataDir}/pg_wal/000000010000000000000001`, '', 'postgres', 'postgres', 0o600, { size: 16 * 2 ** 20, binary: true });
  fs.file(`${p.dataDir}/postgresql.auto.conf`, '# Do not edit this file manually!\n# It will be overwritten by the ALTER SYSTEM command.\n', 'postgres', 'postgres', 0o600);
  fs.put('/etc/postgresql', { type: 'dir', owner: 'postgres', group: 'postgres', mode: 0o755 });
  fs.put(`/etc/postgresql/${p.major}`, { type: 'dir', owner: 'postgres', group: 'postgres', mode: 0o755 });
  fs.put(p.confDir, { type: 'dir', owner: 'postgres', group: 'postgres', mode: 0o755 });
  fs.put(`${p.confDir}/conf.d`, { type: 'dir', owner: 'postgres', group: 'postgres', mode: 0o755 });
  fs.file(`${p.confDir}/postgresql.conf`, linuxPostgresqlConf(p), 'postgres', 'postgres', 0o644);
  fs.file(`${p.confDir}/pg_hba.conf`, LINUX_HBA, 'postgres', 'postgres', 0o640);
  fs.file(`${p.confDir}/pg_ident.conf`, IDENT_TEMPLATE, 'postgres', 'postgres', 0o640);
  fs.file(`${p.confDir}/pg_ctl.conf`, "# Automatic pg_ctl configuration\npg_ctl_options = ''\n", 'postgres', 'postgres', 0o644);
  fs.file(`${p.confDir}/start.conf`, '# Automatic startup configuration\n#   auto: automatically start the cluster\n#   manual: manual startup with pg_ctlcluster/postgresql@.service only\n#   disabled: refuse to start cluster\nauto\n', 'postgres', 'postgres', 0o644);
  fs.file(`${p.confDir}/environment`, '# environment variables for postgres processes\n', 'postgres', 'postgres', 0o644);
  fs.put('/var/log/postgresql', { type: 'dir', owner: 'root', group: 'postgres', mode: 0o1775 });
  fs.put(p.logFile, { type: 'file', owner: 'postgres', group: 'adm', mode: 0o640, gen: 'pglog' });
  fs.put('/run/postgresql', { type: 'dir', owner: 'postgres', group: 'postgres', mode: 0o2775 });
  fs.mkdirp(p.binDir);
  for (const b of ['postgres', 'pg_ctl', 'psql', 'initdb', 'pg_dump', 'pg_dumpall', 'pg_restore', 'pg_basebackup', 'pg_upgrade', 'pg_rewind', 'pg_controldata', 'pg_isready', 'pg_waldump', 'vacuumdb', 'reindexdb', 'createdb', 'createuser']) {
    fs.file(`${p.binDir}/${b}`, '\u0000ELF', 'root', 'root', 0o755, { size: 98400, binary: true });
  }
  for (const b of ['psql', 'pg_lsclusters', 'pg_ctlcluster', 'pg_createcluster', 'pg_dropcluster', 'pg_dump', 'pg_dumpall', 'pg_restore', 'pg_basebackup', 'pg_isready', 'createdb', 'createuser', 'vacuumdb', 'reindexdb']) {
    fs.file(`/usr/bin/${b}`, '#!/usr/bin/perl\n# postgresql-common wrapper\n', 'root', 'root', 0o755);
  }
  s.catalog = freshCatalog('C.UTF-8');
  s.service.enabled = true;
  log(world, s, 'LOG:  database system was shut down at ' + fmtPgTs(world.now - 1000));
  startService(world, s, { quiet, via: 'install' });
}

export function installWindows(world, s, { superpassword, port = 5432, quiet = false } = {}) {
  const p = windowsProfile(s.pgMajor);
  const fs = vfsOf(world, s);
  s.installed = true;
  const own = 'BUILTIN\\Administrators';
  fs.mkdirp(p.baseDir, own, '', 0o777);
  for (const d of ['bin', 'data', 'doc', 'include', 'installer', 'lib', 'pgAdmin 4', 'scripts', 'share', 'StackBuilder']) fs.mkdirp(`${p.baseDir}\\${d}`, own, '', 0o777);
  for (const b of ['postgres.exe', 'pg_ctl.exe', 'psql.exe', 'initdb.exe', 'pg_dump.exe', 'pg_dumpall.exe', 'pg_restore.exe', 'pg_basebackup.exe', 'pg_upgrade.exe', 'pg_rewind.exe', 'pg_controldata.exe', 'pg_isready.exe', 'vacuumdb.exe', 'reindexdb.exe', 'createdb.exe', 'createuser.exe', 'libpq.dll']) {
    fs.file(`${p.binDir}\\${b}`, 'MZ', own, '', 0o777, { size: 160000, binary: true });
  }
  fs.file(`${p.baseDir}\\pgAdmin 4\\runtime\\pgAdmin4.exe`, 'MZ', own, '', 0o777, { size: 4200000, binary: true });
  const dd = p.dataDir;
  for (const d of ['base', 'global', 'log', 'pg_commit_ts', 'pg_dynshmem', 'pg_logical', 'pg_multixact', 'pg_notify', 'pg_replslot', 'pg_serial', 'pg_snapshots', 'pg_stat', 'pg_stat_tmp', 'pg_subtrans', 'pg_tblspc', 'pg_twophase', 'pg_wal', 'pg_xact']) fs.mkdirp(`${dd}\\${d}`, 'NT AUTHORITY\\NETWORK SERVICE', '', 0o700);
  fs.file(`${dd}\\PG_VERSION`, `${p.major}\n`, 'NT AUTHORITY\\NETWORK SERVICE', '', 0o600);
  fs.file(`${dd}\\pg_wal\\000000010000000000000001`, '', 'NT AUTHORITY\\NETWORK SERVICE', '', 0o600, { size: 16 * 2 ** 20, binary: true });
  fs.file(`${dd}\\postgresql.conf`, windowsPostgresqlConf(p).replace('port = 5432', `port = ${port}`), 'NT AUTHORITY\\NETWORK SERVICE', '', 0o600);
  fs.file(`${dd}\\pg_hba.conf`, WINDOWS_HBA, 'NT AUTHORITY\\NETWORK SERVICE', '', 0o600);
  fs.file(`${dd}\\pg_ident.conf`, IDENT_TEMPLATE, 'NT AUTHORITY\\NETWORK SERVICE', '', 0o600);
  fs.file(`${dd}\\postgresql.auto.conf`, '# Do not edit this file manually!\n# It will be overwritten by the ALTER SYSTEM command.\n', 'NT AUTHORITY\\NETWORK SERVICE', '', 0o600);
  s.catalog = freshCatalog('English_United States.1252');
  s.catalog.roles.postgres.password = superpassword;
  s.service.enabled = true;
  startService(world, s, { quiet, via: 'install' });
}

// ---------------------------------------------------------------- Catalog

export const ROLE_ATTR_DEFAULT = { super: false, inherit: true, createrole: false, createdb: false, login: false, replication: false, bypassrls: false, connlimit: -1, password: null, memberOf: [], validUntil: null };

const PREDEFINED_ROLES = [
  ['pg_database_owner', 6171], ['pg_read_all_data', 6181], ['pg_write_all_data', 6182], ['pg_monitor', 3373],
  ['pg_read_all_settings', 3374], ['pg_read_all_stats', 3375], ['pg_stat_scan_tables', 3377], ['pg_read_server_files', 4569],
  ['pg_write_server_files', 4570], ['pg_execute_server_program', 4571], ['pg_signal_backend', 4200], ['pg_checkpoint', 4544],
  ['pg_maintain', 6337], ['pg_use_reserved_connections', 4550], ['pg_create_subscription', 6304],
];

export function freshCatalog(locale) {
  const roles = {
    postgres: { ...ROLE_ATTR_DEFAULT, oid: 10, super: true, createrole: true, createdb: true, login: true, replication: true, bypassrls: true, memberOf: [] },
  };
  for (const [name, oid] of PREDEFINED_ROLES) roles[name] = { ...ROLE_ATTR_DEFAULT, oid, memberOf: name === 'pg_monitor' ? [] : [] };
  roles.pg_monitor.memberOf = ['pg_read_all_settings', 'pg_read_all_stats', 'pg_stat_scan_tables'];
  const db = (oid, extra = {}) => ({
    oid, owner: 'postgres', encoding: 'UTF8', locale, tablespace: 'pg_default', connlimit: -1, allowConn: true, isTemplate: false, acl: null,
    schemas: { public: { oid: 2200, owner: 'pg_database_owner', acl: null, tables: {} } },
    baseBytes: 7553 * 1024, ...extra,
  });
  return {
    nextOid: 16384,
    databases: {
      postgres: db(5),
      template1: db(1, { isTemplate: true, acl: { PUBLIC: ['c'], postgres: ['C', 'T', 'c'] } }),
      template0: db(4, { isTemplate: true, allowConn: false, acl: { PUBLIC: ['c'], postgres: ['C', 'T', 'c'] } }),
    },
    roles,
    tablespaces: {
      pg_default: { oid: 1663, owner: 'postgres', location: '', acl: null },
      pg_global: { oid: 1664, owner: 'postgres', location: '', acl: null },
    },
  };
}

function seedTable(name, cols, rowCount, heapBytes, indexBytes, sample, extra = {}) {
  return { name, owner: 'postgres', columns: cols, rows: [], sample, rowCount, heapBytes, indexBytes, tablespace: null, acl: null, indexes: [`${name}_pkey`], deadTuples: Math.round(rowCount * 0.02), ...extra };
}

/** UAT / PROD 既有業務資料、帳號、AP 連線 */
function seedBusiness(world, s) {
  const k = s.env === 'PROD' ? 1 : 0.3;
  const c = s.catalog;
  const orderdb = {
    ...deepClone(c.databases.postgres), oid: c.nextOid++, owner: 'postgres', acl: null,
  };
  orderdb.schemas.public.tables = {
    orders: seedTable('orders', [
      { name: 'order_id', type: 'bigint', notnull: true }, { name: 'customer_id', type: 'bigint', notnull: true },
      { name: 'order_date', type: 'timestamp with time zone', notnull: true }, { name: 'status', type: 'text' }, { name: 'amount', type: 'numeric(12,2)' },
    ], Math.round(12500000 * k), Math.round(1.62 * 2 ** 30 * k), Math.round(540 * 2 ** 20 * k), [
      [10000001, 50321, '2026-11-30 21:14:05+08', 'PAID', 1280.0], [10000002, 18820, '2026-11-30 21:15:44+08', 'NEW', 560.5],
      [10000003, 77102, '2026-11-30 21:16:02+08', 'SHIPPED', 3299.0], [10000004, 50321, '2026-11-30 21:20:19+08', 'CANCELLED', 120.0],
    ]),
    order_items: seedTable('order_items', [
      { name: 'item_id', type: 'bigint', notnull: true }, { name: 'order_id', type: 'bigint', notnull: true },
      { name: 'product_id', type: 'integer', notnull: true }, { name: 'qty', type: 'integer' }, { name: 'price', type: 'numeric(12,2)' },
    ], Math.round(38000000 * k), Math.round(3.2 * 2 ** 30 * k), Math.round(1.1 * 2 ** 30 * k), [
      [1, 10000001, 301, 2, 640.0], [2, 10000002, 118, 1, 560.5], [3, 10000003, 9, 3, 1099.67],
    ]),
    customers: seedTable('customers', [
      { name: 'customer_id', type: 'bigint', notnull: true }, { name: 'name', type: 'text' }, { name: 'tier', type: 'text' }, { name: 'created_at', type: 'timestamp with time zone' },
    ], Math.round(820000 * k), Math.round(180 * 2 ** 20 * k), Math.round(45 * 2 ** 20 * k), [
      [18820, '測試客戶 A', 'GOLD', '2023-04-02 10:00:00+08'], [50321, '測試客戶 B', 'NORMAL', '2024-08-15 15:30:00+08'],
    ]),
    products: seedTable('products', [
      { name: 'product_id', type: 'integer', notnull: true }, { name: 'sku', type: 'text' }, { name: 'name', type: 'text' }, { name: 'price', type: 'numeric(12,2)' },
    ], 12000, 2 * 2 ** 20, 600 * 1024, [[9, 'SKU-0009', '機械鍵盤', 1099.67], [118, 'SKU-0118', '無線滑鼠', 560.5]]),
  };
  c.databases.orderdb = orderdb;
  c.roles.ap_user = { ...ROLE_ATTR_DEFAULT, oid: c.nextOid++, login: true, password: SIM_PASSWORDS.ap };
  c.roles.report_user = { ...ROLE_ATTR_DEFAULT, oid: c.nextOid++, login: true, password: SIM_PASSWORDS.report };
  for (const t of Object.values(orderdb.schemas.public.tables)) {
    t.acl = { postgres: ['a', 'r', 'w', 'd', 'D', 'x', 't', 'm'], ap_user: ['a', 'r', 'w', 'd'], report_user: ['r'] };
  }
  // 開放遠端連線
  const fs = vfsOf(world, s);
  const p = profileOf(s);
  const confPath = s.os === 'linux' ? `${p.confDir}/postgresql.conf` : `${p.dataDir}\\postgresql.conf`;
  const hbaPath = s.os === 'linux' ? `${p.confDir}/pg_hba.conf` : `${p.dataDir}\\pg_hba.conf`;
  const conf = fs.get(confPath);
  conf.content = conf.content.replace("#listen_addresses = 'localhost'", "listen_addresses = '*'");
  if (s.env === 'PROD') conf.content = conf.content.replace('max_connections = 100', 'max_connections = 300').replace('shared_buffers = 128MB', 'shared_buffers = 8GB');
  else conf.content = conf.content.replace('shared_buffers = 128MB', 'shared_buffers = 2GB');
  fs.get(hbaPath).content += `\n# 業務系統（變更單 CHG-2025-0412）\nhost    orderdb         ap_user         10.10.20.0/24           scram-sha-256\nhost    orderdb         report_user     10.10.30.0/24           scram-sha-256\n`;
  s.apps = [
    { name: 'order-api', user: 'ap_user', db: 'orderdb', ip: '10.10.20.15', password: SIM_PASSWORDS.ap, pool: s.env === 'PROD' ? 40 : 10, active: s.env === 'PROD' ? 3 : 1, enabled: true, status: null },
    { name: 'report-tool', user: 'report_user', db: 'orderdb', ip: '10.10.30.8', password: SIM_PASSWORDS.report, pool: 2, active: 0, idleInTx: 1, enabled: true, status: null },
  ];
  // 重新啟動讓 listen_addresses 生效（安裝時已啟動）
  stopService(world, s, { quiet: true });
  startService(world, s, { quiet: true });
}

// ---------------------------------------------------------------- 設定檔

export function confPaths(s) {
  const p = profileOf(s);
  if (s.os === 'linux') {
    return { conf: `${p.confDir}/postgresql.conf`, hba: `${p.confDir}/pg_hba.conf`, ident: `${p.confDir}/pg_ident.conf`, auto: `${p.dataDir}/postgresql.auto.conf`, confD: `${p.confDir}/conf.d`, dataDir: p.dataDir };
  }
  return { conf: `${p.dataDir}\\postgresql.conf`, hba: `${p.dataDir}\\pg_hba.conf`, ident: `${p.dataDir}\\pg_ident.conf`, auto: `${p.dataDir}\\postgresql.auto.conf`, confD: null, dataDir: p.dataDir };
}

function parseConfText(text, file) {
  const entries = [];
  const errors = [];
  String(text ?? '').split('\n').forEach((raw, i) => {
    let line = raw;
    // 移除不在引號內的註解
    let inQ = false;
    let cut = line.length;
    for (let j = 0; j < line.length; j++) {
      if (line[j] === "'") inQ = !inQ;
      if (line[j] === '#' && !inQ) { cut = j; break; }
    }
    line = line.slice(0, cut).trim();
    if (!line) return;
    const m = line.match(/^([A-Za-z_][A-Za-z0-9_.]*)\s*(?:=\s*|\s+)(.*)$/);
    if (!m) { errors.push({ file, line: i + 1, msg: `syntax error in file "${file}" line ${i + 1}, near token "${line.split(/\s+/)[0]}"` }); return; }
    let val = m[2].trim();
    if (/^'.*'$/.test(val)) val = val.slice(1, -1).replace(/''/g, "'");
    if (val === '' && !/''/.test(m[2])) { errors.push({ file, line: i + 1, msg: `syntax error in file "${file}" line ${i + 1}, near end of line` }); return; }
    entries.push({ name: m[1], value: val, file, line: i + 1 });
  });
  return { entries, errors };
}

/** 讀取所有設定檔 → { values, errors, fileSettings } */
export function readConfig(world, s) {
  const fs = vfsOf(world, s);
  const paths = confPaths(s);
  const all = [];
  const errors = [];
  const confNode = fs.get(paths.conf);
  if (!confNode) {
    errors.push({ file: paths.conf, line: 0, msg: `could not open configuration file "${paths.conf}": No such file or directory`, fatal: true });
    return { values: {}, errors, fileSettings: [] };
  }
  const main = parseConfText(confNode.content, paths.conf);
  errors.push(...main.errors);
  for (const e of main.entries) {
    if (e.name === 'include_dir' && paths.confD) {
      for (const f of fs.list(paths.confD).filter((n) => n.type === 'file' && n.path.endsWith('.conf'))) {
        const sub = parseConfText(f.content, f.path);
        all.push(...sub.entries);
        errors.push(...sub.errors);
      }
      continue;
    }
    if (e.name === 'include' || e.name === 'include_if_exists') continue;
    all.push(e);
  }
  const autoNode = fs.get(paths.auto);
  if (autoNode) {
    const a = parseConfText(autoNode.content, paths.auto);
    all.push(...a.entries);
    errors.push(...a.errors);
  }
  const values = {};
  const fileSettings = [];
  all.forEach((e, idx) => {
    const p = getParam(e.name);
    const row = { sourcefile: e.file, sourceline: e.line, seqno: idx + 1, name: e.name.toLowerCase(), setting: e.value, applied: false, error: null };
    if (!p) {
      // 未知參數（lc_*, default_text_search_config 等本模擬器未收錄者視為合法）
      if (/^(lc_|default_text_search_config|datestyle|timezone)/i.test(e.name)) { row.applied = true; fileSettings.push(row); return; }
      row.error = 'unrecognized configuration parameter';
      errors.push({ file: e.file, line: e.line, msg: `unrecognized configuration parameter "${e.name}" in file "${e.file}" line ${e.line}` });
      fileSettings.push(row);
      return;
    }
    if (p.context === 'internal') {
      row.error = 'parameter cannot be changed';
      errors.push({ file: e.file, line: e.line, msg: `parameter "${p.name}" cannot be changed` });
      fileSettings.push(row);
      return;
    }
    const pv = parseValue(p, e.value);
    if (pv.error) {
      row.error = 'setting could not be applied';
      errors.push({ file: e.file, line: e.line, msg: `${pv.error}${pv.hint ? '\nHINT:  ' + pv.hint : ''}` });
      fileSettings.push(row);
      return;
    }
    // 後面出現者覆蓋前者
    for (const r of fileSettings) if (r.name === row.name) r.applied = false;
    values[p.name.toLowerCase()] = { value: pv.value, file: e.file, line: e.line };
    row.applied = true;
    fileSettings.push(row);
  });
  return { values, errors, fileSettings };
}

function osDefaults(s) {
  const p = profileOf(s);
  const d = {
    server_version: pgVersionString(s.pgMajor),
    server_version_num: 170006,
    data_directory: p.dataDir,
    config_file: confPaths(s).conf,
    hba_file: confPaths(s).hba,
    ident_file: confPaths(s).ident,
    timezone: 'Asia/Taipei',
    log_timezone: 'Asia/Taipei',
  };
  if (s.os === 'windows') { d.dynamic_shared_memory_type = 'windows'; d.unix_socket_directories = ''; }
  return d;
}

/** 目前生效值（不含 session SET） */
export function effective(s, name) {
  const p = getParam(name);
  if (!p) return undefined;
  const key = p.name.toLowerCase();
  const od = osDefaults(s);
  if (p.context === 'internal') return od[key] ?? p.boot;
  if (['data_directory', 'config_file', 'hba_file', 'ident_file'].includes(key)) return s.config.loaded[key]?.value ?? od[key];
  const src = p.context === 'postmaster' ? s.config.startup : s.config.loaded;
  return src[key]?.value ?? od[key] ?? p.boot;
}

export function settingSource(s, name) {
  const p = getParam(name);
  const key = p.name.toLowerCase();
  const src = p.context === 'postmaster' ? s.config.startup : s.config.loaded;
  if (src[key]) return { source: 'configuration file', file: src[key].file, line: src[key].line };
  if (key in osDefaults(s)) return { source: p.context === 'internal' ? 'default' : 'override' };
  return { source: 'default' };
}

export function pendingRestart(s, name) {
  const p = getParam(name);
  if (!p || p.context !== 'postmaster') return false;
  const key = p.name.toLowerCase();
  const fileVal = s.config.loaded[key]?.value;
  const startVal = s.config.startup[key]?.value;
  return fileVal !== startVal;
}

export function hbaRules(s) { return parseHba(s.config.hbaText); }
export function identEntries(s) { return parseIdent(s.config.identText); }

// ---------------------------------------------------------------- 日誌

export function log(world, s, text, pid = null) {
  const prefix = s.os === 'linux' ? `${fmtPgTs(world.now)} [${pid ?? s.service.pid ?? 0}] ` : `${fmtPgTs(world.now)} [${pid ?? s.service.pid ?? 0}] `;
  for (const line of text.split('\n')) s.logs.push({ t: world.now, text: prefix + line });
  if (s.logs.length > 1500) s.logs.splice(0, s.logs.length - 1500);
}

function journal(world, s, unit, text) {
  s.journal.push({ t: world.now, unit, text: `${fmtSyslog(world.now)} ${s.hostname} ${text}` });
  if (s.journal.length > 500) s.journal.splice(0, s.journal.length - 500);
}

function winEvent(world, s, { log: lg = 'System', source = 'Service Control Manager', eventId = 7036, entryType = 'Information', message }) {
  s.winEvents.push({ t: world.now, index: ++s.winEventSeq, log: lg, source, eventId, entryType, message });
  if (s.winEvents.length > 500) s.winEvents.splice(0, s.winEvents.length - 500);
}

export function emit(world, s, type, data = {}) {
  const ev = { seq: ++world.seq, t: world.now, type, server: s ? s.id : null, env: s?.env, os: s?.os, ...data };
  world.events.push(ev);
  if (world.events.length > 4000) world.events.splice(0, world.events.length - 4000);
  return ev;
}

export function notice(world, n) {
  world.notices.push({ id: ++world.seq, t: world.now, ...n });
  if (world.notices.length > 200) world.notices.splice(0, world.notices.length - 200);
}

// ---------------------------------------------------------------- 服務控制

const nextPid = (world) => (world.pidSeq += 1 + (world.pidSeq % 7));

export function startService(world, s, { quiet = false, via = 'service' } = {}) {
  if (!s.installed) return { ok: false, error: 'not installed' };
  if (s.service.state === 'running') return { ok: true, already: true };
  const p = profileOf(s);
  const fs = vfsOf(world, s);
  const pid = nextPid(world);
  s.service.pid = pid;
  const cfg = readConfig(world, s);
  const hbaNode = fs.get(confPaths(s).hba);
  const hbaParsed = parseHba(hbaNode?.content ?? '');
  const hbaErr = hbaParsed.find((r) => r.error);
  const fail = (msgs, reason) => {
    for (const m of msgs) log(world, s, m, pid);
    s.service.state = 'failed';
    s.service.failReason = reason;
    s.service.since = world.now;
    s.service.pid = null;
    if (s.os === 'linux') {
      journal(world, s, p.serviceUnit, `postgresql@${p.major}-main[${pid}]: Error: /usr/lib/postgresql/${p.major}/bin/pg_ctl /usr/lib/postgresql/${p.major}/bin/pg_ctl start -D ${p.dataDir} -l ${p.logFile} -s -o  -c config_file="${p.confDir}/postgresql.conf"  exited with status 1:`);
      journal(world, s, p.serviceUnit, `systemd[1]: ${p.serviceUnit}.service: Can't open PID file "/run/postgresql/${p.major}-main.pid" (yet?) after start: No such file or directory`);
      journal(world, s, p.serviceUnit, `systemd[1]: ${p.serviceUnit}.service: Failed with result 'protocol'.`);
      journal(world, s, p.serviceUnit, `systemd[1]: Failed to start ${p.serviceUnit}.service - PostgreSQL Cluster ${p.major}-main.`);
    } else {
      winEvent(world, s, { eventId: 7024, entryType: 'Error', message: `The ${p.displayName} service terminated with the following service-specific error: \r\nIncorrect function.` });
      winEvent(world, s, { log: 'Application', source: 'PostgreSQL', eventId: 0, entryType: 'Error', message: `pg_ctl: could not start server\r\nExamine the log output.` });
    }
    emit(world, s, 'service.failed', { reason });
    if (!quiet) notice(world, { npc: 'noc', level: 'critical', server: s.id, text: `${s.hostname} PostgreSQL 服務啟動失敗！` });
    return { ok: false, error: reason };
  };
  const fatalCfg = cfg.errors.filter((e) => e.fatal);
  if (fatalCfg.length) return fail([`FATAL:  ${fatalCfg[0].msg}`], 'config_missing');
  if (cfg.errors.length) {
    const msgs = cfg.errors.map((e) => `LOG:  ${e.msg}`);
    msgs.push(`FATAL:  configuration file "${cfg.errors[0].file}" contains errors`);
    return fail(msgs, 'config_error');
  }
  if (hbaErr) {
    return fail([`LOG:  ${hbaErr.error}`, `CONTEXT:  line ${hbaErr.line_number} of configuration file "${confPaths(s).hba}"`, 'FATAL:  could not load pg_hba.conf'], 'hba_error');
  }
  const port = cfg.values.port?.value ?? 5432;
  const other = Object.values(world.servers).find((o) => o !== s && false);
  void other;
  s.config.loaded = cfg.values;
  s.config.startup = deepClone(cfg.values);
  s.config.hbaText = hbaNode?.content ?? '';
  s.config.identText = fs.get(confPaths(s).ident)?.content ?? '';
  s.config.fileSettings = cfg.fileSettings;
  s.service.state = 'running';
  s.service.since = world.now;
  s.service.failReason = null;
  s.bgPids = {};
  for (const t of ['checkpointer', 'background writer', 'walwriter', 'autovacuum launcher', 'logical replication launcher']) s.bgPids[t] = nextPid(world);
  const listen = String(effective(s, 'listen_addresses'));
  log(world, s, `LOG:  starting ${p.versionString}`, pid);
  if (listen === '*' || listen.includes('0.0.0.0')) {
    log(world, s, `LOG:  listening on IPv4 address "0.0.0.0", port ${port}`, pid);
    log(world, s, `LOG:  listening on IPv6 address "::", port ${port}`, pid);
  } else {
    log(world, s, `LOG:  listening on IPv6 address "::1", port ${port}`, pid);
    log(world, s, `LOG:  listening on IPv4 address "127.0.0.1", port ${port}`, pid);
  }
  if (s.os === 'linux') log(world, s, `LOG:  listening on Unix socket "/var/run/postgresql/.s.PGSQL.${port}"`, pid);
  log(world, s, `LOG:  database system was shut down at ${fmtPgTs(world.now - 2000)}`, nextPid(world));
  log(world, s, 'LOG:  database system is ready to accept connections', pid);
  if (s.os === 'linux') {
    fs.file(`${p.dataDir}/postmaster.pid`, `${pid}\n${p.dataDir}\n${Math.floor(world.now / 1000)}\n${port}\n/var/run/postgresql\nlocalhost\n  5432001  1048576\nready   \n`, 'postgres', 'postgres', 0o600);
    fs.put(`/run/postgresql/.s.PGSQL.${port}`, { type: 'socket', owner: 'postgres', group: 'postgres', mode: 0o777 });
    fs.file(`/run/postgresql/.s.PGSQL.${port}.lock`, `${pid}\n`, 'postgres', 'postgres', 0o600);
    fs.file(`/run/postgresql/${p.major}-main.pid`, `${pid}\n`, 'postgres', 'postgres', 0o644);
    journal(world, s, p.serviceUnit, `systemd[1]: Starting ${p.serviceUnit}.service - PostgreSQL Cluster ${p.major}-main...`);
    journal(world, s, p.serviceUnit, `systemd[1]: Started ${p.serviceUnit}.service - PostgreSQL Cluster ${p.major}-main.`);
  } else {
    fs.file(`${p.dataDir}\\postmaster.pid`, `${pid}\n${p.dataDir}\n${Math.floor(world.now / 1000)}\n${port}\n\n*\n  5432001  1048576\nready   \n`, 'NT AUTHORITY\\NETWORK SERVICE', '', 0o600);
    const d = new Date(world.now + 8 * 3600000);
    const name = `postgresql-${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}_${String(d.getUTCHours()).padStart(2, '0')}${String(d.getUTCMinutes()).padStart(2, '0')}${String(d.getUTCSeconds()).padStart(2, '0')}.log`;
    // 這次啟動前的 log 行數（含本次啟動訊息之前）
    const startIdx = Math.max(0, s.logs.length - 7);
    fs.put(`${p.logDir}\\${name}`, { type: 'file', owner: 'NT AUTHORITY\\NETWORK SERVICE', group: '', mode: 0o600, gen: 'pglog', logFrom: startIdx });
    winEvent(world, s, { message: `The ${p.displayName} service entered the running state.` });
  }
  emit(world, s, 'service.started', { via });
  syncApps(world, s);
  return { ok: true };
}

export function stopService(world, s, { quiet = false, mode = 'fast' } = {}) {
  if (s.service.state !== 'running') {
    if (s.service.state === 'failed') { s.service.state = 'stopped'; }
    return { ok: true, already: true };
  }
  const p = profileOf(s);
  const fs = vfsOf(world, s);
  const pid = s.service.pid;
  log(world, s, `LOG:  received ${mode} shutdown request`, pid);
  log(world, s, 'LOG:  aborting any active transactions', pid);
  for (const c of s.connections) log(world, s, 'FATAL:  terminating connection due to administrator command', c.pid);
  log(world, s, `LOG:  background worker "logical replication launcher" (PID ${s.bgPids['logical replication launcher']}) exited with exit code 1`, pid);
  log(world, s, 'LOG:  shutting down', s.bgPids.checkpointer);
  log(world, s, 'LOG:  checkpoint starting: shutdown immediate', s.bgPids.checkpointer);
  log(world, s, 'LOG:  checkpoint complete: wrote 3 buffers (0.0%); 0 WAL file(s) added, 0 removed, 0 recycled; write=0.002 s, sync=0.001 s, total=0.012 s; sync files=2, longest=0.001 s, average=0.001 s; distance=0 kB, estimate=0 kB; lsn=0/1A2B3C8, redo lsn=0/1A2B3C8', s.bgPids.checkpointer);
  log(world, s, 'LOG:  database system is shut down', pid);
  const killed = s.connections.filter((c) => c.player).map((c) => c.pid);
  s.connections = [];
  s.terminatedPids = [...(s.terminatedPids || []), ...killed].slice(-50);
  s.service.state = 'stopped';
  s.service.since = world.now;
  s.service.pid = null;
  s.bgPids = {};
  if (s.os === 'linux') {
    fs.remove(`${p.dataDir}/postmaster.pid`);
    fs.remove(`/run/postgresql/.s.PGSQL.5432`);
    fs.remove(`/run/postgresql/.s.PGSQL.5432.lock`);
    fs.remove(`/run/postgresql/${p.major}-main.pid`);
    journal(world, s, p.serviceUnit, `systemd[1]: Stopping ${p.serviceUnit}.service - PostgreSQL Cluster ${p.major}-main...`);
    journal(world, s, p.serviceUnit, `systemd[1]: ${p.serviceUnit}.service: Deactivated successfully.`);
    journal(world, s, p.serviceUnit, `systemd[1]: Stopped ${p.serviceUnit}.service - PostgreSQL Cluster ${p.major}-main.`);
  } else {
    fs.remove(`${p.dataDir}\\postmaster.pid`);
    winEvent(world, s, { message: `The ${p.displayName} service entered the stopped state.` });
  }
  emit(world, s, 'service.stopped', { mode });
  updateAppStatus(world, s, quiet);
  return { ok: true };
}

export function restartService(world, s, opts = {}) {
  stopService(world, s, opts);
  const r = startService(world, s, opts);
  emit(world, s, 'service.restarted', { ok: r.ok });
  return r;
}

/** SIGHUP：重新讀取 postgresql.conf / pg_hba.conf / pg_ident.conf */
export function reloadConfig(world, s) {
  if (s.service.state !== 'running') return { ok: false, error: 'not running' };
  const fs = vfsOf(world, s);
  const pid = s.service.pid;
  log(world, s, 'LOG:  received SIGHUP, reloading configuration files', pid);
  const cfg = readConfig(world, s);
  const changed = [];
  const needRestart = [];
  for (const e of cfg.errors) log(world, s, `LOG:  ${e.msg}`, pid);
  for (const key of new Set([...Object.keys(cfg.values), ...Object.keys(s.config.loaded)])) {
    const p = PARAMS[key];
    if (!p) continue;
    const newV = cfg.values[key]?.value;
    const oldV = s.config.loaded[key]?.value;
    if (newV === oldV) continue;
    if (p.context === 'postmaster') {
      const startV = s.config.startup[key]?.value;
      if (newV !== startV) { needRestart.push(p.name); log(world, s, `LOG:  parameter "${p.name}" cannot be changed without restarting the server`, pid); }
    } else {
      changed.push(p.name);
      const shown = newV === undefined ? p.boot : newV;
      log(world, s, `LOG:  parameter "${p.name}" changed to "${shown}"`, pid);
    }
  }
  if (cfg.errors.length) log(world, s, `LOG:  configuration file "${cfg.errors[0].file}" contains errors; unaffected changes were applied`, pid);
  s.config.loaded = cfg.values;
  s.config.fileSettings = cfg.fileSettings;
  const hbaText = fs.get(confPaths(s).hba)?.content ?? '';
  const hbaParsed = parseHba(hbaText);
  const hbaErr = hbaParsed.find((r) => r.error);
  let hbaReloaded = false;
  if (hbaErr) {
    log(world, s, `LOG:  ${hbaErr.error}\nCONTEXT:  line ${hbaErr.line_number} of configuration file "${confPaths(s).hba}"\nLOG:  pg_hba.conf was not reloaded`, pid);
  } else {
    hbaReloaded = hbaText !== s.config.hbaText;
    s.config.hbaText = hbaText;
  }
  const identText = fs.get(confPaths(s).ident)?.content ?? '';
  const identErr = parseIdent(identText).find((e) => e.error);
  if (identErr) log(world, s, `LOG:  ${identErr.error}\nLOG:  pg_ident.conf was not reloaded`, pid);
  else s.config.identText = identText;
  emit(world, s, 'config.reloaded', { changed, needRestart, hbaReloaded, hbaError: !!hbaErr, errors: cfg.errors.length });
  syncApps(world, s);
  return { ok: true, changed, needRestart, hbaError: hbaErr?.error };
}

// ---------------------------------------------------------------- 連線與認證

export function isMember(catalog, user, role) {
  if (user === role) return true;
  const seen = new Set();
  const stack = [user];
  while (stack.length) {
    const r = catalog.roles[stack.pop()];
    if (!r) continue;
    for (const m of r.memberOf || []) {
      if (m === role) return true;
      if (!seen.has(m)) { seen.add(m); stack.push(m); }
    }
  }
  return false;
}

function listens(s, addr) {
  const la = String(effective(s, 'listen_addresses')).split(',').map((x) => x.trim());
  if (la.includes('*') || la.includes('0.0.0.0') && !addr.includes(':')) return true;
  if (addr === '127.0.0.1') return la.includes('localhost') || la.includes('127.0.0.1');
  if (addr === '::1') return la.includes('localhost') || la.includes('::1');
  return la.includes(addr);
}

/**
 * 建立連線前的完整檢查流程。
 * req: { type:'local'|'host', addr, user, db, osUser, password (undefined=尚未輸入), app, port }
 * 回傳 { ok, needPassword, error, detail, method }
 */
export function authenticate(world, s, req) {
  const port = Number(effective(s, 'port'));
  if (s.service.state !== 'running') return { ok: false, error: 'server_down' };
  if (req.port && Number(req.port) !== port) return { ok: false, error: 'server_down' };
  if (req.type === 'host' && !listens(s, req.addr)) return { ok: false, error: 'refused' };
  const cat = s.catalog;
  const rules = hbaRules(s);
  const rule = matchHba(rules, { ...req, isMember: (u, r) => isMember(cat, u, r) }, [s.ip, '127.0.0.1', '::1']);
  const hostDesc = req.type === 'local' ? '[local]' : req.addr;
  if (!rule) {
    return { ok: false, error: 'fatal', message: `no pg_hba.conf entry for host "${hostDesc}", user "${req.user}", database "${req.db}", ${req.ssl ? 'SSL encryption' : 'no encryption'}` };
  }
  const role = cat.roles[req.user];
  const method = rule.method;
  if (method === 'reject') return { ok: false, error: 'fatal', message: `pg_hba.conf rejects connection for host "${hostDesc}", user "${req.user}", database "${req.db}", ${req.ssl ? 'SSL encryption' : 'no encryption'}` };
  if (method === 'peer') {
    if (!role) return { ok: false, error: 'fatal', message: `role "${req.user}" does not exist` };
    const map = rule.options?.map;
    const ok = map ? identAllows(identEntries(s), map, req.osUser, req.user) : req.osUser === req.user;
    if (!ok) {
      if (map) log(world, s, `LOG:  no match in usermap "${map}" for user "${req.user}" authenticated as "${req.osUser}"`);
      log(world, s, `FATAL:  Peer authentication failed for user "${req.user}"`);
      log(world, s, `DETAIL:  Connection matched file "${confPaths(s).hba}" line ${rule.line_number}: "${rule.raw}"`);
      return { ok: false, error: 'fatal', message: `Peer authentication failed for user "${req.user}"` };
    }
  } else if (['scram-sha-256', 'md5', 'password'].includes(method)) {
    if (req.password === undefined) return { ok: false, needPassword: true, method };
    if (!role || !role.password || role.password !== req.password) {
      log(world, s, `FATAL:  password authentication failed for user "${req.user}"`);
      log(world, s, `DETAIL:  ${!role ? `Role "${req.user}" does not exist.` : !role.password ? `User "${req.user}" has no password assigned.` : 'Password does not match for user "' + req.user + '".'}\n\tConnection matched file "${confPaths(s).hba}" line ${rule.line_number}: "${rule.raw}"`);
      return { ok: false, error: 'fatal', message: `password authentication failed for user "${req.user}"` };
    }
  } else if (method !== 'trust') {
    return { ok: false, error: 'fatal', message: `[模擬器] 認證方式 "${method}" 目前尚未支援模擬` };
  }
  if (!role) return { ok: false, error: 'fatal', message: `role "${req.user}" does not exist` };
  const db = cat.databases[req.db];
  if (!db) return { ok: false, error: 'fatal', message: `database "${req.db}" does not exist` };
  if (!db.allowConn) return { ok: false, error: 'fatal', message: `database "${req.db}" is not currently accepting connections` };
  if (!role.login) return { ok: false, error: 'fatal', message: `role "${req.user}" is not permitted to log in` };
  if (!role.super && !hasDbPriv(cat, req.db, req.user, 'c')) {
    return { ok: false, error: 'fatal', message: `permission denied for database "${req.db}"`, detail: 'User does not have CONNECT privilege.' };
  }
  const maxc = Number(effective(s, 'max_connections'));
  const reserved = Number(effective(s, 'superuser_reserved_connections'));
  const used = s.connections.length;
  if (used >= maxc) return { ok: false, error: 'fatal', message: 'sorry, too many clients already' };
  if (!role.super && used >= maxc - reserved) return { ok: false, error: 'fatal', message: 'remaining connection slots are reserved for roles with the SUPERUSER attribute' };
  if (role.connlimit >= 0 && !role.super && s.connections.filter((c) => c.user === req.user).length >= role.connlimit) {
    return { ok: false, error: 'fatal', message: `too many connections for role "${req.user}"` };
  }
  return { ok: true, method, rule };
}

export function openConnection(world, s, { user, db, app = 'psql', addr = null, player = true, state = 'idle', query = '' }) {
  const pid = nextPid(world);
  const conn = {
    pid, user, db, app, clientAddr: addr, clientPort: addr ? 40000 + (pid % 20000) : -1,
    backendStart: world.now, xactStart: state.startsWith('idle in') || state === 'active' ? world.now - 1000 : null, queryStart: world.now, stateChange: world.now,
    state, query, waitEventType: state === 'idle' ? 'Client' : null, waitEvent: state === 'idle' ? 'ClientRead' : null, player,
  };
  s.connections.push(conn);
  if (effective(s, 'log_connections') === 'on') log(world, s, `LOG:  connection authorized: user=${user} database=${db} application_name=${app}`, pid);
  return conn;
}

export function closeConnection(world, s, pid) {
  s.connections = s.connections.filter((c) => c.pid !== pid);
}

// ---------------------------------------------------------------- 權限

const DEFAULT_DB_PUBLIC = ['T', 'c'];
export function dbAcl(db) {
  return db.acl ?? { PUBLIC: [...DEFAULT_DB_PUBLIC], [db.owner]: ['C', 'T', 'c'] };
}
export function schemaAcl(dbName, sch, schemaName) {
  if (sch.acl) return sch.acl;
  if (schemaName === 'public') return { pg_database_owner: ['U', 'C'], PUBLIC: ['U'] };
  return { [sch.owner]: ['U', 'C'] };
}
export function tableAcl(t) {
  return t.acl ?? { [t.owner]: ['a', 'r', 'w', 'd', 'D', 'x', 't', 'm'] };
}

function aclHas(cat, acl, user, priv, ownerName) {
  for (const [grantee, privs] of Object.entries(acl)) {
    if (!privs.includes(priv)) continue;
    if (grantee === 'PUBLIC') return true;
    if (grantee === 'pg_database_owner' && ownerName && isMember(cat, user, ownerName)) return true;
    const r = cat.roles[grantee];
    if (grantee === user) return true;
    if (r && isMember(cat, user, grantee) && cat.roles[user]?.inherit !== false) return true;
  }
  return false;
}

export function hasDbPriv(cat, dbName, user, priv) {
  const db = cat.databases[dbName];
  if (!db) return false;
  if (cat.roles[user]?.super) return true;
  if (isMember(cat, user, db.owner)) return true;
  return aclHas(cat, dbAcl(db), user, priv, db.owner);
}
export function hasSchemaPriv(cat, dbName, schemaName, user, priv) {
  const db = cat.databases[dbName];
  const sch = db?.schemas[schemaName];
  if (!sch) return false;
  if (cat.roles[user]?.super) return true;
  const owner = sch.owner === 'pg_database_owner' ? db.owner : sch.owner;
  if (isMember(cat, user, owner)) return true;
  return aclHas(cat, schemaAcl(dbName, sch, schemaName), user, priv, db.owner);
}
export function hasTablePriv(cat, t, user, priv) {
  if (cat.roles[user]?.super) return true;
  if (isMember(cat, user, t.owner)) return true;
  return aclHas(cat, tableAcl(t), user, priv, null);
}

// ---------------------------------------------------------------- AP 應用程式連線

export function appTest(world, s, app) {
  return authenticate(world, s, { type: 'host', addr: app.ip, user: app.user, db: app.db, password: app.password, ssl: false });
}

function appErrorText(s, app, r) {
  const host = s.ip;
  if (r.ok) return null;
  if (r.error === 'server_down' || r.error === 'refused') {
    return `connection to server at "${host}", port 5432 failed: Connection refused\n\tIs the server running on that host and accepting TCP/IP connections?`;
  }
  return `connection to server at "${host}", port 5432 failed: FATAL:  ${r.message}`;
}

/** AP 連線池同步：認證通過才建立新連線；既有連線不會因 reload 被中斷（與 PostgreSQL 行為一致） */
export function syncApps(world, s) {
  if (s.service.state !== 'running') { updateAppStatus(world, s); return; }
  for (const app of s.apps) {
    if (!app.enabled) continue;
    const r = appTest(world, s, app);
    const existing = s.connections.filter((c) => c.app === app.name);
    if (r.ok && existing.length < app.pool) {
      for (let i = existing.length; i < app.pool; i++) {
        let state = 'idle';
        let query = 'COMMIT';
        if (i < (app.active || 0)) { state = 'active'; query = 'SELECT o.order_id, o.status, sum(i.qty * i.price) FROM orders o JOIN order_items i USING (order_id) WHERE o.order_date >= now() - interval \'1 day\' GROUP BY 1, 2'; }
        else if (i < (app.active || 0) + (app.idleInTx || 0)) { state = 'idle in transaction'; query = 'SELECT * FROM customers WHERE customer_id = 50321 FOR UPDATE'; }
        else if (app.name === 'report-tool') query = 'SELECT count(*) FROM order_items';
        const c = openConnection(world, s, { user: app.user, db: app.db, app: app.name, addr: app.ip, player: false, state, query });
        if (state === 'idle in transaction') c.xactStart = world.now - 47 * 60000;
      }
    }
  }
  updateAppStatus(world, s);
}

export function updateAppStatus(world, s, quiet = false) {
  for (const app of s.apps) {
    if (!app.enabled) continue;
    const r = appTest(world, s, app);
    const prevOk = app.status ? app.status.ok : null;
    app.status = { ok: !!r.ok, error: appErrorText(s, app, r), t: world.now };
    if (prevOk !== app.status.ok) {
      emit(world, s, 'app.status', { app: app.name, ok: app.status.ok });
      if (!quiet && prevOk !== null) {
        notice(world, app.status.ok
          ? { npc: 'ap', level: 'info', server: s.id, text: `${s.env} ${s.hostname}：${app.name} 恢復連線了，感謝！` }
          : { npc: 'ap', level: 'warn', server: s.id, text: `${s.env} ${s.hostname}：${app.name} 連不上資料庫！錯誤訊息：\n${app.status.error}` });
      }
    }
  }
}

// ---------------------------------------------------------------- 資源與大小

export function tableBytes(t) {
  if (t.heapBytes !== undefined && t.sample) return { heap: t.heapBytes, index: t.indexBytes, toast: 0 };
  const rows = t.rows.length;
  const heap = rows ? Math.ceil(rows / 120) * 8192 : 0;
  const index = (t.indexes?.length || 0) * (rows ? 16384 : 8192);
  return { heap, index, toast: 0 };
}
export const tableRowCount = (t) => (t.sample ? t.rowCount : t.rows.length);

export function dbBytes(db) {
  let b = db.baseBytes;
  for (const sch of Object.values(db.schemas)) for (const t of Object.values(sch.tables)) { const x = tableBytes(t); b += x.heap + x.index + x.toast; }
  return b;
}

export function clusterBytes(s) {
  if (!s.catalog) return 0;
  let b = 0;
  for (const db of Object.values(s.catalog.databases)) b += dbBytes(db);
  return b + 600 * 1024 + walBytes(s);
}

export function walBytes(s) {
  if (!s.installed) return 0;
  const minWal = 80 * 2 ** 20;
  return Math.max(16 * 2 ** 20, Math.min(minWal, 16 * 2 ** 20 * (1 + Math.floor(s.stats.walBytes / (16 * 2 ** 20))))) + (s.env === 'PROD' ? 640 * 2 ** 20 : s.env === 'UAT' ? 160 * 2 ** 20 : 0);
}

export function diskUsage(s) {
  const data = clusterBytes(s);
  return s.disk.map((d) => {
    let used = d.base;
    if (s.os === 'linux' && d.mount === '/var/lib/postgresql') used += data;
    if (s.os === 'windows' && d.mount === 'C:\\') used += data + (s.installed ? 420 * 2 ** 20 : 0);
    return { ...d, used, avail: d.size - used, pct: Math.round((used / d.size) * 100) };
  });
}

export function memInfo(s) {
  const total = (s.env === 'PROD' ? 64 : 16) * 2 ** 30;
  let used = 1.1 * 2 ** 30;
  let shared = 0;
  if (s.service.state === 'running') {
    const sbKB = Number(effective(s, 'shared_buffers')) * 8;
    shared = Math.min(sbKB * 1024, total * 0.5) * 0.6;
    used += 60 * 2 ** 20 + s.connections.length * 9 * 2 ** 20;
  }
  const cache = Math.min(total - used - shared, (s.env === 'PROD' ? 40 : 6) * 2 ** 30);
  return { total, used, shared, cache, free: total - used - shared - cache, swapTotal: 4 * 2 ** 30, swapUsed: 0 };
}

export function cpuPct(s) {
  if (s.service.state !== 'running') return 1.5;
  const active = s.connections.filter((c) => c.state === 'active').length;
  return Math.min(100, 3 + active * 7 + (s.stats.cpuHog || 0));
}

export function metrics(s) {
  const running = s.service.state === 'running';
  const clients = s.connections.length;
  const active = s.connections.filter((c) => c.state === 'active').length;
  const disk = diskUsage(s);
  const dataDisk = disk[1] && s.os === 'linux' ? disk[1] : disk[0];
  return {
    status: s.installed ? s.service.state : 'notinstalled',
    cpu: cpuPct(s),
    mem: memInfo(s),
    disk: dataDisk,
    disks: disk,
    connections: clients,
    maxConnections: s.installed ? Number(effective(s, 'max_connections')) : 0,
    active,
    idleInTx: s.connections.filter((c) => c.state.startsWith('idle in transaction')).length,
    tps: running ? Math.round(active * 140 + clients * 2) : 0,
    locks: running ? active * 3 + s.connections.filter((c) => c.state.startsWith('idle in')).length * 2 + clients : 0,
    walBytes: walBytes(s),
    replicationLag: null,
    dbBytes: clusterBytes(s),
    apps: s.apps.filter((a) => a.enabled).map((a) => ({ name: a.name, ok: a.status?.ok ?? false, error: a.status?.error })),
  };
}

export function serverLogText(s, from = 0) {
  return s.logs.slice(from).map((l) => l.text).join('\n') + (s.logs.length > from ? '\n' : '');
}

export function systemdStatusTime(world, s) {
  return fmtSystemd(s.service.since);
}

/** 清除重新載入頁面後已不存在的玩家連線 */
export function dropPlayerConnections(world) {
  for (const s of Object.values(world.servers)) s.connections = s.connections.filter((c) => !c.player);
}

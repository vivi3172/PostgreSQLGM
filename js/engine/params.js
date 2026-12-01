// PostgreSQL 參數目錄（以 PostgreSQL 17 為基準）。
// 參數 context 決定生效方式：postmaster=需 restart、sighup=reload 即可、
// superuser/user=可 SET（superuser 需超級使用者）、internal=唯讀。

const C = 'Connections and Authentication / Connection Settings';
const R = 'Resource Usage / Memory';
const W = 'Write-Ahead Log / Settings';
const CP = 'Write-Ahead Log / Checkpoints';
const AR = 'Write-Ahead Log / Archiving';
const REP = 'Replication / Sending Servers';
const Q = 'Query Tuning / Planner Cost Constants';
const L = 'Reporting and Logging / What to Log';
const LW = 'Reporting and Logging / Where to Log';
const AV = 'Autovacuum';
const CL = 'Client Connection Defaults / Statement Behavior';
const FL = 'File Locations';
const PRE = 'Preset Options';

// [name, vartype, unit, boot, context, category, short_desc, extra]
const RAW = [
  ['data_directory', 'string', null, '', 'postmaster', FL, 'Sets the server\'s data directory.'],
  ['config_file', 'string', null, '', 'postmaster', FL, 'Sets the server\'s main configuration file.'],
  ['hba_file', 'string', null, '', 'postmaster', FL, 'Sets the server\'s "hba" configuration file.'],
  ['ident_file', 'string', null, '', 'postmaster', FL, 'Sets the server\'s "ident" configuration file.'],
  ['external_pid_file', 'string', null, '', 'postmaster', FL, 'Writes the postmaster PID to the specified file.'],
  ['listen_addresses', 'string', null, 'localhost', 'postmaster', C, 'Sets the host name or IP address(es) to listen to.'],
  ['port', 'integer', null, 5432, 'postmaster', C, 'Sets the TCP port the server listens on.', { min: 1, max: 65535 }],
  ['max_connections', 'integer', null, 100, 'postmaster', C, 'Sets the maximum number of concurrent connections.', { min: 1, max: 262143 }],
  ['superuser_reserved_connections', 'integer', null, 3, 'postmaster', C, 'Sets the number of connection slots reserved for superusers.', { min: 0, max: 262143 }],
  ['unix_socket_directories', 'string', null, '/tmp', 'postmaster', C, 'Sets the directories where Unix-domain sockets will be created.'],
  ['password_encryption', 'enum', null, 'scram-sha-256', 'user', 'Connections and Authentication / Authentication', 'Chooses the algorithm for encrypting passwords.', { enumvals: ['md5', 'scram-sha-256'] }],
  ['ssl', 'bool', null, 'off', 'sighup', 'Connections and Authentication / SSL', 'Enables SSL connections.'],
  ['ssl_cert_file', 'string', null, 'server.crt', 'sighup', 'Connections and Authentication / SSL', 'Location of the SSL server certificate file.'],
  ['ssl_key_file', 'string', null, 'server.key', 'sighup', 'Connections and Authentication / SSL', 'Location of the SSL server private key file.'],
  ['shared_buffers', 'integer', '8kB', 16384, 'postmaster', R, 'Sets the number of shared memory buffers used by the server.', { min: 16 }],
  ['work_mem', 'integer', 'kB', 4096, 'user', R, 'Sets the maximum memory to be used for query workspaces.', { min: 64 }],
  ['maintenance_work_mem', 'integer', 'kB', 65536, 'user', R, 'Sets the maximum memory to be used for maintenance operations.', { min: 1024 }],
  ['temp_buffers', 'integer', '8kB', 1024, 'user', R, 'Sets the maximum number of temporary buffers used by each session.', { min: 100 }],
  ['huge_pages', 'enum', null, 'try', 'postmaster', R, 'Use of huge pages on Linux or Windows.', { enumvals: ['off', 'on', 'try'] }],
  ['dynamic_shared_memory_type', 'enum', null, 'posix', 'postmaster', R, 'Selects the dynamic shared memory implementation used.', { enumvals: ['posix', 'sysv', 'windows', 'mmap'] }],
  ['effective_cache_size', 'integer', '8kB', 524288, 'user', 'Query Tuning / Planner Cost Constants', 'Sets the planner\'s assumption about the total size of the data caches.', { min: 1 }],
  ['random_page_cost', 'real', null, 4, 'user', Q, 'Sets the planner\'s estimate of the cost of a nonsequentially fetched disk page.', { min: 0 }],
  ['seq_page_cost', 'real', null, 1, 'user', Q, 'Sets the planner\'s estimate of the cost of a sequentially fetched disk page.', { min: 0 }],
  ['default_statistics_target', 'integer', null, 100, 'user', 'Query Tuning / Other Planner Options', 'Sets the default statistics target.', { min: 1, max: 10000 }],
  ['wal_level', 'enum', null, 'replica', 'postmaster', W, 'Sets the level of information written to the WAL.', { enumvals: ['minimal', 'replica', 'logical'] }],
  ['fsync', 'bool', null, 'on', 'sighup', W, 'Forces synchronization of updates to disk.'],
  ['synchronous_commit', 'enum', null, 'on', 'user', W, 'Sets the current transaction\'s synchronization level.', { enumvals: ['local', 'remote_write', 'remote_apply', 'on', 'off'] }],
  ['wal_buffers', 'integer', '8kB', -1, 'postmaster', W, 'Sets the number of disk-page buffers in shared memory for WAL.', { min: -1 }],
  ['checkpoint_timeout', 'integer', 's', 300, 'sighup', CP, 'Sets the maximum time between automatic WAL checkpoints.', { min: 30, max: 86400 }],
  ['checkpoint_completion_target', 'real', null, 0.9, 'sighup', CP, 'Time spent flushing dirty buffers during checkpoint, as fraction of checkpoint interval.', { min: 0, max: 1 }],
  ['max_wal_size', 'integer', 'MB', 1024, 'sighup', CP, 'Sets the WAL size that triggers a checkpoint.', { min: 2 }],
  ['min_wal_size', 'integer', 'MB', 80, 'sighup', CP, 'Sets the minimum size to shrink the WAL to.', { min: 2 }],
  ['archive_mode', 'enum', null, 'off', 'postmaster', AR, 'Allows archiving of WAL files using "archive_command".', { enumvals: ['always', 'on', 'off'] }],
  ['archive_command', 'string', null, '', 'sighup', AR, 'Sets the shell command that will be called to archive a WAL file.'],
  ['archive_timeout', 'integer', 's', 0, 'sighup', AR, 'Sets the amount of time to wait before forcing a switch to the next WAL file.', { min: 0 }],
  ['max_wal_senders', 'integer', null, 10, 'postmaster', REP, 'Sets the maximum number of simultaneously running WAL sender processes.', { min: 0 }],
  ['max_replication_slots', 'integer', null, 10, 'postmaster', REP, 'Sets the maximum number of simultaneously defined replication slots.', { min: 0 }],
  ['wal_keep_size', 'integer', 'MB', 0, 'sighup', REP, 'Sets the size of WAL files held for standby servers.', { min: 0 }],
  ['hot_standby', 'bool', null, 'on', 'postmaster', 'Replication / Standby Servers', 'Allows connections and queries during recovery.'],
  ['logging_collector', 'bool', null, 'off', 'postmaster', LW, 'Start a subprocess to capture stderr, csvlog and/or jsonlog into log files.'],
  ['log_destination', 'string', null, 'stderr', 'sighup', LW, 'Sets the destination for server log output.'],
  ['log_directory', 'string', null, 'log', 'sighup', LW, 'Sets the destination directory for log files.'],
  ['log_filename', 'string', null, 'postgresql-%Y-%m-%d_%H%M%S.log', 'sighup', LW, 'Sets the file name pattern for log files.'],
  ['log_min_messages', 'enum', null, 'warning', 'superuser', 'Reporting and Logging / When to Log', 'Sets the message levels that are logged.', { enumvals: ['debug5', 'debug4', 'debug3', 'debug2', 'debug1', 'info', 'notice', 'warning', 'error', 'log', 'fatal', 'panic'] }],
  ['log_min_duration_statement', 'integer', 'ms', -1, 'superuser', 'Reporting and Logging / When to Log', 'Sets the minimum execution time above which all statements will be logged.', { min: -1 }],
  ['log_line_prefix', 'string', null, '%m [%p] ', 'sighup', L, 'Controls information prefixed to each log line.'],
  ['log_connections', 'bool', null, 'off', 'superuser-backend', L, 'Logs each successful connection.'],
  ['log_disconnections', 'bool', null, 'off', 'superuser-backend', L, 'Logs end of a session, including duration.'],
  ['log_lock_waits', 'bool', null, 'off', 'superuser', L, 'Logs long lock waits.'],
  ['log_statement', 'enum', null, 'none', 'superuser', L, 'Sets the type of statements logged.', { enumvals: ['none', 'ddl', 'mod', 'all'] }],
  ['log_checkpoints', 'bool', null, 'on', 'sighup', L, 'Logs each checkpoint.'],
  ['log_temp_files', 'integer', 'kB', -1, 'superuser', L, 'Log the use of temporary files larger than this number of kilobytes.', { min: -1 }],
  ['log_autovacuum_min_duration', 'integer', 'ms', 600000, 'sighup', L, 'Sets the minimum execution time above which autovacuum actions will be logged.', { min: -1 }],
  ['log_timezone', 'string', null, 'GMT', 'sighup', L, 'Sets the time zone to use in log messages.'],
  ['cluster_name', 'string', null, '', 'postmaster', 'Reporting and Logging / Process Title', 'Sets the name of the cluster, which is included in the process title.'],
  ['autovacuum', 'bool', null, 'on', 'sighup', AV, 'Starts the autovacuum subprocess.'],
  ['autovacuum_max_workers', 'integer', null, 3, 'postmaster', AV, 'Sets the maximum number of simultaneously running autovacuum worker processes.', { min: 1 }],
  ['autovacuum_naptime', 'integer', 's', 60, 'sighup', AV, 'Time to sleep between autovacuum runs.', { min: 1 }],
  ['autovacuum_vacuum_scale_factor', 'real', null, 0.2, 'sighup', AV, 'Number of tuple updates or deletes prior to vacuum as a fraction of reltuples.', { min: 0 }],
  ['autovacuum_analyze_scale_factor', 'real', null, 0.1, 'sighup', AV, 'Number of tuple inserts, updates, or deletes prior to analyze as a fraction of reltuples.', { min: 0 }],
  ['autovacuum_freeze_max_age', 'integer', null, 200000000, 'postmaster', AV, 'Age at which to autovacuum a table to prevent transaction ID wraparound.', { min: 100000 }],
  ['statement_timeout', 'integer', 'ms', 0, 'user', CL, 'Sets the maximum allowed duration of any statement.', { min: 0 }],
  ['lock_timeout', 'integer', 'ms', 0, 'user', CL, 'Sets the maximum allowed duration of any wait for a lock.', { min: 0 }],
  ['idle_in_transaction_session_timeout', 'integer', 'ms', 0, 'user', CL, 'Sets the maximum allowed idle time between queries, when in a transaction.', { min: 0 }],
  ['deadlock_timeout', 'integer', 'ms', 1000, 'superuser', 'Lock Management', 'Sets the time to wait on a lock before checking for deadlock.', { min: 1 }],
  ['default_transaction_isolation', 'enum', null, 'read committed', 'user', CL, 'Sets the transaction isolation level of each new transaction.', { enumvals: ['serializable', 'repeatable read', 'read committed', 'read uncommitted'] }],
  ['search_path', 'string', null, '"$user", public', 'user', CL, 'Sets the schema search order for names that are not schema-qualified.'],
  ['default_tablespace', 'string', null, '', 'user', CL, 'Sets the default tablespace to create tables and indexes in.'],
  ['temp_tablespaces', 'string', null, '', 'user', CL, 'Sets the tablespace(s) to use for temporary tables and sort files.'],
  ['TimeZone', 'string', null, 'GMT', 'user', 'Client Connection Defaults / Locale and Formatting', 'Sets the time zone for displaying and interpreting time stamps.'],
  ['DateStyle', 'string', null, 'ISO, MDY', 'user', 'Client Connection Defaults / Locale and Formatting', 'Sets the display format for date and time values.'],
  ['client_encoding', 'string', null, 'UTF8', 'user', 'Client Connection Defaults / Locale and Formatting', 'Sets the client\'s character set encoding.'],
  ['application_name', 'string', null, '', 'user', 'Reporting and Logging / What to Log', 'Sets the application name to be reported in statistics and logs.'],
  ['shared_preload_libraries', 'string', null, '', 'postmaster', 'Client Connection Defaults / Shared Library Preloading', 'Lists shared libraries to preload into server.'],
  ['max_worker_processes', 'integer', null, 8, 'postmaster', 'Resource Usage / Asynchronous Behavior', 'Maximum number of concurrent worker processes.', { min: 0 }],
  ['max_parallel_workers', 'integer', null, 8, 'user', 'Resource Usage / Asynchronous Behavior', 'Sets the maximum number of parallel workers that can be active at one time.', { min: 0 }],
  ['max_parallel_workers_per_gather', 'integer', null, 2, 'user', 'Resource Usage / Asynchronous Behavior', 'Sets the maximum number of parallel processes per executor node.', { min: 0 }],
  ['track_io_timing', 'bool', null, 'off', 'superuser', 'Statistics / Cumulative Query and Index Statistics', 'Collects timing statistics for database I/O activity.'],
  ['jit', 'bool', null, 'on', 'user', 'Query Tuning / Other Planner Options', 'Allow JIT compilation.'],
  ['server_version', 'string', null, '17.6', 'internal', PRE, 'Shows the server version.'],
  ['server_version_num', 'integer', null, 170006, 'internal', PRE, 'Shows the server version as an integer.'],
  ['server_encoding', 'string', null, 'UTF8', 'internal', PRE, 'Shows the server (database) character set encoding.'],
  ['block_size', 'integer', null, 8192, 'internal', PRE, 'Shows the size of a disk block.'],
  ['data_checksums', 'bool', null, 'off', 'internal', PRE, 'Shows whether data checksums are turned on for this cluster.'],
];

export const PARAMS = {};
for (const [name, vartype, unit, boot, context, category, short_desc, extra = {}] of RAW) {
  PARAMS[name.toLowerCase()] = { name, vartype, unit, boot, context, category, short_desc, ...extra };
}

export const getParam = (name) => PARAMS[String(name).toLowerCase()] || null;

const MEM_UNITS = { B: 1 / 1024, kB: 1, MB: 1024, GB: 1024 * 1024, TB: 1024 * 1024 * 1024 };
const TIME_UNITS = { us: 0.001, ms: 1, s: 1000, min: 60000, h: 3600000, d: 86400000 };
const unitBaseKB = { B: 1 / 1024, kB: 1, '8kB': 8, MB: 1024 };
const unitBaseMs = { ms: 1, s: 1000, min: 60000 };

export const isMemUnit = (u) => u && u in unitBaseKB;
export const isTimeUnit = (u) => u && u in unitBaseMs;

/**
 * 解析使用者輸入值 → 內部值（integer 以參數 base unit 儲存）。
 * 回傳 { value } 或 { error, hint }
 */
export function parseValue(p, raw) {
  let s = String(raw).trim();
  if (/^'.*'$/.test(s)) s = s.slice(1, -1).replace(/''/g, "'");
  const invalid = (hint) => ({ error: `invalid value for parameter "${p.name}": "${s}"`, hint });
  switch (p.vartype) {
    case 'bool': {
      const v = s.toLowerCase();
      if (['on', 'true', 'yes', '1', 't', 'y'].includes(v)) return { value: 'on' };
      if (['off', 'false', 'no', '0', 'f', 'n'].includes(v)) return { value: 'off' };
      return { error: `parameter "${p.name}" requires a Boolean value` };
    }
    case 'enum': {
      const v = s.toLowerCase();
      if (p.enumvals.includes(v)) return { value: v };
      return invalid(`Available values: ${p.enumvals.join(', ')}.`);
    }
    case 'real': {
      if (!/^-?\d+(\.\d+)?$/.test(s)) return { error: `parameter "${p.name}" requires a numeric value` };
      const n = Number(s);
      if (p.min !== undefined && n < p.min) return { error: `${n} is outside the valid range for parameter "${p.name}" (${p.min} .. ${p.max ?? '1.79769e+308'})` };
      if (p.max !== undefined && n > p.max) return { error: `${n} is outside the valid range for parameter "${p.name}" (${p.min ?? 0} .. ${p.max})` };
      return { value: n };
    }
    case 'integer': {
      const m = s.match(/^(-?\d+(?:\.\d+)?)\s*([A-Za-z]+)?$/);
      if (!m) return invalid();
      let n = Number(m[1]);
      const u = m[2];
      if (u) {
        if (isMemUnit(p.unit)) {
          if (!(u in MEM_UNITS)) return invalid('Valid units for this parameter are "B", "kB", "MB", "GB", and "TB".');
          n = Math.round((n * MEM_UNITS[u]) / unitBaseKB[p.unit]);
        } else if (isTimeUnit(p.unit)) {
          if (!(u in TIME_UNITS)) return invalid('Valid units for this parameter are "us", "ms", "s", "min", "h", and "d".');
          n = Math.round((n * TIME_UNITS[u]) / unitBaseMs[p.unit]);
        } else {
          return invalid();
        }
      } else if (!Number.isInteger(n)) {
        return invalid();
      }
      const lo = p.min ?? -2147483648;
      const hi = p.max ?? 2147483647;
      if (n < lo || n > hi) return { error: `${n} ${p.unit || ''} is outside the valid range for parameter "${p.name}" (${lo} .. ${hi})`.replace('  ', ' ') };
      return { value: n };
    }
    default:
      return { value: s };
  }
}

/** SHOW 顯示格式：記憶體與時間會換成能整除的最大單位 */
export function formatValue(p, v) {
  if (v === null || v === undefined) return '';
  if (p.vartype !== 'integer' || !p.unit || v === -1 || v === 0) return String(v);
  if (isMemUnit(p.unit)) {
    const kb = v * unitBaseKB[p.unit];
    for (const [u, f] of [['TB', 1024 ** 3], ['GB', 1024 ** 2], ['MB', 1024], ['kB', 1]]) {
      if (kb >= f && kb % f === 0) return `${kb / f}${u}`;
    }
    return `${kb * 1024}B`;
  }
  if (isTimeUnit(p.unit)) {
    const ms = v * unitBaseMs[p.unit];
    for (const [u, f] of [['d', 86400000], ['h', 3600000], ['min', 60000], ['s', 1000], ['ms', 1]]) {
      if (ms >= f && ms % f === 0) return `${ms / f}${u}`;
    }
  }
  return String(v);
}

/** pg_settings.setting 欄位（base unit 數值字串） */
export function settingColumn(p, v) {
  if (p.vartype === 'real') return String(v);
  return String(v ?? '');
}

/** 將 GUC 名稱標準化（SHOW/SET 不分大小寫） */
export const canonicalName = (name) => getParam(name)?.name ?? null;

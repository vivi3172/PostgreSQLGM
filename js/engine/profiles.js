// 作業系統與 PostgreSQL 版本設定檔。
// 版本相關路徑全部集中於此，未來切換 PostgreSQL 18 時只需新增 PG_RELEASES 與調整差異。

export const DEFAULT_PG_MAJOR = 17;

export const PG_RELEASES = {
  17: { minor: 6, num: 170006, released: '2025-08' },
};

export const pgVersionString = (major) => `${major}.${PG_RELEASES[major].minor}`;

export function linuxProfile(major = DEFAULT_PG_MAJOR) {
  const v = pgVersionString(major);
  return {
    os: 'linux',
    distro: 'Ubuntu 24.04.3 LTS',
    codename: 'noble',
    major,
    version: v,
    confDir: `/etc/postgresql/${major}/main`,
    dataDir: `/var/lib/postgresql/${major}/main`,
    binDir: `/usr/lib/postgresql/${major}/bin`,
    logFile: `/var/log/postgresql/postgresql-${major}-main.log`,
    socketDir: '/var/run/postgresql',
    serviceUnit: `postgresql@${major}-main`,
    umbrellaUnit: 'postgresql',
    clusterName: `${major}/main`,
    pkg: `postgresql-${major}`,
    psqlBanner: `psql (${v} (Ubuntu ${v}-1.pgdg24.04+1))`,
    versionString: `PostgreSQL ${v} (Ubuntu ${v}-1.pgdg24.04+1) on x86_64-pc-linux-gnu, compiled by gcc (Ubuntu 13.3.0-6ubuntu2~24.04) 13.3.0, 64-bit`,
  };
}

export function windowsProfile(major = DEFAULT_PG_MAJOR) {
  const v = pgVersionString(major);
  const base = `C:\\Program Files\\PostgreSQL\\${major}`;
  return {
    os: 'windows',
    distro: 'Windows Server 2022 Standard',
    major,
    version: v,
    baseDir: base,
    binDir: `${base}\\bin`,
    dataDir: `${base}\\data`,
    confDir: `${base}\\data`,
    logDir: `${base}\\data\\log`,
    serviceName: `postgresql-x64-${major}`,
    displayName: `postgresql-x64-${major} - PostgreSQL Server ${major}`,
    installer: `postgresql-${v}-1-windows-x64.exe`,
    psqlBanner: `psql (${v})`,
    versionString: `PostgreSQL ${v} on x86_64-windows, compiled by msvc-19.44.35213, 64-bit`,
  };
}

/** RHEL / Rocky / Alma（PGDG RPM）差異，僅供教材對照，模擬器預設環境為 Ubuntu */
export function rhelNotes(major = DEFAULT_PG_MAJOR) {
  return {
    pkgInstall: `sudo dnf install -y https://download.postgresql.org/pub/repos/yum/reporpms/EL-9-x86_64/pgdg-redhat-repo-latest.noarch.rpm\nsudo dnf -qy module disable postgresql\nsudo dnf install -y postgresql${major}-server`,
    initdb: `sudo /usr/pgsql-${major}/bin/postgresql-${major}-setup initdb`,
    service: `postgresql-${major}`,
    dataDir: `/var/lib/pgsql/${major}/data`,
    confDir: `/var/lib/pgsql/${major}/data（postgresql.conf / pg_hba.conf 與資料放在一起）`,
    binDir: `/usr/pgsql-${major}/bin`,
    logDir: `/var/lib/pgsql/${major}/data/log`,
    firewall: 'sudo firewall-cmd --permanent --add-service=postgresql && sudo firewall-cmd --reload',
  };
}

export function linuxPostgresqlConf(p) {
  return `# -----------------------------
# PostgreSQL configuration file
# -----------------------------
#
# This file consists of lines of the form:
#
#   name = value
#
# (The "=" is optional.)  Whitespace may be used.  Comments are introduced with
# "#" anywhere on a line.
#
# Some parameters, which are marked below,
# require a server shutdown and restart to take effect.
#
# Memory units:  B  = bytes            Time units:  us  = microseconds
#                kB = kilobytes                     ms  = milliseconds
#                MB = megabytes                     s   = seconds
#                GB = gigabytes                     min = minutes
#                TB = terabytes                     h   = hours
#                                                   d   = days

#------------------------------------------------------------------------------
# FILE LOCATIONS
#------------------------------------------------------------------------------

data_directory = '${p.dataDir}'		# use data in another directory
					# (change requires restart)
hba_file = '${p.confDir}/pg_hba.conf'	# host-based authentication file
					# (change requires restart)
ident_file = '${p.confDir}/pg_ident.conf'	# ident configuration file
					# (change requires restart)
external_pid_file = '/var/run/postgresql/${p.major}-main.pid'			# write an extra PID file
					# (change requires restart)

#------------------------------------------------------------------------------
# CONNECTIONS AND AUTHENTICATION
#------------------------------------------------------------------------------

#listen_addresses = 'localhost'		# what IP address(es) to listen on;
					# comma-separated list of addresses;
					# defaults to 'localhost'; use '*' for all
					# (change requires restart)
port = 5432				# (change requires restart)
max_connections = 100			# (change requires restart)
#superuser_reserved_connections = 3	# (change requires restart)
unix_socket_directories = '/var/run/postgresql'	# comma-separated list of directories
					# (change requires restart)

#password_encryption = scram-sha-256	# scram-sha-256 or md5

ssl = on
ssl_cert_file = '/etc/ssl/certs/ssl-cert-snakeoil.pem'
ssl_key_file = '/etc/ssl/private/ssl-cert-snakeoil.key'

#------------------------------------------------------------------------------
# RESOURCE USAGE (except WAL)
#------------------------------------------------------------------------------

shared_buffers = 128MB			# min 128kB
					# (change requires restart)
#work_mem = 4MB				# min 64kB
#maintenance_work_mem = 64MB		# min 1MB
dynamic_shared_memory_type = posix	# the default is usually the first option

#------------------------------------------------------------------------------
# WRITE-AHEAD LOG
#------------------------------------------------------------------------------

#wal_level = replica			# minimal, replica, or logical
					# (change requires restart)
#checkpoint_timeout = 5min		# range 30s-1d
max_wal_size = 1GB
min_wal_size = 80MB
#archive_mode = off		# enables archiving; off, on, or always
				# (change requires restart)
#archive_command = ''		# command to use to archive a WAL file

#------------------------------------------------------------------------------
# QUERY TUNING
#------------------------------------------------------------------------------

#random_page_cost = 4.0			# same scale as above
#effective_cache_size = 4GB

#------------------------------------------------------------------------------
# REPORTING AND LOGGING
#------------------------------------------------------------------------------

#log_min_duration_statement = -1	# -1 is disabled, 0 logs all statements
					# and their durations, > 0 logs only
					# statements running at least this number
					# of milliseconds
#log_checkpoints = on
#log_connections = off
#log_disconnections = off
log_line_prefix = '%m [%p] %q%u@%d '		# special values:
					#   %u = user name
					#   %d = database name
					#   %p = process ID
					#   %m = timestamp with milliseconds
#log_lock_waits = off			# log lock waits >= deadlock_timeout
#log_statement = 'none'			# none, ddl, mod, all
log_timezone = 'Asia/Taipei'

#------------------------------------------------------------------------------
# PROCESS TITLE
#------------------------------------------------------------------------------

cluster_name = '${p.clusterName}'			# added to process titles if nonempty
					# (change requires restart)

#------------------------------------------------------------------------------
# AUTOVACUUM
#------------------------------------------------------------------------------

#autovacuum = on			# Enable autovacuum subprocess?  'on'
					# requires track_counts to also be on.
#autovacuum_max_workers = 3		# max number of autovacuum subprocesses
					# (change requires restart)
#autovacuum_naptime = 1min		# time between autovacuum runs

#------------------------------------------------------------------------------
# CLIENT CONNECTION DEFAULTS
#------------------------------------------------------------------------------

#statement_timeout = 0			# in milliseconds, 0 is disabled
#idle_in_transaction_session_timeout = 0	# in milliseconds, 0 is disabled
datestyle = 'iso, mdy'
timezone = 'Asia/Taipei'
lc_messages = 'C.UTF-8'			# locale for system error message
					# strings
default_text_search_config = 'pg_catalog.english'

#------------------------------------------------------------------------------
# CONFIG FILE INCLUDES
#------------------------------------------------------------------------------

include_dir = 'conf.d'			# include files ending in '.conf' from
					# a directory, e.g., 'conf.d'
`;
}

export const LINUX_HBA = `# PostgreSQL Client Authentication Configuration File
# ===================================================
#
# Refer to the "Client Authentication" section in the PostgreSQL
# documentation for a complete description of this file.
#
# TYPE  DATABASE        USER            ADDRESS                 METHOD
#
# Database administrative login by Unix domain socket
local   all             postgres                                peer

# "local" is for Unix domain socket connections only
local   all             all                                     peer
# IPv4 local connections:
host    all             all             127.0.0.1/32            scram-sha-256
# IPv6 local connections:
host    all             all             ::1/128                 scram-sha-256
# Allow replication connections from localhost, by a user with the
# replication privilege.
local   replication     all                                     peer
host    replication     all             127.0.0.1/32            scram-sha-256
host    replication     all             ::1/128                 scram-sha-256
`;

export const IDENT_TEMPLATE = `# PostgreSQL User Name Maps
# =========================
#
# Refer to the PostgreSQL documentation, chapter "Client
# Authentication" for a complete description.  A short synopsis
# follows.
#
# This file controls PostgreSQL user name mapping.  It maps external
# user names to their corresponding PostgreSQL user names.  Records
# are of the form:
#
# MAPNAME  SYSTEM-USERNAME  PG-USERNAME
#
# Put your actual configuration here
# ----------------------------------

# MAPNAME       SYSTEM-USERNAME         PG-USERNAME
`;

export function windowsPostgresqlConf(p) {
  return `# -----------------------------
# PostgreSQL configuration file
# -----------------------------
#
# This file consists of lines of the form:
#
#   name = value
#
# Some parameters, which are marked below,
# require a server shutdown and restart to take effect.

#------------------------------------------------------------------------------
# CONNECTIONS AND AUTHENTICATION
#------------------------------------------------------------------------------

listen_addresses = '*'		# what IP address(es) to listen on;
					# (change requires restart)
port = 5432				# (change requires restart)
max_connections = 100			# (change requires restart)

#password_encryption = scram-sha-256	# scram-sha-256 or md5
#ssl = off

#------------------------------------------------------------------------------
# RESOURCE USAGE (except WAL)
#------------------------------------------------------------------------------

shared_buffers = 128MB			# min 128kB
					# (change requires restart)
#work_mem = 4MB				# min 64kB
#maintenance_work_mem = 64MB		# min 1MB
dynamic_shared_memory_type = windows	# the default is usually the first option

#------------------------------------------------------------------------------
# WRITE-AHEAD LOG
#------------------------------------------------------------------------------

#wal_level = replica			# minimal, replica, or logical
					# (change requires restart)
max_wal_size = 1GB
min_wal_size = 80MB

#------------------------------------------------------------------------------
# REPORTING AND LOGGING
#------------------------------------------------------------------------------

log_destination = 'stderr'		# Valid values are combinations of
					# stderr, csvlog, jsonlog, syslog, and
					# eventlog, depending on platform.
logging_collector = on			# Enable capturing of stderr, jsonlog,
					# and csvlog into log files. Required
					# to be on for csvlogs and jsonlogs.
					# (change requires restart)
#log_directory = 'log'			# directory where log files are written,
					# can be absolute or relative to PGDATA
#log_filename = 'postgresql-%Y-%m-%d_%H%M%S.log'	# log file name pattern,
#log_min_duration_statement = -1	# -1 is disabled, 0 logs all statements
#log_connections = off
#log_disconnections = off
#log_line_prefix = '%m [%p] '		# special values:
log_timezone = 'Asia/Taipei'

#------------------------------------------------------------------------------
# AUTOVACUUM
#------------------------------------------------------------------------------

#autovacuum = on			# Enable autovacuum subprocess?  'on'

#------------------------------------------------------------------------------
# CLIENT CONNECTION DEFAULTS
#------------------------------------------------------------------------------

datestyle = 'iso, mdy'
timezone = 'Asia/Taipei'
lc_messages = 'English_United States.1252'			# locale for system error message
default_text_search_config = 'pg_catalog.english'
`;
}

export const WINDOWS_HBA = `# PostgreSQL Client Authentication Configuration File
# ===================================================
#
# Refer to the "Client Authentication" section in the PostgreSQL
# documentation for a complete description of this file.
#
# TYPE  DATABASE        USER            ADDRESS                 METHOD

# "local" is for Unix domain socket connections only
local   all             all                                     scram-sha-256
# IPv4 local connections:
host    all             all             127.0.0.1/32            scram-sha-256
# IPv6 local connections:
host    all             all             ::1/128                 scram-sha-256
# Allow replication connections from localhost, by a user with the
# replication privilege.
local   replication     all                                     scram-sha-256
host    replication     all             127.0.0.1/32            scram-sha-256
host    replication     all             ::1/128                 scram-sha-256
`;

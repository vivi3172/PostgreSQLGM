// MSSQL → PostgreSQL 知識橋接：對照「不代表等價」，每一項都說明底層差異與限制。

export const BRIDGE = [
  {
    id: 'instance', cat: '架構', mssql: 'SQL Server Instance', pg: 'PostgreSQL Database Cluster',
    analogy: '一個 Instance ≈ 一個 Cluster：一組服務程序管理一個資料目錄，裡面可以有多個資料庫。',
    diff: [
      'PostgreSQL 的 "cluster" 不是 HA 叢集，而是「由同一個 postmaster 管理的一組資料庫」，資料都在同一個 PGDATA。',
      '每個連線只能連到一個資料庫，不能像 MSSQL 用 db.schema.table 三段式名稱跨庫查詢（需 postgres_fdw / dblink）。',
      '角色（Role）、Tablespace 是整個 cluster 共用的；schema、table 屬於各自的資料庫。',
      '同一台主機可以跑多個 cluster（不同 port、不同 PGDATA），Ubuntu 用 pg_lsclusters 列出。',
    ],
    cmds: { mssql: 'SELECT @@SERVERNAME, @@SERVICENAME;\nSELECT name FROM sys.databases;', pg: 'SELECT datname FROM pg_database;\n\\l\npg_lsclusters    # Ubuntu' },
    quests: ['1-4'],
  },
  {
    id: 'sysdb', cat: '架構', mssql: 'master / model / msdb / tempdb', pg: '系統 Catalog（pg_catalog）、template1 / template0、postgres 資料庫',
    analogy: 'template1 ≈ model（新資料庫的範本）；pg_catalog ≈ master 裡的系統檢視；postgres 資料庫只是預設的管理連線目標。',
    diff: [
      '沒有 master：叢集層級的資訊（角色、資料庫清單）放在「共享 catalog」如 pg_authid、pg_database，從任何資料庫都看得到。',
      '沒有 msdb：排程與備份紀錄不在資料庫內，通常交給 OS 排程（cron / 工作排程器）或 pg_cron 擴充套件。',
      'template0 是乾淨不可修改的範本，用來建立指定編碼／定序的資料庫或還原 dump。',
      '刪掉 postgres 資料庫不會讓系統壞掉（但很多工具預設連它），不像刪 master 那樣致命。',
    ],
    cmds: { mssql: 'SELECT * FROM sys.databases;\nUSE msdb;', pg: 'SELECT datname, datistemplate, datallowconn FROM pg_database;\nCREATE DATABASE x TEMPLATE template0;' },
    quests: ['1-4', '3-1'],
  },
  {
    id: 'ssms', cat: '工具', mssql: 'SSMS / sqlcmd', pg: 'pgAdmin 4 / psql',
    analogy: 'pgAdmin ≈ SSMS（圖形介面），psql ≈ sqlcmd（命令列），但 psql 功能強大得多，是 DBA 的主要工具。',
    diff: [
      'psql 有大量反斜線 meta-command（\\l \\du \\dt \\x），它們由 psql 自己翻譯成系統 catalog 查詢，不是 SQL。',
      'SQL 敘述要以分號結尾才會送出；MSSQL 的 GO 是 SSMS/sqlcmd 的批次分隔符號，PostgreSQL 沒有 GO。',
      'Windows 的 EDB 安裝版附 pgAdmin；Linux 伺服器通常只有 psql，正式環境務必熟悉命令列。',
    ],
    cmds: { mssql: 'sqlcmd -S . -E -Q "SELECT @@VERSION"', pg: 'psql -U postgres -c "SELECT version();"\nsudo -u postgres psql    # Ubuntu peer 認證' },
    quests: ['1-9', '2-13'],
  },
  {
    id: 'service', cat: '服務', mssql: 'SQL Server Service（MSSQLSERVER）', pg: 'PostgreSQL Service',
    analogy: 'Windows：postgresql-x64-17 服務；Ubuntu：systemd 的 postgresql@17-main（實際叢集）與 postgresql（總管單元）。',
    diff: [
      'Ubuntu 的 postgresql.service 只是總管單元（ExecStart=/bin/true），永遠顯示 active (exited)，要看 postgresql@17-main 才準。',
      'PostgreSQL 是多行程架構（每個連線一個 postgres 程序），MSSQL 是單一行程多執行緒。',
      '設定分兩種生效方式：reload（SIGHUP，不中斷連線）與 restart（中斷所有連線），MSSQL 的 sp_configure + RECONFIGURE 沒有這麼明確的區分。',
    ],
    cmds: { mssql: 'Get-Service MSSQLSERVER\nRestart-Service MSSQLSERVER', pg: 'Get-Service postgresql*\nsystemctl status postgresql@17-main\npg_lsclusters' },
    quests: ['1-8', '1-10', '2-9'],
  },
  {
    id: 'files', cat: '儲存', mssql: 'MDF / NDF / LDF', pg: 'PGDATA / Relation Files / WAL（pg_wal）',
    analogy: '資料檔 ≈ base/<資料庫OID>/<relfilenode>；交易紀錄 ≈ pg_wal/ 下 16MB 的 WAL segment。',
    diff: [
      '每張表、每個索引都是獨立檔案（超過 1GB 自動切成 .1、.2 區段），不是把整個資料庫放在一個 MDF。',
      'WAL 是整個 cluster 共用的，不是每個資料庫各有一個 LDF。',
      '沒有 filegroup；要把物件放到不同磁碟用 Tablespace（本質是 pg_tblspc 下的 symbolic link）。',
      '絕對不要手動刪除 pg_wal 內的檔案來「釋放空間」，那等於刪 LDF，會造成資料庫無法啟動。',
    ],
    cmds: { mssql: 'SELECT name, physical_name, size FROM sys.database_files;', pg: "SHOW data_directory;\nSELECT pg_relation_filepath('orders');\nsudo ls -l /var/lib/postgresql/17/main" },
    quests: ['1-6', '3-5'],
  },
  {
    id: 'wal', cat: '儲存', mssql: 'Transaction Log', pg: 'WAL（Write-Ahead Log）',
    analogy: '同樣是「先寫日誌再寫資料頁」，用於當機復原、複寫與 PITR。',
    diff: [
      '沒有 Recovery Model（SIMPLE / FULL）。WAL 是否保留由 checkpoint、wal_keep_size、archive_mode 與 replication slot 決定。',
      'WAL 不需要「LOG 備份」才能截斷：checkpoint 後不再需要的 segment 會被回收；但開了 archive_mode 而 archive_command 失敗，WAL 會一直累積。',
      'replication slot 會阻止 WAL 被清除——Standby 斷線很久時，Primary 的 pg_wal 可能塞爆磁碟（第十一章事故）。',
      'wal_level（minimal / replica / logical）決定 WAL 記錄的詳細程度，變更需要 restart。',
    ],
    cmds: { mssql: 'DBCC SQLPERF(LOGSPACE);\nSELECT log_reuse_wait_desc FROM sys.databases;', pg: "SELECT pg_current_wal_lsn();\nSHOW wal_level;\nsudo du -sh /var/lib/postgresql/17/main/pg_wal" },
    quests: [],
  },
  {
    id: 'agent', cat: '維運', mssql: 'SQL Server Agent', pg: 'pg_cron / pgAgent / OS 排程（cron、systemd timer、工作排程器）',
    analogy: '沒有內建 Agent。最常見的是 OS 排程呼叫 psql / pg_dump，或在資料庫內安裝 pg_cron 擴充套件。',
    diff: [
      'pg_cron 是第三方擴充套件，需加入 shared_preload_libraries 並 restart。',
      'Job 歷史、告警不像 msdb 有統一的表，需要自己記錄或交給監控系統。',
    ],
    cmds: { mssql: 'EXEC msdb.dbo.sp_help_job;', pg: "crontab -l -u postgres\nSELECT * FROM cron.job;    -- 安裝 pg_cron 後" },
    quests: [],
  },
  {
    id: 'activity', cat: '監控', mssql: 'sys.dm_exec_requests / sp_who2', pg: 'pg_stat_activity',
    analogy: 'pg_stat_activity 一列就是一個後端程序：誰（usename）、從哪（client_addr）、在做什麼（state / query）。',
    diff: [
      'state 有 active、idle、idle in transaction、idle in transaction (aborted)。「idle in transaction」最危險：持有鎖、阻止 VACUUM 回收。',
      '查阻塞用 pg_blocking_pids(pid)；查鎖用 pg_locks（第五章）。',
      '非超級使用者看不到別人的 query 內容（顯示 <insufficient privilege>），需要 pg_read_all_stats 角色。',
      '中斷連線：pg_cancel_backend（取消目前 SQL）≈ 前端取消；pg_terminate_backend（終止連線）≈ KILL spid。',
    ],
    cmds: { mssql: 'EXEC sp_who2;\nSELECT * FROM sys.dm_exec_requests;\nKILL 53;', pg: "SELECT pid, usename, state, now() - xact_start AS xact_age, query\nFROM pg_stat_activity WHERE backend_type = 'client backend';\nSELECT pg_terminate_backend(12345);" },
    quests: ['3-12'],
  },
  {
    id: 'login', cat: '安全', mssql: 'Login / User', pg: 'Role',
    analogy: 'PostgreSQL 只有 Role：有 LOGIN 屬性的 Role ≈ Login + User；沒有 LOGIN 的 Role ≈ Database Role（群組）。',
    diff: [
      'Role 是整個 cluster 層級的，不需要在每個資料庫建立 User 對應。',
      '能不能連進某個資料庫由兩層控制：pg_hba.conf（網路／認證方式）＋ CONNECT 權限。預設 PUBLIC 擁有所有資料庫的 CONNECT！',
      'CREATE USER = CREATE ROLE ... LOGIN。',
      '沒有 Windows 驗證整合（除非設定 SSPI / GSSAPI）；Linux 本機常用 peer 認證：OS 帳號名稱 = 資料庫角色名稱。',
      'PostgreSQL 15 起，public schema 預設不再允許所有人 CREATE。',
    ],
    cmds: { mssql: "CREATE LOGIN app WITH PASSWORD='...';\nCREATE USER app FOR LOGIN app;\nALTER ROLE db_datareader ADD MEMBER app;", pg: "CREATE ROLE app LOGIN PASSWORD '...';\nGRANT CONNECT ON DATABASE crm TO app;\nGRANT USAGE ON SCHEMA sales TO app;\nGRANT SELECT ON ALL TABLES IN SCHEMA sales TO app;" },
    quests: ['3-3', '3-4', '3-13'],
  },
  {
    id: 'hba', cat: '安全', mssql: '防火牆 + 伺服器驗證模式 + Endpoint', pg: 'pg_hba.conf',
    analogy: 'pg_hba.conf 是 PostgreSQL 專屬的「誰可以從哪裡、用什麼方式連到哪個資料庫」規則表，MSSQL 沒有直接對應。',
    diff: [
      '由上而下比對，第一條符合的規則就決定結果（first match wins），後面的規則不會再看。',
      '修改後要 reload 才生效；既有連線不受影響。',
      'listen_addresses 控制「有沒有在網卡上監聽」，pg_hba.conf 控制「連進來後准不准」，兩者缺一不可。',
      'trust 代表不需要密碼，正式環境除了特殊本機情境外不應使用。',
    ],
    cmds: { mssql: '-- SQL Server Configuration Manager → TCP/IP\n-- 伺服器屬性 → 安全性 → 驗證模式', pg: 'SELECT * FROM pg_hba_file_rules;\nSELECT pg_reload_conf();' },
    quests: ['3-7', '3-8', '3-13'],
  },
  {
    id: 'config', cat: '設定', mssql: 'sp_configure / SQL Server Configuration Manager', pg: 'postgresql.conf / ALTER SYSTEM / pg_settings',
    analogy: 'ALTER SYSTEM ≈ sp_configure（寫進 postgresql.auto.conf），pg_settings ≈ sys.configurations。',
    diff: [
      '每個參數有 context：postmaster（需 restart）、sighup（reload 即可）、superuser / user（可在 session 中 SET）。',
      'pending_restart = true 代表設定檔已改但需要 restart 才生效。',
      'postgresql.auto.conf 會覆蓋 postgresql.conf 的同名參數，排查設定時兩個都要看（pg_file_settings 可一次列出）。',
      'Ubuntu 的 postgresql.conf 在 /etc/postgresql/17/main，Windows / RHEL 則在 Data Directory 內。',
    ],
    cmds: { mssql: "EXEC sp_configure 'max server memory', 8192;\nRECONFIGURE;", pg: "ALTER SYSTEM SET work_mem = '64MB';\nSELECT pg_reload_conf();\nSELECT name, setting, context, pending_restart FROM pg_settings WHERE name = 'work_mem';" },
    quests: ['3-6', '3-9', '3-10'],
  },
  {
    id: 'clustered', cat: '索引', mssql: 'Clustered Index', pg: 'Heap Table（＋CLUSTER 指令）',
    analogy: 'PostgreSQL 的資料表永遠是 Heap；Primary Key 只是一個獨立的 B-tree 索引，不決定資料實體順序。',
    diff: [
      'CLUSTER 指令只會「一次性」依索引重排資料，之後的新資料不會維持順序，而且執行時持有 ACCESS EXCLUSIVE lock。',
      'UPDATE 會產生新版本的 tuple（MVCC），所以 PG 的「更新」在物理上接近 DELETE + INSERT，這會造成 bloat。',
      'Index-Only Scan 需要 visibility map 標記頁面為 all-visible，這依賴 VACUUM。',
    ],
    cmds: { mssql: 'CREATE CLUSTERED INDEX ix ON t(id);', pg: 'CREATE INDEX ix ON t(id);\nCLUSTER t USING ix;   -- 一次性，會鎖表' },
    quests: [],
  },
  {
    id: 'plan', cat: '效能', mssql: 'Execution Plan', pg: 'EXPLAIN / EXPLAIN (ANALYZE, BUFFERS)',
    analogy: 'EXPLAIN ≈ 估計執行計畫；EXPLAIN ANALYZE ≈ 實際執行計畫（真的會執行 SQL！）。',
    diff: [
      'EXPLAIN ANALYZE 會「真的執行」語句，對 UPDATE / DELETE 使用時要包在 BEGIN ... ROLLBACK 中。',
      '沒有 Query Store（可用 pg_stat_statements 擴充套件統計 SQL）。',
      '沒有 query hint（官方不支援），調校靠統計資訊、索引與參數（如 random_page_cost、work_mem）。',
    ],
    cmds: { mssql: 'SET STATISTICS IO ON;\n-- 包含實際執行計畫', pg: 'EXPLAIN (ANALYZE, BUFFERS) SELECT ...;' },
    quests: [],
  },
  {
    id: 'reindex', cat: '維護', mssql: 'Index Rebuild / Reorganize', pg: 'REINDEX（CONCURRENTLY）',
    analogy: 'REINDEX ≈ REBUILD；PostgreSQL 沒有 REORGANIZE 對應功能。',
    diff: [
      '一般 REINDEX 會擋住該表的寫入；正式環境用 REINDEX INDEX CONCURRENTLY（PG12+），較慢但不長時間鎖表。',
      '索引 bloat 主要來自 MVCC 更新，定期 VACUUM 可減緩但無法完全消除。',
    ],
    cmds: { mssql: 'ALTER INDEX ix ON t REBUILD WITH (ONLINE = ON);', pg: 'REINDEX INDEX CONCURRENTLY ix;' },
    quests: [],
  },
  {
    id: 'stats', cat: '維護', mssql: 'UPDATE STATISTICS', pg: 'ANALYZE（Autovacuum 也會自動執行）',
    analogy: 'ANALYZE ≈ UPDATE STATISTICS，抽樣表內容更新 pg_statistic 給 Planner 使用。',
    diff: [
      'Autovacuum 背景程序會依據異動量自動 ANALYZE；大量匯入資料後建議手動 ANALYZE。',
      'default_statistics_target 控制抽樣精細度，可針對單一欄位 ALTER TABLE ... SET STATISTICS。',
    ],
    cmds: { mssql: 'UPDATE STATISTICS dbo.orders WITH FULLSCAN;', pg: 'ANALYZE orders;\nSELECT relname, last_analyze, last_autoanalyze FROM pg_stat_user_tables;' },
    quests: [],
  },
  {
    id: 'ag', cat: 'HA', mssql: 'Always On Availability Group', pg: 'Streaming Replication + HA 管理工具（Patroni 等）',
    analogy: 'Primary 透過 WAL 串流給 Standby，Standby 可唯讀查詢（hot standby）。',
    diff: [
      'Streaming Replication 是「整個 cluster」層級，無法只複寫某個資料庫（AG 可以選資料庫）。',
      'PostgreSQL 本身沒有自動 Failover 與 Listener，需要 Patroni / repmgr 等工具加上 VIP 或負載平衡器。',
      'Standby 不能寫入，也不能建立索引或額外物件。',
      'Failover 後舊 Primary 要重新加入通常需要 pg_rewind 或重建。',
    ],
    cmds: { mssql: 'SELECT * FROM sys.dm_hadr_database_replica_states;', pg: 'SELECT * FROM pg_stat_replication;   -- Primary\nSELECT * FROM pg_stat_wal_receiver;  -- Standby' },
    quests: [],
  },
  {
    id: 'logical', cat: 'HA', mssql: 'Transactional Replication', pg: 'Logical Replication（Publication / Subscription）',
    analogy: 'Publication ≈ 發行集、Subscription ≈ 訂閱，可以選擇資料表。',
    diff: [
      '需要 wal_level = logical（restart）。',
      'DDL 不會自動複寫，Schema 變更需要兩邊自行同步。',
      'Sequence 的值不會複寫，切換時要手動同步。',
    ],
    cmds: { mssql: 'EXEC sp_addpublication ...', pg: 'CREATE PUBLICATION pub FOR TABLE orders;\nCREATE SUBSCRIPTION sub CONNECTION \'...\' PUBLICATION pub;' },
    quests: [],
  },
  {
    id: 'backup', cat: '備份', mssql: 'Full / Differential Backup', pg: 'pg_basebackup（實體）/ pg_dump（邏輯）',
    analogy: 'pg_basebackup ≈ 整個 Instance 的實體備份；pg_dump ≈ 匯出單一資料庫的 SQL / 自訂格式。',
    diff: [
      'pg_basebackup 備份整個 cluster（所有資料庫），不能只備份一個資料庫。',
      'pg_dump 是邏輯備份：可跨版本還原、可只還原單一資料表，但無法做 PITR。',
      'pg_dumpall 才會包含角色與 Tablespace 等全域物件（pg_dump 不含）。',
      'PostgreSQL 17 新增 pg_basebackup --incremental + pg_combinebackup，可做增量備份（需 summarize_wal = on）。',
    ],
    cmds: { mssql: "BACKUP DATABASE crm TO DISK='D:\\bak\\crm.bak';", pg: 'pg_dump -Fc -d crm -f crm.dump\npg_basebackup -D /backup/base -Ft -z -P' },
    quests: [],
  },
  {
    id: 'logbackup', cat: '備份', mssql: 'Transaction Log Backup', pg: 'WAL Archiving（archive_command / archive_library）',
    analogy: '把每個寫滿的 WAL segment 複製到備份區，搭配 base backup 就能做 PITR。',
    diff: [
      'archive_command 必須在成功時回傳 0，且不可覆蓋已存在的檔案；失敗時 WAL 會在 pg_wal 累積。',
      'archive_mode 變更需要 restart。',
    ],
    cmds: { mssql: "BACKUP LOG crm TO DISK='...';", pg: "archive_mode = on\narchive_command = 'test ! -f /archive/%f && cp %p /archive/%f'\nSELECT * FROM pg_stat_archiver;" },
    quests: [],
  },
  {
    id: 'pitr', cat: '備份', mssql: 'Point-in-Time Restore（STOPAT）', pg: 'PITR（recovery.signal + restore_command + recovery_target_time）',
    analogy: '還原 base backup → 設定 restore_command 取回 WAL → 指定 recovery_target_time → 建立 recovery.signal 啟動。',
    diff: [
      '還原的是整個 cluster 到某個時間點，不能只還原一個資料庫（需要另開一個 cluster 還原後再 pg_dump 出單表）。',
      'PostgreSQL 12 起 recovery.conf 已移除，改寫在 postgresql.conf 並以 recovery.signal 檔觸發。',
    ],
    cmds: { mssql: "RESTORE LOG crm FROM DISK='...' WITH STOPAT='2026-12-01 10:00';", pg: "restore_command = 'cp /archive/%f %p'\nrecovery_target_time = '2026-12-01 10:00:00+08'\ntouch $PGDATA/recovery.signal" },
    quests: [],
  },
  {
    id: 'tempdb', cat: '儲存', mssql: 'TempDB', pg: 'Temporary Tables / Temporary Files（pgsql_tmp）',
    analogy: '沒有共用的 TempDB。暫存表屬於各自 session 的 pg_temp schema；排序、雜湊超過 work_mem 時會寫到暫存檔。',
    diff: [
      '不會有 TempDB 爭用（PFS/GAM contention）這類問題。',
      '暫存檔位置可用 temp_tablespaces 指定；log_temp_files 可記錄大型暫存檔，是調整 work_mem 的重要依據。',
      'MVCC 的舊版本留在資料表本身（造成 bloat），不像 RCSI 放在 TempDB 的 version store。',
    ],
    cmds: { mssql: 'SELECT * FROM tempdb.sys.dm_db_file_space_usage;', pg: 'SELECT datname, temp_files, pg_size_pretty(temp_bytes) FROM pg_stat_database;' },
    quests: [],
  },
  {
    id: 'nolock', cat: '交易', mssql: 'NOLOCK / READ UNCOMMITTED', pg: 'MVCC 與 Transaction Isolation',
    analogy: 'PostgreSQL 預設就是「讀不擋寫、寫不擋讀」，類似 MSSQL 開了 READ_COMMITTED_SNAPSHOT，不需要 NOLOCK。',
    diff: [
      'PostgreSQL 沒有 dirty read：設成 READ UNCOMMITTED 實際行為等同 READ COMMITTED。',
      '沒有 NOLOCK hint；需要時是用正確的隔離等級與短交易解決，而不是讀未提交資料。',
      '寫入與寫入仍會互相阻擋（row lock），DDL 會取得較強的表鎖。',
    ],
    cmds: { mssql: 'SELECT * FROM orders WITH (NOLOCK);', pg: 'BEGIN ISOLATION LEVEL REPEATABLE READ;\nSELECT * FROM orders;\nCOMMIT;' },
    quests: [],
  },
  {
    id: 'version', cat: '監控', mssql: 'SELECT @@VERSION', pg: 'SELECT version(); / SHOW server_version;',
    analogy: '直接對照。server_version_num（170006）方便程式判斷版本。',
    diff: [
      '版本號：17 是 Major（每年一版，需要 pg_upgrade 或 dump/restore 升級），17.6 的 .6 是 Minor（只修 bug 與安全性，替換執行檔後 restart 即可）。',
      'MSSQL 的 CU / GDR 概念 ≈ PostgreSQL 的 Minor 版本更新。',
    ],
    cmds: { mssql: 'SELECT @@VERSION;\nSELECT SERVERPROPERTY(\'ProductVersion\');', pg: 'SELECT version();\nSHOW server_version_num;\npsql --version' },
    quests: ['1-7'],
  },
  {
    id: 'size', cat: '監控', mssql: 'sp_spaceused / sys.dm_db_partition_stats', pg: 'pg_database_size / pg_total_relation_size',
    analogy: 'pg_total_relation_size = 資料 + 索引 + TOAST，最接近 sp_spaceused 的 reserved。',
    diff: [
      'pg_relation_size 只算主資料檔；pg_table_size 含 TOAST；pg_total_relation_size 再加上索引。',
      'count(*) 需要掃描整張表；估算筆數用 pg_class.reltuples 或 pg_stat_user_tables.n_live_tup。',
    ],
    cmds: { mssql: "EXEC sp_spaceused 'dbo.orders';", pg: "SELECT pg_size_pretty(pg_total_relation_size('orders'));\nSELECT pg_size_pretty(pg_database_size('orderdb'));" },
    quests: ['3-11'],
  },
];

/** MSSQL DBA 轉型必修觀念深入說明 */
export const DEEP_DIVES = [
  {
    id: 'mvcc', title: 'MVCC：為什麼 PostgreSQL 需要 VACUUM',
    body: `PostgreSQL 的每一筆資料列（tuple）都帶有 **xmin**（建立它的交易 ID）與 **xmax**（刪除／更新它的交易 ID）。

- **UPDATE 不會原地修改**：會把舊版本標記 xmax，再寫入一個新版本。
- **DELETE 不會立刻刪除**：只是標記 xmax。
- 每個查詢依據自己的 snapshot 判斷哪些版本「看得見」，所以讀不擋寫、寫不擋讀。

被所有交易都看不見的舊版本稱為 **dead tuple**。它們仍佔用資料檔空間，直到 **VACUUM** 把空間標記為可重複使用。

> MSSQL 對照：開啟 RCSI 時舊版本放在 TempDB 的 version store；PostgreSQL 則留在資料表本身，所以會產生 table bloat。`,
  },
  {
    id: 'vacuum', title: 'VACUUM、VACUUM FULL 與 Autovacuum',
    body: `- **VACUUM**：回收 dead tuple 空間供「同一張表」重用，更新 visibility map 與 free space map。只取得 SHARE UPDATE EXCLUSIVE lock，不擋一般讀寫。通常不會把空間還給 OS（只截斷表尾的空頁）。
- **VACUUM FULL**：重寫整張表，真正縮小檔案。需要 **ACCESS EXCLUSIVE lock**（讀寫都被擋）以及約一倍的額外磁碟空間。正式環境要非常小心，常見替代方案是 pg_repack（第三方工具）。
- **Autovacuum**：背景程序，當 dead tuple 數超過 \`autovacuum_vacuum_threshold (50) + autovacuum_vacuum_scale_factor (0.2) × reltuples\` 時自動 VACUUM。大表常需要調低 scale factor。
- **長時間交易（含 idle in transaction）會阻止 VACUUM 回收**：只要還有舊 snapshot 可能看得見，dead tuple 就不能清。`,
  },
  {
    id: 'walcp', title: 'WAL 與 Checkpoint',
    body: `- 所有資料變更先寫入 **WAL**，資料頁（shared_buffers 中的 dirty page）之後才寫回資料檔。
- **Checkpoint** 會把所有 dirty page 寫回磁碟，之後較舊的 WAL 就可以回收。觸發條件：\`checkpoint_timeout\`（預設 5min）或 WAL 量達到 \`max_wal_size\`（預設 1GB）。
- \`checkpoint_completion_target\`（預設 0.9）讓寫入分散在整個間隔內，避免 I/O 尖峰。
- 日誌出現 \`checkpoints are occurring too frequently\` 代表 max_wal_size 太小。
- 當機後啟動會從最後一個 checkpoint 的 REDO 點重放 WAL（crash recovery）。

> MSSQL 對照：概念與 SQL Server 的 checkpoint 相同，但 WAL 是整個 cluster 共用。`,
  },
  {
    id: 'xid', title: 'Transaction ID Wraparound 與 Freeze',
    body: `PostgreSQL 的交易 ID（XID）是 **32 位元**，以環狀比較：對任一交易而言，約 21 億個 XID 在「過去」、21 億個在「未來」。

- 如果舊資料列的 xmin 太舊而不處理，XID 繞一圈後它會突然變成「未來」→ 資料「消失」。
- **Freeze**：VACUUM 會把夠舊的 tuple 標記為 frozen，表示對所有交易永遠可見。
- \`autovacuum_freeze_max_age\`（預設 2 億）：表的 relfrozenxid 年齡超過它，即使關閉 autovacuum 也會強制觸發 anti-wraparound VACUUM。
- 接近極限時會出現 \`WARNING: database "x" must be vacuumed within N transactions\`；只剩約 300 萬時，資料庫會拒絕分配新的 XID（無法寫入），必須 VACUUM 解決。

監控：\`SELECT datname, age(datfrozenxid) FROM pg_database ORDER BY 2 DESC;\`

> MSSQL 沒有這個問題，這是轉型時最容易忽略、卻可能造成停機的觀念。`,
  },
];

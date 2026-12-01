// 第一章：PostgreSQL 新手報到

import { LX, WN, DOC, isChange, sqlUses, sqlFunc, sqlShow, metaCmd, connected, running } from './helpers.js';

export const CH1 = [
  {
    id: '1-1', chapter: 1, title: '報到第一天：確認你在哪台主機', npc: 'boss', env: 'TEST', os: 'both', xp: 60, skills: { linux: 0.3, windows: 0.3, safety: 0.4 },
    story: [
      { npc: 'boss', mood: 'normal', text: '歡迎加入 DBA 組。我們同時維運 Windows 與 Linux 上的 PostgreSQL，分成 TEST、UAT、PROD 三個環境。' },
      { npc: 'boss', mood: 'thinking', text: '第一條規矩：任何操作之前，先確認「我現在在哪台主機、用什麼身分」。很多正式環境事故，都是在錯的視窗下了對的指令。' },
      { npc: 'mentor', mood: 'happy', text: '在 MSSQL 你會先看 SSMS 左下角連到哪個 Instance，或跑 SELECT @@SERVERNAME。到這裡也一樣，只是改用 OS 指令。' },
    ],
    background: '畫面上方的環境切換器可以選擇 TEST / UAT / PROD 與 Linux / Windows。終端機的提示字元也會顯示主機名稱與身分。',
    goal: '在 **TEST** 環境的 Linux 與 Windows 主機上，分別確認主機名稱與目前登入身分。',
    knowledge: `- Linux 提示字元格式：\`使用者@主機名稱:目前目錄$\`（root 會顯示 \`#\`）。
- Windows PowerShell 提示字元顯示目前路徑：\`PS C:\\Users\\Administrator>\`。
- 主機命名慣例：本公司 Linux 為 \`pg-<環境>-01\`，Windows 為 \`WIN-PG<環境>01\`。`,
    mssql: '`SELECT @@SERVERNAME;` 與 `SELECT SUSER_SNAME();` 分別對應「主機／Instance 名稱」與「登入身分」。PostgreSQL 也有 `SELECT current_user;`，但連線前先在 OS 層確認主機更重要。',
    windows: '```\nhostname\nwhoami\n```',
    linux: '```\nhostname\nwhoami\nid\n```',
    sql: '```\nSELECT current_user, inet_server_addr();\n```',
    diff: 'Linux 的 `whoami` 只顯示帳號名稱；Windows 的 `whoami` 會顯示 `主機名稱\\帳號`。',
    risk: '綠色：唯讀指令。但「在錯的主機上執行」是最常見的事故源頭——尤其是同時開很多 SSH / RDP 視窗時。',
    docs: [{ title: 'hostname(1)', url: 'https://manpages.ubuntu.com/manpages/noble/man1/hostname.1.html' }, { title: 'whoami (Windows)', url: 'https://learn.microsoft.com/windows-server/administration/windows-commands/whoami' }],
    objectives: [
      { id: 'lh', os: 'linux', text: 'Linux：查詢主機名稱', check: (q) => q.has('hostname') },
      { id: 'lw', os: 'linux', text: 'Linux：查詢目前登入身分', check: (q) => q.has('whoami') || q.has('id') },
      { id: 'wh', os: 'windows', text: 'Windows：查詢主機名稱', check: (q) => q.has('hostname') },
      { id: 'ww', os: 'windows', text: 'Windows：查詢目前登入身分', check: (q) => q.has('whoami') },
    ],
    hints: ['切到 TEST 環境後，分別在 Linux 與 Windows 的終端機查詢「主機名稱」與「我是誰」。', '兩個作業系統都有 `hostname` 與 `whoami` 指令。', 'Linux：`hostname`、`whoami`；Windows PowerShell：`hostname`、`whoami`。'],
    summary: { points: ['每次操作前先確認主機與身分', '提示字元本身就是第一道防線'], pitfalls: ['同時開多個視窗時，在 PROD 視窗執行了 TEST 的指令'], prod: ['正式環境的終端機建議設定醒目的提示字元或背景色'], sop: ['hostname → whoami → 確認環境 → 才開始操作'] },
  },
  {
    id: '1-2', chapter: 1, title: 'Linux 安裝 PostgreSQL 17', npc: 'sa', env: 'TEST', os: 'linux', xp: 120, skills: { linux: 0.6, pg: 0.4 },
    story: [
      { npc: 'sa', mood: 'normal', text: '新的 TEST 主機 pg-test-01 已經裝好 Ubuntu 24.04 LTS，PostgreSQL 交給你。公司標準是 PostgreSQL 17。' },
      { npc: 'boss', mood: 'thinking', text: '注意：Ubuntu 官方套件庫裡的版本不一定是我們要的版本。安裝前先想清楚套件從哪裡來。' },
    ],
    background: 'Ubuntu 24.04 官方套件庫只提供 PostgreSQL 16。要安裝 17 版，需要先加入 PostgreSQL 官方的 PGDG apt 套件庫（apt.postgresql.org）。',
    goal: '在 TEST Linux 加入 PGDG 套件庫並安裝 `postgresql-17`，確認服務已啟動。',
    knowledge: `- 套件 \`postgresql-common\` 提供 Debian/Ubuntu 的叢集管理工具（pg_lsclusters、pg_ctlcluster）以及加入 PGDG 套件庫的腳本 \`/usr/share/postgresql-common/pgdg/apt.postgresql.org.sh\`。
- 安裝 \`postgresql-17\` 時會自動執行 initdb 建立叢集 **17/main** 並啟動。
- 安裝後重要路徑：
  - 設定檔：\`${LX.confDir}\`
  - 資料目錄：\`${LX.dataDir}\`
  - 執行檔：\`${LX.binDir}\`
  - 日誌：\`${LX.logFile}\``,
    mssql: 'MSSQL on Linux 也需要先加入 Microsoft 的套件庫再 `apt install mssql-server`，之後還要執行 `mssql-conf setup`。PostgreSQL 在 Ubuntu 上安裝套件時就會自動 initdb 並啟動。',
    windows: '請見下一個任務（EDB 安裝程式）。',
    linux: '```\nsudo apt install -y postgresql-common\nsudo /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh\nsudo apt install -y postgresql-17\n```\n**RHEL / Rocky 補充**：\n```\nsudo dnf install -y https://download.postgresql.org/pub/repos/yum/reporpms/EL-9-x86_64/pgdg-redhat-repo-latest.noarch.rpm\nsudo dnf -qy module disable postgresql\nsudo dnf install -y postgresql17-server\nsudo /usr/pgsql-17/bin/postgresql-17-setup initdb\nsudo systemctl enable --now postgresql-17\n```\nRHEL 系列不會自動 initdb 與啟動，且服務名稱是 `postgresql-17`、資料目錄 `/var/lib/pgsql/17/data`。',
    sql: '安裝完成後才能連線：`sudo -u postgres psql -c "SELECT version();"`',
    diff: 'Ubuntu：套件安裝即建立並啟動叢集；Windows（EDB）：圖形化精靈或無人值守模式，會建立 Windows 服務。',
    risk: '黃色：安裝套件會建立服務並占用 5432 port。正式環境安裝前要確認版本、磁碟（資料目錄應放在獨立磁碟）、時區與 locale。',
    docs: [{ title: 'PostgreSQL 官方 Ubuntu 安裝說明', url: 'https://www.postgresql.org/download/linux/ubuntu/' }, { title: 'Creating a Database Cluster', url: `${DOC}creating-cluster.html` }],
    objectives: [
      { id: 'repo', text: '加入 PostgreSQL 官方 PGDG 套件庫', check: (q) => q.has('pkg.repo') },
      { id: 'inst', text: '安裝 postgresql-17 套件', check: (q) => q.has('pkg.install', (e) => e.pkg === 'postgresql-17' && e.ok) },
      { id: 'run', text: 'PostgreSQL 服務正在執行', live: true, check: (q) => running(q.server()) },
      { id: 'chk', text: '安裝後確認叢集狀態（systemctl status 或 pg_lsclusters）', check: (q) => q.after({ type: 'pkg.install', pred: (e) => e.ok && e.pkg === 'postgresql-17' }, { type: 'service.status' }) },
    ],
    hints: ['先想想：Ubuntu 預設套件庫有 PostgreSQL 17 嗎？`apt policy postgresql-17` 可以查。', '需要 `postgresql-common` 套件提供的 PGDG 腳本，執行它之後再 `apt install`。記得安裝套件需要 sudo。', '`sudo apt install -y postgresql-common` → `sudo /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh` → `sudo apt install -y postgresql-17` → `pg_lsclusters`'],
    verify: { change: (e) => e.type === 'pkg.install' && e.ok && e.pkg === 'postgresql-17', check: (e) => e.type === 'service.status', text: '安裝後檢查叢集狀態' },
    allowRisk: ['yellow'],
    summary: { points: ['Ubuntu 預設套件庫版本與公司標準版本可能不同', 'postgresql-common 管理多版本、多叢集'], pitfalls: ['直接 apt install postgresql 會裝到 16 版', '忘記 sudo 導致 dpkg lock 權限錯誤'], prod: ['資料目錄應放在獨立磁碟', '安裝前確認 locale 與時區，initdb 之後很難變更'], sop: ['確認版本來源 → 加入套件庫 → 安裝 → pg_lsclusters / systemctl status 驗證'] },
  },
  {
    id: '1-3', chapter: 1, title: 'Windows 安裝 PostgreSQL 17', npc: 'sa', env: 'TEST', os: 'windows', xp: 100, skills: { windows: 0.6, pg: 0.4 },
    story: [
      { npc: 'sa', mood: 'normal', text: 'WIN-PGTEST01 也準備好了，EDB 的安裝程式我放在 Administrator 的 Downloads 資料夾。' },
      { npc: 'sa', mood: 'thinking', text: '我們的標準是用無人值守模式安裝，參數寫進變更單，避免每個人按精靈的選項都不一樣。' },
    ],
    background: 'Windows 版 PostgreSQL 通常使用 EnterpriseDB（EDB）提供的安裝程式，會建立 Windows 服務 `postgresql-x64-17`、資料目錄，並附上 pgAdmin。',
    goal: '在 TEST Windows 以無人值守模式安裝 PostgreSQL 17，並用 PowerShell 確認服務狀態。',
    knowledge: `- 無人值守安裝必要參數：\`--mode unattended --superpassword "<postgres 密碼>"\`，其他常用：\`--serverport 5432\`、\`--datadir\`。
- 預設路徑：\`${WN.baseDir}\`，資料目錄 \`${WN.dataDir}\`。
- 服務以 **NT AUTHORITY\\NetworkService** 身分執行。
- 安裝程式 **不會** 把 \`bin\` 加入 PATH。
- 請記住你設定的 superpassword，後續任務都會用到（模擬器的「伺服器資訊」面板也會提示）。`,
    mssql: '類似 SQL Server 安裝程式的 `/QS /ACTION=Install /ConfigurationFile=...` 無人值守安裝；服務名稱從 MSSQLSERVER 變成 postgresql-x64-17。',
    windows: '```\ncd ~\\Downloads\n.\\postgresql-17.6-1-windows-x64.exe --mode unattended --superpassword "你的密碼"\nGet-Service postgresql*\n```',
    linux: '請見上一個任務（PGDG apt）。',
    sql: '`& "C:\\Program Files\\PostgreSQL\\17\\bin\\psql.exe" -U postgres -c "SELECT version();"`',
    diff: 'Linux 安裝時本機帳號 postgres 用 peer 認證、預設沒有密碼；Windows 安裝時必須設定 postgres 的資料庫密碼，本機連線走 TCP + scram-sha-256。',
    risk: '黃色：安裝會建立服務並開放 5432 port；EDB 安裝版預設 listen_addresses = \'*\'，要靠 pg_hba.conf 與防火牆控管。',
    docs: [{ title: 'PostgreSQL Windows installers', url: 'https://www.postgresql.org/download/windows/' }, { title: 'EDB installer 命令列參數', url: 'https://www.enterprisedb.com/docs/supported-open-source/postgresql/installing/command_line_parameters/' }],
    objectives: [
      { id: 'inst', text: '以無人值守模式完成安裝', check: (q) => q.has('pkg.install', (e) => e.pkg === 'postgresql-windows' && e.ok) },
      { id: 'svc', text: '用 Get-Service 查到 PostgreSQL 服務', check: (q) => q.after({ type: 'pkg.install', pred: (e) => e.ok }, { type: 'service.status', pred: (e) => e.unit === 'cluster' }) },
      { id: 'run', text: '服務狀態為 Running', live: true, check: (q) => running(q.server()) },
    ],
    hints: ['安裝程式在 Downloads 資料夾。不加參數會開啟 GUI 精靈（模擬器不支援），要用無人值守模式。', '需要 `--mode unattended` 與 `--superpassword`。PowerShell 執行目前目錄的程式要加 `.\\`。', '`cd ~\\Downloads` → `.\\postgresql-17.6-1-windows-x64.exe --mode unattended --superpassword "Dba#Lab2026"` → `Get-Service postgresql*`'],
    allowRisk: ['yellow'],
    reactions: [{ on: (e) => e.type === 'service.status' && e.pattern && /^postgres$/i.test(e.pattern), npc: 'mentor', mood: 'thinking', text: '服務名稱不是 postgres 喔，EDB 版本的命名是 postgresql-x64-<版本>，用萬用字元查最保險。' }],
    summary: { points: ['EDB 無人值守安裝', '服務名稱 postgresql-x64-17', '安裝程式不會修改 PATH'], pitfalls: ['Get-Service postgres 查不到服務', '忘記 superpassword'], prod: ['資料目錄建議放在 D: 等非系統磁碟（--datadir）', '安裝參數寫入變更單，確保環境一致'], sop: ['準備安裝參數 → 無人值守安裝 → Get-Service 驗證 → 記錄密碼於密碼保管系統'] },
  },
  {
    id: '1-4', chapter: 1, title: '認識 Database Cluster', npc: 'mentor', env: 'TEST', os: 'both', xp: 90, skills: { pg: 0.6, linux: 0.2, windows: 0.2 },
    story: [
      { npc: 'mentor', mood: 'happy', text: '在 MSSQL，一個 Instance 底下有 master、model、msdb、tempdb 跟使用者資料庫。PostgreSQL 的對應叫做 Database Cluster。' },
      { npc: 'mentor', mood: 'thinking', text: '但別被「cluster」這個字騙了，它跟 HA 叢集一點關係都沒有。去看看剛裝好的叢集裡有哪些資料庫。' },
    ],
    background: '一個 Database Cluster = 一個資料目錄（PGDATA）＋ 一組 postgres 程序，裡面可以有多個資料庫。剛建立的叢集一定有 postgres、template0、template1 三個資料庫。',
    goal: '在 Linux 與 Windows 分別連進 PostgreSQL 列出所有資料庫，並在 Linux 用 Ubuntu 專屬工具查看叢集。',
    knowledge: `- **template1**：建立新資料庫時預設複製的範本（≈ MSSQL model）。
- **template0**：乾淨、不可連線的範本，用於指定編碼建立資料庫或還原 dump。
- **postgres**：預設管理用資料庫，本身不是系統必要元件。
- 每個連線只能進入「一個」資料庫；切換要 \`\\c 資料庫名稱\`。
- Linux 用 \`sudo -u postgres psql\` 連線（peer 認證）；Windows 用 \`psql -U postgres\`（需輸入密碼）。`,
    mssql: '`SELECT name FROM sys.databases;` → `SELECT datname FROM pg_database;` 或 psql 的 `\\l`。跨資料庫查詢 `db.schema.table` 在 PostgreSQL 不成立。',
    windows: '```\n& "C:\\Program Files\\PostgreSQL\\17\\bin\\psql.exe" -U postgres\n\\l\n```',
    linux: '```\npg_lsclusters\nsudo -u postgres psql\n\\l\n```',
    sql: '```\nSELECT datname, datistemplate, datallowconn FROM pg_database;\n```',
    diff: 'Ubuntu 支援同主機多版本、多叢集（pg_lsclusters / pg_createcluster）；Windows EDB 版一個版本對應一個服務。',
    risk: '綠色：唯讀查詢。',
    docs: [{ title: 'Architectural Fundamentals', url: `${DOC}tutorial-arch.html` }, { title: 'Template Databases', url: `${DOC}manage-ag-templatedbs.html` }],
    objectives: [
      { id: 'lc', os: 'linux', text: 'Linux：用 pg_lsclusters 查看叢集', check: (q) => q.has('service.status', (e) => e.via === 'pg_lsclusters') },
      { id: 'll', os: 'linux', text: 'Linux：列出所有資料庫（\\l 或查詢 pg_database）', check: (q) => metaCmd(q, '\\l') || sqlUses(q, 'pg_database') },
      { id: 'wl', os: 'windows', text: 'Windows：列出所有資料庫', check: (q) => metaCmd(q, '\\l') || sqlUses(q, 'pg_database') },
      { id: 'ans', type: 'answer', text: '判斷：新建立的叢集中，哪個資料庫是 CREATE DATABASE 預設複製的範本？', options: ['postgres', 'template0', 'template1', 'master'], correct: 'template1' },
    ],
    hints: ['先在 Linux 查叢集清單，再分別用 psql 連進兩台主機。', 'Linux：`pg_lsclusters`、`sudo -u postgres psql`；Windows 要用完整路徑執行 psql.exe 並指定 `-U postgres`。進入 psql 後用 meta-command 列出資料庫。', 'Linux：`sudo -u postgres psql` → `\\l`；Windows：`& "C:\\Program Files\\PostgreSQL\\17\\bin\\psql.exe" -U postgres` → 輸入安裝時的密碼 → `\\l`'],
    summary: { points: ['Cluster = 資料目錄 + 一組程序 + 多個資料庫', 'template1 ≈ model'], pitfalls: ['以為可以跨資料庫查詢', '把 cluster 誤解為 HA 叢集'], prod: ['不要在 template1 建立不必要的物件，否則每個新資料庫都會帶著'], sop: [] },
  },
  {
    id: '1-5', chapter: 1, title: '認識 PostgreSQL Process', npc: 'mentor', env: 'TEST', os: 'both', xp: 90, skills: { pg: 0.5, linux: 0.25, windows: 0.25 },
    story: [
      { npc: 'mentor', mood: 'thinking', text: 'SQL Server 是一個 sqlservr.exe 裡面跑很多執行緒；PostgreSQL 是「多行程」架構，每個連線都是一個獨立的 postgres 程序。' },
      { npc: 'sa', mood: 'normal', text: '所以在工作管理員或 ps 裡看到一堆 postgres 是正常的，不要當成異常程序砍掉。' },
    ],
    background: 'postmaster（主程序）負責監聽連線並 fork 子程序；背景程序包括 checkpointer、background writer、walwriter、autovacuum launcher、logical replication launcher。',
    goal: '在 Linux 與 Windows 的 OS 層查看 PostgreSQL 程序，並從資料庫內查詢各程序的類型。',
    knowledge: `- Linux 程序名稱會顯示角色，例如 \`postgres: 17/main: checkpointer\`、\`postgres: 17/main: ap_user orderdb 10.10.20.15(52344) idle\`。
- Windows 上全部都叫 \`postgres.exe\`，要從資料庫內的 \`pg_stat_activity.backend_type\` 判斷用途。
- \`pg_stat_activity.pid\` 就是 OS 的 PID，兩邊可以互相對照。`,
    mssql: 'MSSQL 的 SPID / session_id 是內部編號；PostgreSQL 的 pid 是真正的作業系統 PID。',
    windows: '```\nGet-Process postgres\n```',
    linux: '```\nps aux | grep postgres\nps -ef | grep postgres\n```',
    sql: "```\nSELECT pid, backend_type, usename, state FROM pg_stat_activity;\n```",
    diff: 'Linux 的 ps 可直接看到程序角色；Windows 只看到 postgres.exe，需搭配 SQL 判斷。',
    risk: '綠色：唯讀。⚠️ 不要用 kill -9 / Stop-Process 結束 postgres 程序，會觸發整個叢集的 crash recovery。',
    docs: [{ title: 'pg_stat_activity', url: `${DOC}monitoring-stats.html#MONITORING-PG-STAT-ACTIVITY-VIEW` }],
    objectives: [
      { id: 'lp', os: 'linux', text: 'Linux：查看 postgres 程序', check: (q) => q.has('proc.list') },
      { id: 'wp', os: 'windows', text: 'Windows：查看 postgres 程序', check: (q) => q.has('proc.list') },
      { id: 'bt', text: '用 SQL 查出各程序的 backend_type', check: (q) => q.sql((e) => e.relations?.includes('pg_stat_activity') && (e.resultCols?.includes('backend_type'))) },
      { id: 'ans', type: 'answer', text: '判斷：負責定期把 shared_buffers 中的 dirty page 寫回磁碟、讓舊 WAL 可以回收的是哪個程序？', options: ['walwriter', 'checkpointer', 'autovacuum launcher', 'postmaster'], correct: 'checkpointer' },
    ],
    hints: ['OS 層用列出程序的指令，再到 psql 查 pg_stat_activity。', 'Linux：`ps aux` 搭配 `grep`；Windows：`Get-Process`。SQL 要選出 `backend_type` 欄位。', 'Linux：`ps aux | grep postgres`；Windows：`Get-Process postgres`；psql：`SELECT pid, backend_type FROM pg_stat_activity;`'],
    summary: { points: ['多行程架構：一個連線一個程序', 'pid 是 OS PID'], pitfalls: ['把 postgres 子程序當成殭屍程序砍掉'], prod: ['連線數暴增時，OS 層也會看到程序數暴增，記憶體壓力隨之上升'], sop: [] },
  },
  {
    id: '1-6', chapter: 1, title: '認識 Data Directory', npc: 'boss', env: 'TEST', os: 'both', xp: 100, skills: { pg: 0.4, linux: 0.3, windows: 0.3 },
    story: [
      { npc: 'boss', mood: 'normal', text: '資料目錄是 PostgreSQL 的心臟。你要知道它在哪、裡面有什麼，更要知道哪些東西「絕對不能碰」。' },
      { npc: 'mentor', mood: 'thinking', text: '在 MSSQL 你看 MDF、LDF 放哪；PostgreSQL 是每張表一個檔案，WAL 放在 pg_wal。' },
    ],
    background: 'Ubuntu 把設定檔放在 /etc/postgresql，資料放在 /var/lib/postgresql；Windows 與 RHEL 則把設定檔與資料都放在 Data Directory。',
    goal: '用 SQL 查出資料目錄位置，並在兩個作業系統上列出它的內容。',
    knowledge: `- \`base/\`：各資料庫的資料檔（子目錄名稱是資料庫 OID）
- \`global/\`：叢集共用的系統 catalog（含 pg_control）
- \`pg_wal/\`：WAL 檔（≈ LDF），**絕對不可手動刪除**
- \`pg_tblspc/\`：Tablespace 的 symbolic link
- \`postmaster.pid\`：服務執行中才存在
- Linux 資料目錄權限是 \`700 postgres:postgres\`，一般帳號看不到內容，要 sudo。`,
    mssql: '`SELECT physical_name FROM sys.database_files;` → `SHOW data_directory;`。PostgreSQL 沒有 per-database 的 log 檔。',
    windows: `\`\`\`\nGet-ChildItem "${WN.dataDir}"\n\`\`\``,
    linux: `\`\`\`\nls -l ${LX.dataDir}          # 會 Permission denied\nsudo ls -l ${LX.dataDir}\n\`\`\``,
    sql: '```\nSHOW data_directory;\nSHOW config_file;\nSHOW hba_file;\n```',
    diff: 'Ubuntu：設定檔在 `/etc/postgresql/17/main/`；Windows：設定檔在 `data\\` 內。查 `SHOW config_file;` 最準。',
    risk: '綠色：唯讀。但 `rm`、`Remove-Item` 碰到資料目錄就是紅色重大事故。',
    docs: [{ title: 'Database File Layout', url: `${DOC}storage-file-layout.html` }],
    objectives: [
      { id: 'sd', text: '用 SQL 查出 data_directory', check: (q) => sqlShow(q, 'data_directory') || q.sql((e) => (e.resultCols || []).includes('setting') && /data_directory/.test(e.sql)) },
      { id: 'll', os: 'linux', text: 'Linux：成功列出資料目錄內容', check: (q) => q.has('fs.list', (e) => e.ok && e.path === LX.dataDir) },
      { id: 'wl', os: 'windows', text: 'Windows：列出資料目錄內容', check: (q) => q.has('fs.list', (e) => e.ok && e.path.toLowerCase() === WN.dataDir.toLowerCase()) },
      { id: 'ans', type: 'answer', text: '判斷：磁碟快滿時，下列哪一個做法是「錯誤且危險」的？', options: ['檢查 pg_wal 為何累積（archive / replication slot）', '手動刪除 pg_wal 內較舊的檔案', '查詢 pg_database_size 找出大資料庫', '清理 OS 層的舊備份檔'], correct: '手動刪除 pg_wal 內較舊的檔案' },
    ],
    hints: ['先在 psql 問資料庫「你的資料放在哪」，再到 OS 層列出那個目錄。', '`SHOW data_directory;`。Linux 一般帳號沒有權限讀取資料目錄，需要提權。', `psql：\`SHOW data_directory;\` → Linux：\`sudo ls -l ${LX.dataDir}\` → Windows：\`Get-ChildItem "${WN.dataDir}"\``],
    summary: { points: ['資料目錄結構', 'Ubuntu 設定檔與資料分開'], pitfalls: ['手動刪除 pg_wal', '改變資料目錄擁有者或權限導致無法啟動'], prod: ['資料目錄與 WAL 最好放在獨立磁碟並監控容量'], sop: [] },
  },
  {
    id: '1-7', chapter: 1, title: '確認 PostgreSQL 版本', npc: 'sec', env: 'TEST', os: 'both', xp: 70, skills: { pg: 0.5, safety: 0.2, linux: 0.15, windows: 0.15 },
    story: [
      { npc: 'sec', mood: 'normal', text: '資安盤點需要每台資料庫的精確版本，到 Minor 版號。PostgreSQL 每季都有安全性更新。' },
      { npc: 'mentor', mood: 'happy', text: '對應 SELECT @@VERSION。PostgreSQL 的 17.6：17 是大版本，.6 是小版本。' },
    ],
    background: 'Major 版本（17）每年發行一次，升級需要 pg_upgrade 或 dump/restore；Minor 版本（17.6）只包含錯誤修正與安全修補，替換執行檔並重啟即可。',
    goal: '在兩個作業系統上用 SQL 查出完整版本字串，並用另一種方式（SHOW 或用戶端版本）交叉確認。',
    knowledge: '- `SELECT version();`：完整字串含編譯資訊與平台\n- `SHOW server_version;` / `SHOW server_version_num;`（170006）\n- `psql --version` 是 **用戶端** 版本，不一定等於伺服器版本！',
    mssql: '`SELECT @@VERSION;`、`SERVERPROPERTY(\'ProductVersion\')` → `SELECT version();`、`SHOW server_version_num;`',
    windows: '```\n& "C:\\Program Files\\PostgreSQL\\17\\bin\\psql.exe" --version\n```',
    linux: '```\npsql --version\nsudo -u postgres psql -c "SELECT version();"\n```',
    sql: '```\nSELECT version();\nSHOW server_version;\n```',
    diff: 'Windows 版本字串為 `on x86_64-windows, compiled by msvc`；Ubuntu PGDG 版為 `(Ubuntu 17.6-1.pgdg24.04+1)`。',
    risk: '綠色：唯讀。',
    docs: [{ title: 'System Information Functions', url: `${DOC}functions-info.html` }, { title: 'Versioning Policy', url: 'https://www.postgresql.org/support/versioning/' }],
    objectives: [
      { id: 'lv', os: 'linux', text: 'Linux：SELECT version()', check: (q) => sqlFunc(q, 'version') },
      { id: 'wv', os: 'windows', text: 'Windows：SELECT version()', check: (q) => sqlFunc(q, 'version') },
      { id: 'x', text: '用 SHOW server_version(_num) 或 psql --version 交叉確認', check: (q) => sqlShow(q, 'server_version') || sqlShow(q, 'server_version_num') || q.has('pg.version') },
      { id: 'ans', type: 'answer', text: '判斷：從 17.5 更新到 17.6 屬於哪一種更新？', options: ['Major 升級，需要 pg_upgrade', 'Minor 更新，替換執行檔後重啟即可', '需要 dump / restore', '只需要 reload'], correct: 'Minor 更新，替換執行檔後重啟即可' },
    ],
    hints: ['兩台都要用 SQL 查版本。', '`version()` 是函數，要用 SELECT 呼叫。', '`SELECT version();`、`SHOW server_version_num;`'],
    summary: { points: ['Major vs Minor 版本', 'psql --version 是用戶端版本'], pitfalls: ['只看 psql --version 就回報伺服器版本'], prod: ['定期比對 PostgreSQL Security Advisory'], sop: [] },
  },
  {
    id: '1-8', chapter: 1, title: '確認服務狀態', npc: 'noc', env: 'TEST', os: 'both', xp: 90, skills: { linux: 0.4, windows: 0.4, trouble: 0.2 },
    story: [
      { npc: 'noc', mood: 'normal', text: '值班手冊第一步：服務狀態。我要的是「實際叢集」的狀態，不是看起來正常而已。' },
      { npc: 'sa', mood: 'thinking', text: 'Ubuntu 上有兩個 systemd 單元，postgresql 跟 postgresql@17-main。兩個都看看，你會發現差別。' },
    ],
    background: 'Ubuntu 的 `postgresql.service` 是總管單元（ExecStart=/bin/true），永遠是 active (exited)；真正的叢集是 `postgresql@17-main.service`。',
    goal: '在 Linux 分別查看兩個 systemd 單元，在 Windows 查看 PostgreSQL 服務狀態。',
    knowledge: '- `systemctl status <unit>`：顯示 Active 狀態、Main PID、程序樹與最近日誌\n- `systemctl is-active <unit>`：腳本用，回傳 active / inactive / failed\n- `pg_lsclusters`：Ubuntu 專屬，顯示 online / down\n- Windows：`Get-Service`、`sc.exe query`',
    mssql: '`Get-Service MSSQLSERVER` → `Get-Service postgresql*`；SQL Server Configuration Manager → systemctl。',
    windows: '```\nGet-Service postgresql*\nsc.exe query postgresql-x64-17\n```',
    linux: `\`\`\`\nsystemctl status postgresql\nsystemctl status ${LX.serviceUnit}\n\`\`\``,
    sql: '```\nSELECT pg_postmaster_start_time();\n```',
    diff: 'Windows 只有一個服務；Ubuntu 有總管單元與叢集單元。RHEL 的服務名稱則是 `postgresql-17`。',
    risk: '綠色：唯讀。⚠️ 在 PowerShell 中 `sc` 是 Set-Content 的別名，查服務要打 `sc.exe`。',
    docs: [{ title: 'pg_ctlcluster / systemd (Ubuntu)', url: 'https://manpages.ubuntu.com/manpages/noble/man1/pg_ctlcluster.1.html' }, { title: 'Get-Service', url: 'https://learn.microsoft.com/powershell/module/microsoft.powershell.management/get-service' }],
    objectives: [
      { id: 'lu', os: 'linux', text: 'Linux：查看總管單元 postgresql', check: (q) => q.has('service.status', (e) => e.unit === 'umbrella') },
      { id: 'lc', os: 'linux', text: `Linux：查看叢集單元 ${LX.serviceUnit}`, check: (q) => q.has('service.status', (e) => e.unit === 'cluster' && (e.via === 'status' || e.via === 'is-active')) },
      { id: 'w', os: 'windows', text: 'Windows：查看 PostgreSQL 服務狀態', check: (q) => q.has('service.status', (e) => e.unit === 'cluster') },
      { id: 'ans', type: 'answer', text: '判斷：Ubuntu 上 `systemctl status postgresql` 顯示 active (exited)，代表什麼？', options: ['資料庫一定正常運作', '資料庫已經停止', '只是總管單元的狀態，要再看 postgresql@17-main', '服務發生錯誤'], correct: '只是總管單元的狀態，要再看 postgresql@17-main' },
    ],
    hints: ['Linux 兩個單元都要看；Windows 查服務。', '`systemctl status 單元名稱`，Windows 用 `Get-Service` 搭配萬用字元。', `\`systemctl status postgresql\`、\`systemctl status ${LX.serviceUnit}\`、\`Get-Service postgresql*\``],
    summary: { points: ['Ubuntu 總管單元 vs 叢集單元'], pitfalls: ['看到 active (exited) 就以為正常', '在 PowerShell 打 sc query'], prod: ['監控腳本要檢查叢集單元或用 pg_isready'], sop: ['systemctl status postgresql@17-main / Get-Service → pg_isready → 連線測試'] },
  },
  {
    id: '1-9', chapter: 1, title: 'psql 連線方式：Socket vs TCP', npc: 'mentor', env: 'TEST', os: 'both', xp: 100, skills: { pg: 0.6, linux: 0.2, windows: 0.2 },
    story: [
      { npc: 'mentor', mood: 'thinking', text: '你在 Linux 用 sudo -u postgres psql 不用密碼，在 Windows 卻一定要輸入密碼。知道為什麼嗎？' },
      { npc: 'sec', mood: 'normal', text: '因為認證方式不同：Linux 本機走 Unix socket + peer，Windows 走 TCP + scram-sha-256。這是 pg_hba.conf 決定的。' },
    ],
    background: 'psql 未指定 -h 時，Linux 透過 Unix domain socket（/var/run/postgresql）連線，Windows 則連 localhost 的 TCP 5432。peer 認證會比對「OS 帳號名稱 = 資料庫角色名稱」。',
    goal: '分別在兩個作業系統建立連線，並用 `\\conninfo` 確認連線方式。',
    knowledge: '- `\\conninfo`：顯示目前連線的資料庫、角色、socket 或 host\n- pgAdmin（GUI）的連線參數 = Host / Port / Maintenance database / Username / Password，與 psql 的 -h -p -d -U 對應\n- `psql -h localhost` 在 Linux 會改走 TCP，此時套用 pg_hba.conf 的 host 規則（scram-sha-256），postgres 預設沒有密碼就會失敗',
    mssql: 'Windows 驗證（整合式）≈ peer 認證的概念（由 OS 身分決定）；SQL 驗證 ≈ scram-sha-256 密碼驗證。',
    windows: '```\n$env:Path += ";C:\\Program Files\\PostgreSQL\\17\\bin"\npsql -U postgres\n\\conninfo\n```',
    linux: '```\nsudo -u postgres psql\n\\conninfo\n```',
    sql: '```\nSELECT current_user, inet_server_addr(), inet_server_port();\n```',
    diff: 'Linux peer 認證不需密碼但限定 OS 帳號；Windows 預設 pg_hba 全部是 scram-sha-256。',
    risk: '綠色。⚠️ 不要為了方便把 pg_hba.conf 改成 trust。',
    docs: [{ title: 'psql', url: `${DOC}app-psql.html` }, { title: 'Peer Authentication', url: `${DOC}auth-peer.html` }],
    objectives: [
      { id: 'ls', os: 'linux', text: 'Linux：以 postgres 身分透過 Unix socket 連線', check: (q) => connected(q, (e) => e.via === 'socket' && e.user === 'postgres') },
      { id: 'lc', os: 'linux', text: 'Linux：執行 \\conninfo', check: (q) => metaCmd(q, '\\conninfo') },
      { id: 'wt', os: 'windows', text: 'Windows：透過 TCP 以 postgres 連線', check: (q) => connected(q, (e) => e.via === 'tcp' && e.user === 'postgres') },
      { id: 'wc', os: 'windows', text: 'Windows：執行 \\conninfo', check: (q) => metaCmd(q, '\\conninfo') },
    ],
    hints: ['兩邊各連一次，連上後用 psql 的 meta-command 看連線資訊。', 'Windows 可以先把 bin 加到本次視窗的 `$env:Path`，之後就能直接打 psql。', 'Linux：`sudo -u postgres psql` → `\\conninfo`；Windows：`$env:Path += ";C:\\Program Files\\PostgreSQL\\17\\bin"` → `psql -U postgres` → `\\conninfo`'],
    summary: { points: ['socket + peer vs TCP + scram', 'pgAdmin 參數與 psql 參數對應'], pitfalls: ['psql 不加 -U 會用 OS 帳號名稱當角色'], prod: ['DBA 帳號應使用個人角色登入以利稽核，而非共用 postgres'], sop: [] },
  },
  {
    id: '1-10', chapter: 1, title: '服務停止、啟動與驗證', npc: 'boss', env: 'TEST', os: 'both', xp: 140, skills: { linux: 0.35, windows: 0.35, trouble: 0.3 },
    story: [
      { npc: 'boss', mood: 'normal', text: '今晚 TEST 要做 OS 修補，SA 需要我們先停 PostgreSQL，修補完再啟動。先在 TEST 演練一次完整流程。' },
      { npc: 'boss', mood: 'thinking', text: '重點不是會打 stop / start，而是：停之前確認狀態、停之後確認真的停了、啟動後驗證「服務、連線、日誌」都正常。' },
    ],
    background: '停止服務會中斷所有連線與進行中的交易（預設 fast 模式會 rollback 未提交交易）。模擬器中停止後再用 psql 連線，會看到真實的連線錯誤。',
    goal: '在 Linux 與 Windows 各完成一次：停止服務 → 確認無法連線 → 啟動服務 → 驗證恢復。',
    knowledge: '- Linux：`sudo systemctl stop|start|restart postgresql@17-main`（或 pg_ctlcluster 17 main stop）\n- Windows：`Stop-Service` / `Start-Service` / `Restart-Service postgresql-x64-17`\n- 停機模式：smart（等連線結束）、fast（rollback 後中斷，systemd 預設）、immediate（不做 checkpoint，下次啟動要 recovery）\n- 啟動後驗證：服務狀態、`pg_isready`、psql 連線、查看日誌是否有 `database system is ready to accept connections`',
    mssql: 'SHUTDOWN WITH NOWAIT ≈ immediate；一般 Stop-Service MSSQLSERVER ≈ fast。',
    windows: '```\nStop-Service postgresql-x64-17\nGet-Service postgresql*\nStart-Service postgresql-x64-17\n```',
    linux: `\`\`\`\nsudo systemctl stop ${LX.serviceUnit}\npg_lsclusters\nsudo systemctl start ${LX.serviceUnit}\ntail -n 20 ${LX.logFile}\n\`\`\``,
    sql: '```\nSELECT pg_postmaster_start_time();\n```',
    diff: 'Linux 停止後 socket 檔消失，psql 錯誤為 "No such file or directory"；Windows 走 TCP，錯誤為 "Connection refused (0x0000274D/10061)"。',
    risk: '紅色：停止或重啟服務會中斷所有使用者。TEST 環境可以演練，PROD 必須有變更單與維護時段。',
    docs: [{ title: 'Shutting Down the Server', url: `${DOC}server-shutdown.html` }, { title: 'Starting the Database Server', url: `${DOC}server-start.html` }],
    objectives: [
      { id: 'ls', os: 'linux', text: 'Linux：停止 PostgreSQL 服務', check: (q) => q.has('service.stopped') },
      { id: 'le', os: 'linux', text: 'Linux：停止期間嘗試連線並觀察錯誤', check: (q) => q.has('psql.connect', (e) => !e.ok && e.error === 'server_down') },
      { id: 'lv', os: 'linux', text: 'Linux：重新啟動後驗證狀態', check: (q) => q.after({ type: 'service.started' }, { type: 'service.status' }) || q.after({ type: 'service.started' }, { type: 'psql.connect', pred: (e) => e.ok }) },
      { id: 'ws', os: 'windows', text: 'Windows：停止 PostgreSQL 服務', check: (q) => q.has('service.stopped') },
      { id: 'we', os: 'windows', text: 'Windows：停止期間嘗試連線並觀察錯誤', check: (q) => q.has('psql.connect', (e) => !e.ok && e.error === 'server_down') },
      { id: 'wv', os: 'windows', text: 'Windows：重新啟動後驗證狀態', check: (q) => q.after({ type: 'service.started' }, { type: 'service.status' }) || q.after({ type: 'service.started' }, { type: 'psql.connect', pred: (e) => e.ok }) },
      { id: 'up', text: '最後兩台服務都在執行中', live: true, check: (q) => running(q.server('linux')) && running(q.server('windows')) },
    ],
    hints: ['照著「確認 → 停止 → 確認停了 → 啟動 → 驗證」的順序，兩台各做一次。', '停止與啟動服務需要管理權限（Linux 要 sudo）。停止後故意用 psql 連線看看會發生什麼事。', `Linux：\`sudo systemctl stop ${LX.serviceUnit}\` → \`sudo -u postgres psql\`（失敗）→ \`sudo systemctl start ${LX.serviceUnit}\` → \`pg_lsclusters\`；Windows：\`Stop-Service postgresql-x64-17\` → \`psql -U postgres\`（失敗）→ \`Start-Service postgresql-x64-17\` → \`Get-Service postgresql*\``],
    precheck: { change: (e) => e.type === 'service.stopped', info: (e) => e.type === 'service.status', text: '停機前確認服務狀態' },
    allowRisk: ['red'],
    reactions: [
      { on: (e) => e.type === 'service.stopped' && e.env === 'TEST', npc: 'noc', mood: 'worried', text: 'NOC 告警：TEST 的 PostgreSQL 5432 port 無回應。是你在演練嗎？記得演練前先在群組通知，下次我們才不會誤判。' },
      { on: (e) => e.type === 'service.stopped' && e.env === 'PROD', npc: 'boss', mood: 'angry', text: '等一下！你剛剛停的是 PROD！立刻確認影響範圍並啟動服務，然後寫事故報告。' },
    ],
    summary: { points: ['停機前後都要驗證', 'Linux 與 Windows 連線錯誤訊息不同'], pitfalls: ['在錯的環境執行 stop', '只看 systemctl 回傳成功就結束'], prod: ['停機前通知 AP 與 NOC', '確認沒有長時間交易正在執行', '啟動後檢查日誌與 AP 連線'], sop: ['通知 → 確認連線與交易 → stop → 確認 → 維護 → start → status / pg_isready / psql / log 驗證 → 通知恢復'] },
  },
];

// 指令風險分級：green 唯讀 / blue 一般異動 / yellow Lock、效能或服務影響 / red 資料遺失或服務中斷

export const RISK_LEVELS = {
  green: { label: '唯讀', desc: '唯讀查詢，通常不異動資料，但仍需留意資源消耗' },
  blue: { label: '一般操作', desc: '可能改變設定或資料' },
  yellow: { label: '注意影響', desc: '具有 Lock、效能或服務影響' },
  red: { label: '高風險', desc: '可能造成資料遺失、服務中斷或重大事故' },
};

const r = (level, reason) => ({ level, reason });

const SQL_RULES = [
  [/^\s*drop\s+database/i, r('red', 'DROP DATABASE 會永久刪除整個資料庫（含所有資料），無法以 ROLLBACK 復原。')],
  [/^\s*drop\s+(table|schema)/i, r('red', 'DROP TABLE / SCHEMA 會永久刪除物件與資料。')],
  [/^\s*drop\s+(role|user|tablespace)/i, r('yellow', '刪除角色或 Tablespace 可能影響應用程式登入或物件存放。')],
  [/^\s*truncate/i, r('red', 'TRUNCATE 會清空整張表，且需要 ACCESS EXCLUSIVE lock。')],
  [/^\s*(delete\s+from|update)\s+(?![\s\S]*\bwhere\b)/i, r('red', '沒有 WHERE 條件的 UPDATE / DELETE 會影響整張表。')],
  [/^\s*(delete|update)\b/i, r('yellow', '資料異動會產生 Row Lock 與 WAL，並可能被複寫到 Standby。')],
  [/^\s*vacuum\b[^;]*\bfull\b/i, r('yellow', 'VACUUM FULL 會以 ACCESS EXCLUSIVE lock 重寫整張表，期間讀寫都會被阻擋，且需要額外磁碟空間。')],
  [/pg_terminate_backend/i, r('yellow', 'pg_terminate_backend 會中斷該連線，未提交的交易會被 Rollback。')],
  [/pg_cancel_backend/i, r('yellow', 'pg_cancel_backend 會取消該連線正在執行的 SQL。')],
  [/^\s*alter\s+system/i, r('blue', 'ALTER SYSTEM 會寫入 postgresql.auto.conf，下次 reload / restart 後生效。')],
  [/pg_reload_conf/i, r('blue', 'pg_reload_conf() 會讓伺服器重新讀取設定檔（不中斷連線）。')],
  [/^\s*alter\s+table\b[^;]*set\s+tablespace/i, r('yellow', 'ALTER TABLE SET TABLESPACE 會鎖表並複製整張表。')],
  [/^\s*(create|alter)\s+(unique\s+)?index(?![\s\S]*concurrently)/i, r('yellow', '一般 CREATE INDEX 會擋住該表的寫入（SHARE lock）。')],
  [/^\s*(vacuum|analyze|reindex|cluster|checkpoint)\b/i, r('yellow', '維護作業會消耗 I/O 與 CPU，正式環境需評估執行時段。')],
  [/^\s*(create|alter|grant|revoke|insert|comment|set\s+role|reset)\b/i, r('blue', '此操作會改變資料庫物件、權限或資料。')],
  [/^\s*(set|begin|start|commit|rollback|end|abort)\b/i, r('green', '工作階段或交易控制。')],
  [/^\s*(select|show|table|explain|\\)/i, r('green', '唯讀查詢或 psql 資訊指令。')],
];

const BASH_RULES = [
  [/\brm\s+(-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r)\b/i, r('red', 'rm -rf 會遞迴強制刪除，誤刪資料目錄將造成資料遺失。')],
  [/\brm\b/, r('red', 'rm 刪除檔案無法復原（Linux 沒有資源回收筒）。')],
  [/\bsystemctl\s+(stop|restart|kill)\b/, r('red', '停止或重新啟動 PostgreSQL 會中斷所有連線與進行中的交易。')],
  [/\bpg_ctl(cluster)?\b.*\b(stop|restart)\b/, r('red', '停止或重新啟動 PostgreSQL 會中斷所有連線。')],
  [/\bkill\s+(-9|-KILL|-SIGKILL)\b/, r('red', 'kill -9 會強制終止程序；對 postmaster 或 backend 使用會觸發 crash recovery。')],
  [/\bkill\b/, r('yellow', '傳送訊號給程序，可能中斷連線或觸發重新載入。')],
  [/\b(mkfs|fdisk|dd)\b/, r('red', '磁碟層級操作可能毀損資料。')],
  [/\bchmod\s+-R|\bchown\s+-R/, r('yellow', '遞迴修改權限可能讓 PostgreSQL 無法讀取資料目錄而無法啟動。')],
  [/\bsystemctl\s+(start|reload|enable|disable)\b|\bpg_ctlcluster\b.*\b(start|reload)\b/, r('blue', '服務狀態或開機設定變更。')],
  [/\bapt(-get)?\s+(install|remove|purge|upgrade|full-upgrade)\b/, r('yellow', '安裝或升級套件；升級 PostgreSQL 套件會重新啟動服務。')],
  [/\b(chmod|chown|mkdir|touch|cp|mv|tee|nano|vi|vim|export|apt\s+update|apt-get\s+update)\b|(?:^|[^2&])>(?!\s*\/dev\/null)|apt\.postgresql\.org\.sh/, r('blue', '會修改檔案、權限或環境設定。')],
];

const PS_RULES = [
  [/\bRemove-Item\b.*-Recurse|\b(rd|rmdir)\s+\/s/i, r('red', '遞迴刪除檔案無法復原。')],
  [/\b(Remove-Item|del|erase)\b/i, r('red', '刪除檔案。')],
  [/\b(Stop-Service|Restart-Service)\b|\bnet\s+stop\b|\bsc(\.exe)?\s+stop\b/i, r('red', '停止或重新啟動 PostgreSQL 服務會中斷所有連線。')],
  [/\bpg_ctl(\.exe)?\b.*\b(stop|restart)\b/i, r('red', '停止或重新啟動 PostgreSQL 會中斷所有連線。')],
  [/\bStop-Process\b|\btaskkill\b/i, r('red', '強制結束程序可能觸發 crash recovery。')],
  [/postgresql-.*windows-x64\.exe/i, r('yellow', '安裝 PostgreSQL 會建立 Windows 服務與資料目錄。')],
  [/\b(Start-Service|Set-Service)\b|\bnet\s+start\b|\bpg_ctl(\.exe)?\b.*\breload\b/i, r('blue', '服務狀態或啟動設定變更。')],
  [/\b(New-Item|Copy-Item|Move-Item|Rename-Item|Set-Content|Add-Content|Out-File|notepad|mkdir|SetEnvironmentVariable)\b|\$env:\w+\s*\+?=|>/i, r('blue', '會修改檔案或環境設定。')],
];

/**
 * mode: 'bash' | 'ps' | 'psql'；psqlBuffer 用於多行 SQL
 */
export function assessRisk(line, mode) {
  const text = String(line || '').trim();
  if (!text) return r('green', '');
  if (mode === 'psql') {
    if (/^\\!/.test(text)) return assessRisk(text.slice(2), 'bash');
    for (const [re, v] of SQL_RULES) if (re.test(text)) return v;
    return r('green', '');
  }
  // shell 內嵌 psql -c "..."
  const c = text.match(/psql(?:\.exe)?\b.*?-c\s+(["'])([\s\S]*?)\1/);
  if (c) {
    const inner = assessRisk(c[2], 'psql');
    if (inner.level !== 'green') return inner;
  }
  const rules = mode === 'ps' ? PS_RULES : BASH_RULES;
  for (const [re, v] of rules) if (re.test(text)) return v;
  return r('green', '');
}

/** 是否需要玩家確認：yellow / red 一律確認；PROD 上的 blue 也要確認 */
export function needsConfirm(risk, env) {
  if (risk.level === 'red' || risk.level === 'yellow') return true;
  return risk.level === 'blue' && env === 'PROD';
}

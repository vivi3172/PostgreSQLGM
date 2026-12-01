// 監控中心、Database Explorer、PostgreSQL 架構互動圖

import { h, clear, envBadge, fmtBytes, sparkline, mdEl } from '../dom.js';
import { effective, tableBytes, tableRowCount, dbBytes, profileOf } from '../../engine/world.js';
import { formatValue, getParam } from '../../engine/params.js';

function tile(title, value, sub, values, opts = {}) {
  return h('div', { class: `tile ${opts.bad ? 'bad' : ''}` }, h('div', { class: 'tile-k' }, title), h('div', { class: 'tile-v' }, value), sub ? h('div', { class: 'tile-sub' }, sub) : null, values ? sparkline(values, { w: 240, h: 48, max: opts.max ?? null, color: opts.color ?? 'var(--blue)', label: `${title} 趨勢` }) : null);
}

export function renderMonitor(app, root) {
  const wrap = h('div', { class: 'view monitor' });
  root.append(wrap);
  const draw = () => {
    clear(wrap);
    const s = app.server;
    const m = app.game.engine.metrics(s.id);
    const hist = app.hist[s.id] ?? [];
    const statusTxt = { running: '執行中', stopped: '已停止', failed: '啟動失敗', notinstalled: '未安裝' }[m.status];
    wrap.append(
      h('h1', { class: 'view-title' }, '監控中心 ', envBadge(s.env), ` ${s.hostname}`),
      h('p', { class: 'muted' }, '模擬監控系統（類似 Zabbix / Grafana 面板）。數值依模擬器狀態計算，會隨你的操作改變；圖表每 3 秒取樣一次。'),
      h('div', { class: 'tiles' },
        tile('Server Status', statusTxt, s.installed ? `PostgreSQL ${s.pgMajor} ・ 啟動於 ${new Date(s.service.since).toLocaleTimeString('zh-TW')}` : '尚未安裝', null, { bad: m.status !== 'running' }),
        tile('CPU', `${Math.round(hist.at(-1)?.cpu ?? m.cpu)}%`, `${s.env === 'PROD' ? 16 : 4} vCPU`, hist.map((x) => x.cpu), { max: 100, bad: m.cpu > 85 }),
        tile('Memory', `${Math.round((m.mem.used / m.mem.total) * 100)}%`, `${fmtBytes(m.mem.used)} / ${fmtBytes(m.mem.total)}（不含檔案快取）`, hist.map((x) => x.mem), { max: 100, color: 'var(--mauve)' }),
        tile('Disk Usage', `${m.disk.pct}%`, `${m.disk.mount} ${fmtBytes(m.disk.used)} / ${fmtBytes(m.disk.size)}`, hist.map((x) => x.disk), { max: 100, bad: m.disk.pct > 80, color: 'var(--peach)' }),
        tile('Active Connections', `${m.connections} / ${m.maxConnections}`, `active ${m.active} ・ idle in tx ${m.idleInTx}`, hist.map((x) => x.conn), { max: m.maxConnections || 100, bad: m.maxConnections && m.connections / m.maxConnections > 0.7, color: 'var(--green)' }),
        tile('Transactions', `${Math.round(hist.at(-1)?.tps ?? m.tps)} TPS`, '每秒交易數（估算）', hist.map((x) => x.tps), { color: 'var(--teal)' }),
        tile('Locks', `${m.locks}`, 'pg_locks 筆數（估算）', hist.map((x) => x.locks), { color: 'var(--yellow)' }),
        tile('WAL Usage', fmtBytes(m.walBytes), 'pg_wal 目錄大小', hist.map((x) => x.wal), { color: 'var(--sky)' }),
        tile('Replication Lag', '—', '未設定複寫（第九章開放）', null),
        tile('Database Size', fmtBytes(m.dbBytes), '整個 cluster（含 WAL）', hist.map((x) => x.db), { color: 'var(--lavender)' })),
      h('div', { class: 'grid two' },
        h('section', { class: 'card' }, h('h2', {}, 'AP 連線狀態'),
          m.apps.length ? h('ul', { class: 'app-list' }, ...m.apps.map((a) => h('li', { class: a.ok ? 'ok' : 'bad' }, h('strong', {}, `${a.ok ? '●' : '✕'} ${a.name}`), a.ok ? ' 新連線正常' : h('pre', { class: 'code small' }, a.error)))) : h('p', { class: 'muted' }, '此伺服器目前沒有登記的 AP。'),
          h('h2', {}, '連線（前 15 筆）'),
          s.connections.length ? h('table', { class: 'tbl' }, h('thead', {}, h('tr', {}, ...['pid', 'user', 'db', 'application', 'client', 'state'].map((c) => h('th', {}, c)))),
            h('tbody', {}, ...s.connections.slice(0, 15).map((c) => h('tr', {}, h('td', {}, c.pid), h('td', {}, c.user), h('td', {}, c.db), h('td', {}, c.app), h('td', {}, c.clientAddr ?? '[local]'), h('td', { class: c.state.startsWith('idle in') ? 'warn-text' : '' }, c.state))))) : h('p', { class: 'muted' }, '沒有連線。')),
        h('section', { class: 'card' }, h('h2', {}, 'PostgreSQL Log（最新 30 行）'), h('pre', { class: 'log-view' }, s.logs.slice(-30).map((l) => l.text).join('\n') || '（無）'))));
  };
  draw();
  return { update: draw, tick: draw };
}

export function renderExplorer(app, root) {
  const wrap = h('div', { class: 'view explorer' });
  root.append(wrap);
  const draw = () => {
    clear(wrap);
    const s = app.server;
    wrap.append(h('h1', { class: 'view-title' }, 'Database Explorer ', envBadge(s.env), ` ${s.hostname}`),
      h('p', { class: 'muted' }, '類似 pgAdmin 左側的物件樹（唯讀檢視）。這是 GUI 管理工具的視角，它看到的是已提交的 catalog；在終端機用 psql 查詢時才會受到角色權限限制。'));
    if (!s.installed || !s.catalog) { wrap.append(h('div', { class: 'card' }, '此主機尚未安裝 PostgreSQL。')); return; }
    const cat = s.catalog;
    const dbs = Object.entries(cat.databases).sort(([a], [b]) => a.localeCompare(b));
    wrap.append(h('div', { class: 'tree card' },
      h('details', { open: true }, h('summary', {}, `🗄️ Databases (${dbs.length})`),
        ...dbs.map(([n, d]) => h('details', {}, h('summary', {}, `🛢️ ${n}`, h('span', { class: 'muted' }, ` owner=${d.owner} ・ ${fmtBytes(dbBytes(d))}${d.isTemplate ? ' ・ template' : ''}`)),
          ...Object.entries(d.schemas).map(([sn, sc]) => h('details', {}, h('summary', {}, `📁 ${sn}`, h('span', { class: 'muted' }, ` owner=${sc.owner} ・ ${Object.keys(sc.tables).length} tables`)),
            ...Object.values(sc.tables).map((t) => { const b = tableBytes(t); return h('details', {}, h('summary', {}, `▦ ${t.name}`, h('span', { class: 'muted' }, ` ${tableRowCount(t).toLocaleString()} rows ・ ${fmtBytes(b.heap + b.index)}${t.tablespace ? ' ・ ts=' + t.tablespace : ''}`)),
              h('ul', { class: 'cols' }, ...t.columns.map((c) => h('li', {}, h('code', {}, c.name), ` ${c.type}${c.notnull ? ' NOT NULL' : ''}${c.pk ? ' PK' : ''}`)))); })))))),
      h('details', {}, h('summary', {}, `👤 Login/Group Roles (${Object.keys(cat.roles).filter((r) => !r.startsWith('pg_')).length})`),
        h('ul', { class: 'cols' }, ...Object.entries(cat.roles).filter(([n]) => !n.startsWith('pg_')).map(([n, r]) => h('li', {}, h('code', {}, n), ` ${r.login ? 'LOGIN' : 'NOLOGIN'}${r.super ? ' SUPERUSER' : ''}${r.createdb ? ' CREATEDB' : ''}${r.memberOf.length ? ` ・ member of ${r.memberOf.join(', ')}` : ''}`)))),
      h('details', {}, h('summary', {}, `💽 Tablespaces (${Object.keys(cat.tablespaces).length})`),
        h('ul', { class: 'cols' }, ...Object.entries(cat.tablespaces).map(([n, t]) => h('li', {}, h('code', {}, n), ` owner=${t.owner}${t.location ? ` ・ ${t.location}` : ''}`))))));
  };
  draw();
  return { update: draw };
}

// ------------------------------------------------------------ 架構互動圖

const ARCH = [
  { id: 'client', x: 20, y: 30, w: 150, h: 54, label: 'Client（AP / psql）', group: 'client', desc: '應用程式或 psql 透過 TCP（host）或 Unix socket（local）連線。連線前會經過 listen_addresses 與 pg_hba.conf。', mssql: 'SSMS / 應用程式連線', cmd: 'psql -h host -U user -d db' },
  { id: 'postmaster', x: 230, y: 30, w: 170, h: 54, label: 'postmaster', group: 'proc', desc: '主程序：監聽連線、為每個連線 fork 一個 backend、管理所有背景程序。PID 寫在 postmaster.pid。', mssql: 'sqlservr.exe（但 MSSQL 是單一程序多執行緒）', cmd: 'ps -ef | grep postgres' },
  { id: 'backend', x: 460, y: 30, w: 170, h: 54, label: 'backend × N', group: 'proc', desc: '每個連線一個 postgres 程序，負責解析、規劃、執行 SQL。pg_stat_activity 每一列就是一個 backend。', mssql: 'session / worker thread（SPID）', cmd: 'SELECT * FROM pg_stat_activity;' },
  { id: 'shared', x: 230, y: 130, w: 400, h: 120, label: 'Shared Memory', group: 'mem', desc: '所有程序共用的記憶體：shared_buffers（資料頁快取）、WAL buffers、lock table 等。shared_buffers 需要 restart 才能變更。', mssql: 'Buffer Pool', cmd: 'SHOW shared_buffers;' },
  { id: 'sb', x: 250, y: 175, w: 170, h: 54, label: 'shared_buffers', group: 'mem', desc: '資料頁快取。PostgreSQL 同時依賴 OS 檔案快取（double buffering），一般建議約為記憶體的 25%。', mssql: 'Buffer Pool（max server memory）', cmd: "SELECT name, setting, unit FROM pg_settings WHERE name = 'shared_buffers';" },
  { id: 'walbuf', x: 440, y: 175, w: 170, h: 54, label: 'WAL buffers', group: 'mem', desc: '交易紀錄先寫入 WAL buffers，COMMIT 時由 backend 或 walwriter flush 到 pg_wal。', mssql: 'Log Buffer', cmd: 'SHOW wal_buffers;' },
  { id: 'ckpt', x: 20, y: 300, w: 150, h: 46, label: 'checkpointer', group: 'bg', desc: '定期（checkpoint_timeout / max_wal_size）把所有 dirty page 寫回資料檔，之後舊的 WAL 就可以回收。', mssql: 'CHECKPOINT', cmd: 'CHECKPOINT;' },
  { id: 'bgw', x: 180, y: 300, w: 150, h: 46, label: 'background writer', group: 'bg', desc: '在背景少量寫出 dirty page，減少 backend 自己寫磁碟的機會。', mssql: 'Lazy Writer', cmd: 'SELECT * FROM pg_stat_bgwriter;' },
  { id: 'walw', x: 340, y: 300, w: 150, h: 46, label: 'walwriter', group: 'bg', desc: '定期把 WAL buffers 寫入 pg_wal（非同步提交時特別重要）。', mssql: 'Log Writer', cmd: 'SHOW wal_writer_delay;' },
  { id: 'av', x: 500, y: 300, w: 150, h: 46, label: 'autovacuum', group: 'bg', desc: 'autovacuum launcher 依異動量啟動 worker 執行 VACUUM / ANALYZE，回收 dead tuple、更新統計、防止 XID wraparound。', mssql: '（無對應；統計自動更新 + Ghost Cleanup 的綜合）', cmd: 'SELECT relname, n_dead_tup, last_autovacuum FROM pg_stat_user_tables;' },
  { id: 'lrl', x: 660, y: 300, w: 150, h: 46, label: 'logical rep launcher', group: 'bg', desc: '管理 Logical Replication 的 apply worker（有訂閱時才會工作）。', mssql: 'Distribution Agent', cmd: 'SELECT * FROM pg_stat_subscription;' },
  { id: 'data', x: 120, y: 410, w: 200, h: 54, label: 'Data Files（base/）', group: 'disk', desc: '每張表、每個索引一個檔案（1GB 分段），位於 base/<資料庫OID>/。', mssql: 'MDF / NDF', cmd: 'SHOW data_directory;' },
  { id: 'wal', x: 360, y: 410, w: 200, h: 54, label: 'WAL（pg_wal/）', group: 'disk', desc: '16MB 的 WAL segment。用於 crash recovery、複寫與 PITR。不可手動刪除。', mssql: 'LDF（Transaction Log）', cmd: 'SELECT pg_current_wal_lsn();' },
  { id: 'log', x: 600, y: 410, w: 200, h: 54, label: 'Server Log', group: 'disk', desc: 'Ubuntu：/var/log/postgresql；Windows：data\\log。錯誤、慢查詢、checkpoint 紀錄都在這裡。', mssql: 'ERRORLOG', cmd: 'tail -n 50 /var/log/postgresql/postgresql-17-main.log' },
];
const EDGES = [['client', 'postmaster'], ['postmaster', 'backend'], ['backend', 'sb'], ['backend', 'walbuf'], ['walbuf', 'wal'], ['sb', 'data'], ['ckpt', 'data'], ['bgw', 'data'], ['walw', 'wal'], ['backend', 'log']];

export function renderArchitecture(app, root) {
  const wrap = h('div', { class: 'view arch' });
  root.append(wrap);
  let sel = app._archSel ?? 'postmaster';
  const draw = () => {
    clear(wrap);
    const s = app.server;
    const running = s.service.state === 'running';
    const live = {
      backend: running ? `${s.connections.length} 個連線` : '—',
      sb: running ? formatValue(getParam('shared_buffers'), effective(s, 'shared_buffers')) : '—',
      postmaster: running ? `PID ${s.service.pid}` : s.installed ? '未執行' : '未安裝',
      wal: s.installed ? fmtBytes(app.game.engine.metrics(s.id).walBytes) : '—',
      data: s.installed ? fmtBytes(app.game.engine.metrics(s.id).dbBytes) : '—',
    };
    const node = (n) => `<g class="an an-${n.group} ${sel === n.id ? 'sel' : ''} ${running ? 'live' : 'down'}" data-id="${n.id}" tabindex="0" role="button" aria-label="${n.label}"><rect x="${n.x}" y="${n.y}" width="${n.w}" height="${n.h}" rx="8"/><text x="${n.id === 'shared' ? n.x + 12 : n.x + n.w / 2}" y="${n.id === 'shared' ? n.y + 20 : n.y + (live[n.id] ? n.h / 2 - 4 : n.h / 2 + 5)}" text-anchor="${n.id === 'shared' ? 'start' : 'middle'}">${n.label}</text>${live[n.id] ? `<text class="an-live" x="${n.x + n.w / 2}" y="${n.y + n.h / 2 + 14}" text-anchor="middle">${live[n.id]}</text>` : ''}</g>`;
    const c = (id) => { const n = ARCH.find((x) => x.id === id); return [n.x + n.w / 2, n.y + n.h / 2]; };
    const edges = EDGES.map(([a, b]) => { const [x1, y1] = c(a); const [x2, y2] = c(b); return `<line class="edge ${running ? 'flow' : ''}" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}"/>`; }).join('');
    const svg = `<svg viewBox="0 0 830 480" class="arch-svg" role="group" aria-label="PostgreSQL 架構圖">${edges}${ARCH.filter((n) => n.id === 'shared').map(node).join('')}${ARCH.filter((n) => n.id !== 'shared').map(node).join('')}<text class="arch-label" x="20" y="285">Background Processes</text><text class="arch-label" x="20" y="400">Disk（${profileOf(s).dataDir}）</text></svg>`;
    const info = ARCH.find((n) => n.id === sel);
    const holder = h('div', { class: 'arch-wrap card', html: svg });
    holder.addEventListener('click', (e) => { const g = e.target.closest('[data-id]'); if (g) { sel = g.dataset.id; app._archSel = sel; draw(); } });
    holder.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { const g = e.target.closest('[data-id]'); if (g) { e.preventDefault(); sel = g.dataset.id; app._archSel = sel; draw(); } } });
    wrap.append(h('h1', { class: 'view-title' }, 'PostgreSQL 架構互動圖 ', envBadge(s.env), ` ${s.hostname}`),
      h('p', { class: 'muted' }, '點選元件查看說明與 MSSQL 對照。圖中數值來自目前選擇的模擬伺服器；服務停止時資料流會停止。'),
      h('div', { class: 'arch-layout' }, holder,
        h('div', { class: 'card arch-info' }, h('h2', {}, info.label), mdEl(info.desc), h('p', {}, h('strong', {}, 'MSSQL 對照：'), info.mssql), h('pre', { class: 'code' }, info.cmd))));
  };
  draw();
  return { update: draw };
}

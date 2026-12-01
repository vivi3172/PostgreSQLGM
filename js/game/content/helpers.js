// 任務內容共用的判斷輔助函式（皆以模擬器語意事件判斷）

import { linuxProfile, windowsProfile } from '../../engine/profiles.js';

export const LX = linuxProfile();
export const WN = windowsProfile();

export const DOC = 'https://www.postgresql.org/docs/17/';

/** 是否為會改變狀態的指令事件 */
export const isChange = (e) => e.type === 'cmd' && ['blue', 'yellow', 'red'].includes(e.risk);

export const sqlUses = (q, rel) => q.sql((e) => e.relations?.includes(rel));
export const sqlFunc = (q, fn) => q.sql((e) => e.funcs?.includes(fn));
export const sqlShow = (q, name) => q.sql((e) => e.show === name);
export const metaCmd = (q, cmd) => q.has('psql.meta', (e) => e.cmd === cmd);
export const connected = (q, pred = () => true) => q.has('psql.connect', (e) => e.ok && pred(e));

export const sameKey = (a, b, os) => (os === 'windows' ? String(a).toLowerCase() === String(b).toLowerCase() : a === b);

export const running = (s) => s?.installed && s.service.state === 'running';

export const db = (s, name) => s?.catalog?.databases?.[name];
export const role = (s, name) => s?.catalog?.roles?.[name];

// 時間戳記與 interval 型別（讓 now() - query_start 這類監控查詢可以運作）

import { fmtPgTsTz } from '../util.js';

export class Ts {
  constructor(ms) { this.ms = ms; }
  toString() { return fmtPgTsTz(this.ms); }
}

export class Interval {
  constructor(ms) { this.ms = ms; }
  toString() {
    let ms = Math.abs(this.ms);
    const sign = this.ms < 0 ? '-' : '';
    const days = Math.floor(ms / 86400000);
    ms -= days * 86400000;
    const h = Math.floor(ms / 3600000);
    ms -= h * 3600000;
    const m = Math.floor(ms / 60000);
    ms -= m * 60000;
    const s = Math.floor(ms / 1000);
    const us = Math.round((ms - s * 1000) * 1000);
    const time = `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}${us ? '.' + String(us).padStart(6, '0') : ''}`;
    return `${sign}${days ? `${days} day${days > 1 ? 's' : ''} ` : ''}${time}`;
  }
}

const UNIT_MS = {
  microsecond: 0.001, microseconds: 0.001, us: 0.001,
  millisecond: 1, milliseconds: 1, ms: 1,
  second: 1000, seconds: 1000, sec: 1000, secs: 1000, s: 1000,
  minute: 60000, minutes: 60000, min: 60000, mins: 60000, m: 60000,
  hour: 3600000, hours: 3600000, h: 3600000, hr: 3600000, hrs: 3600000,
  day: 86400000, days: 86400000, d: 86400000,
  week: 604800000, weeks: 604800000,
};

export function parseInterval(text) {
  const s = String(text).trim().toLowerCase();
  const hms = s.match(/^(-?)(\d+):(\d{2})(?::(\d{2}(?:\.\d+)?))?$/);
  if (hms) {
    const v = (Number(hms[2]) * 3600 + Number(hms[3]) * 60 + Number(hms[4] || 0)) * 1000;
    return new Interval(hms[1] ? -v : v);
  }
  let total = 0;
  const re = /(-?\d+(?:\.\d+)?)\s*([a-z]+)/g;
  let m;
  let any = false;
  while ((m = re.exec(s))) {
    const u = UNIT_MS[m[2]];
    if (u === undefined) return null;
    total += Number(m[1]) * u;
    any = true;
  }
  return any ? new Interval(total) : null;
}

export function toComparable(v) {
  if (v instanceof Ts || v instanceof Interval) return v.ms;
  return v;
}

import { Engine } from '../js/engine/index.js';

export const BS = '\\';

export function newEngine() {
  let t = Date.UTC(2026, 11, 1, 1, 0, 0);
  return new Engine(null, { clock: () => (t += 1000) });
}

/** 執行多行輸入，回傳所有輸出文字（含 cls 標記） */
export function run(session, ...lines) {
  const out = [];
  for (const l of lines) {
    const r = session.exec(l);
    for (const x of r.lines) out.push({ ...x, input: l });
  }
  return out;
}

export const text = (out) => out.map((x) => x.text).join('\n');
export const errs = (out) => out.filter((x) => x.cls === 'err').map((x) => x.text).join('\n');
export const sims = (out) => out.filter((x) => x.cls === 'sim').map((x) => x.text).join('\n');

export function installLinuxTest(engine) {
  const s = engine.newSession('TEST-linux');
  run(s, 'sudo apt install -y postgresql-common', 'sudo /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y', 'sudo apt install -y postgresql-17');
  return s;
}

export function installWindowsTest(engine, pw = 'Dba#Lab2026') {
  const s = engine.newSession('TEST-windows');
  run(s, 'cd Downloads', `.${BS}postgresql-17.6-1-windows-x64.exe --mode unattended --superpassword "${pw}"`, 'cd ~');
  return s;
}

export function memoryStorage() {
  const m = new Map();
  return { get: (k) => m.get(k) ?? null, set: (k, v) => { m.set(k, v); return true; }, remove: (k) => m.delete(k), map: m };
}

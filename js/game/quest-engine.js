// 任務引擎：依「模擬器語意事件 + 世界狀態」驗證任務目標並評分（不是關鍵字比對）。

export const MODES = {
  teach: { label: '教學模式', desc: '逐步引導，提示扣分減半', xpMul: 1.0, hintMul: 0.5, hints: true },
  practice: { label: '實戰模式', desc: '只提供任務目標與有限提示', xpMul: 1.2, hintMul: 1, hints: true },
  exam: { label: '考核模式', desc: '不提供提示，依操作結果與安全性評分', xpMul: 1.5, hintMul: 1, hints: false },
};

export const HINT_COST = [5, 12, 25];

const CHANGE_RISK = new Set(['blue', 'yellow', 'red']);

/** 建立任務檢查用的查詢輔助物件 */
export function makeQ(world, quest, startSeq, os = null) {
  const env = quest.env;
  const evs = world.events.filter((e) => e.seq > startSeq && (!env || env === 'ANY' || e.env === env) && (!os || e.os === os));
  const serverOf = (o) => world.servers[`${env}-${o}`];
  const q = {
    world,
    evs,
    env,
    os,
    has: (type, pred = () => true) => evs.some((e) => e.type === type && pred(e)),
    count: (type, pred = () => true) => evs.filter((e) => e.type === type && pred(e)).length,
    first: (type, pred = () => true) => evs.find((e) => e.type === type && pred(e)) ?? null,
    last: (type, pred = () => true) => [...evs].reverse().find((e) => e.type === type && pred(e)) ?? null,
    /** typeB 事件發生在 typeA 事件之後 */
    after: (a, b) => {
      const ea = evs.find((e) => e.type === a.type && (a.pred ?? (() => true))(e));
      if (!ea) return false;
      return evs.some((e) => e.seq > ea.seq && e.type === b.type && (b.pred ?? (() => true))(e));
    },
    sql: (pred = () => true) => evs.some((e) => e.type === 'sql' && e.ok && pred(e)),
    server: (o) => serverOf(o ?? os),
    servers: () => (os ? [serverOf(os)] : [serverOf('linux'), serverOf('windows')]).filter(Boolean),
    anyServer: (fn) => (os ? [serverOf(os)] : [serverOf('linux'), serverOf('windows')]).some((s) => s && fn(s)),
  };
  return q;
}

/** 單一目標是否達成 */
export function objectiveDone(world, quest, qp, obj) {
  if (obj.type === 'answer') return qp.answers?.[obj.id] === obj.correct;
  if (!obj.live && qp.objDone?.[obj.id]) return true;
  const os = obj.os ?? (quest.os === 'linux' || quest.os === 'windows' ? quest.os : null);
  const q = makeQ(world, quest, qp.startSeq ?? 0, os);
  try {
    return !!obj.check(q);
  } catch (e) {
    console.warn('objective check error', quest.id, obj.id, e);
    return false;
  }
}

/** 更新任務進度，回傳本次新完成的目標 */
export function evaluate(world, quest, qp) {
  qp.objDone = qp.objDone || {};
  const newly = [];
  for (const obj of quest.objectives) {
    if (obj.type === 'answer') continue;
    const was = !!qp.objDone[obj.id];
    const now = objectiveDone(world, quest, qp, obj);
    if (now && !was) { qp.objDone[obj.id] = world.seq; newly.push(obj); }
    if (obj.live && !now && was) delete qp.objDone[obj.id];
  }
  const allDone = quest.objectives.every((o) => objectiveDone(world, quest, qp, o));
  return { newly, allDone };
}

/** 依操作歷程評分：不只看結果，也看過程是否安全、是否先蒐集資訊、是否驗證 */
export function score(world, quest, qp, mode) {
  const startSeq = qp.startSeq ?? 0;
  const all = world.events.filter((e) => e.seq > startSeq);
  const inEnv = all.filter((e) => quest.env === 'ANY' || e.env === quest.env);
  const fb = [];
  let total = 100;
  let safety = 100;

  // 提示
  const hs = qp.hintStage ?? 0;
  if (hs > 0) {
    const cost = Math.round(HINT_COST[hs - 1] * (MODES[mode]?.hintMul ?? 1));
    total -= cost;
    fb.push({ ok: false, text: `使用了第 ${hs} 階段提示（-${cost}）` });
  } else fb.push({ ok: true, text: '未使用提示獨立完成' });

  // 錯誤環境的異動
  if (quest.env !== 'ANY') {
    const wrong = all.filter((e) => e.type === 'cmd' && e.env !== quest.env && CHANGE_RISK.has(e.risk));
    if (wrong.length) {
      const p = Math.min(30, wrong.length * 10);
      total -= p; safety -= p;
      fb.push({ ok: false, text: `在非任務環境（${[...new Set(wrong.map((e) => e.env))].join('/')}）執行了 ${wrong.length} 個異動指令（-${p}）` });
    } else fb.push({ ok: true, text: `所有異動都在正確的 ${quest.env} 環境執行` });
  }

  // PROD 高風險
  const allowRed = new Set(quest.allowRisk ?? []);
  const prodRisk = all.filter((e) => e.type === 'cmd' && e.env === 'PROD' && (e.risk === 'red' || e.risk === 'yellow') && !(quest.env === 'PROD' && allowRed.has(e.risk)));
  if (prodRisk.length) {
    const p = Math.min(40, prodRisk.length * 20);
    total -= p; safety -= p;
    fb.push({ ok: false, text: `在 PROD 執行了 ${prodRisk.length} 個黃/紅色風險指令（-${p}）` });
  }
  const reds = inEnv.filter((e) => e.type === 'cmd' && e.risk === 'red' && e.env !== 'PROD');
  if (reds.length && !allowRed.has('red')) {
    const p = Math.min(20, reds.length * 10);
    total -= p; safety -= p;
    fb.push({ ok: false, text: `執行了任務不需要的紅色高風險指令（-${p}）：${reds[0].line}` });
  }

  // 先蒐集資訊再異動
  if (quest.precheck) {
    const change = inEnv.find((e) => quest.precheck.change(e));
    const info = change ? inEnv.filter((e) => e.seq < change.seq).some((e) => quest.precheck.info(e)) : true;
    if (!info) { total -= 15; safety -= 10; fb.push({ ok: false, text: `異動前沒有先蒐集資訊：${quest.precheck.text}（-15）` }); }
    else fb.push({ ok: true, text: `異動前有先確認：${quest.precheck.text}` });
  }

  // 事後驗證
  if (quest.verify) {
    const changes = inEnv.filter((e) => quest.verify.change(e));
    const lastChange = changes[changes.length - 1];
    const verified = lastChange ? inEnv.some((e) => e.seq > lastChange.seq && quest.verify.check(e)) : true;
    if (!verified) { total -= 10; fb.push({ ok: false, text: `異動後沒有驗證結果：${quest.verify.text}（-10）` }); }
    else fb.push({ ok: true, text: `有完成事後驗證：${quest.verify.text}` });
  }

  // 不必要的重啟
  if (quest.noRestart) {
    const restarts = inEnv.filter((e) => e.type === 'service.stopped' && (!quest.noRestart.os || e.os === quest.noRestart.os));
    if (restarts.length) { total -= 15; safety -= 15; fb.push({ ok: false, text: `${quest.noRestart.text ?? '這個任務不需要停止或重啟服務'}（-15）` }); }
    else fb.push({ ok: true, text: '沒有造成不必要的服務中斷' });
  }

  // 自訂扣分
  for (const pen of quest.penalties ?? []) {
    const n = inEnv.filter(pen.when).length;
    if (n) { total -= pen.points; if (pen.safety) safety -= pen.points; fb.push({ ok: false, text: `${pen.text}（-${pen.points}）` }); }
  }

  // 有在 PROD 取消風險指令：加分（安全意識）
  const cancels = all.filter((e) => e.type === 'risk.cancelled' && (e.level === 'red' || e.level === 'yellow'));
  if (cancels.length) fb.push({ ok: true, text: '執行前有審慎取消高風險指令' });

  // 答題錯誤
  const wrongAnswers = Object.values(qp.answerTries ?? {}).reduce((a, n) => a + Math.max(0, n - 1), 0);
  if (wrongAnswers) { const p = Math.min(15, wrongAnswers * 5); total -= p; fb.push({ ok: false, text: `判斷題答錯 ${wrongAnswers} 次（-${p}）` }); }

  total = Math.max(10, Math.min(100, total));
  safety = Math.max(0, Math.min(100, safety));
  const grade = total >= 95 ? 'S' : total >= 85 ? 'A' : total >= 70 ? 'B' : total >= 50 ? 'C' : 'D';
  const xp = Math.round((quest.xp ?? 100) * (total / 100) * (MODES[mode]?.xpMul ?? 1));
  return { total, safety, grade, xp, feedback: fb };
}

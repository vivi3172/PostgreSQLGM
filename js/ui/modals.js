// 對話框：高風險指令確認、檔案編輯器（nano / vi / notepad）、一般訊息

import { h, envBadge, riskBadge } from './dom.js';
import { RISK_LEVELS } from '../engine/risk.js';

function dialog(cls, ...content) {
  const d = h('dialog', { class: `modal ${cls}` }, ...content);
  document.body.append(d);
  d.addEventListener('close', () => setTimeout(() => d.remove(), 0));
  d.showModal();
  return d;
}

/** 高風險指令確認：PROD 的紅色操作必須輸入主機名稱 */
export function confirmRisk({ risk, server, line, mode }) {
  return new Promise((resolve) => {
    const needType = server.env === 'PROD' && risk.level === 'red';
    const input = needType ? h('input', { class: 'confirm-input', placeholder: server.hostname, 'aria-label': '輸入主機名稱以確認' }) : null;
    const okBtn = h('button', { class: `btn btn-${risk.level === 'red' ? 'danger' : 'warn'}`, disabled: needType, onclick: () => { done(true); } }, '我已評估影響，執行');
    const cancelBtn = h('button', { class: 'btn', onclick: () => done(false) }, '取消（建議先確認）');
    if (input) input.addEventListener('input', () => { okBtn.disabled = input.value.trim() !== server.hostname; });
    const d = dialog(`risk-dialog lv-${risk.level}`,
      h('h2', {}, '⚠ 執行前風險確認'),
      h('div', { class: 'risk-row' }, riskBadge(risk.level), h('span', {}, RISK_LEVELS[risk.level].desc)),
      h('div', { class: 'risk-target' }, envBadge(server.env), h('strong', {}, server.hostname), h('span', { class: 'muted' }, ` ${server.os === 'linux' ? 'Linux' : 'Windows'} ・ ${mode === 'psql' ? 'psql' : mode === 'ps' ? 'PowerShell' : 'Bash'}`)),
      h('pre', { class: 'code risk-cmd' }, line),
      h('p', { class: 'risk-reason' }, risk.reason),
      h('ul', { class: 'checklist' },
        h('li', {}, '這是正確的主機與環境嗎？'),
        h('li', {}, '影響範圍（連線、Lock、服務中斷、資料）已評估？'),
        h('li', {}, server.env === 'PROD' ? '有變更單、維護時段與回復計畫嗎？' : '測試前是否已通知相關人員？')),
      needType ? h('label', { class: 'confirm-label' }, `這是 PROD 的高風險操作。請輸入主機名稱「${server.hostname}」以確認：`, input) : null,
      h('div', { class: 'modal-actions' }, cancelBtn, okBtn));
    let settled = false;
    function done(v) { if (settled) return; settled = true; resolve(v); d.close(); }
    d.addEventListener('cancel', (e) => { e.preventDefault(); done(false); });
    (input ?? cancelBtn).focus();
  });
}

/** 檔案編輯器 */
export function openEditor(editor, onDone) {
  const ta = h('textarea', { class: 'editor-ta', spellcheck: 'false', 'aria-label': `編輯 ${editor.path}` });
  ta.value = editor.content;
  ta.readOnly = !!editor.readonly;
  const status = h('div', { class: 'editor-status' }, editor.readonly ? `[ 檔案為唯讀：${editor.user} 沒有寫入權限 ]` : '^S 儲存　Esc 關閉　（模擬 nano / notepad）');
  let dirty = false;
  ta.addEventListener('input', () => { dirty = true; });
  const save = () => {
    const r = editor.save(ta.value);
    status.textContent = r.message;
    status.className = `editor-status ${r.ok ? 'ok' : 'err'}`;
    if (r.ok) dirty = false;
    return r;
  };
  const close = () => {
    if (dirty && !editor.readonly && !window.confirm('檔案尚未儲存，確定要放棄修改嗎？')) return;
    d.close();
    onDone?.(dirty ? '[ 未儲存變更 ]' : lastMsg ?? '[ 已關閉編輯器 ]');
  };
  let lastMsg = null;
  const d = dialog('editor-dialog',
    h('div', { class: 'editor-head' }, h('strong', {}, editor.title), h('span', { class: 'muted' }, editor.path)),
    ta,
    status,
    h('div', { class: 'modal-actions' },
      h('button', { class: 'btn', onclick: close }, '關閉'),
      editor.readonly ? null : h('button', { class: 'btn btn-primary', onclick: () => { const r = save(); lastMsg = r.message; } }, '儲存 (Ctrl+S)')));
  ta.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && (e.key === 's' || e.key === 'S' || e.key === 'o' || e.key === 'O')) { e.preventDefault(); if (!editor.readonly) { const r = save(); lastMsg = r.message; } }
    if (e.key === 'Tab') { e.preventDefault(); const s = ta.selectionStart; ta.setRangeText('\t', s, ta.selectionEnd, 'end'); dirty = true; }
  });
  d.addEventListener('cancel', (e) => { e.preventDefault(); close(); });
  ta.focus();
}

export function alertDialog(title, body, actions = []) {
  return new Promise((resolve) => {
    const d = dialog('info-dialog', h('h2', {}, title), body instanceof Node ? body : h('p', {}, body),
      h('div', { class: 'modal-actions' }, ...(actions.length ? actions : [{ label: '確定', value: true, primary: true }]).map((a) => h('button', { class: `btn ${a.primary ? 'btn-primary' : a.danger ? 'btn-danger' : ''}`, onclick: () => { resolve(a.value); d.close(); } }, a.label))));
    d.addEventListener('cancel', () => resolve(null));
  });
}

// 互動式終端機元件：歷史紀錄、Tab 補全、Ctrl+L / Ctrl+C、密碼遮罩、風險確認

import { h, clear } from './dom.js';

const MAX_LINES = 3000;

export class TerminalView {
  constructor(app, session, { title = '' } = {}) {
    this.app = app;
    this.session = session;
    this.title = title;
    this.hist = [];
    this.hIdx = 0;
    this.busy = false;
    this.out = h('div', { class: 'term-out', role: 'log', 'aria-live': 'off' });
    this.promptEl = h('span', { class: 'term-prompt' });
    this.input = h('input', { class: 'term-in', type: 'text', spellcheck: 'false', autocomplete: 'off', autocapitalize: 'off', 'aria-label': '終端機輸入' });
    this.line = h('div', { class: 'term-line' }, this.promptEl, this.input);
    this.el = h('div', { class: `term term-${session.server.os}`, onclick: (e) => { if (!window.getSelection()?.toString() && e.target !== this.input) this.input.focus(); } }, this.out, this.line);
    this.input.addEventListener('keydown', (e) => this.onKey(e));
    const s = session.server;
    const welcome = s.os === 'linux'
      ? `Welcome to Ubuntu 24.04.3 LTS (GNU/Linux 6.8.0-87-generic x86_64)\n\n  System: ${s.hostname} (${s.ip})   環境：${s.env}\n\nLast login: from 10.10.0.88 via ssh`
      : `Windows PowerShell\nCopyright (C) Microsoft Corporation. All rights reserved.\n\n遠端桌面：${s.hostname} (${s.ip})   環境：${s.env}`;
    this.print([{ text: welcome, cls: 'muted' }, { text: '[模擬器] 這是模擬環境，不會操作你的電腦或任何真實資料庫。輸入 help（Linux）或 Get-Help（Windows）查看支援的指令。', cls: 'sim' }]);
    this.refreshPrompt();
  }

  refreshPrompt() {
    this.promptEl.textContent = this.session.promptText();
    this.input.type = this.session.isMasked() ? 'password' : 'text';
    this.el.classList.toggle('in-psql', this.session.mode() === 'psql');
  }

  print(lines) {
    const frag = document.createDocumentFragment();
    for (const l of lines) {
      if (l.text === undefined || l.text === null) continue;
      frag.append(h('pre', { class: `tl ${l.cls ?? 'out'}` }, l.text));
    }
    this.out.append(frag);
    while (this.out.childNodes.length > MAX_LINES) this.out.removeChild(this.out.firstChild);
    this.out.scrollTop = this.out.scrollHeight;
  }

  focus() { this.input.focus(); }

  async submit(line) {
    if (this.busy) return;
    const masked = this.session.isMasked();
    this.print([{ text: this.session.promptText() + (masked ? '' : line), cls: 'echo' }]);
    if (!masked && line.trim()) { this.hist.push(line); }
    this.hIdx = this.hist.length;
    const risk = this.session.assess(line);
    let cancelled = false;
    if (risk.confirm) {
      this.busy = true;
      const ok = await this.app.confirmRisk({ risk, server: this.session.server, line, mode: this.session.mode() });
      this.busy = false;
      cancelled = !ok;
    }
    let r;
    try {
      r = this.session.exec(line, { confirmed: risk.confirm && !cancelled, cancelled });
    } catch (e) {
      console.error(e);
      r = { lines: [{ text: `[模擬器] 內部錯誤：${e.message}（此指令未完成，請回報）`, cls: 'sim' }] };
    }
    if (r.clear) clear(this.out);
    this.print(r.lines);
    this.refreshPrompt();
    if (r.editor) {
      this.app.openEditor(r.editor, (msg) => { this.print([{ text: msg, cls: msg.startsWith('[ Error') ? 'err' : 'muted' }]); this.app.afterCommand(); this.focus(); });
    }
    this.app.afterCommand();
    this.focus();
  }

  onKey(e) {
    if (e.key === 'Enter') {
      e.preventDefault();
      const v = this.input.value;
      this.input.value = '';
      this.submit(v);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (this.hIdx > 0) { this.hIdx--; this.input.value = this.hist[this.hIdx] ?? ''; }
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (this.hIdx < this.hist.length) { this.hIdx++; this.input.value = this.hist[this.hIdx] ?? ''; }
    } else if (e.key === 'Tab') {
      e.preventDefault();
      const v = this.input.value;
      const { word, candidates } = this.session.complete(v);
      if (candidates.length === 1) {
        this.input.value = v.slice(0, v.length - word.length) + candidates[0] + (candidates[0].endsWith('/') || candidates[0].endsWith('\\') ? '' : ' ');
      } else if (candidates.length > 1) {
        let common = candidates[0];
        for (const c of candidates) while (!c.toLowerCase().startsWith(common.toLowerCase())) common = common.slice(0, -1);
        if (common.length > word.length) this.input.value = v.slice(0, v.length - word.length) + common;
        else this.print([{ text: this.session.promptText() + v, cls: 'echo' }, { text: candidates.join('   '), cls: 'muted' }]);
      }
    } else if ((e.key === 'l' || e.key === 'L') && e.ctrlKey) {
      e.preventDefault();
      clear(this.out);
    } else if ((e.key === 'c' || e.key === 'C') && e.ctrlKey && this.input.selectionStart === this.input.selectionEnd && !window.getSelection()?.toString()) {
      e.preventDefault();
      this.print([{ text: this.session.promptText() + this.input.value + '^C', cls: 'echo' }]);
      this.input.value = '';
      if (this.session.psql) this.session.psql.buffer = '';
      this.session.pending = null;
      this.refreshPrompt();
    }
  }
}

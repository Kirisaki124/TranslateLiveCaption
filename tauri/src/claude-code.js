// Translates through the Claude Code CLI so usage counts against a Claude
// Pro/Max plan. One `claude -p` stream-json session (run by the Rust side)
// gets one sentence per turn and is restarted every RESET_AFTER turns.

import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

const RESET_AFTER = 40;

export class ClaudeCodeTranslator {
  constructor(config, systemPrompt) {
    this.gen = 0; // generation id of the running session, 0 = none
    this.starting = null;
    this.queue = [];
    this.current = null;
    this.turns = 0;
    listen('cc-line', (e) => this._onLine(e.payload));
    listen('cc-exit', (e) => this._onExit(e.payload));
    this.setConfig(config, systemPrompt);
  }

  setConfig(config, systemPrompt) {
    const key = `${config.model}|${config.effort}|${systemPrompt}`;
    if (key === this.key) return;
    this.key = key;
    this.config = config;
    this.systemPrompt = systemPrompt;
    this._kill();
    this._next();
  }

  _args() {
    const args = [
      '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
      '--include-partial-messages', '--model', this.config.model,
      '--tools', '', '--strict-mcp-config', '--no-session-persistence',
      '--system-prompt', this.systemPrompt,
    ];
    if (this.config.effort) args.push('--effort', this.config.effort);
    return args;
  }

  _onLine({ gen, line }) {
    if (gen !== this.gen) return;
    let m;
    try { m = JSON.parse(line); } catch { return; }
    const job = this.current;
    if (!job) return;
    if (m.type === 'stream_event' && m.event?.delta?.type === 'text_delta') {
      job.onDelta(m.event.delta.text);
    } else if (m.type === 'result') {
      this.current = null;
      if (m.is_error) job.reject(new Error(`Claude Code: ${m.result || m.subtype}`));
      else job.resolve({ stop_reason: 'end_turn' });
      this._next();
    }
  }

  _onExit({ gen, code, stderr }) {
    if (gen !== this.gen) return; // a session we replaced on purpose
    this.gen = 0;
    if (this.current) { this.queue.unshift(this.current); this.current = null; }
    if (code) this._fail(new Error(`Claude Code exited (${code}): ${stderr || 'are you logged in?'}`));
    else this._next();
  }

  _fail(err) {
    const pending = this.current ? [this.current, ...this.queue] : this.queue;
    this.current = null;
    this.queue = [];
    pending.forEach((job) => job.reject(err));
  }

  _kill() {
    if (this.gen) invoke('cc_stop');
    this.gen = 0;
    // A job that was mid-turn on the old session is retried on the new one.
    if (this.current) { this.queue.unshift(this.current); this.current = null; }
  }

  async _next() {
    if (this.current || this.starting || !this.queue.length) return;
    if (this.gen && this.turns >= RESET_AFTER) this._kill();
    const fresh = !this.gen;
    if (fresh) {
      this.starting = invoke('cc_start', { args: this._args() });
      try {
        this.gen = await this.starting;
        this.turns = 0;
      } catch (err) {
        this.starting = null;
        this._fail(new Error(String(err)));
        return;
      }
      this.starting = null;
    }
    const job = this.queue.shift();
    if (!job) return;
    this.current = job;
    this.turns++;
    // A fresh session has no history, so give it the recent lines once.
    const context = fresh && job.context.length
      ? `<earlier_lines>\n${job.context.join('\n')}\n</earlier_lines>\n\n`
      : '';
    const content = `${context}<segment>\n${job.segment}\n</segment>`;
    try {
      await invoke('cc_write', {
        line: JSON.stringify({ type: 'user', message: { role: 'user', content } }),
      });
    } catch (err) {
      this.current = null;
      job.reject(new Error(String(err)));
      this._next();
    }
  }

  translate(segment, context, onDelta) {
    return new Promise((resolve, reject) => {
      this.queue.push({ segment, context, onDelta, resolve, reject });
      this._next();
    });
  }

  stop() {
    this._kill();
    this._fail(new Error('stopped'));
  }
}

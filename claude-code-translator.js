// Translates through the Claude Code CLI, so usage counts against a Claude
// Pro/Max subscription instead of API credits.
//
// One `claude -p` process stays open and receives one sentence per turn
// (stream-json in/out), which avoids paying CLI startup time per sentence.
// The session is restarted every RESET_AFTER turns so its history (and the
// usage each turn costs) doesn't keep growing.

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');

const RESET_AFTER = 40;

function findClaude() {
  const local = path.join(os.homedir(), '.local', 'bin', 'claude.exe');
  return fs.existsSync(local) ? local : 'claude';
}

class ClaudeCodeTranslator {
  constructor(config, systemPrompt) {
    this.proc = null;
    this.queue = [];
    this.current = null;
    this.turns = 0;
    this.setConfig(config, systemPrompt);
  }

  setConfig(config, systemPrompt) {
    const key = `${config.model}|${config.effort}|${systemPrompt}`;
    if (key !== this.key) {
      this.key = key;
      this.config = config;
      this.systemPrompt = systemPrompt;
      this._kill();
      this._next();
    }
  }

  _start() {
    const args = [
      '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
      '--include-partial-messages', '--model', this.config.model.replace(/^anthropic\./, ''),
      '--tools', '', '--strict-mcp-config', '--no-session-persistence',
      '--system-prompt', this.systemPrompt,
    ];
    if (this.config.effort) args.push('--effort', this.config.effort);

    const env = { ...process.env };
    delete env.ANTHROPIC_API_KEY; // make sure the subscription login is used
    const proc = spawn(findClaude(), args, { env, cwd: os.tmpdir(), windowsHide: true });
    this.proc = proc;
    this.turns = 0;

    readline.createInterface({ input: proc.stdout }).on('line', (line) => {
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
    });
    let stderr = '';
    proc.stderr.on('data', (d) => { stderr = (stderr + d).slice(-500); });
    proc.on('error', (err) => {
      this._fail(err.code === 'ENOENT'
        ? new Error('Claude Code not found: install it and run "claude" once to log in')
        : err);
    });
    proc.on('exit', (code) => {
      if (this.proc !== proc) return; // replaced on purpose
      this.proc = null;
      if (this.current) { this.queue.unshift(this.current); this.current = null; }
      if (code) this._fail(new Error(`Claude Code exited (${code}): ${stderr.trim() || 'are you logged in?'}`));
      else this._next();
    });
  }

  _fail(err) {
    const pending = this.current ? [this.current, ...this.queue] : this.queue;
    this.current = null;
    this.queue = [];
    pending.forEach((job) => job.reject(err));
  }

  _kill() {
    const proc = this.proc;
    this.proc = null;
    if (proc) proc.kill();
    // A job that was mid-turn on the old process is retried on the new one.
    if (this.current) { this.queue.unshift(this.current); this.current = null; }
  }

  _next() {
    if (this.current || !this.queue.length) return;
    if (this.proc && this.turns >= RESET_AFTER) this._kill();
    const fresh = !this.proc;
    if (fresh) this._start();
    const job = this.queue.shift();
    this.current = job;
    this.turns++;
    // A fresh session has no history, so give it the recent lines once.
    const context = fresh && job.context.length
      ? `<earlier_lines>\n${job.context.join('\n')}\n</earlier_lines>\n\n`
      : '';
    const content = `${context}<segment>\n${job.segment}\n</segment>`;
    this.proc.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content } }) + '\n');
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

module.exports = { ClaudeCodeTranslator };

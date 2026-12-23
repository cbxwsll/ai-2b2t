// Structured JSONL logger for the ai-2b2t hub.
// - Writes to stdout (captured by systemd journal) and to <logDir>/hub.log.
// - Rotates hub.log at maxBytes (keeps one .1 backup).
// - Redacts every known secret (tokens, state key, account passwords) from
//   all messages and fields before they are serialized. Secrets are never
//   passed to the logger in the first place; redaction is a second line of defense.

import fs from 'node:fs';
import path from 'node:path';

const MAX_DEPTH = 6;

export class Logger {
  constructor({ logDir, stdout = true, file = true, maxBytes = 5 * 1024 * 1024, clock = () => new Date() } = {}) {
    this.logDir = logDir || null;
    this.stdout = stdout;
    this.file = file && !!logDir;
    this.maxBytes = maxBytes;
    this.clock = clock;
    this.secrets = [];
    this.filePath = this.file ? path.join(logDir, 'hub.log') : null;
    this.fileSize = null;
    this.fileWarned = false;
    if (this.file) {
      try {
        fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });
      } catch (err) {
        this.file = false;
        if (this.stdout) process.stderr.write(`[ai2b2t-hub] cannot create log dir: ${err.message}\n`);
      }
    }
  }

  addSecret(value) {
    if (typeof value !== 'string' || value.length < 3) return;
    if (!this.secrets.includes(value)) this.secrets.push(value);
  }

  addSecrets(values) {
    for (const value of values || []) this.addSecret(value);
  }

  redactString(text) {
    let out = text;
    for (const secret of this.secrets) {
      if (out.includes(secret)) out = out.split(secret).join('[REDACTED]');
    }
    return out;
  }

  _redactValue(value, depth = 0) {
    if (typeof value === 'string') return this.redactString(value);
    if (value === null || typeof value !== 'object') return value;
    if (depth >= MAX_DEPTH) return '[truncated]';
    if (Array.isArray(value)) return value.map((item) => this._redactValue(item, depth + 1));
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      out[this.redactString(key)] = this._redactValue(item, depth + 1);
    }
    return out;
  }

  /** Build one redacted JSONL line. */
  format(level, msg, fields = {}) {
    const record = {
      ts: this.clock().toISOString(),
      level,
      msg: this.redactString(String(msg)),
    };
    if (fields && typeof fields === 'object') {
      for (const [key, value] of Object.entries(fields)) {
        if (value === undefined) continue;
        record[this.redactString(key)] = this._redactValue(value);
      }
    }
    return `${JSON.stringify(record)}\n`;
  }

  _append(line) {
    if (!this.file) return;
    try {
      if (this.fileSize === null) {
        try {
          this.fileSize = fs.statSync(this.filePath).size;
        } catch {
          this.fileSize = 0;
        }
      }
      if (this.fileSize > 0 && this.fileSize + Buffer.byteLength(line) > this.maxBytes) {
        try {
          fs.renameSync(this.filePath, `${this.filePath}.1`);
        } catch {
          /* best effort */
        }
        this.fileSize = 0;
      }
      fs.appendFileSync(this.filePath, line, { mode: 0o600 });
      this.fileSize += Buffer.byteLength(line);
    } catch (err) {
      if (!this.fileWarned) {
        this.fileWarned = true;
        if (this.stdout) process.stderr.write(`[ai-2b2t-hub] log file write failed: ${err.message}\n`);
      }
    }
  }

  _write(line, { stdout = true } = {}) {
    if (stdout && this.stdout) {
      try {
        process.stdout.write(line);
      } catch {
        /* stdout closed */
      }
    }
    this._append(line);
  }

  log(level, msg, fields) {
    this._write(this.format(level, msg, fields));
  }

  debug(msg, fields) {
    this.log('debug', msg, fields);
  }

  info(msg, fields) {
    this.log('info', msg, fields);
  }

  warn(msg, fields) {
    this.log('warn', msg, fields);
  }

  error(msg, fields) {
    this.log('error', msg, fields);
  }

  /** Agent-supplied log entry (POST /api/log). File/journal, redacted. */
  agent(entry) {
    const line = this.format(entry.level || 'info', 'agent.log', {
      message: entry.message,
      data: entry.data,
      agent: true,
    });
    this._write(line, { stdout: true });
  }

  flush() {
    /* appendFileSync is synchronous; nothing to flush */
  }
}

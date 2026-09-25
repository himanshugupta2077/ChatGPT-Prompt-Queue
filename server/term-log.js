'use strict';

/**
 * Colored terminal lines; plain text for data/batch.log.
 *
 *   [2026-08-28 16:50:27.485 IST] [orch  ] starting
 *                                 ^^^^^^ tag classifies the row
 *
 * Tags: orch, batch, result, prog, wait, ntfy, halt, error, stop
 */

const fs = require('fs');
const { formatIst } = require('./ist-time');

const TAG_WIDTH = 6;

const S = {
  reset: '\x1b[0m',
  dim: '\x1b[2m',
  bold: '\x1b[1m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  cyan: '\x1b[36m',
  gray: '\x1b[90m',
  brightRed: '\x1b[91m',
  brightGreen: '\x1b[92m',
  brightYellow: '\x1b[93m',
  brightCyan: '\x1b[96m',
};

const TAG_STYLE = {
  orch: S.bold + S.cyan,
  batch: S.bold + S.magenta,
  result: S.bold + S.green,
  prog: S.bold + S.blue,
  wait: S.yellow,
  ntfy: S.bold + S.brightYellow,
  halt: S.bold + S.red,
  error: S.bold + S.brightRed,
  stop: S.bold + S.yellow,
};

function shouldColor(stream = process.stdout) {
  const force = process.env.FORCE_COLOR;
  if (force === '0') return false;
  if (force && force !== '') return true;
  if (process.env.NO_COLOR || process.env.NODE_DISABLE_COLORS) return false;
  if (process.env.TERM === 'dumb') return false;
  return Boolean(stream && stream.isTTY);
}

function paint(enabled, codes, text) {
  if (!enabled) return text;
  return `${codes}${text}${S.reset}`;
}

function classify(defaultTag, message) {
  const m = String(message);
  if (/^\[ntfy\]/.test(m) || /^ntfy\b/.test(m)) return 'ntfy';
  if (/^result\b/.test(m)) return 'result';
  if (/^HALT\b|^Halted\b|^Batch halted/i.test(m)) return 'halt';
  if (
    /^FATAL\b/.test(m) ||
    /^ERROR\b/.test(m) ||
    /^unhandled\b/.test(m) ||
    / poll error/.test(m) ||
    / failed:/.test(m) ||
    / warning:/.test(m)
  ) {
    return 'error';
  }
  if (/^still waiting/.test(m)) return 'wait';
  if (/^progress\b|^queue\b/.test(m)) return 'prog';
  if (/^Caught SIG/.test(m) || /^Stopping spawned/.test(m)) return 'stop';
  return defaultTag || 'log';
}

function formatStamp(colored, date) {
  const raw = formatIst(date);
  if (!colored) return `[${raw}]`;
  const m = /^(.*) (IST)$/.exec(raw);
  const lb = paint(true, S.gray, '[');
  const rb = paint(true, S.gray, ']');
  if (!m) return `${lb}${paint(true, S.dim, raw)}${rb}`;
  return `${lb}${paint(true, S.dim, m[1])} ${paint(true, S.bold + S.brightCyan, 'IST')}${rb}`;
}

function formatTag(tag, colored, message) {
  const name = String(tag || 'log').toLowerCase();
  const inner = `[${name}]`;
  if (!colored) return inner;
  let style = TAG_STYLE[name] || S.bold;
  if (name === 'result' && /\bFAIL\b/.test(message)) style = S.bold + S.brightRed;
  const padded = `[${name}]`.padEnd(TAG_WIDTH + 2);
  // Color only `[tag]`; keep trailing pad unstyled so columns line up.
  const coloredTag = paint(true, style, inner);
  return coloredTag + padded.slice(inner.length);
}

function colorMessage(colored, message) {
  if (!colored) return message;
  return String(message)
    .replace(/\bOK\b/g, paint(true, S.bold + S.brightGreen, 'OK'))
    .replace(/\bFAIL\b/g, paint(true, S.bold + S.brightRed, 'FAIL'))
    .replace(/\bFATAL\b/g, paint(true, S.bold + S.brightRed, 'FATAL'))
    .replace(/\bERROR\b/g, paint(true, S.bold + S.brightRed, 'ERROR'))
    .replace(/\bHALT(?:ED)?\b/g, (m) => paint(true, S.bold + S.brightRed, m))
    .replace(/still waiting…/g, paint(true, S.dim + S.yellow, 'still waiting…'))
    .replace(/\bdone=(\d+)/g, (_, n) => `done=${paint(true, S.green, n)}`)
    .replace(/\bfailed=(\d+)/g, (_, n) => {
      const style = Number(n) > 0 ? S.red : S.dim;
      return `failed=${paint(true, style, n)}`;
    })
    .replace(/\bpending=(\d+)/g, (_, n) => `pending=${paint(true, S.yellow, n)}`);
}

function stripKnownPrefix(message) {
  return String(message).replace(/^\[ntfy\]\s*/, '');
}

function formatLine(defaultTag, message, { date, stream } = {}) {
  const body = stripKnownPrefix(message);
  const tag = classify(defaultTag, message);
  const colored = shouldColor(stream);
  return `${formatStamp(colored, date)} ${formatTag(tag, colored, body)} ${colorMessage(colored, body)}`;
}

function plainLine(defaultTag, message, date) {
  const body = stripKnownPrefix(message);
  const tag = classify(defaultTag, message);
  return `[${formatIst(date)}] [${tag}] ${body}`;
}

function createLogger({ tag, logPath, ensureDir } = {}) {
  return function log(...args) {
    const message = args.map(String).join(' ');
    console.log(formatLine(tag, message));
    if (!logPath) return;
    try {
      if (ensureDir) fs.mkdirSync(ensureDir, { recursive: true });
      fs.appendFileSync(logPath, plainLine(tag, message) + '\n');
    } catch (_) {
      /* ignore */
    }
  };
}

module.exports = {
  classify,
  createLogger,
  formatLine,
  plainLine,
  shouldColor,
};

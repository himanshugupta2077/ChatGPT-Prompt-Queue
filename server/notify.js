'use strict';

/**
 * Desktop / push notifications via the Arch `ntfy` CLI (dschep/ntfy).
 * Optional extra: HTTP publish when NTFY_TOPIC is set (ntfy.sh or self-hosted).
 *
 * Env:
 *   NTFY_DISABLE=1     turn all notifies off
 *   NTFY_BIN           CLI path (default: ntfy)
 *   NTFY_TOPIC         if set, also POST to NTFY_SERVER/<topic>
 *   NTFY_SERVER        default https://ntfy.sh
 *   NTFY_TOKEN         optional Bearer token for a private topic
 *   HOME_APPS_URL      default http://127.0.0.1:8000 (Tailscale Home Apps inbox)
 *   HOME_APPS_DISABLE=1  skip the Home Apps POST
 */

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const { createLogger } = require('./term-log');

function loadLocalEnv() {
  const files = [
    path.join(__dirname, '..', 'data', 'ntfy.env'),
    path.join(__dirname, '.env'),
  ];
  for (const file of files) {
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq < 1) continue;
      const key = trimmed.slice(0, eq).trim();
      let val = trimmed.slice(eq + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      if (process.env[key] == null || process.env[key] === '') {
        process.env[key] = val;
      }
    }
  }
}

loadLocalEnv();

const DEDUPE_MS = {
  halt: 15_000,
  rate_limit: 90_000,
  batch_finished: 180_000,
};

const lastSentAt = new Map();

let logFn = createLogger({ tag: 'ntfy' });

function configure(opts) {
  if (opts && typeof opts.log === 'function') {
    logFn = (...args) => opts.log('[ntfy]', ...args);
  }
}

function envFlag(name) {
  const v = String(process.env[name] || '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes';
}

function enabled() {
  return !envFlag('NTFY_DISABLE');
}

function topic() {
  return String(process.env.NTFY_TOPIC || '').trim();
}

function serverBase() {
  return String(process.env.NTFY_SERVER || 'https://ntfy.sh').replace(/\/+$/, '');
}

function homeAppsBase() {
  return String(process.env.HOME_APPS_URL || 'http://127.0.0.1:8000').replace(/\/+$/, '');
}

function statusLine() {
  if (!enabled()) return 'disabled (NTFY_DISABLE)';
  const parts = [`cli=${process.env.NTFY_BIN || 'ntfy'} send`];
  if (topic()) parts.push(`http=${serverBase()}/${topic()}`);
  if (!envFlag('HOME_APPS_DISABLE')) parts.push(`home=${homeAppsBase()}`);
  return parts.join(' ');
}

function allow(kind) {
  const windowMs = DEDUPE_MS[kind] || 30_000;
  const now = Date.now();
  const prev = lastSentAt.get(kind) || 0;
  if (now - prev < windowMs) return false;
  lastSentAt.set(kind, now);
  return true;
}

function spawnNtfy(title, message) {
  return new Promise((resolve) => {
    const bin = process.env.NTFY_BIN || 'ntfy';
    const args = ['-t', String(title), 'send', String(message)];
    const child = spawn(bin, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => {
      out += c;
    });
    child.stderr.on('data', (c) => {
      err += c;
    });
    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM');
      } catch (_) {
        /* ignore */
      }
      resolve({ ok: false, error: 'ntfy send timed out' });
    }, 8000);
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ ok: false, error: e.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve({ ok: true });
      else resolve({ ok: false, error: (err || out || `exit ${code}`).trim().slice(0, 300) });
    });
  });
}

function postTopic(title, message, { priority, tags } = {}) {
  const t = topic();
  if (!t) return Promise.resolve({ ok: true, skipped: true });

  let u;
  try {
    u = new URL(`${serverBase()}/${encodeURIComponent(t)}`);
  } catch (e) {
    return Promise.resolve({ ok: false, error: `bad NTFY_SERVER: ${e.message}` });
  }

  const payload = String(message);
  const headers = {
    Title: String(title),
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
  };
  if (priority) headers.Priority = String(priority);
  if (tags) headers.Tags = String(tags);
  const token = String(process.env.NTFY_TOKEN || '').trim();
  if (token) headers.Authorization = `Bearer ${token}`;

  const lib = u.protocol === 'http:' ? http : https;
  return new Promise((resolve) => {
    const req = lib.request(
      {
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || (u.protocol === 'http:' ? 80 : 443),
        path: u.pathname + u.search,
        method: 'POST',
        headers,
        timeout: 8000,
      },
      (res) => {
        res.resume();
        if (res.statusCode >= 200 && res.statusCode < 300) resolve({ ok: true });
        else resolve({ ok: false, error: `HTTP ${res.statusCode}` });
      },
    );
    req.on('error', (e) => resolve({ ok: false, error: e.message }));
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, error: 'ntfy HTTP timed out' });
    });
    req.write(payload);
    req.end();
  });
}

function postHomeApps(kind, title, message) {
  if (envFlag('HOME_APPS_DISABLE')) return Promise.resolve({ ok: true, skipped: true });

  let u;
  try {
    u = new URL(`${homeAppsBase()}/api/queue/alert`);
  } catch (e) {
    return Promise.resolve({ ok: false, error: `bad HOME_APPS_URL: ${e.message}` });
  }

  const payload = JSON.stringify({
    kind,
    title: String(title),
    message: String(message),
    ts: new Date().toISOString(),
  });
  const lib = u.protocol === 'http:' ? http : https;
  return new Promise((resolve) => {
    const req = lib.request(
      {
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || (u.protocol === 'http:' ? 80 : 443),
        path: u.pathname + u.search,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
        },
        timeout: 8000,
      },
      (res) => {
        res.resume();
        if (res.statusCode >= 200 && res.statusCode < 300) resolve({ ok: true });
        else resolve({ ok: false, error: `HTTP ${res.statusCode}` });
      },
    );
    req.on('error', (e) => resolve({ ok: false, error: e.message }));
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, error: 'home apps timed out' });
    });
    req.write(payload);
    req.end();
  });
}

async function send(kind, { title, message, priority, tags }) {
  if (!enabled()) return { ok: true, skipped: 'disabled' };
  if (!allow(kind)) {
    logFn(`skip ${kind} (deduped)`);
    return { ok: true, skipped: 'deduped' };
  }

  const [cli, httpRes, homeRes] = await Promise.all([
    spawnNtfy(title, message),
    postTopic(title, message, { priority, tags }),
    postHomeApps(kind, title, message),
  ]);

  if (!cli.ok) logFn(`${kind} cli failed: ${cli.error}`);
  else logFn(`sent ${kind} via cli`);

  if (httpRes && !httpRes.skipped) {
    if (!httpRes.ok) logFn(`${kind} http failed: ${httpRes.error}`);
    else logFn(`sent ${kind} via http`);
  }

  if (homeRes && !homeRes.skipped) {
    if (!homeRes.ok) logFn(`${kind} home-apps failed: ${homeRes.error}`);
    else logFn(`sent ${kind} via home-apps`);
  }

  const httpOk = httpRes && !httpRes.skipped && httpRes.ok;
  const homeOk = homeRes && !homeRes.skipped && homeRes.ok;
  return { ok: cli.ok || httpOk || homeOk, skipped: null };
}

function counts(status) {
  if (!status) return '';
  return `done=${status.done ?? '?'} failed=${status.failed ?? '?'} pending=${status.pending ?? '?'} total=${status.total ?? '?'}`;
}

async function halt({ reason, message, status } = {}) {
  const why = message || reason || 'stopped sending';
  const extra = counts(status);
  const isUpload = /upload/i.test(`${reason || ''} ${message || ''}`);
  return send('halt', {
    title: isUpload ? 'ChatGPT queue — upload limit' : 'ChatGPT queue — halted',
    message: extra ? `${why}\n${extra}` : String(why),
    priority: 'high',
    tags: 'warning',
  });
}

async function rateLimitWait({ message, waitMs, postId } = {}) {
  const mins = waitMs ? (Number(waitMs) / 60000).toFixed(1) : 'a few';
  const lines = [`Rate limit — waiting ${mins} min, then retrying.`];
  if (postId) lines.push(`post ${postId}`);
  if (message) lines.push(String(message));
  return send('rate_limit', {
    title: 'ChatGPT queue — rate limit',
    message: lines.join('\n'),
    priority: 'default',
    tags: 'hourglass',
  });
}

async function batchFinished(status = {}) {
  return send('batch_finished', {
    title: 'ChatGPT queue — batch finished',
    message: counts(status) || 'Pending empty — batch complete',
    priority: 'default',
    tags: 'white_check_mark',
  });
}

module.exports = {
  configure,
  statusLine,
  enabled,
  halt,
  rateLimitWait,
  batchFinished,
};

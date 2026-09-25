#!/usr/bin/env node
'use strict';

/**
 * Local batch API over media/ (Option A — Phase 1).
 * Base: http://127.0.0.1:3847
 *
 * Endpoints:
 *   GET  /api/health
 *   GET  /api/status
 *   GET  /api/next-chunk?size=5
 *   GET  /api/posts/:postId/files/:name
 *   POST /api/results
 *   POST /api/chunk-complete   (optional)
 *   GET  /api/export          (writes data/export-final.json + returns body)
 *   POST /api/reset-failed    (move failed back to pending — optional helper)
 *   POST /api/prepare-run     (requeue failed + empty-value completed; clear halt)
 *   POST /api/halt            (stop sending — e.g. ChatGPT file-upload limit)
 *   POST /api/event           (ntfy: rate_limit | batch_finished)
 */

const http = require('http');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { URL } = require('url');
const notify = require('./notify');
const { createLogger } = require('./term-log');

// ─── config ───────────────────────────────────────────────────────────────────

const PORT = Number(process.env.BATCH_PORT || 3847);
const HOST = process.env.BATCH_HOST || '127.0.0.1';
const CHUNK_SIZE_DEFAULT = Number(process.env.BATCH_CHUNK_SIZE || 5);

const ROOT = path.resolve(__dirname, '..');
const MEDIA_DIR = path.resolve(ROOT, process.env.BATCH_MEDIA_DIR || 'media');
const DATA_DIR = path.resolve(ROOT, process.env.BATCH_DATA_DIR || 'data');
const PROGRESS_PATH = path.join(DATA_DIR, 'progress.json');
const RESULTS_PATH = path.join(DATA_DIR, 'results.jsonl');
const LOG_PATH = path.join(DATA_DIR, 'batch.log');
const EXPORT_PATH = path.join(DATA_DIR, 'export-final.json');

const MEDIA_EXTS = new Set([
  '.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp', '.heic', '.avif',
  '.mp4', '.mov', '.webm', '.mkv', '.m4v',
]);

let analysisValue;
try {
  analysisValue = require(path.join(ROOT, 'defaults.js'));
} catch (_) {
  analysisValue = null;
}

function isValuelessResult(analysis, rawText) {
  if (analysisValue && typeof analysisValue.isValuelessAnalysis === 'function') {
    return analysisValue.isValuelessAnalysis(analysis, rawText);
  }
  const blob = [
    rawText,
    analysis && analysis.error,
    analysis && analysis.metadata && analysis.metadata.summary,
    analysis && analysis.metadata && analysis.metadata.title,
  ]
    .filter(Boolean)
    .join('\n');
  return /no media uploaded|no (image|video|media).{0,80}(provided|available|attached|uploaded)|could not be (reliably )?inspected/i.test(
    blob,
  );
}

// ─── logging ──────────────────────────────────────────────────────────────────

const log = createLogger({ tag: 'batch', logPath: LOG_PATH });

notify.configure({ log });

function kickNotify(promise) {
  Promise.resolve(promise).catch((e) => log(`[ntfy] ${e && e.message ? e.message : e}`));
}

// ─── progress / disk helpers ──────────────────────────────────────────────────

function emptyProgress() {
  return {
    completed: [],
    failed: [],
    chunkCounter: 0,
    updatedAt: null,
    halted: false,
    haltReason: null,
  };
}

async function ensureDataDir() {
  await fsp.mkdir(DATA_DIR, { recursive: true });
  try {
    await fsp.access(PROGRESS_PATH);
  } catch {
    await fsp.writeFile(PROGRESS_PATH, JSON.stringify(emptyProgress(), null, 2));
  }
  try {
    await fsp.access(RESULTS_PATH);
  } catch {
    await fsp.writeFile(RESULTS_PATH, '');
  }
}

async function readProgress() {
  try {
    const raw = await fsp.readFile(PROGRESS_PATH, 'utf8');
    const p = JSON.parse(raw);
    return {
      completed: Array.isArray(p.completed) ? p.completed : [],
      failed: Array.isArray(p.failed) ? p.failed : [],
      chunkCounter: Number(p.chunkCounter) || 0,
      updatedAt: p.updatedAt || null,
      halted: Boolean(p.halted),
      haltReason: p.haltReason || null,
    };
  } catch {
    return emptyProgress();
  }
}

async function writeProgress(progress) {
  const next = {
    completed: [...new Set(progress.completed || [])],
    failed: [...new Set(progress.failed || [])],
    chunkCounter: Number(progress.chunkCounter) || 0,
    updatedAt: new Date().toISOString(),
    halted: Boolean(progress.halted),
    haltReason: progress.haltReason || null,
  };
  // Atomic-ish write
  const tmp = PROGRESS_PATH + '.tmp';
  await fsp.writeFile(tmp, JSON.stringify(next, null, 2));
  await fsp.rename(tmp, PROGRESS_PATH);
  return next;
}

function guessMime(name) {
  const n = String(name || '').toLowerCase();
  if (n.endsWith('.jpg') || n.endsWith('.jpeg')) return 'image/jpeg';
  if (n.endsWith('.png')) return 'image/png';
  if (n.endsWith('.webp')) return 'image/webp';
  if (n.endsWith('.gif')) return 'image/gif';
  if (n.endsWith('.bmp')) return 'image/bmp';
  if (n.endsWith('.heic')) return 'image/heic';
  if (n.endsWith('.avif')) return 'image/avif';
  if (n.endsWith('.mp4')) return 'video/mp4';
  if (n.endsWith('.mov')) return 'video/quicktime';
  if (n.endsWith('.webm')) return 'video/webm';
  if (n.endsWith('.mkv')) return 'video/x-matroska';
  if (n.endsWith('.m4v')) return 'video/x-m4v';
  return 'application/octet-stream';
}

function isMediaName(name) {
  const ext = path.extname(name || '').toLowerCase();
  return MEDIA_EXTS.has(ext);
}

/**
 * List post directories under media/ (one level, dirs only).
 * Sorted for stable resume ordering.
 */
async function listPostDirs() {
  let entries;
  try {
    entries = await fsp.readdir(MEDIA_DIR, { withFileTypes: true });
  } catch (err) {
    throw new Error(`Cannot read media dir ${MEDIA_DIR}: ${err.message}`);
  }
  return entries
    .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}

async function listPostFiles(postId) {
  // postId must be a single path segment (no traversal)
  if (!postId || postId.includes('/') || postId.includes('\\') || postId.includes('..')) {
    throw Object.assign(new Error('Invalid postId'), { statusCode: 400 });
  }
  const dir = path.resolve(MEDIA_DIR, postId);
  if (!dir.startsWith(MEDIA_DIR + path.sep) && dir !== MEDIA_DIR) {
    throw Object.assign(new Error('Path escape blocked'), { statusCode: 400 });
  }
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT') {
      throw Object.assign(new Error('post not found'), { statusCode: 404 });
    }
    throw err;
  }

  const files = [];
  for (const e of entries) {
    if (!e.isFile() || !isMediaName(e.name)) continue;
    const full = path.join(dir, e.name);
    // Confirm still under post dir
    if (!full.startsWith(dir + path.sep)) continue;
    const st = await fsp.stat(full);
    files.push({
      name: e.name,
      type: guessMime(e.name),
      size: st.size,
      url: `/api/posts/${encodeURIComponent(postId)}/files/${encodeURIComponent(e.name)}`,
    });
  }

  // Stable numeric name order
  files.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  return files;
}

/**
 * Resolve file path under media/:postId/ only.
 */
function resolveSafeFilePath(postId, name) {
  if (!postId || postId.includes('..') || postId.includes('/') || postId.includes('\\')) {
    return null;
  }
  // basename only — reject path separators in name
  const base = path.basename(name || '');
  if (!base || base !== name || name.includes('..') || name.includes('/') || name.includes('\\')) {
    return null;
  }
  if (!isMediaName(base)) return null;

  const dir = path.resolve(MEDIA_DIR, postId);
  const full = path.resolve(dir, base);
  if (!full.startsWith(dir + path.sep)) return null;
  if (!dir.startsWith(MEDIA_DIR + path.sep)) return null;
  return full;
}

async function appendResultLine(obj) {
  await fsp.appendFile(RESULTS_PATH, JSON.stringify(obj) + '\n');
}

async function buildStatus() {
  const all = await listPostDirs();
  const progress = await readProgress();
  const completedSet = new Set(progress.completed);
  const failedSet = new Set(progress.failed);
  const done = all.filter((id) => completedSet.has(id)).length;
  const failed = all.filter((id) => failedSet.has(id) && !completedSet.has(id)).length;
  const pending = all.filter((id) => !completedSet.has(id) && !failedSet.has(id)).length;
  return {
    total: all.length,
    done,
    failed,
    pending,
    chunkSize: CHUNK_SIZE_DEFAULT,
    mediaDir: MEDIA_DIR,
    dataDir: DATA_DIR,
    halted: Boolean(progress.halted),
    haltReason: progress.haltReason || null,
  };
}

function isPermanentFailError(err) {
  return /no eligible media/i.test(String(err || ''));
}

async function lastResultByPostId() {
  const byId = new Map();
  let lines = [];
  try {
    const raw = await fsp.readFile(RESULTS_PATH, 'utf8');
    lines = raw.split('\n').filter(Boolean);
  } catch {
    return byId;
  }
  for (const line of lines) {
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (!obj || !obj.postId) continue;
    const prev = byId.get(obj.postId);
    if (!prev || (obj.analyzedAt || '') >= (prev.analyzedAt || '')) {
      byId.set(obj.postId, obj);
    }
  }
  return byId;
}

/**
 * Start of a new run: requeue retryable failed posts and completed posts
 * whose last "success" had no usable value. Clears an upload-limit halt.
 */
async function prepareRun() {
  const progress = await readProgress();
  const lastById = await lastResultByPostId();
  const clearedHalt = Boolean(progress.halted);
  progress.halted = false;
  progress.haltReason = null;

  const keepFailed = [];
  const requeuedFailed = [];
  for (const id of progress.failed || []) {
    const last = lastById.get(id);
    if (last && isPermanentFailError(last.error)) {
      keepFailed.push(id);
    } else {
      requeuedFailed.push(id);
    }
  }
  progress.failed = keepFailed;

  const stillCompleted = [];
  const requeuedEmpty = [];
  for (const id of progress.completed || []) {
    const last = lastById.get(id);
    if (last && last.ok && isValuelessResult(last.analysis, last.rawText)) {
      requeuedEmpty.push(id);
    } else {
      stillCompleted.push(id);
    }
  }
  progress.completed = stillCompleted;

  await writeProgress(progress);
  log(
    `prepare-run requeued failed=${requeuedFailed.length} empty=${requeuedEmpty.length} ` +
      `keptFailed=${keepFailed.length} clearedHalt=${clearedHalt}`,
  );
  return {
    ok: true,
    requeuedFailed: requeuedFailed.length,
    requeuedEmpty: requeuedEmpty.length,
    keptFailed: keepFailed.length,
    requeuedFailedIds: requeuedFailed,
    requeuedEmptyIds: requeuedEmpty,
    clearedHalt,
  };
}

async function recordHalt(body) {
  const reason = (body && (body.message || body.reason)) || 'halted';
  const progress = await readProgress();
  progress.halted = true;
  progress.haltReason = String(reason);
  await writeProgress(progress);
  log(`HALT ${body && body.reason ? body.reason : 'halt'}: ${progress.haltReason}`);
  const status = await buildStatus();
  kickNotify(
    notify.halt({
      reason: body && body.reason,
      message: progress.haltReason,
      status,
    }),
  );
  return { ok: true, halted: true, haltReason: progress.haltReason };
}

async function handleEvent(body) {
  const type = body && body.type;
  if (type === 'rate_limit') {
    kickNotify(
      notify.rateLimitWait({
        message: body.message,
        waitMs: body.waitMs,
        postId: body.postId,
      }),
    );
    return { ok: true, type };
  }
  if (type === 'batch_finished') {
    const status = await buildStatus();
    if (status.halted) {
      return { ok: true, type, skipped: 'halted' };
    }
    kickNotify(notify.batchFinished(status));
    return { ok: true, type };
  }
  throw Object.assign(new Error('unknown event type'), { statusCode: 400 });
}

async function nextChunk(size) {
  const n = Math.max(1, Math.min(Number(size) || CHUNK_SIZE_DEFAULT, 50));
  const all = await listPostDirs();
  const progress = await readProgress();
  if (progress.halted) {
    const skip = new Set([...progress.completed, ...progress.failed]);
    const pending = all.filter((id) => !skip.has(id));
    return {
      chunkId: `chunk-${String(progress.chunkCounter || 0).padStart(4, '0')}`,
      posts: [],
      remainingAfter: pending.length,
      halted: true,
      haltReason: progress.haltReason || 'halted',
    };
  }
  const skip = new Set([...progress.completed, ...progress.failed]);
  const pending = all.filter((id) => !skip.has(id));
  const slice = pending.slice(0, n);

  // Bump chunk counter when we actually hand out posts
  let chunkId = null;
  if (slice.length) {
    progress.chunkCounter = (progress.chunkCounter || 0) + 1;
    chunkId = `chunk-${String(progress.chunkCounter).padStart(4, '0')}`;
    await writeProgress(progress);
  } else {
    chunkId = `chunk-${String(progress.chunkCounter || 0).padStart(4, '0')}`;
  }

  const posts = [];
  for (const postId of slice) {
    const files = await listPostFiles(postId);
    posts.push({ postId, files });
  }

  return { chunkId, posts, remainingAfter: Math.max(0, pending.length - slice.length) };
}

async function handleResult(body) {
  const postId = body && body.postId;
  if (!postId || typeof postId !== 'string') {
    throw Object.assign(new Error('postId required'), { statusCode: 400 });
  }

  let ok = Boolean(body.ok);
  const entry = {
    postId,
    ok,
    analyzedAt: body.analyzedAt || new Date().toISOString(),
    files: Array.isArray(body.files) ? body.files : [],
    analysis: body.analysis ?? null,
    error: body.error ?? null,
    rawText: body.rawText ?? null,
  };

  // Never mark empty / "no media provided" replies as completed
  if (ok && isValuelessResult(entry.analysis, entry.rawText)) {
    ok = false;
    entry.ok = false;
    entry.error =
      (analysisValue && analysisValue.valuelessAnalysisReason
        ? analysisValue.valuelessAnalysisReason(entry.analysis, entry.rawText)
        : null) || 'Empty / no-value ChatGPT response';
    log(`result treated as FAIL (no value) ${postId}`);
  }

  await appendResultLine(entry);

  const progress = await readProgress();
  if (ok) {
    progress.completed = progress.completed.filter((id) => id !== postId);
    progress.completed.push(postId);
    // Remove from failed if it later succeeds
    progress.failed = progress.failed.filter((id) => id !== postId);
  } else {
    // Mark failed only when explicitly failed (extension already retried)
    if (!progress.completed.includes(postId)) {
      progress.failed = progress.failed.filter((id) => id !== postId);
      progress.failed.push(postId);
    }
  }
  await writeProgress(progress);
  log(`result ${ok ? 'OK' : 'FAIL'} ${postId}${entry.error ? ' — ' + entry.error : ''}`);
  return { ok: true, postId, recorded: true };
}

async function buildExport() {
  let lines = [];
  try {
    const raw = await fsp.readFile(RESULTS_PATH, 'utf8');
    lines = raw.split('\n').filter(Boolean);
  } catch {
    lines = [];
  }

  // Prefer last successful result per postId; include failed if no success
  const byId = new Map();
  for (const line of lines) {
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (!obj.postId) continue;
    const prev = byId.get(obj.postId);
    if (!prev) {
      byId.set(obj.postId, obj);
      continue;
    }
    const score = (r) => {
      if (!r) return -1;
      if (r.ok && !isValuelessResult(r.analysis, r.rawText)) return 2;
      if (r.ok) return 1;
      return 0;
    };
    const sObj = score(obj);
    const sPrev = score(prev);
    if (sObj > sPrev) {
      byId.set(obj.postId, obj);
    } else if (sObj === sPrev && (obj.analyzedAt || '') >= (prev.analyzedAt || '')) {
      byId.set(obj.postId, obj);
    }
  }

  const results = [];
  for (const obj of byId.values()) {
    const empty = obj.ok && isValuelessResult(obj.analysis, obj.rawText);
    if (obj.ok && !empty) {
      results.push({
        postId: obj.postId,
        analyzedAt: obj.analyzedAt,
        files: obj.files || [],
        analysis: obj.analysis,
      });
    } else {
      results.push({
        postId: obj.postId,
        analyzedAt: obj.analyzedAt,
        files: obj.files || [],
        analysis: null,
        error:
          obj.error ||
          (empty ? 'Empty / no-value ChatGPT response' : 'failed'),
        rawText: obj.rawText || null,
      });
    }
  }

  results.sort((a, b) => (a.postId || '').localeCompare(b.postId || ''));

  const payload = {
    version: 1,
    exportedAt: new Date().toISOString(),
    count: results.length,
    results,
  };

  await fsp.writeFile(EXPORT_PATH, JSON.stringify(payload, null, 2));
  log(`export wrote ${results.length} results → ${EXPORT_PATH}`);
  return payload;
}

// ─── HTTP ─────────────────────────────────────────────────────────────────────

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  });
  res.end(body);
}

function sendText(res, status, text) {
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
  });
  res.end(text);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    const MAX = 50 * 1024 * 1024; // 50MB for result payloads with rawText
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX) {
        reject(Object.assign(new Error('body too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function handleRequest(req, res) {
  const url = new URL(req.url || '/', `http://${HOST}:${PORT}`);
  const pathname = url.pathname;

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    });
    res.end();
    return;
  }

  try {
    // GET /api/health
    if (req.method === 'GET' && pathname === '/api/health') {
      sendJson(res, 200, { ok: true });
      return;
    }

    // GET /api/status
    if (req.method === 'GET' && pathname === '/api/status') {
      sendJson(res, 200, await buildStatus());
      return;
    }

    // GET /api/next-chunk?size=5
    if (req.method === 'GET' && pathname === '/api/next-chunk') {
      const size = url.searchParams.get('size') || CHUNK_SIZE_DEFAULT;
      sendJson(res, 200, await nextChunk(size));
      return;
    }

    // GET /api/export
    if (req.method === 'GET' && pathname === '/api/export') {
      sendJson(res, 200, await buildExport());
      return;
    }

    // GET /api/progress (debug helper)
    if (req.method === 'GET' && pathname === '/api/progress') {
      sendJson(res, 200, await readProgress());
      return;
    }

    // GET /api/posts/:postId/files/:name
    const fileMatch = pathname.match(/^\/api\/posts\/([^/]+)\/files\/([^/]+)$/);
    if (req.method === 'GET' && fileMatch) {
      const postId = decodeURIComponent(fileMatch[1]);
      const name = decodeURIComponent(fileMatch[2]);
      const full = resolveSafeFilePath(postId, name);
      if (!full) {
        sendJson(res, 400, { ok: false, error: 'invalid path' });
        return;
      }
      let st;
      try {
        st = await fsp.stat(full);
      } catch {
        sendJson(res, 404, { ok: false, error: 'file not found' });
        return;
      }
      if (!st.isFile()) {
        sendJson(res, 404, { ok: false, error: 'not a file' });
        return;
      }
      res.writeHead(200, {
        'Content-Type': guessMime(name),
        'Content-Length': st.size,
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-store',
      });
      fs.createReadStream(full).pipe(res);
      return;
    }

    // POST /api/results
    if (req.method === 'POST' && pathname === '/api/results') {
      const raw = await readBody(req);
      let body;
      try {
        body = JSON.parse(raw || '{}');
      } catch {
        sendJson(res, 400, { ok: false, error: 'invalid JSON' });
        return;
      }
      const result = await handleResult(body);
      sendJson(res, 200, result);
      return;
    }

    // POST /api/chunk-complete (optional ack)
    if (req.method === 'POST' && pathname === '/api/chunk-complete') {
      const raw = await readBody(req);
      let body = {};
      try {
        body = JSON.parse(raw || '{}');
      } catch {
        /* ignore */
      }
      log(`chunk-complete ${body.chunkId || '(none)'}`);
      sendJson(res, 200, { ok: true, chunkId: body.chunkId || null });
      return;
    }

    // POST /api/reset-failed — requeue all failed
    if (req.method === 'POST' && pathname === '/api/reset-failed') {
      const progress = await readProgress();
      const n = progress.failed.length;
      progress.failed = [];
      await writeProgress(progress);
      log(`reset-failed cleared ${n}`);
      sendJson(res, 200, { ok: true, cleared: n });
      return;
    }

    // POST /api/prepare-run — new run: retry failed + empty-value completed
    if (req.method === 'POST' && pathname === '/api/prepare-run') {
      sendJson(res, 200, await prepareRun());
      return;
    }

    // POST /api/halt — stop handing out work (upload limit, etc.)
    if (req.method === 'POST' && pathname === '/api/halt') {
      const raw = await readBody(req);
      let body = {};
      try {
        body = JSON.parse(raw || '{}');
      } catch {
        /* ignore */
      }
      sendJson(res, 200, await recordHalt(body));
      return;
    }

    // POST /api/event — ntfy hooks (rate-limit wait, batch finished)
    if (req.method === 'POST' && pathname === '/api/event') {
      const raw = await readBody(req);
      let body = {};
      try {
        body = JSON.parse(raw || '{}');
      } catch {
        sendJson(res, 400, { ok: false, error: 'invalid JSON' });
        return;
      }
      sendJson(res, 200, await handleEvent(body));
      return;
    }

    sendJson(res, 404, { ok: false, error: 'not found' });
  } catch (err) {
    const status = err.statusCode || 500;
    log(`ERROR ${req.method} ${pathname}: ${err.message}`);
    sendJson(res, status, { ok: false, error: err.message || String(err) });
  }
}

// ─── main ─────────────────────────────────────────────────────────────────────

async function main() {
  await ensureDataDir();

  if (!fs.existsSync(MEDIA_DIR)) {
    console.error(`media dir missing: ${MEDIA_DIR}`);
    process.exit(1);
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      log(`unhandled ${err.message}`);
      try {
        sendJson(res, 500, { ok: false, error: err.message });
      } catch (_) {
        /* ignore */
      }
    });
  });

  server.listen(PORT, HOST, async () => {
    const status = await buildStatus();
    log(`batch-server listening on http://${HOST}:${PORT}`);
    log(`media=${MEDIA_DIR} total=${status.total} done=${status.done} failed=${status.failed} pending=${status.pending}`);
    log(`ntfy ${notify.statusLine()}`);
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

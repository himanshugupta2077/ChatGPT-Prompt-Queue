#!/usr/bin/env node
'use strict';

/**
 * Find completed results whose last OK analysis is empty / "no media",
 * mark them failed-empty, and take them out of completed so the next run
 * searches them again.
 *
 *   node requeue-empty.js          # dry-run
 *   node requeue-empty.js --apply
 */

const fsp = require('fs/promises');
const path = require('path');
const { valuelessAnalysisReason } = require('../defaults.js');
const { createLogger } = require('./term-log');

const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = path.resolve(ROOT, process.env.BATCH_DATA_DIR || 'data');
const PROGRESS_PATH = path.join(DATA_DIR, 'progress.json');
const RESULTS_PATH = path.join(DATA_DIR, 'results.jsonl');
const LOG_PATH = path.join(DATA_DIR, 'batch.log');

const apply = process.argv.includes('--apply');

const log = createLogger({ tag: 'batch', logPath: LOG_PATH });

async function lastResultByPostId() {
  const byId = new Map();
  let raw = '';
  try {
    raw = await fsp.readFile(RESULTS_PATH, 'utf8');
  } catch {
    return byId;
  }
  for (const line of raw.split('\n').filter(Boolean)) {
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

async function main() {
  const progressRaw = await fsp.readFile(PROGRESS_PATH, 'utf8');
  const progress = JSON.parse(progressRaw);
  const completed = Array.isArray(progress.completed) ? progress.completed : [];
  const lastById = await lastResultByPostId();

  const hits = [];
  for (const id of completed) {
    const last = lastById.get(id);
    if (!last || !last.ok) continue;
    const reason = valuelessAnalysisReason(last.analysis, last.rawText);
    if (!reason) continue;
    hits.push({ id, reason, last });
  }

  console.log(
    `${apply ? 'APPLY' : 'DRY-RUN'}: ${hits.length} empty OK result(s) in completed ` +
      `(completed=${completed.length})`,
  );
  for (const h of hits) {
    const summary =
      (h.last.analysis &&
        h.last.analysis.metadata &&
        String(h.last.analysis.metadata.summary || '').slice(0, 90)) ||
      '';
    console.log(`  ${h.id}  ${h.reason}  ${summary}`);
  }

  if (!apply) {
    console.log('\nRe-run with --apply to mark these empty and requeue them.');
    return;
  }

  if (!hits.length) {
    log('requeue-empty: nothing to requeue');
    return;
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const bak = `${PROGRESS_PATH}.bak-requeue-empty-${stamp}`;
  await fsp.writeFile(bak, progressRaw);
  log(`requeue-empty backup ${path.basename(bak)}`);

  const hitIds = new Set(hits.map((h) => h.id));
  progress.completed = completed.filter((id) => !hitIds.has(id));
  progress.failed = Array.isArray(progress.failed)
    ? progress.failed.filter((id) => !hitIds.has(id))
    : [];
  progress.updatedAt = new Date().toISOString();

  const tmp = PROGRESS_PATH + '.tmp';
  await fsp.writeFile(tmp, JSON.stringify(progress, null, 2));
  await fsp.rename(tmp, PROGRESS_PATH);

  const now = new Date().toISOString();
  const lines = hits.map((h) =>
    JSON.stringify({
      postId: h.id,
      ok: false,
      analyzedAt: now,
      files: Array.isArray(h.last.files) ? h.last.files : [],
      analysis: h.last.analysis ?? null,
      error: h.reason,
      rawText: h.last.rawText ?? null,
    }),
  );
  await fsp.appendFile(RESULTS_PATH, lines.join('\n') + '\n');

  log(
    `requeue-empty marked ${hits.length} empty OK result(s) as FAIL and removed from completed`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

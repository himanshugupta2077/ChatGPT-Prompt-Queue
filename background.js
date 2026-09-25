// background.js — MV3 service worker: batch controller (Option A Phase 1–3)
'use strict';

importScripts('defaults.js');

const DEFAULT_API_BASE = 'http://127.0.0.1:3847';
const DEFAULT_CHUNK_SIZE = 5;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_VIDEO_BYTES = 50 * 1024 * 1024;
const MAX_MEDIA_FILES = 6;
/** Human-like pacing so the batch does not look fully automated.
 *  Wider gaps after ChatGPT started returning "try again in a few minutes". */
const BETWEEN_POSTS_MS_MIN = 45000; // 45s
const BETWEEN_POSTS_MS_MAX = 90000; // 90s
/** Phase 2: cooldown after closing ChatGPT tab, before next chunk */
const BETWEEN_CHUNKS_MS_MIN = 180000; // 3 min
const BETWEEN_CHUNKS_MS_MAX = 300000; // 5 min
/** Extra settle after opening a new chat (before attach/send) */
const AFTER_NEW_CHAT_MS_MIN = 4000;
const AFTER_NEW_CHAT_MS_MAX = 10000;
/** Short think-pause right before starting each post analysis */
const PRE_POST_MS_MIN = 3000;
const PRE_POST_MS_MAX = 8000;
/**
 * Occasional longer "coffee break" between posts (~20% of the time)
 * so inter-request gaps are not a tight fixed band.
 */
const LONG_PAUSE_CHANCE = 0.2;
const LONG_PAUSE_MS_MIN = 90000; // 90s
const LONG_PAUSE_MS_MAX = 180000; // 3 min
/** Temporary ChatGPT usage/message rate limit ("Too many requests") — wait, then retry the same post.
 *  ChatGPT's modal says "wait a few minutes"; we sit a full 5–6 min and never mark the post failed. */
const RATE_LIMIT_WAIT_MS_MIN = 300000; // 5 min
const RATE_LIMIT_WAIT_MS_MAX = 360000; // 6 min
const BATCH_TIMEOUT_SEC = 360; // 6 min per post (upload + model)
const NEW_CHAT_URL = 'https://chatgpt.com/';

/** @type {{ running: boolean, stop: boolean, paused: boolean, halted: boolean, haltReason: string|null, chunkId: string|null, currentPostId: string|null, apiBase: string, chunkSize: number, postsDoneThisSession: number, lastError: string|null, pendingCategory: object|null, consecutiveValueless: number, rateLimitUntil: number }} */
let batchState = {
  running: false,
  stop: false,
  paused: false,
  halted: false,
  haltReason: null,
  chunkId: null,
  currentPostId: null,
  apiBase: DEFAULT_API_BASE,
  chunkSize: DEFAULT_CHUNK_SIZE,
  postsDoneThisSession: 0,
  lastError: null,
  pendingCategory: null,
  consecutiveValueless: 0,
  rateLimitUntil: 0,
};

/** Resolves when UI sends CATEGORY_DECISION while batch is paused for a new category. */
let categoryDecisionWaiter = null;

/** Keep SW alive while posts.html holds a port */
const ports = new Set();

// ─── messaging ────────────────────────────────────────────────────────────────

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'batch-ui') return;
  ports.add(port);
  port.onDisconnect.addListener(() => ports.delete(port));
  // Push current state immediately
  try {
    port.postMessage({ type: 'BATCH_STATE', state: publicState() });
  } catch (_) {
    /* ignore */
  }
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || !msg.type) return;

  if (msg.type === 'START_BATCH') {
    startBatch(msg)
      .then((r) => sendResponse(r))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (msg.type === 'STOP_BATCH') {
    batchState.stop = true;
    appendLog('Stop requested…');
    // Unblock any category pause so the loop can exit
    if (categoryDecisionWaiter) {
      const w = categoryDecisionWaiter;
      categoryDecisionWaiter = null;
      w.reject(new Error('Batch stopped'));
    }
    batchState.paused = false;
    batchState.pendingCategory = null;
    // Best-effort: stop in-flight content-script work
    getChatGptTab().then((tab) => {
      if (tab) {
        chrome.tabs.sendMessage(tab.id, { type: 'STOP_QUEUE' }, () => {
          void chrome.runtime.lastError;
        });
      }
    }).catch(() => {});
    broadcast({ type: 'BATCH_STATE', state: publicState() });
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'GET_BATCH_STATE') {
    sendResponse({ ok: true, state: publicState() });
    return false;
  }

  // Human decision for needs_new_category pause (batch only)
  if (msg.type === 'CATEGORY_DECISION') {
    handleCategoryDecisionMessage(msg)
      .then((r) => sendResponse(r))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  // Single-post path: resolve needs_new_category without batch running
  if (msg.type === 'RESOLVE_CATEGORY') {
    resolveSinglePostCategory(msg)
      .then((r) => sendResponse(r))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  // Forward analyze progress from content script to batch UI
  if (msg.type === 'ANALYZE_PROGRESS') {
    const line = `[${msg.postId || '?'}] ${msg.message || msg.status || ''}`;
    appendLog(line);
    return false;
  }

  // Queue progress (unused in batch but keep SW quiet)
  if (msg.type === 'QUEUE_PROGRESS') {
    return false;
  }

  return false;
});

function publicState() {
  return {
    running: batchState.running,
    stop: batchState.stop,
    paused: batchState.paused,
    halted: batchState.halted,
    haltReason: batchState.haltReason,
    chunkId: batchState.chunkId,
    currentPostId: batchState.currentPostId,
    apiBase: batchState.apiBase,
    chunkSize: batchState.chunkSize,
    postsDoneThisSession: batchState.postsDoneThisSession,
    lastError: batchState.lastError,
    pendingCategory: batchState.pendingCategory,
    rateLimitUntil: batchState.rateLimitUntil || 0,
  };
}

function broadcast(msg) {
  for (const port of ports) {
    try {
      port.postMessage(msg);
    } catch (_) {
      ports.delete(port);
    }
  }
  // Also fire-and-forget for pages without a port
  try {
    chrome.runtime.sendMessage(msg, () => {
      void chrome.runtime.lastError;
    });
  } catch (_) {
    /* ignore */
  }
}

function appendLog(text) {
  const line = `${new Date().toISOString().slice(11, 19)} ${text}`;
  broadcast({ type: 'BATCH_LOG', line });
}

// ─── batch loop ───────────────────────────────────────────────────────────────

async function startBatch(opts = {}) {
  if (batchState.running) {
    return { ok: false, error: 'Batch already running' };
  }

  batchState.running = true;
  batchState.stop = false;
  batchState.paused = false;
  batchState.halted = false;
  batchState.haltReason = null;
  batchState.pendingCategory = null;
  batchState.lastError = null;
  batchState.consecutiveValueless = 0;
  batchState.apiBase = (opts.apiBase || DEFAULT_API_BASE).replace(/\/$/, '');
  batchState.chunkSize = Number(opts.chunkSize) || DEFAULT_CHUNK_SIZE;
  batchState.postsDoneThisSession = 0;
  batchState.chunkId = null;
  batchState.currentPostId = null;
  categoryDecisionWaiter = null;

  broadcast({ type: 'BATCH_STATE', state: publicState() });
  appendLog(`Batch start → ${batchState.apiBase} (chunk=${batchState.chunkSize})`);

  try {
    const prep = await apiPost('/api/prepare-run', {});
    if ((prep.requeuedFailed || 0) + (prep.requeuedEmpty || 0) > 0) {
      appendLog(
        `Requeued for this run: ${prep.requeuedFailed || 0} failed, ${prep.requeuedEmpty || 0} empty-value`,
      );
    }
  } catch (e) {
    appendLog(`prepare-run skipped: ${e.message}`);
  }

  // Fire-and-forget the loop so sendResponse can return
  runBatchLoop().catch((err) => {
    batchState.lastError = err?.message || String(err);
    appendLog(`Batch crashed: ${batchState.lastError}`);
  }).finally(() => {
    batchState.running = false;
    batchState.currentPostId = null;
    broadcast({ type: 'BATCH_STATE', state: publicState() });
    appendLog('Batch idle');
  });

  return { ok: true };
}

async function runBatchLoop() {
  // Health check
  try {
    const health = await apiGet('/api/health');
    if (!health.ok) throw new Error('health not ok');
  } catch (err) {
    throw new Error(
      `Cannot reach batch server at ${batchState.apiBase} — start it with: node server/batch-server.js (${err.message})`,
    );
  }

  const status0 = await apiGet('/api/status');
  appendLog(
    `Queue: total=${status0.total} done=${status0.done} failed=${status0.failed} pending=${status0.pending}`,
  );

  while (!batchState.stop && !batchState.halted) {
    const status = await apiGet('/api/status');
    if (status.halted) {
      await haltBatch(status.haltReason ? 'upload_limit' : 'halt', status.haltReason || 'Server halted');
      break;
    }
    if (!status.pending) {
      appendLog('No pending posts — writing export…');
      try {
        const exp = await apiGet('/api/export');
        appendLog(`Export ready: ${exp.count} result(s)`);
      } catch (e) {
        appendLog(`Export failed: ${e.message}`);
      }
      break;
    }

    const chunk = await apiGet(`/api/next-chunk?size=${batchState.chunkSize}`);
    batchState.chunkId = chunk.chunkId || null;
    broadcast({ type: 'BATCH_STATE', state: publicState() });

    if (chunk.halted) {
      await haltBatch('upload_limit', chunk.haltReason || 'Server halted');
      break;
    }

    if (!chunk.posts || !chunk.posts.length) {
      appendLog('next-chunk empty — done');
      try {
        await apiGet('/api/export');
      } catch (_) {
        /* ignore */
      }
      break;
    }

    appendLog(`── ${chunk.chunkId}: ${chunk.posts.length} post(s) ──`);

    if (!(await waitOutRateLimit())) break;

    // Ensure ChatGPT tab is ready and logged in once per chunk
    let tab;
    try {
      tab = await ensureChatGptTabReady();
    } catch (e) {
      if (e.uploadLimit) {
        await haltBatch('upload_limit', e.message);
        break;
      }
      if (isRateLimitError(e)) {
        const wait = noteRateLimit(e.message);
        appendLog(
          `ChatGPT rate limit at chunk start: ${e.message} — waiting ${(wait / 60000).toFixed(1)} min…`,
        );
        if (!(await waitOutRateLimit())) break;
        continue;
      }
      throw e;
    }
    if (!tab) {
      throw new Error('No ChatGPT tab available — open https://chatgpt.com and stay logged in');
    }

    for (let i = 0; i < chunk.posts.length; i++) {
      if (batchState.stop || batchState.halted) break;

      const post = chunk.posts[i];
      batchState.currentPostId = post.postId;
      broadcast({ type: 'BATCH_STATE', state: publicState() });

      // Fresh chat for each post (composer clean)
      if (i > 0) {
        appendLog('Opening new chat…');
        tab = await openNewChat(tab.id);
        if (!tab) {
          appendLog('Failed to open new chat — aborting chunk');
          break;
        }
        // Small random settle so new-chat → attach is not instant
        const settle = randomBetween(AFTER_NEW_CHAT_MS_MIN, AFTER_NEW_CHAT_MS_MAX);
        appendLog(`Settle ${(settle / 1000).toFixed(1)}s after new chat…`);
        if (!(await sleepInterruptible(settle))) break;
      }

      // Brief human "think" pause before kicking off analysis
      const pre = randomBetween(PRE_POST_MS_MIN, PRE_POST_MS_MAX);
      appendLog(`Pre-post pause ${(pre / 1000).toFixed(1)}s…`);
      if (!(await sleepInterruptible(pre))) break;

      try {
        tab = (await chrome.tabs.get(tab.id)) || tab;
      } catch (_) {
        /* tab may have been replaced */
      }
      await processPostWithRetry(tab.id, post);
      if (batchState.halted) break;

      if (i < chunk.posts.length - 1 && !batchState.stop && !batchState.halted) {
        const delay = humanDelayBetweenPosts();
        appendLog(`Wait ${(delay / 1000).toFixed(1)}s before next post…`);
        if (!(await sleepInterruptible(delay))) break;
      }
    }

    batchState.currentPostId = null;
    broadcast({ type: 'BATCH_STATE', state: publicState() });

    // Optional chunk-complete ack
    try {
      await apiPost('/api/chunk-complete', { chunkId: chunk.chunkId });
    } catch (_) {
      /* ignore */
    }

    if (batchState.stop || batchState.halted) break;

    // Phase 2: close ChatGPT tab(s) after each chunk, then cooldown.
    // Next loop iteration opens a fresh tab via ensureChatGptTabReady.
    const st = await apiGet('/api/status');
    if (st.pending > 0) {
      appendLog(`Chunk done (${st.pending} pending). Closing ChatGPT tab…`);
      await closeChatGptTabs();
      const cool = randomBetween(BETWEEN_CHUNKS_MS_MIN, BETWEEN_CHUNKS_MS_MAX);
      appendLog(`Cooldown ${(cool / 1000).toFixed(0)}s before next chunk…`);
      if (!(await sleepInterruptible(cool))) break;
    }
  }

  if (batchState.halted) {
    appendLog(`Batch halted: ${batchState.haltReason || 'stopped sending'}`);
  } else if (batchState.stop) {
    appendLog('Batch stopped by user');
  } else {
    appendLog('Batch finished');
    reportEvent('batch_finished');
  }
}

async function haltBatch(reason, message) {
  const msg = message || reason || 'halted';
  if (batchState.halted && batchState.haltReason) {
    appendLog(`Already halted: ${batchState.haltReason}`);
    return;
  }
  batchState.halted = true;
  batchState.haltReason = msg;
  batchState.lastError = msg;
  appendLog(`⛔ HALT (${reason || 'halt'}): ${msg} — not sending more requests`);
  try {
    await apiPost('/api/halt', { reason: reason || 'halt', message: msg });
  } catch (e) {
    appendLog(`Could not record halt on server: ${e.message}`);
  }
  broadcast({ type: 'BATCH_STATE', state: publicState() });
}

async function processPostWithRetry(tabId, post) {
  const maxAttempts = 2; // 1 try + 1 retry for non-rate-limit errors
  let lastErr = null;
  let rateLimitWaits = 0;
  let attempt = 1;

  while (attempt <= maxAttempts) {
    if (batchState.stop || batchState.halted) return;

    try {
      if (!(await waitOutRateLimit())) return;
      appendLog(
        attempt === 1 && rateLimitWaits === 0
          ? `Analyze ${post.postId}…`
          : `Retry ${post.postId} (attempt ${attempt}${rateLimitWaits ? `, after ${rateLimitWaits} rate-limit wait(s)` : ''})…`,
      );
      tabId = await waitUntilLoggedIn(tabId);
      if (!(await waitOutRateLimit())) return;
      await processOnePost(tabId, post);
      batchState.consecutiveValueless = 0;
      batchState.postsDoneThisSession += 1;
      broadcast({ type: 'BATCH_STATE', state: publicState() });
      return;
    } catch (err) {
      lastErr = err;

      if (err.uploadLimit) {
        await haltBatch('upload_limit', err.message);
        return;
      }

      if (isRateLimitError(err)) {
        err.rateLimit = true;
        rateLimitWaits += 1;
        const wait = noteRateLimit(err.message);
        appendLog(
          `ChatGPT rate limit: ${err.message} — waiting ${(wait / 60000).toFixed(1)} min then retrying (wait #${rateLimitWaits})…`,
        );
        if (!(await waitOutRateLimit())) return;
        try {
          const tab = await openNewChat(tabId);
          if (tab) tabId = tab.id;
        } catch (openErr) {
          if (openErr.uploadLimit) {
            await haltBatch('upload_limit', openErr.message);
            return;
          }
          if (isRateLimitError(openErr)) {
            lastErr = openErr;
            noteRateLimit(openErr.message);
          }
        }
        continue;
      }

      if (err.notLoggedIn) {
        appendLog('ChatGPT not logged in — waiting, then retrying this post…');
        try {
          tabId = await waitUntilLoggedIn(tabId);
        } catch (waitErr) {
          if (waitErr.uploadLimit) {
            await haltBatch('upload_limit', waitErr.message);
            return;
          }
          if (isRateLimitError(waitErr)) {
            lastErr = waitErr;
            noteRateLimit(waitErr.message);
            continue;
          }
          lastErr = waitErr;
          break;
        }
        continue;
      }

      appendLog(`Fail ${post.postId}: ${err.message}`);

      if (err.valueless) {
        batchState.consecutiveValueless += 1;
        if (batchState.consecutiveValueless >= 2) {
          await haltBatch(
            'upload_limit',
            'Multiple empty ChatGPT responses (no media seen) — likely file upload limit. Stopped sending.',
          );
          // Fall through to mark this post failed so the next run retries it
          break;
        }
      } else {
        batchState.consecutiveValueless = 0;
      }

      if (attempt < maxAttempts && !batchState.stop && !batchState.halted) {
        await sleep(2000);
        const tab = await openNewChat(tabId);
        if (tab) tabId = tab.id;
        attempt += 1;
        continue;
      }
      break;
    }
  }

  if (batchState.stop && !batchState.halted) return;

  // Record failure for this run (requeued automatically on the next run)
  await postResult({
    postId: post.postId,
    ok: false,
    analyzedAt: new Date().toISOString(),
    files: (post.files || []).map((f) => ({ name: f.name, type: f.type, size: f.size })),
    analysis: lastErr?.analysis || null,
    error: lastErr?.message || 'unknown error',
    rawText: lastErr?.rawText || null,
  });
  appendLog(`Marked failed: ${post.postId}`);
}

async function processOnePost(tabId, post) {
  const postId = post.postId;
  const eligible = selectEligibleFiles(post.files || []);
  if (!eligible.length) {
    throw new Error('No eligible media (size/type caps)');
  }

  appendLog(`${postId}: fetching ${eligible.length} file(s)…`);
  const payloads = [];
  for (const f of eligible) {
    const data = await fetchFileAsBase64(f.url);
    payloads.push({
      name: f.name,
      type: f.type || 'application/octet-stream',
      size: f.size,
      data,
    });
  }

  const prompt = await buildPromptFromStorage();
  const settings = await getAnalyzeSettings();

  appendLog(`${postId}: sending ANALYZE_POST…`);
  const response = await sendAnalyzePost(tabId, {
    type: 'ANALYZE_POST',
    postId,
    prompt,
    files: payloads,
    settings,
  });

  if (!response) {
    throw new Error('No response from content script — reload ChatGPT tab');
  }

  if (response.uploadLimit) {
    const err = new Error(response.error || 'ChatGPT file upload limit reached');
    err.uploadLimit = true;
    throw err;
  }
  if (response.rateLimit || isRateLimitError(response)) {
    const err = new Error(response.error || 'ChatGPT rate limit — try again in a few minutes');
    err.rateLimit = true;
    throw err;
  }
  if (response.notLoggedIn) {
    const err = new Error(response.error || 'ChatGPT is not logged in');
    err.notLoggedIn = true;
    throw err;
  }

  if (response.success) {
    const taxonomy = await loadEffectiveTaxonomy();
    const normalized =
      typeof normalizeAnalysis === 'function'
        ? normalizeAnalysis(response.analysis, taxonomy)
        : { ok: true, analysis: response.analysis };

    if (!normalized.ok) {
      throw new Error(normalized.error || 'Invalid analysis JSON shape');
    }

    let analysis = normalized.analysis;
    const emptyReason =
      typeof valuelessAnalysisReason === 'function'
        ? valuelessAnalysisReason(analysis, response.rawText)
        : null;
    if (emptyReason) {
      const err = new Error(emptyReason);
      err.valueless = true;
      err.rawText = response.rawText || null;
      err.analysis = analysis;
      throw err;
    }
    const filesMeta =
      response.files || payloads.map((p) => ({ name: p.name, type: p.type, size: p.size }));
    const analyzedAt = response.analyzedAt || new Date().toISOString();

    // Autonomous path: only pause when model requests a durable new category
    if (analysis.needs_new_category === true || response.needsNewCategory) {
      analysis = await pauseForNewCategory({
        postId,
        analysis,
        files: filesMeta,
        analyzedAt,
        rawText: response.rawText || null,
      });
    }

    await postResult({
      postId,
      ok: true,
      analyzedAt,
      files: filesMeta,
      analysis,
      error: null,
      rawText: null,
    });

    // Also mirror into extension storage for the results panel
    await persistLocalAnalysis({
      postId,
      analyzedAt,
      files: filesMeta,
      analysis,
    });

    const tagNote = (analysis.tags || []).length
      ? ` tags=[${(analysis.tags || []).join(', ')}]`
      : '';
    const sugNote = (analysis.suggested_tags || []).length
      ? ` suggested=${(analysis.suggested_tags || []).length}`
      : '';
    appendLog(`✓ ${postId} → ${analysis.category_id || '?'}${tagNote}${sugNote}`);
    return;
  }

  const err = new Error(response.error || 'Analysis failed');
  err.rawText = response.rawText || null;
  err.analysis = response.analysis || null;
  err.valueless = !!response.valueless;
  err.uploadLimit = !!response.uploadLimit;
  err.rateLimit = !!response.rateLimit || isRateLimitError(response);
  err.notLoggedIn = !!response.notLoggedIn;
  throw err;
}

// ─── new-category pause (batch) ───────────────────────────────────────────────

/**
 * Pause the autonomous batch until the operator picks:
 *  - approve: add suggested category to taxonomy, assign it
 *  - use_existing: map onto an existing category id
 *  - use_other: force category_id=other
 */
function pauseForNewCategory(ctx) {
  return new Promise((resolve, reject) => {
    if (batchState.stop) {
      reject(new Error('Batch stopped'));
      return;
    }

    batchState.paused = true;
    batchState.pendingCategory = {
      postId: ctx.postId,
      analysis: ctx.analysis,
      files: ctx.files,
      analyzedAt: ctx.analyzedAt,
      suggested_category: ctx.analysis?.suggested_category || null,
      suggested_tags: ctx.analysis?.suggested_tags || [],
      metadata: ctx.analysis?.metadata || null,
    };
    categoryDecisionWaiter = { resolve, reject, ctx };
    broadcast({ type: 'BATCH_STATE', state: publicState() });
    broadcast({ type: 'CATEGORY_PAUSE', pending: batchState.pendingCategory });

    const sc = ctx.analysis?.suggested_category;
    appendLog(
      `⏸ PAUSED ${ctx.postId}: needs new category` +
        (sc ? ` → suggest "${sc.name || sc.id}" (${sc.id || '?'})` : '') +
        ' — approve / map existing / use other in the Posts UI',
    );
  });
}

async function handleCategoryDecisionMessage(msg) {
  if (!categoryDecisionWaiter || !batchState.paused) {
    return { ok: false, error: 'No category decision pending' };
  }

  const decision = {
    action: msg.action || 'use_other',
    categoryId: msg.categoryId || null,
    newCategory: msg.newCategory || null,
  };

  const tax = await loadEffectiveTaxonomy();
  const applied =
    typeof applyCategoryDecision === 'function'
      ? applyCategoryDecision(categoryDecisionWaiter.ctx.analysis, decision, tax)
      : {
          taxonomy: tax,
          analysis: {
            ...categoryDecisionWaiter.ctx.analysis,
            needs_new_category: false,
            category_id: decision.action === 'use_existing' ? decision.categoryId : 'other',
          },
        };

  // Persist taxonomy if a new category was approved
  if (decision.action === 'approve') {
    await saveCustomTaxonomy(applied.taxonomy);
    appendLog(
      `Taxonomy updated: +${applied.analysis.category_id} (v${applied.taxonomy.version})`,
    );
  }

  const waiter = categoryDecisionWaiter;
  categoryDecisionWaiter = null;
  batchState.paused = false;
  batchState.pendingCategory = null;
  broadcast({ type: 'BATCH_STATE', state: publicState() });
  appendLog(
    `Category decision for ${waiter.ctx.postId}: ${decision.action}` +
      (applied.analysis.category_id ? ` → ${applied.analysis.category_id}` : ''),
  );

  waiter.resolve(applied.analysis);
  return { ok: true, analysis: applied.analysis, taxonomy: applied.taxonomy };
}

async function resolveSinglePostCategory(msg) {
  const analysis = msg.analysis;
  if (!analysis || analysis.needs_new_category !== true) {
    return { ok: false, error: 'Analysis does not need a category decision' };
  }
  const decision = {
    action: msg.action || 'use_other',
    categoryId: msg.categoryId || null,
    newCategory: msg.newCategory || null,
  };
  const tax = await loadEffectiveTaxonomy();
  const applied =
    typeof applyCategoryDecision === 'function'
      ? applyCategoryDecision(analysis, decision, tax)
      : { taxonomy: tax, analysis: { ...analysis, needs_new_category: false, category_id: 'other' } };

  if (decision.action === 'approve') {
    await saveCustomTaxonomy(applied.taxonomy);
  }

  const entry = {
    postId: msg.postId,
    analyzedAt: msg.analyzedAt || new Date().toISOString(),
    files: msg.files || [],
    analysis: applied.analysis,
  };
  await persistLocalAnalysis(entry);
  return { ok: true, entry, taxonomy: applied.taxonomy };
}

function persistLocalAnalysis(entry) {
  return new Promise((resolve) => {
    chrome.storage.local.get(['postAnalyses'], (vals) => {
      const list = Array.isArray(vals.postAnalyses) ? vals.postAnalyses : [];
      const next = list.filter((x) => x.postId !== entry.postId);
      next.push(entry);
      chrome.storage.local.set({ postAnalyses: next }, () => resolve(next));
    });
  });
}

function loadEffectiveTaxonomy() {
  return new Promise((resolve) => {
    const fallback =
      typeof DEFAULT_TAXONOMY !== 'undefined' ? DEFAULT_TAXONOMY : { version: 1, categories: [] };
    chrome.storage.local.get(['customTaxonomy'], (vals) => {
      const custom = vals && vals.customTaxonomy;
      if (custom && Array.isArray(custom.categories) && custom.categories.length) {
        resolve(custom);
        return;
      }
      resolve(fallback);
    });
  });
}

function saveCustomTaxonomy(taxonomy) {
  return new Promise((resolve) => {
    chrome.storage.local.set({ customTaxonomy: taxonomy }, () => resolve(taxonomy));
  });
}

// ─── media selection (match posts.js policy) ──────────────────────────────────

function isImageMeta(f) {
  const name = f.name || '';
  return (f.type || '').startsWith('image/') || /\.(jpe?g|png|webp|gif|bmp|heic|avif)$/i.test(name);
}

function isVideoMeta(f) {
  const name = f.name || '';
  return (f.type || '').startsWith('video/') || /\.(mp4|mov|webm|mkv|m4v)$/i.test(name);
}

function selectEligibleFiles(files) {
  const images = files
    .filter(isImageMeta)
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  const videos = files
    .filter(isVideoMeta)
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));

  // Prefer images if any; else videos (doc §5 / §10)
  const list = images.length ? [...images, ...videos] : videos;

  const accepted = [];
  for (const f of list) {
    const limit = isVideoMeta(f) ? MAX_VIDEO_BYTES : MAX_IMAGE_BYTES;
    if ((f.size || 0) > limit) continue;
    if (accepted.length >= MAX_MEDIA_FILES) break;
    accepted.push(f);
  }
  return accepted;
}

// ─── ChatGPT tab helpers ──────────────────────────────────────────────────────

async function getChatGptTab() {
  const found = await chrome.tabs.query({
    url: ['https://chatgpt.com/*', 'https://chat.openai.com/*'],
  });
  if (!found.length) return null;
  return found.find((t) => t.active) || found[0];
}

async function ensureContentScript(tabId) {
  try {
    await tabsSend(tabId, { type: 'PING' }, 5000);
    return true;
  } catch (_) {
    try {
      await chrome.scripting.executeScript({
        target: { tabId },
        files: ['defaults.js', 'content.js'],
      });
      await sleep(300);
      await tabsSend(tabId, { type: 'PING' }, 5000);
      return true;
    } catch (e) {
      appendLog(`inject failed: ${e.message}`);
      return false;
    }
  }
}

async function waitForTabComplete(tabId, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const tab = await chrome.tabs.get(tabId);
      if (tab.status === 'complete') return tab;
    } catch {
      return null;
    }
    await sleep(250);
  }
  try {
    return await chrome.tabs.get(tabId);
  } catch {
    return null;
  }
}

async function waitForComposerReady(tabId, timeoutMs = 90000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (batchState.stop || batchState.halted) return false;
    try {
      const pong = await tabsSend(tabId, { type: 'PING' }, 3000);
      if (pong && pong.ok) return true;
    } catch (_) {
      // try inject
      await ensureContentScript(tabId);
    }
    await sleep(500);
  }
  return false;
}

/**
 * Do not send anything until ChatGPT is a logged-in session.
 * Waits (does not fail) while the login / welcome screen is showing.
 */
async function waitUntilLoggedIn(tabId) {
  let lastLog = 0;
  while (!batchState.stop && !batchState.halted) {
    let state = null;
    try {
      state = await tabsSend(tabId, { type: 'CHECK_SESSION' }, 5000);
    } catch (_) {
      await ensureContentScript(tabId);
      try {
        state = await tabsSend(tabId, { type: 'CHECK_SESSION' }, 5000);
      } catch (_) {
        /* tab may be mid-navigation */
      }
    }

    if (state && state.uploadLimit && state.uploadLimit.blocked) {
      const err = new Error(state.uploadLimit.message || 'ChatGPT file upload limit reached');
      err.uploadLimit = true;
      throw err;
    }
    if (state && state.rateLimit && state.rateLimit.blocked) {
      const err = new Error(
        state.rateLimit.message || 'ChatGPT rate limit — try again in a few minutes',
      );
      err.rateLimit = true;
      throw err;
    }
    if (state && state.loggedIn) return tabId;

    if (Date.now() - lastLog > 15000) {
      appendLog('ChatGPT not logged in — waiting. Log in in the browser window…');
      lastLog = Date.now();
    }
    await sleep(4000);

    try {
      await chrome.tabs.get(tabId);
    } catch {
      const tab = await openOrFocusChatGptTab();
      if (tab) tabId = tab.id;
    }
  }
  const err = new Error(batchState.halted ? (batchState.haltReason || 'Halted') : 'Batch stopped');
  if (batchState.halted) err.uploadLimit = /upload limit/i.test(String(batchState.haltReason || ''));
  throw err;
}

async function openOrFocusChatGptTab() {
  let tab = await getChatGptTab();
  if (!tab) {
    appendLog('Opening chatgpt.com…');
    tab = await chrome.tabs.create({ url: NEW_CHAT_URL, active: true });
  } else {
    await chrome.tabs.update(tab.id, { active: true });
  }
  tab = await waitForTabComplete(tab.id);
  if (!tab) return null;
  const ok = await ensureContentScript(tab.id);
  if (!ok) return null;
  return tab;
}

async function ensureChatGptTabReady() {
  let tab = await openOrFocusChatGptTab();
  if (!tab) return null;

  const injected = await waitForComposerReady(tab.id, 30000);
  if (!injected) {
    appendLog('Content script not ready — waiting for ChatGPT page…');
  }

  tab = { id: await waitUntilLoggedIn(tab.id) };
  try {
    tab = await chrome.tabs.get(tab.id);
  } catch {
    return null;
  }
  return tab;
}

async function openNewChat(tabId) {
  try {
    await chrome.tabs.update(tabId, { url: NEW_CHAT_URL });
  } catch (e) {
    appendLog(`navigate failed: ${e.message}`);
    return null;
  }
  let tab = await waitForTabComplete(tabId);
  if (!tab) return null;
  await sleep(800);
  const ok = await ensureContentScript(tab.id);
  if (!ok) return null;
  try {
    const id = await waitUntilLoggedIn(tab.id);
    return await chrome.tabs.get(id);
  } catch (e) {
    if (e.uploadLimit || e.rateLimit) throw e;
    appendLog(`new chat session wait: ${e.message}`);
    return null;
  }
}

/** Close only ChatGPT tabs (leave extension workspace / other tabs alone). */
async function closeChatGptTabs() {
  const found = await chrome.tabs.query({
    url: ['https://chatgpt.com/*', 'https://chat.openai.com/*'],
  });
  for (const t of found) {
    try {
      await chrome.tabs.remove(t.id);
      appendLog(`Closed tab ${t.id}`);
    } catch (e) {
      appendLog(`Could not close tab ${t.id}: ${e.message}`);
    }
  }
  // Brief settle so Chrome tears down the old content-script world
  await sleep(500);
}

// ─── ANALYZE_POST bridge ──────────────────────────────────────────────────────

function sendAnalyzePost(tabId, message) {
  // Long-running: content script holds the channel open (return true)
  // Use a generous wall-clock timeout on our side via Promise.race
  const analyzePromise = tabsSend(tabId, message, (BATCH_TIMEOUT_SEC + 60) * 1000);
  return analyzePromise;
}

function tabsSend(tabId, message, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`tabs.sendMessage timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    try {
      chrome.tabs.sendMessage(tabId, message, (res) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        resolve(res);
      });
    } catch (e) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(e);
    }
  });
}

// ─── API helpers ──────────────────────────────────────────────────────────────

async function apiGet(path) {
  const url = batchState.apiBase + path;
  const res = await fetch(url);
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`GET ${path} → ${res.status} ${text.slice(0, 200)}`);
  }
  return res.json();
}

async function apiPost(path, body) {
  const url = batchState.apiBase + path;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`POST ${path} → ${res.status} ${text.slice(0, 200)}`);
  }
  return res.json();
}

function reportEvent(type, extra) {
  apiPost('/api/event', { type, ...(extra || {}) }).catch((e) => {
    appendLog(`notify ${type} failed: ${e.message}`);
  });
}

async function postResult(payload) {
  return apiPost('/api/results', payload);
}

async function fetchFileAsBase64(relUrl) {
  // relUrl is like /api/posts/x/files/001.jpg
  const url = relUrl.startsWith('http') ? relUrl : batchState.apiBase + relUrl;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`file fetch ${relUrl} → ${res.status}`);
  const buf = await res.arrayBuffer();
  return arrayBufferToBase64(buf);
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

// ─── prompt / settings ────────────────────────────────────────────────────────

async function buildPromptFromStorage() {
  const vals = await storageGet([
    'analysisPromptInput',
    'includeTaxonomyToggle',
    'analysisPromptVersion',
  ]);
  let custom = vals.analysisPromptInput || '';
  // Auto-upgrade stored prompt when schema version advances / legacy text detected
  const storedVer = Number(vals.analysisPromptVersion) || 0;
  const targetVer =
    typeof DEFAULT_PROMPT_VERSION !== 'undefined' ? DEFAULT_PROMPT_VERSION : 2;
  if (
    storedVer < targetVer ||
    (typeof isLegacyAnalysisPrompt === 'function' && isLegacyAnalysisPrompt(custom))
  ) {
    custom = typeof DEFAULT_ANALYSIS_PROMPT !== 'undefined' ? DEFAULT_ANALYSIS_PROMPT.trim() : custom;
    chrome.storage.local.set({
      analysisPromptInput: custom,
      analysisPromptVersion: targetVer,
    });
  }

  const taxonomy = await loadEffectiveTaxonomy();
  // Always append controlled taxonomy — category_id/tags require it
  if (typeof buildFullPrompt === 'function') {
    return buildFullPrompt(custom, taxonomy);
  }
  if (custom && custom.trim()) return custom.trim();
  if (typeof DEFAULT_ANALYSIS_PROMPT !== 'undefined') {
    return DEFAULT_ANALYSIS_PROMPT.trim();
  }
  return 'Return JSON only describing the media.';
}

async function getAnalyzeSettings() {
  const stored = await storageGet(['timeoutInput', 'autoScrollToggle', 'toastToggle']);
  // Batch needs long timeout (upload + model); floor at BATCH_TIMEOUT_SEC
  const userTimeout = parseInt(stored.timeoutInput, 10) || 0;
  return {
    timeout: Math.max(userTimeout, BATCH_TIMEOUT_SEC),
    autoScroll: stored.autoScrollToggle !== false,
    showToast: stored.toastToggle !== false,
  };
}

function storageGet(keys) {
  return new Promise((resolve) => {
    chrome.storage.local.get(keys, (vals) => resolve(vals || {}));
  });
}

// ─── utils ────────────────────────────────────────────────────────────────────

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function randomBetween(min, max) {
  return min + Math.floor(Math.random() * (max - min + 1));
}

function isRateLimitError(errOrResponse) {
  if (!errOrResponse) return false;
  if (errOrResponse.rateLimit) return true;
  const msg = String(errOrResponse.message || errOrResponse.error || '');
  return /rate limit|too many requests|too many messages|try again.{0,40}few minutes|making requests too quickly|limited access to your conversations|please wait.{0,40}few minutes before trying/i.test(
    msg,
  );
}

/** Record a 5–6 min send cooldown. Dialog dismissal does not lift this. */
function noteRateLimit(message) {
  const alreadyWaiting = (batchState.rateLimitUntil || 0) > Date.now() + 5000;
  const wait = randomBetween(RATE_LIMIT_WAIT_MS_MIN, RATE_LIMIT_WAIT_MS_MAX);
  batchState.rateLimitUntil = Math.max(batchState.rateLimitUntil || 0, Date.now() + wait);
  batchState.lastError = message || 'ChatGPT rate limit';
  broadcast({ type: 'BATCH_STATE', state: publicState() });
  if (!alreadyWaiting) {
    reportEvent('rate_limit', {
      message: message || 'ChatGPT rate limit',
      waitMs: wait,
      postId: batchState.currentPostId,
    });
  }
  return wait;
}

/** Block all sends until the rate-limit cooldown expires. */
async function waitOutRateLimit() {
  const remaining = (batchState.rateLimitUntil || 0) - Date.now();
  if (remaining <= 0) return !batchState.stop && !batchState.halted;
  appendLog(
    `Waiting ${(remaining / 60000).toFixed(1)} min for ChatGPT rate limit to lift — not sending`,
  );
  return sleepInterruptible(remaining);
}

/**
 * Sleep in small slices so Stop can interrupt long human delays.
 * @returns {Promise<boolean>} false if stopped mid-wait
 */
async function sleepInterruptible(ms) {
  const end = Date.now() + Math.max(0, ms);
  while (Date.now() < end) {
    if (batchState.stop || batchState.halted) return false;
    const slice = Math.min(500, end - Date.now());
    if (slice <= 0) break;
    await sleep(slice);
  }
  return !batchState.stop;
}

/** Base inter-post gap + occasional longer break for less-robotic timing. */
function humanDelayBetweenPosts() {
  let ms = randomBetween(BETWEEN_POSTS_MS_MIN, BETWEEN_POSTS_MS_MAX);
  if (Math.random() < LONG_PAUSE_CHANCE) {
    const extra = randomBetween(LONG_PAUSE_MS_MIN, LONG_PAUSE_MS_MAX);
    appendLog(`Long pause +${(extra / 1000).toFixed(0)}s (human-like)`);
    ms += extra;
  }
  return ms;
}

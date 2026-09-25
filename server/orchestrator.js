#!/usr/bin/env node
'use strict';

/**
 * Option A — Phase 3 orchestrator
 *
 * 1. Ensures batch-server is up (spawns it if needed)
 * 2. Launches headed Chrome/Chromium with:
 *      --load-extension=<repo>
 *      --user-data-dir=<repo>/chrome-profile-chatgpt
 * 3. Waits for ChatGPT login (first run)
 * 4. Opens extension posts.html?batch=1 to start the batch loop
 * 5. Polls /api/status until pending=0 (extension closes/reopens ChatGPT every 5)
 * 6. Writes final export; exits 0
 *
 * Usage:
 *   node orchestrator.js
 *   node orchestrator.js --chunk-size 5 --login-timeout 600
 *   node orchestrator.js --no-server          # if server already running
 *   node orchestrator.js --chrome /usr/bin/chromium
 */

const http = require('http');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { createLogger } = require('./term-log');

// ─── args ─────────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const out = {
    port: Number(process.env.BATCH_PORT || 3847),
    host: process.env.BATCH_HOST || '127.0.0.1',
    chunkSize: Number(process.env.BATCH_CHUNK_SIZE || 5),
    loginTimeoutSec: Number(process.env.LOGIN_TIMEOUT_SEC || 0), // 0 = wait until logged in
    stallTimeoutSec: Number(process.env.STALL_TIMEOUT_SEC || 900), // 15 min no progress → re-trigger
    pollMs: Number(process.env.POLL_MS || 10000),
    noServer: false,
    chrome: process.env.CHROME_PATH || process.env.CHROMIUM_PATH || '',
    extPath: '',
    profilePath: '',
    headless: false, // ChatGPT needs headed
    dryRun: false, // start server + resolve chrome only
  };

  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === '--port') out.port = Number(next());
    else if (a === '--chunk-size') out.chunkSize = Number(next());
    else if (a === '--login-timeout') out.loginTimeoutSec = Number(next());
    else if (a === '--stall-timeout') out.stallTimeoutSec = Number(next());
    else if (a === '--poll-ms') out.pollMs = Number(next());
    else if (a === '--no-server') out.noServer = true;
    else if (a === '--chrome') out.chrome = next();
    else if (a === '--ext') out.extPath = next();
    else if (a === '--profile') out.profilePath = next();
    else if (a === '--dry-run') out.dryRun = true;
    else if (a === '--help' || a === '-h') {
      printHelp();
      process.exit(0);
    }
  }
  return out;
}

function printHelp() {
  console.log(`
Option A orchestrator — unattended batch over media/

  node orchestrator.js [options]

Options:
  --port N              API port (default 3847)
  --chunk-size N        posts per ChatGPT tab (default 5)
  --login-timeout SEC   wait for ChatGPT login (default 0 = wait until logged in)
  --stall-timeout SEC   re-trigger batch if no progress (default 900)
  --poll-ms MS          status poll interval (default 10000)
  --no-server           do not spawn batch-server (must already be up)
  --chrome PATH         Chrome/Chromium binary
  --ext PATH            unpacked extension root (default: repo root)
  --profile PATH        user-data-dir (default: <repo>/chrome-profile-chatgpt)
  --dry-run             resolve paths / start server only, no Chrome
  -h, --help            this help

Env: BATCH_PORT, CHROME_PATH, LOGIN_TIMEOUT_SEC, STALL_TIMEOUT_SEC
     NTFY_DISABLE, NTFY_TOPIC, NTFY_SERVER, NTFY_TOKEN  (see server/notify.js)
`);
}

// ─── paths / logging ──────────────────────────────────────────────────────────

const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT, 'data');
const LOG_PATH = path.join(DATA_DIR, 'batch.log');

const log = createLogger({ tag: 'orch', logPath: LOG_PATH, ensureDir: DATA_DIR });

// ─── HTTP helpers ─────────────────────────────────────────────────────────────

function apiBase(opts) {
  return `http://${opts.host}:${opts.port}`;
}

function httpJson(method, url, body, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const payload = body != null ? JSON.stringify(body) : null;
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname + u.search,
        method,
        headers: payload
          ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
          : {},
        timeout: timeoutMs,
      },
      (res) => {
        let d = '';
        res.on('data', (c) => (d += c));
        res.on('end', () => {
          let json = null;
          try {
            json = d ? JSON.parse(d) : null;
          } catch {
            json = { raw: d };
          }
          if (res.statusCode >= 400) {
            reject(new Error(`${method} ${u.pathname} → ${res.statusCode} ${d.slice(0, 200)}`));
            return;
          }
          resolve(json);
        });
      },
    );
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error(`timeout ${method} ${url}`));
    });
    if (payload) req.write(payload);
    req.end();
  });
}

async function postEvent(opts, type, extra) {
  try {
    await httpJson('POST', `${apiBase(opts)}/api/event`, { type, ...(extra || {}) });
  } catch (e) {
    log(`notify ${type} failed: ${e.message}`);
  }
}

async function waitForHealth(opts, timeoutMs = 30000) {
  const base = apiBase(opts);
  const deadline = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < deadline) {
    try {
      const h = await httpJson('GET', `${base}/api/health`);
      if (h && h.ok) return true;
    } catch (e) {
      lastErr = e;
    }
    await sleep(400);
  }
  throw new Error(`batch-server not healthy at ${base}: ${lastErr?.message || 'timeout'}`);
}

// ─── batch-server child ───────────────────────────────────────────────────────

let serverChild = null;

function startServer(opts) {
  const script = path.join(__dirname, 'batch-server.js');
  log(`Spawning batch-server: node ${script}`);
  serverChild = spawn(process.execPath, [script], {
    cwd: ROOT,
    env: {
      ...process.env,
      BATCH_PORT: String(opts.port),
      BATCH_HOST: opts.host,
      BATCH_CHUNK_SIZE: String(opts.chunkSize),
    },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  serverChild.on('exit', (code, signal) => {
    log(`batch-server exited code=${code} signal=${signal}`);
    serverChild = null;
  });
  return serverChild;
}

async function ensureServer(opts) {
  const base = apiBase(opts);
  try {
    const h = await httpJson('GET', `${base}/api/health`);
    if (h && h.ok) {
      log(`batch-server already up at ${base}`);
      return { spawned: false };
    }
  } catch (_) {
    /* need spawn */
  }
  if (opts.noServer) {
    throw new Error(`--no-server set but nothing listening on ${base}`);
  }
  startServer(opts);
  await waitForHealth(opts, 20000);
  log(`batch-server ready at ${base}`);
  return { spawned: true };
}

// ─── Chrome discovery ─────────────────────────────────────────────────────────

function findChrome(explicit) {
  if (explicit && fs.existsSync(explicit)) return explicit;
  const candidates = [
    process.env.CHROME_PATH,
    process.env.CHROMIUM_PATH,
    '/usr/bin/google-chrome-stable',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/opt/google/chrome/chrome',
    '/snap/bin/chromium',
  ].filter(Boolean);

  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) return c;
    } catch (_) {
      /* ignore */
    }
  }
  return null;
}

function pidExists(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code !== 'ESRCH';
  }
}

/**
 * Chromium refuses to start if SingletonLock points at another host/pid
 * (exit 21: "profile appears to be in use by another Chromium process").
 * Common after a crash or a hostname change (e.g. msi → omarchy).
 * Safe to drop the lock when that pid is gone or the lock belongs to a
 * different hostname than this machine.
 */
function clearStaleChromiumProfileLock(profilePath) {
  const lockPath = path.join(profilePath, 'SingletonLock');
  let target;
  try {
    target = fs.readlinkSync(lockPath);
  } catch (e) {
    if (e.code === 'ENOENT') return;
    return;
  }

  const m = /^(.+)-(\d+)$/.exec(target);
  if (!m) return;

  const lockHost = m[1];
  const lockPid = Number(m[2]);
  const thisHost = os.hostname();
  const alive = pidExists(lockPid);
  const sameHost = lockHost === thisHost;

  if (sameHost && alive) {
    throw new Error(
      `Chrome profile is in use by Chromium pid=${lockPid}. Close that browser and retry.`,
    );
  }

  for (const name of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
    try {
      fs.unlinkSync(path.join(profilePath, name));
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
  }

  const why = sameHost
    ? `pid ${lockPid} not running`
    : `lock host ${lockHost} != ${thisHost}, pid ${lockPid} ${alive ? 'unknown' : 'not running'}`;
  log(`cleared stale Chromium profile lock (${why})`);
}

// ─── Playwright launch ────────────────────────────────────────────────────────

async function launchBrowser(opts) {
  let playwright;
  try {
    playwright = require('playwright-core');
  } catch (e) {
    throw new Error(
      'playwright-core not installed. Run: cd server && npm install\n' + e.message,
    );
  }

  const chromePath = findChrome(opts.chrome);
  if (!chromePath) {
    throw new Error(
      'No Chrome/Chromium found. Install chromium or pass --chrome /path/to/chrome',
    );
  }
  log(`Chrome binary: ${chromePath}`);

  const extPath = path.resolve(opts.extPath || ROOT);
  const profilePath = path.resolve(opts.profilePath || path.join(ROOT, 'chrome-profile-chatgpt'));
  await fsp.mkdir(profilePath, { recursive: true });
  await fsp.mkdir(DATA_DIR, { recursive: true });

  // Sanity: extension root must have manifest.json
  if (!fs.existsSync(path.join(extPath, 'manifest.json'))) {
    throw new Error(`No manifest.json under extension path: ${extPath}`);
  }
  if (!fs.existsSync(path.join(extPath, 'background.js'))) {
    throw new Error(`No background.js under extension path: ${extPath}`);
  }

  log(`Extension: ${extPath}`);
  log(`Profile:   ${profilePath}`);

  clearStaleChromiumProfileLock(profilePath);

  const context = await playwright.chromium.launchPersistentContext(profilePath, {
    headless: false,
    executablePath: chromePath,
    viewport: null,
    args: [
      `--disable-extensions-except=${extPath}`,
      `--load-extension=${extPath}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-blink-features=AutomationControlled',
    ],
    ignoreDefaultArgs: ['--disable-extensions'],
    timeout: 120000,
  });

  return { context, extPath, profilePath, chromePath };
}

async function getExtensionId(context, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;

  const scan = () => {
    for (const sw of context.serviceWorkers()) {
      const id = idFromWorkerUrl(sw.url());
      if (id) return id;
    }
    // Older / edge: background pages
    try {
      for (const bg of context.backgroundPages?.() || []) {
        const id = idFromWorkerUrl(bg.url());
        if (id) return id;
      }
    } catch (_) {
      /* ignore */
    }
    return null;
  };

  let id = scan();
  if (id) return id;

  while (Date.now() < deadline) {
    try {
      const worker = await context.waitForEvent('serviceworker', { timeout: 2500 });
      id = idFromWorkerUrl(worker.url()) || scan();
      if (id) return id;
    } catch (_) {
      id = scan();
      if (id) return id;
    }
  }

  throw new Error(
    'Could not detect extension service worker / ID. Is background.js registered in manifest?',
  );
}

function idFromWorkerUrl(url) {
  // chrome-extension://<id>/background.js
  const m = String(url || '').match(/^chrome-extension:\/\/([a-p]{32})\//i);
  return m ? m[1] : null;
}

async function waitForChatGptSession(context, opts) {
  log('Opening chatgpt.com — will wait until a logged-in session is ready (no requests until then)');
  let page = await context.newPage();

  const gotoChat = async () => {
    try {
      await page.goto('https://chatgpt.com/', { waitUntil: 'domcontentloaded', timeout: 120000 });
    } catch (e) {
      log(`chatgpt.com navigation warning: ${e.message}`);
    }
  };
  await gotoChat();

  const timeoutSec = Number(opts.loginTimeoutSec) || 0;
  const deadline = timeoutSec > 0 ? Date.now() + timeoutSec * 1000 : Infinity;
  let ready = false;
  let lastLog = 0;

  while (Date.now() < deadline) {
    if (page.isClosed()) {
      log('ChatGPT tab closed — reopening and waiting for login…');
      page = await context.newPage();
      await gotoChat();
    }
    try {
      const state = await page.evaluate(() => {
        const href = location.href;
        const hasComposer = !!(
          document.querySelector('#prompt-textarea') ||
          document.querySelector('[data-testid="composer-text-input"]') ||
          document.querySelector('div[contenteditable="true"]#prompt-textarea') ||
          document.querySelector('textarea[name="prompt-textarea"]') ||
          document.querySelector('[contenteditable="true"].ProseMirror') ||
          document.querySelector('div[contenteditable="true"]')
        );
        const loginLike =
          /auth0|\/auth\/|\/log-in|\/login|signup|oauth/i.test(href) ||
          !!document.querySelector('button[data-testid="login-button"]') ||
          !!document.querySelector('button[data-testid="welcome-login-button"]');
        const bodyText = (document.body && document.body.innerText) || '';
        const asksLogin =
          /log in|sign up|welcome to chatgpt/i.test(bodyText.slice(0, 500)) && !hasComposer;
        return { href, hasComposer, loginLike, asksLogin };
      });

      if (state.hasComposer && !state.loginLike && !state.asksLogin) {
        log(`ChatGPT session ready (${state.href})`);
        ready = true;
        break;
      }
      if (Date.now() - lastLog > 15000) {
        if (state.loginLike || state.asksLogin) {
          log('ChatGPT is not logged in — waiting. Log in in the browser window…');
        } else {
          log(`Waiting for ChatGPT session… (${state.href})`);
        }
        lastLog = Date.now();
      }
    } catch (e) {
      if (Date.now() - lastLog > 15000) {
        log(`login poll: ${e.message}`);
        lastLog = Date.now();
      }
    }
    await sleep(3000);
  }

  if (!ready) {
    throw new Error(
      `ChatGPT login/composer not ready within ${timeoutSec}s. ` +
        'Log in once in the opened profile, then re-run orchestrator.',
    );
  }

  try {
    await page.close();
  } catch (_) {
    /* ignore */
  }
}

async function openBatchUi(context, extensionId) {
  const url = `chrome-extension://${extensionId}/posts.html?batch=1`;
  log(`Opening batch UI: ${url}`);
  const page = await context.newPage();
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
  // Keep this page open so the extension port keeps the service worker alive
  return page;
}

async function retriggerBatch(batchPage) {
  log('Re-triggering batch (stall recovery)…');
  try {
    // Prefer button click so it goes through the same path as the user
    await batchPage.bringToFront();
    const clicked = await batchPage.evaluate(() => {
      const btn = document.getElementById('startBatchBtn');
      if (!btn) return false;
      if (btn.disabled) return 'disabled';
      btn.click();
      return true;
    });
    log(`Start batch click → ${clicked}`);
    if (clicked === 'disabled' || clicked === false) {
      // Reload with ?batch=1
      const u = batchPage.url().split('?')[0] + '?batch=1&t=' + Date.now();
      await batchPage.goto(u, { waitUntil: 'domcontentloaded', timeout: 60000 });
    }
  } catch (e) {
    log(`retrigger failed: ${e.message}`);
  }
}

// ─── main wait loop ───────────────────────────────────────────────────────────

async function waitUntilDone(opts) {
  const base = apiBase(opts);
  let lastFingerprint = '';
  let lastChangeAt = Date.now();
  let lastLogAt = 0;

  while (true) {
    let status;
    try {
      status = await httpJson('GET', `${base}/api/status`);
    } catch (e) {
      log(`status poll error: ${e.message}`);
      await sleep(opts.pollMs);
      continue;
    }

    const fp = `${status.done}|${status.failed}|${status.pending}|${status.halted ? 1 : 0}`;
    if (fp !== lastFingerprint) {
      lastFingerprint = fp;
      lastChangeAt = Date.now();
      log(
        `progress total=${status.total} done=${status.done} failed=${status.failed} pending=${status.pending}` +
          (status.halted ? ` HALTED=${status.haltReason}` : ''),
      );
    } else if (Date.now() - lastLogAt > 60000) {
      log(
        `still waiting… done=${status.done} failed=${status.failed} pending=${status.pending}` +
          (status.halted ? ` HALTED=${status.haltReason}` : ''),
      );
      lastLogAt = Date.now();
    }

    if (status.halted) {
      log(`Halted — ${status.haltReason || 'stopped sending (upload limit or session)'}`);
      return { halted: true, status };
    }

    if (!status.pending) {
      log('Pending empty — batch complete');
      return status;
    }

    const stalledFor = Date.now() - lastChangeAt;
    if (stalledFor > opts.stallTimeoutSec * 1000) {
      log(`No progress for ${Math.round(stalledFor / 1000)}s — will re-trigger batch`);
      return { stalled: true, status };
    }

    await sleep(opts.pollMs);
  }
}

async function writeExport(opts) {
  const base = apiBase(opts);
  const exp = await httpJson('GET', `${base}/api/export`);
  log(`Export: count=${exp.count} → data/export-final.json`);
  return exp;
}

// ─── shutdown ─────────────────────────────────────────────────────────────────

async function shutdown(context, keepServer) {
  try {
    if (context) await context.close();
  } catch (e) {
    log(`context.close: ${e.message}`);
  }
  if (serverChild && !keepServer) {
    log('Stopping spawned batch-server…');
    try {
      serverChild.kill('SIGTERM');
    } catch (_) {
      /* ignore */
    }
    serverChild = null;
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// ─── entry ────────────────────────────────────────────────────────────────────

async function main() {
  const opts = parseArgs(process.argv);
  log('=== Option A orchestrator starting ===');
  log(`repo=${ROOT} port=${opts.port} chunkSize=${opts.chunkSize}`);

  const serverInfo = await ensureServer(opts);
  try {
    const prep = await httpJson('POST', `${apiBase(opts)}/api/prepare-run`, {});
    log(
      `prepare-run requeued failed=${prep.requeuedFailed || 0} empty=${prep.requeuedEmpty || 0} ` +
        `keptFailed=${prep.keptFailed || 0}`,
    );
  } catch (e) {
    log(`prepare-run warning: ${e.message}`);
  }
  const status0 = await httpJson('GET', `${apiBase(opts)}/api/status`);
  log(
    `queue total=${status0.total} done=${status0.done} failed=${status0.failed} pending=${status0.pending}` +
      (status0.halted ? ` HALTED=${status0.haltReason}` : ''),
  );

  if (!status0.pending) {
    log('Nothing pending — writing export and exiting');
    await writeExport(opts);
    await postEvent(opts, 'batch_finished');
    if (serverInfo.spawned) await shutdown(null, false);
    process.exit(0);
  }

  if (opts.dryRun) {
    const chrome = findChrome(opts.chrome);
    log(`dry-run ok chrome=${chrome || '(missing)'}`);
    if (serverInfo.spawned) await shutdown(null, false);
    process.exit(chrome ? 0 : 1);
  }

  let context = null;
  let batchPage = null;
  let exitCode = 0;

  const onSignal = async (sig) => {
    log(`Caught ${sig} — shutting down`);
    await shutdown(context, false);
    process.exit(130);
  };
  process.on('SIGINT', () => onSignal('SIGINT'));
  process.on('SIGTERM', () => onSignal('SIGTERM'));

  try {
    const launched = await launchBrowser(opts);
    context = launched.context;

    const extensionId = await getExtensionId(context);
    log(`Extension ID: ${extensionId}`);

    await waitForChatGptSession(context, opts);

    batchPage = await openBatchUi(context, extensionId);
    // Give auto-start a moment
    await sleep(3000);

    // Outer loop: handle stall recovery by re-clicking Start batch
    while (true) {
      const result = await waitUntilDone(opts);
      if (result.halted) {
        log('Batch halted (not sending more). Writing export of completed work.');
        exitCode = 2;
        break;
      }
      if (result.stalled) {
        await retriggerBatch(batchPage);
        // reset stall clock by poking status (waitUntilDone resets on next change;
        // force a small wait then continue)
        await sleep(5000);
        continue;
      }
      break;
    }

    const exp = await writeExport(opts);
    if (exitCode === 2) {
      log(`=== Halted. ${exp.count} result(s) exported. Re-run later to continue. ===`);
    } else {
      log(`=== Done. ${exp.count} result(s) exported ===`);
      await postEvent(opts, 'batch_finished');
      exitCode = 0;
    }
  } catch (err) {
    log(`FATAL: ${err.message}`);
    console.error(err);
    exitCode = 1;
  } finally {
    // Keep server if we didn't spawn it; always close browser
    await shutdown(context, !serverInfo.spawned);
  }

  process.exit(exitCode);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

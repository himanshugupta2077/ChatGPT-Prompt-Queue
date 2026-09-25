// popup.js
let parsedPrompts = [];
let isRunning = false;

// ─── TABS ─────────────────────────────────────────────────────────────────────
document.querySelectorAll('.tab').forEach(tab => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
    document.querySelectorAll('.panel').forEach(p => p.classList.remove('active'));
    tab.classList.add('active');
    document.getElementById(`tab-${tab.dataset.tab}`).classList.add('active');
  });
});

// ─── SETTINGS PERSISTENCE ──────────────────────────────────────────────────────
const settingIds = ['timeoutInput', 'delayInput', 'autoScrollToggle', 'toastToggle', 'separatorInput'];
chrome.storage.local.get(settingIds, (vals) => {
  if (vals.timeoutInput) document.getElementById('timeoutInput').value = vals.timeoutInput;
  if (vals.delayInput) document.getElementById('delayInput').value = vals.delayInput;
  if (vals.separatorInput) document.getElementById('separatorInput').value = vals.separatorInput;
  if (vals.autoScrollToggle !== undefined) document.getElementById('autoScrollToggle').checked = vals.autoScrollToggle;
  if (vals.toastToggle !== undefined) document.getElementById('toastToggle').checked = vals.toastToggle;
});
settingIds.forEach(id => {
  const el = document.getElementById(id);
  if (!el) return;
  const event = el.type === 'checkbox' ? 'change' : 'input';
  el.addEventListener(event, () => {
    chrome.storage.local.set({ [id]: el.type === 'checkbox' ? el.checked : el.value });
  });
});

// ─── PROMPT PARSING ───────────────────────────────────────────────────────────
const promptInput = document.getElementById('promptInput');
const separatorInput = document.getElementById('separatorInput');

function parsePrompts() {
  const sep = separatorInput.value.trim() || '---';
  const raw = promptInput.value;
  if (!raw.trim()) { parsedPrompts = []; return []; }
  parsedPrompts = raw.split(sep).map(s => s.trim()).filter(s => s.length > 0);
  return parsedPrompts;
}

function updatePreview(statuses) {
  const prompts = parsePrompts();
  const countEl = document.getElementById('promptCount');
  const preview = document.getElementById('queuePreview');

  countEl.textContent = `${prompts.length} prompt${prompts.length !== 1 ? 's' : ''}`;
  countEl.style.color = prompts.length > 0 ? 'var(--accent)' : 'var(--text-dim)';

  if (prompts.length === 0) {
    preview.innerHTML = '<div class="queue-empty">Paste prompts above to preview queue →</div>';
    return;
  }

  preview.innerHTML = prompts.map((p, i) => {
    const status = statuses ? statuses[i] : 'pending';
    const statusLabels = { pending: 'PENDING', sending: 'SENDING...', active: 'WAITING...', done: 'DONE', error: 'ERROR' };
    const preview_text = p.length > 80 ? p.slice(0, 80) + '…' : p;
    return `<div class="queue-item">
      <span class="q-num">#${i+1}</span>
      <span class="q-text">${escapeHtml(preview_text)}</span>
      <span class="q-status ${status}">${statusLabels[status] || 'PENDING'}</span>
    </div>`;
  }).join('');
}

function escapeHtml(s) {
  return s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
}

promptInput.addEventListener('input', () => { if (!isRunning) updatePreview(); });
separatorInput.addEventListener('input', () => { if (!isRunning) updatePreview(); });

// ─── STATUS UI ────────────────────────────────────────────────────────────────
function setStatus(type, text) {
  const bar = document.getElementById('statusBar');
  const textEl = document.getElementById('statusText');
  bar.className = `status-bar ${type}`;
  textEl.textContent = text;
}

function setProgress(current, total) {
  const fillEl = document.getElementById('progressFill');
  const textEl = document.getElementById('progressText');
  if (total === 0) { fillEl.style.width = '0%'; textEl.textContent = ''; return; }
  const pct = Math.round((current / total) * 100);
  fillEl.style.width = pct + '%';
  textEl.textContent = `${current}/${total}`;
}

// ─── START / STOP ─────────────────────────────────────────────────────────────
document.getElementById('startBtn').addEventListener('click', async () => {
  const prompts = parsePrompts();
  if (prompts.length === 0) { setStatus('error', 'No prompts detected — check separator'); return; }

  // Get settings
  const settings = {
    timeout: parseInt(document.getElementById('timeoutInput').value) || 120,
    delay: parseInt(document.getElementById('delayInput').value) || 2,
    autoScroll: document.getElementById('autoScrollToggle').checked,
    showToast: document.getElementById('toastToggle').checked,
  };

  // Get active tab
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.url.match(/chatgpt\.com|chat\.openai\.com/)) {
    setStatus('error', 'Open a ChatGPT tab first!');
    return;
  }

  isRunning = true;
  document.getElementById('startBtn').disabled = true;
  document.getElementById('stopBtn').disabled = false;
  setStatus('running', `Starting queue — ${prompts.length} prompts`);
  setProgress(0, prompts.length);
  updatePreview(prompts.map(() => 'pending'));

  // Send to content script
  chrome.tabs.sendMessage(tab.id, {
    type: 'START_QUEUE',
    prompts,
    settings
  });
});

document.getElementById('stopBtn').addEventListener('click', async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab) chrome.tabs.sendMessage(tab.id, { type: 'STOP_QUEUE' });
  resetUI();
  setStatus('idle', 'Stopped by user');
});

function resetUI() {
  isRunning = false;
  document.getElementById('startBtn').disabled = false;
  document.getElementById('stopBtn').disabled = true;
}

// ─── LISTEN TO CONTENT SCRIPT MESSAGES ───────────────────────────────────────
chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type === 'QUEUE_PROGRESS') {
    const { current, total, status, promptIndex, statuses } = msg;
    setProgress(current, total);
    updatePreview(statuses);

    if (status === 'sending') {
      setStatus('running', `Sending prompt ${promptIndex + 1} of ${total}…`);
    } else if (status === 'waiting') {
      setStatus('running', `Waiting for response to #${promptIndex + 1}…`);
    } else if (status === 'done') {
      setStatus('done', `All ${total} prompts completed ✓`);
      resetUI();
      setProgress(total, total);
    } else if (status === 'stopped') {
      setStatus('idle', 'Queue stopped');
      resetUI();
    } else if (status === 'error') {
      setStatus('error', `Error on prompt ${promptIndex + 1}: ${msg.error || 'unknown'}`);
      resetUI();
    }
  }

});

// ─── POSTS: open full-page workspace (popup dies on file picker) ──────────────
function setPostsStatus(type, text) {
  const bar = document.getElementById('postsStatusBar');
  const textEl = document.getElementById('postsStatusText');
  if (!bar || !textEl) return;
  bar.className = `status-bar ${type}`;
  textEl.textContent = text;
}

function loadSavedResults() {
  chrome.storage.local.get(['postAnalyses'], (vals) => {
    renderResults(vals.postAnalyses || []);
  });
}

function renderResults(list) {
  const countEl = document.getElementById('resultsCount');
  const box = document.getElementById('resultsList');
  if (countEl) countEl.textContent = String(list.length);
  if (!box) return;

  if (!list.length) {
    box.innerHTML = '<div class="queue-empty">No analyses saved yet</div>';
    return;
  }

  const sorted = list.slice().sort((a, b) => (b.analyzedAt || '').localeCompare(a.analyzedAt || ''));
  box.innerHTML = sorted.map((item) => {
    const summary = item.analysis?.summary || item.error || '(no summary)';
    const short = summary.length > 120 ? summary.slice(0, 120) + '…' : summary;
    return `<div class="result-item">
      <div class="rid">${escapeHtml(item.postId || '?')} · ${escapeHtml((item.analyzedAt || '').slice(0, 19).replace('T', ' '))}</div>
      <div class="rsum">${escapeHtml(short)}</div>
    </div>`;
  }).join('');
}

function exportResults() {
  chrome.storage.local.get(['postAnalyses'], (vals) => {
    const list = vals.postAnalyses || [];
    if (!list.length) {
      setPostsStatus('error', 'Nothing to export yet');
      return;
    }
    const payload = {
      version: 1,
      exportedAt: new Date().toISOString(),
      count: list.length,
      results: list,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `instagram-post-analyses-${Date.now()}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    setPostsStatus('done', `Exported ${list.length} analysis result(s)`);
  });
}

function clearResults() {
  if (!confirm('Clear all saved post analyses from the extension?')) return;
  chrome.storage.local.set({ postAnalyses: [] }, () => {
    renderResults([]);
    setPostsStatus('idle', 'Saved analyses cleared');
  });
}

async function openPostsWorkspace() {
  const url = chrome.runtime.getURL('posts.html');
  // Reuse existing workspace tab if already open
  const existing = await chrome.tabs.query({ url });
  if (existing.length) {
    await chrome.tabs.update(existing[0].id, { active: true });
    if (existing[0].windowId) {
      await chrome.windows.update(existing[0].windowId, { focused: true });
    }
  } else {
    await chrome.tabs.create({ url });
  }
  // Popup will close when focus moves to the new tab — that's fine
}

document.getElementById('openPostsWorkspaceBtn')?.addEventListener('click', openPostsWorkspace);
document.getElementById('exportResultsBtn')?.addEventListener('click', exportResults);
document.getElementById('clearResultsBtn')?.addEventListener('click', clearResults);
loadSavedResults();

// ─── COPY CHATS ───────────────────────────────────────────────────────────────
async function copyChats(btn) {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.url.match(/chatgpt\.com|chat\.openai\.com/)) {
    alert('Please open a ChatGPT conversation tab first.');
    return;
  }

  btn.textContent = 'Extracting…';
  btn.disabled = true;

  chrome.tabs.sendMessage(tab.id, { type: 'COPY_CHATS' }, (response) => {
    btn.disabled = false;
    if (chrome.runtime.lastError || !response) {
      btn.innerHTML = `<span style="color:var(--red)">✗ Failed — refresh the page</span>`;
      return;
    }
    if (response.success && response.markdown) {
      // Copy to clipboard via content script already handled, show preview
      btn.classList.add('success');
      btn.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="20 6 9 17 4 12"/></svg> Copied to clipboard!`;
      setTimeout(() => {
        btn.classList.remove('success');
        btn.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1"/></svg> Copy All Chats as Markdown`;
      }, 2500);

      // Show preview
      const outEl = document.getElementById('copyOutput');
      outEl.textContent = response.markdown.slice(0, 1200) + (response.markdown.length > 1200 ? '\n\n[... truncated for preview ...]' : '');
      outEl.classList.add('visible');
    } else {
      btn.innerHTML = `<span style="color:var(--red)">✗ No messages found</span>`;
      setTimeout(() => {
        btn.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1"/></svg> Copy All Chats as Markdown`;
      }, 2000);
    }
  });
}

document.getElementById('copyChatsBtn').addEventListener('click', (e) => copyChats(e.currentTarget));
document.getElementById('headerCopyBtn').addEventListener('click', async () => {
  const btn = document.getElementById('headerCopyBtn');
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.url.match(/chatgpt\.com|chat\.openai\.com/)) {
    btn.textContent = '✗ Not on ChatGPT'; return;
  }
  btn.textContent = 'Copying…';
  chrome.tabs.sendMessage(tab.id, { type: 'COPY_CHATS' }, (response) => {
    if (response?.success) {
      btn.classList.add('success');
      btn.innerHTML = `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="20 6 9 17 4 12"/></svg> Copied!`;
      setTimeout(() => {
        btn.classList.remove('success');
        btn.innerHTML = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1"/></svg> Copy Chats MD`;
      }, 2500);
    } else {
      btn.textContent = '✗ Failed';
    }
  });
});

// Init
updatePreview();

// posts.js — full-page workspace (does not close on folder picker)
'use strict';

let selectedMediaFiles = []; // File objects (may have ._relPath)
let isAnalyzing = false;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;  // 20MB
const MAX_VIDEO_BYTES = 50 * 1024 * 1024;  // 50MB — ChatGPT may still reject very large
const MAX_MEDIA_FILES = 6;

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function setPostsStatus(type, text) {
  const bar = document.getElementById('postsStatusBar');
  const textEl = document.getElementById('postsStatusText');
  if (!bar || !textEl) return;
  bar.className = `status-bar ${type}`;
  textEl.textContent = text;
}

function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function fileRelPath(file) {
  return file._relPath || file.webkitRelativePath || file.name || '';
}

function isImageFile(file) {
  const name = file.name || '';
  return (file.type || '').startsWith('image/') || /\.(jpe?g|png|webp|gif|bmp|heic|avif)$/i.test(name);
}

function isVideoFile(file) {
  const name = file.name || '';
  return (file.type || '').startsWith('video/') || /\.(mp4|mov|webm|mkv|m4v)$/i.test(name);
}

function isMediaFile(file) {
  return isImageFile(file) || isVideoFile(file);
}

function guessMime(file) {
  if (file.type) return file.type;
  const n = (file.name || '').toLowerCase();
  if (n.endsWith('.jpg') || n.endsWith('.jpeg')) return 'image/jpeg';
  if (n.endsWith('.png')) return 'image/png';
  if (n.endsWith('.webp')) return 'image/webp';
  if (n.endsWith('.gif')) return 'image/gif';
  if (n.endsWith('.mp4')) return 'video/mp4';
  if (n.endsWith('.mov')) return 'video/quicktime';
  if (n.endsWith('.webm')) return 'video/webm';
  return 'application/octet-stream';
}

function guessPostIdFromFiles(files) {
  for (const f of files) {
    const rel = fileRelPath(f);
    const parts = rel.split('/').filter(Boolean);
    if (parts.length >= 2) return parts[parts.length - 2];
  }
  return '';
}

function maxBytesFor(file) {
  return isVideoFile(file) ? MAX_VIDEO_BYTES : MAX_IMAGE_BYTES;
}

function getEligibleFiles() {
  const imagesOnly = document.getElementById('imagesOnlyToggle')?.checked;
  let list = selectedMediaFiles.filter(isMediaFile);

  // Prefer images first, then videos (stable numeric name order within type)
  const images = list.filter(isImageFile).sort((a, b) =>
    a.name.localeCompare(b.name, undefined, { numeric: true }));
  const videos = list.filter(isVideoFile).sort((a, b) =>
    a.name.localeCompare(b.name, undefined, { numeric: true }));

  if (imagesOnly) {
    list = images;
  } else if (images.length) {
    // Mixed folder: send images first, then videos if room
    list = [...images, ...videos];
  } else {
    // Video-only post folder
    list = videos;
  }

  const accepted = [];
  const skipped = [];
  for (const f of list) {
    const limit = maxBytesFor(f);
    if (f.size > limit) {
      skipped.push({ file: f, reason: `too large (>${formatBytes(limit)})` });
      continue;
    }
    if (accepted.length >= MAX_MEDIA_FILES) {
      skipped.push({ file: f, reason: 'limit' });
      continue;
    }
    accepted.push(f);
  }

  // If images-only left us empty but videos exist, surface a clear skip reason
  if (!accepted.length && imagesOnly && videos.length) {
    for (const f of videos) {
      skipped.push({ file: f, reason: 'images-only on' });
    }
  }

  return { accepted, skipped, imagesOnly, imageCount: images.length, videoCount: videos.length };
}

function renderFileList() {
  const el = document.getElementById('fileList');
  if (!el) return;

  if (!selectedMediaFiles.length) {
    el.innerHTML = '<div class="file-list-empty">No media selected yet</div>';
    return;
  }

  const { accepted, skipped } = getEligibleFiles();
  const rows = [];

  for (const f of accepted) {
    rows.push(`<div class="file-item">
      <span>${escapeHtml(f.name)}</span>
      <span>${formatBytes(f.size)} · send</span>
    </div>`);
  }
  for (const { file: f, reason } of skipped) {
    rows.push(`<div class="file-item skipped">
      <span>${escapeHtml(f.name)}</span>
      <span>${formatBytes(f.size)} · skip (${reason})</span>
    </div>`);
  }
  for (const f of selectedMediaFiles) {
    if (isMediaFile(f)) continue;
    rows.push(`<div class="file-item skipped">
      <span>${escapeHtml(f.name)}</span>
      <span>skip (not media)</span>
    </div>`);
  }

  el.innerHTML = rows.length
    ? rows.join('')
    : '<div class="file-list-empty">Folder has no eligible media</div>';
}

function fileToBase64Payload(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result || '';
      const base64 = String(result).split(',')[1] || '';
      resolve({
        name: file.name,
        type: guessMime(file),
        size: file.size,
        data: base64,
      });
    };
    reader.onerror = () => reject(reader.error || new Error('Failed to read file'));
    reader.readAsDataURL(file);
  });
}

/**
 * Apply a list of File objects from folder/file pickers.
 * Groups by parent folder; POC keeps one post folder.
 */
function applySelectedFiles(files, preferredPostId) {
  const media = files.filter(isMediaFile);

  // Group by parent folder name
  const byFolder = new Map();
  for (const f of media) {
    const rel = fileRelPath(f);
    const parts = rel.split('/').filter(Boolean);
    const folder = parts.length >= 2 ? parts[parts.length - 2] : (preferredPostId || '_root');
    if (!byFolder.has(folder)) byFolder.set(folder, []);
    byFolder.get(folder).push(f);
  }

  if (!byFolder.size) {
    selectedMediaFiles = [];
    renderFileList();
    setPostsStatus('error', 'No media found (jpg/png/webp/mp4/…) in that selection');
    return;
  }

  let folderKey;
  if (preferredPostId && byFolder.has(preferredPostId)) {
    folderKey = preferredPostId;
  } else if (byFolder.size === 1) {
    folderKey = [...byFolder.keys()][0];
  } else {
    // User picked media/ root — use first folder that has media
    folderKey = [...byFolder.keys()][0];
    setPostsStatus(
      'running',
      `Found ${byFolder.size} post folders — using "${folderKey}" for POC. Pick a single post folder next time.`,
    );
  }

  selectedMediaFiles = byFolder.get(folderKey) || [];
  document.getElementById('postIdInput').value =
    folderKey === '_root' ? (preferredPostId || '') : folderKey;

  const { accepted, imageCount, videoCount } = getEligibleFiles();
  const summary = `${selectedMediaFiles.length} media (${imageCount} image, ${videoCount} video) · will send ${accepted.length}`;
  setPostsStatus('idle', `${folderKey}: ${summary}`);
  renderFileList();
}

/**
 * Modern directory picker (keeps UI open, works with jpg+mp4).
 * Falls back to <input webkitdirectory>.
 */
async function pickPostDirectory() {
  if (typeof showDirectoryPicker === 'function') {
    try {
      const dirHandle = await showDirectoryPicker({ mode: 'read' });
      setPostsStatus('running', `Reading folder “${dirHandle.name}”…`);
      const files = await readDirectoryHandle(dirHandle);
      applySelectedFiles(files, dirHandle.name);
      return;
    } catch (e) {
      if (e && e.name === 'AbortError') {
        setPostsStatus('idle', 'Folder pick cancelled');
        return;
      }
      console.warn('showDirectoryPicker failed, falling back to input', e);
      setPostsStatus('running', 'Falling back to classic folder picker…');
    }
  }
  // Classic picker
  document.getElementById('folderInput').value = '';
  document.getElementById('folderInput').click();
}

/**
 * Read a DirectoryHandle: files in the dir, plus one level of subdirs
 * (so picking media/ still works for POC).
 */
async function readDirectoryHandle(dirHandle, parentPath = '') {
  const out = [];
  const base = parentPath ? `${parentPath}/${dirHandle.name}` : dirHandle.name;

  for await (const [name, entry] of dirHandle.entries()) {
    if (entry.kind === 'file') {
      const file = await entry.getFile();
      // Tag relative path for post-id detection
      try {
        Object.defineProperty(file, '_relPath', {
          value: `${base}/${name}`,
          configurable: true,
        });
      } catch (_) {
        file._relPath = `${base}/${name}`;
      }
      out.push(file);
    } else if (entry.kind === 'directory' && !parentPath) {
      // Only recurse one level when user picked a parent (e.g. media/)
      const nested = await readDirectoryHandle(entry, dirHandle.name);
      out.push(...nested);
    }
  }
  return out;
}

async function getChatGptTab() {
  // Prefer an already-open ChatGPT tab (workspace page is not ChatGPT)
  const found = await chrome.tabs.query({
    url: ['https://chatgpt.com/*', 'https://chat.openai.com/*'],
  });
  if (found.length) {
    // Prefer the most recently accessed / active one
    const active = found.find((t) => t.active) || found[0];
    return active;
  }
  return null;
}

async function ensureContentScript(tabId) {
  try {
    await chrome.tabs.sendMessage(tabId, { type: 'PING' });
    return true;
  } catch (_) {
    try {
      await chrome.scripting.executeScript({
        target: { tabId },
        files: ['defaults.js', 'content.js'],
      });
      await new Promise((r) => setTimeout(r, 250));
      return true;
    } catch (e) {
      console.error('inject failed', e);
      return false;
    }
  }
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
    box.innerHTML = '<div class="file-list-empty">No analyses saved yet</div>';
    return;
  }

  const sorted = list.slice().sort((a, b) => (b.analyzedAt || '').localeCompare(a.analyzedAt || ''));
  box.innerHTML = sorted.map((item) => {
    const a = item.analysis || {};
    const meta = a.metadata || a;
    const summary = meta.summary || item.error || '(no summary)';
    const short = summary.length > 160 ? summary.slice(0, 160) + '…' : summary;
    const cat = a.category_id || (a.needs_new_category ? 'needs-new-category' : '');
    const tags = Array.isArray(a.tags) ? a.tags : [];
    const sug = Array.isArray(a.suggested_tags) ? a.suggested_tags : [];
    const tagHtml = tags.map((t) => `<span class="tag-chip">${escapeHtml(t)}</span>`).join('');
    const sugHtml = sug.map((t) => `<span class="tag-chip sug">${escapeHtml(t)}</span>`).join('');
    return `<div class="result-item">
      <div class="rid">${escapeHtml(item.postId || '?')} · ${escapeHtml((item.analyzedAt || '').slice(0, 19).replace('T', ' '))}</div>
      ${cat ? `<div class="cat-id">${escapeHtml(cat)}${tagHtml || sugHtml ? ' · ' : ''}${tagHtml}${sugHtml}</div>` : ''}
      <div class="rsum">${escapeHtml(short)}</div>
    </div>`;
  }).join('');
}

async function loadEffectiveTaxonomy() {
  return new Promise((resolve) => {
    chrome.storage.local.get(['customTaxonomy'], (vals) => {
      const custom = vals && vals.customTaxonomy;
      if (custom && Array.isArray(custom.categories) && custom.categories.length) {
        resolve(custom);
        return;
      }
      resolve(typeof DEFAULT_TAXONOMY !== 'undefined' ? DEFAULT_TAXONOMY : { version: 1, categories: [] });
    });
  });
}

function fillCategorySelect(taxonomy) {
  const sel = document.getElementById('categoryExistingSelect');
  if (!sel) return;
  const cats = (taxonomy && taxonomy.categories) || [];
  sel.innerHTML = cats
    .map((c) => `<option value="${escapeHtml(c.id)}">${escapeHtml(c.id)} — ${escapeHtml(c.name || '')}</option>`)
    .join('');
  if ([...sel.options].some((o) => o.value === 'other')) sel.value = 'other';
}

/** Pending single-post category decision (when not in batch) */
let pendingSingleCategory = null;

function showCategoryPausePanel(pending, { batch = true } = {}) {
  const card = document.getElementById('categoryPauseCard');
  const details = document.getElementById('categoryPauseDetails');
  const info = document.getElementById('categoryPauseInfo');
  if (!card) return;

  pendingSingleCategory = batch ? null : pending;
  card.style.display = 'block';
  if (info) {
    info.textContent = batch
      ? 'Batch is paused — the model requested a new top-level category. Choose how to continue.'
      : 'This post needs a category decision before it can be saved.';
  }

  const sc = pending?.suggested_category || pending?.analysis?.suggested_category || {};
  const tags = pending?.suggested_tags || pending?.analysis?.suggested_tags || [];
  const title = pending?.metadata?.title || pending?.analysis?.metadata?.title || '';
  const reason = sc.reason || '';
  details.innerHTML = [
    `<strong>Post:</strong> ${escapeHtml(pending?.postId || '?')}`,
    sc.id || sc.name
      ? `<br><strong>Suggested:</strong> ${escapeHtml(sc.name || '')} <code style="color:var(--accent)">${escapeHtml(sc.id || '')}</code>`
      : '',
    sc.description ? `<br><strong>Description:</strong> ${escapeHtml(sc.description)}` : '',
    reason ? `<br><strong>Reason:</strong> ${escapeHtml(reason)}` : '',
    title ? `<br><strong>Title:</strong> ${escapeHtml(title)}` : '',
    tags.length ? `<br><strong>Suggested tags:</strong> ${escapeHtml(tags.join(', '))}` : '',
  ].join('');

  loadEffectiveTaxonomy().then(fillCategorySelect);
  setPostsStatus('paused', `Category decision needed for ${pending?.postId || 'post'}`);
}

function hideCategoryPausePanel() {
  const card = document.getElementById('categoryPauseCard');
  if (card) card.style.display = 'none';
  pendingSingleCategory = null;
}

async function submitCategoryDecision(action) {
  const sel = document.getElementById('categoryExistingSelect');
  const categoryId = sel?.value || 'other';

  // Batch pause path
  if (!pendingSingleCategory) {
    const payload = { type: 'CATEGORY_DECISION', action };
    if (action === 'use_existing') payload.categoryId = categoryId;
    if (action === 'approve') {
      // Background applies suggested_category from pending state
    }
    try {
      const res = await chrome.runtime.sendMessage(payload);
      if (!res?.ok) {
        setPostsStatus('error', res?.error || 'Category decision failed');
        appendBatchLog('Category decision failed: ' + (res?.error || 'unknown'));
        return;
      }
      hideCategoryPausePanel();
      appendBatchLog(`Category decision: ${action}${res.analysis?.category_id ? ' → ' + res.analysis.category_id : ''}`);
      setPostsStatus('running', 'Batch resumed…');
      loadSavedResults();
      refreshBatchServerStatus();
    } catch (e) {
      setPostsStatus('error', e?.message || String(e));
    }
    return;
  }

  // Single-post path
  const pending = pendingSingleCategory;
  try {
    const res = await chrome.runtime.sendMessage({
      type: 'RESOLVE_CATEGORY',
      action,
      categoryId: action === 'use_existing' ? categoryId : null,
      postId: pending.postId,
      analysis: pending.analysis,
      files: pending.files || [],
      analyzedAt: pending.analyzedAt || new Date().toISOString(),
    });
    if (!res?.ok) {
      setPostsStatus('error', res?.error || 'Could not resolve category');
      return;
    }
    hideCategoryPausePanel();
    loadSavedResults();
    setPostsStatus(
      'done',
      `✓ Saved ${pending.postId} → ${res.entry?.analysis?.category_id || '?'}`,
    );
  } catch (e) {
    setPostsStatus('error', e?.message || String(e));
  }
}

function saveAnalysisResult(entry) {
  return new Promise((resolve) => {
    chrome.storage.local.get(['postAnalyses'], (vals) => {
      const list = Array.isArray(vals.postAnalyses) ? vals.postAnalyses : [];
      const next = list.filter((x) => x.postId !== entry.postId);
      next.push(entry);
      chrome.storage.local.set({ postAnalyses: next }, () => {
        renderResults(next);
        resolve(next);
      });
    });
  });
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

function clearSelection() {
  selectedMediaFiles = [];
  document.getElementById('postIdInput').value = '';
  document.getElementById('folderInput').value = '';
  document.getElementById('filesInput').value = '';
  renderFileList();
  setPostsStatus('idle', 'Selection cleared');
}

// Persist settings used on this page
const persistIds = ['imagesOnlyToggle', 'includeTaxonomyToggle', 'analysisPromptInput'];
chrome.storage.local.get(
  [...persistIds, 'timeoutInput', 'autoScrollToggle', 'toastToggle', 'analysisPromptVersion'],
  (vals) => {
  // Default images-only OFF so video folders work; only apply if user set it before
  if (vals.imagesOnlyToggle === true) {
    document.getElementById('imagesOnlyToggle').checked = true;
  } else {
    document.getElementById('imagesOnlyToggle').checked = false;
  }
  if (vals.includeTaxonomyToggle !== undefined) {
    document.getElementById('includeTaxonomyToggle').checked = vals.includeTaxonomyToggle;
  }
  const promptEl = document.getElementById('analysisPromptInput');
  const targetVer = typeof DEFAULT_PROMPT_VERSION !== 'undefined' ? DEFAULT_PROMPT_VERSION : 2;
  const storedVer = Number(vals.analysisPromptVersion) || 0;
  let promptText = vals.analysisPromptInput || '';
  // Upgrade legacy "Do not categorize" prompts to the controlled taxonomy schema
  if (
    storedVer < targetVer ||
    (typeof isLegacyAnalysisPrompt === 'function' && isLegacyAnalysisPrompt(promptText))
  ) {
    promptText = DEFAULT_ANALYSIS_PROMPT.trim();
    chrome.storage.local.set({
      analysisPromptInput: promptText,
      analysisPromptVersion: targetVer,
    });
  }
  promptEl.value = promptText || DEFAULT_ANALYSIS_PROMPT.trim();

  window.__pqSettings = {
    timeout: parseInt(vals.timeoutInput, 10) || 180,
    autoScroll: vals.autoScrollToggle !== false,
    showToast: vals.toastToggle !== false,
  };
});

persistIds.forEach((id) => {
  const el = document.getElementById(id);
  if (!el) return;
  const event = el.type === 'checkbox' ? 'change' : 'input';
  el.addEventListener(event, () => {
    const value = el.type === 'checkbox' ? el.checked : el.value;
    chrome.storage.local.set({ [id]: value });
    if (id === 'imagesOnlyToggle') renderFileList();
  });
});

// File pickers — safe here because this is a full tab, not the action popup
document.getElementById('pickFolderBtn').addEventListener('click', () => {
  pickPostDirectory();
});
document.getElementById('pickFilesBtn').addEventListener('click', () => {
  document.getElementById('filesInput').click();
});

document.getElementById('folderInput').addEventListener('change', (e) => {
  const files = Array.from(e.target.files || []);
  // Tag relative paths from webkitdirectory
  for (const f of files) {
    if (f.webkitRelativePath && !f._relPath) {
      try {
        Object.defineProperty(f, '_relPath', { value: f.webkitRelativePath, configurable: true });
      } catch (_) {
        f._relPath = f.webkitRelativePath;
      }
    }
  }
  applySelectedFiles(files);
});

document.getElementById('filesInput').addEventListener('change', (e) => {
  const files = Array.from(e.target.files || []);
  applySelectedFiles(files);
  if (!document.getElementById('postIdInput').value && files[0]) {
    document.getElementById('postIdInput').value =
      files[0].name.replace(/\.[^.]+$/, '') || '';
  }
});

document.getElementById('clearSelectionBtn').addEventListener('click', clearSelection);
document.getElementById('exportResultsBtn').addEventListener('click', exportResults);
document.getElementById('clearResultsBtn').addEventListener('click', clearResults);

document.getElementById('openChatGptBtn').addEventListener('click', async () => {
  const tab = await getChatGptTab();
  if (tab) {
    await chrome.tabs.update(tab.id, { active: true });
    if (tab.windowId) await chrome.windows.update(tab.windowId, { focused: true });
    setPostsStatus('idle', 'Focused existing ChatGPT tab');
  } else {
    await chrome.tabs.create({ url: 'https://chatgpt.com/' });
    setPostsStatus('idle', 'Opened ChatGPT — come back here to Analyze');
  }
});

document.getElementById('runOnePostBtn').addEventListener('click', async () => {
  if (isAnalyzing) return;

  const postId = (document.getElementById('postIdInput').value || '').trim();
  if (!postId) {
    setPostsStatus('error', 'Set a Post ID (folder shortcode)');
    return;
  }

  const { accepted, videoCount } = getEligibleFiles();
  if (!accepted.length) {
    if (videoCount > 0 && document.getElementById('imagesOnlyToggle')?.checked) {
      setPostsStatus('error', 'Folder has videos only — uncheck “Images only” and retry');
    } else if (videoCount > 0) {
      setPostsStatus('error', 'Videos are over size limit (50MB). Try a smaller clip or add jpg frames.');
    } else {
      setPostsStatus('error', 'No eligible media to send');
    }
    return;
  }

  let tab = await getChatGptTab();
  if (!tab) {
    setPostsStatus('error', 'Open chatgpt.com first (use “Open ChatGPT tab”)');
    return;
  }

  const okInject = await ensureContentScript(tab.id);
  if (!okInject) {
    setPostsStatus('error', 'Could not inject into ChatGPT tab — reload that tab');
    return;
  }

  const includeTaxonomy = document.getElementById('includeTaxonomyToggle')?.checked !== false;
  const custom = document.getElementById('analysisPromptInput')?.value || '';
  const taxonomy = await loadEffectiveTaxonomy();
  const prompt = includeTaxonomy
    ? buildFullPrompt(custom, taxonomy)
    : (custom.trim() || DEFAULT_ANALYSIS_PROMPT.trim());

  // Refresh settings from storage in case popup settings changed
  const stored = await chrome.storage.local.get(['timeoutInput', 'autoScrollToggle', 'toastToggle']);
  const settings = {
    timeout: parseInt(stored.timeoutInput, 10) || 180,
    autoScroll: stored.autoScrollToggle !== false,
    showToast: stored.toastToggle !== false,
  };

  isAnalyzing = true;
  document.getElementById('runOnePostBtn').disabled = true;
  setPostsStatus('running', `Reading ${accepted.length} file(s)…`);

  try {
    const payloads = [];
    for (const f of accepted) {
      payloads.push(await fileToBase64Payload(f));
    }

    setPostsStatus('running', `Sending ${postId} to ChatGPT… keep ChatGPT tab open`);

    // Use callback-style for long-running content-script work (more reliable)
    const response = await new Promise((resolve, reject) => {
      chrome.tabs.sendMessage(
        tab.id,
        {
          type: 'ANALYZE_POST',
          postId,
          prompt,
          files: payloads,
          settings,
        },
        (res) => {
          if (chrome.runtime.lastError) {
            reject(new Error(chrome.runtime.lastError.message));
            return;
          }
          resolve(res);
        },
      );
    });

    if (!response) {
      setPostsStatus('error', 'No response from content script — reload ChatGPT tab');
      return;
    }

    if (response.success) {
      // Model may request a durable new category — pause for human decision
      if (response.needsNewCategory || response.analysis?.needs_new_category) {
        showCategoryPausePanel(
          {
            postId: response.postId || postId,
            analysis: response.analysis,
            files: response.files || [],
            analyzedAt: response.analyzedAt || new Date().toISOString(),
            suggested_category: response.analysis?.suggested_category,
            suggested_tags: response.analysis?.suggested_tags,
            metadata: response.analysis?.metadata,
          },
          { batch: false },
        );
        return;
      }
      loadSavedResults();
      const cat = response.analysis?.category_id || '?';
      const nTags = (response.analysis?.tags || []).length;
      setPostsStatus('done', `✓ Saved ${postId} → ${cat} (${nTags} tags)`);
    } else {
      if (response.rawText) {
        await saveAnalysisResult({
          postId: response.postId || postId,
          analyzedAt: new Date().toISOString(),
          error: response.error,
          rawText: response.rawText,
          analysis: null,
        });
      }
      loadSavedResults();
      setPostsStatus('error', response.error || 'Analysis failed');
    }
  } catch (err) {
    setPostsStatus('error', err?.message || String(err));
  } finally {
    isAnalyzing = false;
    document.getElementById('runOnePostBtn').disabled = false;
  }
});

// Live status from content script
chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type === 'ANALYZE_PROGRESS') {
    const map = {
      preparing: 'running',
      attaching: 'running',
      sending: 'running',
      waiting: 'running',
      extracting: 'running',
      done: 'done',
      error: 'error',
      needs_category: 'paused',
    };
    setPostsStatus(map[msg.status] || 'running', msg.message || msg.status);
    if (msg.status === 'done') loadSavedResults();
  }
  if (msg.type === 'BATCH_LOG' && msg.line) {
    appendBatchLog(msg.line);
  }
  if (msg.type === 'BATCH_STATE' && msg.state) {
    applyBatchState(msg.state);
  }
  if (msg.type === 'CATEGORY_PAUSE' && msg.pending) {
    showCategoryPausePanel(msg.pending, { batch: true });
    appendBatchLog(`Paused for category decision: ${msg.pending.postId || '?'}`);
  }
});

// Refresh list when storage changes (e.g. content script saved while we wait)
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.postAnalyses) {
    renderResults(changes.postAnalyses.newValue || []);
  }
});

// ─── Batch UI (localhost API + background SW) ─────────────────────────────────

const BATCH_API_BASE = 'http://127.0.0.1:3847';
const BATCH_LOG_MAX_LINES = 400;

let batchPort = null;
const batchLogLines = [];

function appendBatchLog(line) {
  batchLogLines.push(line);
  while (batchLogLines.length > BATCH_LOG_MAX_LINES) batchLogLines.shift();
  const el = document.getElementById('batchLog');
  if (!el) return;
  el.textContent = batchLogLines.join('\n');
  el.scrollTop = el.scrollHeight;
}

function applyBatchState(state) {
  const runEl = document.getElementById('batchRunState');
  const curEl = document.getElementById('batchCurrentPost');
  const startBtn = document.getElementById('startBatchBtn');
  const stopBtn = document.getElementById('stopBatchBtn');
  if (runEl) {
    if (state.running && state.paused) {
      runEl.textContent = `paused — new category (${state.currentPostId || '?'})`;
    } else if (state.running) {
      runEl.textContent = state.chunkId
        ? `running (${state.chunkId}, session+${state.postsDoneThisSession || 0})`
        : 'running';
    } else if (state.halted) {
      runEl.textContent = 'halted — upload limit';
    } else {
      runEl.textContent = state.lastError ? `idle — last error` : 'idle';
    }
  }
  if (curEl) curEl.textContent = state.currentPostId || '—';
  if (startBtn) startBtn.disabled = !!state.running;
  if (stopBtn) stopBtn.disabled = !state.running;

  if (state.running && state.paused && state.pendingCategory) {
    showCategoryPausePanel(state.pendingCategory, { batch: true });
  } else if (!state.paused && !pendingSingleCategory) {
    hideCategoryPausePanel();
  }

  if (state.running && state.paused) {
    setPostsStatus('paused', `Batch paused — category decision for ${state.currentPostId || '…'}`);
  } else if (state.halted) {
    setPostsStatus('error', `Halted — ${state.haltReason || 'not sending more requests'}`);
  } else if (state.running) {
    setPostsStatus('running', `Batch: ${state.currentPostId || state.chunkId || '…'}`);
  }
}

function connectBatchPort() {
  try {
    batchPort = chrome.runtime.connect({ name: 'batch-ui' });
    batchPort.onMessage.addListener((msg) => {
      if (msg.type === 'BATCH_LOG' && msg.line) appendBatchLog(msg.line);
      if (msg.type === 'BATCH_STATE' && msg.state) applyBatchState(msg.state);
      if (msg.type === 'CATEGORY_PAUSE' && msg.pending) {
        showCategoryPausePanel(msg.pending, { batch: true });
        appendBatchLog(`Paused for category decision: ${msg.pending.postId || '?'}`);
      }
    });
    batchPort.onDisconnect.addListener(() => {
      batchPort = null;
      // Reconnect after SW restart
      setTimeout(connectBatchPort, 1000);
    });
  } catch (e) {
    console.warn('batch port failed', e);
  }
}

async function refreshBatchServerStatus() {
  const serverEl = document.getElementById('batchServerState');
  const queueEl = document.getElementById('batchQueueState');
  try {
    const health = await fetch(`${BATCH_API_BASE}/api/health`).then((r) => r.json());
    if (!health.ok) throw new Error('not ok');
    if (serverEl) serverEl.textContent = 'up';
    const st = await fetch(`${BATCH_API_BASE}/api/status`).then((r) => r.json());
    if (queueEl) {
      queueEl.textContent = `${st.done}/${st.total} done · ${st.failed} failed · ${st.pending} pending`;
    }
    return st;
  } catch (e) {
    if (serverEl) serverEl.textContent = 'down';
    if (queueEl) queueEl.textContent = '—';
    return null;
  }
}

document.getElementById('startBatchBtn')?.addEventListener('click', async () => {
  let st = await refreshBatchServerStatus();
  if (!st) {
    appendBatchLog('ERROR: batch server not reachable at ' + BATCH_API_BASE);
    appendBatchLog('Run: cd server && node batch-server.js');
    setPostsStatus('error', 'Start batch-server.js first (port 3847)');
    return;
  }
  try {
    const prep = await fetch(`${BATCH_API_BASE}/api/prepare-run`, { method: 'POST' }).then((r) =>
      r.json(),
    );
    if ((prep.requeuedFailed || 0) + (prep.requeuedEmpty || 0) > 0) {
      appendBatchLog(
        `Requeued: ${prep.requeuedFailed || 0} failed, ${prep.requeuedEmpty || 0} empty-value`,
      );
    }
    st = (await refreshBatchServerStatus()) || st;
  } catch (e) {
    appendBatchLog('prepare-run warning: ' + (e?.message || e));
  }
  if (!st.pending) {
    appendBatchLog('Nothing pending — all posts done or permanently skipped');
    setPostsStatus('idle', 'No pending posts on server');
    return;
  }

  // Ensure ChatGPT tab exists
  let tab = await getChatGptTab();
  if (!tab) {
    await chrome.tabs.create({ url: 'https://chatgpt.com/' });
    appendBatchLog('Opened ChatGPT — wait for login/composer, then click Start again if needed');
  }

  appendBatchLog(`Starting batch (${st.pending} pending)…`);
  try {
    const res = await chrome.runtime.sendMessage({
      type: 'START_BATCH',
      apiBase: BATCH_API_BASE,
      chunkSize: 5,
    });
    if (!res?.ok) {
      appendBatchLog('Start failed: ' + (res?.error || 'unknown'));
      setPostsStatus('error', res?.error || 'Could not start batch');
      return;
    }
    setPostsStatus('running', 'Batch running — leave ChatGPT open');
  } catch (e) {
    appendBatchLog('Start error: ' + (e?.message || e));
    setPostsStatus('error', e?.message || String(e));
  }
});

document.getElementById('stopBatchBtn')?.addEventListener('click', async () => {
  try {
    await chrome.runtime.sendMessage({ type: 'STOP_BATCH' });
    appendBatchLog('Stop requested');
  } catch (e) {
    appendBatchLog('Stop error: ' + (e?.message || e));
  }
});

document.getElementById('refreshBatchStatusBtn')?.addEventListener('click', async () => {
  const st = await refreshBatchServerStatus();
  if (st) {
    appendBatchLog(
      `Status: total=${st.total} done=${st.done} failed=${st.failed} pending=${st.pending}`,
    );
  } else {
    appendBatchLog('Server down at ' + BATCH_API_BASE);
  }
  try {
    const res = await chrome.runtime.sendMessage({ type: 'GET_BATCH_STATE' });
    if (res?.state) applyBatchState(res.state);
  } catch (_) {
    /* ignore */
  }
});

// Auto-start batch if opened with ?batch=1
async function maybeAutoStartBatch() {
  const params = new URLSearchParams(location.search);
  if (params.get('batch') !== '1') return;
  appendBatchLog('Auto-start (?batch=1)…');
  await refreshBatchServerStatus();
  document.getElementById('startBatchBtn')?.click();
}

// Category decision buttons (batch pause + single-post)
document.getElementById('categoryApproveBtn')?.addEventListener('click', () => {
  submitCategoryDecision('approve');
});
document.getElementById('categoryMapBtn')?.addEventListener('click', () => {
  submitCategoryDecision('use_existing');
});
document.getElementById('categoryOtherBtn')?.addEventListener('click', () => {
  submitCategoryDecision('use_other');
});

connectBatchPort();
refreshBatchServerStatus();
maybeAutoStartBatch();

loadSavedResults();
setPostsStatus('idle', 'Ready — pick a post folder (this page will stay open)');

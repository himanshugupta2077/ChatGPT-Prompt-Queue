// content.js — injected into chatgpt.com
// Handles: sending prompts, detecting response completion, extracting chat as MD,
//          attaching media files, and capturing post-analysis JSON.

(function () {
  'use strict';

  let queueRunning = false;
  let stopRequested = false;
  let currentTimeout = null;
  let analyzeRunning = false;

  // ─── MESSAGE LISTENER ───────────────────────────────────────────────────────
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg.type === 'START_QUEUE') {
      stopRequested = false;
      runQueue(msg.prompts, msg.settings);
      sendResponse({ ok: true });
    }
    if (msg.type === 'STOP_QUEUE') {
      stopRequested = true;
      if (currentTimeout) clearTimeout(currentTimeout);
      sendProgress({ status: 'stopped', current: 0, total: 0, promptIndex: 0, statuses: [] });
      sendResponse({ ok: true });
    }
    if (msg.type === 'COPY_CHATS') {
      const md = extractChatsAsMarkdown();
      if (md) {
        copyToClipboard(md).then(() => sendResponse({ success: true, markdown: md }));
      } else {
        sendResponse({ success: false });
      }
      return true; // async
    }
    if (msg.type === 'ANALYZE_POST') {
      analyzePost(msg)
        .then((result) => sendResponse(result))
        .catch((err) => sendResponse({
          success: false,
          error: err?.message || String(err),
          uploadLimit: !!err?.uploadLimit,
          rateLimit: !!err?.rateLimit,
          notLoggedIn: !!err?.notLoggedIn,
          valueless: !!err?.valueless,
        }));
      return true; // async
    }
    if (msg.type === 'CHECK_SESSION') {
      sendResponse({ ok: true, page: location.href, ...getChatGptSessionState() });
      return false;
    }
    if (msg.type === 'PING') {
      sendResponse({ ok: true, page: location.href, ...getChatGptSessionState() });
    }
    return true;
  });

  // ─── SEND PROGRESS ──────────────────────────────────────────────────────────
  function sendProgress(data) {
    try { chrome.runtime.sendMessage({ type: 'QUEUE_PROGRESS', ...data }); } catch (_) {}
  }

  // ─── QUEUE RUNNER ───────────────────────────────────────────────────────────
  async function runQueue(prompts, settings) {
    if (queueRunning) return;
    queueRunning = true;
    const total = prompts.length;
    const statuses = prompts.map(() => 'pending');

    for (let i = 0; i < prompts.length; i++) {
      if (stopRequested) break;

      statuses[i] = 'sending';
      sendProgress({ status: 'sending', current: i, total, promptIndex: i, statuses: [...statuses] });

      // Show toast
      if (settings.showToast) showToast(`Sending prompt ${i + 1} / ${total}`);

      // Type + send the prompt
      const ok = await sendPrompt(prompts[i]);
      if (!ok) {
        statuses[i] = 'error';
        sendProgress({ status: 'error', current: i, total, promptIndex: i, statuses: [...statuses], error: 'Could not find input box' });
        queueRunning = false;
        return;
      }

      statuses[i] = 'active';
      sendProgress({ status: 'waiting', current: i + 1, total, promptIndex: i, statuses: [...statuses] });

      // Wait for response to finish
      const finished = await waitForResponseDone(settings.timeout * 1000);
      if (!finished || stopRequested) {
        statuses[i] = stopRequested ? 'pending' : 'error';
        sendProgress({ status: stopRequested ? 'stopped' : 'error', current: i + 1, total, promptIndex: i, statuses: [...statuses], error: 'Timed out' });
        queueRunning = false;
        return;
      }

      statuses[i] = 'done';
      sendProgress({ status: i === total - 1 ? 'done' : 'sending', current: i + 1, total, promptIndex: i, statuses: [...statuses] });

      // Scroll to bottom
      if (settings.autoScroll) window.scrollTo({ top: document.body.scrollHeight, behavior: 'smooth' });

      // Delay before next
      if (i < prompts.length - 1 && settings.delay > 0) {
        await sleep(settings.delay * 1000);
      }
    }

    if (!stopRequested) {
      const finalStatuses = prompts.map(() => 'done');
      sendProgress({ status: 'done', current: total, total, promptIndex: total - 1, statuses: finalStatuses });
      if (settings.showToast) showToast(`✓ All ${total} prompts completed!`, 'success');
    }

    queueRunning = false;
  }

  // ─── SEND PROMPT ────────────────────────────────────────────────────────────
  /**
   * @param {string} text
   * @param {{ readyTimeoutMs?: number, requireEnabled?: boolean }} [opts]
   */
  async function sendPrompt(text, opts = {}) {
    const readyTimeoutMs = opts.readyTimeoutMs ?? 5000;
    const requireEnabled = opts.requireEnabled !== false;

    throwIfRateLimited();

    // Try to find the prompt textarea — ChatGPT uses a contenteditable div or textarea
    const input = getInputElement();
    if (!input) {
      console.error('[PQ] Could not find input element');
      return false;
    }

    // Focus it
    input.focus();
    await sleep(200);

    // Clear existing content
    if (input.tagName === 'TEXTAREA') {
      // Simulate typing via nativeInputValueSetter
      const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
      nativeSetter.call(input, text);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    } else {
      // contenteditable
      input.textContent = '';
      document.execCommand('selectAll', false, null);
      document.execCommand('delete', false, null);
      // Insert text
      const dataTransfer = new DataTransfer();
      dataTransfer.setData('text/plain', text);
      input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dataTransfer, bubbles: true }));
      await sleep(100);
      // Fallback if paste didn't work
      if (!input.textContent.trim()) {
        input.textContent = text;
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }
    }

    await sleep(300);

    // Wait until ChatGPT allows send (uploads finished, button enabled)
    const ready = await waitForSendButtonReady(readyTimeoutMs);
    if (!ready && requireEnabled) {
      console.error('[PQ] Send button never became ready');
      return false;
    }

    const sendBtn = getSendButton();
    if (!sendBtn) {
      throwIfRateLimited();
      // Try pressing Enter as fallback
      input.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true,
      }));
      return true;
    }

    if (isSendButtonDisabled(sendBtn)) {
      console.error('[PQ] Send button still disabled after wait');
      return false;
    }

    throwIfRateLimited();
    sendBtn.click();
    await sleep(800);
    throwIfRateLimited();
    return true;
  }

  function isSendButtonDisabled(btn) {
    if (!btn) return true;
    if (btn.disabled) return true;
    if (btn.getAttribute('aria-disabled') === 'true') return true;
    if (btn.hasAttribute('disabled')) return true;
    // ChatGPT sometimes uses data-disabled / opacity classes
    if (btn.dataset.disabled === 'true') return true;
    const aria = (btn.getAttribute('aria-label') || '').toLowerCase();
    // "Stop" means generating, not send
    if (aria.includes('stop')) return true;
    return false;
  }

  async function waitForSendButtonReady(timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    let lastLog = 0;
    while (Date.now() < deadline && !stopRequested) {
      throwIfRateLimited();
      // Don't send while files are still uploading
      if (isComposerUploading()) {
        if (Date.now() - lastLog > 3000) {
          sendAnalyzeProgress({
            status: 'attaching',
            message: 'Waiting for ChatGPT upload to finish…',
          });
          lastLog = Date.now();
        }
        await sleep(400);
        continue;
      }

      const btn = getSendButton();
      if (btn && !isSendButtonDisabled(btn) && isVisible(btn)) {
        // Stable for a short beat (upload UI can flicker)
        await sleep(500);
        if (!isComposerUploading()) {
          const btn2 = getSendButton();
          if (btn2 && !isSendButtonDisabled(btn2)) return true;
        }
      }
      await sleep(300);
    }
    return false;
  }

  function getInputElement() {
    // Try various selectors ChatGPT uses (has changed over time)
    const selectors = [
      'textarea#prompt-textarea',
      'textarea[data-id="root"]',
      'div#prompt-textarea[contenteditable="true"]',
      'div[contenteditable="true"][data-lexical-editor="true"]',
      'div[contenteditable="true"].ProseMirror',
      'div[contenteditable="true"]',
      'textarea',
    ];
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (el && isVisible(el)) return el;
    }
    return null;
  }

  function getSendButton() {
    // Send button selectors
    const selectors = [
      'button[data-testid="send-button"]',
      'button[aria-label="Send prompt"]',
      'button[aria-label="Send message"]',
      'button.send-button',
      'button[type="submit"]',
    ];
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (el && isVisible(el)) return el;
    }
    // Fallback: find button near the textarea
    const form = document.querySelector('form');
    if (form) {
      const btns = form.querySelectorAll('button');
      for (const btn of btns) {
        if (btn.type === 'submit' || btn.querySelector('svg')) return btn;
      }
    }
    return null;
  }

  function isVisible(el) {
    return !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
  }

  // ─── WAIT FOR RESPONSE DONE ─────────────────────────────────────────────────
  async function waitForResponseDone(timeoutMs) {
    // Wait a bit for the message to be sent and generation to start
    await sleep(1500);

    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline && !stopRequested) {
      throwIfRateLimited();
      if (isGenerating()) {
        // Still generating — wait
        await sleep(500);
      } else {
        // Not generating — wait a tiny bit more to confirm it's truly done
        await sleep(800);
        throwIfRateLimited();
        if (!isGenerating()) return true;
      }
    }

    return false;
  }

  function isGenerating() {
    // Check for stop button (indicates generation in progress)
    const stopBtnSelectors = [
      'button[aria-label="Stop generating"]',
      'button[aria-label="Stop streaming"]',
      'button[data-testid="stop-button"]',
    ];
    for (const sel of stopBtnSelectors) {
      if (document.querySelector(sel)) return true;
    }

    // Check for streaming indicator class
    if (document.querySelector('.result-streaming')) return true;

    // Check for the "generating" data attribute
    const form = document.querySelector('form');
    if (form) {
      const btns = form.querySelectorAll('button');
      for (const btn of btns) {
        const ariaLabel = btn.getAttribute('aria-label') || '';
        if (ariaLabel.toLowerCase().includes('stop')) return true;
        // Check for square stop icon SVG (ChatGPT uses this)
        const svgRect = btn.querySelector('svg rect');
        if (svgRect && btn.querySelector('svg')?.closest('button')?.disabled === false) {
          // Heuristic: if there's a button with a rect SVG (stop icon), it's generating
          const label = btn.closest('[data-testid]')?.dataset?.testid || '';
          if (!label.includes('send')) return true;
        }
      }
    }

    // Fallback: check if there's a blinking cursor in the last assistant message
    const assistantMessages = document.querySelectorAll('[data-message-author-role="assistant"]');
    if (assistantMessages.length > 0) {
      const last = assistantMessages[assistantMessages.length - 1];
      if (last.querySelector('.cursor, .result-streaming, [data-is-streaming]')) return true;
    }

    return false;
  }

  // ─── COPY CHATS ─────────────────────────────────────────────────────────────
  function extractChatsAsMarkdown() {
    const messages = [];

    // Approach 1: data-message-author-role attribute (modern ChatGPT)
    const msgEls = document.querySelectorAll('[data-message-author-role]');
    if (msgEls.length > 0) {
      msgEls.forEach(el => {
        const role = el.getAttribute('data-message-author-role');
        if (role !== 'assistant') return;
        const contentEl = el.querySelector('.markdown, .text-base, [class*="prose"], .whitespace-pre-wrap') || el;
        const text = extractText(contentEl);
        if (text.trim()) messages.push(text);
      });
    }

    // Approach 2: older ChatGPT structure
    if (messages.length === 0) {
      const articles = document.querySelectorAll('article[data-testid*="conversation-turn"]');
      articles.forEach(article => {
        const isUser = article.querySelector('[data-message-author-role="user"]') !== null;
        if (isUser) return;
        const contentEl = article.querySelector('.markdown, .text-base, [class*="prose"]') || article;
        const text = extractText(contentEl);
        if (text.trim()) messages.push(text);
      });
    }

    // Approach 3: old OpenAI chat structure (even = user, odd = assistant)
    if (messages.length === 0) {
      const humanTurns = document.querySelectorAll('.text-base.gap-4');
      humanTurns.forEach((turn, i) => {
        if (i % 2 === 0) return;
        const text = extractText(turn);
        if (text.trim()) messages.push(text);
      });
    }

    if (messages.length === 0) return null;

    return messages.join('\n\n---\n\n');
  }

  function extractText(el) {
    // Remove junk nodes first (clone so we don't touch the real DOM)
    const clone = el.cloneNode(true);
    clone.querySelectorAll(
      'button, [aria-label*="Copy"], [aria-label*="copy"], ' +
      '[data-testid*="copy"], [data-testid*="action"], ' +
      '.copy-button, [class*="action-bar"], [class*="message-actions"]'
    ).forEach(n => n.remove());

    return nodeToMd(clone, 0).replace(/\n{3,}/g, '\n\n').trim();
  }

  function nodeToMd(node, listDepth) {
    // Text node
    if (node.nodeType === Node.TEXT_NODE) {
      return node.textContent;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return '';

    const tag = node.tagName.toLowerCase();

    // Skip hidden / script / style
    if (['script','style','head','noscript'].includes(tag)) return '';

    // ── Block elements that get their children walked ──────────────────────
    if (/^h[1-6]$/.test(tag)) {
      const level = '#'.repeat(parseInt(tag[1]));
      const inner = childrenToMd(node, listDepth).trim();
      return `\n\n${level} ${inner}\n\n`;
    }

    if (tag === 'p') {
      const inner = childrenToMd(node, listDepth).trim();
      return inner ? `\n\n${inner}\n\n` : '';
    }

    if (tag === 'br') return '\n';

    if (tag === 'hr') return '\n\n---\n\n';

    if (tag === 'blockquote') {
      const inner = childrenToMd(node, listDepth).trim();
      return '\n\n' + inner.split('\n').map(l => `> ${l}`).join('\n') + '\n\n';
    }

    // Code blocks
    if (tag === 'pre') {
      const codeEl = node.querySelector('code');
      const lang = (codeEl?.className || node.className).match(/language-(\w+)/)?.[1] || '';
      const text = (codeEl || node).textContent;
      // Strip trailing newline that browsers add
      return `\n\n\`\`\`${lang}\n${text.replace(/\n$/, '')}\n\`\`\`\n\n`;
    }

    if (tag === 'code') {
      // inline code — don't wrap if inside pre (handled above)
      if (node.closest('pre')) return node.textContent;
      return `\`${node.textContent}\``;
    }

    // Inline formatting
    if (tag === 'strong' || tag === 'b') {
      const inner = childrenToMd(node, listDepth);
      return `**${inner.trim()}**`;
    }
    if (tag === 'em' || tag === 'i') {
      const inner = childrenToMd(node, listDepth);
      return `_${inner.trim()}_`;
    }
    if (tag === 'del' || tag === 's') {
      const inner = childrenToMd(node, listDepth);
      return `~~${inner.trim()}~~`;
    }

    if (tag === 'a') {
      const inner = childrenToMd(node, listDepth).trim();
      const href = node.getAttribute('href') || '';
      return href ? `[${inner}](${href})` : inner;
    }

    // Lists
    if (tag === 'ul' || tag === 'ol') {
      const items = [];
      let idx = 1;
      for (const child of node.children) {
        if (child.tagName.toLowerCase() !== 'li') continue;
        const bullet = tag === 'ol' ? `${idx++}.` : '-';
        const indent = '  '.repeat(listDepth);
        // Recurse into li content at increased depth
        const liContent = childrenToMd(child, listDepth + 1).trim();
        // liContent may contain nested list lines already indented
        const lines = liContent.split('\n');
        const firstLine = `${indent}${bullet} ${lines[0]}`;
        const restLines = lines.slice(1).map(l => l ? `${indent}  ${l}` : '').join('\n');
        items.push(restLines ? `${firstLine}\n${restLines}` : firstLine);
      }
      const block = items.join('\n');
      // Top-level list gets surrounding newlines; nested doesn't
      return listDepth === 0 ? `\n\n${block}\n\n` : `\n${block}`;
    }

    if (tag === 'li') {
      // li is handled inside ul/ol above; if somehow standalone just walk children
      return childrenToMd(node, listDepth);
    }

    // Tables (basic)
    if (tag === 'table') {
      return '\n\n' + tableToMd(node) + '\n\n';
    }

    // Default: walk children
    return childrenToMd(node, listDepth);
  }

  function childrenToMd(node, listDepth) {
    let out = '';
    for (const child of node.childNodes) {
      out += nodeToMd(child, listDepth);
    }
    return out;
  }

  function tableToMd(table) {
    const rows = Array.from(table.querySelectorAll('tr'));
    if (!rows.length) return '';
    const toCell = td => td.textContent.trim().replace(/\|/g, '\\|');
    const lines = rows.map((tr, i) => {
      const cells = Array.from(tr.querySelectorAll('th,td')).map(toCell);
      const row = `| ${cells.join(' | ')} |`;
      if (i === 0) {
        const sep = `| ${cells.map(() => '---').join(' | ')} |`;
        return `${row}\n${sep}`;
      }
      return row;
    });
    return lines.join('\n');
  }

  async function copyToClipboard(text) {
    try {
      await navigator.clipboard.writeText(text);
    } catch (_) {
      // Fallback
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.cssText = 'position:fixed;opacity:0;top:0;left:0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
    }
  }

  // ─── TOAST ──────────────────────────────────────────────────────────────────
  function showToast(msg, type = 'info') {
    const existing = document.getElementById('pq-toast');
    if (existing) existing.remove();

    const colors = {
      info: { bg: '#1a1a2e', border: '#00ff88', text: '#00ff88' },
      success: { bg: '#0d1f17', border: '#00ff88', text: '#00ff88' },
      error: { bg: '#1f0d14', border: '#ff4466', text: '#ff4466' },
    };
    const c = colors[type] || colors.info;

    const toast = document.createElement('div');
    toast.id = 'pq-toast';
    toast.style.cssText = `
      position: fixed; bottom: 20px; right: 20px; z-index: 999999;
      background: ${c.bg}; border: 1px solid ${c.border};
      color: ${c.text}; font-family: 'Share Tech Mono', monospace;
      font-size: 12px; padding: 10px 16px; border-radius: 8px;
      box-shadow: 0 4px 20px rgba(0,0,0,0.5);
      animation: pq-slide-in 0.25s ease;
      max-width: 280px;
    `;
    toast.textContent = msg;

    const style = document.createElement('style');
    style.textContent = `@keyframes pq-slide-in { from { transform: translateX(100%); opacity:0; } to { transform: none; opacity:1; } }`;
    toast.appendChild(style);
    document.body.appendChild(toast);

    setTimeout(() => {
      toast.style.transition = 'opacity 0.3s';
      toast.style.opacity = '0';
      setTimeout(() => toast.remove(), 300);
    }, 3000);
  }

  // ─── UTILS ──────────────────────────────────────────────────────────────────
  function sleep(ms) {
    return new Promise(res => setTimeout(res, ms));
  }

  function sendAnalyzeProgress(data) {
    try { chrome.runtime.sendMessage({ type: 'ANALYZE_PROGRESS', ...data }); } catch (_) {}
  }

  // ─── POST ANALYSIS (media + prompt → JSON) ──────────────────────────────────
  async function analyzePost({ postId, prompt, files, settings = {} }) {
    if (analyzeRunning) {
      return { success: false, error: 'Analysis already running' };
    }
    analyzeRunning = true;
    stopRequested = false;

    const timeoutSec = settings.timeout || 180;
    const showToastFlag = settings.showToast !== false;

    try {
      if (!postId) throw new Error('Missing postId');
      if (!prompt || !prompt.trim()) throw new Error('Missing prompt');
      if (!files || !files.length) throw new Error('No media files provided');

      assertSessionReady();

      sendAnalyzeProgress({ status: 'preparing', postId, message: 'Preparing media…' });
      if (showToastFlag) showToast(`Analyzing ${postId}…`);

      // Rebuild File objects from base64 payloads sent by popup
      const fileObjs = files.map((f) => {
        const bytes = base64ToUint8Array(f.data);
        const blob = new Blob([bytes], { type: f.type || 'application/octet-stream' });
        return new File([blob], f.name || 'media.bin', { type: f.type || blob.type });
      });

      sendAnalyzeProgress({
        status: 'attaching',
        postId,
        message: `Attaching ${fileObjs.length} file(s)…`,
      });

      const attached = await attachFiles(fileObjs);
      if (attached.uploadLimit) {
        const err = new Error(attached.error || 'ChatGPT file upload limit reached');
        err.uploadLimit = true;
        throw err;
      }
      if (attached.rateLimit) {
        const err = new Error(attached.error || 'ChatGPT rate limit — try again in a few minutes');
        err.rateLimit = true;
        throw err;
      }
      if (!attached.ok) {
        assertSessionReady();
        throw new Error(attached.error || 'Could not attach files to ChatGPT');
      }
      assertSessionReady();

      // ChatGPT often needs 5–60s+ to upload media before send is allowed
      const uploadWaitMs = Math.max(
        120000, // at least 2 minutes for slow uploads
        Math.min((timeoutSec || 180) * 1000, 300000), // up to 5 min, capped by settings
      );

      sendAnalyzeProgress({
        status: 'attaching',
        postId,
        message: `Waiting for upload (${fileObjs.length} file(s)) — can take a while…`,
      });

      const uploadOk = await waitForUploadsSettled(uploadWaitMs, fileObjs.length);
      if (stopRequested) throw new Error('Stopped by user');
      assertSessionReady();
      if (!uploadOk) {
        throw new Error(
          'Timed out waiting for ChatGPT to finish uploading files. Wait for thumbnails to finish, then try again.',
        );
      }

      sendAnalyzeProgress({
        status: 'sending',
        postId,
        message: 'Upload done — sending prompt…',
      });
      if (showToastFlag) showToast('Upload done — sending…', 'success');

      const assistantCountBefore = countAssistantMessages();
      // Long ready timeout: send stays disabled until every attachment is ready
      assertSessionReady();
      const ok = await sendPrompt(prompt, {
        readyTimeoutMs: uploadWaitMs,
        requireEnabled: true,
      });
      if (!ok) {
        assertSessionReady();
        throw new Error(
          'Could not send — ChatGPT send button stayed disabled (upload may still be running). Wait and retry.',
        );
      }

      sendAnalyzeProgress({ status: 'waiting', postId, message: 'Waiting for ChatGPT response…' });

      const finished = await waitForResponseDone(timeoutSec * 1000);
      if (stopRequested) throw new Error('Stopped by user');
      throwIfRateLimited();
      if (!finished) throw new Error('Timed out waiting for ChatGPT response');

      // Wait until a new assistant message appears (generation finished)
      await waitForNewAssistantMessage(assistantCountBefore, 15000);
      throwIfRateLimited();

      if (settings.autoScroll) {
        window.scrollTo({ top: document.body.scrollHeight, behavior: 'smooth' });
      }

      sendAnalyzeProgress({ status: 'extracting', postId, message: 'Extracting JSON…' });

      const rawText = getLastAssistantText();
      if (!rawText) throw new Error('No assistant response found');
      if (RATE_LIMIT_RE.test(rawText)) {
        const err = new Error('ChatGPT rate limit in reply — try again in a few minutes');
        err.rateLimit = true;
        throw err;
      }

      const parsed = extractJsonFromText(rawText);
      if (!parsed.ok) {
        // Still return raw text so user can inspect / retry
        sendAnalyzeProgress({
          status: 'error',
          postId,
          message: 'Could not parse JSON from response',
        });
        return {
          success: false,
          error: parsed.error,
          postId,
          rawText,
        };
      }

      // Enforce controlled taxonomy (category_id + tags / suggested_tags)
      const taxonomy = await loadEffectiveTaxonomy();
      const normalized =
        typeof normalizeAnalysis === 'function'
          ? normalizeAnalysis(parsed.data, taxonomy)
          : { ok: true, analysis: parsed.data };

      if (!normalized.ok) {
        sendAnalyzeProgress({
          status: 'error',
          postId,
          message: normalized.error || 'Invalid analysis shape',
        });
        return {
          success: false,
          error: normalized.error || 'Invalid analysis shape',
          postId,
          rawText,
        };
      }

      const analysis = normalized.analysis;
      const emptyReason =
        typeof valuelessAnalysisReason === 'function'
          ? valuelessAnalysisReason(analysis, rawText)
          : null;
      if (emptyReason) {
        sendAnalyzeProgress({ status: 'error', postId, message: emptyReason });
        const err = new Error(emptyReason);
        err.valueless = true;
        err.rawText = rawText;
        err.analysis = analysis;
        throw err;
      }

      const needsNew = analysis && analysis.needs_new_category === true;

      if (showToastFlag) {
        showToast(
          needsNew ? `⏸ ${postId}: new category needed` : `✓ ${postId} analyzed`,
          needsNew ? 'error' : 'success',
        );
      }
      sendAnalyzeProgress({
        status: needsNew ? 'needs_category' : 'done',
        postId,
        message: needsNew
          ? `Needs new category: ${analysis.suggested_category?.name || analysis.suggested_category?.id || '?'}`
          : 'Done',
      });

      const result = {
        success: true,
        postId,
        analysis,
        needsNewCategory: needsNew,
        rawText,
        files: fileObjs.map((f) => ({ name: f.name, type: f.type, size: f.size })),
        analyzedAt: new Date().toISOString(),
      };

      // Persist normal results only. New-category requests wait for human decision
      // (background/batch UI) so we don't lock in a wrong category_id.
      if (!needsNew) {
        await persistAnalysis({
          postId: result.postId,
          analyzedAt: result.analyzedAt,
          files: result.files,
          analysis: result.analysis,
        });
      }

      return result;
    } catch (err) {
      const message = err?.message || String(err);
      sendAnalyzeProgress({ status: 'error', postId, message });
      if (showToastFlag) showToast(`Error: ${message}`, 'error');
      return {
        success: false,
        error: message,
        postId,
        uploadLimit: !!err?.uploadLimit,
        rateLimit: !!err?.rateLimit,
        notLoggedIn: !!err?.notLoggedIn,
        valueless: !!err?.valueless,
        rawText: err?.rawText || null,
        analysis: err?.analysis || null,
      };
    } finally {
      analyzeRunning = false;
    }
  }

  function persistAnalysis(entry) {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.get(['postAnalyses'], (vals) => {
          const list = Array.isArray(vals.postAnalyses) ? vals.postAnalyses : [];
          const next = list.filter((x) => x.postId !== entry.postId);
          next.push(entry);
          chrome.storage.local.set({ postAnalyses: next }, () => resolve(next));
        });
      } catch (_) {
        resolve(null);
      }
    });
  }

  /** Load custom taxonomy from storage if present; else DEFAULT_TAXONOMY from defaults.js */
  function loadEffectiveTaxonomy() {
    return new Promise((resolve) => {
      const fallback =
        typeof DEFAULT_TAXONOMY !== 'undefined' ? DEFAULT_TAXONOMY : { version: 1, categories: [] };
      try {
        chrome.storage.local.get(['customTaxonomy'], (vals) => {
          const custom = vals && vals.customTaxonomy;
          if (custom && Array.isArray(custom.categories) && custom.categories.length) {
            resolve(custom);
            return;
          }
          resolve(fallback);
        });
      } catch (_) {
        resolve(fallback);
      }
    });
  }

  function base64ToUint8Array(b64) {
    const binary = atob(b64);
    const len = binary.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  function countAssistantMessages() {
    return document.querySelectorAll('[data-message-author-role="assistant"]').length;
  }

  async function waitForNewAssistantMessage(prevCount, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline && !stopRequested) {
      if (countAssistantMessages() > prevCount) return true;
      await sleep(300);
    }
    // Not fatal — extraction may still find text
    return false;
  }

  function getLastAssistantText() {
    const msgEls = document.querySelectorAll('[data-message-author-role="assistant"]');
    if (msgEls.length > 0) {
      const last = msgEls[msgEls.length - 1];

      // Prefer fenced / code-block JSON when present
      const codeEl = last.querySelector('pre code, code.language-json, code[class*="json"]');
      if (codeEl) {
        const codeText = (codeEl.innerText || codeEl.textContent || '').trim();
        if (codeText) return codeText;
      }

      // Prefer plain text (not markdown conversion) — better for raw JSON
      const contentEl =
        last.querySelector('.markdown, .text-base, [class*="prose"], .whitespace-pre-wrap') || last;
      const plain = (contentEl.innerText || contentEl.textContent || '').trim();
      if (plain) return plain;

      return extractText(contentEl);
    }

    // Fallback to markdown extractor's last message
    const md = extractChatsAsMarkdown();
    if (!md) return null;
    const parts = md.split(/\n\n---\n\n/);
    return parts[parts.length - 1] || null;
  }

  function extractJsonFromText(text) {
    if (!text) return { ok: false, error: 'Empty response' };

    let cleaned = normalizeJsonCandidate(text);

    // Attempt 1: direct
    try {
      return { ok: true, data: JSON.parse(cleaned), method: 'direct' };
    } catch (_) { /* continue */ }

    // Attempt 2: outermost braces
    let slice = sliceJsonObject(cleaned);
    if (slice) {
      try {
        return { ok: true, data: JSON.parse(slice), method: 'slice' };
      } catch (_) { /* continue */ }

      // Attempt 3: repair unescaped quotes inside strings (common ChatGPT failure)
      const repaired = repairUnescapedQuotes(slice);
      try {
        return { ok: true, data: JSON.parse(repaired), method: 'quote-repair' };
      } catch (e1) {
        // Attempt 4: trailing commas / smart quotes
        const repaired2 = repairLooseJson(repaired);
        try {
          return { ok: true, data: JSON.parse(repaired2), method: 'loose-repair' };
        } catch (e2) {
          return {
            ok: false,
            error: `JSON parse failed: ${e2.message}`,
            raw: repaired2.slice(0, 800),
          };
        }
      }
    }

    // Attempt 5: missing opening brace (starts with "title": ...)
    if (/"[a-zA-Z0-9_]+"\s*:/.test(cleaned)) {
      const wrapped = sliceJsonObject(`{${cleaned}}`) || `{${cleaned}}`;
      const repaired = repairLooseJson(repairUnescapedQuotes(wrapped));
      try {
        return { ok: true, data: JSON.parse(repaired), method: 'wrap-repair' };
      } catch (e) {
        return { ok: false, error: `JSON parse failed: ${e.message}`, raw: repaired.slice(0, 800) };
      }
    }

    return { ok: false, error: 'No JSON object found in response', raw: cleaned.slice(0, 500) };
  }

  function normalizeJsonCandidate(text) {
    let cleaned = String(text).trim();

    // Strip markdown fences
    const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenceMatch) cleaned = fenceMatch[1].trim();

    // Normalize fancy quotes that break JSON
    cleaned = cleaned
      .replace(/[\u201C\u201D\u201E\u201F\u2033\u2036]/g, '"')
      .replace(/[\u2018\u2019\u201A\u201B\u2032\u2035]/g, "'");

    // Strip BOM / zero-width chars
    cleaned = cleaned.replace(/^\uFEFF/, '').replace(/[\u200B-\u200D\uFEFF]/g, '');

    // If model omitted outer braces but closed with }
    const t = cleaned.trim();
    if (t.startsWith('"') && t.includes('}') && !t.startsWith('{')) {
      cleaned = `{${t}`;
      if (!cleaned.trim().endsWith('}')) cleaned += '}';
    } else if (t.startsWith('"') && /"confidence"\s*:/.test(t) && !t.includes('{')) {
      cleaned = `{${t}}`;
    }

    return cleaned.trim();
  }

  function sliceJsonObject(text) {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start === -1 || end <= start) return null;
    return text.slice(start, end + 1);
  }

  /**
   * Repair unescaped " inside JSON string values.
   * Heuristic: a " ends a string only if the next non-space char is , } ] or :
   * (or end of input). Otherwise treat it as content and escape it.
   */
  function repairUnescapedQuotes(input) {
    let result = '';
    let inString = false;
    let escaped = false;

    for (let i = 0; i < input.length; i++) {
      const ch = input[i];

      if (!inString) {
        result += ch;
        if (ch === '"') inString = true;
        continue;
      }

      // in string
      if (escaped) {
        result += ch;
        escaped = false;
        continue;
      }

      if (ch === '\\') {
        result += ch;
        escaped = true;
        continue;
      }

      if (ch === '"') {
        let j = i + 1;
        while (j < input.length && /\s/.test(input[j])) j++;
        const next = input[j];
        // End of string if followed by structural token
        if (
          next === undefined ||
          next === ',' ||
          next === '}' ||
          next === ']' ||
          next === ':'
        ) {
          result += '"';
          inString = false;
        } else {
          // Unescaped quote inside value — escape it
          result += '\\"';
        }
        continue;
      }

      // Control chars inside strings break JSON — escape common ones
      if (ch === '\n') { result += '\\n'; continue; }
      if (ch === '\r') { result += '\\r'; continue; }
      if (ch === '\t') { result += '\\t'; continue; }

      result += ch;
    }

    return result;
  }

  function repairLooseJson(input) {
    return input
      // trailing commas before } or ]
      .replace(/,\s*([}\]])/g, '$1')
      // bare newlines already handled; remove accidental double commas
      .replace(/,\s*,/g, ',');
  }

  async function attachFiles(fileList) {
    // Prefer an existing file input (often hidden)
    let input = findFileInput();
    if (!input) {
      // Try clicking the attach / plus button to reveal the input
      const attachBtn = findAttachButton();
      if (attachBtn) {
        attachBtn.click();
        await sleep(400);
        input = findFileInput();
      }
    }

    if (!input) {
      return {
        ok: false,
        error: 'Could not find ChatGPT file upload input. Open a new chat and try again.',
      };
    }

    try {
      const dt = new DataTransfer();
      for (const file of fileList) dt.items.add(file);
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await sleep(800);
      const limit = detectUploadLimit();
      if (limit.blocked) {
        return { ok: false, uploadLimit: true, error: limit.message };
      }
      const rate = detectRateLimit();
      if (rate.blocked) {
        return { ok: false, rateLimit: true, error: rate.message };
      }
      return { ok: true, count: fileList.length };
    } catch (e) {
      return { ok: false, error: `Failed to set files: ${e.message}` };
    }
  }

  function findFileInput() {
    const candidates = Array.from(document.querySelectorAll('input[type="file"]'));
    // Prefer image/video-capable inputs
    const preferred = candidates.find((el) => {
      const accept = (el.getAttribute('accept') || '').toLowerCase();
      return !accept || accept.includes('image') || accept.includes('video') || accept.includes('*');
    });
    return preferred || candidates[0] || null;
  }

  function findAttachButton() {
    const selectors = [
      'button[aria-label*="Attach" i]',
      'button[aria-label*="Upload" i]',
      'button[aria-label*="Add photos" i]',
      'button[aria-label*="Add photos and files" i]',
      'button[data-testid="composer-plus-btn"]',
      'button[data-testid="upload-file-button"]',
    ];
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (el && isVisible(el)) return el;
    }

    // Fallback: plus button near composer
    const form = document.querySelector('form');
    if (form) {
      const btns = form.querySelectorAll('button');
      for (const btn of btns) {
        const label = (btn.getAttribute('aria-label') || btn.textContent || '').toLowerCase();
        if (label.includes('attach') || label.includes('upload') || label.includes('plus')) {
          if (isVisible(btn)) return btn;
        }
      }
    }
    return null;
  }

  /**
   * Wait until composer attachments have finished uploading.
   * Critical: do NOT return immediately if we never detected an "uploading"
   * state — ChatGPT often starts the real upload a second after files are set,
   * and send stays disabled for 5–60s+.
   */
  async function waitForUploadsSettled(timeoutMs, expectedCount = 1) {
    const deadline = Date.now() + timeoutMs;
    const start = Date.now();
    let sawUploadActivity = false;
    let sawAttachment = false;
    let stableReadyMs = 0;
    const STABLE_NEED_MS = 1200; // must stay "ready" this long
    let lastProgressAt = 0;

    // Brief grace so React can mount attachment chips
    await sleep(800);

    while (Date.now() < deadline && !stopRequested) {
      const uploading = isComposerUploading();
      const attachments = countComposerAttachments();
      if (attachments > 0) sawAttachment = true;
      if (uploading) sawUploadActivity = true;

      const elapsed = Date.now() - start;

      const limit = detectUploadLimit();
      if (limit.blocked) {
        const err = new Error(limit.message);
        err.uploadLimit = true;
        throw err;
      }
      throwIfRateLimited();

      // Progress ping every ~3s
      if (Date.now() - lastProgressAt > 3000) {
        const sec = Math.round(elapsed / 1000);
        sendAnalyzeProgress({
          status: 'attaching',
          message: uploading
            ? `ChatGPT still uploading… ${sec}s · ${attachments} attachment(s) visible`
            : `Checking upload finished… ${sec}s · ${attachments} attachment(s)`,
        });
        lastProgressAt = Date.now();
      }

      if (uploading) {
        stableReadyMs = 0;
        await sleep(400);
        continue;
      }

      // Upload is done when spinner/progress is gone. Send button often stays
      // disabled until the prompt text is typed — do NOT require it here.
      // Ready once:
      //  - we saw attachments and upload idle for STABLE_NEED_MS, or
      //  - we saw upload activity then it went idle, or
      //  - fallback: idle for 12s+ (upload UI never matched our selectors)
      const looksReady =
        (sawAttachment && attachments > 0) ||
        sawUploadActivity ||
        elapsed >= 12000;

      if (looksReady) {
        stableReadyMs += 400;
        if (stableReadyMs >= STABLE_NEED_MS) {
          await sleep(500);
          if (!isComposerUploading()) return true;
          stableReadyMs = 0;
        }
      } else {
        stableReadyMs = 0;
      }

      // Keep waiting for chips to appear early on
      if (!sawAttachment && elapsed < Math.min(timeoutMs, 45000)) {
        await sleep(400);
        continue;
      }

      await sleep(400);
    }

    // Soft success: no upload indicators left
    if (!isComposerUploading() && (sawAttachment || sawUploadActivity)) {
      return true;
    }
    // Last resort: if nothing looks like it's uploading, proceed and let
    // sendPrompt wait on the send button (user may still succeed).
    if (!isComposerUploading()) return true;
    return false;
  }

  function getComposerRoot() {
    // Prefer form / main composer region to avoid scanning whole page
    return (
      document.querySelector('form') ||
      document.querySelector('[data-testid="composer"]') ||
      document.querySelector('main') ||
      document.body
    );
  }

  function isComposerUploading() {
    const root = getComposerRoot();
    if (!root) return false;

    // Explicit uploading labels / busy state
    if (root.querySelector(
      '[aria-label*="Uploading" i], [aria-label*="upload in progress" i], ' +
      '[data-testid*="upload-progress" i], [aria-busy="true"]',
    )) {
      // aria-busy can appear on many nodes — narrow if possible
      const busy = root.querySelectorAll('[aria-busy="true"]');
      for (const el of busy) {
        const label = (el.getAttribute('aria-label') || el.textContent || '').toLowerCase();
        if (
          label.includes('upload') ||
          label.includes('attach') ||
          el.closest('[data-testid*="file" i], [data-testid*="attachment" i], [class*="attachment" i]')
        ) {
          return true;
        }
      }
      if (root.querySelector('[aria-label*="Uploading" i], [data-testid*="upload-progress" i]')) {
        return true;
      }
    }

    // Progress bars / spinners near attachments
    const progress = root.querySelectorAll(
      '[role="progressbar"], progress, ' +
      '[class*="progress" i], [class*="spinner" i], [class*="loading" i]',
    );
    for (const el of progress) {
      if (!isVisible(el)) continue;
      // Ignore page-level loaders far from composer attachments
      const nearFile =
        el.closest(
          '[data-testid*="file" i], [data-testid*="attachment" i], ' +
          '[class*="attachment" i], [class*="file-thumbnail" i], form',
        );
      if (nearFile) return true;
    }

    // Text content: "Uploading", "Processing", percentages
    const nodes = root.querySelectorAll('span, div, p, button');
    for (const el of nodes) {
      if (!el.childElementCount || el.children.length <= 2) {
        const t = (el.textContent || '').trim().toLowerCase();
        if (!t || t.length > 40) continue;
        if (
          t === 'uploading' ||
          t.startsWith('uploading') ||
          t.startsWith('processing') ||
          /^\d{1,3}%$/.test(t)
        ) {
          if (isVisible(el)) return true;
        }
      }
    }

    // Send button disabled while composer has attachment-looking chips but no text yet
    // is handled separately; here: circular SVG animate near form
    const animated = root.querySelectorAll('svg animateTransform, svg animate, .animate-spin');
    for (const el of animated) {
      if (el.closest('form') && isVisible(el.closest('svg') || el)) {
        // Stop button spinner during generation — only count if not generating a reply
        if (!isGenerating()) return true;
      }
    }

    return false;
  }

  function countComposerAttachments() {
    const root = getComposerRoot();
    if (!root) return 0;

    const selectors = [
      '[data-testid*="file-thumbnail" i]',
      '[data-testid*="attachment" i]',
      '[data-testid*="composer-attachment" i]',
      'img[alt*="Uploaded" i]',
      'form img[src^="blob:"]',
      'form img[src^="data:"]',
      'form video',
      '[class*="attachment" i] img',
      // remove/delete chip buttons often sit on each attachment
      'form button[aria-label*="Remove" i]',
      'form button[aria-label*="remove file" i]',
      'form button[aria-label*="Delete" i]',
    ];

    const found = new Set();
    for (const sel of selectors) {
      root.querySelectorAll(sel).forEach((el) => {
        if (isVisible(el) || el.closest('form')) found.add(el);
      });
    }
    // Prefer counting remove-buttons / thumbnails as distinct attachments
    const removes = root.querySelectorAll(
      'form button[aria-label*="Remove" i], form button[aria-label*="remove file" i]',
    );
    if (removes.length) return removes.length;

    const imgs = root.querySelectorAll('form img[src^="blob:"], form img[src^="data:"], form video');
    if (imgs.length) return imgs.length;

    return found.size ? Math.min(found.size, 12) : 0;
  }

  const UPLOAD_LIMIT_RE =
    /you('ve| have) reached.{0,60}(file|upload) limit|file upload limit|too many files|uploads? (are )?(temporarily )?(unavailable|disabled)|unable to upload|can('t|not) upload|upload.{0,30}not (available|allowed|accepted)|limit of files you can upload|you've uploaded too many|daily (file )?upload limit|attachment limit|no longer (able to )?accept.{0,20}(files|uploads)|maximum number of files|out of (file )?uploads/i;

  const RATE_LIMIT_RE =
    /try again (in|after).{0,24}(a )?few minutes|rate.?limit|too many (messages|requests)|you('ve| have) (reached|hit).{0,50}(usage|message|request).{0,20}(cap|limit)|you('ve| have) sent too many|you've hit the (rate )?limit|please wait.{0,40}(a )?few minutes|usage cap|making requests too quickly|temporarily limited access to your conversations/i;

  function collectLimitBannerText() {
    const chunks = [];
    const pushText = (el, max) => {
      if (!el) return;
      const t = (el.innerText || el.textContent || '').trim();
      if (t) chunks.push(t.slice(0, max || 2500));
    };

    document.querySelectorAll(
      '[role="alert"], [role="status"], [data-testid*="toast" i], [data-testid*="banner" i], ' +
      '[class*="toast" i], [class*="snackbar" i], dialog, [role="dialog"]',
    ).forEach((el) => pushText(el, 1500));

    pushText(getComposerRoot(), 4000);
    if (document.body) {
      chunks.push((document.body.innerText || '').slice(0, 2500));
    }
    return chunks.join('\n');
  }

  function detectUploadLimit() {
    const attach = findAttachButton();
    const extra = [];
    if (attach) {
      const label = [
        attach.getAttribute('aria-label'),
        attach.getAttribute('title'),
        attach.textContent,
      ].filter(Boolean).join(' ');
      if (label) extra.push(label);
      if (attach.disabled || attach.getAttribute('aria-disabled') === 'true') {
        if (UPLOAD_LIMIT_RE.test(label)) {
          return { blocked: true, message: 'ChatGPT file upload limit reached (attach disabled)' };
        }
      }
    }

    const blob = [collectLimitBannerText(), extra.join(' ')].filter(Boolean).join('\n');
    const m = blob.match(UPLOAD_LIMIT_RE);
    if (m) {
      return { blocked: true, message: `ChatGPT file upload limit: ${m[0]}` };
    }
    return { blocked: false, message: null };
  }

  function findRateLimitDialog() {
    const dialogs = document.querySelectorAll('[role="dialog"], dialog');
    for (const el of dialogs) {
      if (!isVisible(el)) continue;
      const t = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
      if (!t) continue;
      if (RATE_LIMIT_RE.test(t) && !UPLOAD_LIMIT_RE.test(t)) return el;
    }
    return null;
  }

  function dismissRateLimitDialog(dialog) {
    const root = dialog || findRateLimitDialog();
    if (!root) return false;
    const btns = root.querySelectorAll('button');
    for (const btn of btns) {
      const label = (btn.innerText || btn.textContent || '').replace(/\s+/g, ' ').trim();
      if (/^(got it|ok|okay|dismiss|close)$/i.test(label)) {
        btn.click();
        return true;
      }
    }
    return false;
  }

  function detectRateLimit() {
    const dialog = findRateLimitDialog();
    if (dialog) {
      const t = (dialog.innerText || dialog.textContent || '').replace(/\s+/g, ' ').trim();
      const m = t.match(RATE_LIMIT_RE);
      return { blocked: true, message: `ChatGPT rate limit: ${m ? m[0] : 'Too many requests'}` };
    }
    const blob = collectLimitBannerText();
    const m = blob.match(RATE_LIMIT_RE);
    if (!m) return { blocked: false, message: null };
    // File-upload cap is a different halt path — don't treat it as a waitable rate limit.
    if (UPLOAD_LIMIT_RE.test(m[0])) return { blocked: false, message: null };
    return { blocked: true, message: `ChatGPT rate limit: ${m[0]}` };
  }

  function throwIfRateLimited() {
    const rate = detectRateLimit();
    if (!rate.blocked) return;
    // Close the modal so the page is usable after the 5-min cooldown.
    // Background still waits — dismissing is not permission to send.
    dismissRateLimitDialog();
    const err = new Error(rate.message || 'ChatGPT rate limit — try again in a few minutes');
    err.rateLimit = true;
    throw err;
  }

  function getChatGptSessionState() {
    const href = location.href || '';
    const hasComposer = !!getInputElement();
    const loginLike =
      /auth0|\/auth\/|\/log-in|\/login|signup|oauth/i.test(href) ||
      !!document.querySelector(
        'button[data-testid="login-button"], button[data-testid="welcome-login-button"], ' +
        'a[data-testid="login-button"], button[data-testid="login-button-header"]',
      );
    const bodyText = ((document.body && document.body.innerText) || '').slice(0, 800);
    const asksLogin =
      /log in|sign up|welcome to chatgpt/i.test(bodyText) && !hasComposer;
    const uploadLimit = detectUploadLimit();
    const rateLimit = detectRateLimit();
    const loggedIn = hasComposer && !loginLike && !asksLogin;
    return {
      href,
      loggedIn,
      hasComposer,
      loginLike,
      asksLogin,
      uploadLimit,
      rateLimit,
    };
  }

  function assertSessionReady() {
    const state = getChatGptSessionState();
    if (state.uploadLimit && state.uploadLimit.blocked) {
      const err = new Error(state.uploadLimit.message || 'ChatGPT file upload limit reached');
      err.uploadLimit = true;
      throw err;
    }
    if (state.rateLimit && state.rateLimit.blocked) {
      dismissRateLimitDialog();
      const err = new Error(state.rateLimit.message || 'ChatGPT rate limit — try again in a few minutes');
      err.rateLimit = true;
      throw err;
    }
    if (!state.loggedIn) {
      const err = new Error('ChatGPT is not logged in');
      err.notLoggedIn = true;
      throw err;
    }
    return state;
  }

})();

// content.js — injected into chatgpt.com
// Handles: sending prompts, detecting response completion, extracting chat as MD

(function () {
  'use strict';

  let queueRunning = false;
  let stopRequested = false;
  let currentTimeout = null;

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
  async function sendPrompt(text) {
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

    // Find and click send button
    const sendBtn = getSendButton();
    if (!sendBtn) {
      // Try pressing Enter as fallback
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
      return true;
    }

    // Wait for send button to be enabled
    let attempts = 0;
    while (sendBtn.disabled && attempts < 30) {
      await sleep(100);
      attempts++;
    }

    sendBtn.click();
    return true;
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
      if (isGenerating()) {
        // Still generating — wait
        await sleep(500);
      } else {
        // Not generating — wait a tiny bit more to confirm it's truly done
        await sleep(800);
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

})();

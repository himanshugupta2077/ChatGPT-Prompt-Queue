# Option A — Unattended Batch Automation (Handoff Spec)

> Give this document to an implementation AI. It describes **what** we are building, **why**, and **how** (Option A). Do not redesign unless blocked; follow this architecture.

---

## 1. What we are doing

We already have a **Chrome extension** that:

1. Takes one Instagram post’s media (images/video from a local folder under `media/<postId>/`)
2. Attaches it to **ChatGPT in the browser** (`chatgpt.com`)
3. Sends a fixed **analysis prompt** (factual JSON schema + optional taxonomy tags)
4. Waits for ChatGPT to finish (including slow file uploads)
5. Parses the assistant JSON (with repair for unescaped quotes)
6. Saves results in extension storage and allows **Export JSON**

**Goal now:** process **all** post folders under `media/` unattended:

- Work in **chunks of 5** post directories
- For each chunk: open ChatGPT → analyze 5 posts sequentially → **close ChatGPT tab** → open a fresh one → next 5
- Resume after crash (skip already-done `postId`s)
- Append results to disk; export final JSON in the same shape as the manual export

This is **Option A**: a **local Node orchestrator launches Chrome** (with the extension loaded and a persistent profile), drives the loop, and feeds media via a **localhost API**. The extension does **not** rely on manual directory pickers for batch mode.

---

## 2. Why this approach

### Constraints

| Constraint | Implication |
| --- | --- |
| Chrome extensions **cannot** freely read arbitrary disk paths | Something local must expose `media/` (or inject file bytes) |
| Extension **popup dies** on file dialogs | Batch must not use the folder picker |
| ChatGPT web needs real uploads + long waits (5–60s+) | Reuse existing content-script attach / wait-for-upload / send / parse pipeline |
| Long sessions get flaky (composer state, memory, rate limits) | **Fresh ChatGPT tab every 5 posts** |
| ~800+ folders | Must be **resumable**, sequential within chunk, logged |

### Why Option A (orchestrator launches Chrome)

- True unattended overnight runs
- Controlled “close tab / open again” every chunk
- Persistent Chrome profile = stay logged into ChatGPT
- Extension stays the ChatGPT robot; Node is the boss (list dirs, chunk, progress, restart)

### What we are **not** doing

- OS click macros on the extension popup
- Unofficial reverse-engineered ChatGPT HTTP APIs as the primary path
- 5 parallel ChatGPT tabs (rate limits / chaos)
- Requiring the user to pick each folder by hand

---

## 3. Current repo context (already works)

**Path:** `ChatGPT-Prompt-Queue/` (this repo)

| Piece | Role |
| --- | --- |
| `manifest.json` | MV3 extension; matches `chatgpt.com` / `chat.openai.com` |
| `content.js` | Injected into ChatGPT: `ANALYZE_POST`, attach files, **wait for upload**, send prompt, extract/repair JSON, persist to `chrome.storage.local` |
| `posts.html` + `posts.js` | Full-page workspace (folder pick for manual POC) |
| `defaults.js` | Default analysis prompt + taxonomy |
| `media/<postId>/` | Downloaded IG posts (`001.jpg`, `001.mp4`, …). Flat per folder. ~hundreds of dirs |
| Manual export shape | See §7 |

**Do not break** the existing single-post analyze path. **Extend** it for batch + localhost jobs.

---

## 4. Target architecture (Option A)

```
media/<postId>/*          disk source of truth for inputs
        │
        ▼
batch-server / orchestrator (Node)
  - list post dirs
  - progress.json + results.jsonl
  - GET files / next chunk / POST results
  - launch Chrome + load extension + user-data-dir
  - open chatgpt.com, run chunk of 5, close tab, repeat
        │
        ├── http://127.0.0.1:<PORT>/api/...
        │         ▲
        │         │ fetch jobs + file bytes
        ▼         │
Chrome (persistent profile, user logged into ChatGPT)
  └── extension
        ├── background service worker (batch state, long tasks)
        ├── content.js (ANALYZE_POST — already proven)
        └── batch UI optional (status log)
```

### Responsibilities

| Component | Owns |
| --- | --- |
| **Orchestrator** | Chunking, Chrome lifecycle, tab open/close, overall loop, exit codes |
| **Local API** | Safe read of `media/`, job queue view, accept results, progress file |
| **Extension background** | Pull chunk or receive “run these 5”, call content script per post, report results |
| **content.js** | Only ChatGPT DOM: attach, wait upload, send, wait reply, parse JSON |

---

## 5. Runtime loop (exact behavior)

```
load progress (completed postIds)
pending = all media/* dirs − completed

while pending is not empty:
  chunk = first 5 of pending

  1. Ensure local API is up
  2. Launch or reuse Chrome with:
       - --load-extension=<absolute path to this extension>
       - --user-data-dir=<project>/chrome-profile-chatgpt  (persist login)
  3. Open a **fresh** tab: https://chatgpt.com/  (prefer new chat URL if stable)
  4. Wait until composer is ready (input visible)
  5. For each postId in chunk (sequential):
       a. Fetch file list + bytes from localhost API
       b. Prefer images if any; else video (respect size caps already in extension)
       c. Send ANALYZE_POST to content script (existing message API)
       d. On success: append result to results.jsonl; mark postId done
       e. On failure: log error, optional **one retry**, then mark failed or leave pending
       f. Prefer **New chat** between posts (or always new chat URL)
       g. Human-like random delay ~12–35s between posts (occasional longer pause);
          settle after new chat; 45s–2min cooldown between chunks
  6. Close the ChatGPT tab (and only that tab if possible)
  7. Cooldown 15–30s
  8. Next chunk

When pending empty: write final export JSON; exit 0
```

**Chunk size default: 5** (configurable).

---

## 6. Local HTTP API (contract)

Base: `http://127.0.0.1:3847` (configurable).  
Extension needs `host_permissions` for this origin.

### `GET /api/health`
```json
{ "ok": true }
```

### `GET /api/status`
```json
{
  "total": 858,
  "done": 12,
  "failed": 1,
  "pending": 845,
  "chunkSize": 5
}
```

### `GET /api/next-chunk?size=5`
Returns next incomplete posts (skip done). Idempotent enough for resume if progress is updated only after success.

```json
{
  "chunkId": "chunk-0007",
  "posts": [
    {
      "postId": "CgMlxsWFDqt",
      "files": [
        { "name": "001.mp4", "type": "video/mp4", "size": 25044673, "url": "/api/posts/CgMlxsWFDqt/files/001.mp4" }
      ]
    }
  ]
}
```

### `GET /api/posts/:postId/files/:name`
- Raw file bytes
- Path must be confined under `media/:postId/` (no `..` escape)

### `POST /api/results`
```json
{
  "postId": "CgMlxsWFDqt",
  "ok": true,
  "analyzedAt": "2026-08-08T11:35:16.639Z",
  "files": [{ "name": "001.mp4", "type": "video/mp4", "size": 25044673 }],
  "analysis": { },
  "error": null,
  "rawText": null
}
```

Server must:

- Append to `data/results.jsonl` (one JSON object per line)
- Update `data/progress.json` (`completed[]`, `failed[]`)
- Reject path traversal

### `POST /api/chunk-complete` (optional)
```json
{ "chunkId": "chunk-0007" }
```
Orchestrator may simply wait until 5 results for that chunk are written instead.

---

## 7. Result / export schema

Match existing manual export:

```json
{
  "version": 1,
  "exportedAt": "<ISO>",
  "count": 2,
  "results": [
    {
      "postId": "CgMlxsWFDqt",
      "analyzedAt": "<ISO>",
      "files": [{ "name": "001.mp4", "type": "video/mp4", "size": 123 }],
      "analysis": {
        "needs_new_category": false,
        "category_id": "fashion",
        "tags": ["outfit", "makeup"],
        "suggested_tags": [],
        "metadata": {
          "title": "",
          "summary": "",
          "content_type": "",
          "primary_subjects": [],
          "secondary_subjects": [],
          "objects": [],
          "activities": [],
          "locations": [],
          "brands": [],
          "people": [],
          "text_visible": [],
          "keywords": [],
          "confidence": 0.0
        }
      }
    }
  ]
}
```

Build final export from `results.jsonl` (ok entries only, or include failed with `error`).

---

## 8. Extension changes required

1. **`background.js` (service worker)**  
   - Batch controller: fetch chunk or accept orchestrator trigger  
   - Find ChatGPT tab; `ANALYZE_POST` via `chrome.tabs.sendMessage`  
   - POST each result to localhost  
   - Survive UI close; hold long-running loop  

2. **Manifest**  
   - `"background": { "service_worker": "background.js" }`  
   - `host_permissions`: `http://127.0.0.1:3847/*` (and chatgpt hosts already present)  
   - permissions: `storage`, `tabs`, `scripting` (as needed)  

3. **Reuse `content.js` `ANALYZE_POST`**  
   - Already: rebuild File from base64, attach, **wait for upload**, send, parse JSON  
   - Background fetches file URLs → base64 (or array buffer) → same message shape as posts.js  

4. **Batch UI (optional but useful)**  
   - Button: “Start batch (localhost)”  
   - Live log of postId / status  
   - Orchestrator can also start batch by navigating to `chrome-extension://<id>/posts.html?batch=1` or messaging the SW  

5. **Prompt**  
   - Reuse `defaults.js` `buildFullPrompt` / stored prompt  

---

## 9. Orchestrator (Node) — Option A details

Suggested layout:

```
ChatGPT-Prompt-Queue/
  media/                    # inputs (existing)
  data/                     # create: progress.json, results.jsonl, export-*.json
  chrome-profile-chatgpt/   # gitignored user profile (login)
  server/
    batch-server.js         # HTTP API + static job logic
    orchestrator.js         # Chrome launch + chunk loop
    package.json
  docs/
    OPTION-A-BATCH-AUTOMATION.md  # this file
```

### Chrome launch (Playwright or puppeteer-core + system Chrome)

Requirements:

- Load **unpacked** extension path (absolute)
- Persistent `user-data-dir` so ChatGPT session sticks
- Avoid headless for ChatGPT (use headed)
- First run: user may need to log into ChatGPT once in that profile

Example flags (illustrative):

```text
--disable-extensions-except=<ext>
--load-extension=<ext>
--user-data-dir=<profile>
```

### Orchestrator algorithm

1. Start `batch-server` on 3847 (or spawn in-process)
2. Launch browser context once (reuse for all chunks)
3. Loop chunks:
   - Open `https://chatgpt.com/`
   - Trigger extension batch for current chunk **or** drive from Node by talking to localhost only while extension polls — **prefer: orchestrator tells extension “run chunk” via CDP/extension page, or extension polls `/api/next-chunk` once per tab session**
   - Simplest reliable wiring:
     - **Extension polls** `GET /api/next-chunk` when batch mode starts on a ready ChatGPT tab
     - Processes those posts, POSTs results
     - Orchestrator waits until progress shows those 5 done/failed
     - Orchestrator closes ChatGPT tabs, opens new one, signals continue (or extension auto-polls next chunk after tab load)
4. Stop when pending = 0
5. Write `data/export-final.json`

**Prefer sequential posts inside a chunk.** Never parallelize ANALYZE_POST on one profile.

---

## 10. Reliability rules

| Rule | Value / behavior |
| --- | --- |
| Chunk size | 5 |
| Per-post timeout | ≥ 4–6 minutes (upload + model) |
| Between posts | 3–8 s |
| Between chunks | 15–30 s |
| Retry | 1 automatic retry on attach/send/parse failure |
| Resume | Skip postIds in `progress.json` completed |
| Media policy | Prefer images; else one video; size caps (e.g. image 20MB, video 50MB) |
| New chat | Every post or at least every chunk |
| Logging | Console + `data/batch.log` |
| Secrets | No API keys; uses user’s ChatGPT web session |

---

## 11. Implementation phases (for the implementing AI)

### Phase 1 — Local API + extension batch (no Playwright yet)

- `server/batch-server.js` over `media/`
- Extension background: fetch next chunk, run ANALYZE_POST × N, POST results
- User opens Chrome + ChatGPT + clicks “Start batch”
- Prove resume + results.jsonl

### Phase 2 — Chunk tab restart

- After 5 complete: close ChatGPT tab, open fresh, continue
- Can still be semi-manual Chrome until Phase 3

### Phase 3 — Option A full orchestrator

- `orchestrator.js` launches Chrome with extension + profile
- Full unattended loop over all dirs
- Final export

**Implement in order.** Do not skip to Playwright if Phase 1 is incomplete.

---

## 12. Acceptance criteria

- [ ] Given `media/` with many post folders, batch processes them without folder picker
- [ ] Exactly **5** (or configured) posts per ChatGPT tab session before tab restart (Phase 2+)
- [ ] Crash mid-run: restart continues without redoing completed `postId`s
- [ ] Each success matches analysis schema fields used today (`title`, `summary`, …)
- [ ] `data/results.jsonl` grows one line per finished attempt
- [ ] Final export matches §7 shape
- [ ] Manual single-post workspace still works
- [ ] Upload wait still works (do not regress send-before-upload)

---

## 13. Out of scope (unless asked)

- Parallel multi-account ChatGPT
- Frame extraction pipeline for huge videos
- Cloud deployment
- Publishing extension to Chrome Web Store

---

## 14. Prompt reminder (product intent)

ChatGPT receives media + prompt that demands **JSON only**, factual, no guessing. Schema assigns a controlled `category_id` + `tags` from the taxonomy; unknown concepts go to `suggested_tags` (no inventing tags in `tags`). Descriptive fields live under `metadata`. If a durable new top-level category is needed, the model sets `needs_new_category: true` and the batch **pauses** for human approval (or map to existing / use `other`).

---

## 15. One-sentence summary for the implementer

**Build a localhost job server over `media/`, teach the extension to pull 5 posts at a time and run the existing ChatGPT ANALYZE_POST pipeline, then wrap it in a Node orchestrator that launches Chrome with the extension and restarts the ChatGPT tab every chunk until all directories are done and results are exported.**

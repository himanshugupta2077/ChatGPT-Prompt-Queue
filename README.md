# ChatGPT Prompt Queue

A Chrome extension that lets you queue multiple prompts, auto-sends each one after ChatGPT finishes responding, and copies entire conversations as clean Markdown — works on any chat, old or new.

## Features

- **Prompt Queue** — paste a batch of prompts separated by any delimiter, the extension sends them one-by-one, waiting for each response to finish before sending the next
- **Copy Chats as Markdown** — extracts only the AI responses from any ChatGPT conversation and copies them to clipboard as clean Markdown (no user messages, no metadata)
- **Configurable** — set response timeout, delay between prompts, auto-scroll, and toast notifications
- **Works on old chats** — copy feature handles legacy and modern ChatGPT DOM structures

## Screenshots

<img src="https://github.com/user-attachments/assets/08692f33-dedb-4091-a0c7-a720341a65e8" width="300"><br>
<img src="https://github.com/user-attachments/assets/4536982f-c488-43c8-b5d7-c41fd4072d5d" width="300"><br>
<img src="https://github.com/user-attachments/assets/9474d06a-d2f6-484e-93d1-9501446e6e77" width="300">

## Installation

This extension is not on the Chrome Web Store. Load it manually:

1. Download or clone this repo
2. Go to `chrome://extensions/`
3. Enable **Developer mode** (top right toggle)
4. Click **Load unpacked**
5. Select the `chatgpt-prompter` folder

## Usage

### Prompt Queue

1. Open a ChatGPT tab
2. Click the extension icon
3. Set your separator (default: `---`)
4. Paste your prompts in the text area:

```
Explain SQL injection in detail
---
Now explain blind SQL injection
---
What are the best tools for SQLi testing?
```

5. Click **▶ Start Queue** — the extension sends each prompt and waits for the response to complete before sending the next

### Copy Chats as Markdown

- Click **Copy Chats MD** in the header (quick access), or go to the **Copy Chats** tab
- Works on any ChatGPT conversation — open or archived
- Copies only AI responses, no user messages, no headers
- Multiple responses are separated by `---`

## File Structure

```
chatgpt-prompter/
├── manifest.json       # Chrome extension manifest v3
├── popup.html          # Extension popup UI
├── popup.js            # Popup logic (queue state, UI, messaging)
├── content.js          # Injected into ChatGPT — sends prompts, detects completion, extracts MD
└── icons/
    ├── icon16.png
    ├── icon48.png
    └── icon128.png
```

## Permissions

| Permission | Reason |
| --- | --- |
| `activeTab` | Interact with the current ChatGPT tab |
| `scripting` | Inject content script |
| `storage` | Persist settings across popup sessions |
| `clipboardWrite` | Copy chat Markdown to clipboard |

## Notes

- ChatGPT's DOM changes periodically — if sending stops working, open an issue
- The extension detects response completion by watching for the stop-generation button to disappear
- Tested on `chatgpt.com` (new UI) and `chat.openai.com` (legacy)

## License

Apache License Version 2.0, January 2004

# Bilibili Digest

[English](README.md) | [简体中文](README.zh-CN.md)

Turn every Bilibili video into a resource for deep learning. Bilibili Digest brings transcripts, bilingual translation, AI overviews, explanations, and timestamped notes into one Chrome side panel, so you can study ideas and language without losing your place.

- Turn captions into a readable, searchable learning resource.
- Learn languages with the original transcript, an English translation, or an aligned bilingual view.
- Build understanding with an AI overview, chapters, key quotes, and selected-text explanations.
- The Overview tab shows descriptive chapter titles and summaries; the Structure tab uses short sentences that convey both each chapter's content and its role in the progression, and keeps the overview title when chapters are parallel. A per-video sidebar option (auto/yes/no) controls whether structure titles are customized.
- Skim a video's logic with a collapsible structure tree (chapters → key points → optional details).
- Navigate long videos by clicking timestamps in the transcript, overview, or notes.
- Save polished timestamped notes for later study.
- Keep control of your data with your own DeepSeek API key, local Chrome storage, and no analytics or telemetry.

Bilibili Digest is a bring-your-own-key project installed locally from GitHub. It is not available through the Chrome Web Store, does not include API credits, and does not run a developer-operated server.

> This project is derived from [zarazhangrui/youtube-digest](https://github.com/zarazhangrui/youtube-digest) and is released under the MIT license.

## How subtitles work

Bilibili Digest reads subtitles from Bilibili's official subtitle APIs. Only videos that have uploader-provided or AI-generated subtitles can produce a digest; videos without any subtitle track show a clear "该视频没有官方字幕" message. The extension does not transcribe audio, so no paid speech-to-text service is needed.

## Install with your coding agent

You do not need to understand the code or use the command line. Send this message to your coding agent:

> Download or clone this project into a permanent folder I choose, tell me its exact full path, and use that same folder for Chrome's Load unpacked step. If I need a suggestion during this first installation, offer `~/Documents/bilibili-digest` on macOS or Linux, or `%USERPROFILE%\Documents\bilibili-digest` on Windows, but do not assume either path. Walk me through installation and setup in simple terms. https://github.com/c1025026/bilibili-digest

Your agent should:

1. Ask where you want to keep the project, download or clone it there, and tell you the exact full path. If you want a suggestion, it can offer `~/Documents/bilibili-digest` on macOS or Linux, or `%USERPROFILE%\Documents\bilibili-digest` on Windows.
2. Open the official DeepSeek page below and help you create your own account.
3. Walk you through selecting the exact project folder you chose in Chrome with **Load unpacked**.
4. Show you where to enter your API key in the extension's **Settings** page.
5. Open a Bilibili video with subtitles and confirm the transcript and translation work.

Keep this folder in the same place after installation. If you move or delete it, Chrome's unpacked extension stops working until you load the extension again from its new permanent folder.

Never paste an API key into an AI chat, source file, screenshot, or public message. Enter the key yourself, directly in the Bilibili Digest Settings page. Your coding agent can point to the correct field without seeing the key.

## Install manually

If you prefer to do it yourself:

1. Open [github.com/zarazhangrui/youtube-digest](https://github.com/c1025026/bilibili-digest).
2. Choose **Code**, then **Download ZIP**.
3. Choose a permanent folder and unzip the project there. Optional suggestions are `~/Documents/bilibili-digest` on macOS or Linux, or `%USERPROFILE%\Documents\bilibili-digest` on Windows. You may use a different folder.
4. In Chrome, open `chrome://extensions`.
5. Turn on **Developer mode**.
6. Click **Load unpacked**.
7. Select the exact project folder you chose, which must contain `manifest.json`.
8. Pin Bilibili Digest from Chrome's Extensions menu if you want quick access.

Because this is an unpacked extension, it does not update automatically. After downloading an update or changing local files, click **Reload** on the Bilibili Digest card at `chrome://extensions`, then refresh open Bilibili tabs. Moving or deleting the source folder breaks the unpacked extension until you load it again from the new location.

## Set up your API key

Bilibili Digest needs one key under your own provider account:

1. A **DeepSeek API key** for overviews, explanations, translation, and automatic note polishing.

Subtitles come directly from Bilibili's official APIs, so no transcript service key is needed.

### Get a DeepSeek API key

1. Open the official [DeepSeek API Keys page](https://platform.deepseek.com/api_keys).
2. Sign in or create a DeepSeek Platform account when prompted.
3. Choose **Create new API key**, give it a recognizable name such as `Bilibili Digest`, and create it.
4. Copy the key immediately. The full key may only be shown once.
5. Paste it into **DeepSeek API key** in Bilibili Digest Settings.
6. If DeepSeek reports insufficient balance, add credit in your DeepSeek Platform account and try again.

See the [official DeepSeek API documentation](https://api-docs.deepseek.com/) for current account and API details. For pricing and token usage, see [DeepSeek pricing](https://api-docs.deepseek.com/quick_start/pricing) and [token usage](https://api-docs.deepseek.com/quick_start/token_usage); DeepSeek also publishes a guide on its [KV cache](https://api-docs.deepseek.com/guides/kv_cache) discount. As a rough guide, a 30-minute video transcript of about 2,935 spoken English words is roughly 32,600 input tokens; at list prices that is around $0.002 to $0.006 USD per digest before any discounts.

Open **Settings** from the side panel. You can also open the Bilibili Digest **Options** page from its card at `chrome://extensions` or by right-clicking its toolbar icon. Paste the key only into this Settings field. Never paste a key into an AI chat, repository file, screenshot, or public message.

The published version supports DeepSeek V4 Flash as its only AI provider. Custom OpenAI-compatible providers are not supported; upstream issues and pull requests are not accepted.

## Troubleshooting

### The Digest button is missing on a Bilibili video

- Make sure you are on a `www.bilibili.com/video/BV...` watch page (the sidebar panel also only works there).
- Click **Reload** on the Bilibili Digest card at `chrome://extensions`, then refresh the Bilibili tab.
- If the page layout changes, the button may take a moment to reappear; it is re-injected automatically.

### "该视频没有官方字幕"

The video has no uploader-provided or AI-generated subtitle track. Bilibili Digest cannot create a transcript from audio. Try another video that has subtitles (look for the CC icon on the player).

### Transcript needs login

Some videos require a logged-in Bilibili account. Sign in to Bilibili in the same Chrome profile and retry.

### No overview or translation appears

Open the extension's Settings and confirm your DeepSeek API key is entered and the account has balance. Check the Chrome console for error messages.

## Remix it with your coding agent

Bilibili Digest is a local project you can customize. It is built for easy remixing: the transcript pipeline, prompts, and UI are plain files in this repository.

To change the AI behavior, open the project in your coding agent and edit the prompt files under `prompts/`. The official customization flow supports more translation languages, customized summary templates, and a vocabulary notebook as natural extensions.

If you customize it, first open the exact Bilibili Digest project folder that Chrome loaded through **Load unpacked** in your coding agent, and keep the extension's bring-your-own-key and local-storage design. Upstream issues and pull requests are not accepted; this repository intentionally does not have a **Contributing** section.

## Privacy

See [PRIVACY.md](PRIVACY.md) for the complete data-flow description and [SECURITY.md](SECURITY.md) for security notes.

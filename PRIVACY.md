# Privacy

Effective: November 14, 2026

Bilibili Digest is a GitHub-only, bring-your-own-key Chrome extension. It has no Bilibili Digest account, developer-operated backend, analytics, advertising, or telemetry.

## Data the extension handles

Depending on the feature you use, Bilibili Digest handles:

- the canonical URL, BV id, and multi-part index of the active Bilibili video;
- subtitle text and timestamps;
- short audio chunks and ASR progress when you explicitly confirm speech recognition;
- video metadata such as title, UP 主, description, and duration;
- text you select in the transcript and nearby transcript context;
- transcript context around a timestamped note;
- content you ask to translate;
- video questions and cached conversation history;
- notes you save;
- DeepSeek configuration, including the API key; and
- cached transcript, digest, and translation results.

## Where data goes

### Bilibili official APIs

Bilibili Digest requests subtitles, audio stream metadata, and video metadata directly from Bilibili's official endpoints (`api.bilibili.com`, `www.bilibili.com`, subtitle CDN hosts under `*.hdslb.com`, and audio CDN hosts under `*.bilivideo.com`, `*.bilivideo.cn`, or `*.szbdyd.com`). It sends the video's BV id and multi-part `cid`, and, when you are signed in to Bilibili in the same Chrome profile, those requests use your existing Bilibili session cookies. The extension uses a declarative-net-request header rule only to supply the Bilibili referrer/origin required by those CDN hosts. No API key is required for built-in transcripts. The extension does not store your Bilibili login cookies; they stay in Chrome's own cookie store.

### DeepSeek

The published version sends AI feature content to DeepSeek V4 Flash at `https://api.deepseek.com`:

- transcript plus relevant title, UP 主, description, or duration for an overview;
- the complete timestamped transcript, structured overview, recent conversation, and your new question when you use video chat;
- selected text plus nearby transcript context for an explanation;
- small semantic transcript batches for progressive translation;
- nearby transcript context and video metadata when polishing a saved note.
- 30-second mono WAV chunks to DeepSeek ASR at `/v1/tools/asr` when you explicitly confirm speech recognition. The complete audio file is not sent in one request.

DeepSeek bills ASR by recognized audio duration, not by chat tokens. The extension stores and displays an estimate before you confirm. The actual charge, availability, retention, and terms are controlled by DeepSeek and may change.

Audio chunks are held in memory only while they are being processed. Bilibili Digest does not write the WAV data or a full audio file to extension storage; it stores only recognition progress and the resulting text.

The endpoint and `deepseek-v4-flash` model are fixed in the published Settings page. You provide one DeepSeek API key. To use another provider or model, you must adapt your own local source copy and its permissions. The Settings page provides a coding-agent prompt for that purpose and warns you never to include an API key in the prompt or chat.

Requests go directly from the extension to Bilibili or DeepSeek. They are authenticated with the key you supply (or your existing Bilibili session). Bilibili Digest's developer does not proxy or receive these requests.

Those services process data under their own terms, privacy policies, retention practices, and account settings. Do not send confidential, personal, or regulated content unless their terms and your obligations permit it.

## Local storage and retention

Bilibili Digest uses Chrome's local extension storage, not a Bilibili Digest cloud service.

- DeepSeek settings and the API key remain on the device in Chrome's extension storage.
- Saved notes remain until you delete them or remove/clear the extension's data. The extension keeps up to 100 notes.
- Recent transcript, digest, and per-segment translation cache entries are stored locally. The cache is limited to 20 videos, and entries older than 30 days are removed when the side panel opens.
- Video conversation history is stored separately per video and part so it can be restored after the side panel closes. Each conversation keeps up to 100 messages and follows the 20-video, 30-day cache lifecycle. Clearing a conversation removes only that video's chat record.
- Speech-recognition chunk checkpoints and the resulting transcript are stored locally so a failed or cancelled job can resume without re-recognizing completed chunks. Clearing cached digests also removes these checkpoints.

Chrome extension storage is not a password vault. Anyone with sufficient access to your browser profile or device may be able to recover locally stored keys or content. Use scoped keys where providers support them, set spending limits, and rotate or revoke a key if the device or browser profile is compromised.

To remove data:

- delete individual saved notes in Bilibili Digest;
- use the Options page to clear cached digests, delete all notes, or reset all extension data;
- remove the extension or clear its stored data from Chrome to delete all local settings, keys, notes, and cache entries; and
- revoke the key in the DeepSeek dashboard to stop its future use.

Clearing local data does not delete information already processed or retained by DeepSeek or Bilibili. Use each service's controls for service-side requests.

## Permissions

Bilibili Digest uses Chrome permissions for these purposes:

- `sidePanel`: display the Bilibili Digest interface beside Bilibili.
- `storage`: store settings, the key, notes, and cached results locally.
- `tabs`: identify and interact with the active Bilibili tab.
- `offscreen`: run the local audio decoder and splitter after the side panel closes.
- `declarativeNetRequestWithHostAccess`: add the Bilibili referrer/origin to audio CDN requests under the documented Bilibili audio hosts.
- Bilibili host access: read the active video's URL and metadata and provide timestamp controls.
- Bilibili API and audio CDN host access: retrieve video metadata, subtitles, and the user-confirmed audio stream.
- DeepSeek host access: provide AI overviews, video conversations, explanations, translation, note polishing, and explicitly confirmed speech recognition.
- DeepSeek documentation host access: read the official pricing page when refreshing the ASR cost estimate. No user content or API key is sent to this documentation host.

Bilibili Digest does not use these permissions to monitor general browsing activity.

## No sale or advertising use

Bilibili Digest does not sell personal information, build advertising profiles, or share data with data brokers. It does not include analytics SDKs.

## Changes

Privacy-relevant changes will be documented in this file and in the repository history. Review updates before installing a new version.

## Questions

This repository does not provide a public support or issue channel. Review this policy, the source code, and each provider's documentation before using the extension. For a vulnerability or accidental secret exposure, follow the private process in [SECURITY.md](SECURITY.md).

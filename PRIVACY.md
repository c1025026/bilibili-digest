# Privacy

Effective: August 12, 2026

Bilibili Digest is a GitHub-only, bring-your-own-key Chrome extension. It has no Bilibili Digest account, developer-operated backend, analytics, advertising, or telemetry.

## Data the extension handles

Depending on the feature you use, Bilibili Digest handles:

- the canonical URL, BV id, and multi-part index of the active Bilibili video;
- subtitle text and timestamps;
- video metadata such as title, UP 主, description, and duration;
- text you select in the transcript and nearby transcript context;
- transcript context around a timestamped note;
- content you ask to translate;
- notes you save;
- DeepSeek configuration, including the API key; and
- cached transcript, digest, and translation results.

## Where data goes

### Bilibili official APIs

Bilibili Digest requests subtitles and video metadata directly from Bilibili's official endpoints (`api.bilibili.com`, `www.bilibili.com`, and subtitle CDN hosts under `*.hdslb.com`). It sends the video's BV id and multi-part `cid`, and, when you are signed in to Bilibili in the same Chrome profile, those requests use your existing Bilibili session cookies. No API key is required for transcripts. The extension does not store your Bilibili login cookies; they stay in Chrome's own cookie store.

### DeepSeek

The published version sends AI feature content to DeepSeek V4 Flash at `https://api.deepseek.com`:

- transcript plus relevant title, UP 主, description, or duration for an overview;
- selected text plus nearby transcript context for an explanation;
- small semantic transcript batches for progressive translation;
- nearby transcript context and video metadata when polishing a saved note.

The endpoint and `deepseek-v4-flash` model are fixed in the published Settings page. You provide one DeepSeek API key. To use another provider or model, you must adapt your own local source copy and its permissions. The Settings page provides a coding-agent prompt for that purpose and warns you never to include an API key in the prompt or chat.

Requests go directly from the extension to Bilibili or DeepSeek. They are authenticated with the key you supply (or your existing Bilibili session). Bilibili Digest's developer does not proxy or receive these requests.

Those services process data under their own terms, privacy policies, retention practices, and account settings. Do not send confidential, personal, or regulated content unless their terms and your obligations permit it.

## Local storage and retention

Bilibili Digest uses Chrome's local extension storage, not a Bilibili Digest cloud service.

- DeepSeek settings and the API key remain on the device in Chrome's extension storage.
- Saved notes remain until you delete them or remove/clear the extension's data. The extension keeps up to 100 notes.
- Recent transcript, digest, and per-segment translation cache entries are stored locally. The cache is limited to 20 videos, and entries older than 30 days are removed when the side panel opens.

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
- Bilibili host access: read the active video's URL and metadata and provide timestamp controls.
- Bilibili API host access: retrieve video metadata and subtitles.
- DeepSeek host access: provide AI overviews, explanations, translation, and note polishing through DeepSeek V4 Flash.

Bilibili Digest does not use these permissions to monitor general browsing activity.

## No sale or advertising use

Bilibili Digest does not sell personal information, build advertising profiles, or share data with data brokers. It does not include analytics SDKs.

## Changes

Privacy-relevant changes will be documented in this file and in the repository history. Review updates before installing a new version.

## Questions

This repository does not provide a public support or issue channel. Review this policy, the source code, and each provider's documentation before using the extension. For a vulnerability or accidental secret exposure, follow the private process in [SECURITY.md](SECURITY.md).

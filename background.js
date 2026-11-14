/**
 * BACKGROUND SERVICE WORKER
 *
 * This is the "brain" of the extension. It runs in the background and handles:
 * 1. Opening the side panel when the user clicks the extension icon
 * 2. Fetching Bilibili transcripts via Bilibili's official subtitle API
 * 3. Calling DeepSeek to analyze the transcript
 * 4. Sending results back to the side panel
 *
 * Think of it like a backend server — it does the heavy lifting
 * so the UI (side panel) can stay fast and responsive.
 */

// Import safe defaults and validation helpers. Secret keys live in
// chrome.storage.local and are never part of the extension source.
importScripts("settings.js", "asr-core.js");

const DEBUG = false;
const AI_PROVIDER_IDLE_TIMEOUT_MS = 50_000;
const AI_PROVIDER_HARD_TIMEOUT_MS = 120_000;
const AI_PROVIDER_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

// Safety bounds for per-chapter key points in the mind map. These are
// anti-abuse ceilings only: the model is told to decide how many points a
// chapter genuinely needs, and normal outputs never approach these limits.
const ANALYSIS_KEY_POINTS_MAX_PER_CHAPTER = 30;
const ANALYSIS_KEY_POINT_MAX_LENGTH = 200;
const ANALYSIS_KEY_POINT_SUB_POINTS_MAX_PER_POINT = 5;
const ANALYSIS_KEY_POINT_SUB_POINT_MAX_LENGTH = 160;
const ANALYSIS_STRUCTURE_TITLE_MAX_LENGTH = 300;
const CHAT_STORAGE_PREFIX = "chat_";
const CHAT_MAX_STORED_MESSAGES = 100;
const CHAT_MAX_CONTEXT_MESSAGES = 20;
const CHAT_MAX_MESSAGE_LENGTH = 20_000;
const CHAT_MAX_QUESTION_LENGTH = 4_000;
// The structure-title rename pass only sees the finalized chapter list, so it
// is small and fast; a shorter hard timeout keeps total digest latency bounded.
const AI_STRUCTURE_RENAME_HARD_TIMEOUT_MS = 60_000;

// Mode-specific instructions injected into the structure-title rename prompt.
// "yes" forces a structureTitle for every chapter; "auto" lets the model judge
// whether the whole video forms a progressive chain before renaming anything.
const STRUCTURE_TITLE_MODE_RULES = Object.freeze({
  yes: 'You MUST provide a structureTitle for EVERY chapter. For a chapter with a clear PROGRESSIVE relationship (递进关系) with the chapter before it - e.g. fact -> cause, cause -> consequence, premise -> conclusion, problem -> solution, or a turn in the argument ("but", "so") - write a COMPLETE sentence (完整句子) that keeps the chapter\'s main content AND shows where it sits in the progression. When a chapter is PARALLEL (并列) or the progression is weak, set structureTitle EXACTLY EQUAL to the chapter\'s title. Read the structureTitles in order: they should connect like a coherent argument, each sentence building on the previous one, so the relationships between chapters are visible just from the titles.',
  auto: 'First judge whether the chapters as a WHOLE form a clear progressive chain (递进关系贯穿全片). If they DO: provide a structureTitle for EVERY chapter - chapters with a clear PROGRESSIVE relationship (递进关系) with the chapter before it get a COMPLETE sentence (完整句子) that keeps the main content AND shows where it sits in the progression, and PARALLEL (并列) or weakly-related chapters get structureTitle EXACTLY EQUAL to their title. Read the structureTitles in order: they should connect like a coherent argument, each sentence building on the previous one, so the relationships between chapters are visible just from the titles. If the chapters as a WHOLE do NOT form a progressive chain (they are parallel topics or the progression is weak), output structureTitle as an EMPTY STRING ("") for EVERY chapter, meaning the Structure view keeps the Overview title.',
});
const debugLog = (...args) => {
  if (DEBUG) console.log(...args);
};

async function fetchWithTimeout(url, options = {}, timeoutMs = 15_000) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error(`请求超时（${Math.round(timeoutMs / 1000)} 秒）。`);
    }
    throw error;
  } finally {
    clearTimeout(timeoutId);
  }
}

function withTimeout(promise, timeoutMs, message) {
  return new Promise((resolve, reject) => {
    const timeoutId = setTimeout(
      () => reject(new Error(message)),
      timeoutMs,
    );
    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timeoutId);
        resolve(value);
      },
      (error) => {
        clearTimeout(timeoutId);
        reject(error);
      },
    );
  });
}

function normalizeAiUsage(usage) {
  if (!usage || typeof usage !== "object") return null;
  const readCount = (value) => {
    const count = Number(value);
    return Number.isFinite(count) && count >= 0 ? Math.floor(count) : 0;
  };
  const promptTokens = readCount(usage.promptTokens ?? usage.prompt_tokens);
  const completionTokens = readCount(
    usage.completionTokens ?? usage.completion_tokens,
  );
  return {
    promptTokens,
    completionTokens,
    totalTokens:
      readCount(usage.totalTokens ?? usage.total_tokens) ||
      promptTokens + completionTokens,
    promptCacheHitTokens: readCount(
      usage.promptCacheHitTokens ?? usage.prompt_cache_hit_tokens,
    ),
    promptCacheMissTokens: readCount(
      usage.promptCacheMissTokens ?? usage.prompt_cache_miss_tokens,
    ),
  };
}

// Prevent the Bilibili content script from reading API keys or cached data.
// Side panel, options, and service-worker contexts remain trusted.
chrome.storage.local
  .setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" })
  .catch((error) =>
    console.warn("[Bilibili Digest] Could not restrict storage access:", error),
  );

async function getSettings() {
  const stored = await chrome.storage.local.get(YTD_SETTINGS.STORAGE_KEY);
  return YTD_SETTINGS.normalize(stored[YTD_SETTINGS.STORAGE_KEY]);
}

/**
 * Reads the structure-title mode (auto/yes/no) for one video. The mode is
 * stored per video; videos without an entry fall back to the legacy global
 * value, and finally to "auto".
 *
 * @param {string} videoId - Per-part video identity (see YTD_SETTINGS.videoKey)
 */
async function getStructureTitleMode(videoId) {
  const stored = await chrome.storage.local.get([
    YTD_SETTINGS.STRUCTURE_TITLE_MODES_KEY,
    YTD_SETTINGS.STRUCTURE_TITLE_MODE_KEY,
  ]);
  const modes = stored[YTD_SETTINGS.STRUCTURE_TITLE_MODES_KEY];
  if (
    videoId &&
    modes &&
    typeof modes === "object" &&
    Object.prototype.hasOwnProperty.call(modes, videoId)
  ) {
    return YTD_SETTINGS.normalizeStructureTitleMode(modes[videoId]);
  }
  return YTD_SETTINGS.normalizeStructureTitleMode(
    stored[YTD_SETTINGS.STRUCTURE_TITLE_MODE_KEY],
  );
}

const promptFileCache = new Map();

async function loadPromptSection(fileName, heading, variables = {}) {
  let markdown = promptFileCache.get(fileName);
  if (!markdown) {
    const response = await fetch(chrome.runtime.getURL(`prompts/${fileName}`));
    if (!response.ok) {
      throw new Error(`Could not load prompt file: ${fileName}`);
    }
    // Normalize line endings so section markers and code fences parse the
    // same way regardless of how the file was checked out (Windows git
    // autocrlf can leave CRLF on disk, which breaks \n-based matching).
    markdown = (await response.text()).replace(/\r\n/g, "\n");
    promptFileCache.set(fileName, markdown);
  }

  const marker = `## ${heading}`;
  const markerIndex = markdown.indexOf(marker);
  if (markerIndex === -1) {
    throw new Error(`Prompt section not found: ${fileName}#${heading}`);
  }
  const sectionStart = markerIndex + marker.length;
  const nextSection = markdown.indexOf("\n## ", sectionStart);
  const section = markdown.slice(
    sectionStart,
    nextSection === -1 ? markdown.length : nextSection,
  );
  const fenceMatch = section.match(/```(?:[A-Za-z0-9_-]+)?\n([\s\S]*?)\n```/);
  if (!fenceMatch) {
    throw new Error(`Prompt section not found: ${fileName}#${heading}`);
  }

  let prompt = fenceMatch[1];
  for (const [key, value] of Object.entries(variables)) {
    prompt = prompt.split(`{${key}}`).join(String(value ?? ""));
  }
  return prompt;
}

async function requestAiCompletion({
  messages,
  maxTokens,
  temperature,
  responseFormat,
  hardTimeoutMs,
}) {
  const settings = await getSettings();
  if (!settings.aiApiKey) {
    const error = new Error(
      "DeepSeek API key not configured. Open Bilibili Digest Settings.",
    );
    error.code = "NO_AI_KEY";
    throw error;
  }
  const body = {
    model: settings.aiModel,
    max_tokens: maxTokens,
    messages,
  };
  if (typeof temperature === "number") body.temperature = temperature;
  if (responseFormat) {
    body.response_format = responseFormat;
  }
  // Product features need bounded, predictable latency rather than reasoning traces.
  body.thinking = { type: "disabled" };

  const controller = new AbortController();
  let timeoutKind = "";
  let idleTimeoutId;
  let hardTimeoutId;
  const abortForTimeout = (kind) => {
    if (controller.signal.aborted) return;
    timeoutKind = kind;
    controller.abort();
  };
  const resetIdleTimeout = () => {
    clearTimeout(idleTimeoutId);
    idleTimeoutId = setTimeout(
      () => abortForTimeout("idle"),
      AI_PROVIDER_IDLE_TIMEOUT_MS,
    );
  };

  const effectiveHardTimeoutMs =
    hardTimeoutMs ?? AI_PROVIDER_HARD_TIMEOUT_MS;
  hardTimeoutId = setTimeout(
    () => abortForTimeout("hard"),
    effectiveHardTimeoutMs,
  );
  resetIdleTimeout();
  try {
    const response = await fetch(
      YTD_SETTINGS.chatCompletionsUrl(),
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${settings.aiApiKey}`,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      },
    );
    // Receiving headers proves DeepSeek is still making progress. DeepSeek
    // may then send blank-line body chunks while a non-streaming request queues.
    resetIdleTimeout();

    const data = await readBoundedAiResponse(response, resetIdleTimeout);
    if (!response.ok) {
      const errorData = data && typeof data === "object" ? data : {};
      const error = new Error(
        errorData.error?.message ||
          errorData.message ||
          `DeepSeek error: ${response.status}`,
      );
      error.status = response.status;
      throw error;
    }

    const text = data.choices?.[0]?.message?.content;
    if (typeof text !== "string" || !text.trim()) {
      const error = new Error("DeepSeek returned an empty response.");
      error.code = "EMPTY_AI_RESPONSE";
      throw error;
    }

    return { text, settings, usage: normalizeAiUsage(data.usage) };
  } catch (error) {
    if (timeoutKind === "idle") {
      const timeoutError = new Error(
        "DeepSeek request was inactive for 50 seconds. Please Retry.",
      );
      timeoutError.code = "AI_IDLE_TIMEOUT";
      throw timeoutError;
    }
    if (timeoutKind === "hard") {
      const timeoutError = new Error(
        `DeepSeek request exceeded the ${Math.round(
          effectiveHardTimeoutMs / 1000,
        )}-second limit. Please Retry.`,
      );
      timeoutError.code = "AI_HARD_TIMEOUT";
      throw timeoutError;
    }
    throw error;
  } finally {
    clearTimeout(idleTimeoutId);
    clearTimeout(hardTimeoutId);
  }
}

async function readBoundedAiResponse(response, onActivity) {
  const reader = response.body?.getReader?.();
  if (reader) {
    const decoder = new TextDecoder();
    let responseText = "";
    let responseBytes = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      // Every received chunk is activity, including DeepSeek's blank lines.
      onActivity();
      const byteLength = value?.byteLength ?? 0;
      responseBytes += byteLength;
      if (responseBytes > AI_PROVIDER_MAX_RESPONSE_BYTES) {
        await reader.cancel?.().catch(() => {});
        const error = new Error("DeepSeek response exceeded the 2 MiB limit.");
        error.code = "AI_RESPONSE_TOO_LARGE";
        throw error;
      }
      responseText += decoder.decode(value, { stream: true });
    }
    responseText += decoder.decode();
    return JSON.parse(responseText.trimStart());
  }

  // Some fetch implementations do not expose a readable stream. Preserve a
  // bounded body read for that case.
  if (typeof response.text === "function") {
    const responseText = await response.text();
    onActivity();
    const byteLength = new TextEncoder().encode(responseText).byteLength;
    if (byteLength > AI_PROVIDER_MAX_RESPONSE_BYTES) {
      const error = new Error("DeepSeek response exceeded the 2 MiB limit.");
      error.code = "AI_RESPONSE_TOO_LARGE";
      throw error;
    }
    return JSON.parse(responseText.trimStart());
  }

  // Legacy/test fetch shims may expose only json(). The hard and idle timers
  // still bound this fallback even though chunk-level activity is unavailable.
  const data = await response.json();
  onActivity();
  return data;
}

// ============================================================
// SIDE PANEL SETUP
// ============================================================

/**
 * When the user clicks the extension icon, open the side panel.
 * Chrome's Side Panel API lets us show a persistent panel alongside the page.
 */
chrome.action.onClicked.addListener((tab) => {
  // Re-enable + open without awaiting — preserves user gesture context
  chrome.sidePanel.setOptions({
    tabId: tab.id,
    path: "sidepanel.html",
    enabled: true,
  });
  chrome.sidePanel.open({ tabId: tab.id });
});

/**
 * Allow the side panel to open on any page, but it's designed for Bilibili
 * video pages.
 */
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });

chrome.runtime.onInstalled.addListener(({ reason }) => {
  if (reason === "install") chrome.runtime.openOptionsPage();
});

/**
 * Keep the side panel scoped to Bilibili video tabs only.
 *
 * Chrome side panels are "global" by default: once opened, the panel follows
 * you to every tab. To make Bilibili Digest behave like a Bilibili-only tool, we
 * enable the panel on Bilibili video tabs and disable it everywhere else. Disabling
 * on a tab makes Chrome hide/close the panel for that tab, so it never lingers
 * on a new tab or some other website.
 *
 * We have to react to BOTH things that can change "what tab you're looking at":
 *   - onUpdated: the current tab navigates to a new URL
 *   - onActivated: you switch to (or open) a different tab
 * The original code only handled onUpdated, which is why the panel stayed
 * visible when switching to an already-loaded non-Bilibili tab.
 */
function updatePanelForTab(tabId, url) {
  const isBilibili = (url || "").startsWith("https://www.bilibili.com/video/");
  // setOptions can reject if the tab just closed — ignore that harmlessly.
  chrome.sidePanel
    .setOptions({ tabId, path: "sidepanel.html", enabled: isBilibili })
    .catch(() => {});
}

// A tab navigated to a new URL.
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (!changeInfo.url) return; // ignore title/favicon-only updates
  updatePanelForTab(tabId, changeInfo.url);
});

// The user switched to a different tab (or opened a new one).
chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  try {
    const tab = await chrome.tabs.get(tabId);
    updatePanelForTab(tabId, tab.url);
  } catch (e) {
    // Tab vanished before we could read it — nothing to do.
  }
});

// ============================================================
// MESSAGE HANDLING
// ============================================================

/**
 * Listen for messages from the side panel and content script.
 * This is like a switchboard — different "actions" trigger different handlers.
 */
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.target === "background") {
    const offscreenUrl = chrome.runtime.getURL("offscreen.html");
    if (!sender.url || sender.url !== offscreenUrl) {
      sendResponse({ success: false, error: "UNTRUSTED_ASR_WORKER" });
      return false;
    }
    if (message.action === "asrWorkerGetConfig") {
      getSettings()
        .then((settings) =>
          sendResponse({
            success: true,
            aiApiKey: settings.aiApiKey,
            asrEnabled: settings.asrEnabled !== false,
          }),
        )
        .catch((error) =>
          sendResponse({ success: false, error: error.message }),
        );
      return true;
    }
    if (message.action === "asrWorkerPersist") {
      persistAsrWorkerState(message.jobId, message.state)
        .then(() => sendResponse({ success: true }))
        .catch((error) =>
          sendResponse({ success: false, error: error.message }),
        );
      return true;
    }
    if (message.action === "asrWorkerPersistTranscript") {
      persistAsrWorkerTranscript(message)
        .then(() => sendResponse({ success: true }))
        .catch((error) =>
          sendResponse({ success: false, error: error.message }),
        );
      return true;
    }
  }

  // We need to return true to indicate we'll respond asynchronously
  if (message.action === "fetchTranscript") {
    handleFetchTranscript(message.bvid, message.p)
      .then(sendResponse)
      .catch((err) => sendResponse({ error: err.message }));
    return true; // Keep the message channel open for async response
  }

  if (message.action === "startAudioTranscription") {
    handleStartAudioTranscription(message.bvid, message.p)
      .then(sendResponse)
      .catch((err) =>
        sendResponse({
          success: false,
          error: "ASR_START_FAILED",
          message: err.message,
        }),
      );
    return true;
  }

  if (message.action === "getAsrPricing") {
    getAsrPricing(Boolean(message.forceRefresh))
      .then(sendResponse)
      .catch((err) =>
        sendResponse({ success: false, error: err.message }),
      );
    return true;
  }

  if (message.action === "getAsrStatus") {
    getAsrStatus(message.bvid, message.p)
      .then(sendResponse)
      .catch((err) =>
        sendResponse({ success: false, error: err.message }),
      );
    return true;
  }

  if (message.action === "cancelAudioTranscription") {
    cancelAudioTranscription(message.bvid, message.p)
      .then(sendResponse)
      .catch((err) =>
        sendResponse({ success: false, error: err.message }),
      );
    return true;
  }

  if (message.action === "analyzeTranscript") {
    // Pass video duration to help the AI validate timestamps. enqueueAnalysis
    // tracks the job so results survive the side panel closing (user leaves
    // the video page) and duplicate requests join the running job instead of
    // spending tokens again.
    enqueueAnalysis({
      transcriptText: message.transcriptText,
      videoTitle: message.videoTitle,
      channelName: message.channelName,
      videoDescription: message.videoDescription,
      videoDuration: message.videoDuration,
      videoId: message.videoId,
      generation: Number(message.generation) || 0,
    })
      .then(sendResponse)
      .catch((err) => sendResponse({ error: err.message }));
    return true;
  }

  if (message.action === "chatWithVideo") {
    handleChatWithVideo(message.videoId, message.question)
      .then(sendResponse)
      .catch((err) =>
        sendResponse({
          success: false,
          error: err.message,
          code: err.code || "CHAT_FAILED",
        }),
      );
    return true;
  }

  if (message.action === "applyStructureTitles") {
    // On-demand rename of the current video's finalized chapters only - no
    // transcript, no re-analysis. Triggered when the user switches the
    // structure-title mode in the sidebar.
    handleApplyStructureTitles(
      message.chapters,
      message.videoTitle,
      message.mode,
    )
      .then(sendResponse)
      .catch((err) => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (message.action === "explainSelection") {
    // Explain selected text using DeepSeek.
    handleExplainSelection(
      message.selectedText,
      message.transcriptContext,
      message.videoTitle,
    )
      .then(sendResponse)
      .catch((err) => sendResponse({ error: err.message }));
    return true;
  }

  if (message.action === "saveNote") {
    // Save a note at the current timestamp
    handleSaveNote(
      message.videoId,
      message.timestamp,
      message.videoTitle,
      message.channelName,
      message.bvid,
      message.p,
    )
      .then(sendResponse)
      .catch((err) => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (message.action === "getNotes") {
    // Get all saved notes
    handleGetNotes(message.videoId)
      .then(sendResponse)
      .catch((err) => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (message.action === "deleteNote") {
    // Delete a specific note
    handleDeleteNote(message.noteId)
      .then(sendResponse)
      .catch((err) => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (message.action === "getVideoInfo") {
    handleGetVideoInfo(message.bvid, message.p)
      .then(sendResponse)
      .catch((err) => sendResponse({ error: err.message }));
    return true;
  }

  // Translation: send content to DeepSeek.
  if (message.action === "translateContent") {
    handleTranslateContent(
      message.content,
      message.contentType,
      message.targetLanguage,
      message.videoTitle,
    )
      .then(sendResponse)
      .catch((err) => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (message.action === "checkConfig") {
    getSettings()
      .then((settings) =>
        sendResponse({
          hasAiKey: !!settings.aiApiKey,
          asrEnabled: settings.asrEnabled !== false,
        }),
      )
      .catch((error) => sendResponse({ error: error.message }));
    return true;
  }

  if (message.action === "openOptions") {
    chrome.runtime.openOptionsPage();
    sendResponse({ success: true });
    return false;
  }

  if (message.action === "openSidePanel") {
    const tabId = sender.tab?.id;
    debugLog("[Bilibili Digest BG] openSidePanel requested from tab:", tabId);

    // Re-enable the panel (it may have been disabled by auto-close) and open it.
    // IMPORTANT: we call setOptions + open synchronously (no await between them)
    // to preserve the user gesture context. Chrome requires sidePanel.open()
    // to be called within a user gesture — awaiting anything first can expire it.
    if (tabId) {
      chrome.sidePanel.setOptions({
        tabId,
        path: "sidepanel.html",
        enabled: true,
      });
      chrome.sidePanel
        .open({ tabId })
        .then(() => {
          // Broadcast to side panel to start digest (in case it's already open)
          setTimeout(() => {
            chrome.runtime
              .sendMessage({ action: "startDigestFromButton" })
              .catch(() => {});
          }, 300);
        })
        .catch((err) => {
          console.error("[Bilibili Digest BG] openSidePanel error:", err);
        });
    } else {
      // Fallback: find the active tab
      chrome.tabs
        .query({ active: true, lastFocusedWindow: true })
        .then((tabs) => {
          if (tabs[0]) {
            chrome.sidePanel.setOptions({
              tabId: tabs[0].id,
              path: "sidepanel.html",
              enabled: true,
            });
            chrome.sidePanel.open({ tabId: tabs[0].id }).catch((err) => {
              console.error(
                "[Bilibili Digest BG] openSidePanel fallback error:",
                err,
              );
            });
          }
        });
    }

    sendResponse({ success: true });
    return false;
  }

  // Relay messages from side panel to content script
  if (message.action === "relayToContent") {
    debugLog("[Bilibili Digest BG] Relay request:", message.payload?.action);
    (async () => {
      try {
        // Query specifically for Bilibili video tabs to avoid side panel
        // context issues. Try multiple query strategies to find the right tab.
        let tabs = await chrome.tabs.query({
          active: true,
          lastFocusedWindow: true,
        });
        debugLog(
          "[Bilibili Digest BG] Active tab in last focused window:",
          tabs.length,
          tabs[0]?.url,
        );

        // If no Bilibili video tab found, try broader query
        if (
          !tabs[0] ||
          !tabs[0].url?.startsWith("https://www.bilibili.com/video/")
        ) {
          tabs = await chrome.tabs.query({
            url: "https://www.bilibili.com/video/*",
            active: true,
          });
          debugLog("[Bilibili Digest BG] Active Bilibili tabs:", tabs.length);
        }

        // Still nothing? Try any Bilibili video tab
        if (!tabs[0]) {
          tabs = await chrome.tabs.query({
            url: "https://www.bilibili.com/video/*",
          });
          debugLog("[Bilibili Digest BG] Any Bilibili tabs:", tabs.length);
        }

        if (tabs[0]) {
          debugLog(
            "[Bilibili Digest BG] Sending to tab:",
            tabs[0].id,
            "URL:",
            tabs[0].url,
          );
          let response = await chrome.tabs.sendMessage(
            tabs[0].id,
            message.payload,
          );

          debugLog("[Bilibili Digest BG] Got response from content:", response);
          sendResponse({ success: true, response });
        } else {
          debugLog("[Bilibili Digest BG] No Bilibili video tab found");
          sendResponse({ success: false, error: "No Bilibili video tab found" });
        }
      } catch (err) {
        console.error("[Bilibili Digest BG] Relay error:", err.message);
        sendResponse({ success: false, error: err.message });
      }
    })();
    return true; // Keep channel open for async response
  }
});

// ============================================================
// BILIBILI OFFICIAL SUBTITLE FETCHING
// ============================================================

const BILIBILI_SUBTITLE_API = "https://api.bilibili.com/x/player/wbi/v2";
const BILIBILI_PLAYURL_API = "https://api.bilibili.com/x/player/wbi/playurl";
const BILIBILI_VIEW_API = "https://api.bilibili.com/x/web-interface/view";
const BILIBILI_NAV_API = "https://api.bilibili.com/x/web-interface/nav";
const DEEPSEEK_PRICING_URL =
  "https://api-docs.deepseek.com/zh-cn/quick_start/pricing.md";
const ASR_PRICING_CACHE_KEY = "ytd_asr_pricing_cny";
const ASR_PRICING_CACHE_TTL_MS = 6 * 60 * 60 * 1000;

/**
 * Bilibili's public WBI signing mixin-key permutation table.
 */
const BILIBILI_WBI_MIXIN_KEY_TABLE = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
  33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40,
  61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11,
  36, 20, 34, 44, 52,
];

/** Compact MD5 implementation (WebCrypto does not expose MD5). */
function md5(input) {
  const bytes = Array.from(new TextEncoder().encode(String(input)));
  const originalBits = bytes.length * 8;
  const padded = bytes.slice();
  padded.push(0x80);
  while (padded.length % 64 !== 56) padded.push(0);
  const lowBits = originalBits >>> 0;
  const highBits = Math.floor(originalBits / 0x100000000) >>> 0;
  for (let i = 0; i < 4; i++) padded.push((lowBits >>> (i * 8)) & 0xff);
  for (let i = 0; i < 4; i++) padded.push((highBits >>> (i * 8)) & 0xff);

  const shifts = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
  ];
  const constants = [];
  for (let i = 0; i < 64; i++) {
    constants.push(Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) >>> 0);
  }

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;
  const add = (x, y) => (x + y) >>> 0;
  const rotl = (x, c) => ((x << c) | (x >>> (32 - c))) >>> 0;

  for (let i = 0; i < padded.length; i += 64) {
    const words = [];
    for (let j = 0; j < 16; j++) {
      const offset = i + j * 4;
      words[j] =
        (padded[offset] |
          (padded[offset + 1] << 8) |
          (padded[offset + 2] << 16) |
          (padded[offset + 3] << 24)) >>>
        0;
    }
    let A = a0;
    let B = b0;
    let C = c0;
    let D = d0;
    for (let j = 0; j < 64; j++) {
      let F;
      let g;
      if (j < 16) {
        F = (B & C) | (~B & D);
        g = j;
      } else if (j < 32) {
        F = (D & B) | (~D & C);
        g = (5 * j + 1) % 16;
      } else if (j < 48) {
        F = B ^ C ^ D;
        g = (3 * j + 5) % 16;
      } else {
        F = C ^ (B | ~D);
        g = (7 * j) % 16;
      }
      const tmp = D;
      D = C;
      C = B;
      B = add(B, rotl(add(add(A, F), add(constants[j], words[g])), shifts[j]));
      A = tmp;
    }
    a0 = add(a0, A);
    b0 = add(b0, B);
    c0 = add(c0, C);
    d0 = add(d0, D);
  }

  const hexWord = (n) =>
    (n & 0xff).toString(16).padStart(2, "0") +
    ((n >>> 8) & 0xff).toString(16).padStart(2, "0") +
    ((n >>> 16) & 0xff).toString(16).padStart(2, "0") +
    ((n >>> 24) & 0xff).toString(16).padStart(2, "0");
  return hexWord(a0) + hexWord(b0) + hexWord(c0) + hexWord(d0);
}

function deriveMixinKey(imgKey, subKey) {
  const raw = `${imgKey}${subKey}`;
  let mixinKey = "";
  for (const index of BILIBILI_WBI_MIXIN_KEY_TABLE) {
    mixinKey += raw[index] || "";
  }
  return mixinKey.slice(0, 32);
}

function signWbiWithKey(params, mixinKey) {
  const signed = {
    ...params,
    wts: String(Math.floor(Date.now() / 1000)),
  };
  const query = Object.keys(signed)
    .sort()
    .map(
      (key) => `${encodeURIComponent(key)}=${encodeURIComponent(signed[key])}`,
    )
    .join("&");
  return { ...signed, w_rid: md5(`${query}${mixinKey}`) };
}

let wbiKeyCache = { mixinKey: "", fetchedAt: 0 };
const WBI_KEY_TTL_MS = 24 * 60 * 60 * 1000;

async function getWbiMixinKey() {
  if (
    wbiKeyCache.mixinKey &&
    Date.now() - wbiKeyCache.fetchedAt < WBI_KEY_TTL_MS
  ) {
    return wbiKeyCache.mixinKey;
  }
  const response = await fetchWithTimeout(
    BILIBILI_NAV_API,
    { credentials: "include" },
    12_000,
  );
  if (!response.ok) {
    throw new Error(`Bilibili WBI key request failed: ${response.status}`);
  }
  const data = await response.json();
  const imgUrl = data?.data?.wbi_img?.img_url || "";
  const subUrl = data?.data?.wbi_img?.sub_url || "";
  const imgKey = (imgUrl.match(/([^/]+)\.png$/) || [])[1] || "";
  const subKey = (subUrl.match(/([^/]+)\.png$/) || [])[1] || "";
  if (!imgKey || !subKey) {
    throw new Error("Bilibili WBI keys are unavailable.");
  }
  wbiKeyCache = {
    mixinKey: deriveMixinKey(imgKey, subKey),
    fetchedAt: Date.now(),
  };
  return wbiKeyCache.mixinKey;
}

const bilibiliVideoMetaCache = new Map();

async function getBilibiliVideoMeta(bvid) {
  const cached = bilibiliVideoMetaCache.get(bvid);
  if (cached) return cached;

  const response = await fetchWithTimeout(
    `${BILIBILI_VIEW_API}?bvid=${encodeURIComponent(bvid)}`,
    { credentials: "include" },
    12_000,
  );
  if (!response.ok) {
    throw new Error(`Bilibili video info request failed: ${response.status}`);
  }
  const data = await response.json();
  if (data.code !== 0 || !data.data) {
    throw new Error(data.message || `Bilibili video info error: ${data.code}`);
  }
  const info = {
    title: data.data.title || "",
    ownerName: data.data.owner?.name || "",
    description: data.data.desc || "",
    duration: Number(data.data.duration) || 0,
    pages: (Array.isArray(data.data.pages) ? data.data.pages : []).map(
      (page) => ({
        cid: Number(page.cid) || 0,
        page: Number(page.page) || 1,
        duration: Number(page.duration) || 0,
        part: page.part || "",
      }),
    ),
  };
  bilibiliVideoMetaCache.set(bvid, info);
  return info;
}

/**
 * Picks the best subtitle track. Manual Simplified Chinese wins, then
 * AI-generated Chinese, then other Chinese variants, then English.
 */
function pickSubtitleTrack(subtitles) {
  if (!Array.isArray(subtitles)) return null;
  const candidates = subtitles.filter(
    (track) =>
      track &&
      typeof track.subtitle_url === "string" &&
      track.subtitle_url.length > 0,
  );
  if (!candidates.length) return null;

  const score = (lan) => {
    const normalized = String(lan || "").toLowerCase();
    if (/^zh[-_]?(cn|hans)/.test(normalized)) return 4;
    if (normalized.startsWith("ai-zh") || normalized === "zh") return 3;
    if (normalized.startsWith("zh")) return 2;
    if (normalized.startsWith("en")) return 1;
    return 0;
  };
  return [...candidates].sort((a, b) => score(b.lan) - score(a.lan))[0];
}

async function fetchBilibiliSubtitleList(bvid, cid, retry = true) {
  const mixinKey = await getWbiMixinKey();
  const signed = signWbiWithKey({ bvid, cid }, mixinKey);
  const query = Object.keys(signed)
    .sort()
    .map(
      (key) => `${encodeURIComponent(key)}=${encodeURIComponent(signed[key])}`,
    )
    .join("&");
  const response = await fetch(`${BILIBILI_SUBTITLE_API}?${query}`, {
    credentials: "include",
  });
  if (!response.ok) {
    throw new Error(`Bilibili subtitle request failed: ${response.status}`);
  }
  const data = await response.json();

  if (data.code === -403 && retry) {
    wbiKeyCache = { mixinKey: "", fetchedAt: 0 };
    return fetchBilibiliSubtitleList(bvid, cid, false);
  }
  if (data.code === -101 || data.code === -352) {
    return {
      success: false,
      error: "NEED_LOGIN",
      message: "该视频需要登录 B 站账号才能获取字幕，请先在浏览器中登录 B 站。",
    };
  }
  if (data.code !== 0) {
    return {
      success: false,
      error: "BILIBILI_API_ERROR",
      message: data.message || `Bilibili API error: ${data.code}`,
    };
  }

  const subtitles = Array.isArray(data.data?.subtitle?.subtitles)
    ? data.data.subtitle.subtitles
    : [];
  const track = pickSubtitleTrack(subtitles);
  if (!track) {
    return {
      success: false,
      error: "NO_TRANSCRIPT",
      message: "该视频没有官方字幕，无法生成摘要。",
    };
  }
  return { success: true, track };
}

async function fetchBilibiliSubtitleJson(subtitleUrl) {
  const fullUrl = subtitleUrl.startsWith("//")
    ? `https:${subtitleUrl}`
    : subtitleUrl;
  const response = await fetch(fullUrl, { credentials: "include" });
  if (!response.ok) {
    throw new Error(`Bilibili subtitle file request failed: ${response.status}`);
  }
  const data = await response.json();
  return { success: true, body: Array.isArray(data?.body) ? data.body : [] };
}

/** Strips Bilibili subtitle formatting that the panel renderer does not keep. */
function cleanBilibiliSubtitleContent(content) {
  return String(content || "")
    .replace(/<rt>[\s\S]*?<\/rt>/gi, "")
    .replace(/<\/?ruby>/gi, "")
    .replace(/<br\s*\/?>/gi, " ")
    .trim();
}

/**
 * Converts Bilibili subtitle JSON ({ body: [{ from, to, content }] }) into the
 * internal transcript shape { text, start, duration, language }.
 */
function normalizeBilibiliSubtitleBody(body, language) {
  const transcript = [];
  let transcriptTextPlain = "";
  let transcriptTextTimestamped = "";

  if (Array.isArray(body)) {
    for (const entry of body) {
      const text = cleanBilibiliSubtitleContent(entry?.content);
      if (!text) continue;
      const startSeconds = Math.max(0, Math.floor(Number(entry.from) || 0));
      const endSeconds = Math.max(
        startSeconds + 1,
        Math.floor(Number(entry.to) || startSeconds + 1),
      );
      const minutes = Math.floor(startSeconds / 60);
      const seconds = startSeconds % 60;
      const timestamp = `${minutes}:${String(seconds).padStart(2, "0")}`;

      transcript.push({
        text,
        start: startSeconds,
        duration: endSeconds - startSeconds,
        language: language || null,
      });
      transcriptTextPlain += text + " ";
      transcriptTextTimestamped += `[${timestamp}] ${text}\n`;
    }
  }

  return {
    transcript,
    transcriptText: transcriptTextPlain.trim(),
    transcriptTextTimestamped: transcriptTextTimestamped.trim(),
  };
}

/**
 * Fetches the transcript for a Bilibili video using Bilibili's official
 * subtitle APIs (no external key required).
 *
 * @param {string} bvid - The BV id (e.g., "BV1xx411c7mD")
 * @param {number} p - The multi-part index (default 1)
 * @returns {Object} - { success, transcript, transcriptText, language, ... }
 */
async function handleFetchTranscript(bvid, p) {
  try {
    const part = Number(p) || 1;
    const meta = await getBilibiliVideoMeta(bvid);
    const page = meta.pages[part - 1] || meta.pages[0];
    if (!page || !page.cid) {
      return {
        success: false,
        error: "NO_VIDEO",
        message: "无法解析该视频的分P信息。",
      };
    }

    const subtitleResult = await fetchBilibiliSubtitleList(bvid, page.cid);
    if (!subtitleResult.success) return subtitleResult;

    const jsonResult = await fetchBilibiliSubtitleJson(
      subtitleResult.track.subtitle_url,
    );
    if (!jsonResult.success) return jsonResult;

    const normalized = normalizeBilibiliSubtitleBody(
      jsonResult.body,
      subtitleResult.track.lan,
    );
    if (normalized.transcript.length === 0) {
      return {
        success: false,
        error: "EMPTY_TRANSCRIPT",
        message: "该视频的字幕内容为空。",
      };
    }

    return {
      success: true,
      transcript: normalized.transcript,
      transcriptText: normalized.transcriptText,
      transcriptTextTimestamped: normalized.transcriptTextTimestamped,
      language: subtitleResult.track.lan || null,
      videoTitle: meta.title,
      channelName: meta.ownerName,
      videoDescription: meta.description,
      videoDuration: page.duration || meta.duration || 0,
      cid: page.cid,
    };
  } catch (error) {
    console.error("[Bilibili Digest] Transcript fetch error:", error);
    return {
      success: false,
      error: error.message || "Failed to fetch transcript",
    };
  }
}

function fallbackAsrPricing() {
  return {
    currency: "CNY",
    listPerAudioHourCny: YTD_ASR.LIST_PRICE_PER_AUDIO_HOUR_CNY,
    limitedPerAudioHourCny:
      YTD_ASR.LIMITED_PRICE_PER_AUDIO_HOUR_CNY,
  };
}

async function persistAsrWorkerState(jobId, state) {
  if (
    typeof jobId !== "string" ||
    !/^BV[0-9A-Za-z]{8,12}_p[1-9][0-9]*$/.test(jobId) ||
    !state ||
    typeof state !== "object" ||
    state.jobId !== jobId
  ) {
    throw new Error("Invalid ASR worker state.");
  }
  await chrome.storage.local.set({
    [`asr_${jobId}`]: {
      ...state,
      jobId,
      videoId: jobId,
      updatedAt: Date.now(),
    },
  });
}

async function persistAsrWorkerTranscript(message) {
  if (
    typeof message.jobId !== "string" ||
    typeof message.videoId !== "string" ||
    message.jobId !== message.videoId ||
    !Array.isArray(message.transcript) ||
    !message.transcript.length
  ) {
    throw new Error("Invalid ASR transcript payload.");
  }

  const digestKey = `digest_${message.videoId}`;
  const stored = await chrome.storage.local.get(digestKey);
  const existing = stored[digestKey] || {};
  await chrome.storage.local.set({
    [digestKey]: {
      ...existing,
      analysis: null,
      transcript: message.transcript,
      transcriptText: String(message.transcriptText || ""),
      transcriptTimestamped: String(
        message.transcriptTimestamped || "",
      ),
      transcriptLanguage: message.transcriptLanguage || null,
      transcriptSource: "deepseek-asr",
      videoTitle: message.videoTitle || existing.videoTitle || "",
      channelName: message.channelName || existing.channelName || "",
      videoDescription:
        message.videoDescription || existing.videoDescription || "",
      videoDuration:
        Number(message.duration) || existing.videoDuration || 0,
      paragraphCache: {},
      timestamp: Date.now(),
    },
  });
}

async function getAsrPricing(forceRefresh = false) {
  const stored = await chrome.storage.local.get(ASR_PRICING_CACHE_KEY);
  const cached = stored[ASR_PRICING_CACHE_KEY];
  const cacheIsFresh =
    cached &&
    Number(cached.listPerAudioHourCny) > 0 &&
    Number(cached.limitedPerAudioHourCny) > 0 &&
    Date.now() - Number(cached.fetchedAt || 0) < ASR_PRICING_CACHE_TTL_MS;
  if (cacheIsFresh && !forceRefresh) {
    return { success: true, ...cached, source: "cache", stale: false };
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 8_000);
  try {
    const response = await fetch(DEEPSEEK_PRICING_URL, {
      cache: "no-store",
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`DeepSeek pricing request failed: ${response.status}`);
    }
    const pricing = YTD_ASR.parsePricingMarkdown(await response.text());
    if (!pricing) {
      throw new Error("DeepSeek pricing page did not contain ASR prices.");
    }
    const live = {
      ...pricing,
      fetchedAt: Date.now(),
      source: "live",
      stale: false,
    };
    await chrome.storage.local.set({ [ASR_PRICING_CACHE_KEY]: live });
    return { success: true, ...live };
  } catch (error) {
    if (
      cached &&
      Number(cached.listPerAudioHourCny) > 0 &&
      Number(cached.limitedPerAudioHourCny) > 0
    ) {
      return {
        success: true,
        ...cached,
        source: "cache",
        stale: true,
        message: error.message,
      };
    }
    return {
      success: false,
      ...fallbackAsrPricing(),
      fetchedAt: 0,
      source: "fallback",
      stale: true,
      message: error.message,
    };
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Chooses a conventional AAC DASH audio track. Bilibili may also return
 * high-resolution FLAC or Dolby tracks, which are unnecessarily large and not
 * decoded by the WebCodecs path used for speech recognition.
 */
function pickBilibiliAudioTrack(dash) {
  const audioTracks = Array.isArray(dash?.audio) ? dash.audio : [];
  const candidates = audioTracks.filter((track) => {
    const url = track?.baseUrl || track?.base_url;
    return typeof url === "string" && url.length > 0;
  });
  if (!candidates.length) return null;

  const aacTracks = candidates.filter((track) =>
    /mp4a/i.test(`${track.codecs || ""} ${track.mimeType || ""}`),
  );
  const usable = aacTracks.length ? aacTracks : candidates;
  return [...usable].sort((a, b) => {
    const idDifference = (Number(a.id) || 0) - (Number(b.id) || 0);
    if (idDifference) return idDifference;
    return (Number(a.bandwidth) || 0) - (Number(b.bandwidth) || 0);
  })[0];
}

async function getBilibiliAudioSource(bvid, cid) {
  const mixinKey = await getWbiMixinKey();
  const signed = signWbiWithKey(
    {
      bvid,
      cid,
      fnval: 16,
      fnver: 0,
      fourk: 1,
    },
    mixinKey,
  );
  const query = Object.keys(signed)
    .sort()
    .map(
      (key) => `${encodeURIComponent(key)}=${encodeURIComponent(signed[key])}`,
    )
    .join("&");
  const response = await fetchWithTimeout(
    `${BILIBILI_PLAYURL_API}?${query}`,
    { credentials: "include" },
    15_000,
  );
  if (!response.ok) {
    throw new Error(`Bilibili audio request failed: ${response.status}`);
  }

  const data = await response.json();
  if (data.code === -101 || data.code === -352) {
    const error = new Error("请先登录 B 站账号，然后再进行语音识别。");
    error.code = "NEED_LOGIN";
    throw error;
  }
  if (data.code !== 0 || !data.data) {
    throw new Error(data.message || `Bilibili playurl error: ${data.code}`);
  }

  const track = pickBilibiliAudioTrack(data.data.dash);
  if (!track) {
    const error = new Error("无法从该视频获取可识别的音频流。");
    error.code = "NO_AUDIO_STREAM";
    throw error;
  }
  return {
    url: track.baseUrl || track.base_url,
    backupUrls: Array.isArray(track.backupUrl)
      ? track.backupUrl
      : Array.isArray(track.backup_url)
        ? track.backup_url
        : [],
    codec: track.codecs || "",
    bandwidth: Number(track.bandwidth) || 0,
  };
}

let offscreenCreationPromise = null;

function broadcastAsrStage(videoId, stage, detail) {
  chrome.runtime
    .sendMessage({
      action: "asrProgress",
      jobId: videoId,
      state: {
        jobId: videoId,
        status: "running",
        stage,
        detail,
        completedCount: 0,
        totalChunks: 0,
      },
    })
    .catch(() => {});
}

async function ensureOffscreenDocument() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ["OFFSCREEN_DOCUMENT"],
  });
  if (contexts.length) return;
  if (offscreenCreationPromise) return offscreenCreationPromise;

  offscreenCreationPromise = chrome.offscreen
    .createDocument({
      url: "offscreen.html",
      reasons: ["BLOBS"],
      justification:
        "Decode and split Bilibili audio into WAV chunks for DeepSeek speech recognition.",
    })
    .catch((error) => {
      if (/single offscreen/i.test(error?.message || "")) return;
      throw error;
    })
    .finally(() => {
      offscreenCreationPromise = null;
    });
  return offscreenCreationPromise;
}

async function restartOffscreenDocument() {
  await chrome.offscreen.closeDocument().catch(() => {});
  offscreenCreationPromise = null;
  await withTimeout(
    ensureOffscreenDocument(),
    12_000,
    "重启音频处理器超时，请刷新扩展后重试。",
  );
}

async function sendOffscreenMessage(message) {
  let lastError;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      return await withTimeout(
        chrome.runtime.sendMessage({
          ...message,
          target: "offscreen",
        }),
        3_000,
        "音频处理器没有响应。",
      );
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 100 + attempt * 100));
    }
  }
  throw lastError || new Error("语音识别后台页面没有响应。");
}

async function startOffscreenAsrJob(job) {
  const message = { action: "startAsrJob", job };
  try {
    return await sendOffscreenMessage(message);
  } catch (firstError) {
    console.warn(
      "[Bilibili Digest BG] Restarting unresponsive ASR worker:",
      firstError,
    );
    await restartOffscreenDocument();
    return sendOffscreenMessage(message);
  }
}

function asrStorageKey(bvid, p) {
  return `asr_${YTD_SETTINGS.videoKey(bvid, p)}`;
}

async function getAsrStatus(bvid, p) {
  const key = asrStorageKey(bvid, p);
  const stored = await chrome.storage.local.get(key);
  return {
    success: true,
    jobId: YTD_SETTINGS.videoKey(bvid, p),
    state: stored[key] || null,
  };
}

async function cancelAudioTranscription(bvid, p) {
  const jobId = YTD_SETTINGS.videoKey(bvid, p);
  const key = `asr_${jobId}`;
  try {
    await ensureOffscreenDocument();
    await sendOffscreenMessage({ action: "cancelAsrJob", jobId });
  } catch (error) {
    console.warn("[Bilibili Digest BG] ASR cancel message failed:", error);
  }

  const stored = await chrome.storage.local.get(key);
  const current = stored[key];
  if (current && current.status === "running") {
    await chrome.storage.local.set({
      [key]: {
        ...current,
        status: "cancelled",
        stage: "cancelled",
        updatedAt: Date.now(),
      },
    });
  }
  return { success: true };
}

/**
 * Starts or resumes a durable ASR job. The service worker only prepares the
 * job and hands it to the offscreen document; the offscreen document owns the
 * long-running decode/upload loop and checkpoints each completed audio chunk.
 */
async function handleStartAudioTranscription(bvid, p) {
  const settings = await getSettings();
  if (!YTD_ASR.asrIsEnabled(settings)) {
    return {
      success: false,
      error: "ASR_DISABLED",
      message: "语音识别字幕已在设置中关闭。",
    };
  }
  if (!settings.aiApiKey) {
    return {
      success: false,
      error: "NO_AI_KEY",
      message: "请先在设置中填写 DeepSeek API 密钥。",
    };
  }

  const part = Number(p) || 1;
  const jobId = YTD_SETTINGS.videoKey(bvid, part);
  broadcastAsrStage(jobId, "metadata", "正在读取视频信息…");
  const meta = await getBilibiliVideoMeta(bvid);
  const page = meta.pages[part - 1] || meta.pages[0];
  if (!page || !page.cid) {
    return {
      success: false,
      error: "NO_VIDEO",
      message: "无法解析该视频的分P信息。",
    };
  }

  const key = `asr_${jobId}`;
  const stored = await chrome.storage.local.get(key);
  const previous = stored[key];
  if (
    previous?.status === "completed" &&
    Number(previous.cid) === page.cid
  ) {
    return {
      success: true,
      jobId,
      status: "completed",
      state: previous,
    };
  }

  const duration = Number(page.duration) || Number(meta.duration) || 0;
  const sameVideoProgress =
    previous && Number(previous.cid) === page.cid
      ? {
          chunks: Array.isArray(previous.chunks) ? previous.chunks : [],
          completedChunks:
            previous.completedChunks &&
            typeof previous.completedChunks === "object"
              ? previous.completedChunks
              : {},
          completedCount: Number(previous.completedCount) || 0,
        }
      : { chunks: [], completedChunks: {}, completedCount: 0 };
  const pricing = await getAsrPricing();
  const estimate = YTD_ASR.estimate(duration, pricing);
  const job = {
    jobId,
    videoId: jobId,
    bvid,
    p: part,
    cid: page.cid,
    videoTitle: meta.title,
    channelName: meta.ownerName,
    videoDescription: meta.description,
    duration,
    totalChunks: estimate.requestCount,
    estimate,
    status: "running",
    stage: "audio-source",
    completedCount: sameVideoProgress.completedCount,
    completedChunks: sameVideoProgress.completedChunks,
    chunks: sameVideoProgress.chunks,
    createdAt: previous?.createdAt || Date.now(),
    updatedAt: Date.now(),
  };
  await chrome.storage.local.set({ [key]: job });
  broadcastAsrStage(jobId, "audio-source", "正在获取视频音频…");

  let audio;
  try {
    audio = await getBilibiliAudioSource(bvid, page.cid);
  } catch (error) {
    const failed = {
      ...job,
      status: "error",
      stage: "error",
      error: error.message || String(error),
      updatedAt: Date.now(),
    };
    await chrome.storage.local.set({ [key]: failed });
    return {
      success: false,
      error: "ASR_AUDIO_SOURCE_FAILED",
      message: failed.error,
      state: failed,
    };
  }

  job.stage = "starting";
  job.updatedAt = Date.now();
  await chrome.storage.local.set({ [key]: job });
  broadcastAsrStage(jobId, "starting", "正在启动音频处理器…");

  try {
    await withTimeout(
      ensureOffscreenDocument(),
      12_000,
      "启动音频处理器超时，请刷新扩展后重试。",
    );
  } catch (error) {
    const failed = {
      ...job,
      status: "error",
      stage: "error",
      error: error.message || String(error),
      updatedAt: Date.now(),
    };
    await chrome.storage.local.set({ [key]: failed });
    return {
      success: false,
      error: "ASR_OFFSCREEN_TIMEOUT",
      message: failed.error,
      state: failed,
    };
  }

  let offscreenResult;
  try {
    offscreenResult = await startOffscreenAsrJob({
      ...job,
      audioUrl: audio.url,
      backupAudioUrls: audio.backupUrls,
      audioCodec: audio.codec,
    });
  } catch (error) {
    const failed = {
      ...job,
      status: "error",
      stage: "error",
      error: error.message || String(error),
      updatedAt: Date.now(),
    };
    await chrome.storage.local.set({ [key]: failed });
    return {
      success: false,
      error: "ASR_OFFSCREEN_FAILED",
      message: failed.error,
      state: failed,
    };
  }

  if (!offscreenResult?.success) {
    const failed = {
      ...job,
      status: "error",
      stage: "error",
      error:
        offscreenResult?.message ||
        offscreenResult?.error ||
        "语音识别任务启动失败。",
      updatedAt: Date.now(),
    };
    await chrome.storage.local.set({ [key]: failed });
    return {
      success: false,
      error: offscreenResult?.error || "ASR_START_FAILED",
      message: failed.error,
      state: failed,
    };
  }

  return { success: true, jobId, status: "running", estimate };
}

// ============================================================
// JSON HELPER
// ============================================================

/**
 * Parses JSON returned by an LLM, tolerating the small mistakes they sometimes
 * make. Some models occasionally emit a trailing
 * comma before a ] or }, or wraps the JSON in prose / code fences. Plain
 * JSON.parse throws on those, which is what caused the "Unexpected token ']'"
 * error on the Overview tab. This function strips fences, isolates the outer
 * JSON object, removes trailing commas, and only then parses.
 *
 * @param {string} text - The raw text from the model
 * @returns {Object} - The parsed object (throws if still unparseable)
 */
function parseLooseJson(text) {
  let cleaned = (text || "").trim();

  // Strip ```json ... ``` style code fences
  if (cleaned.startsWith("```")) {
    cleaned = cleaned.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/i, "");
  }

  // Isolate the outermost { ... } in case the model added a sentence around it
  const firstBrace = cleaned.indexOf("{");
  const lastBrace = cleaned.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace !== -1 && lastBrace > firstBrace) {
    cleaned = cleaned.slice(firstBrace, lastBrace + 1);
  }

  try {
    return JSON.parse(cleaned);
  } catch (firstError) {
    // Most common LLM slip: a trailing comma right before a } or ].
    // e.g. ["a", "b", ]  ->  ["a", "b" ]
    const repaired = cleaned.replace(/,(\s*[}\]])/g, "$1");
    return JSON.parse(repaired);
  }
}

// ============================================================
// DEEPSEEK ANALYSIS
// ============================================================

/**
 * Tracks in-flight transcript analyses. The side panel is destroyed when the
 * user leaves the video page, so the panel cannot be the only owner of an
 * analysis request: the service worker keeps running the LLM call and must
 * persist the result itself. The registry also lets a freshly reopened panel
 * join an existing job instead of spending tokens on a duplicate request.
 *
 * Keyed by videoId. A newer generation or changed transcript supersedes the
 * running job; a superseded job's result is never persisted.
 */
const analysisJobs = new Map();

/**
 * Enqueues (or joins) a transcript analysis job.
 *
 * Join rule: same videoId, same transcriptText, and the incoming generation is
 * not newer than the running job's -> return the existing promise without
 * starting a new LLM call.
 * Supersede rule: otherwise -> start a new job; the superseded job's result is
 * discarded (never persisted), so a regeneration cannot be clobbered by the
 * run it replaced.
 *
 * @returns {Promise<Object>} - { success, analysis } or { success: false, error }
 */
async function enqueueAnalysis({
  transcriptText,
  videoTitle,
  channelName,
  videoDescription,
  videoDuration,
  videoId,
  generation = 0,
}) {
  const existing = analysisJobs.get(videoId);
  if (
    existing &&
    existing.transcriptText === transcriptText &&
    generation <= existing.generation
  ) {
    debugLog(
      "[Bilibili Digest BG] Joining running analysis job:",
      videoId,
      "generation",
      generation,
    );
    return existing.promise;
  }

  // A completed analysis for this exact transcript may already be cached: the
  // background can finish a job while no panel is open, or while a reopened
  // panel is holding stale in-memory state. Hand the cached result back
  // instead of spending tokens on a duplicate generation. Regeneration never
  // hits this path because it clears the cache entry before re-analyzing.
  try {
    const cacheKey = `digest_${videoId}`;
    const stored = await chrome.storage.local.get(cacheKey);
    const cached = stored[cacheKey];
    if (cached?.analysis && cached.transcriptTimestamped === transcriptText) {
      debugLog("[Bilibili Digest BG] Returning cached analysis for:", videoId);
      return { success: true, analysis: cached.analysis };
    }
  } catch (cacheError) {
    console.error("[Bilibili Digest BG] Analysis cache check failed:", cacheError);
  }

  // Re-check the registry after the async cache read: another request may have
  // started a job for this video while we were checking the cache.
  const afterCheck = analysisJobs.get(videoId);
  if (
    afterCheck &&
    afterCheck.transcriptText === transcriptText &&
    generation <= afterCheck.generation
  ) {
    return afterCheck.promise;
  }

  debugLog(
    "[Bilibili Digest BG] Starting analysis job:",
    videoId,
    "generation",
    generation,
    existing ? "(supersedes running job)" : "",
  );

  const jobGeneration = generation;
  const promise = (async () => {
    let result;
    try {
      result = await handleAnalyzeTranscript(
        transcriptText,
        videoTitle,
        channelName,
        videoDescription,
        videoDuration,
        videoId,
      );
    } catch (error) {
      result = {
        success: false,
        error: error.message || String(error),
        message: "Analysis failed unexpectedly.",
      };
    }

    // Only the job that is still current for this video may persist. A
    // superseded job still resolves to its own callers (e.g. a panel that
    // joined before a regeneration), but never writes to the cache. Both the
    // generation and the promise identity must match: two jobs can share a
    // generation number when the transcript changed without a regeneration
    // (e.g. a fresh panel re-fetched changed subtitles).
    const current = analysisJobs.get(videoId);
    if (
      current &&
      current.generation === jobGeneration &&
      current.promise === promise
    ) {
      if (result.success) {
        try {
          await persistAnalysisToCache(videoId, result.analysis, promise);
        } catch (persistError) {
          console.error(
            "[Bilibili Digest BG] Failed to persist analysis:",
            persistError,
          );
        }
      } else {
        debugLog(
          "[Bilibili Digest BG] Analysis failed for:",
          videoId,
          result.error,
        );
      }
    }
    return result;
  })();

  analysisJobs.set(videoId, {
    generation: jobGeneration,
    transcriptText,
    promise,
  });
  promise.finally(() => {
    // Drop the entry only if it wasn't superseded in the meantime.
    if (analysisJobs.get(videoId)?.promise === promise) {
      analysisJobs.delete(videoId);
    }
  });

  return promise;
}

/**
 * Writes a completed analysis into the video's cached digest entry.
 *
 * The transcript is cached before analysis can start, so the entry normally
 * exists; if it is missing (e.g. the very first cache write is still in
 * flight), skip silently — any open panel still receives the result and saves
 * it through its own cache path.
 */
async function persistAnalysisToCache(videoId, analysis, jobPromise) {
  if (!videoId || !analysis) return;
  const key = `digest_${videoId}`;
  const stored = await chrome.storage.local.get(key);
  const cached = stored[key];
  if (!cached || !cached.transcript) return;
  // Re-confirm this job is still the current one for the video right before
  // writing, so a superseded job can never persist over a newer generation.
  const current = analysisJobs.get(videoId);
  if (current?.promise !== jobPromise) return;
  await chrome.storage.local.set({
    [key]: {
      ...cached,
      analysis,
      timestamp: Date.now(),
    },
  });
  debugLog("[Bilibili Digest BG] Persisted analysis to cache:", videoId);
}

/**
 * Sends the transcript to DeepSeek for analysis.
 *
 * The prompt asks the model to produce chapters covering the whole video
 * and 3-5 key quotes with timestamps.
 *
 * @param {string} transcriptText - The full transcript as plain text
 * @param {string} videoTitle - The video title
 * @param {string} channelName - The channel name
 * @param {string} videoId - Per-part video identity, used to look up the
 *   per-video structure-title mode
 * @returns {Object} - { success, analysis } or { success: false, error }
 */
async function handleAnalyzeTranscript(
  transcriptText,
  videoTitle,
  channelName,
  videoDescription,
  videoDuration,
  videoId,
) {
  try {
    const settings = await getSettings();
    if (!settings.aiApiKey) {
      return {
        success: false,
        error: "NO_AI_KEY",
        message: "DeepSeek API key not configured. Open Bilibili Digest Settings.",
      };
    }

    // Convert duration to MM:SS format for context
    // The transcript text is already prefixed with [M:SS] markers. Its LAST
    // marker is the most reliable signal of where the content actually ends —
    // more trustworthy than the duration metadata, which is sometimes missing
    // or wrong. We use the larger of (metadata duration, last transcript stamp).
    let lastTranscriptSeconds = 0;
    const stampMatches = transcriptText.match(/\[(\d+):(\d{2})\]/g) || [];
    if (stampMatches.length) {
      const last =
        stampMatches[stampMatches.length - 1].match(/\[(\d+):(\d{2})\]/);
      lastTranscriptSeconds = parseInt(last[1]) * 60 + parseInt(last[2]);
    }

    const effectiveSeconds = Math.max(
      Math.floor(videoDuration || 0),
      lastTranscriptSeconds,
    );
    const durationMinutes = Math.floor(effectiveSeconds / 60);
    const durationSeconds = Math.floor(effectiveSeconds % 60);
    const durationFormatted = `${durationMinutes}:${String(durationSeconds).padStart(2, "0")}`;
    const maxTimestampSeconds = effectiveSeconds;

    // The "last chapter must be after" threshold (75% in) forces the model to
    // cover the WHOLE video instead of front-loading chapters near the start.
    // We do NOT prescribe a chapter count — the model picks the natural splits.
    const lateThresholdSeconds = Math.floor(effectiveSeconds * 0.75);
    const lateThreshold = `${Math.floor(lateThresholdSeconds / 60)}:${String(
      lateThresholdSeconds % 60,
    ).padStart(2, "0")}`;

    const promptVariables = {
      durationFormatted,
      lateThreshold,
      maxTimestampSeconds,
      videoTitle: videoTitle || "Unknown",
      channelName: channelName || "Unknown",
      videoDescription: videoDescription || "No description available",
      transcriptText,
    };
    const systemPrompt = await loadPromptSection(
      "analysis.md",
      "System prompt",
      promptVariables,
    );
    const userPrompt = await loadPromptSection(
      "analysis.md",
      "User prompt",
      promptVariables,
    );

    debugLog("[Bilibili Digest] Requesting video analysis", settings.aiModel);
    const { text: responseText } = await requestAiCompletion({
      maxTokens: 8192,
      responseFormat: { type: "json_object" },
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
    });

    // Parse the JSON, tolerating trailing commas / stray prose
    let analysis = parseLooseJson(responseText);

    // Treat every model response as untrusted data. Rebuild the supported
    // schema and derive display timestamps from validated numeric seconds.
    analysis = validateAndFixTimestamps(analysis, maxTimestampSeconds);

    // Structure-view titles come from a separate rename pass over the
    // finalized chapters, so the naming rules never influence chapter
    // division. addStructureTitles swallows its own errors and simply leaves
    // chapters without structureTitles on failure.
    const structureTitleMode = await getStructureTitleMode(videoId);
    analysis = await addStructureTitles(analysis, videoTitle, structureTitleMode);

    return {
      success: true,
      analysis: analysis,
    };
  } catch (error) {
    console.error("Analysis error:", error);
    if (error.status === 401) {
      return {
        success: false,
        error: "INVALID_AI_KEY",
        message: "DeepSeek rejected the API key.",
      };
    }
    if (error.status === 429) {
      return {
        success: false,
        error: "RATE_LIMITED",
        message: "DeepSeek rate-limited this request. Try again shortly.",
      };
    }
    return {
      success: false,
      error: error.message || "Failed to analyze transcript",
    };
  }
}

// ============================================================
// VIDEO CHAT
// ============================================================

function chatStorageKey(videoId) {
  return `${CHAT_STORAGE_PREFIX}${videoId}`;
}

function createChatMessageId() {
  if (typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
}

function normalizeChatMessage(message) {
  const role =
    message?.role === "assistant" || message?.role === "user"
      ? message.role
      : "";
  const content =
    typeof message?.content === "string"
      ? message.content.trim().slice(0, CHAT_MAX_MESSAGE_LENGTH)
      : "";
  if (!role || !content) return null;

  const createdAt = Number(message?.createdAt);
  return {
    id:
      typeof message?.id === "string" && message.id
        ? message.id
        : createChatMessageId(),
    role,
    content,
    createdAt:
      Number.isFinite(createdAt) && createdAt > 0 ? createdAt : Date.now(),
    ...(role === "assistant" && message?.usage
      ? { usage: normalizeAiUsage(message.usage) }
      : {}),
  };
}

function normalizeChatRecord(record) {
  const messages = (
    Array.isArray(record?.messages) ? record.messages : []
  )
    .map(normalizeChatMessage)
    .filter(Boolean)
    .slice(-CHAT_MAX_STORED_MESSAGES);
  const updatedAt = Number(record?.updatedAt);
  return {
    messages,
    updatedAt:
      Number.isFinite(updatedAt) && updatedAt > 0 ? updatedAt : Date.now(),
  };
}

async function loadChatRecord(videoId) {
  const key = chatStorageKey(videoId);
  const stored = await chrome.storage.local.get(key);
  return normalizeChatRecord(stored[key]);
}

async function saveChatRecord(videoId, record) {
  const normalized = normalizeChatRecord(record);
  normalized.updatedAt = Date.now();
  await chrome.storage.local.set({
    [chatStorageKey(videoId)]: normalized,
  });
  return normalized;
}

function buildChatCompletionMessages(systemPrompt, history) {
  const recentHistory = (
    Array.isArray(history) ? history : []
  )
    .map(normalizeChatMessage)
    .filter(Boolean)
    .slice(-CHAT_MAX_CONTEXT_MESSAGES)
    .map(({ role, content }) => ({ role, content }));
  return [{ role: "system", content: systemPrompt }, ...recentHistory];
}

async function handleChatWithVideo(videoId, question) {
  const normalizedQuestion =
    typeof question === "string" ? question.trim() : "";
  if (!videoId || !normalizedQuestion) {
    return {
      success: false,
      code: "INVALID_CHAT_REQUEST",
      error: "问题和视频信息不能为空。",
    };
  }
  if (normalizedQuestion.length > CHAT_MAX_QUESTION_LENGTH) {
    return {
      success: false,
      code: "CHAT_QUESTION_TOO_LONG",
      error: `问题不能超过 ${CHAT_MAX_QUESTION_LENGTH} 个字符。`,
    };
  }

  try {
    const digestKey = `digest_${videoId}`;
    const stored = await chrome.storage.local.get(digestKey);
    const cached = stored[digestKey];
    if (
      !cached?.transcriptTimestamped ||
      !Array.isArray(cached?.analysis?.chapters) ||
      cached.analysis.chapters.length === 0
    ) {
      return {
        success: false,
        code: "ANALYSIS_REQUIRED",
        error: "请先生成结构总结，再开始对话。",
      };
    }

    const record = await loadChatRecord(videoId);
    record.messages.push({
      id: createChatMessageId(),
      role: "user",
      content: normalizedQuestion,
      createdAt: Date.now(),
    });
    await saveChatRecord(videoId, record);

    const promptVariables = {
      videoTitle: cached.videoTitle || "Unknown",
      channelName: cached.channelName || "Unknown",
      videoDescription: cached.videoDescription || "No description available",
      analysisJson: JSON.stringify(cached.analysis, null, 2),
      transcriptText: cached.transcriptTimestamped,
    };
    const systemPrompt = await loadPromptSection(
      "chat.md",
      "System prompt",
      promptVariables,
    );
    const messages = buildChatCompletionMessages(
      systemPrompt,
      record.messages,
    );

    const { text, usage } = await requestAiCompletion({
      maxTokens: 2048,
      temperature: 0.3,
      messages,
    });
    const assistantMessage = normalizeChatMessage({
      id: createChatMessageId(),
      role: "assistant",
      content: text,
      createdAt: Date.now(),
      usage,
    });
    record.messages.push(assistantMessage);
    await saveChatRecord(videoId, record);

    return {
      success: true,
      message: assistantMessage,
      usage,
    };
  } catch (error) {
    console.error("[Bilibili Digest] Video chat error:", error);
    if (error.code === "NO_AI_KEY") {
      return {
        success: false,
        code: "NO_AI_KEY",
        error: "请先在设置中填写 DeepSeek API 密钥。",
      };
    }
    if (error.status === 401) {
      return {
        success: false,
        code: "INVALID_AI_KEY",
        error: "DeepSeek 拒绝了 API 密钥，请检查设置。",
      };
    }
    if (error.status === 429) {
      return {
        success: false,
        code: "RATE_LIMITED",
        error: "DeepSeek 当前请求受限，请稍后再试。",
      };
    }
    return {
      success: false,
      code: error.code || "CHAT_FAILED",
      error: error.message || "对话请求失败。",
    };
  }
}

/**
 * Validates all timestamps in the analysis and fixes any that exceed video duration.
 * This is a safety net to prevent hallucinated timestamps from reaching the UI.
 *
 * @param {Object} analysis - The parsed analysis from DeepSeek
 * @param {number} maxSeconds - Maximum valid timestamp in seconds
 * @returns {Object} - Analysis with validated timestamps
 */
function validateAndFixTimestamps(analysis, maxSeconds) {
  const safeMax =
    Number.isFinite(Number(maxSeconds)) && Number(maxSeconds) > 0
      ? Number(maxSeconds)
      : Number.MAX_SAFE_INTEGER;

  // Helper to format seconds as MM:SS
  const formatTimestamp = (seconds) => {
    const mins = Math.floor(seconds / 60);
    const secs = Math.floor(seconds % 60);
    return `${mins}:${String(secs).padStart(2, "0")}`;
  };

  const safeString = (value, maxLength) =>
    typeof value === "string" ? value.trim().slice(0, maxLength) : "";
  const safeSeconds = (value) => {
    const seconds = Number(value);
    if (!Number.isFinite(seconds) || seconds < 0 || seconds > safeMax) {
      return null;
    }
    return Math.floor(seconds);
  };

  const chapters = (Array.isArray(analysis?.chapters) ? analysis.chapters : [])
    .slice(0, 100)
    .map((chapter) => {
      const seconds = safeSeconds(chapter?.timestampSeconds);
      const title = safeString(chapter?.title, 300);
      if (seconds === null || !title) return null;
      const keyPoints = (
        Array.isArray(chapter?.keyPoints) ? chapter.keyPoints : []
      )
        .map((point) => {
          const text = safeString(
            typeof point === "string" ? point : point?.text,
            ANALYSIS_KEY_POINT_MAX_LENGTH,
          );
          if (!text) return null;
          const subPoints = (
            Array.isArray(point?.subPoints) ? point.subPoints : []
          )
            .map((sub) =>
              safeString(sub, ANALYSIS_KEY_POINT_SUB_POINT_MAX_LENGTH),
            )
            .filter(Boolean)
            .slice(0, ANALYSIS_KEY_POINT_SUB_POINTS_MAX_PER_POINT);
          return { text, subPoints };
        })
        .filter(Boolean)
        .slice(0, ANALYSIS_KEY_POINTS_MAX_PER_CHAPTER);
      return {
        title,
        summary: safeString(chapter?.summary, 1500),
        keyPoints,
        timestampSeconds: seconds,
        timestamp: formatTimestamp(seconds),
      };
    })
    .filter(Boolean)
    .sort((a, b) => a.timestampSeconds - b.timestampSeconds);

  const keyQuotes = (
    Array.isArray(analysis?.keyQuotes) ? analysis.keyQuotes : []
  )
    .slice(0, 50)
    .map((quote) => {
      const seconds = safeSeconds(quote?.timestampSeconds);
      const text = safeString(quote?.quote, 3000);
      if (seconds === null || !text) return null;
      return {
        quote: text,
        timestampSeconds: seconds,
        timestamp: formatTimestamp(seconds),
      };
    })
    .filter(Boolean)
    .sort((a, b) => a.timestampSeconds - b.timestampSeconds);

  const keyMoments = (
    Array.isArray(analysis?.keyMoments) ? analysis.keyMoments : []
  )
    .map(safeSeconds)
    .filter((seconds) => seconds !== null)
    .slice(0, 100);

  return { chapters, keyQuotes, keyMoments };
}

/**
 * Renames chapters for the Structure view as a SEPARATE pass after the
 * analysis has finalized the chapters. The analysis prompt no longer decides
 * structureTitles, so naming rules can never influence chapter division.
 *
 * The rename prompt receives only the finalized chapters (index, timestamp,
 * title, summary, keyPoints) and returns a structureTitle per index. Output is
 * aligned strictly by index and treated as untrusted data. Any failure degrades
 * gracefully: chapters without a structureTitle keep their Overview title in
 * the Structure view (see buildMindMapModel in sidepanel.js).
 *
 * @param {Object} analysis - The validated analysis from the analysis pass
 * @param {string} videoTitle - Video title for context
 * @param {string} mode - "auto" (default), "yes", or "no"
 * @returns {Promise<Object>} - Analysis with structureTitles attached
 */
async function addStructureTitles(analysis, videoTitle, mode = "auto") {
  if (mode === "no") return analysis;

  const chapters = Array.isArray(analysis?.chapters) ? analysis.chapters : [];
  if (chapters.length === 0) return analysis;

  try {
    const chaptersJson = JSON.stringify(
      chapters.map((chapter, index) => ({
        index,
        timestamp: chapter.timestamp || "",
        title: chapter.title || "",
        summary: chapter.summary || "",
        keyPoints: (Array.isArray(chapter.keyPoints) ? chapter.keyPoints : [])
          .map((point) =>
            typeof point === "string" ? point : point?.text || "",
          )
          .filter(Boolean),
      })),
    );
    const variables = {
      videoTitle: videoTitle || "Unknown",
      chaptersJson,
      structureTitleModeRule:
        STRUCTURE_TITLE_MODE_RULES[mode] || STRUCTURE_TITLE_MODE_RULES.auto,
    };
    const systemPrompt = await loadPromptSection(
      "structure-title.md",
      "System prompt",
      variables,
    );
    const userPrompt = await loadPromptSection(
      "structure-title.md",
      "User prompt",
      variables,
    );
    const { text } = await requestAiCompletion({
      maxTokens: 4096,
      temperature: 0.3,
      responseFormat: { type: "json_object" },
      hardTimeoutMs: AI_STRUCTURE_RENAME_HARD_TIMEOUT_MS,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
    });

    const parsed = parseLooseJson(text);
    const renamed = Array.isArray(parsed?.chapters) ? parsed.chapters : [];
    const byIndex = new Map();
    renamed.forEach((item) => {
      const index = Number(item?.index);
      if (
        !Number.isInteger(index) ||
        index < 0 ||
        index >= chapters.length ||
        byIndex.has(index)
      ) {
        return;
      }
      const structureTitle =
        typeof item?.structureTitle === "string"
          ? item.structureTitle.trim()
          : "";
      if (structureTitle) {
        byIndex.set(
          index,
          structureTitle.slice(0, ANALYSIS_STRUCTURE_TITLE_MAX_LENGTH),
        );
      }
    });

    return {
      ...analysis,
      chapters: chapters.map((chapter, index) => ({
        ...chapter,
        structureTitle: byIndex.get(index) || "",
      })),
    };
  } catch (error) {
    console.warn("[Bilibili Digest] Structure-title rename skipped:", error.message);
    return analysis;
  }
}

/**
 * Message handler for the sidebar's on-demand structure-title rename. Only the
 * finalized chapters are touched - transcript and analysis stay untouched.
 *
 * @param {Array<Object>} chapters - The current analysis chapters
 * @param {string} videoTitle - Video title for context
 * @param {string} mode - "auto", "yes", or "no"
 * @returns {Promise<Object>} - { success: true, chapters } with structureTitles
 */
async function handleApplyStructureTitles(chapters, videoTitle, mode) {
  if (!Array.isArray(chapters) || chapters.length === 0) {
    throw new Error("No chapters provided for structure-title rename");
  }
  const result = await addStructureTitles({ chapters }, videoTitle, mode);
  return { success: true, chapters: result.chapters };
}

// ============================================================
// VIDEO INFO EXTRACTION
// ============================================================

/**
 * Gets video info (title, UP ?, description) for a Bilibili video from the
 * official view API. Also resolves the current multi-part's cid.
 */
async function handleGetVideoInfo(bvid, p) {
  try {
    const part = Number(p) || 1;
    const meta = await getBilibiliVideoMeta(bvid);
    const page = meta.pages[part - 1] || meta.pages[0];
    return {
      success: true,
      title: meta.title,
      channelName: meta.ownerName,
      description: meta.description,
      duration: page?.duration || meta.duration || 0,
      cid: page?.cid || 0,
      bvid,
      p: part,
    };
  } catch (error) {
    return {
      success: false,
      error: error.message || "Failed to load video info",
    };
  }
}

// ============================================================
// EXPLAIN SELECTION
// ============================================================

/**
 * Explains selected text using DeepSeek.
 * Provides context, definitions, and clarification for complex terms.
 *
 * @param {string} selectedText - The text the user selected
 * @param {string} transcriptContext - Surrounding transcript for context
 * @param {string} videoTitle - Video title for additional context
 * @returns {Object} - { success, explanation } or { success: false, error }
 */
// ============================================================
// NOTE MANAGEMENT
// ============================================================

/**
 * Saves a note at the current timestamp.
 * Fetches the transcript if needed, finds the relevant line, and cleans it up.
 */
async function handleSaveNote(
  videoId,
  timestamp,
  videoTitle,
  channelName,
  bvid,
  p,
) {
  try {
    const canonicalVideoBase = YTD_SETTINGS.canonicalBilibiliUrl(bvid, p);
    const safeTimestamp = Math.max(0, Math.floor(Number(timestamp) || 0));

    // First, try to get the transcript from the digest cache. The side panel
    // saves digests to chrome.storage.LOCAL — this used to look in
    // storage.session (the wrong store), so it missed every time and
    // refetched the transcript on every saved note.
    let transcript = null;
    try {
      const cached = await chrome.storage.local.get(`digest_${videoId}`);
      if (cached[`digest_${videoId}`]?.transcript) {
        transcript = cached[`digest_${videoId}`].transcript;
        debugLog("[Bilibili Digest] Using cached transcript for note");
      }
    } catch (e) {
      debugLog("[Bilibili Digest] No cached transcript, fetching...");
    }

    // If no cached transcript, fetch it
    if (!transcript) {
      const transcriptResult = await handleFetchTranscript(bvid, p);
      if (!transcriptResult.success) {
        return { success: false, error: "Could not fetch transcript" };
      }
      transcript = transcriptResult.transcript;
    }

    // Find the transcript line at the current timestamp
    // Look for the line that contains this timestamp (or the closest one before)
    let matchedLine = null;
    let matchedIndex = 0;
    let contextLines = [];
    let beforeLine = null; // a few sentences before
    let afterLine = null; // a few sentences after

    for (let i = 0; i < transcript.length; i++) {
      const line = transcript[i];
      if (
        line.start <= safeTimestamp &&
        (!transcript[i + 1] || transcript[i + 1].start > safeTimestamp)
      ) {
        matchedLine = line;
        matchedIndex = i;

        // Build a buffer of 2 lines before and 4 lines after the target.
        // This gives the model enough text to find a natural sentence boundary
        // and complete a thought that spans multiple short caption chunks.
        const beforeLines = [];
        for (let j = 1; j <= 2 && i - j >= 0; j++) {
          beforeLines.unshift(transcript[i - j].text);
        }
        if (beforeLines.length > 0) {
          beforeLine = beforeLines.join(" ");
        }

        const afterLines = [];
        for (let j = 1; j <= 4 && i + j < transcript.length; j++) {
          afterLines.push(transcript[i + j].text);
        }
        if (afterLines.length > 0) {
          afterLine = afterLines.join(" ");
        }

        // Get broader context (8 lines before and 12 lines after) for understanding
        const startIdx = Math.max(0, i - 8);
        const endIdx = Math.min(transcript.length - 1, i + 12);
        for (let j = startIdx; j <= endIdx; j++) {
          contextLines.push(transcript[j].text);
        }
        break;
      }
    }

    if (!matchedLine) {
      // Fallback: use the last line if timestamp is beyond transcript
      matchedLine = transcript[transcript.length - 1];
      matchedIndex = transcript.length - 1;

      // Get buffer sentence (only before, since we're at the end)
      const beforeLines = [];
      for (let j = 1; j <= 2 && matchedIndex - j >= 0; j++) {
        beforeLines.unshift(transcript[matchedIndex - j].text);
      }
      if (beforeLines.length > 0) {
        beforeLine = beforeLines.join(" ");
      }

      const startIdx = Math.max(0, matchedIndex - 8);
      for (let j = startIdx; j <= matchedIndex; j++) {
        contextLines.push(transcript[j].text);
      }
    }

    // Clean up the text with DeepSeek.
    const cleanedText = await cleanupNoteText(
      matchedLine.text,
      beforeLine,
      afterLine,
      contextLines.join(" "),
      videoTitle,
    );

    // Format timestamp as MM:SS
    const minutes = Math.floor(safeTimestamp / 60);
    const seconds = safeTimestamp % 60;
    const formattedTimestamp = `${minutes}:${String(seconds).padStart(2, "0")}`;

    // Create timestamped URL (Bilibili seeks with ?t= or &t=)
    const urlSeparator = canonicalVideoBase.includes("?") ? "&" : "?";
    const timestampedUrl = `${canonicalVideoBase}${urlSeparator}t=${safeTimestamp}s`;

    // Create the note object
    const note = {
      id: `note_${Date.now()}`,
      videoId: videoId,
      videoTitle:
        typeof videoTitle === "string"
          ? videoTitle.slice(0, 500)
          : "Untitled Video",
      channelName:
        typeof channelName === "string" ? channelName.slice(0, 300) : "",
      timestamp: formattedTimestamp,
      timestampSeconds: safeTimestamp,
      timestampedUrl: timestampedUrl,
      text: cleanedText,
      rawText: matchedLine.text,
      createdAt: Date.now(),
    };

    // Save to storage
    await saveNoteToStorage(note);

    // Notify side panel to refresh notes list
    chrome.runtime.sendMessage({ action: "noteSaved", note }).catch(() => {});

    return { success: true, note };
  } catch (error) {
    console.error("[Bilibili Digest] Save note error:", error);
    return { success: false, error: error.message };
  }
}

/**
 * Cleans up transcript lines using DeepSeek.
 * Takes the target line plus buffer sentences (1 before, 1 after).
 * Uses JSON output to prevent any preambles from appearing.
 */
async function cleanupNoteText(
  targetText,
  beforeText,
  afterText,
  fullContext,
  videoTitle,
) {
  const settings = await getSettings();
  if (!settings.aiApiKey) {
    return [beforeText, targetText, afterText].filter(Boolean).join(" ");
  }

  try {
    debugLog("[Bilibili Digest] Requesting note cleanup");
    const variables = {
      videoTitle: videoTitle || "Unknown",
      fullContext,
      beforeText: beforeText || "(none)",
      targetText,
      afterText: afterText || "(none)",
    };
    const systemPrompt = await loadPromptSection(
      "note-cleanup.md",
      "System prompt",
      variables,
    );
    const userPrompt = await loadPromptSection(
      "note-cleanup.md",
      "User prompt",
      variables,
    );
    const { text: resultText } = await requestAiCompletion({
      maxTokens: 512,
      responseFormat: { type: "json_object" },
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
    });

    let result = resultText.trim() || targetText;

    // Parse the JSON response (tolerating trailing commas / fences).
    try {
      const parsed = parseLooseJson(result);
      if (typeof parsed.quote === "string" && parsed.quote.trim()) {
        return parsed.quote.trim().slice(0, 3000);
      }
    } catch (parseError) {
      console.warn(
        "[Bilibili Digest] JSON parse failed for note, stripping preambles:",
        parseError,
      );
      result = result.replace(
        /^(Here'?s?( the)?( cleaned)?( version)?:?\s*)/i,
        "",
      );
      result = result.replace(
        /^(The cleaned (quote|text|version)( is)?:?\s*)/i,
        "",
      );
      result = result.replace(/^(I will.*?:?\s*)/i, "");
      result = result.replace(/^(Cleaned:?\s*)/i, "");
      result = result.replace(/^["']|["']$/g, "");
    }

    return result.slice(0, 3000);
  } catch (e) {
    console.error("[Bilibili Digest] Cleanup error:", e);
  }

  // Return combined raw text if cleanup fails
  return [beforeText, targetText, afterText].filter(Boolean).join(" ");
}

/**
 * Saves a note to chrome.storage.local
 */
async function saveNoteToStorage(note) {
  const result = await chrome.storage.local.get("ytd_notes");
  const notes = result.ytd_notes || [];
  notes.unshift(note); // Add to beginning (newest first)

  // Keep only last 100 notes to prevent storage bloat
  if (notes.length > 100) {
    notes.splice(100);
  }

  await chrome.storage.local.set({ ytd_notes: notes });
}

/**
 * Gets notes from storage, optionally filtered by video ID
 */
async function handleGetNotes(videoId) {
  try {
    const result = await chrome.storage.local.get("ytd_notes");
    let notes = result.ytd_notes || [];

    if (videoId) {
      notes = notes.filter((n) => n.videoId === videoId);
    }

    return { success: true, notes };
  } catch (error) {
    return { success: false, error: error.message };
  }
}

/**
 * Deletes a note by ID
 */
async function handleDeleteNote(noteId) {
  try {
    const result = await chrome.storage.local.get("ytd_notes");
    let notes = result.ytd_notes || [];
    notes = notes.filter((n) => n.id !== noteId);
    await chrome.storage.local.set({ ytd_notes: notes });
    return { success: true };
  } catch (error) {
    return { success: false, error: error.message };
  }
}

async function handleExplainSelection(
  selectedText,
  transcriptContext,
  videoTitle,
) {
  try {
    const settings = await getSettings();
    if (!settings.aiApiKey) {
      return {
        success: false,
        error: "NO_AI_KEY",
        message: "DeepSeek API key not configured.",
      };
    }

    const variables = {
      videoTitle: videoTitle || "Unknown",
      selectedText,
      transcriptContext: transcriptContext || "None",
    };
    const systemPrompt = await loadPromptSection(
      "explain.md",
      "System prompt",
      variables,
    );
    const userPrompt = await loadPromptSection(
      "explain.md",
      "User prompt",
      variables,
    );

    debugLog("[Bilibili Digest] Requesting selection explanation");
    const { text: explanation } = await requestAiCompletion({
      maxTokens: 1024,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
    });

    return {
      success: true,
      explanation: explanation.trim(),
    };
  } catch (error) {
    console.error("Explain selection error:", error);
    return {
      success: false,
      error: error.message || "Failed to explain selection",
    };
  }
}

// ============================================================
// TRANSLATION — Translate transcript batches into Simplified Chinese
// ============================================================
// Uses a low temperature for consistent, natural translations.

/**
 * Shared base rules that every translation prompt includes.
 * These ensure translations sound natural rather than machine-translated.
 *
 * @param {string} targetLanguage - Must be 'zh'
 * @returns {Promise<string>} - The base translation rules
 */
const TRANSLATION_TARGETS = Object.freeze({
  zh: { langName: "Simplified Chinese", rulesSection: "Chinese rules" },
  en: { langName: "English", rulesSection: "English rules" },
});

function normalizeTranslationTarget(targetLanguage) {
  return targetLanguage === "en" || targetLanguage === "zh"
    ? targetLanguage
    : null;
}

async function getTranslationBaseRules(targetLanguage) {
  const target = normalizeTranslationTarget(targetLanguage);
  if (!target) {
    throw new Error(`Unsupported translation target: ${targetLanguage}`);
  }
  const { langName, rulesSection } = TRANSLATION_TARGETS[target];
  const langSpecific = await loadPromptSection("translation.md", rulesSection);
  return loadPromptSection("translation.md", "Shared base rules", {
    langName,
    langSpecific,
  });
}

function validateTranscriptBatchRequest(content) {
  const segments = content?.segments;
  if (!Array.isArray(segments) || segments.length < 1 || segments.length > 4) {
    throw new Error("Transcript translation requires 1 to 4 segments");
  }

  const seenIds = new Set();
  let totalCharacters = 0;
  const normalized = segments.map((segment) => {
    const id = typeof segment?.id === "string" ? segment.id.trim() : "";
    const text = typeof segment?.text === "string" ? segment.text.trim() : "";
    if (!/^[A-Za-z0-9:_-]{1,128}$/.test(id) || seenIds.has(id)) {
      throw new Error("Transcript translation segment IDs must be unique and stable");
    }
    if (!text || text.length > 4000) {
      throw new Error("Transcript translation segment text is invalid or too long");
    }
    seenIds.add(id);
    totalCharacters += text.length;
    return { id, text };
  });
  if (totalCharacters > 12000) {
    throw new Error("Transcript translation batch is too large");
  }
  return normalized;
}

function looksLikeTranslationForTarget(targetLanguage, text, sourceText) {
  if (targetLanguage === "zh") {
    const latinLetters = (sourceText.match(/[A-Za-z]/g) || []).length;
    if (latinLetters < 20) return true;
    return /[\u3400-\u9fff]/.test(text);
  }
  // English target: the source is Chinese, so the translation must be
  // predominantly Latin script rather than copied-through Chinese text.
  const cjk = (text.match(/[\u3400-\u9fff]/g) || []).length;
  const latin = (text.match(/[A-Za-z]/g) || []).length;
  return latin > 0 && cjk <= latin * 0.5;
}

/**
 * Aligns untrusted model output by exact stable ID. Missing, duplicated,
 * unknown, empty, or clearly non-Chinese values become explicit row errors.
 */
function normalizeTranslatedSegmentBatch(parsed, sourceSegments, targetLanguage = "zh") {
  const candidates = Array.isArray(parsed?.segments) ? parsed.segments : [];
  const sourceById = new Map(sourceSegments.map((segment) => [segment.id, segment]));
  const translatedById = new Map();

  candidates.forEach((candidate) => {
    if (
      typeof candidate?.id !== "string" ||
      typeof candidate?.text !== "string" ||
      !sourceById.has(candidate.id) ||
      translatedById.has(candidate.id)
    ) {
      return;
    }
    const text = candidate.text.trim();
    const source = sourceById.get(candidate.id);
    if (text && looksLikeTranslationForTarget(targetLanguage, text, source.text)) {
      translatedById.set(candidate.id, text);
    }
  });

  return {
    segments: sourceSegments.map((source) => ({
      id: source.id,
      text: translatedById.get(source.id) || "",
      error: translatedById.has(source.id)
        ? ""
        : "Missing or invalid translation",
    })),
  };
}

/**
 * Translates content using DeepSeek.
 * @param {Object} content - JSON object containing semantic transcript segments
 * @param {string} contentType - Must be 'transcriptBatch'
 * @param {string} targetLanguage - 'zh' for Simplified Chinese
 * @param {string} videoTitle - The video title (for context)
 * @returns {Object} - { success, translatedContent } or { success: false, error }
 */
async function handleTranslateContent(
  content,
  contentType,
  targetLanguage,
  videoTitle,
) {
  try {
    if (!normalizeTranslationTarget(targetLanguage)) {
      return {
        success: false,
        error: `Unsupported translation target: ${String(targetLanguage)}`,
      };
    }
    if (contentType !== "transcriptBatch") {
      return {
        success: false,
        error: `Unsupported translation content type: ${String(contentType)}`,
      };
    }

    const settings = await getSettings();
    if (!settings.aiApiKey) {
      return { success: false, error: "DeepSeek API key not configured" };
    }

    const sourceSegments = validateTranscriptBatchRequest(content);
    const { langName } = TRANSLATION_TARGETS[targetLanguage];
    const baseRules = await getTranslationBaseRules(targetLanguage);
    const systemPrompt = await loadPromptSection(
      "translation.md",
      "Transcript batch translation",
      {
        langName,
        videoTitle: videoTitle || "Unknown",
        baseRules,
      },
    );
    const userContent = JSON.stringify({ segments: sourceSegments });
    const translationOptions = {
      temperature: 0.2,
      maxTokens: 1536,
      responseFormat: { type: "json_object" },
    };
    let result = await callAiTranslation(
      systemPrompt,
      userContent,
      translationOptions,
    );

    // DeepSeek JSON mode can rarely return an empty content string. The prompt
    // already requires JSON, so retry once without response_format.
    if (!result.success && result.code === "EMPTY_AI_RESPONSE") {
      result = await callAiTranslation(systemPrompt, userContent, {
        temperature: translationOptions.temperature,
        maxTokens: translationOptions.maxTokens,
      });
    }
    if (!result.success) return result;

    const parsed = parseLooseJson(result.text);
    const aligned = normalizeTranslatedSegmentBatch(
      parsed,
      sourceSegments,
      targetLanguage,
    );
    if (!aligned.segments.some((segment) => segment.text)) {
      return {
        success: false,
        error: "Translation returned no valid segments",
      };
    }
    return { success: true, translatedContent: aligned };
  } catch (error) {
    console.error("[Bilibili Digest] Translation error:", error);
    return { success: false, error: error.message || "Translation failed" };
  }
}

/**
 * Makes a single DeepSeek call for translation.
 * Uses temperature 0.3 for consistent, predictable translations.
 *
 * @param {string} systemPrompt - The system-level instructions
 * @param {string} userContent - The user message (content to translate)
 * @returns {Object} - { success, text } or { success: false, error }
 */
async function callAiTranslation(
  systemPrompt,
  userContent,
  { temperature = 0.3, maxTokens = 8192, responseFormat } = {},
) {
  try {
    const { text } = await requestAiCompletion({
      temperature,
      maxTokens,
      responseFormat,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userContent },
      ],
    });

    return { success: true, text };
  } catch (error) {
    if (error.status === 429) {
      return {
        success: false,
        error: "Rate limited — try again in a moment",
        code: "RATE_LIMITED",
      };
    }
    return { success: false, error: error.message, code: error.code };
  }
}

// Pure validators are exposed for the repository's Node tests only.
globalThis.__YTD_TRANSLATION_TESTING__ = {
  requestAiCompletion,
  callAiTranslation,
  validateTranscriptBatchRequest,
  normalizeTranslatedSegmentBatch,
  handleTranslateContent,
  handleFetchTranscript,
  handleGetVideoInfo,
  md5,
  deriveMixinKey,
  signWbiWithKey,
  pickSubtitleTrack,
  cleanBilibiliSubtitleContent,
  normalizeBilibiliSubtitleBody,
  getTranslationBaseRules,
  looksLikeTranslationForTarget,
  validateAndFixTimestamps,
  addStructureTitles,
  handleApplyStructureTitles,
  getStructureTitleMode,
  normalizeAiUsage,
  normalizeChatRecord,
  buildChatCompletionMessages,
  handleChatWithVideo,
};

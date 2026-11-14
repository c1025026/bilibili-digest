/**
 * SIDE PANEL LOGIC
 *
 * Handles the UI for Bilibili Digest: video detection, transcript analysis,
 * rendering results, and export features.
 */

const DEBUG = false;
const debugLog = (...args) => {
  if (DEBUG) console.log(...args);
};

// ============================================================
// STATE
// ============================================================

let currentVideoId = null;
let currentVideoUrl = null;
let currentBvid = null;
let currentPart = 1;
let currentAnalysis = null;
let currentTranscript = null;
let currentTranscriptText = null; // Plain text (for display/export)
let currentTranscriptTimestamped = null; // With timestamps for AI analysis
let currentTranscriptLanguage = null;
let currentTranscriptSource = null; // "bilibili" | "deepseek-asr"
let currentVideoTitle = "";
let currentChannelName = "";
let currentVideoDescription = "";
let currentVideoDuration = 0;
let isAnalysisLoading = false; // Track if analysis is in progress
let analysisGeneration = 0; // Invalidates analysis responses superseded by regeneration
let bilibiliTabId = null; // Store the Bilibili tab ID for reliable messaging
let errorAction = null;
let errorSecondaryAction = null;
let asrEnabled = true;
let activeAsrJobId = null;
let asrUiGeneration = 0;
let asrPricing = null;
let mindMapAllExpanded = false; // "全部展开/收起" state for the Mind Map tab
let mindMapThreeLevelsEnabled = false; // "三层/两层" state for the Mind Map tab
let mindMapInterval = null; // Polling handle for current-chapter highlighting
let structureTitleMode = "auto"; // "auto" | "yes" | "no" - sidebar preference
let currentChatMessages = [];
let isChatLoading = false;
let chatGateDismissed = false;
let chatGateError = "";
let chatRequestError = "";
let chatRequestGeneration = 0;

// --- Translation state ---
// The public transcript control intentionally supports only the original
// subtitles, Chinese, and an aligned source + Chinese view.
let currentTranscriptMode = "original";
let translationGeneration = 0; // Invalidates responses from older UI modes/videos.
let translationWorkCount = 0;
let transcriptScrollObserver = null;
// Stable keys include the video, source mode, language, and semantic segment ID.
let transcriptParagraphCache = new Map();
const TRANSLATION_MESSAGE_TIMEOUT_MS = 130_000;

/**
 * Prevent a stopped service worker or dead message channel from leaving the
 * transcript queue stuck forever. The underlying Chrome message cannot be
 * cancelled, so settled guards deliberately ignore any late response.
 */
function sendTranslationMessage(message) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timeoutId;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutId);
      callback(value);
    };

    timeoutId = setTimeout(() => {
      finish(
        reject,
        new Error(
          "Translation request timed out after 130 seconds. Please Retry.",
        ),
      );
    }, TRANSLATION_MESSAGE_TIMEOUT_MS);

    let messagePromise;
    try {
      messagePromise = chrome.runtime.sendMessage(message);
    } catch (error) {
      finish(reject, error);
      return;
    }

    Promise.resolve(messagePromise).then(
      (result) => finish(resolve, result),
      (error) => finish(reject, error),
    );
  });
}

// --- Auto-scroll state (follow video playback in transcript) ---
let autoScrollEnabled = true; // True = scroll transcript to follow video playback
let autoScrollInterval = null; // setInterval ID for polling video time
let lastAutoScrollTime = 0; // Timestamp of last programmatic scroll (ignores scroll events within 1s)

// ============================================================
// TRANSCRIPT GROUPING
// ============================================================

const TRANSCRIPT_SEGMENT_LIMITS = Object.freeze({
  minChars: 60,
  idealChars: 180,
  maxChars: 320,
  maxSeconds: 20,
});

function normalizeCaptionText(text) {
  return String(text || "")
    .replace(/\s+/g, " ")
    .replace(/([\u3400-\u9fff])\s+([\u3400-\u9fff])/g, "$1$2")
    .replace(/([，。；：！？])\s+(?=[\u3400-\u9fff])/g, "$1")
    .replace(/\s+([,.;:!?，。；：！？])/g, "$1")
    .trim();
}

/**
 * Splits a single oversized thought at the strongest nearby punctuation.
 * Word boundaries are the final safety valve for captions with no punctuation.
 */
function splitOversizedThought(text, maxChars) {
  const parts = [];
  let rest = normalizeCaptionText(text);

  while (rest.length > maxChars) {
    const windowText = rest.slice(0, maxChars + 1);
    const lowerBound = Math.floor(maxChars * 0.55);
    let cut = -1;

    for (const pattern of [/[;:；：]\s*/g, /[,，]\s*/g, /\s/g]) {
      pattern.lastIndex = 0;
      let match;
      while ((match = pattern.exec(windowText))) {
        if (match.index >= lowerBound) cut = match.index + match[0].length;
      }
      if (cut > 0) break;
    }

    if (cut <= 0) cut = maxChars;
    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }

  if (rest) parts.push(rest);
  return parts;
}

/**
 * Reconstructs complete sentences across raw caption boundaries. Each segment
 * keeps the timestamp of the first caption that contributed text. Character
 * and time limits prevent a malformed subtitle entry from becoming one giant
 * row while punctuation remains the preferred boundary.
 */
function groupTranscriptEntries(entries, limits = TRANSCRIPT_SEGMENT_LIMITS) {
  if (!Array.isArray(entries) || entries.length === 0) return [];

  const pieces = [];
  entries.forEach((entry, entryIndex) => {
    const text = normalizeCaptionText(entry?.text);
    if (!text) return;
    const start = Number.isFinite(Number(entry.start)) ? Number(entry.start) : 0;
    const duration = Math.max(0, Number(entry.duration) || 0);
    const sentenceParts =
      text.match(/[^.!?;:,。！？；：，]+(?:[.!?;:,。！？；：，]+["')\]”’）】」』]*|$)/g) ||
      [text];
    let consumedChars = 0;

    sentenceParts.forEach((sentencePart) => {
      const cleanPart = normalizeCaptionText(sentencePart);
      if (!cleanPart) return;
      const oversizedParts = splitOversizedThought(cleanPart, limits.maxChars);
      oversizedParts.forEach((part, partIndex) => {
        const ratio = text.length ? Math.min(1, consumedChars / text.length) : 0;
        pieces.push({
          text: part,
          start: start + duration * ratio,
          semanticEnd:
            /[.!?。！？]["')\]”’）】」』]*$/.test(part) ||
            oversizedParts.length > 1,
          clauseEnd: /[;:,；：，]["')\]”’）】」』]*$/.test(part),
          sourceOrder: `${entryIndex}:${partIndex}`,
        });
        consumedChars += part.length + 1;
      });
    });
  });

  const grouped = [];
  let current = null;

  const flush = () => {
    if (!current || !current.text.trim()) return;
    const index = grouped.length;
    const text = normalizeCaptionText(current.text);
    grouped.push({
      id: `segment-${index}-${Math.round(current.start * 1000)}`,
      start: current.start,
      text,
      texts: [text],
    });
    current = null;
  };

  pieces.forEach((piece) => {
    if (!current) current = { start: piece.start, text: "" };
    current.text = normalizeCaptionText(`${current.text} ${piece.text}`);
    const elapsed = Math.max(0, piece.start - current.start);
    const comfortablySized = current.text.length >= limits.minChars;
    const reachedIdeal = current.text.length >= limits.idealChars;
    const atNaturalBoundary =
      piece.semanticEnd ||
      (piece.clauseEnd &&
        (reachedIdeal ||
          current.text.length >= limits.maxChars ||
          elapsed >= limits.maxSeconds));
    const reachedGuardrail =
      atNaturalBoundary &&
      (current.text.length >= limits.maxChars || elapsed >= limits.maxSeconds);
    const reachedHardGuardrail =
      current.text.length >= Math.round(limits.maxChars * 1.2) ||
      elapsed >= limits.maxSeconds + 5;

    if (
      (atNaturalBoundary && (comfortablySized || elapsed >= 8)) ||
      (atNaturalBoundary && reachedIdeal) ||
      reachedGuardrail ||
      reachedHardGuardrail
    ) {
      flush();
    }
  });
  flush();

  return grouped;
}

// ============================================================
// INITIALIZATION
// ============================================================

document.addEventListener("DOMContentLoaded", async () => {
  setupEventListeners();
  await evictOldCacheEntries(20);

  const configStatus = await chrome.runtime.sendMessage({
    action: "checkConfig",
  });

  if (!configStatus.hasAiKey) {
    showConfigError(configStatus);
    return;
  }

  asrEnabled = configStatus.asrEnabled !== false;
  await checkCurrentTab();
});

// Listen for messages from the Digest button on the Bilibili page
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.action === "startDigestFromButton") {
    // Load the digest for the current video. Served from cache when we've
    // seen this video before (no API calls); fetched fresh otherwise.
    // (This used to force-clear the cache on every click, which silently
    // burned a transcript credit + analysis tokens per click.)
    checkCurrentTab();
    sendResponse({ success: true });
  }
  if (message.action === "transcriptProgress") {
    // Background is telling us the transcript fetch status changed
    updateLoading(message.title, message.subtitle);
    sendResponse({ success: true });
  }
  if (message.action === "asrProgress") {
    if (message.jobId === currentVideoId && message.state) {
      updateAsrLoading(message.state);
    }
    sendResponse({ success: true });
  }
  if (message.action === "asrCompleted") {
    if (message.videoId === currentVideoId) {
      activeAsrJobId = null;
      finishAudioTranscriptionView();
    }
    sendResponse({ success: true });
  }
  if (message.action === "noteSaved") {
    // Refresh notes list when a new note is saved
    const filterAll = document
      .getElementById("notesFilterAll")
      ?.classList.contains("active");
    loadNotes(filterAll ? null : currentVideoId);
    sendResponse({ success: true });
  }
  return false;
});

// ============================================================
// FOLLOW THE ACTIVE TAB
// ============================================================
// The panel watches which tab is in front of it and reacts:
//   - Front tab is NOT a Bilibili video -> the panel closes itself (window.close()).
//     We do this OURSELVES rather than relying only on the background
//     script's per-tab enable/disable, because Chrome doesn't reliably
//     apply per-tab panel state to tabs spawned in unusual ways (e.g. a
//     link opened from another app) — which let the panel linger on
//     non-Bilibili pages.
//   - Front tab IS a Bilibili video but a DIFFERENT video -> the panel closes
//     itself (window.close()). The digest (and any lazy overview generation)
//     only starts when the user explicitly opens the panel on that video, so
//     switching videos can never silently follow, render a cached overview,
//     or let the previous video's in-flight results leak into the new one.
//   - Front tab is the SAME video -> refresh when results aren't showing
//     (e.g. the page was reloaded); startDigest() caches per video.
//
// Everything is scoped to the window this panel lives in: tab switches in
// OTHER browser windows must not close this panel or hijack its content.

let navigationRefreshTimer = null;
let panelWindowId = null;
chrome.windows.getCurrent().then((w) => {
  panelWindowId = w.id;
});

function scheduleDigestRefresh() {
  // Small delay lets Bilibili finish rendering the new video's title and
  // description before we read them. Also collapses rapid-fire URL events
  // into a single refresh.
  clearTimeout(navigationRefreshTimer);
  navigationRefreshTimer = setTimeout(() => {
    checkCurrentTab();
  }, 600);
}

function panelIsShowingResults() {
  const results = document.getElementById("resultsState");
  return results && results.style.display !== "none";
}

/**
 * Reacts to the URL now in front of the panel: close on non-Bilibili,
 * close when a different video is in front, refresh the same video on demand.
 */
function handleFrontTabUrl(url) {
  if (!YTD_SETTINGS.isBilibiliVideoUrl(url)) {
    // Panel is a Bilibili-only tool - remove itself from non-video tabs.
    window.close();
    return;
  }

  const video = extractBilibiliVideo(url);
  const newVideoId = video ? YTD_SETTINGS.videoKey(video.bvid, video.p) : null;
  // Switching to a different video closes the panel instead of following it:
  // the digest and any lazy overview generation only run when the user
  // explicitly opens the panel on that video.
  if (newVideoId !== currentVideoId) {
    window.close();
    return;
  }
  // Same video: refresh when we're not currently showing results (e.g. the
  // page was reloaded or the user navigated back into it).
  if (!panelIsShowingResults()) {
    scheduleDigestRefresh();
  }
}

// Fires when a tab's URL changes — including Bilibili's in-page navigation.
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (!changeInfo.url || !tab.active) return;
  if (panelWindowId !== null && tab.windowId !== panelWindowId) return;
  handleFrontTabUrl(changeInfo.url);
});

// Fires when a different tab comes to the front — switching tabs, or a new
// tab being opened (including ones opened by clicking links in other apps).
chrome.tabs.onActivated.addListener(async ({ tabId, windowId }) => {
  if (panelWindowId !== null && windowId !== panelWindowId) return;
  try {
    const tab = await chrome.tabs.get(tabId);
    // Brand-new tabs may not have committed their URL yet — fall back to
    // the pending one so we judge where the tab is actually going.
    handleFrontTabUrl(tab.url || tab.pendingUrl || "");
  } catch (e) {
    // Tab closed before we could read it — nothing to do.
  }
});

function setupEventListeners() {
  // Tab switching
  document.querySelectorAll(".tab").forEach((tab) => {
    tab.addEventListener("click", () => switchTab(tab.dataset.tab));
  });

  // Error retry
  document.getElementById("errorBtn").addEventListener("click", () => {
    if (errorAction) {
      errorAction();
      return;
    }
    if (currentVideoId) {
      startDigest(currentVideoId, currentVideoUrl, currentBvid, currentPart);
    }
  });
  document
    .getElementById("errorSecondaryBtn")
    ?.addEventListener("click", () => {
      if (errorSecondaryAction) errorSecondaryAction();
    });
  document
    .getElementById("cancelAsrBtn")
    ?.addEventListener("click", cancelAsrFromPanel);

  document
    .getElementById("regenerateBtn")
    ?.addEventListener("click", regenerateDigest);

  document.getElementById("settingsBtn")?.addEventListener("click", () => {
    chrome.runtime.sendMessage({ action: "openOptions" });
  });

  // Transcript actions
  document
    .getElementById("copyTranscriptBtn")
    ?.addEventListener("click", copyTranscript);
  document
    .getElementById("exportTranscriptBtn")
    ?.addEventListener("click", exportTranscript);
  document.querySelectorAll(".transcript-mode-btn").forEach((button) => {
    button.addEventListener("click", () => {
      handleTranscriptModeChange(button.dataset.transcriptMode);
    });
  });

  // Follow playback button — re-enables auto-scroll after user scrolled away
  document
    .getElementById("followPlaybackBtn")
    ?.addEventListener("click", () => {
      autoScrollEnabled = true;
      document.getElementById("followPlaybackBtn").style.display = "none";
      // Jump straight back to the line currently being spoken. We scroll
      // directly (not via playbackTrackingTick) because the tick skips
      // entries that are already highlighted — and the current line almost
      // always IS highlighted, which made this button appear to do nothing.
      if (!scrollToActiveEntry()) {
        playbackTrackingTick(); // No highlight yet — let a tick establish one
      }
    });

  // Mind Map expand/collapse all
  document
    .getElementById("mindmapToggleAllBtn")
    ?.addEventListener("click", toggleMindMapAll);

  // Mind Map two-level / three-level depth toggle
  document
    .getElementById("mindmapDepthBtn")
    ?.addEventListener("click", toggleMindMapDepth);

  // Structure-title mode (auto / yes / no)
  document
    .getElementById("structureTitleMode")
    ?.addEventListener("change", handleStructureTitleModeChange);

  // Notes filter buttons
  document.getElementById("notesFilterThis")?.addEventListener("click", () => {
    setNotesFilter(false);
    loadNotes(currentVideoId);
  });
  document.getElementById("notesFilterAll")?.addEventListener("click", () => {
    setNotesFilter(true);
    loadNotes(null); // Load all notes
  });

  document
    .getElementById("chatForm")
    ?.addEventListener("submit", sendChatMessage);
  document.getElementById("chatInput")?.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      document.getElementById("chatForm")?.requestSubmit();
    }
  });
  document.getElementById("chatInput")?.addEventListener("input", () => {
    chatRequestError = "";
    updateChatAvailability();
  });
  document
    .getElementById("clearChatBtn")
    ?.addEventListener("click", clearChatHistory);
  document
    .getElementById("chatGenerateAnalysisBtn")
    ?.addEventListener("click", generateAnalysisForChat);
  document
    .getElementById("chatDismissGateBtn")
    ?.addEventListener("click", dismissChatAnalysisGate);
}

function setNotesFilter(showAll) {
  const thisVideoButton = document.getElementById("notesFilterThis");
  const allNotesButton = document.getElementById("notesFilterAll");
  thisVideoButton?.classList.toggle("active", !showAll);
  thisVideoButton?.setAttribute("aria-pressed", String(!showAll));
  allNotesButton?.classList.toggle("active", showAll);
  allNotesButton?.setAttribute("aria-pressed", String(showAll));
}

/**
 * Loads the structure-title mode for one video. The mode is stored per video;
 * videos without an entry fall back to the legacy global value, then "auto".
 *
 * @param {string} videoId - Per-part video identity
 */
async function loadStructureTitleMode(videoId) {
  try {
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
  } catch (error) {
    console.error("[Bilibili Digest Panel] Could not load structure title mode:", error);
    return "auto";
  }
}

/**
 * True when the current analysis needs a (small) on-demand rename call for the
 * given mode: "yes" whenever any chapter lacks a structureTitle, "auto" only
 * when no chapter carries one (titles from a previous run are reused).
 */
function needsStructureTitleRename(chapters, mode) {
  if (mode === "no") return false;
  const hasMissing = chapters.some(
    (chapter) => !(chapter?.structureTitle || "").trim(),
  );
  if (mode === "yes") return hasMissing;
  // "auto": only re-run when no chapter carries a structureTitle yet, so
  // titles from a previous run are reused instead of paying for another call.
  return chapters.every(
    (chapter) => !(chapter?.structureTitle || "").trim(),
  );
}

/**
 * Persists the structure-title mode and applies it to the current video
 * immediately: "no" only re-renders (overview titles), while "yes"/"auto"
 * run a small on-demand rename over the finalized chapters when needed -
 * never a full regeneration.
 */
async function handleStructureTitleModeChange(event) {
  const nextMode = YTD_SETTINGS.normalizeStructureTitleMode(
    event?.target?.value,
  );
  structureTitleMode = nextMode;

  if (!currentVideoId) return; // No active video context yet.

  try {
    const stored = await chrome.storage.local.get(
      YTD_SETTINGS.STRUCTURE_TITLE_MODES_KEY,
    );
    const modes = stored[YTD_SETTINGS.STRUCTURE_TITLE_MODES_KEY];
    const modeMap =
      modes && typeof modes === "object" ? { ...modes } : {};
    modeMap[currentVideoId] = nextMode;
    await chrome.storage.local.set({
      [YTD_SETTINGS.STRUCTURE_TITLE_MODES_KEY]: modeMap,
    });
  } catch (error) {
    console.error("[Bilibili Digest Panel] Could not save structure title mode:", error);
  }

  const chapters = currentAnalysis?.chapters;
  if (!Array.isArray(chapters) || chapters.length === 0) {
    return; // No analysis yet - the mode applies when analysis is generated.
  }

  if (!needsStructureTitleRename(chapters, nextMode)) {
    renderMindMap(currentAnalysis);
    return;
  }

  const mindmapList = document.getElementById("mindmapList");
  if (mindmapList) {
    mindmapList.innerHTML =
      '<li class="mindmap-empty">正在生成结构标题…</li>';
  }

  try {
    const result = await chrome.runtime.sendMessage({
      action: "applyStructureTitles",
      chapters,
      videoTitle: currentVideoTitle,
      mode: nextMode,
    });
    if (result?.success && Array.isArray(result.chapters)) {
      currentAnalysis = { ...currentAnalysis, chapters: result.chapters };
      await saveToCache(currentVideoId);
    }
  } catch (error) {
    console.error("[Bilibili Digest Panel] Structure-title rename failed:", error);
  }

  renderMindMap(currentAnalysis);
}

// ============================================================
// VIDEO DETECTION
// ============================================================

async function checkCurrentTab() {
  try {
    // Try multiple strategies to find the Bilibili video tab
    let tab = null;

    // Strategy 1: Active tab in last focused window
    let tabs = await chrome.tabs.query({
      active: true,
      lastFocusedWindow: true,
    });
    if (tabs[0]?.url && YTD_SETTINGS.isBilibiliVideoUrl(tabs[0].url)) {
      tab = tabs[0];
    }

    // Strategy 2: Any active Bilibili video tab
    if (!tab) {
      tabs = await chrome.tabs.query({
        url: "https://www.bilibili.com/video/*",
        active: true,
      });
      if (tabs[0]) tab = tabs[0];
    }

    // Strategy 3: Any Bilibili video tab (last resort)
    if (!tab) {
      tabs = await chrome.tabs.query({
        url: "https://www.bilibili.com/video/*",
      });
      if (tabs[0]) tab = tabs[0];
    }

    debugLog("[Bilibili Digest Panel] Found tab:", tab?.id, tab?.url);

    if (!tab?.url) {
      showState("welcome");
      return;
    }

    // Store the tab ID for reliable messaging later
    bilibiliTabId = tab.id;

    const video = extractBilibiliVideo(tab.url);
    const videoId = video ? YTD_SETTINGS.videoKey(video.bvid, video.p) : null;

    if (videoId) {
      currentVideoUrl = tab.url;
      currentBvid = video.bvid;
      currentPart = video.p;

      try {
        // Get metadata from the background via Bilibili's official view API.
        const result = await chrome.runtime.sendMessage({
          action: "getVideoInfo",
          bvid: video.bvid,
          p: video.p,
        });
        debugLog("[Bilibili Digest Panel] getVideoInfo result:", result);
        if (result.success) {
          currentVideoTitle = result.title || "";
          currentChannelName = result.channelName || "";
          currentVideoDescription = result.description || "";
          currentVideoDuration = result.duration || 0;
        }
      } catch (e) {
        console.error("[Bilibili Digest Panel] getVideoInfo error:", e);
        currentVideoTitle = "";
        currentChannelName = "";
        currentVideoDescription = "";
        currentVideoDuration = 0;
      }

      startDigest(videoId, tab.url, video.bvid, video.p);
    } else {
      showState("welcome");
    }
  } catch (error) {
    console.error("Tab check error:", error);
    showState("welcome");
  }
}

function extractBilibiliVideo(url) {
  try {
    const urlObj = new URL(url);
    if (urlObj.hostname !== "www.bilibili.com") return null;
    const match = urlObj.pathname.match(/\/video\/(BV[0-9A-Za-z]+)/);
    if (!match) return null;
    return {
      bvid: match[1],
      p: YTD_SETTINGS.extractPart(url),
    };
  } catch {
    return null;
  }
}

// ============================================================
// DIGEST PIPELINE
// ============================================================

async function startDigest(videoId, videoUrl, bvid, p) {
  currentBvid = bvid || currentBvid;
  currentPart = Number(p) || currentPart;

  // Check if we already have this video loaded in memory
  if (videoId === currentVideoId && currentAnalysis) {
    showState("results");
    void loadChatForVideo(videoId);
    updateChatAvailability();
    return;
  }

  // Claim this video as the current one up front. Every async continuation
  // below re-checks that it is still current before touching shared state,
  // so a newer startDigest (a video switch) can never be clobbered by the
  // stale one that was already in flight.
  const previousVideoId = currentVideoId;
  currentVideoId = videoId;
  currentVideoUrl = videoUrl;

  // Every video change invalidates observer work, in-flight translations,
  // and in-flight analysis responses from the previous video.
  if (previousVideoId !== videoId) {
    currentAnalysis = null;
    translationGeneration += 1;
    analysisGeneration += 1;
    asrUiGeneration += 1;
    chatRequestGeneration += 1;
    isChatLoading = false;
    currentChatMessages = [];
    chatGateDismissed = false;
    chatGateError = "";
    chatRequestError = "";
    activeAsrJobId = null;
    if (transcriptScrollObserver) transcriptScrollObserver.disconnect();
    transcriptScrollObserver = null;
    document.getElementById("chatInput").value = "";
    renderChatMessages();
    updateChatAvailability();
  }

  // Load this video's structure-title mode before any mind-map render, so the
  // toggle follows the video instead of a global setting.
  structureTitleMode = await loadStructureTitleMode(videoId);
  if (currentVideoId !== videoId) return; // A newer video claimed the panel.
  const modeSelect = document.getElementById("structureTitleMode");
  if (modeSelect) modeSelect.value = structureTitleMode;

  // Check cache for this video
  const cached = await loadFromCache(videoId);
  if (currentVideoId !== videoId) return; // A newer video claimed the panel.
  if (cached) {
    debugLog("Loading from cache:", videoId);
    currentAnalysis = cached.analysis || null;
    currentTranscript = cached.transcript;
    currentTranscriptText = cached.transcriptText;
    currentTranscriptTimestamped = cached.transcriptTimestamped;
    currentTranscriptLanguage = cached.transcriptLanguage || null;
    currentTranscriptSource = cached.transcriptSource || "bilibili";
    if (!currentVideoTitle && cached.videoTitle) {
      currentVideoTitle = cached.videoTitle;
    }
    if (!currentChannelName && cached.channelName) {
      currentChannelName = cached.channelName;
    }
    if (!currentVideoDescription && cached.videoDescription) {
      currentVideoDescription = cached.videoDescription;
    }
    if (!currentVideoDuration && cached.videoDuration) {
      currentVideoDuration = cached.videoDuration;
    }
    isAnalysisLoading = false;

    // Restore semantic-segment translations from persistent storage.
    if (cached.paragraphCache) {
      for (const [key, value] of Object.entries(cached.paragraphCache)) {
        transcriptParagraphCache.set(key, value);
      }
    }

    if (currentVideoTitle || currentChannelName) {
      const videoInfo = document.getElementById("videoInfo");
      document.getElementById("videoTitle").textContent = currentVideoTitle;
      document.getElementById("videoChannel").textContent = currentChannelName;
      videoInfo.style.display = "block";
    }

    // Always render transcript first
    renderTranscript();

    // Render analysis if we have it cached
    if (currentAnalysis) {
      renderAnalysisResults(currentAnalysis);
      renderMindMap(currentAnalysis);
      highlightMomentsOnPage(currentAnalysis.keyMoments);
    }

    showState("results");
    document.getElementById("tabsNav").style.display = "flex";

    // Load notes for this video
    loadNotes(videoId);
    await loadChatForVideo(videoId);

    // Setup explain feature
    setupExplainFeature();
    if (currentTranscriptMode !== "original") translateTranscript();
    return;
  }

  currentAnalysis = null;
  currentTranscript = null;
  currentTranscriptText = null;
  currentTranscriptTimestamped = null;
  currentTranscriptLanguage = null;
  currentTranscriptSource = null;
  isAnalysisLoading = false;

  if (currentVideoTitle || currentChannelName) {
    const videoInfo = document.getElementById("videoInfo");
    document.getElementById("videoTitle").textContent = currentVideoTitle;
    document.getElementById("videoChannel").textContent = currentChannelName;
    videoInfo.style.display = "block";
  }

  showState("loading");
  updateLoading("正在获取字幕", "");

  const transcriptResult = await chrome.runtime.sendMessage({
    action: "fetchTranscript",
    bvid: bvid,
    p: p,
  });

  if (currentVideoId !== videoId) return; // A newer video claimed the panel.

  if (!transcriptResult.success) {
    if (
      transcriptResult.error === "NO_TRANSCRIPT" ||
      transcriptResult.error === "EMPTY_TRANSCRIPT"
    ) {
      await handleMissingTranscript(videoId, bvid, p);
      return;
    }
    showError("无法获取字幕", transcriptResult.message || transcriptResult.error);
    return;
  }

  currentTranscript = transcriptResult.transcript;
  currentTranscriptText = transcriptResult.transcriptText;
  currentTranscriptTimestamped = transcriptResult.transcriptTextTimestamped;
  currentTranscriptLanguage = transcriptResult.language || null;
  currentTranscriptSource = "bilibili";

  // Fall back to metadata returned with the transcript when the earlier
  // getVideoInfo round-trip failed (e.g. transient network issue).
  if (!currentVideoTitle && transcriptResult.videoTitle) {
    currentVideoTitle = transcriptResult.videoTitle;
  }
  if (!currentChannelName && transcriptResult.channelName) {
    currentChannelName = transcriptResult.channelName;
  }
  if (!currentVideoDescription && transcriptResult.videoDescription) {
    currentVideoDescription = transcriptResult.videoDescription;
  }
  if (!currentVideoDuration && transcriptResult.videoDuration) {
    currentVideoDuration = transcriptResult.videoDuration;
  }
  if (currentVideoTitle || currentChannelName) {
    const videoInfo = document.getElementById("videoInfo");
    document.getElementById("videoTitle").textContent = currentVideoTitle;
    document.getElementById("videoChannel").textContent = currentChannelName;
    videoInfo.style.display = "block";
  }

  // Render transcript immediately (no LLM needed)
  renderTranscript();
  showState("results");
  document.getElementById("tabsNav").style.display = "flex";

  // Load notes for this video
  loadNotes(videoId);
  await loadChatForVideo(videoId);

  // Setup explain feature for text selection
  setupExplainFeature();
  if (currentTranscriptMode !== "original") translateTranscript();

  // Save transcript to cache (without analysis). Re-check the video first: a
  // stale startDigest must never write another video's data under this key.
  if (currentVideoId === videoId) {
    await saveToCache(videoId);
  }

  // DON'T run LLM analysis automatically - wait for user to click Overview tab
  // This saves tokens when user just wants to see the transcript
}

function formatAsrDuration(seconds) {
  const value = Math.max(0, Math.floor(Number(seconds) || 0));
  const hours = Math.floor(value / 3600);
  const minutes = Math.floor((value % 3600) / 60);
  const remainingSeconds = value % 60;
  if (hours) {
    return `${hours}:${String(minutes).padStart(2, "0")}:${String(
      remainingSeconds,
    ).padStart(2, "0")}`;
  }
  return `${minutes}:${String(remainingSeconds).padStart(2, "0")}`;
}

async function getAudioTranscriptionState(videoId) {
  const key = `asr_${videoId}`;
  const stored = await chrome.storage.local.get(key);
  return stored[key] || null;
}

function showAsrPrompt(previousState = null, note = "") {
  showState("error");
  document.getElementById("errorTitle").textContent = previousState?.error
    ? "语音识别上次中断"
    : "这个视频没有内置字幕";

  if (!asrEnabled) {
    document.getElementById("errorMessage").textContent =
      "语音识别字幕已在设置中关闭。你仍可打开设置启用它，或换一个带字幕的视频。";
    document.getElementById("errorBtn").textContent = "打开设置";
    errorAction = () => chrome.runtime.sendMessage({ action: "openOptions" });
    errorSecondaryAction = () => showState("welcome");
    const secondary = document.getElementById("errorSecondaryBtn");
    secondary.textContent = "取消";
    secondary.style.display = "inline-block";
    return;
  }

  const estimate = YTD_ASR.estimate(currentVideoDuration, asrPricing);
  const durationLine = estimate.durationSeconds
    ? `约 ${formatAsrDuration(estimate.durationSeconds)} · ${estimate.requestCount} 个分片 · 预估 ¥${estimate.listCostCny.toFixed(2)}（限时 ¥${estimate.limitedCostCny.toFixed(2)}）`
    : `按 ${YTD_ASR.CHUNK_SECONDS} 秒自动分片，费用按音频时长计算。`;
  const priorLine = previousState?.completedCount
    ? `已有 ${previousState.completedCount} 个分片，将从断点继续。`
    : "";
  const errorLine = previousState?.error
    ? `上次错误：${String(previousState.error).slice(0, 160)}`
    : note;
  const requestWaves = Math.ceil(
    estimate.requestCount / YTD_ASR.MAX_CONCURRENT_REQUESTS,
  );
  const minimumMinutes = Math.max(1, Math.round((requestWaves * 3) / 60));
  const maximumMinutes = Math.max(
    minimumMinutes + 1,
    Math.ceil((requestWaves * 15) / 60),
  );
  const durationHint = estimate.durationSeconds
    ? `粗略耗时 ${minimumMinutes}–${maximumMinutes} 分钟，受网络和 API 队列影响。`
    : "";

  document.getElementById("errorMessage").textContent = [
    "可用 DeepSeek 识别音频并生成带时间戳的字幕。",
    durationLine,
    `ASR 按音频时长计费，摘要另计 token。${durationHint}`,
    priorLine,
    errorLine,
  ]
    .filter(Boolean)
    .join("\n\n");
  document.getElementById("errorBtn").textContent = previousState?.completedCount
    ? "继续语音识别"
    : "开始语音识别";
  errorAction = () =>
    runAudioTranscription(Boolean(previousState?.completedCount));
  errorSecondaryAction = () => showState("welcome");
  const secondary = document.getElementById("errorSecondaryBtn");
  secondary.textContent = "不用了";
  secondary.style.display = "inline-block";
}

async function handleMissingTranscript(videoId, bvid, p) {
  if (!currentVideoDuration) {
    try {
      const info = await chrome.runtime.sendMessage({
        action: "getVideoInfo",
        bvid,
        p,
      });
      if (info?.success) {
        currentVideoDuration = info.duration || currentVideoDuration;
        currentVideoTitle = info.title || currentVideoTitle;
        currentChannelName = info.channelName || currentChannelName;
        currentVideoDescription =
          info.description || currentVideoDescription;
      }
    } catch (_error) {
      // The background ASR start path will retry the metadata request.
    }
  }
  if (currentVideoId !== videoId) return;

  const previous = await getAudioTranscriptionState(videoId);
  if (currentVideoId !== videoId) return;
  if (previous?.transcriptReady || previous?.status === "completed") {
    const cached = await loadFromCache(videoId);
    if (cached?.transcript?.length) {
      await startDigest(videoId, currentVideoUrl, bvid, p);
      return;
    }
    await chrome.storage.local.remove(`asr_${videoId}`);
  }

  if (previous?.status === "running") {
    await runAudioTranscription(true);
    return;
  }
  updateLoading("正在检查语音识别价格", "正在读取 DeepSeek 官方价格…");
  try {
    asrPricing = await chrome.runtime.sendMessage({
      action: "getAsrPricing",
    });
  } catch (_error) {
    asrPricing = null;
  }
  if (currentVideoId !== videoId) return;
  showAsrPrompt(previous);
}

function updateAsrLoading(state) {
  const completed = Number(state?.completedCount) || 0;
  const total = Math.max(completed, Number(state?.totalChunks) || 0);
  let message = state?.detail || "正在准备视频音频…";
  if (state?.stage === "metadata") {
    message = "正在读取视频信息…";
  } else if (state?.stage === "audio-source") {
    message = "正在获取视频音频…";
  } else if (state?.stage === "starting") {
    message = "正在启动音频处理器…";
  } else if (state?.stage === "downloading") {
    message = "正在下载并拆分视频音频…";
  } else if (state?.stage === "recognizing") {
    message = `已完成 ${completed}${total ? ` / ${total}` : ""} 个音频分片`;
  } else if (state?.stage === "finalizing") {
    message = "正在整理时间戳并保存字幕…";
  }
  updateLoading("正在语音识别字幕", message);
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function withPanelTimeout(promise, timeoutMs, message) {
  return new Promise((resolve, reject) => {
    const timeoutId = setTimeout(() => reject(new Error(message)), timeoutMs);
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

async function runAudioTranscription(resume) {
  if (!currentVideoId || !currentBvid) return;
  const videoId = currentVideoId;
  const bvid = currentBvid;
  const p = currentPart;
  const generation = ++asrUiGeneration;
  activeAsrJobId = videoId;
  showState("loading");
  updateLoading(
    "正在语音识别字幕",
    resume ? "正在恢复已保存的识别进度…" : "正在准备视频音频…",
  );

  let startResult;
  try {
    startResult = await withPanelTimeout(
      chrome.runtime.sendMessage({
        action: "startAudioTranscription",
        bvid,
        p,
      }),
      55_000,
      "准备音频超过 55 秒，任务已中止。请刷新 B 站页面和扩展后重试。",
    );
  } catch (error) {
    startResult = {
      success: false,
      error: "ASR_START_TIMEOUT",
      message: error.message || String(error),
    };
    chrome.runtime
      .sendMessage({ action: "cancelAudioTranscription", bvid, p })
      .catch(() => {});
  }
  if (generation !== asrUiGeneration || currentVideoId !== videoId) return;

  if (!startResult?.success) {
    activeAsrJobId = null;
    const previous = await getAudioTranscriptionState(videoId);
    const failureState = previous ||
      startResult?.state || {
        error: startResult?.message || startResult?.error,
      };
    if (!failureState.error) {
      failureState.error =
        startResult?.message || startResult?.error || "语音识别启动失败。";
    }
    showAsrPrompt(failureState);
    return;
  }
  if (startResult.status === "completed") {
    await finishAudioTranscriptionView(videoId);
    return;
  }

  activeAsrJobId = startResult.jobId || videoId;
  await waitForAudioTranscription(videoId, generation);
}

async function waitForAudioTranscription(videoId, generation) {
  while (generation === asrUiGeneration && currentVideoId === videoId) {
    const state = await getAudioTranscriptionState(videoId);
    if (!state) {
      await delay(1200);
      continue;
    }
    if (state.status === "completed" && state.transcriptReady) {
      await finishAudioTranscriptionView(videoId);
      return;
    }
    if (state.status === "error") {
      activeAsrJobId = null;
      showAsrPrompt(state);
      return;
    }
    if (state.status === "cancelled") {
      activeAsrJobId = null;
      showAsrPrompt(state, "语音识别已取消。");
      return;
    }
    updateAsrLoading(state);
    await delay(1500);
  }
}

async function finishAudioTranscriptionView(videoId = currentVideoId) {
  if (!videoId || currentVideoId !== videoId) return;
  activeAsrJobId = null;
  showState("loading");
  updateLoading("正在加载识别字幕", "正在恢复字幕、时间戳与翻译状态…");
  await startDigest(videoId, currentVideoUrl, currentBvid, currentPart);
}

async function cancelAsrFromPanel() {
  if (!currentVideoId) return;
  const videoId = currentVideoId;
  const bvid = currentBvid;
  const p = currentPart;
  asrUiGeneration += 1;
  activeAsrJobId = null;
  updateLoading("正在取消语音识别", "已识别的分片会保留，之后可以继续。");
  await chrome.runtime.sendMessage({
    action: "cancelAudioTranscription",
    bvid,
    p,
  });
  if (currentVideoId !== videoId) return;
  const state = await getAudioTranscriptionState(videoId);
  showAsrPrompt(state, "语音识别已取消。已完成的音频分片不会重复收费。");
}

/**
 * Clears the current video's cached digest and re-runs the full pipeline:
 * transcript fetch, translations, and (if an AI tab is active) analysis.
 */
async function regenerateDigest() {
  if (!currentVideoId) return;

  const confirmed = window.confirm(
    "重新生成将清除当前视频的字幕、译文和 AI 概览缓存，并重新获取和生成；对话记录会保留。这会消耗 API 额度，确定继续吗？",
  );
  if (!confirmed) return;

  const btn = document.getElementById("regenerateBtn");
  if (btn) btn.disabled = true;

  try {
    // Invalidate any in-flight analysis and translation work.
    analysisGeneration += 1;
    translationGeneration += 1;
    isAnalysisLoading = false;
    if (transcriptScrollObserver) transcriptScrollObserver.disconnect();
    transcriptScrollObserver = null;

    // Drop in-memory translations for this video (storage cache is cleared next).
    const videoPrefix = `${currentVideoId}:`;
    for (const key of [...transcriptParagraphCache.keys()]) {
      if (key.startsWith(videoPrefix)) transcriptParagraphCache.delete(key);
    }

    // Clear the persistent per-video cache so startDigest fetches fresh.
    await chrome.storage.local.remove([
      `digest_${currentVideoId}`,
      `asr_${currentVideoId}`,
    ]);

    // Reset in-memory digest state (startDigest early-returns when analysis exists).
    currentAnalysis = null;
    currentTranscript = null;
    currentTranscriptText = null;
    currentTranscriptTimestamped = null;
    currentTranscriptLanguage = null;
    currentTranscriptSource = null;

    await startDigest(currentVideoId, currentVideoUrl, currentBvid, currentPart);

    // If the user is on an AI tab, regenerate the analysis for it too.
    const active = activeTabName();
    if (
      (active === "overview" || active === "mindmap") &&
      !currentAnalysis &&
      !isAnalysisLoading
    ) {
      triggerAnalysis();
    }
  } finally {
    const btnAfter = document.getElementById("regenerateBtn");
    if (btnAfter) btnAfter.disabled = false;
  }
}

// ============================================================
// RENDERING
// ============================================================

/**
 * Renders the analysis results into the Overview tab.
 * Shows chapters and key quotes only.
 */
function renderAnalysisResults(analysis) {
  // Chapters
  const chapterList = document.getElementById("chapterList");
  chapterList.innerHTML = "";
  (analysis.chapters || []).forEach((chapter) => {
    const li = document.createElement("li");
    li.className = "chapter-item";
    li.dataset.seconds = chapter.timestampSeconds;
    li.innerHTML = `
      <span class="chapter-timestamp">${escapeHtml(chapter.timestamp)}</span>
      <div class="chapter-content">
        <span class="chapter-title">${escapeHtml(chapter.title)}</span>
        <span class="chapter-summary">${escapeHtml(chapter.summary || "")}</span>
      </div>
    `;
    li.addEventListener("click", () => {
      debugLog(
        "[Bilibili Digest Panel] Chapter clicked:",
        chapter.timestamp,
        chapter.timestampSeconds,
      );
      seekTo(chapter.timestampSeconds);
    });
    chapterList.appendChild(li);
  });

  // Quotes - sort by timestamp (chronological order)
  const quotesList = document.getElementById("quotesList");
  quotesList.innerHTML = "";
  const sortedQuotes = [...(analysis.keyQuotes || [])].sort(
    (a, b) => (a.timestampSeconds || 0) - (b.timestampSeconds || 0),
  );
  sortedQuotes.forEach((quote) => {
    const div = document.createElement("div");
    div.className = "quote-item";
    div.dataset.seconds = quote.timestampSeconds;
    div.innerHTML = `
      <div class="quote-text">${escapeHtml(quote.quote)}</div>
      <div class="quote-meta">
        <span class="quote-timestamp">${escapeHtml(quote.timestamp)}</span>
        <div class="quote-actions">
          <button class="quote-save-note-btn" title="保存为笔记">📝 笔记</button>
          <button class="quote-copy-btn" title="复制这句引用">⧉ 复制</button>
        </div>
      </div>
    `;
    div.addEventListener("click", () => {
      debugLog(
        "[Bilibili Digest Panel] Quote clicked:",
        quote.timestamp,
        quote.timestampSeconds,
      );
      seekTo(quote.timestampSeconds);
    });

    const quoteCopyBtn = div.querySelector(".quote-copy-btn");
    quoteCopyBtn.addEventListener("click", async (e) => {
      e.stopPropagation();
      try {
        await navigator.clipboard.writeText(quote.quote);
        quoteCopyBtn.textContent = "✓ 已复制";
        setTimeout(() => {
          quoteCopyBtn.textContent = "⧉ 复制";
        }, 1500);
      } catch (err) {
        console.error("Copy failed:", err);
      }
    });

    const quoteSaveNoteBtn = div.querySelector(".quote-save-note-btn");
    quoteSaveNoteBtn.addEventListener("click", async (e) => {
      e.stopPropagation();
      await saveQuoteAsNote(quote, quoteSaveNoteBtn);
    });

    quotesList.appendChild(div);
  });
}

/**
 * Saves a key quote as a timestamped note.
 */
async function saveQuoteAsNote(quote, btn) {
  if (!currentVideoId) return;

  const originalText = btn.textContent;
  btn.textContent = "保存中…";
  btn.disabled = true;

  try {
    const result = await chrome.runtime.sendMessage({
      action: "saveNote",
      videoId: currentVideoId,
      bvid: currentBvid,
      p: currentPart,
      timestamp: quote.timestampSeconds,
      videoTitle: currentVideoTitle,
      channelName: currentChannelName,
    });

    if (result.success) {
      btn.textContent = "✓ 已保存";
      setTimeout(() => {
        btn.textContent = originalText;
        btn.disabled = false;
      }, 1500);
      // Refresh notes list if on Notes tab
      loadNotes(currentVideoId);
    } else {
      console.error("[Bilibili Digest] Save quote as note failed:", result.error);
      btn.textContent = "失败";
      setTimeout(() => {
        btn.textContent = originalText;
        btn.disabled = false;
      }, 1500);
    }
  } catch (error) {
    console.error("[Bilibili Digest] Save quote as note error:", error);
    btn.textContent = "Error";
    setTimeout(() => {
      btn.textContent = originalText;
      btn.disabled = false;
    }, 1500);
  }
}

/**
 * Legacy function for backwards compatibility with cached data.
 * Renders both transcript and analysis.
 */
function renderResults(analysis) {
  renderAnalysisResults(analysis);
  renderMindMap(analysis);

  renderTranscript();

  document.getElementById("tabsNav").style.display = "flex";

  // Setup explain feature for text selection
  setupExplainFeature();
}

// ============================================================
// MIND MAP — collapsible tree (chapters -> key points -> optional sub-points)
// ============================================================

/**
 * Builds the mind map tree model from analysis data.
 *
 * Pure helper (no DOM) so it can be unit-tested in Node. Old cached analyses
 * predate keyPoints, so chapters without points fall back to their summary.
 * Key points may be plain strings (legacy caches) or { text, subPoints }
 * objects (current prompt); both are normalized here so the renderer only
 * ever sees the object form.
 * Chapters may carry an optional structureTitle (a short phrase showing the
 * progression between chapters); when present the Structure view uses it,
 * otherwise it falls back to the Overview title.
 * The sidebar's structure-title mode overrides this: "no" always shows the
 * Overview title (structureTitle ignored); "yes"/"auto" use structureTitle
 * when present.
 *
 * @param {Object} analysis - The analysis from DeepSeek
 * @param {string} mode - "auto" (default), "yes", or "no"
 * @returns {Array<Object>} - Chapters with displayTitle and displayPoints
 */
function buildMindMapModel(analysis, mode = "auto") {
  const chapters = Array.isArray(analysis?.chapters) ? analysis.chapters : [];
  return chapters
    .map((chapter) => {
      const title =
        typeof chapter?.title === "string" ? chapter.title.trim() : "";
      if (!title) return null;
      const structureTitle =
        typeof chapter?.structureTitle === "string"
          ? chapter.structureTitle.trim()
          : "";
      const keyPoints = Array.isArray(chapter?.keyPoints)
        ? chapter.keyPoints
            .map((point) => {
              const text =
                typeof point === "string" ? point : point?.text;
              const trimmed =
                typeof text === "string" ? text.trim() : "";
              if (!trimmed) return null;
              const subPoints = Array.isArray(point?.subPoints)
                ? point.subPoints
                    .map((sub) =>
                      typeof sub === "string" ? sub.trim() : "",
                    )
                    .filter(Boolean)
                : [];
              return { text: trimmed, subPoints };
            })
            .filter(Boolean)
        : [];
      const summary =
        typeof chapter?.summary === "string" ? chapter.summary.trim() : "";
      const displayPoints =
        keyPoints.length > 0
          ? keyPoints
          : summary
            ? [{ text: summary, subPoints: [] }]
            : [];
      return {
        title,
        structureTitle,
        // The Structure view may show a dedicated title that conveys the
        // progression between chapters; without one it reuses the Overview
        // title so parallel or weakly-related chapters stay consistent.
        displayTitle: mode === "no" ? title : structureTitle || title,
        timestamp:
          typeof chapter?.timestamp === "string" ? chapter.timestamp : "",
        timestampSeconds: Number(chapter?.timestampSeconds) || 0,
        summary,
        keyPoints,
        displayPoints,
      };
    })
    .filter(Boolean);
}

/**
 * Renders the mind map into the Mind Map tab: chapters as level 1
 * (timestamp + title + collapse chevron), key points as level 2, and
 * optional sub-points as level 3 (shown only when the depth toggle is on).
 * Clicking a chapter or any point seeks to that chapter's start time.
 */
function renderMindMap(analysis) {
  const mindmapList = document.getElementById("mindmapList");
  const intro = document.getElementById("mindmapIntro");
  if (!mindmapList) return;

  const model = buildMindMapModel(analysis, structureTitleMode);
  const hasContent = model.some((chapter) => chapter.displayPoints.length > 0);
  // The intro only belongs between chapters that carry no points at all;
  // an empty list already shows its own placeholder.
  if (intro) intro.style.display = model.length > 0 && !hasContent ? "block" : "none";

  mindmapList.innerHTML = "";
  if (model.length === 0) {
    mindmapList.innerHTML = '<li class="mindmap-empty">暂无可展示的章节。</li>';
    updateMindMapDepthButton();
    updateMindMapToggleLabel();
    return;
  }

  const fragment = document.createDocumentFragment();
  model.forEach((chapter) => {
    const li = document.createElement("li");
    li.className = "mindmap-chapter";
    li.dataset.seconds = chapter.timestampSeconds;

    const row = document.createElement("div");
    row.className = "mindmap-chapter-row";

    const chevron = document.createElement("span");
    chevron.className = "mindmap-chevron";
    chevron.textContent = "▸";
    chevron.setAttribute("role", "button");
    chevron.setAttribute("tabindex", "0");
    chevron.setAttribute("aria-label", chapter.displayTitle);
    chevron.setAttribute("aria-expanded", "false");
    chevron.addEventListener("click", (event) => {
      event.stopPropagation();
      toggleMindMapChapter(li, row);
    });
    chevron.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        toggleMindMapChapter(li, row);
      }
    });

    const stamp = document.createElement("span");
    stamp.className = "chapter-timestamp";
    stamp.textContent = chapter.timestamp;

    const title = document.createElement("span");
    title.className = "mindmap-chapter-title";
    title.textContent = chapter.displayTitle;

    row.append(chevron, stamp, title);
    li.appendChild(row);

    const points = document.createElement("ul");
    points.className = "mindmap-points";
    chapter.displayPoints.forEach((point) => {
      const pointLi = document.createElement("li");
      pointLi.className = "mindmap-point";
      pointLi.textContent = point.text;
      points.appendChild(pointLi);

      if (point.subPoints.length > 0) {
        const subPoints = document.createElement("ul");
        subPoints.className = "mindmap-subpoints";
        point.subPoints.forEach((sub) => {
          const subLi = document.createElement("li");
          subLi.className = "mindmap-subpoint";
          subLi.textContent = sub;
          subPoints.appendChild(subLi);
        });
        pointLi.appendChild(subPoints);
      }
    });
    li.appendChild(points);

    // Clicking anywhere on the chapter (title, timestamp, or a point) seeks.
    li.addEventListener("click", () => seekTo(chapter.timestampSeconds));

    if (mindMapAllExpanded) toggleMindMapChapter(li, row, true);

    fragment.appendChild(li);
  });

  mindmapList.appendChild(fragment);
  updateMindMapDepthButton();
  updateMindMapToggleLabel();
}

/**
 * Toggles a single chapter's expanded state (force overrides when given).
 */
function toggleMindMapChapter(li, row, force) {
  const expanded =
    typeof force === "boolean" ? force : !li.classList.contains("expanded");
  li.classList.toggle("expanded", expanded);
  const chevron = row?.querySelector(".mindmap-chevron");
  if (chevron) chevron.setAttribute("aria-expanded", String(expanded));
  updateMindMapToggleLabel();
}

function toggleMindMapAll() {
  setMindMapAllExpanded(!mindMapAllExpanded);
}

function setMindMapAllExpanded(expanded) {
  mindMapAllExpanded = expanded;
  document.querySelectorAll("#mindmapList .mindmap-chapter").forEach((li) => {
    li.classList.toggle("expanded", expanded);
    const chevron = li
      .querySelector(".mindmap-chapter-row")
      ?.querySelector(".mindmap-chevron");
    if (chevron) chevron.setAttribute("aria-expanded", String(expanded));
  });
  updateMindMapToggleLabel();
}

function updateMindMapToggleLabel() {
  const btn = document.getElementById("mindmapToggleAllBtn");
  if (!btn) return;
  const chapters = document.querySelectorAll("#mindmapList .mindmap-chapter");
  const allExpanded =
    chapters.length > 0 &&
    Array.from(chapters).every((li) => li.classList.contains("expanded"));
  btn.textContent = allExpanded ? "全部收起" : "全部展开";
}

/**
 * Toggles between the two-level view (chapters -> key points) and the
 * optional three-level view (chapters -> key points -> sub-points).
 */
function toggleMindMapDepth() {
  mindMapThreeLevelsEnabled = !mindMapThreeLevelsEnabled;
  updateMindMapDepthButton();
}

/**
 * Applies the current depth preference. The toggle stays visible in the
 * Structure tab regardless of whether the analysis carries sub-points, so it
 * never has to wait for the structure results to appear.
 */
function updateMindMapDepthButton() {
  const btn = document.getElementById("mindmapDepthBtn");
  if (!btn) return;
  btn.style.display = "inline-block";
  btn.textContent = mindMapThreeLevelsEnabled ? "两层" : "三层";
  btn.setAttribute("aria-pressed", String(mindMapThreeLevelsEnabled));
  btn.title = mindMapThreeLevelsEnabled
    ? "收起第三层细节，仅显示章节与关键观点"
    : "展开关键观点下的第三层细节";
  document
    .querySelectorAll("#mindmapList .mindmap-subpoints")
    .forEach((list) => {
      list.style.display = mindMapThreeLevelsEnabled ? "" : "none";
    });
}

/**
 * Highlights the chapter currently being spoken while the Mind Map tab is
 * active, so the user always knows where they are in the video's logic.
 */
function startMindMapTracking() {
  if (!currentAnalysis?.chapters?.length) return;
  if (mindMapInterval) return;
  mindMapInterval = setInterval(() => mindMapPlaybackTick(), 500);
}

function stopMindMapTracking() {
  if (mindMapInterval) {
    clearInterval(mindMapInterval);
    mindMapInterval = null;
  }
  document
    .querySelectorAll("#mindmapList .mindmap-chapter.active-playback")
    .forEach((el) => el.classList.remove("active-playback"));
}

async function mindMapPlaybackTick() {
  try {
    const result = await chrome.runtime.sendMessage({
      action: "relayToContent",
      payload: { action: "getCurrentTime" },
    });
    if (!result.success || !result.response) return;
    highlightActiveChapter(result.response.currentTime || 0);
  } catch (error) {
    // Bilibili tab might be closed or navigated away - ignore quietly.
  }
}

function highlightActiveChapter(currentSeconds) {
  const chapters = document.querySelectorAll("#mindmapList .mindmap-chapter");
  if (!chapters.length) return;

  let active = null;
  chapters.forEach((chapter, index) => {
    const start = Number(chapter.dataset.seconds) || 0;
    const next = chapters[index + 1];
    const nextStart = next ? Number(next.dataset.seconds) || Infinity : Infinity;
    if (currentSeconds >= start && currentSeconds < nextStart) active = chapter;
  });
  if (!active) {
    const last = chapters[chapters.length - 1];
    if (currentSeconds >= (Number(last.dataset.seconds) || 0)) active = last;
  }

  chapters.forEach((el) =>
    el.classList.toggle("active-playback", el === active),
  );
}

/** Returns the name of the currently active tab, or "" when none is active. */
function activeTabName() {
  return document.querySelector(".tab.active")?.dataset.tab || "";
}

/**
 * Returns true while the user has a range of text selected.
 * Transcript row clicks must not seek in that state: the click emitted after
 * selection mouseup belongs to the selection/explain interaction, not playback.
 */
function hasNonCollapsedTextSelection() {
  const selection = window.getSelection();
  return Boolean(
    selection && selection.rangeCount > 0 && !selection.isCollapsed,
  );
}

/**
 * Preserves normal row-click seeking while keeping text selection inert.
 */
function seekFromTranscriptEntryClick(event, seconds) {
  if (hasNonCollapsedTextSelection()) {
    event.preventDefault();
    event.stopPropagation();
    return;
  }

  seekTo(seconds);
}

function renderTranscript() {
  if (!currentTranscript) return;
  applyTranscriptModeLabels();

  const transcriptList = document.getElementById("transcriptList");
  transcriptList.innerHTML = "";

  // Internal Bilibili subtitle entries and DeepSeek ASR entries share the
  // same transcript shape, so every downstream feature works unchanged.
  const existingBadge = document.getElementById("transcriptSourceBadge");
  if (existingBadge) existingBadge.remove();

  const badge = document.createElement("div");
  badge.id = "transcriptSourceBadge";
  badge.className = "transcript-source-badge";
  const isAsr = currentTranscriptSource === "deepseek-asr";
  const sourceLanguageLabel = getLanguageDisplayName(
    currentTranscriptLanguage,
  );
  badge.innerHTML = isAsr
    ? `<span class="source-dot source-dot--ai"></span> DeepSeek 语音识别 · ${escapeHtml(sourceLanguageLabel)}`
    : `<span class="source-dot source-dot--subs"></span> 来自视频字幕 · ${escapeHtml(sourceLanguageLabel)}`;
  transcriptList.parentElement.insertBefore(badge, transcriptList);

  // Group entries using smart sentence-boundary + time-guardrail logic
  const grouped = groupTranscriptEntries(currentTranscript);

  grouped.forEach((group) => {
    const div = document.createElement("div");
    div.className = "transcript-entry";
    div.dataset.seconds = group.start;

    const minutes = Math.floor(group.start / 60);
    const seconds = Math.floor(group.start % 60);
    const timestamp = `${minutes}:${String(seconds).padStart(2, "0")}`;

    div.innerHTML = `
      <span class="transcript-time">${timestamp}</span>
      <span class="transcript-text">${renderSubtitleInlineMarkup(group.text)}</span>
    `;

    div.addEventListener("click", (event) =>
      seekFromTranscriptEntryClick(event, group.start),
    );
    transcriptList.appendChild(div);
  });

  // Start tracking video playback for auto-scroll
  startPlaybackTracking();
}

function copyTranscript() {
  copyToClipboardWithFeedback(currentTranscriptText || "", "copyTranscriptBtn");
}

function exportTranscript() {
  if (!Array.isArray(currentTranscript) || !currentTranscript.length) return;
  const formatSrtTime = (seconds) => {
    const totalMilliseconds = Math.max(
      0,
      Math.round((Number(seconds) || 0) * 1000),
    );
    const hours = Math.floor(totalMilliseconds / 3_600_000);
    const minutes = Math.floor((totalMilliseconds % 3_600_000) / 60_000);
    const secs = Math.floor((totalMilliseconds % 60_000) / 1000);
    const millis = totalMilliseconds % 1000;
    return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(
      2,
      "0",
    )}:${String(secs).padStart(2, "0")},${String(millis).padStart(3, "0")}`;
  };

  const srt = [...currentTranscript]
    .filter((entry) => String(entry?.text || "").trim())
    .sort((a, b) => Number(a.start) - Number(b.start))
    .map((entry, index) => {
      const start = Math.max(0, Number(entry.start) || 0);
      const duration = Math.max(0.001, Number(entry.duration) || 0);
      return `${index + 1}\n${formatSrtTime(start)} --> ${formatSrtTime(
        start + duration,
      )}\n${String(entry.text).trim()}\n`;
    })
    .join("\n");

  downloadTextFile(
    srt,
    `${sanitizeFilename(currentVideoTitle || currentBvid)}.srt`,
    "application/x-subrip;charset=utf-8",
  );
}

// ============================================================
// UI STATE MANAGEMENT
// ============================================================

function showState(state) {
  document.getElementById("welcomeState").style.display =
    state === "welcome" ? "flex" : "none";
  document.getElementById("loadingState").style.display =
    state === "loading" ? "block" : "none";
  document.getElementById("errorState").style.display =
    state === "error" ? "block" : "none";
  const uploadEl = document.getElementById("uploadState");
  if (uploadEl) uploadEl.style.display = "none"; // Upload state removed — always hidden
  document.getElementById("resultsState").style.display =
    state === "results" ? "block" : "none";

  // The tab bar only belongs on the results view. We toggle it HERE, in one
  // place, so it tracks the view automatically. Previously each caller had to
  // remember to re-show it after showState("results"), and one path forgot —
  // which is why the tabs could vanish when re-opening an already-analyzed video.
  document.getElementById("tabsNav").style.display =
    state === "results" ? "flex" : "none";

  const regenerateBtn = document.getElementById("regenerateBtn");
  if (regenerateBtn) {
    regenerateBtn.style.display = state === "results" ? "inline-block" : "none";
  }

  if (state !== "results") {
    stopPlaybackTracking();
  }
  const cancelAsrBtn = document.getElementById("cancelAsrBtn");
  if (cancelAsrBtn) {
    cancelAsrBtn.style.display =
      state === "loading" && activeAsrJobId ? "inline-block" : "none";
  }
}

function updateLoading(title, subtitle) {
  document.getElementById("loadingText").textContent = title;
  document.getElementById("loadingSubtext").textContent = subtitle;
}

function showError(title, message) {
  errorAction = null;
  errorSecondaryAction = null;
  showState("error");
  document.getElementById("errorTitle").textContent = title;
  document.getElementById("errorMessage").textContent = message;
  document.getElementById("errorBtn").textContent = "重试";
  const secondary = document.getElementById("errorSecondaryBtn");
  if (secondary) secondary.style.display = "none";
}

function showConfigError(configStatus) {
  errorSecondaryAction = null;
  showState("error");
  document.getElementById("errorTitle").textContent = "缺少 API 密钥";
  document.getElementById("errorMessage").textContent =
    "请先在 Bilibili Digest 设置中添加 DeepSeek API 密钥。";
  document.getElementById("errorBtn").textContent = "打开设置";
  const secondary = document.getElementById("errorSecondaryBtn");
  if (secondary) secondary.style.display = "none";
  errorAction = () => chrome.runtime.sendMessage({ action: "openOptions" });
}

// ============================================================
// TAB SWITCHING
// ============================================================

function switchTab(tabName) {
  document.querySelectorAll(".tab").forEach((tab) => {
    tab.classList.toggle("active", tab.dataset.tab === tabName);
  });

  document.querySelectorAll(".tab-panel").forEach((panel) => {
    panel.classList.toggle("active", panel.dataset.panel === tabName);
  });

  // Start/stop playback tracking based on which tab is active
  if (tabName === "transcript") {
    startPlaybackTracking();
    stopMindMapTracking();
  } else if (tabName === "mindmap") {
    stopPlaybackTracking();
    startMindMapTracking();
  } else {
    stopPlaybackTracking();
    stopMindMapTracking();
  }

  if (tabName === "chat") {
    void handleChatTabOpened();
  }

  // Lazy-load LLM analysis when user switches to Overview or Mind Map tab
  if (
    (tabName === "overview" || tabName === "mindmap") &&
    !currentAnalysis &&
    !isAnalysisLoading
  ) {
    triggerAnalysis();
  }
}

/**
 * Triggers the LLM analysis (lazy-loaded when user clicks Overview or Quotes tab).
 * This saves tokens by not running analysis until needed.
 */
async function triggerAnalysis() {
  if (!currentTranscriptTimestamped || isAnalysisLoading || currentAnalysis)
    return;

  analysisGeneration += 1;
  const generation = analysisGeneration;
  isAnalysisLoading = true;
  updateChatAvailability();

  // Show loading indicators in the Overview and Mind Map tabs
  const chapterList = document.getElementById("chapterList");
  const quotesList = document.getElementById("quotesList");
  const mindmapList = document.getElementById("mindmapList");

  if (chapterList)
    chapterList.innerHTML =
      '<li class="chapter-item" style="color: var(--text-muted); border: none;">正在生成章节…</li>';
  if (quotesList)
    quotesList.innerHTML =
      '<div class="quote-item" style="color: var(--text-muted); border-left-color: var(--border);">正在提取金句…</div>';
  if (mindmapList)
    mindmapList.innerHTML =
      '<li class="mindmap-empty">正在生成章节与关键观点…</li>';

  try {
    const analysisResult = await chrome.runtime.sendMessage({
      action: "analyzeTranscript",
      transcriptText: currentTranscriptTimestamped,
      videoTitle: currentVideoTitle,
      channelName: currentChannelName,
      videoDescription: currentVideoDescription,
      videoDuration: currentVideoDuration,
      videoId: currentVideoId,
      generation,
    });

    // Ignore responses from runs superseded by regeneration or a video change.
    if (generation !== analysisGeneration) return;

    if (!analysisResult.success) {
      const failureMessage = `生成失败：${escapeHtml(analysisResult.error || "未知错误")}`;
      if (chapterList)
        chapterList.innerHTML = `<li class="chapter-item" style="color: var(--accent); border: none;">${failureMessage}</li>`;
      if (mindmapList)
        mindmapList.innerHTML = `<li class="mindmap-empty" style="color: var(--accent);">${failureMessage}</li>`;
      chatGateError = `生成失败：${analysisResult.error || "未知错误"}`;
      isAnalysisLoading = false;
      updateChatAvailability();
      return;
    }

    currentAnalysis = analysisResult.analysis;
    chatGateError = "";
    renderAnalysisResults(currentAnalysis);
    renderMindMap(currentAnalysis);
    highlightMomentsOnPage(currentAnalysis.keyMoments);
    if (activeTabName() === "mindmap") startMindMapTracking();
    updateChatAvailability();

    // Save to cache now that we have analysis
    await saveToCache(currentVideoId);
  } catch (error) {
    if (generation !== analysisGeneration) return;
    console.error("[Bilibili Digest Panel] Analysis error:", error);
    const errorMessage = `错误：${escapeHtml(error.message)}`;
    if (chapterList)
      chapterList.innerHTML = `<li class="chapter-item" style="color: var(--accent); border: none;">${errorMessage}</li>`;
    if (mindmapList)
      mindmapList.innerHTML = `<li class="mindmap-empty" style="color: var(--accent);">${errorMessage}</li>`;
    chatGateError = `生成失败：${error.message}`;
  }

  isAnalysisLoading = false;
  updateChatAvailability();
}

// ============================================================
// TIMESTAMP / SEEK
// ============================================================

async function seekTo(seconds) {
  debugLog("[Bilibili Digest Panel] seekTo called with:", seconds);
  if (seconds === undefined || seconds === null) {
    debugLog("[Bilibili Digest Panel] seekTo aborted - no seconds value");
    return;
  }

  const payload = {
    action: "seekTo",
    seconds: Number(seconds),
  };

  try {
    // Try direct messaging to the stored Bilibili tab first (fastest/reliable)
    if (bilibiliTabId) {
      try {
        await chrome.tabs.sendMessage(bilibiliTabId, payload);
        debugLog("[Bilibili Digest Panel] seekTo direct success");
        return;
      } catch (directErr) {
        debugLog(
          "[Bilibili Digest Panel] Direct seekTo failed, falling back to relay:",
          directErr.message,
        );
      }
    }

    // Fallback: route through background script
    const result = await chrome.runtime.sendMessage({
      action: "relayToContent",
      payload,
    });
    debugLog("[Bilibili Digest Panel] seekTo relay result:", result);
  } catch (error) {
    console.error("[Bilibili Digest Panel] seekTo error:", error);
  }
}

/**
 * Plays a saved note at its timestamp.
 * - If the note belongs to the video currently open, we seek the player in place.
 * - If it belongs to a DIFFERENT video (e.g. viewing "All Notes"), seeking the
 *   current player would jump to the wrong content, so we open that video in a
 *   new tab at the right timestamp instead.
 */
function playNote(note) {
  if (note.videoId && note.videoId === currentVideoId) {
    seekTo(note.timestampSeconds);
  } else {
    // note.timestampedUrl already includes the &t=<seconds>s anchor
    chrome.tabs.create({ url: note.timestampedUrl });
  }
}

async function highlightMomentsOnPage(moments) {
  if (!moments || !moments.length) return;

  try {
    // Route through background script for reliable message passing
    await chrome.runtime.sendMessage({
      action: "relayToContent",
      payload: {
        action: "highlightMoments",
        moments: moments,
        videoDuration: currentVideoDuration,
      },
    });
  } catch (error) {
    console.error("Highlight error:", error);
  }
}

// ============================================================
// VIDEO CHAT
// ============================================================

function chatStorageKey(videoId) {
  return `chat_${videoId}`;
}

function normalizeUiChatUsage(usage) {
  if (!usage || typeof usage !== "object") return null;
  const readCount = (value) => {
    const count = Number(value);
    return Number.isFinite(count) && count >= 0 ? Math.floor(count) : 0;
  };
  return {
    promptTokens: readCount(usage.promptTokens ?? usage.prompt_tokens),
    completionTokens: readCount(
      usage.completionTokens ?? usage.completion_tokens,
    ),
    totalTokens: readCount(usage.totalTokens ?? usage.total_tokens),
    promptCacheHitTokens: readCount(
      usage.promptCacheHitTokens ?? usage.prompt_cache_hit_tokens,
    ),
    promptCacheMissTokens: readCount(
      usage.promptCacheMissTokens ?? usage.prompt_cache_miss_tokens,
    ),
  };
}

function normalizeUiChatMessages(messages) {
  return (Array.isArray(messages) ? messages : [])
    .map((message) => {
      const role =
        message?.role === "user" || message?.role === "assistant"
          ? message.role
          : "";
      const content =
        typeof message?.content === "string" ? message.content.trim() : "";
      if (!role || !content) return null;
      return {
        id:
          typeof message?.id === "string"
            ? message.id
            : `${role}_${Date.now()}_${Math.random()}`,
        role,
        content: content.slice(0, 20_000),
        createdAt: Number(message?.createdAt) || 0,
        ...(role === "assistant"
          ? { usage: normalizeUiChatUsage(message?.usage) }
          : {}),
      };
    })
    .filter(Boolean)
    .slice(-100);
}

function hasCompletedChatAnalysis() {
  return (
    Array.isArray(currentAnalysis?.chapters) &&
    currentAnalysis.chapters.length > 0
  );
}

function formatChatUsage(usage) {
  if (!usage) return "";
  const hit = Number(usage.promptCacheHitTokens) || 0;
  const miss = Number(usage.promptCacheMissTokens) || 0;
  if (!hit && !miss) return "";
  const format = (value) => value.toLocaleString("zh-CN");
  return `输入缓存：命中 ${format(hit)} · 未命中 ${format(miss)} tokens`;
}

function renderChatMessages() {
  const list = document.getElementById("chatMessages");
  if (!list) return;
  list.replaceChildren();

  if (currentChatMessages.length === 0) {
    const empty = document.createElement("div");
    empty.className = "chat-empty";
    empty.textContent = hasCompletedChatAnalysis()
      ? "还没有对话。可以询问视频中的观点、例子、术语或某个时间点发生了什么。"
      : "结构总结完成后，就可以围绕视频内容提问。已有对话记录会继续保留。";
    list.appendChild(empty);
    return;
  }

  currentChatMessages.forEach((message) => {
    const row = document.createElement("div");
    row.className = `chat-message chat-message--${message.role}`;

    const role = document.createElement("div");
    role.className = "chat-message-role";
    role.textContent = message.role === "user" ? "你" : "视频助手";

    const content = document.createElement("div");
    content.className = "chat-message-content";
    content.textContent = message.content;

    row.append(role, content);
    if (message.role === "assistant") {
      const usageText = formatChatUsage(message.usage);
      if (usageText) {
        const usage = document.createElement("div");
        usage.className = "chat-message-usage";
        usage.textContent = usageText;
        row.appendChild(usage);
      }
    }
    list.appendChild(row);
  });

  list.scrollTop = list.scrollHeight;
}

async function loadChatForVideo(videoId) {
  if (!videoId) {
    currentChatMessages = [];
    renderChatMessages();
    updateChatAvailability();
    return;
  }

  const generation = chatRequestGeneration;
  try {
    const stored = await chrome.storage.local.get(chatStorageKey(videoId));
    if (
      generation !== chatRequestGeneration ||
      currentVideoId !== videoId
    ) {
      return;
    }
    const record = stored[chatStorageKey(videoId)];
    currentChatMessages = normalizeUiChatMessages(record?.messages);
    renderChatMessages();
    updateChatAvailability();
  } catch (error) {
    if (
      generation !== chatRequestGeneration ||
      currentVideoId !== videoId
    ) {
      return;
    }
    console.error("[Bilibili Digest Panel] Load chat error:", error);
    currentChatMessages = [];
    renderChatMessages();
    updateChatAvailability();
  }
}

function updateChatAvailability() {
  const input = document.getElementById("chatInput");
  const sendButton = document.getElementById("chatSendBtn");
  const clearButton = document.getElementById("clearChatBtn");
  const gate = document.getElementById("chatGate");
  const gateText = document.getElementById("chatGateText");
  const generateButton = document.getElementById("chatGenerateAnalysisBtn");
  const dismissButton = document.getElementById("chatDismissGateBtn");
  const status = document.getElementById("chatStatus");
  if (!input || !sendButton || !gate || !gateText || !status) return;

  const analysisReady = hasCompletedChatAnalysis();
  const hasVideo = Boolean(currentVideoId);
  const canType =
    hasVideo && analysisReady && !isChatLoading && !isAnalysisLoading;

  input.disabled = !canType;
  sendButton.disabled = !canType || !input.value.trim();
  if (clearButton) {
    clearButton.disabled = isChatLoading || currentChatMessages.length === 0;
  }

  gate.style.display = "none";
  gate.classList.toggle("chat-gate--loading", isAnalysisLoading);
  if (generateButton) generateButton.style.display = "inline-block";
  if (dismissButton) dismissButton.style.display = "inline-block";

  if (!hasVideo) {
    input.placeholder = "请先打开一个 B 站视频…";
    status.textContent = "没有可对话的视频。";
  } else if (analysisReady) {
    input.placeholder = "询问视频中的内容…";
    status.textContent = isChatLoading
      ? "正在结合字幕和结构总结回答…"
      : chatRequestError || "Enter 发送，Shift + Enter 换行";
  } else if (isAnalysisLoading) {
    gate.style.display = "block";
    gateText.textContent = "正在生成结构总结，完成后即可开始对话…";
    if (generateButton) generateButton.style.display = "none";
    if (dismissButton) dismissButton.style.display = "none";
    input.placeholder = "正在生成结构总结…";
    status.textContent = "请稍候，不会自动提交问题。";
  } else {
    gate.style.display = "block";
    gateText.textContent = chatGateDismissed
      ? chatGateError || "结构总结尚未完成。生成后即可开始对话。"
      : `此视频还没有结构总结。是否先生成后再提问？${chatGateError ? ` ${chatGateError}` : ""}`;
    if (dismissButton) {
      dismissButton.style.display = chatGateDismissed ? "none" : "inline-block";
    }
    input.placeholder = "请先生成结构总结…";
    status.textContent = chatGateError || "生成结构总结后即可提问。";
  }

  status.classList.toggle(
    "chat-status--error",
    Boolean(chatRequestError || chatGateError),
  );

  if (!analysisReady) renderChatMessages();
}

async function handleChatTabOpened() {
  chatGateDismissed = false;
  chatGateError = "";
  updateChatAvailability();
  if (currentVideoId) {
    await loadChatForVideo(currentVideoId);
  }
}

function dismissChatAnalysisGate() {
  if (isAnalysisLoading) return;
  chatGateDismissed = true;
  updateChatAvailability();
}

async function generateAnalysisForChat() {
  if (isAnalysisLoading || hasCompletedChatAnalysis()) return;
  chatGateDismissed = false;
  chatGateError = "";
  updateChatAvailability();
  await triggerAnalysis();
}

async function sendChatMessage(event) {
  event?.preventDefault();
  const input = document.getElementById("chatInput");
  const question = input?.value.trim() || "";
  const videoId = currentVideoId;
  if (
    !videoId ||
    !question ||
    isChatLoading ||
    !hasCompletedChatAnalysis()
  ) {
    updateChatAvailability();
    return;
  }

  const generation = chatRequestGeneration;
  isChatLoading = true;
  chatRequestError = "";
  currentChatMessages = [
    ...currentChatMessages,
    {
      id: `pending_${Date.now()}`,
      role: "user",
      content: question,
      createdAt: Date.now(),
    },
  ];
  input.value = "";
  renderChatMessages();
  updateChatAvailability();

  try {
    const result = await chrome.runtime.sendMessage({
      action: "chatWithVideo",
      videoId,
      question,
    });
    if (
      generation !== chatRequestGeneration ||
      currentVideoId !== videoId
    ) {
      return;
    }
    if (!result?.success) {
      chatRequestError = result?.error || "对话请求失败，请重试。";
    }
    await loadChatForVideo(videoId);
  } catch (error) {
    if (
      generation !== chatRequestGeneration ||
      currentVideoId !== videoId
    ) {
      return;
    }
    chatRequestError = `对话请求失败：${error.message}`;
    await loadChatForVideo(videoId);
  } finally {
    if (
      generation === chatRequestGeneration &&
      currentVideoId === videoId
    ) {
      isChatLoading = false;
      updateChatAvailability();
      if (!input.disabled) input.focus();
    }
  }
}

async function clearChatHistory() {
  if (!currentVideoId || isChatLoading) return;
  const confirmed = window.confirm(
    "清除当前视频的对话记录？字幕、结构总结、翻译和笔记不会受到影响。",
  );
  if (!confirmed) return;

  try {
    chatRequestGeneration += 1;
    await chrome.storage.local.remove(chatStorageKey(currentVideoId));
    currentChatMessages = [];
    chatRequestError = "";
    chatGateError = "";
    document.getElementById("chatInput").value = "";
    renderChatMessages();
    updateChatAvailability();
  } catch (error) {
    chatRequestError = `清除对话失败：${error.message}`;
    updateChatAvailability();
  }
}

// ============================================================
// UTILITY
// ============================================================

function escapeHtml(text) {
  const div = document.createElement("div");
  div.textContent = text || "";
  return div.innerHTML;
}

/**
 * Renders the small subset of inline formatting commonly present in subtitle
 * tracks and model translations. Everything is escaped first; only exact,
 * attribute-free allowlisted tags are restored as markup afterwards.
 */
function renderSubtitleInlineMarkup(text) {
  return escapeHtml(text).replace(
    /&lt;(\/?)(i|em|b|strong|u)&gt;|&lt;br(?:\s*\/)?&gt;/gi,
    (_match, closing, tagName) =>
      tagName ? `<${closing}${tagName.toLowerCase()}>` : "<br>",
  );
}

async function copyToClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (error) {
    console.error("Copy failed:", error);
    return false;
  }
}

async function copyToClipboardWithFeedback(text, buttonId) {
  const btn = document.getElementById(buttonId);
  const original = btn.textContent;

  const success = await copyToClipboard(text);
  if (success) {
    btn.textContent = "✓ 已复制";
    setTimeout(() => {
      btn.textContent = original;
    }, 2000);
  }
}

function downloadTextFile(text, filename, type = "text/plain;charset=utf-8") {
  const blob = new Blob([text], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function sanitizeFilename(str) {
  return String(str || "untitled")
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .substring(0, 80)
    .toLowerCase();
}

// ============================================================
// TEXT SELECTION — EXPLAIN FEATURE
// ============================================================

/**
 * Sets up text selection handling in the transcript.
 * When user selects text, shows an "Explain" button.
 */
function setupExplainFeature() {
  const transcriptList = document.getElementById("transcriptList");
  if (!transcriptList) return;

  // Remove existing tooltip if any
  const existingTooltip = document.getElementById("explainTooltip");
  if (existingTooltip) existingTooltip.remove();

  // Create the explain tooltip/button
  const tooltip = document.createElement("div");
  tooltip.id = "explainTooltip";
  tooltip.className = "explain-tooltip";
  tooltip.innerHTML = `<button class="explain-btn">💡 解释</button>`;
  tooltip.style.display = "none";
  document.body.appendChild(tooltip);

  let selectedText = "";

  // Interacting with Explain must preserve the transcript selection and stay
  // isolated from document/row click behavior.
  tooltip.addEventListener("mousedown", (event) => {
    event.preventDefault();
    event.stopPropagation();
  });
  tooltip.addEventListener("mouseup", (event) => {
    event.stopPropagation();
  });
  tooltip.addEventListener("click", (event) => {
    event.stopPropagation();
  });

  // Listen for text selection
  document.addEventListener("mouseup", (e) => {
    const selection = window.getSelection();
    const text = selection.toString().trim();

    // Only show if selecting within transcript
    const isInTranscript = transcriptList.contains(selection.anchorNode);

    // Allow any selection length (removed 10+ char requirement)
    if (text.length > 0 && isInTranscript) {
      selectedText = text;

      // Position the tooltip near the selection
      const range = selection.getRangeAt(0);
      const rect = range.getBoundingClientRect();

      tooltip.style.display = "block";
      tooltip.style.top = `${rect.bottom + window.scrollY + 8}px`;
      tooltip.style.left = `${rect.left + rect.width / 2}px`;
    } else {
      tooltip.style.display = "none";
    }
  });

  // Hide tooltip when clicking elsewhere
  document.addEventListener("mousedown", (e) => {
    if (!tooltip.contains(e.target)) {
      tooltip.style.display = "none";
    }
  });

  // Handle explain button click
  tooltip
    .querySelector(".explain-btn")
    .addEventListener("click", async (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (!selectedText) return;

      tooltip.style.display = "none";
      await showExplanation(selectedText);
    });
}

/**
 * Shows the explanation modal and fetches it from the configured AI provider.
 */
async function showExplanation(selectedText) {
  // Create modal
  const modal = document.createElement("div");
  modal.id = "explainModal";
  modal.className = "explain-modal-overlay";
  modal.innerHTML = `
    <div class="explain-modal">
      <div class="explain-modal-header">
        <div class="explain-modal-title">解释</div>
        <button class="explain-modal-close" id="closeExplain">✕</button>
      </div>
      <div class="explain-selected-text">"${escapeHtml(selectedText.substring(0, 200))}${selectedText.length > 200 ? "..." : ""}"</div>
      <div class="explain-modal-content" id="explanationContent">
        <div class="explain-loading">
          <div class="loading-bar"></div>
          <span>正在分析…</span>
        </div>
      </div>
    </div>
  `;

  document.body.appendChild(modal);

  // Close handlers
  document
    .getElementById("closeExplain")
    .addEventListener("click", () => modal.remove());
  modal.addEventListener("click", (e) => {
    if (e.target === modal) modal.remove();
  });

  // Get some context around the selection from the transcript
  const transcriptContext = getTranscriptContext(selectedText);

  // Fetch explanation
  try {
    const result = await chrome.runtime.sendMessage({
      action: "explainSelection",
      selectedText: selectedText,
      transcriptContext: transcriptContext,
      videoTitle: currentVideoTitle,
    });

    const contentDiv = document.getElementById("explanationContent");
    if (result.success) {
      contentDiv.innerHTML = `<div class="explain-text">${escapeHtml(result.explanation).replace(/\n\n/g, "</p><p>").replace(/\n/g, "<br>")}</div>`;
    } else {
      contentDiv.innerHTML = `<div class="explain-error">获取解释失败：${escapeHtml(result.error)}</div>`;
    }
  } catch (error) {
    const contentDiv = document.getElementById("explanationContent");
    contentDiv.innerHTML = `<div class="explain-error">错误：${escapeHtml(error.message)}</div>`;
  }
}

/**
 * Gets surrounding context from the transcript for the selected text.
 */
function getTranscriptContext(selectedText) {
  const fullText = currentTranscriptText || "";
  const index = fullText.indexOf(selectedText);

  if (index === -1) return "";

  // Get 200 chars before and after
  const start = Math.max(0, index - 200);
  const end = Math.min(fullText.length, index + selectedText.length + 200);

  return fullText.substring(start, end);
}

// ============================================================
// CACHING
// ============================================================

/**
 * Saves the current digest results to persistent local storage.
 * Results survive browser restarts — reopening the same video loads from cache
 * without consuming API tokens.
 * Cache expires after 30 days. Oldest entries evicted when > 20 videos cached.
 */
async function saveToCache(videoId) {
  if (!videoId || !currentTranscript) return;

  try {
    // Persist semantic-segment translations for this video.
    const paragraphCacheForVideo = {};
    for (const [key, value] of transcriptParagraphCache.entries()) {
      if (key.startsWith(`${videoId}:`)) {
        paragraphCacheForVideo[key] = value;
      }
    }

    // Merge with the existing cache entry. The background persists a completed
    // analysis on its own (so it survives the panel closing), and this instance
    // may not have loaded that analysis into memory yet when another save lands
    // (e.g. a translation batch finishing). Never clobber cached data we don't
    // currently hold in memory.
    const cacheKey = `digest_${videoId}`;
    const stored = await chrome.storage.local.get(cacheKey);
    const existing = stored[cacheKey] || {};

    const cacheData = {
      ...existing,
      analysis: currentAnalysis ?? existing.analysis ?? null, // May be null if not yet analyzed
      transcript: currentTranscript ?? existing.transcript ?? null,
      transcriptText: currentTranscriptText ?? existing.transcriptText ?? null,
      transcriptTimestamped:
        currentTranscriptTimestamped ?? existing.transcriptTimestamped ?? null,
      transcriptLanguage:
        currentTranscriptLanguage ?? existing.transcriptLanguage ?? null,
      transcriptSource:
        currentTranscriptSource || existing.transcriptSource || "bilibili",
      videoTitle: currentVideoTitle || existing.videoTitle || "",
      channelName: currentChannelName || existing.channelName || "",
      videoDescription:
        currentVideoDescription || existing.videoDescription || "",
      videoDuration:
        currentVideoDuration || existing.videoDuration || 0,
      paragraphCache: paragraphCacheForVideo,
      timestamp: Date.now(),
    };

    await chrome.storage.local.set({ [cacheKey]: cacheData });
    debugLog(
      "Saved to cache:",
      videoId,
      currentAnalysis ? "(with analysis)" : "(transcript only)",
    );

    // Evict old entries if we have more than 20 videos cached
    await evictOldCacheEntries(20);
  } catch (error) {
    console.error("Cache save error:", error);
  }
}

/**
 * Keeps the cache from growing unbounded.
 * Removes the oldest entries when we exceed maxEntries videos.
 *
 * @param {number} maxEntries - Maximum number of cached videos to keep
 */
async function evictOldCacheEntries(maxEntries) {
  try {
    const allData = await chrome.storage.local.get(null);
    let digestKeys = Object.keys(allData).filter((k) =>
      k.startsWith("digest_"),
    );
    const THIRTY_DAYS = 30 * 24 * 60 * 60 * 1000;
    const cacheKeys = Object.keys(allData).filter(
      (key) =>
        key.startsWith("digest_") ||
        key.startsWith("asr_") ||
        key.startsWith("chat_"),
    );
    const expired = cacheKeys.filter((key) => {
      const timestamp =
        Number(allData[key]?.timestamp || allData[key]?.updatedAt) || 0;
      return Date.now() - timestamp > THIRTY_DAYS;
    });
    if (expired.length) {
      const expiredSet = new Set(expired);
      expired
        .filter((key) => key.startsWith("digest_"))
        .forEach((digestKey) => {
          const videoId = digestKey.replace(/^digest_/, "");
          for (const companionKey of [
            `asr_${videoId}`,
            `chat_${videoId}`,
          ]) {
            if (allData[companionKey]) expiredSet.add(companionKey);
          }
        });
      await chrome.storage.local.remove([...expiredSet]);
      digestKeys = digestKeys.filter((key) => !expiredSet.has(key));
    }

    if (digestKeys.length <= maxEntries) return;

    // Sort by timestamp (oldest first) and remove excess
    const sorted = digestKeys
      .map((k) => ({ key: k, ts: allData[k]?.timestamp || 0 }))
      .sort((a, b) => a.ts - b.ts);

    const toRemove = sorted
      .slice(0, sorted.length - maxEntries)
      .map((e) => e.key);
    if (toRemove.length > 0) {
      const companionKeys = toRemove.flatMap((digestKey) => {
        const videoId = digestKey.replace(/^digest_/, "");
        return [`asr_${videoId}`, `chat_${videoId}`].filter(
          (key) => allData[key],
        );
      });
      const keysToRemove = [...new Set([...toRemove, ...companionKeys])];
      await chrome.storage.local.remove(keysToRemove);
      debugLog(
        `[Bilibili Digest] Evicted ${keysToRemove.length} old cache entries`,
      );
    }
  } catch (error) {
    console.error("Cache eviction error:", error);
  }
}

/**
 * Loads digest results from persistent local storage.
 * Returns null if not cached or expired (30-day expiry).
 */
async function loadFromCache(videoId) {
  if (!videoId) return null;

  try {
    const result = await chrome.storage.local.get(`digest_${videoId}`);
    const cached = result[`digest_${videoId}`];

    if (!cached) return null;

    // Cache expires after 30 days
    const THIRTY_DAYS = 30 * 24 * 60 * 60 * 1000;
    if (Date.now() - cached.timestamp > THIRTY_DAYS) {
      await chrome.storage.local.remove([
        `digest_${videoId}`,
        `asr_${videoId}`,
        chatStorageKey(videoId),
      ]);
      return null;
    }

    return cached;
  } catch (error) {
    console.error("Cache load error:", error);
    return null;
  }
}

/**
 * Updates the cache after enhance or translation operations.
 */
async function updateCache() {
  if (currentVideoId) {
    await saveToCache(currentVideoId);
  }
}

// ============================================================
// NOTES
// ============================================================

/**
 * Loads and renders notes from storage.
 * @param {string|null} videoId - Filter by video ID, or null for all notes
 */
async function loadNotes(videoId) {
  try {
    const result = await chrome.runtime.sendMessage({
      action: "getNotes",
      videoId: videoId,
    });

    if (result.success) {
      renderNotes(result.notes, videoId);
    }
  } catch (error) {
    console.error("[Bilibili Digest Panel] Load notes error:", error);
  }
}

/**
 * Renders the notes list in the Notes tab.
 */
function renderNotes(notes, filteredVideoId) {
  const notesList = document.getElementById("notesList");
  const notesIntro = document.getElementById("notesIntro");

  if (!notesList) return;

  notesList.innerHTML = "";

  if (!notes || notes.length === 0) {
    notesIntro.style.display = "block";
    notesIntro.textContent = filteredVideoId
      ? "这个视频还没有笔记。将鼠标移到视频上，点击“记笔记”按钮即可保存。"
      : "还没有保存任何笔记。将鼠标移到视频上，点击“记笔记”按钮即可保存。";
    return;
  }

  notesIntro.style.display = "none";

  notes.forEach((note) => {
    const noteEl = document.createElement("div");
    noteEl.className = "note-item";
    noteEl.innerHTML = `
      <div class="note-header">
        <span class="note-timestamp" data-url="${escapeHtml(note.timestampedUrl)}" data-seconds="${Number(note.timestampSeconds) || 0}">${escapeHtml(note.timestamp)}</span>
        ${!filteredVideoId ? `<span class="note-video-title">${escapeHtml(note.videoTitle)}</span>` : ""}
        <button class="note-delete" data-id="${escapeHtml(note.id)}" title="删除笔记">✕</button>
      </div>
      <div class="note-text">"${escapeHtml(note.text)}"</div>
      <div class="note-actions">
        <button class="note-action-btn note-copy-text">⧉ 复制文本</button>
        <button class="note-action-btn note-copy-link" data-url="${escapeHtml(note.timestampedUrl)}">🔗 复制时间戳</button>
        <button class="note-action-btn note-play" data-seconds="${Number(note.timestampSeconds) || 0}">▶ 播放</button>
      </div>
    `;

    // Timestamp click - play from this point (in this tab or a new one)
    noteEl.querySelector(".note-timestamp").addEventListener("click", () => {
      playNote(note);
    });

    // Delete button
    noteEl
      .querySelector(".note-delete")
      .addEventListener("click", async (e) => {
        e.stopPropagation();
        await deleteNote(note.id);
        loadNotes(filteredVideoId);
      });

    // Copy text button — copies just the note's text
    noteEl
      .querySelector(".note-copy-text")
      .addEventListener("click", async () => {
        try {
          await navigator.clipboard.writeText(note.text);
          const btn = noteEl.querySelector(".note-copy-text");
          btn.textContent = "✓ 已复制！";
          setTimeout(() => {
            btn.textContent = "⧉ 复制文本";
          }, 2000);
        } catch (err) {
          console.error("Copy failed:", err);
        }
      });

    // Copy timestamp button — copies the timestamped Bilibili link
    noteEl
      .querySelector(".note-copy-link")
      .addEventListener("click", async () => {
        try {
          await navigator.clipboard.writeText(note.timestampedUrl);
          const btn = noteEl.querySelector(".note-copy-link");
          btn.textContent = "✓ 已复制！";
          setTimeout(() => {
            btn.textContent = "🔗 复制时间戳";
          }, 2000);
        } catch (err) {
          console.error("Copy failed:", err);
        }
      });

    // Play button (in this tab if it's the current video, else a new tab)
    noteEl.querySelector(".note-play").addEventListener("click", () => {
      playNote(note);
    });

    notesList.appendChild(noteEl);
  });
}

/**
 * Deletes a note by ID.
 */
async function deleteNote(noteId) {
  try {
    await chrome.runtime.sendMessage({
      action: "deleteNote",
      noteId: noteId,
    });
  } catch (error) {
    console.error("[Bilibili Digest Panel] Delete note error:", error);
  }
}

// ============================================================
// AUTO-SCROLL — Follow video playback in transcript
// ============================================================
// While a video plays, the transcript automatically scrolls to show which
// 30-second chunk is currently being spoken. If the user manually scrolls
// (e.g., to read ahead), auto-scroll pauses and a "Follow playback" button
// appears so they can resume it. Highlight always stays active regardless.

/**
 * Starts polling the video's current time and highlighting/scrolling
 * to the matching transcript entry.
 */
function startPlaybackTracking() {
  if (!currentTranscript || !currentTranscript.length) return;

  // Don't restart if already tracking (preserves user's auto-scroll state)
  if (autoScrollInterval) return;

  autoScrollEnabled = true;
  document.getElementById("followPlaybackBtn").style.display = "none";

  // Poll video time every 500ms
  autoScrollInterval = setInterval(() => playbackTrackingTick(), 500);

  // Listen for manual scrolls on the content area
  const contentArea = document.getElementById("contentArea");
  contentArea.removeEventListener("scroll", onContentAreaScroll);
  contentArea.addEventListener("scroll", onContentAreaScroll);
}

/**
 * Stops playback tracking entirely. Called when leaving transcript tab,
 * starting a new digest, or leaving results state.
 */
function stopPlaybackTracking() {
  if (autoScrollInterval) {
    clearInterval(autoScrollInterval);
    autoScrollInterval = null;
  }
  autoScrollEnabled = true; // Reset for next time
  lastAutoScrollTime = 0;
  document.getElementById("followPlaybackBtn").style.display = "none";

  // Remove active highlights
  document
    .querySelectorAll(".transcript-entry.active-playback")
    .forEach((el) => {
      el.classList.remove("active-playback");
    });
}

/**
 * One tick of the playback tracker. Gets current video time from the
 * Bilibili tab and highlights + scrolls to the matching transcript entry.
 */
async function playbackTrackingTick() {
  try {
    const result = await chrome.runtime.sendMessage({
      action: "relayToContent",
      payload: { action: "getCurrentTime" },
    });

    if (!result.success || !result.response) return;

    const currentTime = result.response.currentTime || 0;
    highlightActiveEntry(currentTime);
  } catch (error) {
    // Silently ignore — Bilibili tab might be closed or navigated away
  }
}

/**
 * Scrolls the transcript to the entry currently being spoken (the one
 * carrying the active-playback highlight). Returns false if nothing is
 * highlighted yet. Stamps lastAutoScrollTime BEFORE scrolling so the scroll
 * events from our own smooth animation aren't mistaken for the user
 * scrolling away (which would re-disable auto-scroll immediately).
 */
function scrollToActiveEntry() {
  const activeEntry = document.querySelector(
    "#transcriptList .transcript-entry.active-playback",
  );
  if (!activeEntry) return false;

  lastAutoScrollTime = Date.now();
  activeEntry.scrollIntoView({ behavior: "smooth", block: "center" });
  return true;
}

/**
 * Finds the transcript entry matching the current playback time,
 * highlights it, and scrolls to it (if auto-scroll is enabled).
 *
 * @param {number} currentSeconds - Current video playback time in seconds
 */
function highlightActiveEntry(currentSeconds) {
  const transcriptList = document.getElementById("transcriptList");
  if (!transcriptList) return;

  const entries = transcriptList.querySelectorAll(".transcript-entry");
  if (entries.length === 0) return;

  // Find the entry whose time range contains the current playback time
  let activeEntry = null;
  entries.forEach((entry, index) => {
    const entrySeconds = parseInt(entry.dataset.seconds);
    const nextEntry = entries[index + 1];
    const nextSeconds = nextEntry
      ? parseInt(nextEntry.dataset.seconds)
      : Infinity;

    if (currentSeconds >= entrySeconds && currentSeconds < nextSeconds) {
      activeEntry = entry;
    }
  });

  if (!activeEntry) return;

  // Skip if this entry is already highlighted (no DOM thrashing)
  if (activeEntry.classList.contains("active-playback")) return;

  // Remove old highlight, add new one
  entries.forEach((e) => e.classList.remove("active-playback"));
  activeEntry.classList.add("active-playback");

  // Only scroll if auto-scroll is enabled
  if (autoScrollEnabled) {
    lastAutoScrollTime = Date.now();
    activeEntry.scrollIntoView({ behavior: "smooth", block: "center" });
  }
}

/**
 * Scroll event handler for the content area.
 * Detects manual scrolling and disables auto-scroll so the user
 * can read at their own pace without being yanked back.
 */
function onContentAreaScroll() {
  // Ignore scroll events within 1 second of a programmatic scroll
  // (smooth scroll animations can last longer than a simple boolean flag)
  if (Date.now() - lastAutoScrollTime < 1000) return;

  // User scrolled manually — disable auto-scroll and show the button
  if (autoScrollEnabled && autoScrollInterval) {
    autoScrollEnabled = false;
    document.getElementById("followPlaybackBtn").style.display = "block";
  }
}

// ============================================================
// TRANSCRIPT MODE UI — Original / Chinese / aligned bilingual
// ============================================================

/**
 * Translation target is the "opposite" of the source subtitles: Chinese
 * sources translate to English, English sources to Simplified Chinese.
 */
function getTranslationTargetLanguage() {
  const source = String(currentTranscriptLanguage || "").toLowerCase();
  return /^zh/.test(source) ? "en" : "zh";
}

function getLanguageDisplayName(language) {
  const normalized = String(language || "").toLowerCase();
  if (/^zh/.test(normalized)) return "中文";
  if (/^en/.test(normalized)) return "英文";
  if (/^ja/.test(normalized)) return "日文";
  if (/^ko/.test(normalized)) return "韩文";
  if (/^ru/.test(normalized)) return "俄文";
  if (/^ar/.test(normalized)) return "阿拉伯文";
  return "原文";
}

function applyTranscriptModeLabels() {
  const sourceLabel = getLanguageDisplayName(currentTranscriptLanguage);
  const targetLabel = getLanguageDisplayName(
    getTranslationTargetLanguage(),
  );
  const labels = {
    original: sourceLabel,
    translated: targetLabel,
    bilingual: "双语",
  };

  document.querySelectorAll(".transcript-mode-btn").forEach((button) => {
    const mode = button.dataset.transcriptMode;
    if (labels[mode]) button.textContent = labels[mode];
  });
  const control = document.getElementById("transcriptModeControl");
  if (control) {
    control.setAttribute(
      "aria-label",
      `${sourceLabel}、${targetLabel}或双语字幕`,
    );
  }
}

function getActiveTranscriptSegments() {
  return groupTranscriptEntries(currentTranscript || []);
}

function transcriptTranslationCacheKey(segment) {
  return `${currentVideoId}:${getTranslationTargetLanguage()}:semantic:${segment.id}`;
}

function setTranscriptModeButtons(mode) {
  document.querySelectorAll(".transcript-mode-btn").forEach((button) => {
    const active = button.dataset.transcriptMode === mode;
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", String(active));
  });
}

async function handleTranscriptModeChange(mode) {
  if (!["original", "translated", "bilingual"].includes(mode)) return;
  if (mode === currentTranscriptMode) return;

  currentTranscriptMode = mode;
  translationGeneration += 1;
  translationWorkCount = 0;
  setTranslatingSpinner(false);
  if (transcriptScrollObserver) transcriptScrollObserver.disconnect();
  transcriptScrollObserver = null;
  setTranscriptModeButtons(mode);

  if (mode === "original") {
    renderTranscript();
    return;
  }

  await translateTranscript();
}

function renderTranscriptSegmentContent(segment, mode, translated, error) {
  const original = renderSubtitleInlineMarkup(segment.text);
  let translationHtml = "";
  if (translated) {
    translationHtml = renderSubtitleInlineMarkup(translated);
  } else if (error) {
    translationHtml = `${escapeHtml(error)}<button class="translation-retry-btn" type="button">重试</button>`;
  } else {
    translationHtml = "正在翻译…";
  }

  if (mode === "bilingual") {
    return `<span class="transcript-copy"><span class="transcript-original">${original}</span><span class="transcript-translation ${translated ? "" : error ? "translation-error" : "translation-pending"}">${translationHtml}</span></span>`;
  }

  return `<span class="transcript-copy"><span class="transcript-translation ${translated ? "" : error ? "translation-error" : "translation-pending"}">${translationHtml}</span></span>`;
}

function renderTranscriptModeRows(segments, mode) {
  const transcriptList = document.getElementById("transcriptList");
  if (!transcriptList) return [];
  applyTranscriptModeLabels();
  transcriptList.innerHTML = "";

  const existingBadge = document.getElementById("transcriptSourceBadge");
  if (existingBadge) existingBadge.remove();
  const badge = document.createElement("div");
  badge.id = "transcriptSourceBadge";
  badge.className = "transcript-source-badge";
  const sourceLabel =
    currentTranscriptSource === "deepseek-asr"
      ? "DeepSeek 语音识别"
      : "来自视频字幕";
  const sourceLanguageLabel = getLanguageDisplayName(
    currentTranscriptLanguage,
  );
  const targetLanguageLabel = getLanguageDisplayName(
    getTranslationTargetLanguage(),
  );
  const modeLabel =
    mode === "bilingual"
      ? `${sourceLanguageLabel} + ${targetLanguageLabel}`
      : `${targetLanguageLabel} · 由${sourceLanguageLabel}翻译`;
  const sourceDot =
    currentTranscriptSource === "deepseek-asr"
      ? "source-dot--ai"
      : "source-dot--subs";
  badge.innerHTML = `<span class="source-dot ${sourceDot}"></span> ${sourceLabel} · ${modeLabel}`;
  transcriptList.parentElement.insertBefore(badge, transcriptList);

  const rows = [];
  segments.forEach((segment, index) => {
    const div = document.createElement("div");
    const cached = transcriptParagraphCache.get(
      transcriptTranslationCacheKey(segment),
    );
    div.className = `transcript-entry ${cached ? "translated" : "translating"}`;
    div.dataset.seconds = segment.start;
    div.dataset.segmentId = segment.id;
    div.dataset.segmentIndex = index;

    const minutes = Math.floor(segment.start / 60);
    const seconds = Math.floor(segment.start % 60);
    const timestamp = `${minutes}:${String(seconds).padStart(2, "0")}`;
    div.innerHTML = `
      <span class="transcript-time">${timestamp}</span>
      ${renderTranscriptSegmentContent(segment, mode, cached, "")}
    `;
    div.addEventListener("click", (event) =>
      seekFromTranscriptEntryClick(event, segment.start),
    );
    transcriptList.appendChild(div);
    rows.push(div);
  });

  startPlaybackTracking();
  return rows;
}

/**
 * Rebuilds a provider response in source order. Unknown IDs are ignored and
 * missing IDs remain explicit errors, never positional guesses.
 */
function alignTranslatedSegmentBatch(sourceSegments, responseSegments) {
  const translatedById = new Map();
  if (Array.isArray(responseSegments)) {
    responseSegments.forEach((item) => {
      if (!item || typeof item.id !== "string" || typeof item.text !== "string")
        return;
      const text = item.text.trim();
      if (text && !translatedById.has(item.id)) {
        translatedById.set(item.id, text);
      }
    });
  }

  return sourceSegments.map((segment) => ({
    id: segment.id,
    text: translatedById.get(segment.id) || "",
    error: translatedById.has(segment.id) ? "" : "Translation unavailable.",
  }));
}

function updateTranslatedRow(segment, index, alignedItem, generation) {
  if (generation !== translationGeneration) return;
  const row = document.querySelector(
    `.transcript-entry[data-segment-id="${CSS.escape(segment.id)}"]`,
  );
  if (!row) return;

  if (alignedItem.text) {
    transcriptParagraphCache.set(
      transcriptTranslationCacheKey(segment),
      alignedItem.text,
    );
  }

  const copy = row.querySelector(".transcript-copy");
  if (copy) {
    copy.outerHTML = renderTranscriptSegmentContent(
      segment,
      currentTranscriptMode,
      alignedItem.text,
      alignedItem.error,
    );
  }
  row.classList.toggle("translated", !!alignedItem.text);
  row.classList.toggle("translating", false);
  row.classList.toggle("translation-failed", !alignedItem.text);

  const retry = row.querySelector(".translation-retry-btn");
  if (retry) {
    ["mousedown", "mouseup"].forEach((eventName) => {
      retry.addEventListener(eventName, (event) => {
        event.preventDefault();
        event.stopPropagation();
      });
    });
    retry.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      retryTranslationSegment(index, generation);
    });
  }
}

let activeTranslationQueue = null;

async function requestTranscriptTranslationBatch(
  indices,
  segments,
  generation,
  videoId,
  mode,
) {
  const sourceBatch = indices.map((index) => segments[index]);
  setTranslatingSpinner(true);
  try {
    const result = await sendTranslationMessage({
      action: "translateContent",
      content: {
        segments: sourceBatch.map(({ id, text }) => ({ id, text })),
      },
      contentType: "transcriptBatch",
      targetLanguage: getTranslationTargetLanguage(),
      videoTitle: currentVideoTitle,
    });

    const isStale =
      generation !== translationGeneration ||
      videoId !== currentVideoId ||
      mode !== currentTranscriptMode;
    if (isStale) return;

    const responseSegments = result?.success
      ? result.translatedContent?.segments
      : [];
    const aligned = alignTranslatedSegmentBatch(sourceBatch, responseSegments);
    aligned.forEach((item, batchIndex) => {
      if (!result?.success) {
        item.error = result?.error || "Translation failed.";
      }
      updateTranslatedRow(
        sourceBatch[batchIndex],
        indices[batchIndex],
        item,
        generation,
      );
    });
    await updateCache();
  } catch (error) {
    if (generation !== translationGeneration) return;
    sourceBatch.forEach((segment, batchIndex) => {
      updateTranslatedRow(
        segment,
        indices[batchIndex],
        { id: segment.id, text: "", error: error.message || "Translation failed." },
        generation,
      );
    });
  } finally {
    setTranslatingSpinner(false);
  }
}

function retryTranslationSegment(index, generation) {
  if (generation !== translationGeneration || !activeTranslationQueue) return;
  const row = document.querySelector(
    `.transcript-entry[data-segment-index="${index}"]`,
  );
  if (row) {
    row.classList.add("translating");
    row.classList.remove("translation-failed");
    const translation = row.querySelector(".transcript-translation");
    if (translation) {
      translation.className = "transcript-translation translation-pending";
      translation.textContent = "正在重试…";
    }
  }
  activeTranslationQueue.enqueue(index, true);
}

/**
 * Renders immediately, translates the first small batch, then observes the
 * remaining rows. Batches are sequential so the provider is never flooded.
 */
async function translateTranscript() {
  const segments = getActiveTranscriptSegments();
  if (!segments.length || currentTranscriptMode === "original") return;

  translationGeneration += 1;
  const generation = translationGeneration;
  const videoId = currentVideoId;
  const mode = currentTranscriptMode;
  if (transcriptScrollObserver) transcriptScrollObserver.disconnect();

  const rows = renderTranscriptModeRows(segments, mode);
  const queue = [];
  const queued = new Set();
  let processing = false;

  const processNext = async () => {
    if (processing || queue.length === 0 || generation !== translationGeneration)
      return;
    processing = true;
    const indices = queue.splice(0, 3);
    indices.forEach((index) => queued.delete(index));
    try {
      await requestTranscriptTranslationBatch(
        indices,
        segments,
        generation,
        videoId,
        mode,
      );
    } finally {
      processing = false;
      if (queue.length && generation === translationGeneration) processNext();
    }
  };

  const enqueue = (index, force = false) => {
    if (!Number.isInteger(index) || !segments[index]) return;
    const cached = transcriptParagraphCache.has(
      transcriptTranslationCacheKey(segments[index]),
    );
    if ((!force && cached) || queued.has(index)) return;
    queue.push(index);
    queued.add(index);
    // Let all entries reported in the same viewport turn collect before the
    // worker starts, producing one small contextual multi-segment request.
    Promise.resolve().then(processNext);
  };
  activeTranslationQueue = { enqueue };

  transcriptScrollObserver = new IntersectionObserver(
    (observerEntries) => {
      observerEntries
        .filter((entry) => entry.isIntersecting)
        .sort(
          (a, b) =>
            Number(a.target.dataset.segmentIndex) -
            Number(b.target.dataset.segmentIndex),
        )
        .forEach((entry) => enqueue(Number(entry.target.dataset.segmentIndex)));
    },
    {
      root: document.getElementById("contentArea"),
      rootMargin: "320px 0px",
      threshold: 0,
    },
  );

  rows.forEach((row, index) => {
    if (!row.classList.contains("translated")) transcriptScrollObserver.observe(row);
    if (index < 3) enqueue(index);
  });
}

function setTranslatingSpinner(show) {
  if (show) translationWorkCount += 1;
  else translationWorkCount = Math.max(0, translationWorkCount - 1);
  const isTranslating = translationWorkCount > 0;
  const spinner = document.getElementById("langSpinner");
  if (spinner) spinner.classList.toggle("visible", isTranslating);
}

// Pure helpers are exposed for the repository's Node tests. The extension does
// not read this object at runtime.
globalThis.__YTD_TRANSCRIPT_TESTING__ = {
  sendTranslationMessage,
  groupTranscriptEntries,
  splitOversizedThought,
  alignTranslatedSegmentBatch,
  renderSubtitleInlineMarkup,
  renderTranscriptSegmentContent,
  buildMindMapModel,
  renderMindMap,
};

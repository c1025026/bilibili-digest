/**
 * CONTENT SCRIPT
 *
 * This script runs ON the Bilibili page itself. It can see and modify
 * the Bilibili page DOM (the HTML elements).
 *
 * It handles:
 * 1. Extracting video info (title, UP 主 name) from the page
 * 2. Adding a "摘要" button to Bilibili's action bar
 * 3. Adding a floating "记笔记" button on the video player
 *
 * Think of it like a robot sitting inside the Bilibili tab,
 * reading the page and making small visual changes.
 */

const DEBUG = false;
const debugLog = (...args) => {
  if (DEBUG) console.log(...args);
};

// ============================================================
// GLOBAL STATE
// ============================================================

let bldNoteButton = null;
let bldNoteButtonTimer = null;
let bldNoteKeyboardListenerAdded = false;
let bldNoteButtonRetryTimer = null;
let bldDigestButton = null;
let digestButtonObserver = null;
let digestButtonReconcileTimer = null;
let digestButtonResizeListenerAdded = false;

/**
 * True on Bilibili watch pages: https://www.bilibili.com/video/BV...
 */
function isBilibiliVideoPage() {
  return /^\/video\/BV[0-9A-Za-z]+/.test(window.location.pathname);
}

// ============================================================
// INITIALIZATION
// ============================================================

/**
 * When the page loads, inject our Digest button and Note button.
 * We wait a bit for Bilibili's UI to fully render.
 */
function init() {
  // Register the global "n" keyboard shortcut once
  if (!bldNoteKeyboardListenerAdded) {
    document.addEventListener("keydown", handleNoteKeyboardShortcut);
    bldNoteKeyboardListenerAdded = true;
  }

  // Try to inject the buttons immediately
  injectDigestButton();
  tryInjectNoteButton();

  // Also set up an observer to handle Bilibili's dynamic content loading
  setupButtonObserver();
  setupDigestButtonResizeListener();
}

/**
 * Attempts to inject the note button. If the player container isn't ready yet,
 * retry a few times with a short delay. Bilibili renders the player asynchronously
 * after navigation, so a single immediate attempt can miss it.
 */
function tryInjectNoteButton() {
  if (!isBilibiliVideoPage()) return;

  // Clear any existing retry so we don't stack timers
  if (bldNoteButtonRetryTimer) {
    clearInterval(bldNoteButtonRetryTimer);
    bldNoteButtonRetryTimer = null;
  }

  let attempts = 0;
  const maxAttempts = 30; // ~3 seconds of retrying

  function attempt() {
    attempts++;
    const playerContainer = document.querySelector(
      ".bpx-player-container, #bilibili-player, .bpx-player-video-wrap",
    );

    if (playerContainer) {
      injectNoteButton();
      if (bldNoteButtonRetryTimer) {
        clearInterval(bldNoteButtonRetryTimer);
        bldNoteButtonRetryTimer = null;
      }
      return;
    }

    if (attempts >= maxAttempts) {
      debugLog(
        "[Bilibili Digest Content] Player container not found after retries, giving up",
      );
      if (bldNoteButtonRetryTimer) {
        clearInterval(bldNoteButtonRetryTimer);
        bldNoteButtonRetryTimer = null;
      }
    }
  }

  attempt();
  if (!bldNoteButton || !bldNoteButton.isConnected) {
    bldNoteButtonRetryTimer = setInterval(attempt, 100);
  }
}

// Run init when DOM is ready
if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", init);
} else {
  init();
}

// ============================================================
// MESSAGE HANDLING
// ============================================================

/**
 * Listen for messages from the side panel or background script.
 * When they ask for video info, we read it from the page.
 * When they send key moments, we highlight them on the progress bar.
 */
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  debugLog("[Bilibili Digest Content] Received message:", message.action, message);

  if (message.action === "getVideoInfo") {
    // Read video title and channel name from the page
    const info = extractVideoInfo();
    debugLog("[Bilibili Digest Content] Returning video info:", info);
    sendResponse(info);
    return false; // Synchronous response
  }

  if (message.action === "highlightMoments") {
    // Key moment markers disabled — chapters are shown in the side panel only.
    sendResponse({ success: true });
    return false;
  }

  if (message.action === "getCurrentTime") {
    // Return the current video playback time (used by auto-scroll)
    const video = document.querySelector("video");
    sendResponse({
      currentTime: video ? Math.floor(video.currentTime) : 0,
      paused: video ? video.paused : true,
    });
    return false;
  }

  if (message.action === "seekTo") {
    // Jump the video to a specific timestamp
    debugLog("[Bilibili Digest Content] Seeking to:", message.seconds);
    seekToTimestamp(message.seconds);
    sendResponse({ success: true });
    return false;
  }

  if (message.action === "showNoteSavedFeedback") {
    // Show brief feedback that note was saved
    showNoteSavedToast(message.note);
    sendResponse({ success: true });
    return false;
  }

  // Unknown action - still send a response to prevent hanging
  debugLog("[Bilibili Digest Content] Unknown action:", message.action);
  sendResponse({ success: false, error: "Unknown action" });
  return false;
});

// ============================================================
// DIGEST BUTTON INJECTION
// ============================================================

/**
 * Injects a "摘要" button into Bilibili's action bar.
 * The button appears next to 点赞/投币/收藏/分享 etc. below the video.
 *
 * When clicked, it opens the Bilibili Digest side panel.
 */
function isVisibleDigestHost(element) {
  if (!element || !element.isConnected) return false;

  const rect = element.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;

  const style = window.getComputedStyle(element);
  return style.display !== "none" && style.visibility !== "hidden";
}

/**
 * Bilibili can keep hidden copies of its responsive action toolbar in the DOM.
 * querySelector() can return one of those 0x0 copies before the toolbar the
 * viewer can actually see, so inspect every candidate and resolve the native
 * button group inside the visible action row for the current video.
 */
function findDigestButtonHost() {
  const directCandidates = Array.from(
    document.querySelectorAll(".video-toolbar-left"),
  ).filter(isVisibleDigestHost);
  if (directCandidates.length > 0) return directCandidates[0];

  return (
    Array.from(document.querySelectorAll(".video-toolbar")).find(
      isVisibleDigestHost,
    ) || null
  );
}

function createDigestButton() {
  const digestButton = document.createElement("button");
  digestButton.id = "bld-digest-button";
  digestButton.type = "button";
  digestButton.setAttribute("aria-label", "打开 Bilibili Digest");
  digestButton.innerHTML = `
    <span class="bld-digest-icon" style="font-size: 11px;">◈</span>
    <span class="bld-digest-label">摘要</span>
  `;

  // Style the button - rounded pill in our terracotta accent, sized to sit
  // comfortably among Bilibili's native action buttons.
  digestButton.style.cssText = `
    display: inline-flex;
    align-items: center;
    gap: 7px;
    padding: 0 18px;
    height: 36px;
    border: none;
    border-radius: 18px;
    background: #c8674f;
    color: white;
    font-family: "PingFang SC", "Microsoft YaHei", system-ui, sans-serif;
    font-size: 14px;
    font-weight: 600;
    cursor: pointer;
    margin-right: 8px;
    transition: background 0.2s, transform 0.1s, box-shadow 0.2s;
    box-shadow: 0 2px 8px rgba(200, 103, 79, 0.3);
    flex: 0 0 auto;
    align-self: center;
    width: max-content;
    min-width: max-content;
    max-width: max-content;
    white-space: nowrap;
  `;

  
  digestButton.addEventListener("mouseenter", () => {
    digestButton.style.background = "#b25742";
    digestButton.style.transform = "scale(1.02)";
  });

  digestButton.addEventListener("mouseleave", () => {
    digestButton.style.background = "#c8674f";
    digestButton.style.transform = "scale(1)";
  });

  // Click handler — open the side panel
  digestButton.addEventListener("click", async (e) => {
    e.preventDefault();
    e.stopPropagation();

    debugLog("[Bilibili Digest] Digest button clicked");

    // Send message to background script to open side panel
    try {
      const result = await chrome.runtime.sendMessage({
        action: "openSidePanel",
      });
      debugLog("[Bilibili Digest] openSidePanel response:", result);
    } catch (err) {
      console.error("[Bilibili Digest] Failed to open side panel:", err);
    }
  });

  bldDigestButton = digestButton;
  return digestButton;
}

/**
 * Reconciles the Digest button with Bilibili's currently visible action row.
 * This is intentionally idempotent because Bilibili rebuilds its watch page
 * during navigation and at responsive breakpoints.
 */
function positionDigestButton() {
  const wrap = document.getElementById("bld-digest-wrap");
  if (!wrap) return false;

  const host = findDigestButtonHost();
  if (!host) {
    wrap.style.display = "none";
    return false;
  }

  const rect = host.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) {
    wrap.style.display = "none";
    return false;
  }

  wrap.style.display = "flex";
  wrap.style.left = rect.left + "px";
  wrap.style.top = rect.top + "px";
  wrap.style.height = rect.height + "px";
  return true;
}

/**
 * Bilibili's watch page is a Vue app: inserting foreign nodes into
 * Vue-managed containers (such as .video-toolbar-left) breaks its DOM
 * patching and crashes the page render, graying the UP 主 area and
 * stopping the comment section from loading. The Digest button therefore
 * lives in a fixed-position wrapper appended to <body> and is aligned over
 * the toolbar with getBoundingClientRect(), never touching Bilibili's DOM.
 */
function injectDigestButton() {
  if (!isBilibiliVideoPage()) {
    document.getElementById("bld-digest-wrap")?.remove();
    bldDigestButton = null;
    return false;
  }

  // Keep a single connected wrapper; drop stale or duplicate copies.
  const wraps = Array.from(document.querySelectorAll("#bld-digest-wrap"));
  let wrap = wraps.find((candidate) => candidate.isConnected) || null;
  if (wrap && !wrap.querySelector("#bld-digest-button")) {
    wrap.remove();
    wrap = null;
  }
  wraps.forEach((candidate) => {
    if (candidate !== wrap) candidate.remove();
  });

  if (!wrap) {
    wrap = document.createElement("div");
    wrap.id = "bld-digest-wrap";
    wrap.style.position = "fixed";
    wrap.style.zIndex = "9999";
    wrap.style.display = "flex";
    wrap.style.alignItems = "center";
    wrap.style.pointerEvents = "none";
    const digestButton = createDigestButton();
    digestButton.style.pointerEvents = "auto";
    wrap.appendChild(digestButton);
    document.body.appendChild(wrap);
  }

  positionDigestButton();
  debugLog("[Bilibili Digest Content] Digest button reconciled");
  return true;
}

function scheduleDigestButtonReconciliation(delay = 80) {
  if (digestButtonReconcileTimer) {
    clearTimeout(digestButtonReconcileTimer);
  }

  digestButtonReconcileTimer = setTimeout(() => {
    digestButtonReconcileTimer = null;
    injectDigestButton();
  }, delay);
}

function repositionNoteButtonWithCurrentPlayer() {
  const player = document.querySelector(
    ".bpx-player-container, #bilibili-player, .bpx-player-video-wrap",
  );
  if (player && bldNoteButton && bldNoteButton.isConnected) {
    positionNoteButton(player);
  }
}

function setupDigestButtonResizeListener() {
  if (digestButtonResizeListenerAdded) return;

  window.addEventListener("resize", () => {
    scheduleDigestButtonReconciliation(120);
    repositionNoteButtonWithCurrentPlayer();
  });
  // The floating wrappers are viewport-fixed, so they must follow the
  // toolbar/player as the page scrolls.
  window.addEventListener(
    "scroll",
    () => {
      scheduleDigestButtonReconciliation(80);
      repositionNoteButtonWithCurrentPlayer();
    },
    { passive: true },
  );
  digestButtonResizeListenerAdded = true;
}

/**
 * Sets up a MutationObserver to watch for Bilibili's dynamic content changes.
 * When the action buttons container appears (after navigation), we inject our button.
 */
function setupButtonObserver() {
  if (digestButtonObserver) return;

  digestButtonObserver = new MutationObserver(() => {
    // Check if we need to inject the buttons
    if (isBilibiliVideoPage()) {
      scheduleDigestButtonReconciliation();
      if (!bldNoteButton || !bldNoteButton.isConnected) {
        tryInjectNoteButton();
      } else {
        // The player may have moved (e.g. web-fullscreen reflows the layout).
        repositionNoteButtonWithCurrentPlayer();
      }
    }
  });

  // Watch the entire body for changes (Bilibili rebuilds large chunks of the
  // DOM), including class/attribute toggles such as web-fullscreen states.
  digestButtonObserver.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["class"],
  });
}

// ============================================================
// NOTE BUTTON (Overlay on Video Player)
// ============================================================

/**
 * Injects a "记笔记" button overlay on top of the Bilibili video player.
 * The button appears when the mouse enters or moves over the player and hides
 * after the cursor stays still for more than 2 seconds or leaves the player.
 */
function positionNoteButton(playerContainer) {
  const wrap = document.getElementById("bld-note-wrap");
  if (!wrap) return;

  const rect = playerContainer.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) {
    wrap.style.display = "none";
    return;
  }

  // Anchor the wrapper's right edge 16px inside the player's top-right corner.
  wrap.style.display = "flex";
  wrap.style.top = `${rect.top + 16}px`;
  wrap.style.left = `${rect.right - 16}px`;
  wrap.style.transform = "translateX(-100%)";
}

/**
 * Injects a "记笔记" button that floats over the Bilibili player.
 *
 * The button lives in a fixed-position wrapper appended to <body>, never inside
 * the player container: Bilibili's player is a Vue component that restructures
 * its DOM when entering web-fullscreen, and a foreign child node breaks that
 * expansion (the player fails to fill the page).
 */
function injectNoteButton() {
  // Don't inject if we're not on a video page
  if (!isBilibiliVideoPage()) {
    document.getElementById("bld-note-wrap")?.remove();
    bldNoteButton = null;
    return;
  }

  // Find the video player container. Bilibili rebuilds this dynamically, so
  // we try the most common selectors.
  const playerContainer = document.querySelector(
    ".bpx-player-container, " +
      "#bilibili-player, " +
      ".bpx-player-video-wrap",
  );

  if (!playerContainer) {
    debugLog(
      "[Bilibili Digest Content] Player container not found yet, will retry",
    );
    return;
  }

  // Keep a single connected body-level wrapper; drop stale or duplicate copies.
  const wraps = Array.from(document.querySelectorAll("#bld-note-wrap"));
  let wrap = wraps.find((candidate) => candidate.isConnected) || null;
  if (wrap && !wrap.querySelector("#bld-note-button")) {
    wrap.remove();
    wrap = null;
  }
  wraps.forEach((candidate) => {
    if (candidate !== wrap) candidate.remove();
  });

  if (!wrap) {
    debugLog("[Bilibili Digest Content] Injecting note button");

    wrap = document.createElement("div");
    wrap.id = "bld-note-wrap";
    wrap.style.position = "fixed";
    wrap.style.zIndex = "9999";
    wrap.style.display = "flex";
    wrap.style.alignItems = "center";
    wrap.style.pointerEvents = "none";

    const noteButton = document.createElement("button");
    noteButton.id = "bld-note-button";
    noteButton.innerHTML = `
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" style="margin-right: 7px;">
        <path d="M12 20h9"></path>
        <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"></path>
      </svg>
      <span>记笔记</span>
    `;

    // Soft rounded pill in the terracotta accent, with a gentle shadow.
    // Start hidden; visibility is controlled by mouse activity over the player.
    noteButton.style.cssText = `
      display: flex;
      align-items: center;
      padding: 9px 16px;
      background: #c8674f;
      color: white;
      border: none;
      border-radius: 999px;
      font-family: system-ui, -apple-system, "Roboto", sans-serif;
      font-size: 13px;
      font-weight: 600;
      letter-spacing: 0.2px;
      cursor: pointer;
      transition: opacity 0.18s ease, transform 0.18s ease, background 0.18s ease, box-shadow 0.18s ease;
      opacity: 0;
      pointer-events: none;
      box-shadow: 0 4px 14px rgba(0,0,0,0.3);
    `;

    noteButton.style.pointerEvents = "auto";
    wrap.appendChild(noteButton);
    document.body.appendChild(wrap);
    bldNoteButton = noteButton;

    // Hover effect - lift slightly
    noteButton.addEventListener("mouseenter", () => {
      noteButton.style.background = "#b25742";
      noteButton.style.boxShadow = "0 6px 18px rgba(0,0,0,0.35)";
      noteButton.style.transform = "translateY(-1px)";
    });

    noteButton.addEventListener("mouseleave", () => {
      noteButton.style.background = "#c8674f";
      noteButton.style.boxShadow = "0 4px 14px rgba(0,0,0,0.3)";
      noteButton.style.transform = "translateY(0)";
    });

    // Click handler - save the current moment as a note
    noteButton.addEventListener("click", async (e) => {
      e.preventDefault();
      e.stopPropagation();
      await saveCurrentNote();
    });
  }

  // Show button when mouse enters or moves over the player. Attaching
  // listeners is safe; only DOM insertion would disturb the Vue component.
  if (!playerContainer.__bldNoteListenersAttached) {
    playerContainer.__bldNoteListenersAttached = true;
    playerContainer.addEventListener("mouseenter", () => {
      showNoteButton();
      resetNoteButtonTimer();
    });
    playerContainer.addEventListener("mousemove", () => {
      showNoteButton();
      resetNoteButtonTimer();
    });
    playerContainer.addEventListener("mouseleave", (e) => {
      // The note button lives in a body-level wrapper that is a sibling of
      // the player, so moving the cursor onto the button fires mouseleave on
      // the player. Hiding here would set pointer-events:none on the button,
      // hand the cursor back to the player, and the player's mousemove would
      // re-show the button - a rapid show/hide loop that makes the cursor
      // flicker and the button almost impossible to click. Keep it visible
      // whenever the cursor moved onto the button.
      const wrap = document.getElementById("bld-note-wrap");
      if (wrap && e.relatedTarget && wrap.contains(e.relatedTarget)) {
        return;
      }
      clearTimeout(bldNoteButtonTimer);
      bldNoteButtonTimer = null;
      hideNoteButton();
    });
  }

  // While the cursor is directly on the button (not over the player), the
  // player's mousemove never fires, so refresh the idle timer from the wrapper
  // itself; otherwise the button can vanish right under the cursor.
  if (!wrap.__bldNoteListenersAttached) {
    wrap.__bldNoteListenersAttached = true;
    wrap.addEventListener("mouseenter", () => {
      showNoteButton();
      resetNoteButtonTimer();
    });
    wrap.addEventListener("mousemove", () => {
      showNoteButton();
      resetNoteButtonTimer();
    });
    wrap.addEventListener("mouseleave", (e) => {
      // Moving back onto the player keeps the button visible; the player's own
      // handlers take over from there. Leaving toward anywhere else hides it.
      if (e.relatedTarget) {
        const player = document.querySelector(
          ".bpx-player-container, #bilibili-player, .bpx-player-video-wrap",
        );
        if (player && player.contains(e.relatedTarget)) return;
      }
      clearTimeout(bldNoteButtonTimer);
      bldNoteButtonTimer = null;
      hideNoteButton();
    });
  }

  positionNoteButton(playerContainer);
  debugLog("[Bilibili Digest Content] Note button injected");
}


function showNoteButton() {
  if (!bldNoteButton) return;
  bldNoteButton.style.opacity = "1";
  bldNoteButton.style.pointerEvents = "auto";
}

function hideNoteButton() {
  if (!bldNoteButton) return;
  bldNoteButton.style.opacity = "0";
  bldNoteButton.style.pointerEvents = "none";
}

function resetNoteButtonTimer() {
  clearTimeout(bldNoteButtonTimer);
  bldNoteButtonTimer = setTimeout(() => {
    hideNoteButton();
  }, 2000);
}

/**
 * Handles the "n" keyboard shortcut for saving a note.
 * Only triggers on Bilibili watch pages and when the user is not typing
 * in an input field.
 */
function handleNoteKeyboardShortcut(e) {
  if (!isBilibiliVideoPage()) return;
  if (e.key !== "n" && e.key !== "N") return;

  // Ignore if the user is typing in an input/textarea/contenteditable
  const active = document.activeElement;
  if (
    active &&
    (active.tagName === "INPUT" ||
      active.tagName === "TEXTAREA" ||
      active.isContentEditable)
  ) {
    return;
  }

  // Avoid hijacking typing or player shortcuts
  e.preventDefault();
  e.stopPropagation();

  // Show brief visual feedback on the button, then save
  showNoteButton();
  resetNoteButtonTimer();
  saveCurrentNote();
}

/**
 * Captures the current timestamp and saves it as a note.
 */
async function saveCurrentNote() {
  debugLog("[Bilibili Digest] Saving note");

  const video = document.querySelector("video");
  if (!video) {
    console.error("[Bilibili Digest] No video element found");
    return;
  }

  // Go back 3 seconds to capture what was just said (user reacts after hearing it)
  const currentTime = Math.max(0, Math.floor(video.currentTime) - 3);
  const videoInfo = extractVideoInfo();
  const bvid =
    (window.location.pathname.match(/\/video\/(BV[0-9A-Za-z]+)/) || [])[1] ||
    "";
  const part =
    Number.parseInt(new URLSearchParams(window.location.search).get("p"), 10) ||
    1;
  const videoId = bvid ? `${bvid}_p${part}` : "";

  const noteButton = bldNoteButton;
  const originalContent = noteButton ? noteButton.innerHTML : "";

  if (noteButton) {
    noteButton.innerHTML =
      '<span style="letter-spacing: 0.2px;">保存中…</span>';
    noteButton.style.pointerEvents = "none";
  }

  try {
    const result = await chrome.runtime.sendMessage({
      action: "saveNote",
      videoId: videoId,
      bvid: bvid,
      p: part,
      timestamp: currentTime,
      videoTitle: videoInfo.title,
      channelName: videoInfo.channelName,
    });

    if (result.success) {
      if (noteButton) {
        noteButton.innerHTML =
          '<span style="letter-spacing: 0.2px;">已保存</span>';
        noteButton.style.background = "#7c8b6f";
      }
      showNoteSavedToast(result.note);
    } else {
      if (noteButton) {
        noteButton.innerHTML =
          '<span style="letter-spacing: 0.2px;">失败</span>';
      }
      console.error("[Bilibili Digest] Save note error:", result.error);
    }
  } catch (err) {
    if (noteButton) {
      noteButton.innerHTML =
        '<span style="letter-spacing: 0.2px;">失败</span>';
    }
    console.error("[Bilibili Digest] Save note exception:", err);
  }

  setTimeout(() => {
    if (noteButton) {
      noteButton.innerHTML = originalContent;
      noteButton.style.background = "#c8674f";
      noteButton.style.pointerEvents = "auto";
    }
  }, 2000);
}

/**
 * Shows a toast notification when a note is saved.
 */
function showNoteSavedToast(note) {
  // Remove existing toast
  const existing = document.getElementById("bld-note-toast");
  if (existing) existing.remove();

  const toast = document.createElement("div");
  toast.id = "bld-note-toast";
  toast.innerHTML = `
    <div style="font-weight: 700; margin-bottom: 6px; color: #c8674f;">📝 笔记已保存</div>
    <div style="font-size: 12px; color: #6b6258; margin-bottom: 8px;">${escapeHtmlForContent(note.timestamp)} - ${escapeHtmlForContent(note.videoTitle)}</div>
    <div style="font-size: 13px; line-height: 1.55; color: #2e2a24;">"${escapeHtmlForContent(note.text)}"</div>
    <div style="margin-top: 10px; font-size: 11px;">
      <a href="${escapeHtmlForContent(note.timestampedUrl)}" style="color: #c8674f; font-weight: 600; text-decoration: none;">🔗 复制链接</a>
    </div>
  `;

  toast.style.cssText = `
    position: fixed;
    bottom: 20px;
    right: 20px;
    z-index: 999999;
    background: #ffffff;
    border: 1px solid #ece5d9;
    border-radius: 14px;
    padding: 16px 20px;
    max-width: 350px;
    box-shadow: 0 12px 32px rgba(50, 42, 32, 0.2);
    font-family: system-ui, -apple-system, "Roboto", sans-serif;
    animation: ytdSlideIn 0.3s ease;
  `;

  // Add animation keyframes
  const style = document.createElement("style");
  style.textContent = `
    @keyframes bldSlideIn {
      from { transform: translateX(100%); opacity: 0; }
      to { transform: translateX(0); opacity: 1; }
    }
  `;
  document.head.appendChild(style);

  // Copy link handler
  toast.querySelector("a").addEventListener("click", async (e) => {
    e.preventDefault();
    try {
      await navigator.clipboard.writeText(note.timestampedUrl);
      e.target.textContent = "✓ 已复制！";
    } catch (err) {
      console.error("Copy failed:", err);
    }
  });

  document.body.appendChild(toast);

  // Auto-dismiss after 5 seconds
  setTimeout(() => {
    toast.style.animation = "bldSlideIn 0.3s ease reverse";
    setTimeout(() => toast.remove(), 300);
  }, 5000);
}

// ============================================================
// VIDEO INFO EXTRACTION
// ============================================================

/**
 * Reads the video title, UP 主 name, and description directly from Bilibili's
 * page. These are just sitting in the HTML — we grab them from the DOM elements.
 */
function extractVideoInfo() {
  // The video title is in an h1 element with class video-title
  const titleElement = document.querySelector("h1.video-title");

  // The UP 主 name is in the video info area under the player
  const channelElement = document.querySelector(
    ".up-info-container .up-name, a.up-name, .video-info-detail .up-name",
  );

  // Video duration from the video element
  const videoElement = document.querySelector("video");

  // Video description - Bilibili shows it in a few possible places
  const descriptionElement = document.querySelector(
    ".basic-desc-info, .desc-info-text, #v_desc",
  );

  return {
    title: titleElement?.textContent?.trim() || "",
    channelName: channelElement?.textContent?.trim() || "",
    duration: videoElement?.duration || 0,
    description: descriptionElement?.textContent?.trim() || "",
  };
}


// ============================================================

/**
 * Adds colored marker dots to Bilibili's video progress bar
 * at the positions of key moments identified by the AI provider.
 *
 * This is a "bonus feature" - it gives you a visual preview
 * of where the good stuff is in the video.
 */
function highlightKeyMoments(moments, videoDuration) {
  // Disabled: no timeline markers. Chapters live only in the side panel.
  return;
}

// ============================================================
// SEEK TO TIMESTAMP
// ============================================================

/**
 * Jumps the Bilibili video to a specific timestamp (in seconds).
 * This is called when the user clicks a timestamp in the side panel.
 *
 * We simply set the video element's .currentTime property,
 * which is the standard HTML5 way to seek in a video.
 */
function seekToTimestamp(seconds) {
  const video = document.querySelector("video");
  if (!video) {
    console.error("[Bilibili Digest Content] No video element found for seek");
    return;
  }

  debugLog("[Bilibili Digest Content] Seeking to:", seconds);
  video.currentTime = seconds;
  // Also play the video if it's paused
  if (video.paused) {
    video.play().catch(() => {}); // Ignore autoplay errors
  }
}

function escapeHtmlForContent(text) {
  const div = document.createElement("div");
  div.textContent = text || "";
  return div.innerHTML;
}

// ============================================================
// PAGE NAVIGATION DETECTION
// ============================================================



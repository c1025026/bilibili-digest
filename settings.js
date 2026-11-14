/**
 * Shared, non-secret configuration helpers.
 *
 * API keys are stored in chrome.storage.local by options.js. This file contains
 * defaults and validation only, so it is safe to publish.
 */
var YTD_SETTINGS = (() => {
  const STORAGE_KEY = "ytd_settings";
  const DEFAULTS = Object.freeze({
    provider: "deepseek",
    aiApiKey: "",
    aiBaseUrl: "https://api.deepseek.com",
    aiModel: "deepseek-v4-flash",
    asrEnabled: true,
  });

  // Sidebar-only preference, stored per video under STRUCTURE_TITLE_MODES_KEY
  // so each video remembers its own choice. STRUCTURE_TITLE_MODE_KEY is the
  // legacy global key, kept only as the default fallback for videos without a
  // per-video entry; it is no longer written.
  const STRUCTURE_TITLE_MODE_KEY = "ytd_structure_title_mode";
  const STRUCTURE_TITLE_MODES_KEY = "ytd_structure_title_modes";

  const BVID_PATTERN = /^BV[0-9A-Za-z]{8,12}$/;

  function isLegacyCustom(input) {
    return !!input && input.provider === "custom";
  }

  function normalize(input = {}) {
    return {
      provider: DEFAULTS.provider,
      aiApiKey: isLegacyCustom(input)
        ? ""
        : typeof input.aiApiKey === "string"
          ? input.aiApiKey.trim()
          : "",
      aiBaseUrl: DEFAULTS.aiBaseUrl,
      aiModel: DEFAULTS.aiModel,
      asrEnabled: input.asrEnabled !== false,
    };
  }

  function migrateLegacyCustom(input = {}) {
    return {
      settings: normalize(input),
      migrated: isLegacyCustom(input),
    };
  }

  function normalizeStructureTitleMode(value) {
    return value === "yes" || value === "no" ? value : "auto";
  }

  function chatCompletionsUrl() {
    return `${DEFAULTS.aiBaseUrl}/chat/completions`;
  }

  function asrUrl() {
    return `${DEFAULTS.aiBaseUrl}/v1/tools/asr`;
  }

  /**
   * True only for Bilibili watch pages: https://www.bilibili.com/video/BV...
   */
  function isBilibiliVideoUrl(url) {
    try {
      const urlObj = new URL(String(url || ""));
      return (
        urlObj.hostname === "www.bilibili.com" &&
        /^\/video\/BV[0-9A-Za-z]+/.test(urlObj.pathname)
      );
    } catch {
      return false;
    }
  }

  /**
   * Extracts the BV id from a Bilibili video URL, or null.
   */
  function extractBvid(url) {
    try {
      const urlObj = new URL(String(url || ""));
      if (urlObj.hostname !== "www.bilibili.com") return null;
      const match = urlObj.pathname.match(/\/video\/(BV[0-9A-Za-z]+)/);
      return match && BVID_PATTERN.test(match[1]) ? match[1] : null;
    } catch {
      return null;
    }
  }

  /**
   * Extracts the multi-part index (?p=N, default 1) from a Bilibili video URL.
   */
  function extractPart(url) {
    try {
      const part = new URL(String(url || "")).searchParams.get("p");
      const parsed = Number.parseInt(part, 10);
      return Number.isFinite(parsed) && parsed >= 1 ? parsed : 1;
    } catch {
      return 1;
    }
  }

  /**
   * Stable per-part identity used for cache keys, notes, and per-video state.
   */
  function videoKey(bvid, p) {
    const normalizedP = Number.isFinite(Number(p)) && Number(p) >= 1 ? Number(p) : 1;
    return `${String(bvid)}_p${normalizedP}`;
  }

  /**
   * Canonical watch URL, optionally with a part index.
   */
  function canonicalBilibiliUrl(bvid, p) {
    const normalizedBvid = String(bvid || "").trim();
    if (!BVID_PATTERN.test(normalizedBvid)) {
      throw new Error("Invalid Bilibili BV id.");
    }
    const normalizedP = Number.isFinite(Number(p)) && Number(p) >= 1 ? Number(p) : 1;
    const base = `https://www.bilibili.com/video/${normalizedBvid}`;
    return normalizedP === 1 ? base : `${base}?p=${normalizedP}`;
  }

  return {
    STORAGE_KEY,
    STRUCTURE_TITLE_MODE_KEY,
    STRUCTURE_TITLE_MODES_KEY,
    DEFAULTS,
    BVID_PATTERN,
    isLegacyCustom,
    normalize,
    normalizeStructureTitleMode,
    migrateLegacyCustom,
    chatCompletionsUrl,
    asrUrl,
    isBilibiliVideoUrl,
    extractBvid,
    extractPart,
    videoKey,
    canonicalBilibiliUrl,
  };
})();

if (typeof module !== "undefined" && module.exports) {
  module.exports = YTD_SETTINGS;
}

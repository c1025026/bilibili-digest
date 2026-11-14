/**
 * Shared speech-recognition helpers.
 *
 * DeepSeek ASR accepts at most 120 seconds per request and returns one block
 * of text without timestamps. The extension sends 30-second WAV chunks and
 * reconstructs sentence-level timestamps from those chunk boundaries.
 */
var YTD_ASR = (() => {
  const CHUNK_SECONDS = 30;
  const SAMPLE_RATE = 16_000;
  const MAX_ASR_BYTES = 8 * 1024 * 1024;
  const LIST_PRICE_PER_AUDIO_HOUR_CNY = 0.78;
  const LIMITED_PRICE_PER_AUDIO_HOUR_CNY = 0.39;
  const MAX_CONCURRENT_REQUESTS = 3;
  const MAX_SEGMENT_CHARS = 160;

  function clampDuration(value) {
    const duration = Number(value);
    return Number.isFinite(duration) && duration > 0 ? duration : 0;
  }

  function estimate(durationSeconds, pricing = {}) {
    const seconds = clampDuration(durationSeconds);
    const hours = seconds / 3600;
    const listRate =
      Number(pricing.listPerAudioHourCny) ||
      LIST_PRICE_PER_AUDIO_HOUR_CNY;
    const limitedRate =
      Number(pricing.limitedPerAudioHourCny) ||
      LIMITED_PRICE_PER_AUDIO_HOUR_CNY;
    return {
      durationSeconds: seconds,
      chunkSeconds: CHUNK_SECONDS,
      requestCount: seconds ? Math.ceil(seconds / CHUNK_SECONDS) : 0,
      currency: "CNY",
      listPerAudioHourCny: listRate,
      limitedPerAudioHourCny: limitedRate,
      listCostCny: hours * listRate,
      limitedCostCny: hours * limitedRate,
    };
  }

  function parsePricingMarkdown(markdown) {
    const text = String(markdown || "");
    const match = text.match(
      /\|\s*\[[^\]]*\bASR\b[^\]]*\]\([^)]*\)\s*\|[^|\n]+\|\s*(?:¥|￥)?\s*([0-9]+(?:\.[0-9]+)?)\s*元\s*\|\s*(?:¥|￥)?\s*([0-9]+(?:\.[0-9]+)?)\s*元/i,
    );
    if (!match) return null;
    const listPerAudioHourCny = Number(match[1]);
    const limitedPerAudioHourCny = Number(match[2]);
    if (
      !Number.isFinite(listPerAudioHourCny) ||
      !Number.isFinite(limitedPerAudioHourCny) ||
      listPerAudioHourCny <= 0 ||
      limitedPerAudioHourCny <= 0
    ) {
      return null;
    }
    return { listPerAudioHourCny, limitedPerAudioHourCny };
  }

  function normalizeText(value) {
    return String(value || "")
      .replace(/\r\n?/g, "\n")
      .replace(/[\t ]+/g, " ")
      .replace(/\s*\n\s*/g, " ")
      .replace(/([\u3400-\u9fff])\s+([\u3400-\u9fff])/g, "$1$2")
      .trim();
  }

  /**
   * Splits one ASR response into sentence-sized timing units. The API does
   * not return word timestamps, so timing within a 30-second chunk is
   * apportioned by character count.
   */
  function splitForTiming(value) {
    const text = normalizeText(value);
    if (!text) return [];

    const sentencePattern =
      /[^.!?;:,。！？；：，]+(?:[.!?;:,。！？；：，]+["')\]”’）】」』]*|$)/g;
    const sentences = text.match(sentencePattern) || [text];
    const parts = [];

    for (const sentence of sentences) {
      let rest = sentence.trim();
      while (rest.length > MAX_SEGMENT_CHARS) {
        const windowText = rest.slice(0, MAX_SEGMENT_CHARS + 1);
        let cut = Math.max(
          windowText.lastIndexOf(" "),
          windowText.lastIndexOf("，"),
          windowText.lastIndexOf(","),
        );
        if (cut < Math.floor(MAX_SEGMENT_CHARS * 0.5)) {
          cut = MAX_SEGMENT_CHARS;
        } else {
          cut += 1;
        }
        const part = rest.slice(0, cut).trim();
        if (part) parts.push(part);
        rest = rest.slice(cut).trim();
      }
      if (rest) parts.push(rest);
    }
    return parts;
  }

  function formatTimestamp(seconds) {
    const safeSeconds = Math.max(0, Math.floor(Number(seconds) || 0));
    return `${Math.floor(safeSeconds / 60)}:${String(
      safeSeconds % 60,
    ).padStart(2, "0")}`;
  }

  function detectLanguage(text) {
    const value = String(text || "");
    const count = (pattern) => (value.match(pattern) || []).length;
    if (count(/[\u3040-\u30ff]/g) >= 4) return "ja";
    if (count(/[\uac00-\ud7af]/g) >= 4) return "ko";
    if (count(/[\u0400-\u04ff]/g) >= 4) return "ru";
    if (count(/[\u0600-\u06ff]/g) >= 4) return "ar";
    const han = count(/[\u3400-\u9fff]/g);
    const latinWords = count(/[A-Za-z]{2,}/g);
    return han >= Math.max(4, latinWords) ? "zh" : "en";
  }

  /**
   * Converts completed ASR chunks into the same internal transcript shape as
   * Bilibili subtitle JSON entries: { text, start, duration, language }.
   */
  function buildTranscript(chunks, videoDuration = 0) {
    if (!Array.isArray(chunks)) {
      return { transcript: [], transcriptText: "", transcriptTextTimestamped: "" };
    }

    const safeVideoDuration = clampDuration(videoDuration);
    const ordered = [...chunks]
      .filter((chunk) => chunk && Number.isFinite(Number(chunk.index)))
      .sort((a, b) => Number(a.index) - Number(b.index));
    const transcript = [];

    for (const chunk of ordered) {
      const text = normalizeText(chunk.text);
      if (!text) continue;

      const index = Math.max(0, Math.floor(Number(chunk.index) || 0));
      const chunkStart = Math.max(
        0,
        Number.isFinite(Number(chunk.start))
          ? Number(chunk.start)
          : index * CHUNK_SECONDS,
      );
      const reportedDuration = clampDuration(Number(chunk.durationMs) / 1000);
      let chunkDuration = reportedDuration || CHUNK_SECONDS;
      if (safeVideoDuration) {
        chunkDuration = Math.min(
          chunkDuration,
          Math.max(1, safeVideoDuration - chunkStart),
        );
      }

      const parts = splitForTiming(text);
      const totalWeight = parts.reduce(
        (total, part) => total + Math.max(1, part.length),
        0,
      );
      let consumedWeight = 0;
      const chunkEntries = [];

      parts.forEach((part) => {
        const weight = Math.max(1, part.length);
        const start =
          chunkStart + (chunkDuration * consumedWeight) / Math.max(1, totalWeight);
        consumedWeight += weight;
        chunkEntries.push({
          text: part,
          start: Math.max(0, Math.floor(start)),
          language: "asr",
        });
      });
      chunkEntries.forEach((entry, entryIndex) => {
        const nextStart =
          chunkEntries[entryIndex + 1]?.start ??
          Math.ceil(chunkStart + chunkDuration);
        entry.duration = Math.max(1, nextStart - entry.start);
        transcript.push(entry);
      });
    }

    const transcriptText = transcript.map((entry) => entry.text).join(" ");
    const transcriptTextTimestamped = transcript
      .map((entry) => `[${formatTimestamp(entry.start)}] ${entry.text}`)
      .join("\n");
    return {
      transcript,
      transcriptText,
      transcriptTextTimestamped,
      language: detectLanguage(transcriptText),
    };
  }

  function asrIsEnabled(settings) {
    return !!settings && settings.asrEnabled !== false;
  }

  return {
    CHUNK_SECONDS,
    SAMPLE_RATE,
    MAX_ASR_BYTES,
    MAX_CONCURRENT_REQUESTS,
    LIST_PRICE_PER_AUDIO_HOUR_CNY,
    LIMITED_PRICE_PER_AUDIO_HOUR_CNY,
    estimate,
    parsePricingMarkdown,
    normalizeText,
    splitForTiming,
    formatTimestamp,
    detectLanguage,
    buildTranscript,
    asrIsEnabled,
  };
})();

if (typeof module !== "undefined" && module.exports) {
  module.exports = YTD_ASR;
}

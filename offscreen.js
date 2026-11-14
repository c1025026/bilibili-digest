import { createFile } from "./vendor/mp4box/mp4box.all.mjs";

const activeJobs = new Map();
const MAX_PENDING_WAV_CHUNKS = 6;
const ASR_REQUEST_TIMEOUT_MS = 180_000;
const ASR_STALL_TIMEOUT_MS = 240_000;

function serializableState(job) {
  const chunks = Object.values(job.completedChunks || {})
    .filter((chunk) => Number.isFinite(Number(chunk?.index)))
    .sort((a, b) => Number(a.index) - Number(b.index));
  return {
    jobId: job.jobId,
    videoId: job.videoId,
    bvid: job.bvid,
    p: job.p,
    cid: job.cid,
    videoTitle: job.videoTitle,
    channelName: job.channelName,
    videoDescription: job.videoDescription,
    duration: job.duration,
    totalChunks: job.totalChunks,
    estimate: job.estimate,
    status: job.status,
    stage: job.stage,
    completedCount: Object.keys(job.completedChunks || {}).length,
    completedChunks: job.completedChunks || {},
    chunks,
    transcriptReady: !!job.transcriptReady,
    error: job.error || "",
    errorDetail: job.errorDetail || "",
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    updatedAt: Date.now(),
  };
}

async function sendToBackground(action, payload) {
  const response = await chrome.runtime.sendMessage({
    target: "background",
    action,
    ...payload,
  });
  if (!response?.success) {
    throw new Error(
      response?.error || response?.message || "后台处理语音识别状态失败。",
    );
  }
  return response;
}

function persistJob(job, patch = {}) {
  Object.assign(job, patch);
  const snapshot = serializableState(job);
  job.persistChain = (job.persistChain || Promise.resolve())
    .catch(() => {})
    .then(() =>
      sendToBackground("asrWorkerPersist", {
        jobId: job.jobId,
        state: snapshot,
      }),
    )
    .catch((error) => {
      console.error("[Bilibili Digest ASR] Could not persist progress:", error);
      throw error;
    });
  return job.persistChain;
}

function broadcastProgress(job) {
  chrome.runtime
    .sendMessage({
      action: "asrProgress",
      jobId: job.jobId,
      state: serializableState(job),
    })
    .catch(() => {});
}

function notifyWorkers(job) {
  for (const resolve of job.waiters.splice(0)) resolve();
}

function waitForWork(job) {
  return new Promise((resolve) => job.waiters.push(resolve));
}

async function waitForQueueCapacity(job) {
  while (
    job.queue.length >= MAX_PENDING_WAV_CHUNKS &&
    !job.failed &&
    !job.cancelRequested
  ) {
    await waitForWork(job);
  }
}

function throwIfStopped(job) {
  if (job.cancelRequested) {
    const error = new Error("语音识别已取消。");
    error.code = "ASR_CANCELLED";
    throw error;
  }
  if (job.failed) throw job.failed;
}

function failJob(job, error) {
  if (job.failed) return;
  job.failed =
    error instanceof Error ? error : new Error(String(error || "语音识别失败"));
  job.controller.abort();
  notifyWorkers(job);
}

function markActivity(job) {
  job.lastActivity = Date.now();
}

function makeWavHeader(sampleCount, sampleRate = YTD_ASR.SAMPLE_RATE) {
  const bytesPerSample = 2;
  const dataSize = sampleCount * bytesPerSample;
  const buffer = new ArrayBuffer(44);
  const view = new DataView(buffer);
  const writeString = (offset, value) => {
    for (let index = 0; index < value.length; index += 1) {
      view.setUint8(offset + index, value.charCodeAt(index));
    }
  };

  writeString(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeString(8, "WAVE");
  writeString(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * bytesPerSample, true);
  view.setUint16(32, bytesPerSample, true);
  view.setUint16(34, 16, true);
  writeString(36, "data");
  view.setUint32(40, dataSize, true);
  return buffer;
}

function queueCompletedChunk(job, index, samples, writtenSamples) {
  if (Object.prototype.hasOwnProperty.call(job.completedChunks, index)) {
    return;
  }
  if (!writtenSamples) return;

  const pcm = samples.slice(0, writtenSamples);
  const wavBlob = new Blob([makeWavHeader(pcm.length), pcm], {
    type: "audio/wav",
  });
  if (wavBlob.size > YTD_ASR.MAX_ASR_BYTES) {
    failJob(
      job,
      new Error("生成的音频分片超过 DeepSeek 的 8 MiB 上传限制。"),
    );
    return;
  }

  job.queue.push({
    index,
    start: index * YTD_ASR.CHUNK_SECONDS,
    durationSeconds: pcm.length / YTD_ASR.SAMPLE_RATE,
    blob: wavBlob,
  });
  notifyWorkers(job);
}

function finalizeChunk(job, index) {
  const state = job.decoderState;
  const entry = state.buffers.get(index);
  state.buffers.delete(index);
  if (!entry) return;
  queueCompletedChunk(job, index, entry.samples, entry.written);
  state.dataChunkCount = Math.max(state.dataChunkCount, index + 1);
}

function getChunkEntry(job, index) {
  const state = job.decoderState;
  let entry = state.buffers.get(index);
  if (!entry) {
    entry = {
      samples: new Int16Array(
        YTD_ASR.CHUNK_SECONDS * YTD_ASR.SAMPLE_RATE,
      ),
      written: 0,
    };
    state.buffers.set(index, entry);
  }
  return entry;
}

function handleDecodedAudio(job, audioData) {
  try {
    if (job.failed || job.cancelRequested) return;
    const timestampSeconds = Math.max(0, Number(audioData.timestamp) || 0) / 1e6;
    const chunkIndex = Math.floor(timestampSeconds / YTD_ASR.CHUNK_SECONDS);
    const state = job.decoderState;

    if (chunkIndex > state.currentIndex) {
      for (let index = state.currentIndex; index < chunkIndex; index += 1) {
        finalizeChunk(job, index);
      }
      state.currentIndex = chunkIndex;
    }

    if (Object.prototype.hasOwnProperty.call(job.completedChunks, chunkIndex)) {
      return;
    }

    const entry = getChunkEntry(job, chunkIndex);
    const numberOfChannels = audioData.numberOfChannels;
    const frames = audioData.numberOfFrames;
    if (!numberOfChannels || !frames) return;

    const channels = [];
    for (let channel = 0; channel < numberOfChannels; channel += 1) {
      const plane = new Float32Array(
        audioData.allocationSize({
          planeIndex: channel,
          format: "f32-planar",
        }) / Float32Array.BYTES_PER_ELEMENT,
      );
      audioData.copyTo(plane, {
        planeIndex: channel,
        format: "f32-planar",
      });
      channels.push(plane);
    }

    const inputRate = audioData.sampleRate || YTD_ASR.SAMPLE_RATE;
    const ratio = inputRate / YTD_ASR.SAMPLE_RATE;
    const outputFrames = Math.max(0, Math.floor(frames / ratio));
    for (
      let outputIndex = 0;
      outputIndex < outputFrames &&
      entry.written < entry.samples.length;
      outputIndex += 1
    ) {
      const sourcePosition = outputIndex * ratio;
      const lower = Math.min(frames - 1, Math.floor(sourcePosition));
      const upper = Math.min(frames - 1, lower + 1);
      const fraction = sourcePosition - lower;
      let value = 0;
      for (const channel of channels) {
        value += channel[lower] + (channel[upper] - channel[lower]) * fraction;
      }
      value /= channels.length;
      value = Math.max(-1, Math.min(1, value));
      entry.samples[entry.written] =
        value < 0 ? Math.round(value * 32768) : Math.round(value * 32767);
      entry.written += 1;
    }
  } finally {
    audioData.close();
  }
}

function getAudioSpecificConfig(sampleDescription, track) {
  const esd = sampleDescription?.esds?.esd;
  const decoderConfig = esd?.findDescriptor?.(4);
  const specificInfo = decoderConfig?.findDescriptor?.(5)?.data;
  if (specificInfo?.length) {
    return specificInfo.slice().buffer;
  }

  const codec = String(track?.codec || "");
  if (!/mp4a/i.test(codec)) return undefined;
  const objectType = Number(codec.split(".")[2]) || 2;
  const sampleRate = Number(track?.audio?.sample_rate) || 48_000;
  const sampleRates = [
    96_000, 88_200, 64_000, 48_000, 44_100, 32_000, 24_000, 22_050, 16_000,
    12_000, 11_025, 8_000, 7_350,
  ];
  const sampleRateIndex = Math.max(0, sampleRates.indexOf(sampleRate));
  const channels = Math.max(
    1,
    Math.min(7, Number(track?.audio?.channel_count) || 2),
  );
  return new Uint8Array([
    (objectType << 3) | (sampleRateIndex >> 1),
    ((sampleRateIndex & 1) << 7) | (channels << 3),
  ]).buffer;
}

async function configureDecoder(job, sampleDescription) {
  const track = job.track;
  if (!track) throw new Error("未找到视频中的音频轨道。");
  if (typeof AudioDecoder === "undefined") {
    throw new Error("当前 Chrome 不支持 WebCodecs 音频解码，请升级 Chrome。");
  }

  const config = {
    codec: String(track.codec || job.audioCodec || ""),
    sampleRate: Number(track.audio?.sample_rate) || 48_000,
    numberOfChannels: Number(track.audio?.channel_count) || 2,
  };
  if (!config.codec) throw new Error("B 站音频轨道缺少编解码器信息。");
  const description = getAudioSpecificConfig(sampleDescription, track);
  if (description) config.description = description;

  const support = await AudioDecoder.isConfigSupported(config);
  if (!support.supported) {
    throw new Error(`当前 Chrome 无法解码该音频格式：${config.codec}`);
  }

  job.decoder = new AudioDecoder({
    output: (audioData) => handleDecodedAudio(job, audioData),
    error: (error) => failJob(job, error),
  });
  job.decoder.configure(config);
}

async function decodeSamples(job, samples) {
  throwIfStopped(job);
  markActivity(job);
  if (!job.decoder) {
    await configureDecoder(job, samples[0]?.description);
  }

  for (const sample of samples) {
    throwIfStopped(job);
    const encoded = new EncodedAudioChunk({
      type: "key",
      timestamp: Math.round((sample.cts / sample.timescale) * 1_000_000),
      duration: Math.round((sample.duration / sample.timescale) * 1_000_000),
      data: sample.data,
    });
    job.decoder.decode(encoded);
  }
  await waitForQueueCapacity(job);
}

async function decodeAudioResponse(job, response) {
  const file = createFile();
  job.sampleChain = Promise.resolve();

  file.onError = (error) => {
    const parseError =
      error instanceof Error
        ? error
        : new Error(`MP4 音频解析失败：${String(error)}`);
    failJob(job, parseError);
  };
  file.onReady = (info) => {
    const track = (info.tracks || []).find((item) => item.type === "audio");
    if (!track) {
      failJob(job, new Error("视频中没有可识别的音频轨道。"));
      return;
    }
    job.track = track;
    file.setExtractionOptions(track.id, "asr-audio", { nbSamples: 64 });
    file.start();
  };
  file.onSamples = (trackId, user, samples) => {
    if (!samples?.length) return;
    job.sampleChain = job.sampleChain
      .then(() => decodeSamples(job, samples))
      .catch((error) => {
        failJob(job, error);
        throw error;
      });
  };

  const reader = response.body?.getReader?.();
  if (reader) {
    let receivedBytes = 0;
    while (true) {
      throwIfStopped(job);
      const { done, value } = await reader.read();
      if (done) break;
      markActivity(job);
      const source = value.buffer.slice(
        value.byteOffset,
        value.byteOffset + value.byteLength,
      );
      source.fileStart = receivedBytes;
      receivedBytes += value.byteLength;
      file.appendBuffer(source);
      await job.sampleChain;
      throwIfStopped(job);
    }
  } else {
    const data = (await response.arrayBuffer()).slice(0);
    data.fileStart = 0;
    file.appendBuffer(data);
  }

  file.flush();
  await job.sampleChain;
  throwIfStopped(job);
  if (!job.decoder) {
    throw new Error("音频流中没有可解码的声音数据。");
  }
  await job.decoder.flush();
  throwIfStopped(job);

  const state = job.decoderState;
  finalizeChunk(job, state.currentIndex);
  for (const index of [...state.buffers.keys()]) finalizeChunk(job, index);
  job.decoder.close();
  job.decoder = null;
}

async function fetchAndDecodeAudio(job) {
  const urls = [job.audioUrl, ...(job.backupAudioUrls || [])].filter(
    (url, index, all) => url && all.indexOf(url) === index,
  );
  if (!urls.length) throw new Error("没有可用的 B 站音频地址。");

  let lastError;
  for (const url of urls) {
    throwIfStopped(job);
    job.decoderState = {
      currentIndex: 0,
      buffers: new Map(),
      dataChunkCount: 0,
    };
    try {
      const response = await fetch(url, {
        credentials: "include",
        cache: "no-store",
        signal: job.controller.signal,
      });
      if (!response.ok) {
        throw new Error(
          `B 站音频流请求失败：${response.status}。请刷新视频页后重试。`,
        );
      }
      await decodeAudioResponse(job, response);
      return;
    } catch (error) {
      if (job.cancelRequested || job.failed) throw error;
      lastError = error;
      console.warn("[Bilibili Digest ASR] Audio source failed:", error);
    }
  }
  throw lastError || new Error("无法读取 B 站音频流。");
}

function findAsrError(data, status) {
  const error = new Error(
    data?.error?.message ||
      data?.message ||
      `DeepSeek 语音识别请求失败：${status}`,
  );
  error.status = status;
  return error;
}

function abortableDelay(job, milliseconds) {
  return new Promise((resolve, reject) => {
    if (job.cancelRequested) {
      reject(new Error("语音识别已取消。"));
      return;
    }
    const timeoutId = setTimeout(resolve, milliseconds);
    const onAbort = () => {
      clearTimeout(timeoutId);
      reject(new Error("语音识别已取消。"));
    };
    job.controller.signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function requestAsrChunk(job, chunk) {
  markActivity(job);
  if (!job.aiApiKey) throw new Error("DeepSeek API 密钥不可用。");

  const form = new FormData();
  form.append("file", chunk.blob, `bilibili-audio-${chunk.index}.wav`);
  const requestController = new AbortController();
  const linkAbort = () => requestController.abort();
  job.controller.signal.addEventListener("abort", linkAbort, { once: true });
  const timeoutId = setTimeout(
    () => requestController.abort(),
    ASR_REQUEST_TIMEOUT_MS,
  );

  try {
    const response = await fetch(YTD_SETTINGS.asrUrl(), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${job.aiApiKey}`,
      },
      body: form,
      signal: requestController.signal,
    });
    const responseText = await response.text();
    let data = null;
    try {
      data = responseText ? JSON.parse(responseText) : null;
    } catch (_error) {
      data = { message: responseText.slice(0, 500) };
    }
    if (!response.ok) throw findAsrError(data, response.status);
    if (typeof data?.text !== "string") {
      throw new Error("DeepSeek 语音识别返回了空内容。");
    }
    return data;
  } catch (error) {
    if (requestController.signal.aborted && !job.controller.signal.aborted) {
      const timeoutError = new Error(
        "DeepSeek 语音识别请求超过 180 秒，请重试。",
      );
      timeoutError.code = "ASR_TIMEOUT";
      throw timeoutError;
    }
    throw error;
  } finally {
    clearTimeout(timeoutId);
    job.controller.signal.removeEventListener("abort", linkAbort);
  }
}

async function recognizeChunk(job, chunk) {
  let lastError;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    throwIfStopped(job);
    try {
      return await requestAsrChunk(job, chunk);
    } catch (error) {
      lastError = error;
      const retryable =
        error instanceof TypeError ||
        error.status === 429 ||
        error.status === 500 ||
        error.status === 502 ||
        error.status === 503 ||
        error.status === 504 ||
        error.status === 550;
      if (!retryable || attempt === 2) throw error;
      await abortableDelay(job, 1_500 * 2 ** attempt);
    }
  }
  throw lastError;
}

async function saveRecognizedChunk(job, chunk, result) {
  markActivity(job);
  const durationMs =
    Number(result.duration_ms) ||
    Math.round(chunk.durationSeconds * 1000);
  job.completedChunks[chunk.index] = {
    index: chunk.index,
    start: chunk.start,
    text: YTD_ASR.normalizeText(result.text),
    durationMs,
  };
  job.stage = "recognizing";
  job.status = "running";
  job.totalChunks = Math.max(job.totalChunks, job.decoderState.dataChunkCount);
  await persistJob(job);
  broadcastProgress(job);
  notifyWorkers(job);
}

async function runAsrWorker(job) {
  while (true) {
    throwIfStopped(job);
    while (!job.queue.length && !job.producerDone) {
      await waitForWork(job);
      throwIfStopped(job);
    }
    if (!job.queue.length && job.producerDone) return;

    const chunk = job.queue.shift();
    notifyWorkers(job);
    if (Object.prototype.hasOwnProperty.call(job.completedChunks, chunk.index)) {
      continue;
    }
    const result = await recognizeChunk(job, chunk);
    await saveRecognizedChunk(job, chunk, result);
  }
}

async function runAsrWorkerSafely(job) {
  try {
    await runAsrWorker(job);
  } catch (error) {
    failJob(job, error);
    throw error;
  }
}

async function persistTranscript(job) {
  const orderedChunks = Object.values(job.completedChunks).sort(
    (a, b) => Number(a.index) - Number(b.index),
  );
  const normalized = YTD_ASR.buildTranscript(orderedChunks, job.duration);
  if (!normalized.transcript.length) {
    throw new Error("语音识别没有返回可用文字，请稍后重试。");
  }

  job.totalChunks = orderedChunks.length;
  await sendToBackground("asrWorkerPersistTranscript", {
    jobId: job.jobId,
    videoId: job.videoId,
    bvid: job.bvid,
    p: job.p,
    cid: job.cid,
    videoTitle: job.videoTitle,
    channelName: job.channelName,
    videoDescription: job.videoDescription,
    duration: job.duration,
    transcript: normalized.transcript,
    transcriptText: normalized.transcriptText,
    transcriptTimestamped: normalized.transcriptTextTimestamped,
    transcriptLanguage: normalized.language,
  });
}

async function runJob(inputJob) {
  const job = {
    ...inputJob,
    status: "running",
    stage: "preparing",
    startedAt: Date.now(),
    completedChunks:
      inputJob.completedChunks &&
      typeof inputJob.completedChunks === "object"
        ? { ...inputJob.completedChunks }
        : {},
    queue: [],
    waiters: [],
    producerDone: false,
    cancelRequested: false,
    failed: null,
    controller: new AbortController(),
    decoder: null,
    decoderState: null,
    track: null,
    lastActivity: Date.now(),
    persistChain: Promise.resolve(),
  };
  activeJobs.set(job.jobId, job);
  job.watchdogId = setInterval(() => {
    if (
      !job.producerDone &&
      Date.now() - job.lastActivity > ASR_STALL_TIMEOUT_MS
    ) {
      failJob(
        job,
        new Error(
          "音频处理超过 4 分钟没有进展，已停止。请检查网络后重试。",
        ),
      );
    }
  }, 15_000);
  let workerResults = Promise.resolve([]);

  try {
    const requestConfig = await sendToBackground(
      "asrWorkerGetConfig",
      {},
    );
    job.aiApiKey = requestConfig.aiApiKey;
    if (!job.aiApiKey) throw new Error("DeepSeek API 密钥不可用。");
    if (!job.totalChunks) {
      job.totalChunks = YTD_ASR.estimate(job.duration).requestCount;
    }
    await persistJob(job);
    broadcastProgress(job);

    job.stage = "downloading";
    await persistJob(job);
    broadcastProgress(job);

    const workers = Array.from(
      { length: YTD_ASR.MAX_CONCURRENT_REQUESTS },
      () => runAsrWorkerSafely(job),
    );
    workerResults = Promise.all(workers);
    workerResults.catch(() => {});

    await fetchAndDecodeAudio(job);
    throwIfStopped(job);
    job.producerDone = true;
    notifyWorkers(job);
    await workerResults;
    throwIfStopped(job);

    job.stage = "finalizing";
    await persistJob(job);
    broadcastProgress(job);
    await persistTranscript(job);
    job.status = "completed";
    job.stage = "completed";
    job.transcriptReady = true;
    job.totalChunks = Object.keys(job.completedChunks).length;
    await persistJob(job);
    broadcastProgress(job);
    chrome.runtime
      .sendMessage({
        action: "asrCompleted",
        jobId: job.jobId,
        videoId: job.videoId,
        bvid: job.bvid,
        p: job.p,
      })
      .catch(() => {});
  } catch (error) {
    job.producerDone = true;
    job.failed = job.failed || error;
    job.controller.abort();
    notifyWorkers(job);
    await workerResults.catch(() => []);
    if (job.cancelRequested || error?.code === "ASR_CANCELLED") {
      job.status = "cancelled";
      job.stage = "cancelled";
      job.error = "";
    } else {
      job.status = "error";
      job.stage = "error";
      job.error =
        job.failed?.message ||
        error?.message ||
        "语音识别失败，请稍后重试。";
      job.errorDetail = job.failed?.stack || error?.stack || "";
      console.error("[Bilibili Digest ASR] Job failed:", error);
    }
    await persistJob(job);
    broadcastProgress(job);
  } finally {
    clearInterval(job.watchdogId);
    try {
      job.decoder?.close();
    } catch (_error) {
      // The decoder may already be closed after a successful finalize.
    }
    activeJobs.delete(job.jobId);
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.target !== "offscreen") return false;

  if (message.action === "startAsrJob") {
    if (!message.job?.jobId || !message.job?.audioUrl) {
      sendResponse({
        success: false,
        error: "INVALID_ASR_JOB",
        message: "语音识别任务缺少音频地址。",
      });
      return false;
    }
    if (activeJobs.has(message.job.jobId)) {
      sendResponse({ success: true, alreadyRunning: true });
      return false;
    }
    void runJob(message.job);
    sendResponse({ success: true });
    return false;
  }

  if (message.action === "cancelAsrJob") {
    const job = activeJobs.get(message.jobId);
    if (job) {
      job.cancelRequested = true;
      job.controller.abort();
      notifyWorkers(job);
    }
    sendResponse({ success: true });
    return false;
  }

  return false;
});

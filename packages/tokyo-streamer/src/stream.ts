// ffmpeg process management with per-file format detection.

import { existsSync, mkdirSync, rmSync } from "fs";
import { join } from "path";

const MEDIA_ROOT = process.env.MEDIA_ROOT || "/media";
const HLS_DIR = process.env.HLS_DIR || "/tmp/tokyo-hls";

export interface SubtitleStream {
  codec: string;
  /** PGS, VOBSUB, XSUB, DVB — bitmap-based; cannot be muxed into HLS segments */
  isImageBased: boolean;
  language?: string;
}

export interface StreamInfo {
  videoCodec: string;
  pixFmt: string;
  width: number;
  height: number;
  frameRate: number;
  audioCodec: string;
  audioChannels: number;
  is10Bit: boolean;
  isHevc: boolean;
  subtitleStreams: SubtitleStream[];
}

const IMAGE_BASED_SUB_CODECS = new Set([
  "hdmv_pgs_subtitle",  // Blu-ray PGS
  "dvd_subtitle",       // DVD VOBSUB
  "xsub",               // DivX
  "dvb_subtitle",       // DVB bitmap
]);

// Text subtitle codecs that don't survive a clean MPEG-TS mux.
// ffmpeg writes them as "private data streams" and Plex's container parser
// can choke on the unknown PIDs — symptom: audio plays, video doesn't.
// Image-based subs are fine in MPEG-TS; these text formats need transcode/drop.
const MP4_TEXT_SUB_CODECS = new Set([
  "mov_text",   // MP4-style text subs (the common one)
  "subrip",     // .srt embedded as subrip
  "srt",
  "ass",
  "ssa",
  "webvtt",
  "vtt",
]);

interface ActiveStream {
  proc: ReturnType<typeof Bun.spawn>;
  file: string;
  startedAt: number;
  channel?: string;
  hlsDir?: string;
}

const activeStreams = new Map<string, ActiveStream>();

// Probe cache — avoids re-running ffprobe on the same file at every episode transition.
// Library channels cycle through the same files repeatedly; probing is ~200-500ms each time.
// TTL of 24 hours is plenty — codec info doesn't change without re-encoding.
const probeCache = new Map<string, { info: StreamInfo; cachedAt: number }>();
const PROBE_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

function probeCached(fullPath: string): { info: StreamInfo; fromCache: boolean } {
  const cached = probeCache.get(fullPath);
  if (cached && Date.now() - cached.cachedAt < PROBE_CACHE_TTL_MS) {
    return { info: cached.info, fromCache: true };
  }
  const info = probeFile(fullPath);
  probeCache.set(fullPath, { info, cachedAt: Date.now() });
  return { info, fromCache: false };
}

mkdirSync(HLS_DIR, { recursive: true });

/**
 * Probe a media file to determine format details.
 */
export function probeFile(fullPath: string): StreamInfo {
  const result = Bun.spawnSync([
    "ffprobe", "-v", "quiet",
    "-print_format", "json",
    "-show_streams",
    fullPath,
  ]);

  if (result.exitCode !== 0) {
    throw new Error(`ffprobe failed: ${result.stderr.toString()}`);
  }

  const data = JSON.parse(result.stdout.toString());
  const streams = data.streams || [];

  const video = streams.find((s: any) => s.codec_type === "video");
  const audio = streams.find((s: any) => s.codec_type === "audio");
  const subtitles = streams.filter((s: any) => s.codec_type === "subtitle");

  if (!video) throw new Error("No video stream found");

  // Parse frame rate — handle fractional like "24000/1001" and bogus like "120/1"
  let frameRate = 24;
  const avg = video.avg_frame_rate || video.r_frame_rate || "24/1";
  const [num, den] = avg.split("/").map(Number);
  if (den && den > 0) {
    const parsed = num / den;
    // Clamp unreasonable rates (telecine artifacts)
    frameRate = parsed > 60 ? 24 : parsed;
  }

  const pixFmt = video.pix_fmt || "yuv420p";
  const is10Bit = pixFmt.includes("10") || pixFmt.includes("p10");

  const subtitleStreams: SubtitleStream[] = subtitles.map((s: any) => ({
    codec: s.codec_name,
    isImageBased: IMAGE_BASED_SUB_CODECS.has(s.codec_name),
    language: s.tags?.language,
  }));

  return {
    videoCodec: video.codec_name,
    pixFmt,
    width: video.width || 1920,
    height: video.height || 1080,
    frameRate,
    audioCodec: audio?.codec_name || "unknown",
    audioChannels: audio?.channels || 2,
    is10Bit,
    isHevc: video.codec_name === "hevc" || video.codec_name === "h265",
    subtitleStreams,
  };
}

/**
 * Build ffmpeg args based on probed stream info.
 */
export function buildFfmpegArgs(opts: {
  fullPath: string;
  offsetSeconds: number;
  info: StreamInfo;
  outputArgs: string[];
  channel?: string;
  realtime?: boolean;
  /** 'hls' drops image-based subs (can't mux PGS/VOBSUB into HLS segments) */
  outputType?: "hls" | "mpegts";
  /**
   * Shift all output timestamps by this many seconds so that PTS is continuous
   * across episode boundaries. Without this, each ffmpeg invocation starts PTS
   * near 0 and Plex interprets the drop as a skip-back.
   *
   * Calculation: prevEpisodeEndPts - thisEpisode.offsetSeconds
   * Leave as 0 (or omit) for the first episode.
   */
  ptsOffsetSeconds?: number;
}): string[] {
  const { fullPath, offsetSeconds, info, outputArgs, channel, realtime, outputType = "hls", ptsOffsetSeconds } = opts;
  const args = [
    "ffmpeg",
    "-hide_banner",
    "-loglevel", "warning",
    "-nostats",
  ];

  if (realtime) {
    args.push("-re");
  }

  // Seek before input for fast keyframe-level seeking (both HLS and MPEG-TS).
  // This jumps to the nearest keyframe before the offset, giving clean output.
  if (offsetSeconds > 0) {
    args.push("-ss", String(offsetSeconds));
  }

  args.push("-fflags", "+genpts+discardcorrupt", "-i", fullPath);

  // Determine which subtitle streams to include.
  // HLS segments can't carry image-based subs (PGS, VOBSUB) — drop those.
  // MPEG-TS pipe drops MP4-style text subs (mov_text, srt, ass) — they get
  // muxed as private data streams that Plex can't decode and breaks playback.
  const subsToInclude = outputType === "mpegts"
    ? info.subtitleStreams.filter((s) => !MP4_TEXT_SUB_CODECS.has(s.codec))
    : info.subtitleStreams.filter((s) => !s.isImageBased);

  // When mapping subtitle streams, we must also explicitly map video and audio
  // (ffmpeg ignores default stream selection once any -map flag is present).
  if (subsToInclude.length > 0) {
    args.push("-map", "0:v:0", "-map", "0:a", "-map", "0:s");
  }

  // Video encoding
  if (info.isHevc || info.is10Bit) {
    // Must transcode — HEVC/10-bit can't be copied to HLS H.264
    args.push(
      "-pix_fmt", "yuv420p",
      "-c:v", "h264_nvenc", "-preset", "p4", "-cq", "23",
      "-r", String(Math.round(info.frameRate)),
      "-g", String(Math.round(info.frameRate * 2)),
      "-keyint_min", String(Math.round(info.frameRate * 2)),
    );
  } else {
    // H.264 8-bit — can copy video directly
    args.push("-c:v", "copy");
  }

  // Audio encoding
  if (info.audioCodec === "aac") {
    args.push("-c:a", "copy");
  } else {
    args.push("-c:a", "aac", "-b:a", "128k", "-ar", "48000", "-ac", "2");
  }

  // Subtitle passthrough
  if (subsToInclude.length > 0) {
    args.push("-c:s", "copy");
  }

  if (channel) {
    args.push("-metadata", `service_provider=Maisie`);
    args.push("-metadata", `service_name=${channel}`);
  }

  // Shift output timestamps so PTS is continuous across episode boundaries.
  // Each ffmpeg invocation would otherwise reset PTS to ~0, causing Plex to
  // interpret the drop as a skip-back.
  if (ptsOffsetSeconds && ptsOffsetSeconds > 0) {
    args.push("-output_ts_offset", String(ptsOffsetSeconds));
  }

  args.push(...outputArgs);
  return args;
}

/**
 * Start an HLS stream from a URL input (e.g., HDHR PRIME MPEG-TS).
 * No probe — assumes H.264 + AC3/AAC.
 */
export function startHlsFromUrl(
  url: string,
  id: string,
  channel?: string,
): { hlsDir: string; cleanup: () => void } {
  stopStream(id);

  const streamDir = join(HLS_DIR, id);
  try { rmSync(streamDir, { recursive: true }); } catch {}
  mkdirSync(streamDir, { recursive: true });
  const playlistPath = join(streamDir, "stream.m3u8");

  console.log(`[hls:${id}] Starting URL stream from ${url}`);

  const args = [
    "ffmpeg",
    "-hide_banner",
    "-loglevel", "warning",
    "-nostats",
    "-analyzeduration", "10000000",
    "-probesize", "10000000",
    "-fflags", "+genpts+discardcorrupt+nobuffer",
    "-i", url,
    "-c:v", "copy",
    "-bsf:v", "dump_extra",
    "-c:a", "aac", "-b:a", "128k", "-ar", "48000", "-ac", "2",
    "-f", "hls",
    "-hls_time", "4",
    "-hls_list_size", "20",
    "-hls_flags", "append_list",
    "-hls_segment_filename", join(streamDir, "seg%05d.ts"),
    playlistPath,
  ];

  const proc = Bun.spawn(args, {
    stdout: "ignore",
    stderr: "pipe",
  });

  (async () => {
    const reader = proc.stderr.getReader();
    const decoder = new TextDecoder();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const text = decoder.decode(value).trim();
      if (text) console.error(`[hls:${id}] ${text}`);
    }
  })();

  const stream: ActiveStream = { proc, file: url, startedAt: Date.now(), channel, hlsDir: streamDir };
  activeStreams.set(id, stream);

  proc.exited.then((code) => {
    console.log(`[hls:${id}] ffmpeg exited (code ${code})`);
    if (activeStreams.get(id)?.proc === proc) {
      activeStreams.delete(id);
    }
  });

  return { hlsDir: streamDir, cleanup: () => stopStream(id) };
}

/**
 * Start an HLS stream for a media file.
 */
export function startHlsStream(
  file: string,
  offsetSeconds: number,
  id: string,
  channel?: string,
): { hlsDir: string; cleanup: () => void } {
  const fullPath = `${MEDIA_ROOT}/${file}`;
  if (!existsSync(fullPath)) throw new Error(`File not found: ${fullPath}`);

  stopStream(id);

  const streamDir = join(HLS_DIR, id);
  // Clean and recreate — rmSync then mkdirSync to ensure empty dir
  try { rmSync(streamDir, { recursive: true }); } catch {}
  mkdirSync(streamDir, { recursive: true });
  const playlistPath = join(streamDir, "stream.m3u8");

  const info = probeFile(fullPath);
  const subSummary = info.subtitleStreams.length > 0
    ? info.subtitleStreams.map((s) => `${s.codec}${s.language ? `(${s.language})` : ""}${s.isImageBased ? "[img]" : ""}`).join(",")
    : "none";
  console.log(`[hls:${id}] Probed: ${info.videoCodec} ${info.width}x${info.height} ${info.pixFmt} ${info.frameRate}fps, audio=${info.audioCodec}, subs=${subSummary}`);
  const subsIncluded = info.subtitleStreams.filter((s) => !s.isImageBased);
  console.log(`[hls:${id}] Strategy: video=${info.isHevc || info.is10Bit ? "nvenc transcode" : "copy"}, audio=${info.audioCodec === "aac" ? "copy" : "transcode"}, subs=${subsIncluded.length > 0 ? `${subsIncluded.length} track(s) copy` : "none"}`);

  const outputArgs = [
    "-f", "hls",
    "-hls_time", "4",
    "-hls_list_size", "20",
    "-hls_flags", "append_list",
    "-hls_segment_filename", join(streamDir, "seg%05d.ts"),
    playlistPath,
  ];

  const args = buildFfmpegArgs({ fullPath, offsetSeconds, info, outputArgs, channel, realtime: true, outputType: "hls" });

  const proc = Bun.spawn(args, {
    stdout: "ignore",
    stderr: "pipe",
  });

  (async () => {
    const reader = proc.stderr.getReader();
    const decoder = new TextDecoder();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const text = decoder.decode(value).trim();
      if (text) console.error(`[hls:${id}] ${text}`);
    }
  })();

  const stream: ActiveStream = { proc, file, startedAt: Date.now(), channel, hlsDir: streamDir };
  activeStreams.set(id, stream);

  proc.exited.then((code) => {
    console.log(`[hls:${id}] ffmpeg exited (code ${code})`);
    // Only remove from map if this is still the active stream (not replaced)
    if (activeStreams.get(id)?.proc === proc) {
      activeStreams.delete(id);
    }
    // Never delete the HLS dir here — let startHlsStream handle cleanup
  });

  return { hlsDir: streamDir, cleanup: () => stopStream(id) };
}

/**
 * Start an MPEG-TS pipe stream (for hdhr-protect / Plex).
 */
export function startStream(
  file: string,
  offsetSeconds: number,
  id: string,
  channel?: string,
  ptsOffsetSeconds?: number,
): { body: ReadableStream; cleanup: () => void } {
  const fullPath = `${MEDIA_ROOT}/${file}`;
  if (!existsSync(fullPath)) throw new Error(`File not found: ${fullPath}`);

  stopStream(id);

  const { info, fromCache } = probeCached(fullPath);
  const subSummary = info.subtitleStreams.length > 0
    ? info.subtitleStreams.map((s) => `${s.codec}${s.language ? `(${s.language})` : ""}`).join(",")
    : "none";
  console.log(`[stream:${id}] Probe${fromCache ? " (cached)" : ""}: ${info.videoCodec} ${info.pixFmt} ${info.frameRate}fps, subs=${subSummary}`);

  const outputArgs = [
    "-f", "mpegts",
    "-mpegts_flags", "+resend_headers",
    "-flush_packets", "1",
    "pipe:1",
  ];

  console.log(`[stream:${id}] Strategy: video=${(info.isHevc || info.is10Bit) ? "nvenc transcode" : "copy"}, audio=${info.audioCodec === "aac" ? "copy" : "transcode"}, subs=${info.subtitleStreams.length > 0 ? `${info.subtitleStreams.length} track(s) copy` : "none"}${ptsOffsetSeconds ? `, pts_offset=${ptsOffsetSeconds}s` : ""}`);
  const args = buildFfmpegArgs({ fullPath, offsetSeconds, info, outputArgs, channel, realtime: true, outputType: "mpegts", ptsOffsetSeconds });

  const proc = Bun.spawn(args, {
    stdout: "pipe",
    stderr: "pipe",
  });

  (async () => {
    const reader = proc.stderr.getReader();
    const decoder = new TextDecoder();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const text = decoder.decode(value).trim();
      if (text) console.error(`[stream:${id}] ${text}`);
    }
  })();

  const stream: ActiveStream = { proc, file, startedAt: Date.now(), channel };
  activeStreams.set(id, stream);

  proc.exited.then((code) => {
    console.log(`[stream:${id}] ffmpeg exited (code ${code})`);
    if (activeStreams.get(id)?.proc === proc) {
      activeStreams.delete(id);
    }
  });

  return { body: proc.stdout as unknown as ReadableStream, cleanup: () => stopStream(id) };
}

export function stopStream(id: string): boolean {
  const stream = activeStreams.get(id);
  if (!stream) return false;
  activeStreams.delete(id);
  try { stream.proc.kill(); } catch {}
  // Don't delete HLS dir here — startHlsStream handles cleanup before creating new stream
  return true;
}

export function getStreamHlsDir(id: string): string | null {
  return activeStreams.get(id)?.hlsDir ?? null;
}

export function getActiveStreams(): {
  id: string;
  file: string;
  channel?: string;
  uptimeMs: number;
  hls: boolean;
}[] {
  const now = Date.now();
  return Array.from(activeStreams.entries()).map(([id, s]) => ({
    id,
    file: s.file,
    channel: s.channel,
    uptimeMs: now - s.startedAt,
    hls: !!s.hlsDir,
  }));
}

export function checkMediaRoot(): boolean {
  return existsSync(MEDIA_ROOT);
}

export function checkFfmpeg(): boolean {
  try {
    const proc = Bun.spawnSync(["ffmpeg", "-version"]);
    return proc.exitCode === 0;
  } catch {
    return false;
  }
}

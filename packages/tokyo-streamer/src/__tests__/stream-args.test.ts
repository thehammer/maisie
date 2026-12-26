import { describe, test, expect } from "bun:test";
import { buildFfmpegArgs, type StreamInfo } from "../stream";

// ── The PTS-reset bug ──────────────────────────────────────────────────────────
//
// Each library channel episode is a separate ffmpeg process. Without
// -output_ts_offset, episode 2 starts at PTS ≈ offsetSeconds (e.g. 3s) while
// episode 1 ended at PTS ≈ 1440s. Plex sees the PTS drop by ~1437 seconds and
// interprets it as the stream jumping back in time — manifesting as a visible
// skip-back on screen.
//
// The fix: pass -output_ts_offset <N> to each episode's ffmpeg so that output
// PTS is monotonically increasing across episode boundaries.
//
//   Episode 1: natural PTS (no shift)  →  ends at PTS ≈ 1440s
//   Episode 2: -output_ts_offset 1437  →  PTS 3 + 1437 = 1440  ✓  continuous

const baseInfo: StreamInfo = {
  videoCodec: "h264",
  pixFmt: "yuv420p",
  width: 1920,
  height: 1080,
  frameRate: 24,
  audioCodec: "aac",
  audioChannels: 2,
  is10Bit: false,
  isHevc: false,
  subtitleStreams: [],
};

const mpegtsOutputArgs = ["-f", "mpegts", "-mpegts_flags", "+resend_headers", "-flush_packets", "1", "pipe:1"];

describe("buildFfmpegArgs — PTS continuity across episode boundaries", () => {
  test("includes -output_ts_offset when ptsOffsetSeconds > 0", () => {
    // Episode 2 prefetched at offset 3s; episode 1 ended at PTS 1440s.
    // Shift = 1440 - 3 = 1437 so episode 2 PTS starts at 1440. Continuous.
    const args = buildFfmpegArgs({
      fullPath: "/media/show/s01e02.mkv",
      offsetSeconds: 3,
      info: baseInfo,
      outputArgs: mpegtsOutputArgs,
      ptsOffsetSeconds: 1437,
      outputType: "mpegts",
    });

    const idx = args.indexOf("-output_ts_offset");
    expect(idx).toBeGreaterThan(-1);
    expect(args[idx + 1]).toBe("1437");
  });

  test("does NOT include -output_ts_offset when ptsOffsetSeconds is 0", () => {
    // First episode — let the file's natural PTS determine the starting point.
    const args = buildFfmpegArgs({
      fullPath: "/media/show/s01e01.mkv",
      offsetSeconds: 600,
      info: baseInfo,
      outputArgs: mpegtsOutputArgs,
      ptsOffsetSeconds: 0,
      outputType: "mpegts",
    });
    expect(args).not.toContain("-output_ts_offset");
  });

  test("does NOT include -output_ts_offset when ptsOffsetSeconds is absent", () => {
    const args = buildFfmpegArgs({
      fullPath: "/media/show/s01e01.mkv",
      offsetSeconds: 0,
      info: baseInfo,
      outputArgs: mpegtsOutputArgs,
      outputType: "mpegts",
    });
    expect(args).not.toContain("-output_ts_offset");
  });

  test("-output_ts_offset is placed after codec args and before output format", () => {
    // ffmpeg requires output options to appear before the output filename/pipe.
    const args = buildFfmpegArgs({
      fullPath: "/media/show/s01e02.mkv",
      offsetSeconds: 0,
      info: baseInfo,
      outputArgs: ["-f", "mpegts", "pipe:1"],
      ptsOffsetSeconds: 1440,
      outputType: "mpegts",
    });

    const ptsIdx = args.indexOf("-output_ts_offset");
    const formatIdx = args.lastIndexOf("-f");  // the -f from outputArgs
    expect(ptsIdx).toBeGreaterThan(-1);
    expect(ptsIdx).toBeLessThan(formatIdx);
  });

  test("computed PTS offset produces continuous timestamps at episode boundary", () => {
    // Scenario: episode 1 plays from offset 600s with 840s remaining.
    // Expected end PTS = 600 + 840 = 1440s.
    // Episode 2 starts at offset 3s (prefetch).
    // Required shift = 1440 - 3 = 1437s.
    const ep1OffsetSeconds = 600;
    const ep1RemainingMs  = 840_000;
    const ep2OffsetSeconds = 3;

    const ep1EndPts = ep1OffsetSeconds + ep1RemainingMs / 1000; // 1440
    const ep2PtsOffset = ep1EndPts - ep2OffsetSeconds;          // 1437

    const args = buildFfmpegArgs({
      fullPath: "/media/show/s01e02.mkv",
      offsetSeconds: ep2OffsetSeconds,
      info: baseInfo,
      outputArgs: mpegtsOutputArgs,
      ptsOffsetSeconds: ep2PtsOffset,
      outputType: "mpegts",
    });

    const idx = args.indexOf("-output_ts_offset");
    expect(idx).toBeGreaterThan(-1);
    expect(Number(args[idx + 1])).toBe(ep2PtsOffset);
    // Episode 2 PTS at start = ep2OffsetSeconds + ep2PtsOffset = 1440 = ep1EndPts ✓
    expect(ep2OffsetSeconds + ep2PtsOffset).toBe(ep1EndPts);
  });
});

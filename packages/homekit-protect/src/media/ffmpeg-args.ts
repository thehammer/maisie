import type { StreamPlan } from './channel-select.ts'

/*
 * Builds the ffmpeg argument list for one HomeKit live view: RTSPS in, SRTP out (video + AAC-ELD audio).
 * The argument shape (RTP/SRTP muxer options, AAC-ELD via libfdk_aac, x264 settings HomeKit accepts) follows the
 * well-trodden Homebridge camera pipeline as used by homebridge-unifi-protect (ISC, hjdhjd). B5: nothing is imported
 * from homebridge-plugin-utils; this is our own implementation of the same wire contract.
 */

export interface SrtpTarget {
  address: string
  port: number
  ssrc: number
  payloadType: number
  srtp: { key: Buffer; salt: Buffer }
}

export interface FfmpegStreamOptions {
  input: string
  plan: StreamPlan
  video: { target: SrtpTarget; width: number; height: number; fps: number; maxBitrateKbps: number; mtu: number }
  // packetTimeMs is what HomeKit asked for; AAC-ELD fixes its own frame length, so ffmpeg needs no option for it.
  audio?: { target: SrtpTarget; sampleRateKHz: number; packetTimeMs: number; bitrateKbps: number; channels: number }
}

/*
 * Audio RTP packet size. Without a limit ffmpeg's rtp muxer uses 1472 bytes and packs ~0.35 s of AAC-ELD into every
 * packet (measured: 54 packets of ~1.2 KB in 20 s instead of ~1000 of ~90 B). HomeKit expects one or two audio frames per
 * packet, cannot play the aggregated form, and a live view then stalls on audio until iOS gives up and restarts it every
 * ~30 s. 188 bytes is what the Homebridge camera pipelines use for the same reason.
 */
const AUDIO_PKT_SIZE = 188

/** Copied channels taller than this get their declared H.264 level capped at 4.0 (720p channels are already 3.1). */
const COPY_LEVEL_FIX_ABOVE_HEIGHT = 720

function srtpOutput(target: SrtpTarget, mtu?: number): string[] {
  const params = Buffer.concat([target.srtp.key, target.srtp.salt]).toString('base64')
  const query = `rtcpport=${target.port}${mtu !== undefined ? `&pkt_size=${mtu}` : ''}`
  return [
    '-payload_type', String(target.payloadType),
    // HomeKit hands us an unsigned 32-bit SSRC (e.g. 4125238403) but ffmpeg's rtp muxer only accepts a signed
    // 32-bit int. `| 0` reinterprets the same 32 bits as signed, so the RTP header still carries the exact value.
    '-ssrc', String(target.ssrc | 0),
    '-f', 'rtp',
    '-srtp_out_suite', 'AES_CM_128_HMAC_SHA1_80',
    '-srtp_out_params', params,
    `srtp://${target.address}:${target.port}?${query}`,
  ]
}

export function buildFfmpegArgs(opts: FfmpegStreamOptions): string[] {
  const { plan, video, audio } = opts
  const args: string[] = ['-hide_banner', '-nostats', '-loglevel', 'warning', '-fflags', '+discardcorrupt', '-i', opts.input]

  // Video output
  args.push('-map', '0:v:0')
  if (plan.mode === 'copy') {
    args.push('-c:v', 'copy')
    // HomeKit only plays H.264 up to level 4.0, but the G3 Flex cameras declare level 4.1 on their 1080p channel and
    // iOS then refuses the stream without an error (packets arrive, the live view spins, then restarts every ~30 s;
    // found on Tokyo: Loft is level 4.0 and works, Basement/Gathering Room are 4.1 and did not). A 1080p channel at the
    // frame rates Protect uses fits level 4.0, so rewrite the SPS level in place; this is not a re-encode.
    if (plan.channel.height > COPY_LEVEL_FIX_ABOVE_HEIGHT) args.push('-bsf:v', 'h264_metadata=level=40')
  } else {
    const bitrate = `${video.maxBitrateKbps}k`
    args.push(
      '-c:v', 'libx264',
      '-preset', 'veryfast',
      '-tune', 'zerolatency',
      '-pix_fmt', 'yuv420p',
      '-profile:v', 'high',
      '-level:v', '4.0',
      '-bf', '0',
      '-r', String(video.fps),
      '-s', `${video.width}x${video.height}`,
      '-b:v', bitrate,
      '-maxrate', bitrate,
      '-bufsize', `${video.maxBitrateKbps * 2}k`,
    )
  }
  if (!audio) args.push('-an')
  args.push(...srtpOutput(video.target, video.mtu))

  // Audio output (the camera may have no audio track, hence the optional map)
  if (audio) {
    args.push(
      '-map', '0:a:0?',
      '-vn',
      '-c:a', 'libfdk_aac',
      '-profile:a', 'aac_eld',
      '-flags', '+global_header',
      '-ar', `${audio.sampleRateKHz}k`,
      '-b:a', `${audio.bitrateKbps}k`,
      '-ac', String(audio.channels),
      '-bufsize', `${audio.bitrateKbps * 2}k`,
      ...srtpOutput(audio.target, AUDIO_PKT_SIZE),
    )
  }
  return args
}

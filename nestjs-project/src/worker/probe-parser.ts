export class NoVideoStreamError extends Error {
  constructor() {
    super('File has no video stream');
    this.name = 'NoVideoStreamError';
  }
}

export interface MediaSummary {
  durationSeconds: number | null;
  formatName: string | null;
  bitRate: number | null;
  sizeBytes: number | null;
  video: {
    codec: string | null;
    width: number | null;
    height: number | null;
    frameRate: number | null;
    pixelFormat: string | null;
  };
  audio: {
    codec: string | null;
    channels: number | null;
    sampleRate: number | null;
  } | null;
}

interface FfprobeStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  r_frame_rate?: string;
  pix_fmt?: string;
  channels?: number;
  sample_rate?: string;
}

interface FfprobeOutput {
  format?: {
    duration?: string;
    format_name?: string;
    bit_rate?: string;
    size?: string;
  };
  streams?: FfprobeStream[];
}

function toNumber(value: string | number | undefined): number | null {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function parseFrameRate(value: string | undefined): number | null {
  if (!value) return null;
  const [num, den] = value.split('/').map(Number);
  if (!Number.isFinite(num) || !Number.isFinite(den) || den === 0) return null;
  return Math.round((num / den) * 1000) / 1000;
}

/** Pure parser for `ffprobe -print_format json -show_format -show_streams`. */
export function parseProbeOutput(raw: string): MediaSummary {
  const parsed = JSON.parse(raw) as FfprobeOutput;
  const streams = parsed.streams ?? [];
  const video = streams.find((s) => s.codec_type === 'video');
  if (!video) throw new NoVideoStreamError();
  const audio = streams.find((s) => s.codec_type === 'audio');

  return {
    durationSeconds: toNumber(parsed.format?.duration),
    formatName: parsed.format?.format_name ?? null,
    bitRate: toNumber(parsed.format?.bit_rate),
    sizeBytes: toNumber(parsed.format?.size),
    video: {
      codec: video.codec_name ?? null,
      width: video.width ?? null,
      height: video.height ?? null,
      frameRate: parseFrameRate(video.r_frame_rate),
      pixelFormat: video.pix_fmt ?? null,
    },
    audio: audio
      ? {
          codec: audio.codec_name ?? null,
          channels: audio.channels ?? null,
          sampleRate: toNumber(audio.sample_rate),
        }
      : null,
  };
}

/** Frame at 10 % of the duration, kept inside the file; 0 s when unknown (TD-04). */
export function thumbnailTimestamp(durationSeconds: number | null): number {
  if (durationSeconds === null || durationSeconds <= 0) return 0;
  return Math.min(durationSeconds * 0.1, Math.max(durationSeconds - 0.1, 0));
}

const PERMANENT_FAILURE_PATTERNS = [
  'Invalid data found when processing input',
  'moov atom not found',
];

/** True when ffprobe/ffmpeg stderr says the *file* is bad (retrying cannot help). */
export function isPermanentMediaFailure(stderr: string): boolean {
  return PERMANENT_FAILURE_PATTERNS.some((p) => stderr.includes(p));
}

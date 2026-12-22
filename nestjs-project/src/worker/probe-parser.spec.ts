import { redactUrls } from './media.service';
import {
  NoVideoStreamError,
  isPermanentMediaFailure,
  parseProbeOutput,
  thumbnailTimestamp,
} from './probe-parser';

const typical = JSON.stringify({
  format: {
    duration: '12.480000',
    format_name: 'mov,mp4,m4a,3gp,3g2,mj2',
    bit_rate: '830000',
    size: '1296000',
  },
  streams: [
    {
      codec_type: 'video',
      codec_name: 'h264',
      width: 1280,
      height: 720,
      r_frame_rate: '30000/1001',
      pix_fmt: 'yuv420p',
    },
    {
      codec_type: 'audio',
      codec_name: 'aac',
      channels: 2,
      sample_rate: '48000',
    },
  ],
});

describe('parseProbeOutput', () => {
  it('should summarise duration, format, video and audio streams', () => {
    const summary = parseProbeOutput(typical);
    expect(summary.durationSeconds).toBe(12.48);
    expect(summary.formatName).toBe('mov,mp4,m4a,3gp,3g2,mj2');
    expect(summary.bitRate).toBe(830000);
    expect(summary.sizeBytes).toBe(1296000);
    expect(summary.video).toEqual({
      codec: 'h264',
      width: 1280,
      height: 720,
      frameRate: 29.97,
      pixelFormat: 'yuv420p',
    });
    expect(summary.audio).toEqual({
      codec: 'aac',
      channels: 2,
      sampleRate: 48000,
    });
  });

  it('should return a null audio summary and null duration when absent', () => {
    const summary = parseProbeOutput(
      JSON.stringify({
        format: {},
        streams: [{ codec_type: 'video', codec_name: 'vp9' }],
      }),
    );
    expect(summary.audio).toBeNull();
    expect(summary.durationSeconds).toBeNull();
    expect(summary.video.frameRate).toBeNull();
  });

  it('should throw NoVideoStreamError for an audio-only file', () => {
    const audioOnly = JSON.stringify({
      format: { duration: '3' },
      streams: [{ codec_type: 'audio', codec_name: 'mp3' }],
    });
    expect(() => parseProbeOutput(audioOnly)).toThrow(NoVideoStreamError);
  });

  it('should reject output that is not JSON', () => {
    expect(() => parseProbeOutput('not json')).toThrow();
  });
});

describe('thumbnailTimestamp', () => {
  it('should pick 10 % of the duration', () => {
    expect(thumbnailTimestamp(100)).toBe(10);
  });

  it('should stay inside very short videos', () => {
    expect(thumbnailTimestamp(0.5)).toBeCloseTo(0.05, 5);
    expect(thumbnailTimestamp(0.05)).toBe(0);
  });

  it('should use the first frame when the duration is unknown or zero', () => {
    expect(thumbnailTimestamp(null)).toBe(0);
    expect(thumbnailTimestamp(0)).toBe(0);
  });
});

describe('isPermanentMediaFailure', () => {
  it('should flag corrupt-file messages as permanent', () => {
    expect(
      isPermanentMediaFailure('x: Invalid data found when processing input'),
    ).toBe(true);
    expect(isPermanentMediaFailure('moov atom not found')).toBe(true);
  });

  it('should treat network-style failures as transient', () => {
    expect(
      isPermanentMediaFailure('Server returned 503 Service Unavailable'),
    ).toBe(false);
    expect(isPermanentMediaFailure('Connection refused')).toBe(false);
  });
});

describe('redactUrls', () => {
  it('should remove presigned URLs (and their signatures) from error text', () => {
    const text =
      'http://minio:9000/b/k.mp4?X-Amz-Signature=abc123&X-Amz-Expires=1 : Invalid data found';
    const out = redactUrls(text);
    expect(out).toBe('<url> : Invalid data found');
    expect(out).not.toContain('abc123');
  });
});

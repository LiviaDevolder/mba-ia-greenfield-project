import { execFile } from 'child_process';
import { mkdtemp, readFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { promisify } from 'util';
import { Injectable } from '@nestjs/common';
import { UnrecoverableError } from 'bullmq';
import {
  MediaSummary,
  NoVideoStreamError,
  isPermanentMediaFailure,
  parseProbeOutput,
} from './probe-parser';

const execFileAsync = promisify(execFile);
const PROBE_TIMEOUT_MS = 120_000;
const THUMBNAIL_TIMEOUT_MS = 180_000;

/** Replaces any http(s) URL (presigned URLs carry credentials in the query). */
export function redactUrls(text: string): string {
  return text.replace(/https?:\/\/\S+/g, '<url>');
}

interface ExecError extends Error {
  stderr?: string;
}

/** Wraps the ffprobe/ffmpeg CLIs. Sources are HTTP(S) URLs read with range requests (TD-04). */
@Injectable()
export class MediaService {
  async probe(sourceUrl: string): Promise<MediaSummary> {
    let stdout: string;
    try {
      ({ stdout } = await execFileAsync(
        'ffprobe',
        [
          '-v',
          'error',
          '-protocol_whitelist',
          'http,https,tcp,tls',
          '-print_format',
          'json',
          '-show_format',
          '-show_streams',
          sourceUrl,
        ],
        { timeout: PROBE_TIMEOUT_MS, maxBuffer: 10 * 1024 * 1024 },
      ));
    } catch (err) {
      throw this.classify(err as ExecError, 'ffprobe');
    }
    try {
      return parseProbeOutput(stdout);
    } catch (err) {
      if (err instanceof NoVideoStreamError) {
        throw new UnrecoverableError(err.message);
      }
      throw err;
    }
  }

  async extractThumbnail(
    sourceUrl: string,
    atSeconds: number,
  ): Promise<Buffer> {
    const dir = await mkdtemp(join(tmpdir(), 'thumb-'));
    const out = join(dir, 'thumb.jpg');
    try {
      try {
        await execFileAsync(
          'ffmpeg',
          [
            '-v',
            'error',
            '-y',
            '-protocol_whitelist',
            'http,https,tcp,tls',
            '-ss',
            atSeconds.toFixed(3),
            '-i',
            sourceUrl,
            '-frames:v',
            '1',
            '-vf',
            'scale=640:-2',
            '-q:v',
            '3',
            out,
          ],
          { timeout: THUMBNAIL_TIMEOUT_MS },
        );
      } catch (err) {
        throw this.classify(err as ExecError, 'ffmpeg');
      }
      const buffer = await readFile(out);
      if (buffer.length === 0)
        throw new Error('ffmpeg produced an empty thumbnail');
      return buffer;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  private classify(err: ExecError, tool: string): Error {
    const stderr = err.stderr ?? '';
    // The source is a presigned URL: never let its signature reach the DB or API responses.
    const message = `${tool} failed: ${redactUrls((stderr || err.message).trim()).slice(0, 400)}`;
    return isPermanentMediaFailure(stderr)
      ? new UnrecoverableError(message)
      : new Error(message);
  }
}

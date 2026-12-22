/**
 * `@Processor` / `@InjectQueue` need a static name at decoration time, so the
 * queue name is resolved from the environment when the module is first loaded.
 * Tests override it (test/setup-test-env.ts) to stay away from the dev queue.
 */
export const VIDEO_QUEUE_NAME =
  process.env.VIDEO_QUEUE_NAME || 'video-processing';

export const PROCESS_VIDEO_JOB = 'process-video';

export interface ProcessVideoJobData {
  videoId: string;
  storageKey: string;
}

/** BullMQ rejects custom job ids containing ":" — keep it dash-separated. */
export function processVideoJobId(videoId: string): string {
  return `process-video-${videoId}`;
}

import * as VideoThumbnails from 'expo-video-thumbnails';

export type ExtractedFrame = {
  uri: string;
  width: number;
  height: number;
  /** Position in the clip this frame was pulled from, in milliseconds. */
  timeMs: number;
};

export type ExtractOptions = {
  /** How many frames to pull out of the clip. */
  count: number;
  /** Length of the recorded clip in milliseconds. */
  durationMs: number;
  /** JPEG quality, 0..1. Lower means a smaller upload. */
  quality?: number;
  onProgress?: (done: number, total: number) => void;
};

/**
 * Pulls evenly spaced JPEG frames out of a local video file.
 *
 * Sample points are placed at the midpoint of each equal slice of the clip rather than at
 * slice boundaries, because the very first and very last frames of a phone recording are
 * often black or motion-blurred as the sensor and encoder settle.
 *
 * NOTE: expo-video-thumbnails carries a deprecation banner in favour of expo-video's
 * `generateThumbnailsAsync`. We stay on it deliberately: `generateThumbnailsAsync` hands
 * back native image references with no file URI, and a URI is exactly what we need to put
 * a frame into a multipart upload. This module is the only place that dependency is
 * touched, so replacing it later is a single-file change.
 */
export async function extractFrames({
  videoUri,
  count,
  durationMs,
  quality = 0.6,
  onProgress,
}: ExtractOptions & { videoUri: string }): Promise<ExtractedFrame[]> {
  const sliceMs = durationMs / count;
  const frames: ExtractedFrame[] = [];
  const failures: string[] = [];

  for (let i = 0; i < count; i += 1) {
    const timeMs = Math.max(0, Math.round(sliceMs * (i + 0.5)));

    try {
      const thumbnail = await VideoThumbnails.getThumbnailAsync(videoUri, {
        time: timeMs,
        quality,
      });

      frames.push({
        uri: thumbnail.uri,
        width: thumbnail.width,
        height: thumbnail.height,
        timeMs,
      });
    } catch (error) {
      // A single unreadable timestamp (seek past the real end of a clip, a dropped frame)
      // should not sink the whole report — the analysis works fine on fewer frames.
      failures.push(`${timeMs}ms: ${error instanceof Error ? error.message : 'unknown error'}`);
    }

    onProgress?.(i + 1, count);
  }

  if (frames.length === 0) {
    throw new Error(
      `Could not read any frames from the recording.${failures.length ? ` First error — ${failures[0]}` : ''}`,
    );
  }

  return frames;
}

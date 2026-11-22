/** Hard stop. The camera ends the recording itself at this point. */
export const MAX_CLIP_MS = 30_000;

/**
 * Shortest clip worth submitting. The Stop button stays disabled until this much has been
 * recorded — below a few seconds there is rarely enough of a rider passing through the
 * shot for the helmet question to be answerable.
 */
export const MIN_CLIP_MS = 5_000;

/** The API rejects a request carrying more than this many frames. */
export const MAX_FRAMES = 12;

/** Below this, frames from a short clip are near-duplicates of each other. */
export const MIN_FRAMES = 3;

/** Roughly one frame every few seconds, which is what the 30s/8-frame default works out to. */
const TARGET_FRAME_INTERVAL_MS = 3_750;

/** JPEG quality for extracted frames. 0.6 keeps each frame well under 200 KB. */
export const FRAME_QUALITY = 0.6;

/**
 * How many frames to pull from a clip of the given length.
 *
 * Scaling with duration matters in both directions: a fixed count would pull 8 frames
 * 0.6s apart out of a 5s clip — eight near-identical images, paid for eight times over —
 * while a short fixed count would leave a 30s clip badly undersampled.
 */
export function frameCountForDuration(durationMs: number): number {
  const byInterval = Math.round(durationMs / TARGET_FRAME_INTERVAL_MS);
  return Math.min(MAX_FRAMES, Math.max(MIN_FRAMES, byInterval));
}

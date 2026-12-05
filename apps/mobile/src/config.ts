/** Hard stop. The camera ends the recording itself at this point. */
export const MAX_CLIP_MS = 30_000;

/**
 * Shortest clip worth submitting. The Stop button stays disabled until this much has been
 * recorded — below a few seconds there is rarely enough of a rider passing through the
 * shot for the helmet question to be answerable.
 */
export const MIN_CLIP_MS = 5_000;

/**
 * Digital zoom applied automatically when recording starts, on a device with no telephoto
 * lens to switch to.
 *
 * The unit is the awkward part: `zoom` is a fraction of *this device's* maximum, and
 * expo-camera exposes no way to ask what that maximum is. So this number means different
 * magnifications on different phones — on a 5x device it is modest, on a 50x superzoom it
 * is a lot. That unknowability is the reason to keep it low rather than high.
 *
 * It is a real trade, not a free win. Digital zoom crops the sensor rather than resolving
 * more detail, so it helps only because the recording is then spending its fixed output
 * resolution on the vehicle instead of on sky and tarmac. Against that, a tighter frame
 * makes it easier to lose a moving rider out of shot entirely — and a clip with no rider
 * in it is gated out by YOLO and produces no report at all, which is worse than a report
 * with an unreadable plate.
 *
 * Lowered from 0.3 after roadside testing: 30% of an unknown maximum was too tight to hold
 * a moving rider, which is the losing side of that trade. 0.1 leaves the operator zooming
 * *in* from a frame they can actually keep the subject inside, rather than zooming out of
 * one they cannot.
 */
export const AUTO_ZOOM_DIGITAL = 0.1;

/**
 * Digital zoom applied when a telephoto lens *was* found and selected.
 *
 * Zero on purpose. The telephoto lens is true optical magnification — it resolves detail
 * that digital zoom can only upscale — so the goal has already been met by better means,
 * and stacking a crop on top of it would compound the field-of-view risk above for no
 * extra real resolution.
 *
 * Measured consequence, which is why this is worth the constraint it imposes: dropping the
 * telephoto in favour of digital zoom at the same apparent framing visibly degraded the
 * image. Same field of view, fewer real pixels on the plate — exactly the detail the whole
 * plate stage exists to recover.
 *
 * The constraint: `zoom` is a fraction of the *selected* lens's range, so sitting on the
 * telephoto at 0 means the frame cannot be widened at all. See `record.tsx`.
 */
export const AUTO_ZOOM_WITH_TELEPHOTO = 0;

/** The API rejects a request carrying more than this many frames. */
export const MAX_FRAMES = 12;

/** Below this, frames from a short clip are near-duplicates of each other. */
export const MIN_FRAMES = 3;

/** Roughly one frame every few seconds, which is what the 30s/8-frame default works out to. */
const TARGET_FRAME_INTERVAL_MS = 3_750;

/**
 * JPEG quality for extracted frames.
 *
 * Raised from 0.6, which was chosen when upload size was the only concern. It is the wrong
 * trade for a licence plate: JPEG discards high-frequency detail first, and a plate is
 * nothing but high-frequency detail — a few small glyphs whose edges are exactly what the
 * compressor throws away. A helmet survives 0.6 because it is a large, low-frequency blob;
 * the plate characters do not, and they are destroyed on the phone, before the server has
 * any chance to crop or enlarge them.
 *
 * The headroom is there: the API caps a frame at 2 MB and a request at 12 MB, a 30s clip
 * samples 8 frames, and a 1080p frame at this quality lands a few hundred kilobytes. If
 * `frameSizes` in the server's debug ever reports 4K frames, revisit this — at that size
 * the per-frame cap is the binding constraint.
 */
export const FRAME_QUALITY = 0.85;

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

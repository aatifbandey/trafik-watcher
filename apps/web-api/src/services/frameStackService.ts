import sharp from 'sharp';

/**
 * Combine several crops of the same plate into one cleaner image.
 *
 * This is the one enhancement in this codebase that adds real information rather than
 * redistributing or inventing it. Contrast tools move existing values around; generative
 * super-resolution makes detail up. Stacking recovers detail that was genuinely recorded —
 * it just happened to be recorded across several frames instead of one.
 *
 * Why it works. Each frame samples the plate on a slightly different sub-pixel grid,
 * because the camera and the vehicle both moved a little between exposures. Sensor noise
 * is independent frame to frame, while the plate is not. Averaging aligned frames therefore
 * cancels noise as roughly the square root of the frame count while leaving the signal, and
 * the differing sample positions fill in detail that any single frame's pixel grid missed.
 * Astronomers have stacked exposures this way for decades for exactly this reason.
 *
 * The 2x upsample before alignment is what makes the sub-pixel part work. Aligning at
 * whole-pixel precision on a doubled grid is half-pixel precision on the original, which is
 * the scale the useful shifts actually live at — align only at whole original pixels and
 * the frames that would have added information are the ones discarded as identical.
 */

/** How far, in upsampled pixels, to search for the best alignment. */
const SEARCH_RADIUS = Number(process.env.PLATE_STACK_SEARCH) || 8;

/**
 * Minimum correlation with the reference before a frame may join the stack.
 *
 * The guard that keeps this from making things worse. A candidate that is actually a
 * different vehicle, or a badly placed crop, correlates poorly however it is shifted —
 * averaging it in would smear two plates together and produce a confident-looking image of
 * nothing real. Better to stack two good frames than three mismatched ones.
 */
const MIN_CORRELATION = Number(process.env.PLATE_STACK_MIN_CORRELATION) || 0.75;

/** Below this many usable frames there is nothing to combine. */
const MIN_FRAMES_TO_STACK = 2;

export type StackResult = {
  /** The combined image as a JPEG, or null when stacking was not possible. */
  buffer: Buffer | null;
  /** How many crops were actually averaged, including the reference. */
  stacked: number;
  /** Correlation of each non-reference candidate, in input order. Diagnostic. */
  correlations: number[];
  /** Why nothing was produced, when nothing was. */
  skippedReason?: string;
};

type Plane = {
  /** Interleaved RGB, 3 bytes per pixel. */
  rgb: Buffer;
  /** Luminance, one float per pixel, used for alignment only. */
  luma: Float32Array;
  width: number;
  height: number;
};

/** Decode to a common size, upsampled 2x, as raw RGB plus a luminance plane. */
async function toPlane(crop: Buffer, width: number, height: number): Promise<Plane> {
  const { data } = await sharp(crop)
    // `fill` rather than `inside`: every plane must share one pixel grid for averaging to
    // mean anything, and these crops differ slightly in aspect because each came from its
    // own detection box.
    .resize(width, height, { fit: 'fill', kernel: 'lanczos3' })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const luma = new Float32Array(width * height);
  for (let i = 0, p = 0; p < luma.length; i += 3, p += 1) {
    // Rec. 601 luma. Alignment only cares about structure, so the exact coefficients
    // matter far less than using the same ones everywhere.
    luma[p] = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
  }

  return { rgb: data, luma, width, height };
}

/** Mean of a luminance plane over the interior, excluding the search margin. */
function interiorMean(plane: Plane, margin: number): number {
  let sum = 0;
  let count = 0;
  for (let y = margin; y < plane.height - margin; y += 1) {
    for (let x = margin; x < plane.width - margin; x += 1) {
      sum += plane.luma[y * plane.width + x];
      count += 1;
    }
  }
  return count > 0 ? sum / count : 0;
}

/**
 * Best whole-pixel shift of `moving` onto `reference`, by normalised cross-correlation.
 *
 * NCC rather than plain difference because exposure drifts between frames: one frame being
 * uniformly brighter would dominate a sum-of-squares score and pick an alignment based on
 * brightness instead of on where the characters are. Normalising by each window's own mean
 * and variance makes the score depend on structure alone.
 */
function bestShift(
  reference: Plane,
  moving: Plane,
  refMean: number,
  movMean: number,
): { dx: number; dy: number; correlation: number } {
  const margin = SEARCH_RADIUS;
  let best = { dx: 0, dy: 0, correlation: -1 };

  for (let dy = -SEARCH_RADIUS; dy <= SEARCH_RADIUS; dy += 1) {
    for (let dx = -SEARCH_RADIUS; dx <= SEARCH_RADIUS; dx += 1) {
      let num = 0;
      let refSq = 0;
      let movSq = 0;

      // Every second pixel. The score is a sum over tens of thousands of pixels, so half of
      // them estimate it to well within the precision needed to rank shifts, at half the
      // cost — and this loop runs once per offset per candidate.
      for (let y = margin; y < reference.height - margin; y += 2) {
        const refRow = y * reference.width;
        const movRow = (y + dy) * moving.width + dx;
        for (let x = margin; x < reference.width - margin; x += 2) {
          const r = reference.luma[refRow + x] - refMean;
          const m = moving.luma[movRow + x] - movMean;
          num += r * m;
          refSq += r * r;
          movSq += m * m;
        }
      }

      const denom = Math.sqrt(refSq * movSq);
      const correlation = denom > 0 ? num / denom : 0;
      if (correlation > best.correlation) best = { dx, dy, correlation };
    }
  }

  return best;
}

/**
 * Align and average several crops of one plate.
 *
 * `crops` must be native-resolution crops of the same plate from different frames, best
 * first — the first is used as the alignment reference, so it should be the sharpest.
 */
export async function stackPlateCrops(crops: Buffer[]): Promise<StackResult> {
  if (crops.length < MIN_FRAMES_TO_STACK) {
    return {
      buffer: null,
      stacked: 0,
      correlations: [],
      skippedReason: `only ${crops.length} crop(s); need ${MIN_FRAMES_TO_STACK}`,
    };
  }

  const refMeta = await sharp(crops[0]).metadata();
  if (!refMeta.width || !refMeta.height) {
    return { buffer: null, stacked: 0, correlations: [], skippedReason: 'unreadable crop' };
  }

  // 2x, so whole-pixel alignment below is half-pixel alignment on the original grid.
  const width = refMeta.width * 2;
  const height = refMeta.height * 2;

  const planes = await Promise.all(crops.map((crop) => toPlane(crop, width, height)));
  const reference = planes[0];
  const refMean = interiorMean(reference, SEARCH_RADIUS);

  // Accumulate in floats: averaging bytes in place would round at every step and throw
  // away the very sub-noise differences this exists to accumulate.
  const accumulator = new Float32Array(width * height * 3);
  for (let i = 0; i < accumulator.length; i += 1) accumulator[i] = reference.rgb[i];

  const correlations: number[] = [];
  let stacked = 1;

  for (let index = 1; index < planes.length; index += 1) {
    const moving = planes[index];
    const movMean = interiorMean(moving, SEARCH_RADIUS);
    const { dx, dy, correlation } = bestShift(reference, moving, refMean, movMean);
    correlations.push(Number(correlation.toFixed(3)));

    // A poorly correlating frame is a different plate, or a crop that missed. Averaging it
    // in would smear two things together and look convincingly like one.
    if (correlation < MIN_CORRELATION) continue;

    for (let y = SEARCH_RADIUS; y < height - SEARCH_RADIUS; y += 1) {
      const dstRow = y * width;
      const srcRow = (y + dy) * width + dx;
      for (let x = SEARCH_RADIUS; x < width - SEARCH_RADIUS; x += 1) {
        const dst = (dstRow + x) * 3;
        const src = (srcRow + x) * 3;
        accumulator[dst] += moving.rgb[src];
        accumulator[dst + 1] += moving.rgb[src + 1];
        accumulator[dst + 2] += moving.rgb[src + 2];
      }
    }
    stacked += 1;
  }

  if (stacked < MIN_FRAMES_TO_STACK) {
    return {
      buffer: null,
      stacked,
      correlations,
      skippedReason: `no candidate correlated above ${MIN_CORRELATION}`,
    };
  }

  // Only the interior was accumulated for the extra frames, so the border still holds the
  // reference alone and must not be divided by the full count — it would darken into a
  // frame around the plate and give the model an edge that is not there.
  const out = Buffer.allocUnsafe(width * height * 3);
  for (let y = 0; y < height; y += 1) {
    const inner = y >= SEARCH_RADIUS && y < height - SEARCH_RADIUS;
    for (let x = 0; x < width; x += 1) {
      const divisor = inner && x >= SEARCH_RADIUS && x < width - SEARCH_RADIUS ? stacked : 1;
      const i = (y * width + x) * 3;
      out[i] = Math.min(255, Math.round(accumulator[i] / divisor));
      out[i + 1] = Math.min(255, Math.round(accumulator[i + 1] / divisor));
      out[i + 2] = Math.min(255, Math.round(accumulator[i + 2] / divisor));
    }
  }

  const buffer = await sharp(out, { raw: { width, height, channels: 3 } })
    .jpeg({ quality: 95 })
    .toBuffer();

  return { buffer, stacked, correlations };
}

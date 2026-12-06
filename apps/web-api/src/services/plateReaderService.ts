import sharp from 'sharp';
import { plateDetectorService } from './plateDetectorService.js';
import { stackPlateCrops } from './frameStackService.js';
import { VisionService, type PlateReadResult } from './visionService.js';
import type { Box, VehicleDetection } from './yoloService.js';

/**
 * Stage 3: read the licence plate, as its own pass over its own images.
 *
 * Stages 1 and 2 answer "is there a rider" and "is there a helmet", and both are questions
 * about a scene. A plate is not — it is a few centimetres of fine, high-frequency detail
 * on an object that is mostly sky, tarmac and rider by area. Asking all three questions of
 * the same picture means the plate is read from an image framed for the other two, where it
 * spans a handful of patch tokens.
 *
 * So this stage builds different images: it finds the plate with a detector trained for
 * exactly that, crops to it at the frame's *native* resolution, enlarges that crop, and
 * asks a prompt that is only about transcription.
 */

/** Set to `0` to skip the stage entirely and fall back to the combined call's plate. */
const PLATE_READER_ENABLED = process.env.PLATE_READER !== '0';

/**
 * How many plate crops get their own read.
 *
 * This is the cost knob: each is one extra vision call, though on a small image. More than
 * a handful stops paying for itself, because the candidates are ranked and the ones past
 * the top few are the blurred, distant frames that produce nulls.
 */
const PLATE_READ_FRAMES = Number(process.env.PLATE_READ_FRAMES) || 3;

/**
 * Long edge of the enlarged crop handed to the model.
 *
 * Enlarging adds no information, which makes this look pointless — it is not. A vision
 * model sees fixed-size patches, so a plate 90px wide lands on roughly one patch and is
 * unreadable no matter how clean it is. Scaling it up spreads the same glyphs across enough
 * patches for the model to resolve them. The ceiling is about token cost, not quality.
 */
const PLATE_CROP_MAX_PX = Number(process.env.PLATE_CROP_MAX_PX) || 768;

/**
 * Ceiling on how much the crop may be enlarged, as a multiple of its native width.
 *
 * `PLATE_CROP_MAX_PX` alone was not enough. A 132px plate scaled to a 768px long edge is a
 * 5.8x upscale, and measured against a parked motorcycle — no motion blur possible — the
 * reader's answer to that image was "too blurred to read any characters". Meanwhile the
 * combined call, which sees the frame merely downscaled and never enlarged, returned a
 * plate from the same clip.
 *
 * Upscaling adds no information, so past some point it only converts a small sharp image
 * into a large soft one. A vision model trained on natural photographs has every reason to
 * read that softness as illegibility, because in its training data that is what softness
 * meant. Capping the factor keeps the glyphs spanning enough patch tokens to be resolvable
 * while leaving them looking like glyphs rather than like smears.
 *
 * Both limits apply, whichever binds first.
 */
const PLATE_CROP_MAX_SCALE = Number(process.env.PLATE_CROP_MAX_SCALE) || 4;

/**
 * Margin around the detected plate box, as a fraction of its own size.
 *
 * Raised from 0.15 after this stage failed on every single clip it was ever given, while
 * the combined call — which sees the whole vehicle — read plates from the same frames
 * repeatedly. At 0.15 the model receives a bare rectangle of characters and nothing else.
 * The combined call sees a motorcycle, so it knows it is looking at the rear of a bike
 * where a plate belongs, roughly how big the characters should be, and which way up they
 * go. Stripped of that, a slightly soft plate is indistinguishable from noise, and the
 * answer came back "too blurred" every time.
 *
 * 0.6 keeps the plate dominant in the frame while leaving enough of the machine around it
 * to be recognisable as one. The cost is that the plate occupies less of the crop, which is
 * why the enlargement cap went up alongside it.
 */
const PLATE_CROP_PADDING = Number(process.env.PLATE_CROP_PADDING) || 0.6;

/**
 * Include the enlarged crop in `debug` as a data URL, so it can be looked at.
 *
 * On by default while the plate pipeline is being tuned, because the single most expensive
 * unknown here has been whether a crop the reader called "too blurred" was genuinely
 * illegible or merely unfamiliar. A human glance settles in a second what a week of prompt
 * changes cannot: if you cannot read it either, the fix is the camera.
 *
 * It costs roughly 100 KB per stored report, so set to `0` once the capture side is
 * settled.
 */
const PLATE_DEBUG_CROPS = process.env.PLATE_DEBUG_CROPS !== '0';

/**
 * Contrast-normalise and sharpen the crop before reading it. OFF by default — set to `1`
 * to enable.
 *
 * Off because it was measured against a real stored crop and made it visibly worse. The
 * reasoning for turning it on was sound and the result still went the other way: a plate
 * photograph is *already* maximum contrast, a bright white rectangle with dark characters,
 * so `normalise` has no tonal range left to stretch. CLAHE then amplified the blur
 * gradients into blotchy posterisation and the characters came out muddier than the
 * original. Contrast tools cannot touch blur, and blur is what is actually wrong.
 *
 * Kept behind a flag rather than deleted because the test was one daylight crop. A plate
 * in shadow, at night, or behind glare genuinely does have compressed range, and this is
 * the right tool for that case. Compare before trusting it either way — the lesson is that
 * enhancement is easy to believe in and should be looked at, not assumed.
 */
const PLATE_ENHANCE = process.env.PLATE_ENHANCE === '1';

/**
 * Align and average the chosen crops into one extra image to read. Set to `0` to disable.
 *
 * On by default: unlike contrast work, this adds information that was genuinely recorded,
 * just spread across frames. It costs one extra vision call per report and a few hundred
 * milliseconds of local CPU.
 */
const PLATE_STACK_ENABLED = process.env.PLATE_STACK !== '0';

/**
 * How many other vehicles in shot get their plate read, for a reviewer to choose between.
 *
 * Each is one vision call. Two covers the common case of one other vehicle beside or behind
 * the subject, and a reviewer asked to choose between more than a few options is being made
 * to do the pipeline's job rather than check it.
 */
const ALTERNATE_READ_LIMIT = Number(process.env.PLATE_ALTERNATES) || 2;

/**
 * How many independent reads must agree before a plate is reported.
 *
 * The single most useful guard in this stage. One model reading one frame gets a character
 * wrong often enough to matter, and a plate wrong by one character names somebody else's
 * vehicle — the failure this codebase refuses everywhere else. Two frames produced by
 * different moments of the clip, read in separate calls, agreeing exactly, is much stronger
 * evidence than one confident answer.
 */
const PLATE_MIN_AGREEMENT = Number(process.env.PLATE_MIN_AGREEMENT) || 2;

/** Padding around the vehicle box when looking for the plate inside it. */
const PLATE_SEARCH_PADDING = Number(process.env.PLATE_SEARCH_PADDING) || 0.15;

/**
 * Long-edge cap on the image handed to the plate detector.
 *
 * The detector letterboxes to 640 internally, so anything past this is resized away;
 * capping first just avoids the CPU of scaling a 4K frame on every candidate.
 */
const PLATE_SEARCH_MAX_PX = Number(process.env.PLATE_SEARCH_MAX_PX) || 1280;

const visionService = new VisionService();

/**
 * A plate found on a vehicle that was NOT the subject of the report.
 *
 * Kept and reported rather than discarded, because on a real road there is nearly always
 * another vehicle in shot and "which one is this about" is a genuinely ambiguous question.
 * A car parked behind a scooter had its registration reported as the scooter's, and with
 * only the winner kept there was no record that a second vehicle had even been there.
 *
 * Deliberately read once rather than corroborated: these exist for a human to choose
 * between, not to be reported as anybody's plate. One read is enough to show a person what
 * the other vehicle was.
 */
export type AlternateCandidate = {
  vehicleClass: string;
  twoWheeler: boolean;
  riders: number;
  frameIndex: number;
  plateWidthPx: number;
  /** Single uncorroborated read. Never to be presented as a confirmed plate. */
  plate: string | null;
  confidence?: number;
  /** The crop, so a reviewer can see which vehicle this is. */
  cropDataUrl?: string;
};

export type PlateStageResult = {
  /** The agreed plate, or null. Already through `parsePlate`. */
  plate: string | null;
  /** How many independent reads produced exactly this plate. */
  agreement: number;
  /**
   * A reading that was produced but not corroborated, so `plate` stayed null.
   *
   * Diagnostic only, and deliberately never promoted to `plate`: it exists so that "nothing
   * was legible" and "one read said this and nothing confirmed it" remain different
   * answers, which need different fixes — more capture versus more read attempts.
   */
  unverified?: string | null;
  /**
   * Plates found on the other vehicles in shot, best first.
   *
   * For a human to pick from when the automatic choice is wrong. Never promoted to `plate`
   * by any code path — see AlternateCandidate.
   */
  alternates?: AlternateCandidate[];
  /**
   * Which uploaded frame the reported plate was read from, or null when there is no plate.
   *
   * Exact, unlike the helmet verdict: each crop is read in its own call, so the winning
   * read has one known source frame. Worth storing because it is what makes a report
   * checkable by hand — it points at the single image a human should look at.
   */
  plateFrameIndex: number | null;
  /** Whether the stage ran at all, and why not when it did not. */
  ran: boolean;
  skippedReason?: string;
  debug: Record<string, unknown>;
};

type Candidate = {
  /** Index into the frames the client uploaded, not into the rider-frame subset. */
  frameIndex: number;
  /** The enlarged JPEG actually sent to the model. */
  crop: Buffer;
  /**
   * The crop at the frame's own resolution, before any enlargement.
   *
   * Kept because stacking must work on original pixels. Combining already-upscaled images
   * would average in each one's interpolation artefacts rather than the sensor data
   * underneath, which is the opposite of the point.
   */
  native: Buffer;
  /** The plate's width in the original frame's pixels — how much real detail exists. */
  plateWidthPx: number;
  detectionConfidence: number;
  /** Plates found anywhere in the search region, including neighbouring vehicles'. */
  platesInRegion: number;
  /** Fraction of the chosen plate inside the vehicle's own box. */
  containment: number;
  sharpness: number;
  score: number;
};

/**
 * Edge energy, as a stand-in for "is this crop in focus".
 *
 * A Laplacian's variance is the standard cheap sharpness proxy: a blurred image has little
 * high-frequency content, so the second derivative stays near zero everywhere.
 *
 * Caveat worth knowing: `convolve` runs in 8-bit, so negative responses clamp to zero and
 * roughly half the Laplacian's output is discarded. That makes the absolute number
 * meaningless, but it stays monotone enough to *order* crops from one clip, which is all
 * this is used for.
 */
async function sharpnessScore(crop: Buffer): Promise<number> {
  try {
    const stats = await sharp(crop)
      .greyscale()
      .convolve({ width: 3, height: 3, kernel: [0, 1, 0, 1, -4, 1, 0, 1, 0] })
      .stats();
    const stdev = stats.channels[0]?.stdev ?? 0;
    return stdev * stdev;
  } catch {
    // Never let a sharpness probe sink a candidate — a score of 0 just sorts it last.
    return 0;
  }
}

/**
 * How much of a plate's box falls inside the vehicle's own box, as a fraction of the plate.
 *
 * Asymmetric on purpose: the question is "does this plate belong to that vehicle", so what
 * matters is how much of the *plate* is inside the vehicle, not how much of the vehicle is
 * covered by the plate.
 */
export function containedFraction(plate: Box, vehicle: Box): number {
  const left = Math.max(plate[0], vehicle[0]);
  const top = Math.max(plate[1], vehicle[1]);
  const right = Math.min(plate[2], vehicle[2]);
  const bottom = Math.min(plate[3], vehicle[3]);

  const overlap = Math.max(0, right - left) * Math.max(0, bottom - top);
  const plateArea = Math.max(0, plate[2] - plate[0]) * Math.max(0, plate[3] - plate[1]);

  return plateArea > 0 ? overlap / plateArea : 0;
}

/**
 * Intersection over union of two boxes — are these the same object?
 *
 * Symmetric, unlike `containedFraction`: the question here is whether two detections are
 * the same vehicle, not whether one belongs to the other, so neither box is privileged.
 */
export function boxOverlapFraction(a: Box, b: Box): number {
  const left = Math.max(a[0], b[0]);
  const top = Math.max(a[1], b[1]);
  const right = Math.min(a[2], b[2]);
  const bottom = Math.min(a[3], b[3]);

  const intersection = Math.max(0, right - left) * Math.max(0, bottom - top);
  if (intersection === 0) return 0;

  const areaA = Math.max(0, a[2] - a[0]) * Math.max(0, a[3] - a[1]);
  const areaB = Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);
  const union = areaA + areaB - intersection;

  return union > 0 ? intersection / union : 0;
}

/** Overlap above which two detections in different frames are treated as one vehicle. */
const SAME_VEHICLE_OVERLAP = Number(process.env.PLATE_SAME_VEHICLE_OVERLAP) || 0.4;

/**
 * How much of a plate must sit inside the chosen vehicle's box to count as its plate.
 *
 * Not 1.0: YOLO's vehicle box sits tight against the machine and a number plate protrudes
 * slightly below the bodywork on many two-wheelers, so a genuine plate often hangs a little
 * outside. 0.5 accepts that while still rejecting a plate that is mostly on a different
 * vehicle.
 */
const MIN_PLATE_CONTAINMENT = Number(process.env.PLATE_MIN_CONTAINMENT) || 0.5;

/** A padded, in-bounds region from a box, or null when it degenerates. */
function paddedRegion(
  box: Box,
  frameWidth: number,
  frameHeight: number,
  padding: number,
): { left: number; top: number; width: number; height: number } | null {
  const [x1, y1, x2, y2] = box;
  const boxWidth = x2 - x1;
  const boxHeight = y2 - y1;
  if (boxWidth <= 0 || boxHeight <= 0) return null;

  const left = Math.max(0, Math.floor(x1 - boxWidth * padding));
  const top = Math.max(0, Math.floor(y1 - boxHeight * padding));
  const right = Math.min(frameWidth, Math.ceil(x2 + boxWidth * padding));
  const bottom = Math.min(frameHeight, Math.ceil(y2 + boxHeight * padding));

  const width = right - left;
  const height = bottom - top;
  if (width <= 0 || height <= 0) return null;

  return { left, top, width, height };
}

/**
 * Find the best plate crop in one frame, or null if there is no plate in it.
 *
 * The two-step shape here is the whole point of the stage. The *search* happens on a
 * downscaled crop around the vehicle, because that is cheap and the detector only works at
 * 640px anyway. The *extraction* then happens from the full-resolution upright frame, so
 * the crop keeps every pixel the camera actually captured. Searching and cropping on the
 * same downscaled image would throw away the detail this stage exists to recover.
 */
async function findPlateCrop(
  frame: Buffer,
  vehicleBox: Box | null,
  subjectBox: Box | null,
  frameIndex: number,
): Promise<Candidate | null> {
  // EXIF rotation is applied once, up front: YOLO's boxes come from an already-rotated
  // decode, so any crop computed against the unrotated buffer would cut the wrong region
  // out of a portrait frame.
  const upright = await sharp(frame).rotate().toBuffer();
  const meta = await sharp(upright).metadata();
  const frameWidth = meta.width ?? 0;
  const frameHeight = meta.height ?? 0;
  if (!frameWidth || !frameHeight) return null;

  // Prefer the vehicle box: the plate is bolted to the machine, and the rider-inclusive
  // subject box is roughly twice as tall for no added plate detail.
  const searchBox = vehicleBox ?? subjectBox;
  const region = searchBox
    ? paddedRegion(searchBox, frameWidth, frameHeight, PLATE_SEARCH_PADDING)
    : null;

  const searchPipeline = sharp(upright);
  if (region) searchPipeline.extract(region);

  const searchBuffer = await searchPipeline
    .resize(PLATE_SEARCH_MAX_PX, PLATE_SEARCH_MAX_PX, {
      fit: 'inside',
      withoutEnlargement: true,
    })
    .toBuffer();

  const searchMeta = await sharp(searchBuffer).metadata();
  const searchWidth = searchMeta.width ?? 0;
  if (!searchWidth) return null;

  const detections = await plateDetectorService.detectPlates(searchBuffer);
  if (detections.length === 0) return null;

  // Map the boxes out of search-image space and back into the upright frame.
  const regionWidth = region?.width ?? frameWidth;
  const scale = searchWidth / regionWidth;
  const offsetX = region?.left ?? 0;
  const offsetY = region?.top ?? 0;

  const mapped = detections.map((detection) => ({
    confidence: detection.confidence,
    box: [
      offsetX + detection.box[0] / scale,
      offsetY + detection.box[1] / scale,
      offsetX + detection.box[2] / scale,
      offsetY + detection.box[3] / scale,
    ] as Box,
  }));

  /**
   * The plate has to belong to the vehicle that was chosen, not merely be near it.
   *
   * This used to take `detections[0]` — the highest-confidence plate anywhere in the search
   * region — and the search region is the vehicle box padded by PLATE_SEARCH_PADDING. A car
   * stopped close behind a scooter falls inside that padding, and a car's plate is larger,
   * flatter and better lit than a scooter's, so it wins on confidence every time. Real
   * footage did exactly this: a scooter was correctly selected as the subject and the car
   * behind it was the plate that got read and reported.
   *
   * Reporting the wrong vehicle's registration is the worst output this system can produce
   * — worse than reporting none, and worse than a misread, because it is confidently and
   * precisely wrong about whose vehicle it is.
   *
   * So containment decides first and confidence only breaks ties among contained plates.
   * `vehicleBox` is the un-unioned box of the machine itself, which is what a plate is
   * bolted to.
   */
  const candidatesByOwnership = mapped
    .map((detection) => ({
      ...detection,
      containment: vehicleBox ? containedFraction(detection.box, vehicleBox) : 1,
    }))
    // Confidence is the tie-break, not the criterion.
    .sort((a, b) => (b.containment - a.containment) || (b.confidence - a.confidence));

  const best = candidatesByOwnership[0];

  // With a known vehicle box, a plate mostly outside it is somebody else's. Reporting
  // nothing is the correct answer; the padding exists for a plate at the very bottom edge
  // of the box, not to adopt a neighbouring vehicle's.
  if (vehicleBox && best.containment < MIN_PLATE_CONTAINMENT) return null;

  const plateBox = best.box;

  const plateRegion = paddedRegion(plateBox, frameWidth, frameHeight, PLATE_CROP_PADDING);
  if (!plateRegion) return null;

  // Native-resolution crop first — this is the image that holds whatever detail exists.
  const native = await sharp(upright).extract(plateRegion).toBuffer();
  const sharpness = await sharpnessScore(native);

  /**
   * Non-generative enhancement, and the distinction is the whole point.
   *
   * Everything here redistributes information that is already in the pixels: it stretches
   * contrast, equalises it locally, and sharpens edges. None of it invents detail.
   *
   * What is deliberately NOT used is generative super-resolution or AI deblurring —
   * Real-ESRGAN, GFPGAN, SwinIR and the rest. Those do not recover the characters that were
   * photographed; they synthesise plausible ones. On a face that is a pleasant touch. On a
   * licence plate it manufactures evidence: a crisp, confident, wrong character, which is
   * precisely the wrong-vehicle failure every other rule in this file exists to prevent,
   * arriving in the one form that cannot be spotted downstream. A blurred plate that is
   * refused costs a report; a sharpened invented one accuses somebody.
   *
   * `normalise` stretches the tonal range, which matters because a real plate photograph is
   * typically a blown-out white rectangle with mid-grey characters — the full range is
   * there, just compressed. `clahe` then equalises locally, so a plate half in shadow does
   * not lose its darker half to the brighter one.
   */
  const enhanced = PLATE_ENHANCE
    ? await sharp(native)
      .normalise()
      // Tile size is in pixels and these crops are small, so the window has to be small
      // enough to be local without being smaller than a character stroke.
      .clahe({ width: 16, height: 16, maxSlope: 3 })
      .toBuffer()
    : native;

  const plateWidthPx = plateBox[2] - plateBox[0];

  // Whichever limit binds first: the absolute pixel cap, or the enlargement factor. The
  // factor is what stops a small plate being blown into a large smear — see
  // PLATE_CROP_MAX_SCALE.
  const targetLongEdge = Math.min(
    PLATE_CROP_MAX_PX,
    Math.max(1, Math.round(plateRegion.width * PLATE_CROP_MAX_SCALE)),
  );

  const resized = sharp(enhanced)
    .resize(targetLongEdge, targetLongEdge, {
      fit: 'inside',
      kernel: 'lanczos3',
      // Enlarging up to the cap above is the point; see PLATE_CROP_MAX_PX.
      withoutEnlargement: false,
    });

  // Sharpening comes after the resize, not before, because lanczos interpolation is itself
  // a softening step — sharpening first would only have the blur reapplied on top. Kept
  // mild: this restores edge definition the resampling cost, and is not an attempt to
  // recover detail the lens never captured. Heavy sharpening would turn an ambiguous
  // character into a confident wrong one, which is the failure mode that matters here.
  if (PLATE_ENHANCE) resized.sharpen({ sigma: 1 });

  const crop = await resized.jpeg({ quality: 95 }).toBuffer();

  return {
    frameIndex,
    crop,
    native,
    plateWidthPx,
    detectionConfidence: best.confidence,
    // How many plates were in the search region, and how much of the chosen one sits inside
    // the vehicle. More than one plate means a neighbouring vehicle was in shot, which is
    // the situation that produced a car's registration on a scooter's report.
    platesInRegion: candidatesByOwnership.length,
    containment: Number(best.containment.toFixed(3)),
    sharpness,
    // Both terms matter and neither alone is enough: a large blurred plate and a small
    // sharp one are both unreadable. The square root only damps the variance's very wide
    // range so one term cannot swamp the other. This ordering decides which crops are worth
    // spending a call on — it never decides the plate itself.
    score: plateWidthPx * Math.sqrt(sharpness),
  };
}

/**
 * The reading that enough independent reads agree on, or null.
 *
 * Agreement is compared on the plate with separators stripped, because the same plate comes
 * back as "MH 12 AB 1234" and "MH12AB1234" depending on the crop, and those are the same
 * vehicle. The reported string keeps the formatting of the most confident read in the
 * winning group.
 *
 * Deliberately whole-string, not per-character. Voting character by character would let the
 * stage assemble a plate that no read actually produced — exactly the "plausible
 * reconstruction" this codebase refuses everywhere else. A plate here is either something a
 * model really read more than once, or it is null.
 */
export function consensus(
  reads: PlateReadResult[],
): {
  plate: string | null;
  agreement: number;
  readIndex: number | null;
  /**
   * The best reading that did NOT reach the agreement threshold.
   *
   * Surfaced rather than silently dropped so "no plate was legible" stays distinguishable
   * from "one read produced this and it was not corroborated". It is diagnostic only and
   * must never be reported as the vehicle's plate.
   */
  unverified: string | null;
} {
  const valid = reads.filter((read) => read.ok && read.plate);
  if (valid.length === 0) {
    return { plate: null, agreement: 0, readIndex: null, unverified: null };
  }

  const groups = new Map<string, PlateReadResult[]>();
  for (const read of valid) {
    const key = (read.plate as string).replace(/[^A-Z0-9]/g, '');
    const group = groups.get(key);
    if (group) group.push(read);
    else groups.set(key, [read]);
  }

  let winner: PlateReadResult[] | null = null;
  // Counted, not just tracked, because a tie must not be resolved by iteration order.
  let tiedWithWinner = 0;
  for (const group of groups.values()) {
    if (!winner || group.length > winner.length) {
      winner = group;
      tiedWithWinner = 1;
    } else if (group.length === winner.length) {
      tiedWithWinner += 1;
    }
  }
  if (!winner) return { plate: null, agreement: 0, readIndex: null, unverified: null };

  /**
   * A tie is a refusal, not a coin toss.
   *
   * This replaced `group.length > winner.length` alone, which silently kept whichever
   * equal-sized group happened to be encountered first — and `Map` iteration order is
   * insertion order, so the answer was decided by which frame was read first. Real footage
   * produced exactly that: two reads of `04CY2095` against two of `04CV2095`, one character
   * apart, and the first group won on nothing but ordering.
   *
   * Two readings with equal support are two candidate vehicles. Picking either names one of
   * them without evidence, which is the failure every rule in this file exists to prevent.
   */
  if (tiedWithWinner > 1) {
    return {
      plate: null,
      agreement: winner.length,
      readIndex: null,
      unverified: winner.reduce((a, b) => ((b.confidence ?? 0) > (a.confidence ?? 0) ? b : a)).plate
        ?? null,
    };
  }

  const bestRead = winner.reduce((a, b) => ((b.confidence ?? 0) > (a.confidence ?? 0) ? b : a));

  /**
   * The threshold is absolute, with no allowance for having had fewer reads to work with.
   *
   * It used to fall back to `Math.min(PLATE_MIN_AGREEMENT, valid.length)`, so one successful
   * read out of one attempt was accepted — reasoning that a null elsewhere is not evidence
   * against the frame that could read it. That reasoning was wrong in the way that matters:
   * it made the single most dangerous case, exactly one read, the case with no corroboration
   * at all. A reading was reported from real footage and was wrong.
   *
   * A plate names a specific person's vehicle. One model reading one crop gets a character
   * wrong often enough that an uncorroborated reading is not evidence, whatever else was or
   * was not available. When only one crop existed, the honest output is "not verified", and
   * the fix is more candidate crops rather than a lower bar.
   */
  if (winner.length < PLATE_MIN_AGREEMENT) {
    return {
      plate: null,
      agreement: winner.length,
      readIndex: null,
      unverified: bestRead.plate ?? null,
    };
  }

  // Identity, not value: two reads of the same plate from different frames are equal by
  // content, and indexOf on a duplicate would name the wrong frame. `reads` holds the
  // original objects, so this finds the one actually chosen.
  const readIndex = reads.indexOf(bestRead);
  return {
    plate: bestRead.plate,
    agreement: winner.length,
    readIndex: readIndex >= 0 ? readIndex : null,
    unverified: null,
  };
}

/**
 * Run the plate stage over the frames YOLO found a vehicle in.
 *
 * Vehicle frames, not rider frames. A plate belongs to the machine, so whether anyone is
 * sitting on it is irrelevant here — and feeding this only rider frames meant a parked
 * motorcycle's plate was never attempted at all. It also helps the ridden case: a frame
 * where the rider has moved out of shot can still hold the clearest view of the plate.
 */
export async function readPlateFromFrames(
  frames: Array<{
    frame: Buffer;
    vehicleBox: Box | null;
    subjectBox: Box | null;
    /**
     * This frame's position in what the client uploaded.
     *
     * Passed in rather than inferred from this array's own order, because the caller hands
     * over only the frames YOLO found a rider in. Numbering those 0..n would produce an
     * index that cannot be matched to any uploaded frame — useless for pointing a human at
     * the image a plate came from. Falls back to the array position when absent.
     */
    frameIndex?: number;
    /**
     * Every vehicle YOLO found in this frame, including the subject.
     *
     * Used to build the alternate candidates — the other vehicles a reviewer may need to
     * choose between. Optional so callers that do not care still work.
     */
    vehicles?: VehicleDetection[];
  }>,
): Promise<PlateStageResult> {
  if (!PLATE_READER_ENABLED) {
    return {
      plate: null,
      agreement: 0,
      plateFrameIndex: null,
      ran: false,
      skippedReason: 'PLATE_READER=0',
      debug: {},
    };
  }

  if (!(await plateDetectorService.available())) {
    return {
      plate: null,
      agreement: 0,
      plateFrameIndex: null,
      ran: false,
      skippedReason: plateDetectorService.reason ?? 'plate detector unavailable',
      debug: {},
    };
  }

  // Detection is local and cheap, so every rider frame is searched. Being selective here
  // would mean guessing which frame has the best plate before having looked at any of them,
  // which is the guess this stage is designed to stop making.
  const found = await Promise.all(
    frames.map((entry, index) =>
      findPlateCrop(
        entry.frame,
        entry.vehicleBox,
        entry.subjectBox,
        entry.frameIndex ?? index,
      ).catch(() => null),
    ),
  );

  const candidates = found
    .filter((entry): entry is Candidate => entry !== null)
    .sort((a, b) => b.score - a.score);

  if (candidates.length === 0) {
    return {
      plate: null,
      agreement: 0,
      plateFrameIndex: null,
      ran: true,
      debug: {
        framesSearched: frames.length,
        platesDetected: 0,
        readsAttempted: 0,
      },
    };
  }

  const chosen = candidates.slice(0, PLATE_READ_FRAMES);

  /**
   * One extra read, of all the chosen crops aligned and averaged into a single image.
   *
   * The only step here that recovers detail rather than rearranging it: each frame sampled
   * the plate on a slightly different sub-pixel grid, and noise is independent between
   * frames while the plate is not. See frameStackService.
   *
   * Its read is added to the pool the consensus works over, with one caveat recorded here
   * because it is easy to miss: the stacked read is NOT statistically independent of the
   * per-frame reads, since it is built from the same images. Two per-frame reads agreeing
   * is stronger evidence than a per-frame read agreeing with the stack. It gets one vote
   * because it is a genuinely different and usually better image, not because it is a
   * separate witness.
   */
  const stack = PLATE_STACK_ENABLED
    ? await stackPlateCrops(chosen.map((candidate) => candidate.native)).catch(() => null)
    : null;

  const stackedCrop = stack?.buffer
    ? await sharp(stack.buffer)
      .resize(PLATE_CROP_MAX_PX, PLATE_CROP_MAX_PX, {
        fit: 'inside',
        kernel: 'lanczos3',
        withoutEnlargement: false,
      })
      .jpeg({ quality: 95 })
      .toBuffer()
    : null;

  // In parallel: these are independent questions about independent images, and running them
  // in sequence would add a full round trip per candidate to every report.
  const reads = await Promise.all([
    ...chosen.map((candidate) => visionService.readPlate(candidate.crop)),
    ...(stackedCrop ? [visionService.readPlate(stackedCrop)] : []),
  ]);

  /**
   * Plates on the vehicles that were not chosen.
   *
   * One detector pass per other vehicle per frame — local and cheap — then a single vision
   * read of the best few. Capped at ALTERNATE_READ_LIMIT because each is an API call, and
   * because a reviewer choosing between more than a couple of options is being asked to do
   * the pipeline's job rather than check it.
   */
  const alternates: AlternateCandidate[] = [];
  const alternateCrops: Array<{ candidate: Candidate; vehicle: VehicleDetection }> = [];

  for (const [index, entry] of frames.entries()) {
    for (const vehicle of entry.vehicles ?? []) {
      if (vehicle.isSubject) continue;
      const found = await findPlateCrop(
        entry.frame,
        vehicle.box,
        vehicle.box,
        entry.frameIndex ?? index,
      ).catch(() => null);
      if (found) alternateCrops.push({ candidate: found, vehicle });
    }
  }

  /**
   * One entry per vehicle, not one per frame.
   *
   * Without this the same car appears as several alternates — once for every frame it was
   * detected in — which is what real footage produced: two "alternatives" that were the
   * same parked car from frames 0 and 1. A reviewer choosing between two pictures of one
   * vehicle is being asked a question with no answer.
   *
   * Identity is approximated by box overlap rather than tracked properly. Frames here are
   * seconds apart, so a stationary vehicle barely moves and overlaps heavily, while a
   * genuinely different vehicle does not. A fast-moving vehicle may still slip through as
   * two entries — acceptable, because two views of one moving vehicle are at least two
   * different views, and the cap keeps the list short regardless.
   */
  const deduped: typeof alternateCrops = [];
  for (const entry of alternateCrops.sort((a, b) => b.candidate.score - a.candidate.score)) {
    const alreadySeen = deduped.some(
      (kept) =>
        kept.vehicle.className === entry.vehicle.className
        && boxOverlapFraction(kept.vehicle.box, entry.vehicle.box) >= SAME_VEHICLE_OVERLAP,
    );
    if (!alreadySeen) deduped.push(entry);
  }

  const chosenAlternates = deduped.slice(0, ALTERNATE_READ_LIMIT);

  const alternateReads = await Promise.all(
    chosenAlternates.map((entry) => visionService.readPlate(entry.candidate.crop)),
  );

  chosenAlternates.forEach((entry, index) => {
    const read = alternateReads[index];
    alternates.push({
      vehicleClass: entry.vehicle.className,
      twoWheeler: entry.vehicle.twoWheeler,
      riders: entry.vehicle.riders,
      frameIndex: entry.candidate.frameIndex,
      plateWidthPx: Math.round(entry.candidate.plateWidthPx),
      plate: read.plate,
      confidence: read.confidence,
      cropDataUrl: PLATE_DEBUG_CROPS
        ? `data:image/jpeg;base64,${entry.candidate.crop.toString('base64')}`
        : undefined,
    });
  });

  const { plate, agreement, readIndex, unverified } = consensus(reads);

  // `reads` and `chosen` are built by parallel maps over the same array, so index i of one
  // is the read of candidate i of the other.
  const plateFrameIndex = readIndex === null ? null : chosen[readIndex]?.frameIndex ?? null;

  return {
    plate,
    agreement,
    unverified,
    alternates,
    plateFrameIndex,
    ran: true,
    debug: {
      framesSearched: frames.length,
      platesDetected: candidates.length,
      readsAttempted: chosen.length,
      plateFrameIndex,
      minAgreement: PLATE_MIN_AGREEMENT,
      cropMaxPx: PLATE_CROP_MAX_PX,
      cropMaxScale: PLATE_CROP_MAX_SCALE,
      // How the stack went. `stacked` below the number of candidates means some frames
      // correlated too poorly to include, which is the guard working rather than failing.
      stack: stack
        ? {
          stacked: stack.stacked,
          correlations: stack.correlations,
          skippedReason: stack.skippedReason,
          // The last read in `reads` is the stacked one when this produced an image.
          readIndex: stackedCrop ? reads.length - 1 : null,
          cropDataUrl: PLATE_DEBUG_CROPS && stackedCrop
            ? `data:image/jpeg;base64,${stackedCrop.toString('base64')}`
            : undefined,
        }
        : { stacked: 0, skippedReason: 'stacking disabled' },
      candidates: chosen.map((candidate, index) => ({
        frameIndex: candidate.frameIndex,
        // The number to look at when plates come back null: below roughly 60-80px there is
        // not enough detail in the source for any reader to recover, and the fix is the
        // capture (get closer, zoom), not the prompt.
        plateWidthPx: Math.round(candidate.plateWidthPx),
        detectionConfidence: Number(candidate.detectionConfidence.toFixed(3)),
        platesInRegion: candidate.platesInRegion,
        containment: candidate.containment,
        sharpness: Math.round(candidate.sharpness),
        cropBytes: candidate.crop.length,
        // Only the best candidate carries its image, to keep the stored row to roughly one
        // crop rather than one per read. It is exactly the bytes the model was given, so
        // what you see is what it saw — the point of including it at all.
        cropDataUrl: PLATE_DEBUG_CROPS && index === 0
          ? `data:image/jpeg;base64,${candidate.crop.toString('base64')}`
          : undefined,
      })),
      reads: reads.map((read) => ({
        ok: read.ok,
        plate: read.plate,
        rejected: read.rejected,
        confidence: read.confidence,
        note: read.note,
        error: read.error,
      })),
    },
  };
}

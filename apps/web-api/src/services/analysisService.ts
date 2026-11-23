import sharp from 'sharp';
import { VisionService } from './visionService.js';
import { PERSON_CLASS, yoloService } from './yoloService.js';

export type ContentAnalysis = {
  human: boolean;
  ridingVehicle: boolean;
  helmet: boolean;
  violation: boolean;
  /**
   * Whether the helmet question actually got an answer. False means `helmet` and
   * `violation` are defaults, not findings — either no rider was there to check, or the
   * vision model was unreachable. Clients must not render `violation: false` as "clean"
   * unless this is true.
   */
  helmetChecked: boolean;
  /**
   * People counted on a single two-wheeler, or null when nothing counted them — no rider
   * was found, or the vision model never answered. Null is not zero: zero would assert an
   * empty bike, which would clear an overloaded one.
   */
  personCount: number | null;
  /** The legal limit this clip was judged against, so a client can explain the verdict. */
  maxRiders: number;
  /** True only when `personCount` is known and above `maxRiders`. */
  overloaded: boolean;
  /**
   * Which rules were broken, as short machine-readable tags ('no-helmet', 'overloaded').
   * Empty when `violation` is false. Two rules can fire on one clip, so a single boolean
   * cannot say what was actually wrong.
   */
  violationReasons: string[];
  confidence: number;
  analysis: string;
  debug: Record<string, unknown>;
};

/**
 * How many frames reach the vision model, and how large they may be.
 *
 * These exist because vision-model cost is dominated by prefill over image patches, and
 * that cost is linear in both the number of images and their pixel area. Measured against
 * a local Qwen2.5-VL-7B on an M4: one 960x2133 frame was 2717 prompt tokens and took 65s,
 * so sending 8 frames at full size would be ~22k tokens and over 7 minutes — past any
 * reasonable timeout. Capping the count and shrinking the frames brings it back to a
 * usable range, and costs accuracy only if a helmet is too small to see at this size.
 *
 * A hosted model is fast enough not to need this, so both are env-tunable.
 */
const MAX_VISION_FRAMES = Number(process.env.VISION_MAX_FRAMES) || 4;
const VISION_FRAME_MAX_PX = Number(process.env.VISION_FRAME_MAX_PX) || 640;

/**
 * How many people may legally share a two-wheeler. Above this is a violation.
 *
 * Env-tunable because the limit is jurisdictional, not technical — two is the common rule
 * (rider plus one pillion), but it is not universal.
 */
const MAX_RIDERS = Number(process.env.MAX_RIDERS) || 2;

const visionService = new VisionService();

/**
 * Evenly spaced pick across a list, always including the first and last entry.
 *
 * Taking the first N would bunch every sample into the opening moment of the clip, which
 * is the worst case for a rider travelling through the shot.
 */
function pickSpread<T>(items: T[], count: number): T[] {
  if (items.length <= count) return items;
  if (count <= 1) return [items[0]];

  const picked: T[] = [];
  for (let i = 0; i < count; i += 1) {
    picked.push(items[Math.round((i * (items.length - 1)) / (count - 1))]);
  }
  return picked;
}

/** Shrink a frame to cut vision-model prefill cost. Aspect ratio is preserved. */
async function shrinkForVision(frame: Buffer): Promise<Buffer> {
  return sharp(frame)
    // Honour any EXIF orientation before resizing, so a portrait phone frame is not
    // handed to the model on its side.
    .rotate()
    .resize(VISION_FRAME_MAX_PX, VISION_FRAME_MAX_PX, {
      fit: 'inside',
      withoutEnlargement: true,
    })
    .jpeg({ quality: 80 })
    .toBuffer();
}

/**
 * Two-stage violation check shared by every ingest route.
 *
 * Stage 1 is the local YOLO model, cheap enough to run on every frame. It acts as a gate:
 * if no frame holds both a person and a vehicle, there is nothing a helmet check could be
 * about, so the vision model is never called.
 *
 * Stage 2 asks the vision model about the helmet, but only about the frames YOLO actually
 * found a rider in. Feeding it frames of empty road wastes the budget and invites the
 * model to answer about the wrong part of the clip.
 */
export async function analyzeFrames(frames: Buffer[]): Promise<ContentAnalysis> {
  const detectedLabels = new Set<string>();
  const riderFrames: Buffer[] = [];
  let yoloPeopleOnTwoWheeler = 0;

  // Every frame is scored, rather than stopping at the first hit, because the frames a
  // rider appears in are exactly the ones worth showing the vision model.
  for (const frame of frames) {
    const { riderFound, labels, peopleOnTwoWheeler } = await yoloService.inspectFrame(frame);
    labels.forEach((label) => detectedLabels.add(label));
    if (riderFound) riderFrames.push(frame);
    // Max rather than sum: the same riders reappear in consecutive frames of one clip.
    yoloPeopleOnTwoWheeler = Math.max(yoloPeopleOnTwoWheeler, peopleOnTwoWheeler);
  }

  const yoloDebug = {
    framesSampled: frames.length,
    detectedLabels: Array.from(detectedLabels),
    riderVehicleDetected: riderFrames.length > 0,
    riderFrameCount: riderFrames.length,
    // Reported for comparison only, never used to decide the verdict. Box overlap cannot
    // tell a third rider from someone standing behind the bike, and occlusion makes it
    // undercount, so a disagreement with the vision model's count is informative rather
    // than a bug.
    peopleOnTwoWheeler: yoloPeopleOnTwoWheeler,
  };

  if (riderFrames.length === 0) {
    return {
      human: detectedLabels.has(PERSON_CLASS),
      ridingVehicle: false,
      helmet: false,
      violation: false,
      helmetChecked: false,
      personCount: null,
      maxRiders: MAX_RIDERS,
      overloaded: false,
      violationReasons: [],
      confidence: 0,
      analysis: 'Local YOLO detection found no rider-on-vehicle in the sampled frames; vision model was not called.',
      debug: { yolo: yoloDebug },
    };
  }

  const selected = pickSpread(riderFrames, MAX_VISION_FRAMES);
  const visionFrames = await Promise.all(selected.map(shrinkForVision));

  const visionDebug = {
    framesSentToVision: visionFrames.length,
    frameMaxPx: VISION_FRAME_MAX_PX,
    bytesSentToVision: visionFrames.reduce((sum, frame) => sum + frame.length, 0),
  };

  const visionResult = await visionService.inspectFrames(visionFrames);

  // Only trust a count that came back from a model that actually answered. Everything else
  // stays null, which the client renders as "not checked" rather than as a cleared clip.
  const personCount = visionResult.ok ? visionResult.personCount ?? null : null;
  const overloaded = personCount !== null && personCount > MAX_RIDERS;

  const noHelmet = visionResult.ok && (visionResult.violation ?? false);

  const violationReasons: string[] = [];
  if (noHelmet) violationReasons.push('no-helmet');
  if (overloaded) violationReasons.push('overloaded');

  return {
    // YOLO already confirmed a rider-on-vehicle to get here, regardless of what the
    // (possibly unconfigured) vision model reports back for these two fields.
    human: true,
    ridingVehicle: true,
    helmet: visionResult.helmet ?? false,
    // Either rule is sufficient on its own, and a clip can break both.
    violation: violationReasons.length > 0,
    helmetChecked: visionResult.ok,
    personCount,
    maxRiders: MAX_RIDERS,
    overloaded,
    violationReasons,
    confidence: visionResult.confidence ?? 0,
    analysis: overloaded
      ? `${personCount} people on one two-wheeler, over the limit of ${MAX_RIDERS}. `
        + `${visionResult.analysis ?? ''}`.trim()
      : visionResult.analysis ?? 'Vision API inspection complete.',
    debug: {
      ...visionResult.debug,
      yolo: yoloDebug,
      vision: { ...visionDebug, personCountFromVision: visionResult.personCount ?? null },
    },
  };
}

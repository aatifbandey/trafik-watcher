import sharp from 'sharp';
import { readPlateFromFrames } from './plateReaderService.js';
import { VisionService } from './visionService.js';
import { PERSON_CLASS, yoloService, type Box } from './yoloService.js';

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
   * The vehicle's licence plate, or null when it was not read — no rider was found, the
   * vision model never answered, or the plate was not legible in any frame. Identifying
   * information only: it never affects `violation`, because which vehicle it is has no
   * bearing on whether a rule was broken.
   */
  plate: string | null;
  /**
   * True when the model did offer a plate and the server refused it as untrustworthy.
   *
   * A flag rather than the string itself: the rejected text stays in server logs and
   * `debug`, because putting it in the response would end up on screen, which is the exact
   * thing refusing it was meant to prevent. It exists so "no plate was visible" and "a
   * reading was discarded" can be told apart — different problems with different fixes.
   */
  plateDiscarded: boolean;
  /** Which stage produced `plate`: the dedicated reader, the combined call, or neither. */
  plateSource: 'plate-stage' | 'combined-call' | 'none';
  /**
   * Which rules were broken, as short machine-readable tags ('no-helmet', 'overloaded').
   * Empty when `violation` is false. Two rules can fire on one clip, so a single boolean
   * cannot say what was actually wrong.
   */
  violationReasons: string[];
  confidence: number;
  analysis: string;
  /** Zero-based indexes of the uploaded frames YOLO found a rider on a vehicle in. */
  riderFrameIndexes: number[];
  /**
   * The frames the verdict was actually based on — those sent to the vision model.
   *
   * The evidence set, not "the frame where the violation happened". The vision model is
   * given a batch and returns one answer for the batch, so which individual frame shows a
   * bare head is not something this pipeline knows. Reporting one would be inventing it;
   * pinning it down would cost one call per frame instead of one per clip.
   */
  visionFrameIndexes: number[];
  /**
   * The frame the reported plate was read from, or null.
   *
   * Exact, unlike the above: plate crops are read one call each, so the winning read has a
   * single known source.
   */
  plateFrameIndex: number | null;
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

/**
 * Crop each frame to the vehicle and its riders before sending it to the vision model.
 *
 * This is the highest-leverage knob for reading a number plate, and it is close to free.
 * The frame is resized to the same `VISION_FRAME_MAX_PX` either way, so the token cost is
 * unchanged — what changes is what those pixels are spent on. A rider occupying a fifth of
 * the frame gets roughly five times the linear resolution when the sky and tarmac are
 * dropped, and a plate is exactly the kind of fine, high-frequency detail that either
 * survives that or is unreadable.
 *
 * Opt-out rather than opt-in because the crop is strictly more signal per token for every
 * question asked here, not just the plate. Set to `0` to send whole frames.
 */
const CROP_TO_SUBJECT = process.env.VISION_CROP_TO_SUBJECT !== '0';

/**
 * Padding around the subject box, as a fraction of its own size.
 *
 * YOLO boxes sit tight against the object, and a plate is at the very bottom edge of a
 * motorcycle — the part most likely to be clipped off. The margin also covers the box
 * being slightly wrong, which costs a few pixels of resolution rather than the plate.
 */
const SUBJECT_PADDING = 0.2;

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

/**
 * Prepare one frame for the vision model: crop to the subject where we know where it is,
 * then shrink to the token budget.
 *
 * Returns whether it actually cropped, because a crop that silently did not happen is the
 * difference between "the plate was unreadable" and "we never zoomed in".
 */
export async function prepareForVision(
  frame: Buffer,
  subjectBox: Box | null,
): Promise<{ buffer: Buffer; cropped: boolean }> {
  // Orientation is applied first and the result re-read, because EXIF rotation changes
  // which axis is which. YOLO's boxes come from an already-rotated decode, so cropping
  // against the unrotated buffer would cut out the wrong region on any portrait frame.
  const upright = await sharp(frame).rotate().toBuffer();

  const region = subjectBox ? await cropRegion(upright, subjectBox) : null;
  const pipeline = sharp(upright);

  if (region) {
    pipeline.extract(region);
  }

  const buffer = await pipeline
    .resize(VISION_FRAME_MAX_PX, VISION_FRAME_MAX_PX, {
      fit: 'inside',
      // Deliberately allowed to enlarge a crop. The output is capped at the same long edge
      // either way, so this costs no extra tokens, and letting a small crop fill that cap
      // is the entire point — glyphs on a plate have to span enough patches to be read.
      withoutEnlargement: !region,
    })
    .jpeg({ quality: 80 })
    .toBuffer();

  return { buffer, cropped: region !== null };
}

/**
 * Turn a subject box into a padded, in-bounds crop region, or null if cropping is pointless.
 */
async function cropRegion(
  upright: Buffer,
  subjectBox: Box,
): Promise<{ left: number; top: number; width: number; height: number } | null> {
  if (!CROP_TO_SUBJECT) return null;

  const { width: frameWidth, height: frameHeight } = await sharp(upright).metadata();
  if (!frameWidth || !frameHeight) return null;

  const [x1, y1, x2, y2] = subjectBox;
  const boxWidth = x2 - x1;
  const boxHeight = y2 - y1;
  if (boxWidth <= 0 || boxHeight <= 0) return null;

  const padX = boxWidth * SUBJECT_PADDING;
  const padY = boxHeight * SUBJECT_PADDING;

  const left = Math.max(0, Math.floor(x1 - padX));
  const top = Math.max(0, Math.floor(y1 - padY));
  const right = Math.min(frameWidth, Math.ceil(x2 + padX));
  const bottom = Math.min(frameHeight, Math.ceil(y2 + padY));

  const width = right - left;
  const height = bottom - top;

  if (width <= 0 || height <= 0) return null;

  // A subject already filling the frame means there was no sky and tarmac to drop, so the
  // crop would gain nothing and only risk clipping something at an edge.
  if (width >= frameWidth * 0.9 && height >= frameHeight * 0.9) return null;

  return { left, top, width, height };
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
  // The subject box travels with its own frame: boxes are in that frame's pixel
  // coordinates, so pairing one with a different frame would crop the wrong region.
  //
  // `frameIndex` is the frame's position in what the client uploaded, carried alongside
  // because this array holds only the rider frames. Renumbering them 0..n downstream would
  // produce indexes that point at nothing a human could go and look at.
  const riderFrames: Array<{
    frame: Buffer;
    subjectBox: Box | null;
    vehicleBox: Box | null;
    frameIndex: number;
  }> = [];
  let yoloPeopleOnTwoWheeler = 0;

  // Every frame is scored, rather than stopping at the first hit, because the frames a
  // rider appears in are exactly the ones worth showing the vision model.
  for (const [frameIndex, frame] of frames.entries()) {
    const { riderFound, labels, peopleOnTwoWheeler, subjectBox, vehicleBox } =
      await yoloService.inspectFrame(frame);
    labels.forEach((label) => detectedLabels.add(label));
    if (riderFound) riderFrames.push({ frame, subjectBox, vehicleBox, frameIndex });
    // Max rather than sum: the same riders reappear in consecutive frames of one clip.
    yoloPeopleOnTwoWheeler = Math.max(yoloPeopleOnTwoWheeler, peopleOnTwoWheeler);
  }

  const riderFrameIndexes = riderFrames.map((entry) => entry.frameIndex);

  // What the phone actually uploaded, as decoded here.
  //
  // Worth reporting because it is the ceiling on everything downstream and it cannot be
  // inferred from the client code: expo-camera documents its `videoQuality` resolution
  // tiers as Android-only, so what an iPhone really records is a question only the pixels
  // can answer. If a plate is unreadable and this says 1280x720, no amount of prompt or
  // crop work will fix it — the detail was never captured.
  const frameSizes = Array.from(
    new Set(
      await Promise.all(
        frames.map(async (frame) => {
          try {
            const { width, height } = await sharp(frame).rotate().metadata();
            return `${width ?? '?'}x${height ?? '?'}`;
          } catch {
            return 'unreadable';
          }
        }),
      ),
    ),
  );

  const yoloDebug = {
    framesSampled: frames.length,
    frameSizes,
    detectedLabels: Array.from(detectedLabels),
    riderVehicleDetected: riderFrames.length > 0,
    riderFrameCount: riderFrames.length,
    riderFrameIndexes,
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
      plate: null,
      plateDiscarded: false,
      plateSource: 'none',
      violationReasons: [],
      confidence: 0,
      analysis: 'Local YOLO detection found no rider-on-vehicle in the sampled frames; vision model was not called.',
      riderFrameIndexes,
      visionFrameIndexes: [],
      plateFrameIndex: null,
      debug: { yolo: yoloDebug },
    };
  }

  const selected = pickSpread(riderFrames, MAX_VISION_FRAMES);
  const visionFrameIndexes = selected.map((entry) => entry.frameIndex);
  const prepared = await Promise.all(
    selected.map((entry) => prepareForVision(entry.frame, entry.subjectBox)),
  );
  const visionFrames = prepared.map((entry) => entry.buffer);
  const croppedCount = prepared.filter((entry) => entry.cropped).length;

  const visionDebug = {
    framesSentToVision: visionFrames.length,
    visionFrameIndexes,
    frameMaxPx: VISION_FRAME_MAX_PX,
    bytesSentToVision: visionFrames.reduce((sum, frame) => sum + frame.length, 0),
    // How many were actually cropped to the vehicle. Below framesSentToVision means YOLO
    // found a rider but no vehicle box to crop to, or the subject already filled the frame.
    croppedToSubject: croppedCount,
    cropEnabled: CROP_TO_SUBJECT,
  };

  // Stages 2 and 3 are independent questions about differently prepared images, so they run
  // together rather than one after the other. Keeping them sequential would add the plate
  // stage's latency to every report for no benefit.
  const [visionResult, plateStage] = await Promise.all([
    visionService.inspectFrames(visionFrames),
    readPlateFromFrames(riderFrames),
  ]);

  // Only trust a count that came back from a model that actually answered. Everything else
  // stays null, which the client renders as "not checked" rather than as a cleared clip.
  const personCount = visionResult.ok ? visionResult.personCount ?? null : null;
  const overloaded = personCount !== null && personCount > MAX_RIDERS;

  // Same rule as the count: a plate is only worth reporting if a model that answered gave
  // it. Anything else is null, which the client shows as "not readable".
  const combinedCallPlate = visionResult.ok ? visionResult.plate ?? null : null;

  // The dedicated stage wins when it produced a plate, because its reading came off a crop
  // of the plate itself, corroborated across frames. The combined call stays as a fallback
  // rather than being removed: it costs nothing extra (it is the same request that answers
  // the helmet question) and it still covers the cases the detector misses — an angled or
  // partly occluded plate a human eye picks out of the wider shot.
  const plate = plateStage.plate ?? combinedCallPlate;
  const plateSource: ContentAnalysis['plateSource'] = plateStage.plate
    ? 'plate-stage'
    : combinedCallPlate
      ? 'combined-call'
      : 'none';

  // Only the dedicated stage knows which frame its reading came from. The combined call is
  // handed a batch of frames and returns one answer, so a plate from that route has no
  // single source frame — null rather than a guess at the most likely one.
  const plateFrameIndex = plateSource === 'plate-stage' ? plateStage.plateFrameIndex : null;

  // A reading was offered and refused somewhere, and nothing survived to show. True if
  // either stage threw one away, since both apply the same parsePlate guard.
  const plateStageRejected = Array.isArray(plateStage.debug?.reads)
    && (plateStage.debug.reads as Array<{ rejected?: string }>).some((read) => read.rejected);
  const plateDiscarded =
    plate === null && (Boolean(visionResult.debug?.plateRejected) || plateStageRejected);

  const noHelmet = visionResult.ok && (visionResult.violation ?? false);

  const violationReasons: string[] = [];
  if (noHelmet) violationReasons.push('no-helmet');
  if (overloaded) violationReasons.push('overloaded');

  // Logged because none of this reaches the app, and "Not readable" on the phone has
  // several very different causes: no plate offered, one offered and rejected as a guess,
  // or frames that were never cropped. Only the server can tell them apart.
  console.log(
    `vision: plate=${plate ?? 'none'}`
      + ` via=${plateSource}`
      + ` agreement=${plateStage.agreement}/${plateStage.debug?.readsAttempted ?? 0}`
      + (plateStage.skippedReason ? ` plateStageSkipped="${plateStage.skippedReason}"` : '')
      + (visionResult.debug?.plateRejected ? ` rejected="${visionResult.debug.plateRejected}"` : '')
      + ` riders=${personCount ?? 'unknown'}`
      + ` helmet=${visionResult.ok ? String(visionResult.helmet) : 'unchecked'}`
      + ` frames=${visionFrames.length}@${VISION_FRAME_MAX_PX}px`
      + ` cropped=${croppedCount}/${visionFrames.length}`,
  );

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
    plate,
    plateDiscarded,
    plateSource,
    violationReasons,
    confidence: visionResult.confidence ?? 0,
    riderFrameIndexes,
    visionFrameIndexes,
    plateFrameIndex,
    analysis: overloaded
      ? `${personCount} people on one two-wheeler, over the limit of ${MAX_RIDERS}. `
        + `${visionResult.analysis ?? ''}`.trim()
      : visionResult.analysis ?? 'Vision API inspection complete.',
    debug: {
      ...visionResult.debug,
      yolo: yoloDebug,
      vision: {
        ...visionDebug,
        personCountFromVision: visionResult.personCount ?? null,
        plateFromVision: visionResult.plate ?? null,
      },
      // The plate stage's own diagnostics. `plateWidthPx` on each candidate is the first
      // thing to read when a plate comes back null: it separates "the capture never had
      // the detail" from "the detail was there and the read failed".
      plateStage: {
        ran: plateStage.ran,
        skippedReason: plateStage.skippedReason,
        plate: plateStage.plate,
        agreement: plateStage.agreement,
        source: plateSource,
        ...plateStage.debug,
      },
    },
  };
}

import sharp from 'sharp';
import { readPlateFromFrames, type AlternateCandidate } from './plateReaderService.js';
import { VisionService } from './visionService.js';
import { PERSON_CLASS, yoloService, type Box, type VehicleDetection } from './yoloService.js';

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
  /**
   * A plate that a model did read, but which no second independent read confirmed.
   *
   * Reported separately from `plate` and never merged into it. The distinction is the whole
   * point: `plate` is corroborated and safe to act on, this is one model's opinion and is
   * only safe to check against the footage by hand. Showing it as the plate would be the
   * wrong-vehicle failure this codebase refuses everywhere; hiding it entirely throws away
   * the only lead there is.
   *
   * Clients must label it as unverified wherever they show it.
   */
  plateUnverified: string | null;
  /**
   * Plates found on the other vehicles in shot, for a human to choose between.
   *
   * On a real road there is nearly always more than one vehicle, so "which vehicle is this
   * report about" has genuine ambiguity in it. Keeping the alternatives lets a reviewer
   * settle that instead of the pipeline guessing silently — which is how a car parked
   * behind a scooter came to have its registration reported as the scooter's.
   *
   * Each is a single uncorroborated read and must be labelled as such. None of these is
   * ever promoted to `plate` by the server; only a person can do that.
   */
  plateAlternates: AlternateCandidate[];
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
 * Which rules were broken, from the facts the models supplied.
 *
 * Pulled out as a pure function because this is the only place in the codebase that
 * accuses somebody of an offence, and it got it wrong: a parked motorcycle was reported as
 * a no-helmet violation because nothing checked whether anyone was riding it. Inline in
 * `analyzeFrames` it could only be exercised by a full run with real frames and a live
 * model, which is why the gap survived. Here it is testable in isolation.
 *
 * Every condition is a reason to withhold an accusation rather than to make one. The
 * asymmetry is deliberate: a missed violation costs a report, a false one names an innocent
 * vehicle.
 */
export function decideViolation(facts: {
  /** False when the vision model was unreachable or unparseable. */
  visionOk: boolean;
  /** What the model itself said about the helmet rule. */
  modelSaidViolation: boolean;
  /** Riders counted, or null when nothing counted them. Null is not zero. */
  personCount: number | null;
  maxRiders: number;
  /** True only when the model positively identified the vehicle as parked. */
  parked: boolean;
}): { reasons: string[]; noHelmet: boolean; overloaded: boolean; someoneRiding: boolean } {
  // Null means uncounted. Treating it as a rider would accuse on no evidence; treating it
  // as zero would clear a real violation. It does neither — it blocks the accusation only.
  const someoneRiding = facts.personCount !== null && facts.personCount > 0;

  const rideable = facts.visionOk && someoneRiding && !facts.parked;

  const noHelmet = rideable && facts.modelSaidViolation;
  const overloaded =
    rideable && facts.personCount !== null && facts.personCount > facts.maxRiders;

  const reasons: string[] = [];
  if (noHelmet) reasons.push('no-helmet');
  if (overloaded) reasons.push('overloaded');

  return { reasons, noHelmet, overloaded, someoneRiding };
}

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
 * Three-stage analysis shared by every ingest route.
 *
 * Stage 1 is the local YOLO model, cheap enough to run on every frame. It produces two
 * different gates, which is the part worth being careful about:
 *
 * - The **rider** gate (a person AND a vehicle) controls the helmet question. With nobody
 *   on a machine there is nothing a helmet rule could be about, so the vision model is not
 *   called and no violation can be asserted.
 * - The **vehicle** gate (a vehicle, rider or not) controls the plate. A plate belongs to
 *   the machine, not to whoever is on it.
 *
 * Conflating those two was a bug. The plate stage used to receive only rider frames, so a
 * parked motorcycle — detected perfectly well by YOLO, labels `["motorcycle", "car"]` —
 * had its plate never even attempted. Reading the plate of a stationary vehicle is a
 * perfectly reasonable thing to want, and nothing about it depends on a rider.
 *
 * Stage 2 asks the vision model about the helmet, over rider frames only. Feeding it
 * frames of empty road wastes the budget and invites it to answer about the wrong part of
 * the clip.
 *
 * Stage 3 reads the plate off its own crops, over vehicle frames.
 */
export async function analyzeFrames(frames: Buffer[]): Promise<ContentAnalysis> {
  const detectedLabels = new Set<string>();

  // The subject box travels with its own frame: boxes are in that frame's pixel
  // coordinates, so pairing one with a different frame would crop the wrong region.
  //
  // `frameIndex` is the frame's position in what the client uploaded, carried alongside
  // because these arrays hold subsets. Renumbering them 0..n downstream would produce
  // indexes that point at nothing a human could go and look at.
  type InspectedFrame = {
    frame: Buffer;
    subjectBox: Box | null;
    vehicleBox: Box | null;
    frameIndex: number;
    /** Every vehicle in this frame, so the plate stage can offer the alternatives. */
    vehicles: VehicleDetection[];
  };

  const riderFrames: InspectedFrame[] = [];
  // Every frame holding a vehicle, whether or not anyone is on it. A superset of
  // riderFrames, and what the plate stage works from.
  const vehicleFrames: InspectedFrame[] = [];
  let yoloPeopleOnTwoWheeler = 0;

  // Every frame is scored, rather than stopping at the first hit, because the frames a
  // rider appears in are exactly the ones worth showing the vision model.
  for (const [frameIndex, frame] of frames.entries()) {
    const { riderFound, labels, peopleOnTwoWheeler, subjectBox, vehicleBox, vehicles } =
      await yoloService.inspectFrame(frame);
    labels.forEach((label) => detectedLabels.add(label));

    const inspected: InspectedFrame = { frame, subjectBox, vehicleBox, frameIndex, vehicles };
    if (riderFound) riderFrames.push(inspected);
    // A vehicle box is produced whenever any vehicle was detected — `pickSubject` does not
    // require a person — so this is the honest test for "is there a machine here".
    if (vehicleBox) vehicleFrames.push(inspected);

    // Max rather than sum: the same riders reappear in consecutive frames of one clip.
    yoloPeopleOnTwoWheeler = Math.max(yoloPeopleOnTwoWheeler, peopleOnTwoWheeler);
  }

  const riderFrameIndexes = riderFrames.map((entry) => entry.frameIndex);

  /**
   * A report is about ONE vehicle across the whole clip, not about whatever won each frame.
   *
   * The subject used to be picked per frame, which produced the worst bug this system has
   * had. A clip of a scooter with a car behind it detected the scooter in two frames and
   * only the car in the third — so in that third frame the car became the subject, its
   * plate was found with containment 1.0, and the car's registration became the report's
   * plate. Every individual step behaved correctly; nothing was responsible for the clip
   * being about one vehicle.
   *
   * The rule: if a two-wheeler appears anywhere in the clip, the report is about a
   * two-wheeler. Both violation rules are about two-wheelers, so a clip that contains one
   * is a clip about it — and a car can then only ever be an alternate, never the answer.
   * A frame where the two-wheeler is not visible contributes nothing to the primary plate,
   * which is correct: it holds no view of the vehicle in question.
   */
  const clipHasTwoWheeler = vehicleFrames.some((entry) =>
    entry.vehicles.some((vehicle) => vehicle.twoWheeler));

  const primaryFrames: InspectedFrame[] = clipHasTwoWheeler
    ? vehicleFrames
      .map((entry): InspectedFrame | null => {
        // Largest two-wheeler in this frame: with several, the nearest is the one the clip
        // was aimed at, and area is the only proxy for distance available here.
        const twoWheelers = entry.vehicles.filter((vehicle) => vehicle.twoWheeler);
        if (twoWheelers.length === 0) return null;
        const chosen = twoWheelers.reduce((a, b) =>
          (b.box[2] - b.box[0]) * (b.box[3] - b.box[1]) > (a.box[2] - a.box[0]) * (a.box[3] - a.box[1])
            ? b
            : a);
        return {
          ...entry,
          vehicleBox: chosen.box,
          // Re-flagged so the plate stage treats every other vehicle, including one that
          // YOLO had called the subject, as an alternate.
          vehicles: entry.vehicles.map((vehicle) => ({
            ...vehicle,
            isSubject: vehicle.box === chosen.box,
          })),
        };
      })
      .filter((entry): entry is InspectedFrame => entry !== null)
    : vehicleFrames;

  const vehicleFrameIndexes = primaryFrames.map((entry) => entry.frameIndex);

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
    // Separate from the rider figures on purpose: a clip can hold a vehicle with nobody on
    // it, which is a plate to read but not a violation to assess.
    vehicleDetected: vehicleFrames.length > 0,
    vehicleFrameCount: vehicleFrames.length,
    vehicleFrameIndexes,
    // Reported for comparison only, never used to decide the verdict. Box overlap cannot
    // tell a third rider from someone standing behind the bike, and occlusion makes it
    // undercount, so a disagreement with the vision model's count is informative rather
    // than a bug.
    peopleOnTwoWheeler: yoloPeopleOnTwoWheeler,
  };

  if (riderFrames.length === 0) {
    /**
     * No rider, so no helmet question — but still read the plate if there is a machine.
     *
     * This branch used to return immediately with `plate: null`, which meant a parked
     * vehicle's plate was never attempted however clearly YOLO had seen the vehicle. The
     * helmet rule needs a rider; a registration plate does not.
     */
    const parkedPlateStage = primaryFrames.length > 0
      ? await readPlateFromFrames(primaryFrames)
      : null;

    const plate = parkedPlateStage?.plate ?? null;
    const plateUnverified = parkedPlateStage?.unverified ?? null;
    const readRejected = Array.isArray(parkedPlateStage?.debug?.reads)
      && (parkedPlateStage.debug.reads as Array<{ rejected?: string }>).some((r) => r.rejected);

    return {
      human: detectedLabels.has(PERSON_CLASS),
      ridingVehicle: false,
      helmet: false,
      violation: false,
      helmetChecked: false,
      personCount: null,
      maxRiders: MAX_RIDERS,
      overloaded: false,
      plate,
      // A reading existed and was withheld, rather than nothing being legible at all.
      plateDiscarded: plate === null && (plateUnverified !== null || readRejected),
      // No combined call happens on this branch, so the plate stage's own uncorroborated
      // reading is the only lead there can be.
      plateUnverified: plate === null ? plateUnverified : null,
      plateAlternates: parkedPlateStage?.alternates ?? [],
      plateSource: plate ? 'plate-stage' : 'none',
      violationReasons: [],
      confidence: 0,
      analysis: vehicleFrames.length === 0
        ? 'Local YOLO detection found no vehicle in the sampled frames, so nothing was assessed.'
        : plate
          ? `No rider was on the vehicle, so no helmet check applies. The plate was read as ${plate}.`
          : 'A vehicle was found with no rider on it, so no helmet check applies. The plate '
            + 'could not be read from these frames.',
      riderFrameIndexes,
      visionFrameIndexes: [],
      plateFrameIndex: plate ? parkedPlateStage?.plateFrameIndex ?? null : null,
      debug: {
        yolo: yoloDebug,
        plateStage: parkedPlateStage
          ? {
            ran: parkedPlateStage.ran,
            skippedReason: parkedPlateStage.skippedReason,
            plate: parkedPlateStage.plate,
            agreement: parkedPlateStage.agreement,
            unverified: plateUnverified,
            source: plate ? 'plate-stage' : 'none',
            // Recorded so this branch is distinguishable from the rider path, where the
            // combined call also gets a say.
            ranWithoutRider: true,
            ...parkedPlateStage.debug,
          }
          : { ran: false, skippedReason: 'no vehicle detected in any frame' },
      },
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
    // Vehicle frames, not rider frames: the plate belongs to the machine, and a frame where
    // the rider has moved out of shot can still hold the clearest view of the plate.
    readPlateFromFrames(primaryFrames.length > 0 ? primaryFrames : riderFrames),
  ]);

  // Only trust a count that came back from a model that actually answered. Everything else
  // stays null, which the client renders as "not checked" rather than as a cleared clip.
  const personCount = visionResult.ok ? visionResult.personCount ?? null : null;

  /**
   * The vehicle was positively identified as parked or unattended.
   *
   * Only `true` counts. An undefined answer means the model did not or could not say, and
   * treating that as parked would silently clear real violations — the opposite failure to
   * the one this fixes.
   */
  const definitelyParked = visionResult.parked === true;

  // Both rules need somebody actually riding. Three people on a parked bike is not an
  // offence any more than a bare head beside one is. See decideViolation.
  const { reasons: violationReasons, noHelmet, overloaded, someoneRiding } = decideViolation({
    visionOk: visionResult.ok,
    modelSaidViolation: visionResult.violation ?? false,
    personCount,
    maxRiders: MAX_RIDERS,
    parked: definitelyParked,
  });

  // Same rule as the count: a plate is only worth reporting if a model that answered gave
  // it. Anything else is null, which the client shows as "not readable".
  const combinedCallPlate = visionResult.ok ? visionResult.plate ?? null : null;

  /**
   * Corroboration, not preference, decides whether a plate is reported.
   *
   * The combined call used to be a straight fallback: if the dedicated stage declined, its
   * reading was reported instead. That quietly bypassed the whole point of the stage. The
   * combined call is ONE read of a whole frame downscaled to VISION_FRAME_MAX_PX, with no
   * second opinion anywhere — precisely the uncorroborated guess every other rule here
   * refuses. It produced a wrong plate on real footage, reported with `agreement=0`.
   *
   * Now it only contributes by agreeing. Compared without separators, because the same
   * plate comes back as "MH 12 AB 1234" and "MH12AB1234" depending on the image, and those
   * are the same vehicle.
   */
  const bare = (value: string | null) => value?.replace(/[^A-Z0-9]/g, '') ?? null;
  const combinedAgreesWithStage =
    combinedCallPlate !== null
    && plateStage.unverified != null
    && bare(combinedCallPlate) === bare(plateStage.unverified);

  const plate = plateStage.plate
    ?? (combinedAgreesWithStage ? combinedCallPlate : null);

  const plateSource: ContentAnalysis['plateSource'] = plateStage.plate
    ? 'plate-stage'
    : combinedAgreesWithStage
      ? 'combined-call'
      : 'none';

  // The best reading nobody confirmed. Offered for a human to check against the footage,
  // never as the plate. The plate stage's own reading is preferred when both exist, since
  // it came off a crop of the plate rather than off the whole scene.
  const plateUnverified = plate === null
    ? plateStage.unverified ?? combinedCallPlate
    : null;

  // Only the dedicated stage knows which frame its reading came from. The combined call is
  // handed a batch of frames and returns one answer, so a plate from that route has no
  // single source frame — null rather than a guess at the most likely one.
  const plateFrameIndex = plateSource === 'plate-stage' ? plateStage.plateFrameIndex : null;

  // A reading was offered and refused somewhere, and nothing survived to show. True if
  // either stage threw one away, since both apply the same parsePlate guard — and now also
  // when a reading was legible but uncorroborated, which is a refusal too.
  const plateStageRejected = Array.isArray(plateStage.debug?.reads)
    && (plateStage.debug.reads as Array<{ rejected?: string }>).some((read) => read.rejected);
  const plateUncorroborated =
    plateStage.unverified != null || (combinedCallPlate !== null && !combinedAgreesWithStage);
  const plateDiscarded =
    plate === null
    && (Boolean(visionResult.debug?.plateRejected) || plateStageRejected || plateUncorroborated);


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
    plateUnverified,
    plateAlternates: plateStage.alternates ?? [],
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
        parkedFromVision: visionResult.parked ?? null,
      },
      /**
       * Why the verdict came out as it did, as separate inputs rather than one boolean.
       *
       * Without this, a suppressed violation is indistinguishable from one that was never
       * detected — and the two mean opposite things about whether the pipeline is working.
       */
      verdict: {
        someoneRiding,
        definitelyParked,
        // True when the model did call it a violation and a guard overrode that.
        suppressedByGuard: Boolean(visionResult.violation) && !noHelmet,
        plateUncorroborated,
        // The reading that existed but was not corroborated, kept here and out of `plate`.
        plateStageUnverified: plateStage.unverified ?? null,
        combinedCallPlate,
        combinedAgreesWithStage,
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

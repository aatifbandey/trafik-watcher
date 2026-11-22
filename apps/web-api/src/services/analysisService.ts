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

  // Every frame is scored, rather than stopping at the first hit, because the frames a
  // rider appears in are exactly the ones worth showing the vision model.
  for (const frame of frames) {
    const { found, labels } = await yoloService.hasPersonAndVehicle(frame);
    labels.forEach((label) => detectedLabels.add(label));
    if (found) riderFrames.push(frame);
  }

  const yoloDebug = {
    framesSampled: frames.length,
    detectedLabels: Array.from(detectedLabels),
    riderVehicleDetected: riderFrames.length > 0,
    riderFrameCount: riderFrames.length,
  };

  if (riderFrames.length === 0) {
    return {
      human: detectedLabels.has(PERSON_CLASS),
      ridingVehicle: false,
      helmet: false,
      violation: false,
      helmetChecked: false,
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

  return {
    // YOLO already confirmed a rider-on-vehicle to get here, regardless of what the
    // (possibly unconfigured) vision model reports back for these two fields.
    human: true,
    ridingVehicle: true,
    helmet: visionResult.helmet ?? false,
    violation: visionResult.violation ?? false,
    helmetChecked: visionResult.ok,
    confidence: visionResult.confidence ?? 0,
    analysis: visionResult.analysis ?? 'Vision API inspection complete.',
    debug: { ...visionResult.debug, yolo: yoloDebug, vision: visionDebug },
  };
}

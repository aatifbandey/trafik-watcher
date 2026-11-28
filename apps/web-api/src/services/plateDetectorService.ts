import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as ort from 'onnxruntime-node';
import sharp from 'sharp';
import type { Box } from './yoloService.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * YOLOv9-t trained on licence plates, exported "end2end" — non-max suppression is baked
 * into the graph, so the output is already a short list of surviving boxes rather than
 * 8400 anchors needing NMS here.
 *
 * From ankandrew/open-image-models (MIT), the 640px tiny variant: 7.8 MB and the best
 * mAP50-95 of the `t` family. COCO has no licence-plate class, so `yolov8n.onnx` cannot do
 * this job at all — it can find the motorcycle, not the plate on it.
 */
const MODEL_PATH = path.resolve(
  __dirname,
  '../../models/yolo-v9-t-640-license-plates-end2end.onnx',
);
const MODEL_INPUT_SIZE = 640;
const LETTERBOX_COLOR = { r: 114, g: 114, b: 114 };

/**
 * Columns of each output row: `[batch_index, x1, y1, x2, y2, class_id, score]`.
 *
 * Taken from the exporting project's own postprocess rather than inferred. The class and
 * score columns are adjacent and a single-class model reports class 0, so swapping them
 * would read every detection as score 0 and silently find nothing — a mistake that looks
 * exactly like a model that does not work.
 */
const ROW_STRIDE = 7;
const COL_X1 = 1;
const COL_Y1 = 2;
const COL_X2 = 3;
const COL_Y2 = 4;
const COL_SCORE = 6;

/**
 * Lower than a general detector would use. A missed plate costs the whole report, while a
 * false positive costs one extra crop that the reader prompt then declines to transcribe —
 * the downside is lopsided, so this errs towards offering candidates.
 */
const SCORE_THRESHOLD = Number(process.env.PLATE_DETECT_CONFIDENCE) || 0.25;

export type PlateDetection = {
  /** `[x1, y1, x2, y2]` in the pixel coordinates of the buffer that was passed in. */
  box: Box;
  confidence: number;
};

export class PlateDetectorService {
  private sessionPromise: Promise<ort.InferenceSession> | null = null;
  private unavailableReason: string | null = null;

  /**
   * Whether the weights are present and loadable.
   *
   * Checked rather than assumed because the plate stage degrades to the single-call vision
   * read when this is false. A missing model file must not turn every upload into a 500 —
   * the helmet and rider-count verdicts do not depend on it.
   */
  async available(): Promise<boolean> {
    if (!fs.existsSync(MODEL_PATH)) {
      this.unavailableReason = `plate model not found at ${MODEL_PATH}`;
      return false;
    }

    try {
      await this.getSession();
      return true;
    } catch (error) {
      this.unavailableReason =
        `plate model failed to load: ${error instanceof Error ? error.message : 'unknown error'}`;
      return false;
    }
  }

  get reason(): string | null {
    return this.unavailableReason;
  }

  /**
   * Plates found in the given image, best confidence first.
   *
   * Returns an empty list rather than throwing when the model is unavailable, for the same
   * reason `available()` exists.
   */
  async detectPlates(imageBuffer: Buffer): Promise<PlateDetection[]> {
    if (!(await this.available())) return [];

    const session = await this.getSession();
    const { data, ratio, padX, padY, width, height } = await this.preprocess(imageBuffer);

    const tensor = new ort.Tensor('float32', data, [1, 3, MODEL_INPUT_SIZE, MODEL_INPUT_SIZE]);
    const outputs = await session.run({ [session.inputNames[0]]: tensor });
    const output = outputs[session.outputNames[0]];

    const flat = output.data as Float32Array;
    // First dimension is dynamic: it is however many boxes survived NMS, and is 0 when
    // nothing was found.
    const rows = output.dims[0] ?? 0;

    const detections: PlateDetection[] = [];

    for (let i = 0; i < rows; i += 1) {
      const base = i * ROW_STRIDE;
      const score = flat[base + COL_SCORE];
      if (score < SCORE_THRESHOLD) continue;

      // Undo the letterbox: remove the padding, then the scale. Done with the float
      // padding the resize actually used, not a rounded pixel count, because a half-pixel
      // error here is magnified by 1/ratio back into the original frame.
      const box: Box = [
        Math.max(0, (flat[base + COL_X1] - padX) / ratio),
        Math.max(0, (flat[base + COL_Y1] - padY) / ratio),
        Math.min(width, (flat[base + COL_X2] - padX) / ratio),
        Math.min(height, (flat[base + COL_Y2] - padY) / ratio),
      ];

      if (box[2] <= box[0] || box[3] <= box[1]) continue;

      detections.push({ box, confidence: score });
    }

    return detections.sort((a, b) => b.confidence - a.confidence);
  }

  private async getSession(): Promise<ort.InferenceSession> {
    if (!this.sessionPromise) {
      this.sessionPromise = ort.InferenceSession.create(MODEL_PATH);
    }
    return this.sessionPromise;
  }

  /**
   * Letterbox to 640x640, RGB, CHW, 0..1 float32 — the contract this export was traced
   * with. Enlarging is deliberately allowed: the input here is already a crop around one
   * vehicle, often much smaller than 640, and scaling it up is what puts enough pixels on
   * the plate for the detector to fire.
   */
  private async preprocess(imageBuffer: Buffer) {
    const image = sharp(imageBuffer);
    const metadata = await image.metadata();
    const width = metadata.width ?? MODEL_INPUT_SIZE;
    const height = metadata.height ?? MODEL_INPUT_SIZE;

    const ratio = Math.min(MODEL_INPUT_SIZE / width, MODEL_INPUT_SIZE / height);
    const resizedWidth = Math.max(1, Math.round(width * ratio));
    const resizedHeight = Math.max(1, Math.round(height * ratio));

    const padX = (MODEL_INPUT_SIZE - resizedWidth) / 2;
    const padY = (MODEL_INPUT_SIZE - resizedHeight) / 2;

    const { data: rawPixels } = await image
      .resize(resizedWidth, resizedHeight, { fit: 'fill' })
      .removeAlpha()
      .extend({
        top: Math.round(padY - 0.1),
        bottom: MODEL_INPUT_SIZE - resizedHeight - Math.round(padY - 0.1),
        left: Math.round(padX - 0.1),
        right: MODEL_INPUT_SIZE - resizedWidth - Math.round(padX - 0.1),
        background: LETTERBOX_COLOR,
      })
      .raw()
      .toBuffer({ resolveWithObject: true });

    const plane = MODEL_INPUT_SIZE * MODEL_INPUT_SIZE;
    const chwFloat = new Float32Array(3 * plane);
    for (let i = 0; i < plane; i += 1) {
      chwFloat[i] = rawPixels[i * 3] / 255;
      chwFloat[plane + i] = rawPixels[i * 3 + 1] / 255;
      chwFloat[plane * 2 + i] = rawPixels[i * 3 + 2] / 255;
    }

    return { data: chwFloat, ratio, padX, padY, width, height };
  }
}

export const plateDetectorService = new PlateDetectorService();

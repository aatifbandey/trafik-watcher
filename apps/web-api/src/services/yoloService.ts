import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as ort from 'onnxruntime-node';
import sharp from 'sharp';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MODEL_PATH = path.resolve(__dirname, '../../models/yolov8n.onnx');
const MODEL_INPUT_SIZE = 640;
const CONFIDENCE_THRESHOLD = 0.35;
const IOU_THRESHOLD = 0.45;
const LETTERBOX_COLOR = { r: 114, g: 114, b: 114 };

// Standard 80-class COCO label order, matching the class indices yolov8n was trained on.
const COCO_CLASSES = [
  'person', 'bicycle', 'car', 'motorcycle', 'airplane', 'bus', 'train', 'truck', 'boat',
  'traffic light', 'fire hydrant', 'stop sign', 'parking meter', 'bench', 'bird', 'cat',
  'dog', 'horse', 'sheep', 'cow', 'elephant', 'bear', 'zebra', 'giraffe', 'backpack',
  'umbrella', 'handbag', 'tie', 'suitcase', 'frisbee', 'skis', 'snowboard', 'sports ball',
  'kite', 'baseball bat', 'baseball glove', 'skateboard', 'surfboard', 'tennis racket',
  'bottle', 'wine glass', 'cup', 'fork', 'knife', 'spoon', 'bowl', 'banana', 'apple',
  'sandwich', 'orange', 'broccoli', 'carrot', 'hot dog', 'pizza', 'donut', 'cake', 'chair',
  'couch', 'potted plant', 'bed', 'dining table', 'toilet', 'tv', 'laptop', 'mouse',
  'remote', 'keyboard', 'cell phone', 'microwave', 'oven', 'toaster', 'sink', 'refrigerator',
  'book', 'clock', 'vase', 'scissors', 'teddy bear', 'hair drier', 'toothbrush',
];

export const PERSON_CLASS = 'person';
export const VEHICLE_CLASSES = new Set(['motorcycle', 'bicycle', 'car', 'bus', 'truck']);

type Box = [number, number, number, number];

type Detection = {
  className: string;
  confidence: number;
  box: Box;
};

export class YoloService {
  private sessionPromise: Promise<ort.InferenceSession> | null = null;

  async hasPersonAndVehicle(imageBuffer: Buffer): Promise<{ found: boolean; labels: string[] }> {
    const detections = await this.detectFrame(imageBuffer);
    const labels = Array.from(new Set(detections.map((detection) => detection.className)));
    const found = labels.includes(PERSON_CLASS) && labels.some((label) => VEHICLE_CLASSES.has(label));
    return { found, labels };
  }

  async detectFrame(imageBuffer: Buffer): Promise<Detection[]> {
    const session = await this.getSession();
    const { data, scale, padX, padY, originalWidth, originalHeight } = await this.preprocess(imageBuffer);

    const inputName = session.inputNames[0];
    const tensor = new ort.Tensor('float32', data, [1, 3, MODEL_INPUT_SIZE, MODEL_INPUT_SIZE]);
    const outputs = await session.run({ [inputName]: tensor });
    const output = outputs[session.outputNames[0]];

    return this.postprocess(output, scale, padX, padY, originalWidth, originalHeight);
  }

  private async getSession(): Promise<ort.InferenceSession> {
    if (!this.sessionPromise) {
      this.sessionPromise = ort.InferenceSession.create(MODEL_PATH);
    }
    return this.sessionPromise;
  }

  private async preprocess(imageBuffer: Buffer) {
    const image = sharp(imageBuffer);
    const metadata = await image.metadata();
    const originalWidth = metadata.width ?? MODEL_INPUT_SIZE;
    const originalHeight = metadata.height ?? MODEL_INPUT_SIZE;

    const scale = Math.min(MODEL_INPUT_SIZE / originalWidth, MODEL_INPUT_SIZE / originalHeight);
    const resizedWidth = Math.max(1, Math.round(originalWidth * scale));
    const resizedHeight = Math.max(1, Math.round(originalHeight * scale));
    const padX = Math.floor((MODEL_INPUT_SIZE - resizedWidth) / 2);
    const padY = Math.floor((MODEL_INPUT_SIZE - resizedHeight) / 2);

    const { data: rawPixels } = await image
      .resize(resizedWidth, resizedHeight, { fit: 'fill' })
      .removeAlpha()
      .extend({
        top: padY,
        bottom: MODEL_INPUT_SIZE - resizedHeight - padY,
        left: padX,
        right: MODEL_INPUT_SIZE - resizedWidth - padX,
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

    return { data: chwFloat, scale, padX, padY, originalWidth, originalHeight };
  }

  private postprocess(
    output: ort.Tensor,
    scale: number,
    padX: number,
    padY: number,
    originalWidth: number,
    originalHeight: number,
  ): Detection[] {
    const dims = output.dims;
    const numChannels = dims[1];
    const numAnchors = dims[2];
    const numClasses = numChannels - 4;
    const flat = output.data as Float32Array;

    const candidates: Detection[] = [];

    for (let i = 0; i < numAnchors; i += 1) {
      let bestClass = -1;
      let bestScore = 0;
      for (let c = 0; c < numClasses; c += 1) {
        const score = flat[(4 + c) * numAnchors + i];
        if (score > bestScore) {
          bestScore = score;
          bestClass = c;
        }
      }

      if (bestScore < CONFIDENCE_THRESHOLD) continue;

      const cx = flat[i];
      const cy = flat[numAnchors + i];
      const w = flat[2 * numAnchors + i];
      const h = flat[3 * numAnchors + i];

      const box: Box = [
        Math.max(0, (cx - w / 2 - padX) / scale),
        Math.max(0, (cy - h / 2 - padY) / scale),
        Math.min(originalWidth, (cx + w / 2 - padX) / scale),
        Math.min(originalHeight, (cy + h / 2 - padY) / scale),
      ];

      candidates.push({
        className: COCO_CLASSES[bestClass] ?? String(bestClass),
        confidence: bestScore,
        box,
      });
    }

    return this.nonMaxSuppression(candidates);
  }

  private nonMaxSuppression(detections: Detection[]): Detection[] {
    const remaining = [...detections].sort((a, b) => b.confidence - a.confidence);
    const kept: Detection[] = [];

    while (remaining.length > 0) {
      const current = remaining.shift();
      if (!current) break;
      kept.push(current);

      for (let i = remaining.length - 1; i >= 0; i -= 1) {
        if (remaining[i].className !== current.className) continue;
        if (this.iou(current.box, remaining[i].box) > IOU_THRESHOLD) {
          remaining.splice(i, 1);
        }
      }
    }

    return kept;
  }

  private iou(a: Box, b: Box): number {
    const interX1 = Math.max(a[0], b[0]);
    const interY1 = Math.max(a[1], b[1]);
    const interX2 = Math.min(a[2], b[2]);
    const interY2 = Math.min(a[3], b[3]);

    const interArea = Math.max(0, interX2 - interX1) * Math.max(0, interY2 - interY1);
    const areaA = Math.max(0, a[2] - a[0]) * Math.max(0, a[3] - a[1]);
    const areaB = Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);
    const union = areaA + areaB - interArea;

    return union > 0 ? interArea / union : 0;
  }
}

export const yoloService = new YoloService();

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

/**
 * The only vehicles an overloading rule can be about. Deliberately narrower than
 * VEHICLE_CLASSES: three people in a car is not a violation, and counting them as one
 * would make the rule nonsense.
 */
export const TWO_WHEELER_CLASSES = new Set(['motorcycle', 'bicycle']);

/**
 * How much of a person's box must fall inside a two-wheeler's box to call them a rider.
 *
 * A rider straddles the machine, so typically only their lower half overlaps it — hence a
 * fraction well below half. The threshold is deliberately lenient because this count is
 * reported as a cross-check rather than used to decide a violation; the vision model makes
 * that call, since it can distinguish a third rider from a pedestrian standing behind.
 */
const RIDER_OVERLAP_THRESHOLD = 0.15;

/** `[x1, y1, x2, y2]` in the original image's pixel coordinates. */
export type Box = [number, number, number, number];

export type FrameInspection = {
  /** Distinct class labels present in the frame. */
  labels: string[];
  /** A person and some vehicle were both found — the gate for asking about a helmet. */
  riderFound: boolean;
  /**
   * The most people found sharing a single two-wheeler in this frame.
   *
   * Per-vehicle rather than a frame total: two bikes each carrying one rider is not an
   * overloaded bike, and summing them would report it as one.
   */
  peopleOnTwoWheeler: number;
  /**
   * The vehicle and its riders as one box, or null when no vehicle was found.
   *
   * This is what makes a crop possible: it marks the only part of the frame the vision
   * model has any reason to look at. Everything outside it is road, sky and bystanders,
   * which cost the same per pixel as the plate does.
   */
  subjectBox: Box | null;
  /**
   * The same chosen vehicle *without* its riders unioned in, or null when no vehicle was
   * found.
   *
   * Kept separately because the two boxes answer different questions. `subjectBox` has to
   * include the rider — that is what the helmet call is about. A plate is bolted to the
   * machine, and a rider is roughly twice the height of the bike, so unioning them doubles
   * the crop height and halves the resolution the plate gets for nothing. The plate stage
   * localises inside this tighter box instead.
   */
  vehicleBox: Box | null;
  /**
   * Every vehicle in the frame, not only the one chosen as the subject.
   *
   * Added because discarding the others was hiding the single worst failure this system
   * has produced: a car parked behind a scooter had its registration reported as the
   * scooter's. With only the winner kept, that could not even be described — there was no
   * record that a second vehicle had been in shot at all.
   *
   * On a real road there is nearly always more than one vehicle, so "which one is this
   * report about" is a question with genuine ambiguity. Keeping the alternatives lets a
   * human resolve it instead of forcing the pipeline to guess silently.
   */
  vehicles: VehicleDetection[];
};

/** One vehicle in one frame, with the riders found on it. */
export type VehicleDetection = {
  box: Box;
  className: string;
  confidence: number;
  /** Whether a helmet rule could apply to it at all. */
  twoWheeler: boolean;
  /** People overlapping it enough to be riding it. */
  riders: number;
  /** True for the vehicle this frame's subject box was built from. */
  isSubject: boolean;
};

type Detection = {
  className: string;
  confidence: number;
  box: Box;
};

export class YoloService {
  private sessionPromise: Promise<ort.InferenceSession> | null = null;

  async hasPersonAndVehicle(imageBuffer: Buffer): Promise<{ found: boolean; labels: string[] }> {
    const { labels, riderFound } = await this.inspectFrame(imageBuffer);
    return { found: riderFound, labels };
  }

  /**
   * One detection pass, answering both questions the analysis needs: whether there is a
   * rider at all, and how many people share a two-wheeler.
   *
   * Both come from the same forward pass. Running detection twice would double the
   * expensive part of the request for no new information.
   */
  async inspectFrame(imageBuffer: Buffer): Promise<FrameInspection> {
    const detections = await this.detectFrame(imageBuffer);
    const labels = Array.from(new Set(detections.map((detection) => detection.className)));
    const riderFound =
      labels.includes(PERSON_CLASS) && labels.some((label) => VEHICLE_CLASSES.has(label));

    const people = detections.filter((detection) => detection.className === PERSON_CLASS);
    const twoWheelers = detections.filter((detection) =>
      TWO_WHEELER_CLASSES.has(detection.className),
    );

    let peopleOnTwoWheeler = 0;
    for (const vehicle of twoWheelers) {
      const riders = people.filter(
        (person) => this.overlapFraction(person.box, vehicle.box) >= RIDER_OVERLAP_THRESHOLD,
      ).length;
      peopleOnTwoWheeler = Math.max(peopleOnTwoWheeler, riders);
    }

    const vehicles = detections.filter((detection) => VEHICLE_CLASSES.has(detection.className));
    const subject = this.pickSubject(vehicles, people);

    return {
      labels,
      riderFound,
      peopleOnTwoWheeler,
      subjectBox: subject?.box ?? null,
      vehicleBox: subject?.vehicleBox ?? null,
      vehicles: vehicles.map((vehicle) => ({
        box: vehicle.box,
        className: vehicle.className,
        confidence: vehicle.confidence,
        twoWheeler: TWO_WHEELER_CLASSES.has(vehicle.className),
        riders: people.filter(
          (person) => this.overlapFraction(person.box, vehicle.box) >= RIDER_OVERLAP_THRESHOLD,
        ).length,
        // Compared by box identity, not by value: `pickSubject` returns the same object
        // reference it was given, and two vehicles of the same class can share a box value
        // after rounding.
        isSubject: subject?.vehicleBox === vehicle.box,
      })),
    };
  }

  /**
   * The one vehicle worth cropping to, expanded to include whoever is riding it.
   *
   * Frames can hold several vehicles, and a crop can only be about one. Preference order is
   * two-wheeler first (that is what both rules are about), then the one carrying the most
   * riders, then the largest — largest last because the nearest vehicle is often a passing
   * car that has nothing to do with the clip.
   *
   * Riders are unioned into `box` because a crop to the machine alone would cut off the very
   * thing the helmet question is about. `vehicleBox` keeps the un-unioned box for the plate
   * stage, which wants the opposite trade-off.
   */
  private pickSubject(
    vehicles: Detection[],
    people: Detection[],
  ): { box: Box; vehicleBox: Box } | null {
    let best: {
      box: Box;
      vehicleBox: Box;
      riders: number;
      twoWheeler: boolean;
      area: number;
    } | null = null;

    for (const vehicle of vehicles) {
      const riders = people.filter(
        (person) => this.overlapFraction(person.box, vehicle.box) >= RIDER_OVERLAP_THRESHOLD,
      );

      let box = vehicle.box;
      for (const rider of riders) {
        box = this.unionBox(box, rider.box);
      }

      const candidate = {
        box,
        vehicleBox: vehicle.box,
        riders: riders.length,
        twoWheeler: TWO_WHEELER_CLASSES.has(vehicle.className),
        area: this.boxArea(vehicle.box),
      };

      if (
        !best
        || (candidate.twoWheeler !== best.twoWheeler ? candidate.twoWheeler
          : candidate.riders !== best.riders ? candidate.riders > best.riders
            : candidate.area > best.area)
      ) {
        best = candidate;
      }
    }

    return best ? { box: best.box, vehicleBox: best.vehicleBox } : null;
  }

  private unionBox(a: Box, b: Box): Box {
    return [
      Math.min(a[0], b[0]),
      Math.min(a[1], b[1]),
      Math.max(a[2], b[2]),
      Math.max(a[3], b[3]),
    ];
  }

  private boxArea(box: Box): number {
    return Math.max(0, box[2] - box[0]) * Math.max(0, box[3] - box[1]);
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

  /**
   * How much of `inner` lies inside `outer`, as a fraction of `inner`'s own area.
   *
   * Not IoU, which is the wrong measure here. A rider's box is tall and a motorcycle's is
   * short and wide, so the union is dominated by the rider even when they are plainly
   * astride it — IoU would read low for an obvious rider. Asking what share of the person
   * falls on the vehicle is the question actually being asked.
   */
  private overlapFraction(inner: Box, outer: Box): number {
    const interX1 = Math.max(inner[0], outer[0]);
    const interY1 = Math.max(inner[1], outer[1]);
    const interX2 = Math.min(inner[2], outer[2]);
    const interY2 = Math.min(inner[3], outer[3]);

    const interArea = Math.max(0, interX2 - interX1) * Math.max(0, interY2 - interY1);
    const innerArea = Math.max(0, inner[2] - inner[0]) * Math.max(0, inner[3] - inner[1]);

    return innerArea > 0 ? interArea / innerArea : 0;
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

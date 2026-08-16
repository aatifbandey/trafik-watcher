import { randomUUID, timingSafeEqual } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from 'dotenv';
import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { VisionService } from './services/visionService.js';
import { FrameExtractorService } from './services/frameExtractorService.js';
import { PERSON_CLASS, yoloService } from './services/yoloService.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// .env lives at the monorepo root, not in this package's directory, so it must be
// resolved explicitly — dotenv's default lookup uses process.cwd(), which pnpm sets
// to apps/web-api when running `pnpm --filter web-api start`.
config({ path: path.resolve(__dirname, '../../../.env') });

const MAX_UPLOAD_BYTES = 2 * 1024 * 1024;
const FRAME_SAMPLE_COUNT = 5;
const API_KEY = process.env.API_KEY ?? '';

const app = new Hono();
const visionService = new VisionService();
const frameExtractorService = new FrameExtractorService();

function isValidApiKey(provided: string | undefined): boolean {
  if (!API_KEY || !provided) return false;
  const expected = Buffer.from(API_KEY);
  const actual = Buffer.from(provided);
  if (expected.length !== actual.length) return false;
  return timingSafeEqual(expected, actual);
}

async function processVideoUpload(upload: File) {
  const bytes = Buffer.from(await upload.arrayBuffer());

  const metadata = {
    fileName: upload.name,
    type: upload.type || 'application/octet-stream',
    sizeBytes: bytes.length,
    sizeKb: Math.round((bytes.length / 1024) * 100) / 100,
    fileExtension: upload.name.split('.').pop() ?? 'unknown',
  };

  const tempVideoPath = path.join(os.tmpdir(), `trafik-watcher-${randomUUID()}.${metadata.fileExtension}`);
  await fs.writeFile(tempVideoPath, bytes);

  try {
    const frames = await frameExtractorService.extractFrames(tempVideoPath, FRAME_SAMPLE_COUNT);

    const detectedLabels = new Set<string>();
    let riderVehicleDetected = false;

    for (const frame of frames) {
      const { found, labels } = await yoloService.hasPersonAndVehicle(frame);
      labels.forEach((label) => detectedLabels.add(label));
      if (found) {
        riderVehicleDetected = true;
        break;
      }
    }

    const yoloDebug = {
      framesSampled: frames.length,
      detectedLabels: Array.from(detectedLabels),
      riderVehicleDetected,
    };

    if (!riderVehicleDetected) {
      return {
        metadata,
        contentAnalysis: {
          human: detectedLabels.has(PERSON_CLASS),
          ridingVehicle: false,
          helmet: false,
          violation: false,
          confidence: 0,
          analysis: 'Local YOLO detection found no rider-on-vehicle in the sampled frames; vision model was not called.',
          debug: { yolo: yoloDebug },
        },
      };
    }

    const visionResult = await visionService.inspectFrames(frames);

    return {
      metadata,
      contentAnalysis: {
        // YOLO already confirmed a rider-on-vehicle to get here, regardless of what the
        // (possibly unconfigured) vision model reports back for these two fields.
        human: true,
        ridingVehicle: true,
        helmet: visionResult.helmet ?? false,
        violation: visionResult.violation ?? false,
        confidence: visionResult.confidence ?? 0,
        analysis: visionResult.analysis ?? 'Vision API inspection complete.',
        debug: { ...visionResult.debug, yolo: yoloDebug },
      },
    };
  } finally {
    await fs.rm(tempVideoPath, { force: true });
  }
}

app.get('/health', (ctx) => ctx.json({ status: 'ok' }));

app.post('/video-process/', async (ctx) => {
  if (!API_KEY) {
    return ctx.json({ message: 'Server is not configured with an API key.' }, 500);
  }

  if (!isValidApiKey(ctx.req.header('x-api-key'))) {
    return ctx.json({ message: 'Unauthorized.' }, 401);
  }

  const contentType = ctx.req.header('content-type') ?? '';

  if (!contentType.includes('multipart/form-data')) {
    return ctx.json(
      { message: 'Expected a multipart/form-data payload with a file field.' },
      415,
    );
  }

  const body = await ctx.req.parseBody();
  const upload = body.file;

  if (!upload || !(upload instanceof File)) {
    return ctx.json({ message: 'Missing file payload.' }, 400);
  }

  if (upload.size <= 0) {
    return ctx.json({ message: 'Uploaded file is empty.' }, 400);
  }

  if (upload.size > MAX_UPLOAD_BYTES) {
    return ctx.json({ message: 'File is larger than the 2 MB upload limit.' }, 413);
  }

  const result = await processVideoUpload(upload);

  console.log('received file:', {
    name: upload.name,
    type: upload.type,
    size: upload.size,
  });

  return ctx.json({
    message: 'Video processing started',
    metadata: result.metadata,
    human: result.contentAnalysis.human,
    ridingVehicle: result.contentAnalysis.ridingVehicle,
    helmet: result.contentAnalysis.helmet,
    violation: result.contentAnalysis.violation,
    confidence: result.contentAnalysis.confidence,
    analysis: result.contentAnalysis.analysis,
    debug: result.contentAnalysis.debug,
  });
});

const port = Number(process.env.PORT) || 3000;

serve({
  fetch: app.fetch,
  port,
}, (info) => {
  console.log(`Hono API listening on http://localhost:${info.port}`);
});

export default app;

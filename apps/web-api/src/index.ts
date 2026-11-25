// MUST be first: loads .env as an import side effect, before any module below is
// evaluated. Imported modules read process.env while initialising, which happens before
// this file's body runs — see src/env.ts.
import './env.js';

import { randomUUID, timingSafeEqual } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono, type Context } from 'hono';
import { serve } from '@hono/node-server';
import { analyzeFrames, type ContentAnalysis } from './services/analysisService.js';
import { FrameExtractorService } from './services/frameExtractorService.js';

const MAX_UPLOAD_BYTES = 2 * 1024 * 1024;
const FRAME_SAMPLE_COUNT = 5;

// The mobile app extracts frames on-device and posts them directly, so these caps
// cover a handful of phone-camera JPEGs rather than a whole video file.
const MAX_FRAMES = 12;
const MAX_FRAME_BYTES = 2 * 1024 * 1024;
const MAX_FRAMES_TOTAL_BYTES = 12 * 1024 * 1024;

const API_KEY = process.env.API_KEY ?? '';

const app = new Hono();
const frameExtractorService = new FrameExtractorService();

function isValidApiKey(provided: string | undefined): boolean {
  if (!API_KEY || !provided) return false;
  const expected = Buffer.from(API_KEY);
  const actual = Buffer.from(provided);
  if (expected.length !== actual.length) return false;
  return timingSafeEqual(expected, actual);
}

/**
 * Returns a JSON error response when the request should not be processed, or null when
 * it passes. Both ingest routes share the same key check and content-type requirement.
 */
function rejectRequest(ctx: Context) {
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

  return null;
}

function analysisResponse(analysis: ContentAnalysis, extra: Record<string, unknown>) {
  return {
    message: 'Video processing complete',
    human: analysis.human,
    ridingVehicle: analysis.ridingVehicle,
    helmet: analysis.helmet,
    violation: analysis.violation,
    helmetChecked: analysis.helmetChecked,
    personCount: analysis.personCount,
    maxRiders: analysis.maxRiders,
    overloaded: analysis.overloaded,
    plate: analysis.plate,
    plateDiscarded: analysis.plateDiscarded,
    violationReasons: analysis.violationReasons,
    confidence: analysis.confidence,
    analysis: analysis.analysis,
    debug: analysis.debug,
    ...extra,
  };
}

// One line per request. Without this there is no way to tell a client that never reached
// the server from one that reached it and was rejected — the two look identical from a
// phone, which only sees "request failed".
app.use('*', async (ctx, next) => {
  const startedAt = Date.now();
  await next();
  console.log(
    `${ctx.req.method} ${ctx.req.path} -> ${ctx.res.status} (${Date.now() - startedAt}ms)`,
  );
});

app.get('/health', (ctx) => ctx.json({ status: 'ok' }));

/**
 * Frames-first ingest: the phone records a clip, pulls evenly spaced JPEGs out of it
 * locally, and uploads only those. Skips ffmpeg entirely and keeps the upload to a few
 * hundred kilobytes instead of tens of megabytes.
 */
app.post('/frames', async (ctx) => {
  const rejection = rejectRequest(ctx);
  if (rejection) return rejection;

  // `all: true` makes Hono collect repeated field names into an array; without it only
  // the last `frames` part would survive.
  const body = await ctx.req.parseBody({ all: true });
  const raw = body['frames'] ?? body['frames[]'];
  const candidates = (Array.isArray(raw) ? raw : [raw]).filter(
    (entry): entry is File => entry instanceof File,
  );

  if (candidates.length === 0) {
    return ctx.json({ message: 'Missing frames payload. Send one or more files in a "frames" field.' }, 400);
  }

  if (candidates.length > MAX_FRAMES) {
    return ctx.json({ message: `Too many frames. The limit is ${MAX_FRAMES} per request.` }, 413);
  }

  const totalBytes = candidates.reduce((sum, frame) => sum + frame.size, 0);

  if (candidates.some((frame) => frame.size <= 0)) {
    return ctx.json({ message: 'One or more frames are empty.' }, 400);
  }

  if (candidates.some((frame) => frame.size > MAX_FRAME_BYTES)) {
    return ctx.json({ message: 'A frame is larger than the 2 MB per-frame limit.' }, 413);
  }

  if (totalBytes > MAX_FRAMES_TOTAL_BYTES) {
    return ctx.json({ message: 'Frames exceed the 12 MB combined upload limit.' }, 413);
  }

  const frames = await Promise.all(
    candidates.map(async (frame) => Buffer.from(await frame.arrayBuffer())),
  );

  // Optional client context (capture time, coordinates, clip duration). Echoed back in
  // debug so a bad client payload can never fail the whole analysis.
  let clientMeta: unknown = null;
  const metaField = body['meta'];
  if (typeof metaField === 'string') {
    try {
      clientMeta = JSON.parse(metaField);
    } catch {
      clientMeta = { parseError: 'meta was not valid JSON', raw: metaField.slice(0, 200) };
    }
  }

  try {
    const analysis = await analyzeFrames(frames);

    return ctx.json(
      analysisResponse(analysis, {
        source: 'device-frames',
        frameCount: frames.length,
        totalBytes,
        clientMeta,
      }),
    );
  } catch (error) {
    console.error('frame analysis failed:', error);
    return ctx.json(
      { message: `Frame analysis failed: ${error instanceof Error ? error.message : 'unknown error'}` },
      500,
    );
  }
});

/**
 * Whole-video ingest, kept for clients that cannot extract frames themselves. The server
 * does the ffmpeg sampling instead, which is why the size cap here is much tighter.
 */
app.post('/video-process/', async (ctx) => {
  const rejection = rejectRequest(ctx);
  if (rejection) return rejection;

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

  const bytes = Buffer.from(await upload.arrayBuffer());
  const fileExtension = upload.name.split('.').pop() ?? 'unknown';

  const metadata = {
    fileName: upload.name,
    type: upload.type || 'application/octet-stream',
    sizeBytes: bytes.length,
    sizeKb: Math.round((bytes.length / 1024) * 100) / 100,
    fileExtension,
  };

  const tempVideoPath = path.join(os.tmpdir(), `trafik-watcher-${randomUUID()}.${fileExtension}`);
  await fs.writeFile(tempVideoPath, bytes);

  try {
    const frames = await frameExtractorService.extractFrames(tempVideoPath, FRAME_SAMPLE_COUNT);
    const analysis = await analyzeFrames(frames);

    return ctx.json(analysisResponse(analysis, { source: 'server-video', metadata }));
  } catch (error) {
    console.error('video analysis failed:', error);
    return ctx.json(
      { message: `Video analysis failed: ${error instanceof Error ? error.message : 'unknown error'}` },
      500,
    );
  } finally {
    await fs.rm(tempVideoPath, { force: true });
  }
});

const port = Number(process.env.PORT) || 3000;

serve({
  fetch: app.fetch,
  // Bind to all interfaces so a phone on the same Wi-Fi can reach the dev server; the
  // default loopback-only bind is unreachable from a real device.
  hostname: '0.0.0.0',
  port,
}, (info) => {
  console.log(`Hono API listening on http://localhost:${info.port}`);
});

export default app;

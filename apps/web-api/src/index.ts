// MUST be first: loads .env as an import side effect, before any module below is
// evaluated. Imported modules read process.env while initialising, which happens before
// this file's body runs — see src/env.ts.
import './env.js';

import { randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono, type Context } from 'hono';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { databaseConfigured } from './db/pool.js';
import {
  clampLimit,
  getViolationCounts,
  getViolationDebug,
  listViolations,
  recordViolation,
} from './db/violationsRepository.js';
import { analyzeFrames, type ContentAnalysis } from './services/analysisService.js';
import { FrameExtractorService } from './services/frameExtractorService.js';

const MAX_UPLOAD_BYTES = 2 * 1024 * 1024;
const FRAME_SAMPLE_COUNT = 5;

// The mobile app extracts frames on-device and posts them directly, so these caps
// cover a handful of phone-camera JPEGs rather than a whole video file.
//
// Raised from 2 MB / 12 MB when the client went from 720p capture to the highest tier the
// device offers. At 720x1280 a frame was a few hundred kilobytes; at 4K it is several
// megabytes, and the old per-frame cap would have rejected every upload with a 413 —
// turning a resolution improvement into a total outage.
//
// The ceiling on the total is Cloud Run's own request body limit, which is 32 MiB. 24 MB
// leaves room for the multipart overhead and the `meta` part without going near it. Eight
// frames is what a 30s clip samples, so this allows about 3 MB per frame at the worst case.
const MAX_FRAMES = 12;
const MAX_FRAME_BYTES = 8 * 1024 * 1024;
const MAX_FRAMES_TOTAL_BYTES = 24 * 1024 * 1024;

const API_KEY = process.env.API_KEY ?? '';

/**
 * Separate key for the read routes, typed into the dashboard by a person.
 *
 * It exists because `API_KEY` is not a secret in any useful sense: it is inlined into the
 * mobile bundle at build time, so anyone who unpacks the app has it. That is a tolerable
 * risk for an ingest route — the worst case is junk reports — but the read routes return
 * plate numbers, times and locations for identifiable vehicles. Guarding those with the
 * key that ships in every install would mean publishing them.
 *
 * So the dashboard gets its own, and the point is that it is never shipped: it is not in
 * the dashboard bundle, it is typed in at runtime. `API_KEY` is still accepted on the read
 * routes, because curl against your own server is how you debug it, but the two can be
 * rotated independently.
 *
 * Unset means the read routes accept only `API_KEY` — fine locally, not fine deployed.
 */
const DASHBOARD_KEY = process.env.DASHBOARD_KEY ?? '';

const app = new Hono();
const frameExtractorService = new FrameExtractorService();

/**
 * Constant-time comparison against one configured key.
 *
 * The length check short-circuits before `timingSafeEqual`, which throws on mismatched
 * lengths rather than returning false. That does leak the key's length through timing,
 * which is not worth the complexity of padding to hide.
 */
function matchesKey(expected: string, provided: string | undefined): boolean {
  if (!expected || !provided) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(provided);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function isValidApiKey(provided: string | undefined): boolean {
  return matchesKey(API_KEY, provided);
}

/**
 * Read access: either key opens it.
 *
 * Both branches are evaluated rather than short-circuited on the first match, so the work
 * done does not reveal which key was tried.
 */
function isValidReadKey(provided: string | undefined): boolean {
  const viaDashboard = matchesKey(DASHBOARD_KEY, provided);
  const viaApi = matchesKey(API_KEY, provided);
  return viaDashboard || viaApi;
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

/**
 * Store the analysis, and never let storing it break the response.
 *
 * The try/catch is belt-and-braces over `tryQuery`, which already swallows its own
 * failures: by the time this runs, the request has spent real money and up to ninety
 * seconds of vision-model time, and the client is holding a result it cannot get back. A
 * dropped row is recoverable from the logs; a 500 here throws the work away.
 *
 * Awaited rather than fired and forgotten, because on Cloud Run the CPU is throttled the
 * moment a response is returned — a pending insert would simply stop mid-flight.
 */
async function persistAnalysis(
  analysis: ContentAnalysis,
  clientMeta: unknown,
  frameCount: number,
): Promise<string | null> {
  if (!databaseConfigured()) return null;

  try {
    const id = await recordViolation({ analysis, clientMeta, frameCount });
    if (id) {
      console.log(`db: stored ${id} violation=${analysis.violation} plate=${analysis.plate ?? 'none'}`);
    }
    return id;
  } catch (error) {
    console.error(
      `db: failed to store report: ${error instanceof Error ? error.message : 'unknown error'}`,
    );
    return null;
  }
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
    plateUnverified: analysis.plateUnverified,
    plateSource: analysis.plateSource,
    plateFrameIndex: analysis.plateFrameIndex,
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

/**
 * Key check without the multipart requirement, for the read routes.
 *
 * `rejectRequest` insists on a multipart body because both ingest routes take file
 * uploads; a GET has no body at all, so it needs the authentication half on its own rather
 * than a relaxed version of the whole thing.
 */
function rejectRead(ctx: Context) {
  if (!API_KEY && !DASHBOARD_KEY) {
    return ctx.json({ message: 'Server is not configured with an API key.' }, 500);
  }
  if (!isValidReadKey(ctx.req.header('x-api-key'))) {
    return ctx.json({ message: 'Unauthorized.' }, 401);
  }
  return null;
}

/** 503 when there is no database, so "empty" and "not wired up" cannot be confused. */
function rejectWithoutDatabase(ctx: Context) {
  if (databaseConfigured()) return null;
  return ctx.json(
    { message: 'No database is configured. Set DATABASE_URL and run db:migrate.' },
    503,
  );
}

app.get('/health', (ctx) =>
  ctx.json({
    status: 'ok',
    // Whether storage is wired up, not whether it is reachable — this route must stay
    // cheap enough to serve as a container health check, and opening a connection on
    // every probe would both cost latency and keep a scale-to-zero database awake.
    database: databaseConfigured() ? 'configured' : 'not-configured',
  }),
);

/**
 * Counters only, no rows.
 *
 * Separate from the list so a refresh can ask "is there anything new?" for the price of one
 * aggregate query: an unchanged `latestId` means the rows already on screen are current and
 * the list does not need fetching at all.
 */
app.get('/api/violations/counts', async (ctx) => {
  const rejection = rejectRead(ctx) ?? rejectWithoutDatabase(ctx);
  if (rejection) return rejection;

  const counts = await getViolationCounts();
  if (!counts) {
    return ctx.json({ message: 'Could not read counts; see server logs.' }, 502);
  }
  return ctx.json(counts);
});

/** Newest first, `debug` excluded. Paginate with `?before=<id>` from the last row seen. */
app.get('/api/violations', async (ctx) => {
  const rejection = rejectRead(ctx) ?? rejectWithoutDatabase(ctx);
  if (rejection) return rejection;

  const limit = clampLimit(Number(ctx.req.query('limit')) || undefined);
  const before = ctx.req.query('before') ?? null;
  // Defaults to violations only, since that is what a dashboard shows. `?all=1` includes
  // the clean clips, which is how the plate diagnostics get looked at.
  const onlyViolations = ctx.req.query('all') !== '1';

  const rows = await listViolations({ limit, before, onlyViolations });

  return ctx.json({
    violations: rows,
    limit,
    // The cursor for the next page, or null once a short page proves there are no more.
    // Derived here rather than left to the client, which would otherwise have to know that
    // ids are the sort key.
    nextBefore: rows.length === limit ? rows[rows.length - 1].id : null,
  });
});

/** The full diagnostics blob for one row, fetched on demand rather than in the list. */
app.get('/api/violations/:id/debug', async (ctx) => {
  const rejection = rejectRead(ctx) ?? rejectWithoutDatabase(ctx);
  if (rejection) return rejection;

  const result = await getViolationDebug(ctx.req.param('id'));
  if (!result) {
    return ctx.json({ message: 'Could not read that violation; see server logs.' }, 502);
  }
  if (!result.found) {
    return ctx.json({ message: 'No such violation.' }, 404);
  }
  return ctx.json({ debug: result.debug });
});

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
    return ctx.json({ message: `A frame is larger than the ${Math.round(MAX_FRAME_BYTES / 1024 / 1024)} MB per-frame limit.` }, 413);
  }

  if (totalBytes > MAX_FRAMES_TOTAL_BYTES) {
    return ctx.json({ message: `Frames exceed the ${Math.round(MAX_FRAMES_TOTAL_BYTES / 1024 / 1024)} MB combined upload limit.` }, 413);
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
    const violationId = await persistAnalysis(analysis, clientMeta, frames.length);

    return ctx.json(
      analysisResponse(analysis, {
        source: 'device-frames',
        frameCount: frames.length,
        totalBytes,
        clientMeta,
        // Null when storage is unconfigured or the write failed. Returned so a client can
        // tell a stored report from one that exists only in this response.
        violationId,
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
    // No client meta on this route — it takes a bare video upload, so there is no capture
    // time or location to record. Those columns stay null for these rows.
    const violationId = await persistAnalysis(analysis, null, frames.length);

    return ctx.json(
      analysisResponse(analysis, { source: 'server-video', metadata, violationId }),
    );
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

/**
 * Serve the built dashboard, when there is one.
 *
 * Same origin as the API on purpose. The alternative — hosting the dashboard separately —
 * would mean configuring CORS and sending the dashboard key across origins, for the
 * benefit of a second deploy to keep in sync. One origin means neither.
 *
 * Registered only if the build exists, so an API with no dashboard built is unaffected
 * rather than answering a route with nothing behind it. The dashboard's own dev server
 * proxies `/api` here instead, so this path is not used while developing.
 */
const dashboardDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../web-dashboard/dist',
);

if (existsSync(path.join(dashboardDir, 'index.html'))) {
  // serveStatic resolves `root` against the process's cwd, and cwd differs between `pnpm
  // --filter` locally and the container. Deriving the relative path here means the absolute
  // location above stays the source of truth either way.
  const root = path.relative(process.cwd(), dashboardDir);

  app.get('/dashboard', (ctx) => ctx.redirect('/dashboard/'));
  app.use(
    '/dashboard/*',
    serveStatic({
      root,
      rewriteRequestPath: (requestPath) => requestPath.replace(/^\/dashboard/, '') || '/',
    }),
  );

  console.log(`Serving dashboard from ${dashboardDir} at /dashboard/`);
} else {
  console.log('No dashboard build found; /dashboard is not served. Build apps/web-dashboard to enable it.');
}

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

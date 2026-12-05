// Aliased because it shadows the global File, and the two are not interchangeable here:
// this one is a handle to a path on disk that the fetch implementation can read.
import { File as FsFile } from 'expo-file-system';
import type { ExtractedFrame } from '../lib/frames';

/** Mirrors the JSON returned by the API's `/frames` route. */
export type ViolationReport = {
  message: string;
  human: boolean;
  ridingVehicle: boolean;
  helmet: boolean;
  violation: boolean;
  /**
   * False means `helmet` and `violation` are defaults rather than findings — the vision
   * model was never consulted or never answered. Rendering that as "no violation" would
   * tell the user the road was clean when nothing was actually checked.
   */
  helmetChecked: boolean;
  /**
   * People counted on one two-wheeler, or null when nothing counted them. Null is not
   * zero — render it as unknown, never as "nobody on the bike".
   */
  personCount: number | null;
  /** The rider limit the server judged this clip against. */
  maxRiders: number;
  overloaded: boolean;
  /**
   * The vehicle's licence plate, or null when it was not legible. Never a partial read —
   * the server throws away anything it is not sure of, so this is safe to display as-is,
   * and null must render as "not readable" rather than as a blank plate.
   */
  plate: string | null;
  /**
   * True when a plate was offered by the model but the server refused it as unreliable, as
   * opposed to no plate being visible at all. The rejected text is deliberately not sent.
   */
  plateDiscarded: boolean;
  /**
   * A plate one model read that no second read confirmed.
   *
   * NOT the vehicle's plate, and must never be rendered as if it were. It is a lead to
   * check against the footage by hand — one model reading one image gets a character wrong
   * often enough to name somebody else's vehicle, which is why it is kept out of `plate`.
   * Shown only with an explicit "unverified" label.
   */
  plateUnverified?: string | null;
  /** Which rules were broken: 'no-helmet', 'overloaded'. Both can appear at once. */
  violationReasons: string[];
  confidence: number;
  analysis: string;
  source?: string;
  frameCount?: number;
  totalBytes?: number;
  debug?: unknown;
};

export type ReportMeta = {
  capturedAt: string;
  durationMs: number;
  frameTimesMs: number[];
  /**
   * Camera zoom the clip was shot at, 0..1 as a fraction of the device maximum. Echoed
   * into the server's debug output because digital zoom crops the frame, so it is the
   * first thing to check when a plate came back unreadable.
   */
  zoom: number;
  /**
   * The lens the clip was shot on, when auto-zoom was able to choose one (iOS only).
   *
   * Distinct from `zoom` because the two are not interchangeable: a telephoto lens
   * resolves detail that digital zoom can only enlarge. Without this, a report shot at
   * `zoom: 0` on the telephoto is indistinguishable from one shot wide with no zoom at
   * all, which is the difference between a readable plate and an unreadable one.
   */
  lens?: string;
};

// EXPO_PUBLIC_* values are inlined into the JS bundle at build time, which means anything
// put here is readable by anyone who unpacks the app. That is acceptable for a shared dev
// key against a dev server; before shipping, move to per-device tokens issued by the API
// so a leaked bundle cannot be replayed. See README.
const API_URL = process.env.EXPO_PUBLIC_API_URL ?? '';
const API_KEY = process.env.EXPO_PUBLIC_API_KEY ?? '';

// Deliberately longer than the server's own vision-model timeout (VISION_TIMEOUT_MS,
// default 180s). If this fired first, the user would get a generic "took too long"
// instead of the server's specific explanation of what actually stalled.
const REQUEST_TIMEOUT_MS = 210_000;

export class ApiConfigError extends Error {}

export function getApiUrl(): string {
  return API_URL;
}

function baseUrl(): string {
  return API_URL.replace(/\/$/, '');
}

/**
 * Cheap GET against /health, used only to explain a failed upload.
 *
 * A rejected fetch does not say why it failed: an unreachable host and an unreadable
 * local file both surface as the same opaque "Network request failed". Asking for /health
 * afterwards separates the two, so the message the user sees names the real problem.
 */
async function canReachApi(): Promise<boolean> {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    try {
      const response = await fetch(`${baseUrl()}/health`, { signal: controller.signal });
      return response.ok;
    } finally {
      clearTimeout(timeout);
    }
  } catch {
    return false;
  }
}

/**
 * Uploads device-extracted frames to the violation detector.
 *
 * Frames are appended as `expo-file-system` `File` handles, NOT as the old React Native
 * `{ uri, name, type }` shape. Expo SDK 58's global fetch is the standards-compliant
 * "winter" implementation, which accepts only a string, a real Blob, or an object exposing
 * `bytes()` — anything else fails with "Unsupported FormDataPart implementation". A `File`
 * satisfies the third case and carries its own `name` and `type`, so the multipart
 * filename and content-type headers come out right without being set by hand.
 */
export async function submitFrames(
  frames: ExtractedFrame[],
  meta: ReportMeta,
): Promise<ViolationReport> {
  if (!API_URL) {
    throw new ApiConfigError(
      'EXPO_PUBLIC_API_URL is not set. Copy .env.example to .env in apps/mobile and restart the dev server.',
    );
  }

  const form = new FormData();

  frames.forEach((frame) => {
    form.append('frames', new FsFile(frame.uri) as unknown as Blob);
  });

  form.append('meta', JSON.stringify(meta));

  // A 30s clip runs through YOLO and then a 72B vision model server-side, so the request
  // can legitimately take a while. Abort rather than hang the UI forever.
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  let response: Response;
  try {
    response = await fetch(`${baseUrl()}/frames`, {
      method: 'POST',
      // Content-Type is deliberately omitted: fetch must set it itself so the multipart
      // boundary matches the body it generates.
      headers: { 'x-api-key': API_KEY },
      body: form,
      signal: controller.signal,
    });
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      throw new Error('The server took too long to respond. Check that the API is running and try again.');
    }

    const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);

    // Distinguish a dead/unreachable server from an upload that failed for its own
    // reasons, because the two need completely different fixes.
    if (await canReachApi()) {
      throw new Error(
        `The API at ${baseUrl()} is reachable, but sending the frames failed — so this is the `
          + `upload itself, not the network. Underlying error: ${detail}`,
      );
    }

    throw new Error(
      `Could not reach the API at ${baseUrl()}. The server may not be running, or the phone `
        + `may be on a different network. Underlying error: ${detail}`,
    );
  } finally {
    clearTimeout(timeout);
  }

  const bodyText = await response.text();

  if (!response.ok) {
    let message = `Server returned ${response.status}.`;
    try {
      const parsed = JSON.parse(bodyText) as { message?: string };
      if (parsed.message) message = parsed.message;
    } catch {
      if (bodyText) message = `${message} ${bodyText.slice(0, 200)}`;
    }
    throw new Error(message);
  }

  try {
    return JSON.parse(bodyText) as ViolationReport;
  } catch {
    throw new Error('The server replied with something that was not JSON.');
  }
}

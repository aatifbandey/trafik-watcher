/**
 * Typed client for the API's read routes.
 *
 * The field names are snake_case because they come straight out of Postgres and are not
 * renamed on the way through. Mapping them to camelCase here would add a translation layer
 * whose only job is to be kept in sync with schema.sql.
 */

/**
 * One analysed clip.
 *
 * Several fields are nullable in a way that matters, and the comments say which — a null
 * here means "not known", never zero and never false. Rendering one as the other is the
 * mistake this whole type exists to prevent.
 */
export type Violation = {
  id: string;
  /** When the server finished analysing. Trustworthy; the server's own clock set it. */
  created_at: string;
  /** When the phone says it was recorded. From a device clock, so it may be wrong or absent. */
  captured_at: string | null;
  duration_ms: number | null;
  captured_by: string;
  /** Decimal degrees as strings — Postgres `numeric` is not narrowed to a JS number. */
  latitude: string | null;
  longitude: string | null;
  location_accuracy_m: number | null;
  violation: boolean;
  /** 'no-helmet', 'overloaded'. Both can appear at once. */
  reasons: string[];
  /**
   * Whether the helmet question got an answer at all. When false, `violation` and `helmet`
   * are defaults rather than findings, and must never be shown as "clean".
   */
  helmet_checked: boolean;
  helmet: boolean | null;
  /** Null means uncounted. Not zero — zero would assert an empty bike. */
  person_count: number | null;
  max_riders: number | null;
  confidence: number | null;
  /** Null means not legible. Never partial: the server discards anything it is unsure of. */
  plate: string | null;
  plate_source: string | null;
  /** True when a reading was offered and refused. A different thing from no plate at all. */
  plate_discarded: boolean;
  /**
   * A plate one model read that no second read confirmed. NOT the vehicle's plate.
   *
   * Rendered only with an explicit unverified label, and never in place of `plate`: a
   * single character wrong names somebody else's vehicle.
   */
  plate_unverified: string | null;
  frame_count: number | null;
  rider_frame_indexes: number[];
  /** The frames the verdict was based on. An evidence set, not "the frame it happened in". */
  violation_frame_indexes: number[];
  /** The frame the plate was read from. This one is exact. */
  plate_frame_index: number | null;
  file_url_path: string | null;
  thumbnail_path: string | null;
  summary: string | null;
  model_notes: string | null;
};

export type Counts = {
  total: number;
  violations: number;
  last24h: number;
  latestId: string | null;
};

export type ViolationPage = {
  violations: Violation[];
  limit: number;
  /** Cursor for the next page, or null once a short page proves there are no more. */
  nextBefore: string | null;
};

/**
 * In dev, requests go to a relative path and Vite proxies them to the API (see
 * vite.config.ts), which keeps the browser on one origin and avoids CORS entirely. In
 * production the API serves this bundle itself, so the same relative path is already right.
 */
const BASE = '';

export class UnauthorizedError extends Error {}

async function get<T>(path: string, key: string): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${BASE}${path}`, { headers: { 'x-api-key': key } });
  } catch (error) {
    // A rejected fetch says nothing about why. Naming the likely causes beats "failed to
    // fetch", which sends people looking at the wrong layer.
    throw new Error(
      `Could not reach the API. It may not be running, or this page may be served from a `
        + `different origin than the API. (${error instanceof Error ? error.message : 'unknown'})`,
    );
  }

  if (response.status === 401) {
    throw new UnauthorizedError('That key was not accepted.');
  }

  const text = await response.text();

  if (!response.ok) {
    let message = `The API returned ${response.status}.`;
    try {
      const parsed = JSON.parse(text) as { message?: string };
      if (parsed.message) message = parsed.message;
    } catch {
      if (text) message = `${message} ${text.slice(0, 200)}`;
    }
    throw new Error(message);
  }

  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error('The API replied with something that was not JSON.');
  }
}

export function fetchCounts(key: string): Promise<Counts> {
  return get<Counts>('/api/violations/counts', key);
}

export function fetchViolations(
  key: string,
  options: { before?: string | null; all?: boolean; limit?: number } = {},
): Promise<ViolationPage> {
  const params = new URLSearchParams();
  if (options.before) params.set('before', options.before);
  if (options.all) params.set('all', '1');
  if (options.limit) params.set('limit', String(options.limit));
  const query = params.toString();
  return get<ViolationPage>(`/api/violations${query ? `?${query}` : ''}`, key);
}

export function fetchDebug(key: string, id: string): Promise<{ debug: unknown }> {
  return get<{ debug: unknown }>(`/api/violations/${encodeURIComponent(id)}/debug`, key);
}

/**
 * Checks a key by making the cheapest authenticated call there is.
 *
 * Used by the key prompt so a wrong key is rejected at the point it is entered, rather than
 * silently failing later against whatever the page happened to be loading.
 */
export async function verifyKey(key: string): Promise<Counts> {
  return fetchCounts(key);
}

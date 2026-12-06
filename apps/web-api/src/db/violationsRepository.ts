import { monotonicFactory } from 'ulid';
import type { ContentAnalysis } from '../services/analysisService.js';
import { tryQuery } from './pool.js';

/**
 * Reads and writes for the `violations` table.
 *
 * Nothing in here throws. Writes return the new id or null, reads return empty results, and
 * the reason is always logged by `tryQuery`. See pool.ts for why.
 */

/**
 * Monotonic ULID factory, not the plain `ulid()` call.
 *
 * Two clips submitted in the same millisecond would otherwise get ids whose random halves
 * order them arbitrarily. The ids are the dashboard's sort key, so that would mean two rows
 * swapping places between two refreshes of the same list. The monotonic factory increments
 * the random component instead when the timestamp has not advanced, which keeps insertion
 * order and sort order identical.
 *
 * Module-level because the guarantee comes from the closure's memory of the last id; a
 * factory created per call would provide nothing the plain function does not.
 */
const nextId = monotonicFactory();

/** Longest accepted value for any free-text field that came from a client. */
const MAX_TEXT = 200;

export type ClientMeta = {
  capturedAt?: unknown;
  durationMs?: unknown;
  zoom?: unknown;
  lens?: unknown;
  latitude?: unknown;
  longitude?: unknown;
  locationAccuracyM?: unknown;
  capturedBy?: unknown;
};

export type ViolationRow = {
  id: string;
  created_at: Date;
  captured_at: Date | null;
  duration_ms: number | null;
  captured_by: string;
  latitude: string | null;
  longitude: string | null;
  location_accuracy_m: number | null;
  violation: boolean;
  reasons: string[];
  helmet_checked: boolean;
  helmet: boolean | null;
  person_count: number | null;
  max_riders: number | null;
  confidence: number | null;
  plate: string | null;
  plate_source: string | null;
  plate_discarded: boolean;
  /** One model's uncorroborated reading. Must be labelled unverified wherever shown. */
  plate_unverified: string | null;
  /**
   * Plates on the other vehicles in shot, for a reviewer to choose between.
   *
   * Each is a single uncorroborated read. The server never promotes one of these to
   * `plate`; deciding which vehicle a report is about is a judgement only a person makes.
   */
  plate_alternates: unknown[];
  frame_count: number | null;
  rider_frame_indexes: number[];
  violation_frame_indexes: number[];
  plate_frame_index: number | null;
  file_url_path: string | null;
  thumbnail_path: string | null;
  summary: string | null;
  model_notes: string | null;
};

/**
 * One short line describing the verdict, built from the columns rather than by a model.
 *
 * Deterministic on purpose. A second vision call to summarise facts already decided would
 * cost money per report and could contradict the structured fields rendered next to it —
 * a row reading "no violation" beside a sentence describing one is worse than no sentence.
 */
export function buildSummary(analysis: ContentAnalysis): string {
  const subject = analysis.plate ? `Vehicle ${analysis.plate}` : 'Unidentified vehicle';

  if (!analysis.ridingVehicle) {
    // Worded as an outcome, not a fault. A parked vehicle with nobody on it produces
    // exactly this, and it is the pipeline working rather than a model that failed.
    return 'No rider on a vehicle was found in this clip, so nothing was assessed.';
  }

  if (!analysis.helmetChecked) {
    return `${subject}: rider found, but the helmet check did not complete — not assessed.`;
  }

  if (!analysis.violation) {
    return `${subject}: no violation found.`;
  }

  const parts: string[] = [];
  if (analysis.violationReasons.includes('no-helmet')) parts.push('riding without a helmet');
  if (analysis.violationReasons.includes('overloaded')) {
    parts.push(
      analysis.personCount !== null
        ? `${analysis.personCount} people on one two-wheeler (limit ${analysis.maxRiders})`
        : 'more riders than the limit allows',
    );
  }

  return `${subject}: ${parts.join(' and ')}.`;
}

// The four validators below are exported only so they can be tested directly. They are the
// boundary between client-supplied JSON and the database, which makes them the part of this
// file most worth testing and the part whose failures would be quietest.

/** A finite number, or null. Rejects NaN, Infinity and numeric strings' failure modes. */
export function asNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * A coordinate inside its valid range, or null.
 *
 * Range-checked rather than merely parsed because a phone with no fix reports 0,0 — a real
 * point in the Gulf of Guinea that Postgres will happily store. Rejecting out-of-range
 * values keeps obvious nonsense out; an exact 0,0 is let through here but is worth treating
 * as suspect in any map view.
 */
export function asCoordinate(value: unknown, limit: number): number | null {
  const parsed = asNumber(value);
  if (parsed === null) return null;
  return Math.abs(parsed) <= limit ? parsed : null;
}

/** A trimmed, length-capped string, or null. */
export function asText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed.slice(0, MAX_TEXT);
}

/**
 * A timestamp the database will accept, or null.
 *
 * Validated rather than passed through: this is a device clock, so it can be unset,
 * mis-parsed or absurd. An unparseable value would fail the whole insert, and the report is
 * worth more than its capture time.
 */
export function asTimestamp(value: unknown): Date | null {
  const text = typeof value === 'string' ? value : null;
  if (!text) return null;
  const parsed = new Date(text);
  if (Number.isNaN(parsed.getTime())) return null;

  // A year either side of now. Clips are recorded minutes before upload, so anything
  // outside this is a broken clock rather than a late submission, and storing it would put
  // rows at the far ends of every date-sorted view.
  const yearMs = 365 * 24 * 60 * 60 * 1000;
  const skew = Math.abs(parsed.getTime() - Date.now());
  return skew > yearMs ? null : parsed;
}

/**
 * Store one analysed clip. Returns its ULID, or null when nothing was written.
 *
 * `clientMeta` is untrusted: it is JSON a client chose to send, so every field is validated
 * here rather than being handed to the driver. The analysis fields beside it are the
 * server's own and are not re-checked.
 */
export async function recordViolation(input: {
  analysis: ContentAnalysis;
  clientMeta: unknown;
  frameCount: number;
  fileUrlPath?: string | null;
  thumbnailPath?: string | null;
}): Promise<string | null> {
  const { analysis, frameCount } = input;
  const meta: ClientMeta =
    input.clientMeta && typeof input.clientMeta === 'object'
      ? (input.clientMeta as ClientMeta)
      : {};

  const id = nextId();

  // A coordinate pair is stored only when both halves survive validation. Half a pair is
  // not a location, and a lone latitude in a map view is worse than an empty cell.
  const latitude = asCoordinate(meta.latitude, 90);
  const longitude = asCoordinate(meta.longitude, 180);
  const hasFix = latitude !== null && longitude !== null;

  const result = await tryQuery<{ id: string }>(
    `insert into violations (
       id, captured_at, duration_ms, captured_by,
       latitude, longitude, location_accuracy_m,
       violation, reasons, helmet_checked, helmet, person_count, max_riders, confidence,
       plate, plate_source, plate_discarded, plate_unverified, plate_alternates,
       frame_count, rider_frame_indexes, violation_frame_indexes, plate_frame_index,
       file_url_path, thumbnail_path, summary, model_notes, debug
     ) values (
       $1, $2, $3, $4,
       $5, $6, $7,
       $8, $9, $10, $11, $12, $13, $14,
       $15, $16, $17, $27, $28,
       $18, $19, $20, $21,
       $22, $23, $24, $25, $26
     )
     returning id`,
    [
      id,
      asTimestamp(meta.capturedAt),
      asNumber(meta.durationMs),
      asText(meta.capturedBy) ?? 'admin',
      hasFix ? latitude : null,
      hasFix ? longitude : null,
      asNumber(meta.locationAccuracyM),
      analysis.violation,
      analysis.violationReasons,
      analysis.helmetChecked,
      // Only meaningful when the question was answered; otherwise null rather than a
      // default that reads as "no helmet was worn".
      analysis.helmetChecked ? analysis.helmet : null,
      analysis.personCount,
      analysis.maxRiders,
      analysis.confidence,
      analysis.plate,
      analysis.plateSource,
      analysis.plateDiscarded,
      frameCount,
      analysis.riderFrameIndexes,
      analysis.visionFrameIndexes,
      analysis.plateFrameIndex,
      input.fileUrlPath ?? null,
      input.thumbnailPath ?? null,
      buildSummary(analysis),
      analysis.analysis,
      // Stringified rather than passed as an object: node-postgres serialises a JS object
      // for a jsonb parameter, but doing it here makes the intent explicit and keeps a
      // circular or oversized value from failing deep inside the driver.
      JSON.stringify({ ...analysis.debug, clientMeta: input.clientMeta ?? null }),
      analysis.plateUnverified,
      JSON.stringify(analysis.plateAlternates ?? []),
    ],
  );

  return result?.rows[0]?.id ?? null;
}

/**
 * Newest rows first, for the dashboard list.
 *
 * `debug` is excluded by listing columns explicitly instead of `select *`. It is by far the
 * largest column and a list view never shows it, so selecting it would make every refresh
 * carry the full diagnostics of every row — the difference between a few kilobytes and a
 * few megabytes over the wire, for data nothing on screen reads.
 *
 * Paginated by id rather than by offset. ULIDs sort by creation time, so `id < cursor` is a
 * stable window even while new rows arrive; `offset` would shift under inserts and show the
 * same row twice.
 */
/**
 * The page size actually used for a requested one.
 *
 * Exported because the route needs the same number to decide whether there is a next page,
 * and two copies of this clamp would eventually disagree — at which case pagination would
 * either stop one page early or never stop.
 */
export function clampLimit(requested: number | undefined): number {
  return Math.min(Math.max(requested ?? 50, 1), 200);
}

export async function listViolations(options: {
  limit?: number;
  before?: string | null;
  onlyViolations?: boolean;
} = {}): Promise<ViolationRow[]> {
  const limit = clampLimit(options.limit);
  const conditions: string[] = [];
  const params: unknown[] = [];

  if (options.onlyViolations) conditions.push('violation');

  if (options.before) {
    params.push(options.before);
    conditions.push(`id < $${params.length}`);
  }

  params.push(limit);

  const result = await tryQuery<ViolationRow>(
    `select id, created_at, captured_at, duration_ms, captured_by,
            latitude, longitude, location_accuracy_m,
            violation, reasons, helmet_checked, helmet, person_count, max_riders, confidence,
            plate, plate_source, plate_discarded, plate_unverified, plate_alternates,
            frame_count, rider_frame_indexes, violation_frame_indexes, plate_frame_index,
            file_url_path, thumbnail_path, summary, model_notes
       from violations
       ${conditions.length ? `where ${conditions.join(' and ')}` : ''}
       order by id desc
       limit $${params.length}`,
    params,
  );

  return result?.rows ?? [];
}

/**
 * The full `debug` blob for one row, for the diagnostics view.
 *
 * Returns null only when the *query* failed, and `{ found: false }` when the row simply is
 * not there. Collapsing those two into one null would make a database outage look like a
 * 404 — sending someone to hunt for a missing report instead of a broken connection.
 */
export async function getViolationDebug(
  id: string,
): Promise<{ found: boolean; debug: unknown } | null> {
  const result = await tryQuery<{ debug: unknown }>(
    'select debug from violations where id = $1',
    [id],
  );
  if (!result) return null;
  const row = result.rows[0];
  return row ? { found: true, debug: row.debug } : { found: false, debug: null };
}

export type ViolationCounts = {
  total: number;
  violations: number;
  /** Violation rows created in the last 24 hours — the dashboard's headline number. */
  last24h: number;
  /** Most recent id, so a refresh can tell "nothing new" without refetching the list. */
  latestId: string | null;
};

/**
 * The dashboard's counters, in one query.
 *
 * One round trip rather than four, because filtered aggregates over a single table cost
 * barely more than a plain count and four separate queries would each pay the network
 * latency to a hosted database.
 *
 * `latestId` lets a caller tell whether anything has arrived since it last looked without
 * fetching the rows — so a refresh can report "3 new" from this call alone, and skip the
 * list query when the answer is nothing.
 */
export async function getViolationCounts(): Promise<ViolationCounts | null> {
  const result = await tryQuery<{
    total: string;
    violations: string;
    last24h: string;
    latest_id: string | null;
  }>(
    `select count(*) as total,
            count(*) filter (where violation) as violations,
            count(*) filter (where violation and created_at > now() - interval '24 hours')
              as last24h,
            max(id) filter (where violation) as latest_id
       from violations`,
  );

  const row = result?.rows[0];
  if (!row) return null;

  // count() comes back as a string: Postgres bigint exceeds what a JS number can hold
  // exactly, so node-postgres refuses to narrow it. These counts are far below that, so
  // parsing is safe here even though the driver cannot assume it.
  return {
    total: Number(row.total),
    violations: Number(row.violations),
    last24h: Number(row.last24h),
    latestId: row.latest_id,
  };
}

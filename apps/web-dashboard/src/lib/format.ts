import type { Violation } from './api';

/**
 * Display helpers, kept apart from the components for one reason: every function here
 * turns a nullable field into text, and null is the case this app has to get right. A
 * plate that renders as blank, or an uncounted bike that renders as "0 riders", is a
 * confident-looking lie. Each of these returns an explicit "not known" string instead.
 */

export function formatDateTime(iso: string | null): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return 'invalid date';
  return date.toLocaleString(undefined, {
    year: 'numeric', month: 'short', day: 'numeric',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
}

/** "4m ago", for the list's leading column. */
export function formatRelative(iso: string): string {
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return '—';
  const seconds = Math.round((Date.now() - then) / 1000);
  if (seconds < 0) return 'just now';
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

export function formatDuration(ms: number | null): string {
  if (ms === null) return '—';
  const seconds = ms / 1000;
  return seconds < 60 ? `${seconds.toFixed(1)}s` : `${Math.floor(seconds / 60)}m ${Math.round(seconds % 60)}s`;
}

/**
 * How the plate should read, and why.
 *
 * Three outcomes, not two. "Not readable" and "reading discarded" have different causes
 * and different fixes — the first means no plate was found in any frame, the second means
 * a model offered one and the server refused it as untrustworthy. Collapsing them would
 * hide the distinction the server went to trouble to preserve.
 */
export function describePlate(
  violation: Violation,
): { text: string; tone: 'known' | 'unknown' | 'refused' | 'unverified' } {
  if (violation.plate) return { text: violation.plate, tone: 'known' };
  // An uncorroborated reading is shown, because withholding the only lead there is helps
  // nobody — but with a marker and its own colour so it can never be mistaken at a glance
  // for a confirmed identification.
  if (violation.plate_unverified) {
    return { text: `${violation.plate_unverified} ?`, tone: 'unverified' };
  }
  if (violation.plate_discarded) return { text: 'Reading discarded', tone: 'refused' };
  return { text: 'Not readable', tone: 'unknown' };
}

/**
 * The verdict as a label, with "not checked" as a first-class outcome.
 *
 * `helmet_checked: false` means the vision model never answered, so `violation: false` is
 * a default and not a finding. Showing that as "No violation" would tell someone the road
 * was clear when nothing was actually looked at.
 */
export function describeVerdict(
  violation: Violation,
): { text: string; tone: 'violation' | 'clear' | 'unchecked' } {
  // "No rider" and "not checked" are different outcomes. The first means the local detector
  // found nobody on a vehicle and the vision model was deliberately never asked — a parked
  // bike with nobody on it lands here, and that is the pipeline working. The second means
  // the model was asked and did not answer. Showing both as "Not checked" reads as a model
  // failure in a case where nothing failed.
  if (violation.rider_frame_indexes.length === 0 && !violation.helmet_checked) {
    return { text: 'No rider found', tone: 'unchecked' };
  }
  if (!violation.helmet_checked) return { text: 'Not checked', tone: 'unchecked' };
  if (violation.violation) {
    return { text: violation.reasons.map(describeReason).join(' + '), tone: 'violation' };
  }
  return { text: 'No violation', tone: 'clear' };
}

export function describeReason(reason: string): string {
  if (reason === 'no-helmet') return 'No helmet';
  if (reason === 'overloaded') return 'Overloaded';
  return reason;
}

/** Riders as text. Null is "unknown", which is not the same as an empty bike. */
export function describeRiders(violation: Violation): string {
  if (violation.person_count === null) return 'Riders unknown';
  const limit = violation.max_riders === null ? '' : ` / ${violation.max_riders}`;
  return `${violation.person_count}${limit} riders`;
}

/** Coordinates, or a note that none were captured. Postgres numeric arrives as a string. */
export function describeLocation(violation: Violation): string | null {
  const { latitude, longitude, location_accuracy_m } = violation;
  if (!latitude || !longitude) return null;
  const accuracy = location_accuracy_m === null ? '' : ` ±${Math.round(location_accuracy_m)}m`;
  return `${Number(latitude).toFixed(5)}, ${Number(longitude).toFixed(5)}${accuracy}`;
}

export function formatConfidence(confidence: number | null): string {
  return confidence === null ? '—' : `${Math.round(confidence * 100)}%`;
}

/**
 * The handful of numbers that decide where a plate fix belongs, pulled out of the raw
 * `debug` blob.
 *
 * They are in there already, but nested four levels deep in a few hundred lines of JSON,
 * which in practice means nobody reads them. Lifting them into named fields is the whole
 * point: "the capture never had the detail" and "the detail was there and the read failed"
 * need completely different fixes, and only these numbers tell them apart.
 */
export type CaptureQuality = {
  /** Plate width in the source frame's pixels. The single most decisive number here. */
  plateWidthPx: number | null;
  /** Detector confidence for that candidate — low means the box itself may be wrong. */
  detectionConfidence: number | null;
  /** Relative focus score. Only comparable within one clip, never across clips. */
  sharpness: number | null;
  /** Distinct frame dimensions as decoded server-side, e.g. "1280x720". */
  frameSizes: string[];
  /** How many crops were found, and how many got a read. */
  platesDetected: number | null;
  readsAttempted: number | null;
  /** Independent reads that agreed. Below the threshold means a reading was refused. */
  agreement: number | null;
  /** What the reader returned per attempt, including anything rejected. */
  reads: { ok?: boolean; plate?: string | null; rejected?: string; note?: string }[];
  /** Why the stage never ran, when it did not. */
  skippedReason: string | null;
  /**
   * The exact image the reader was given, as a data URL, when the server included it.
   *
   * The most useful field here by a distance. "Too blurred to read" from a model is a claim
   * about an image nobody has looked at; seeing it settles in one glance whether the fix
   * belongs to the camera or the reader.
   */
  cropDataUrl: string | null;
  /** How much the crop was enlarged, as a multiple of its native width. */
  cropMaxScale: number | null;
};

/** Narrow `unknown` without trusting its shape — `debug` is free-form by design. */
function dig(source: unknown, ...path: string[]): unknown {
  let current: unknown = source;
  for (const key of path) {
    if (typeof current !== 'object' || current === null) return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

function asNum(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function extractCaptureQuality(debug: unknown): CaptureQuality {
  const candidates = dig(debug, 'plateStage', 'candidates');
  // The candidates are already sorted best-first by the server, so index 0 is the crop the
  // reading actually came from in the common case.
  const best = Array.isArray(candidates) ? candidates[0] : undefined;
  const sizes = dig(debug, 'yolo', 'frameSizes');
  const reads = dig(debug, 'plateStage', 'reads');

  return {
    plateWidthPx: asNum(dig(best, 'plateWidthPx')),
    detectionConfidence: asNum(dig(best, 'detectionConfidence')),
    sharpness: asNum(dig(best, 'sharpness')),
    frameSizes: Array.isArray(sizes) ? sizes.filter((s): s is string => typeof s === 'string') : [],
    platesDetected: asNum(dig(debug, 'plateStage', 'platesDetected')),
    readsAttempted: asNum(dig(debug, 'plateStage', 'readsAttempted')),
    agreement: asNum(dig(debug, 'plateStage', 'agreement')),
    reads: Array.isArray(reads) ? (reads as CaptureQuality['reads']) : [],
    skippedReason: typeof dig(debug, 'plateStage', 'skippedReason') === 'string'
      ? (dig(debug, 'plateStage', 'skippedReason') as string)
      : null,
    // Checked for the data: prefix rather than trusted: this value reaches an <img src>,
    // and `debug` is free-form JSON. A data URL cannot navigate anywhere or carry a
    // script the way an arbitrary string in that position could.
    cropDataUrl: typeof dig(best, 'cropDataUrl') === 'string'
      && (dig(best, 'cropDataUrl') as string).startsWith('data:image/')
      ? (dig(best, 'cropDataUrl') as string)
      : null,
    cropMaxScale: asNum(dig(debug, 'plateStage', 'cropMaxScale')),
  };
}

/**
 * The verdict on a plate width, and what to do about it.
 *
 * The thresholds are the ones the plate stage's own comments give: below roughly 50px there
 * is not enough information in the source for any reader to recover, so the fix is the
 * capture and no amount of prompt or model work will help. Stating that on screen is the
 * difference between fixing the right thing and tuning the wrong one for a week.
 */
export function describePlateWidth(
  widthPx: number | null,
): { verdict: string; advice: string; tone: 'bad' | 'ok' | 'good' } | null {
  if (widthPx === null) return null;
  if (widthPx < 50) {
    return {
      verdict: 'Too small to read',
      advice: 'The detail was never captured. Fix the capture — get closer, zoom in, or '
        + 'raise capture resolution. No reader can recover this.',
      tone: 'bad',
    };
  }
  if (widthPx < 120) {
    return {
      verdict: 'Workable',
      advice: 'Enough detail to be worth tuning. If the read still fails here, the reader '
        + 'is the thing to change.',
      tone: 'ok',
    };
  }
  return {
    verdict: 'Plenty of detail',
    advice: 'The capture is not the limit. A wrong or missing read at this size means the '
      + 'reader is at fault, not the camera.',
    tone: 'good',
  };
}

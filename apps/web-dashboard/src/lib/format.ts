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
export function describePlate(violation: Violation): { text: string; tone: 'known' | 'unknown' | 'refused' } {
  if (violation.plate) return { text: violation.plate, tone: 'known' };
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

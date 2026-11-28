import { useState } from 'react';
import { fetchDebug, type Violation } from '../lib/api';
import {
  describeLocation,
  describePlate,
  describeRiders,
  describeVerdict,
  formatConfidence,
  formatDateTime,
  formatDuration,
  formatRelative,
} from '../lib/format';

export function ViolationRow({ violation, apiKey }: { violation: Violation; apiKey: string }) {
  const [expanded, setExpanded] = useState(false);
  const [debug, setDebug] = useState<unknown>(null);
  const [loadingDebug, setLoadingDebug] = useState(false);
  const [debugError, setDebugError] = useState<string | null>(null);

  const plate = describePlate(violation);
  const verdict = describeVerdict(violation);
  const location = describeLocation(violation);

  async function toggle() {
    const next = !expanded;
    setExpanded(next);

    // Fetched on expand, once. `debug` is the largest column by far and the list route
    // deliberately omits it, so pulling it for every row up front would undo that.
    if (next && debug === null && !loadingDebug) {
      setLoadingDebug(true);
      setDebugError(null);
      try {
        const result = await fetchDebug(apiKey, violation.id);
        setDebug(result.debug);
      } catch (caught) {
        setDebugError(caught instanceof Error ? caught.message : 'Could not load diagnostics.');
      } finally {
        setLoadingDebug(false);
      }
    }
  }

  return (
    <li className={`row row-${verdict.tone}`}>
      <button
        className="row-head"
        onClick={toggle}
        aria-expanded={expanded}
        aria-controls={`detail-${violation.id}`}
      >
        <span className="row-when">
          <strong>{formatRelative(violation.created_at)}</strong>
          <span className="muted small">{formatDateTime(violation.captured_at ?? violation.created_at)}</span>
        </span>

        <span className={`plate plate-${plate.tone}`}>{plate.text}</span>

        <span className={`badge badge-${verdict.tone}`}>{verdict.text}</span>

        <span className="muted small row-riders">{describeRiders(violation)}</span>

        <span className="chevron" aria-hidden="true">{expanded ? '▾' : '▸'}</span>
      </button>

      {expanded && (
        <div className="detail" id={`detail-${violation.id}`}>
          {violation.summary && <p className="summary">{violation.summary}</p>}

          <dl className="facts">
            <Fact label="Id" value={<code>{violation.id}</code>} />
            <Fact label="Analysed" value={formatDateTime(violation.created_at)} />
            <Fact
              label="Captured"
              value={violation.captured_at ? formatDateTime(violation.captured_at) : 'not reported'}
              // Worth flagging rather than presenting as equivalent: this one comes from a
              // device clock, which can be unset or wrong.
              note={violation.captured_at ? 'from the device clock' : undefined}
            />
            <Fact label="Clip length" value={formatDuration(violation.duration_ms)} />
            <Fact
              label="Submitted by"
              value={violation.captured_by}
              note="a claim, not a verified identity"
            />
            <Fact label="Confidence" value={formatConfidence(violation.confidence)} />
            <Fact
              label="Helmet"
              value={
                violation.helmet_checked
                  ? violation.helmet ? 'worn' : 'not worn'
                  : 'not checked'
              }
            />
            <Fact
              label="Location"
              value={location ?? 'not captured'}
              note={location ? undefined : 'the app does not request location permission yet'}
            />
            <Fact
              label="Plate source"
              value={violation.plate_source ?? '—'}
              note={
                violation.plate_source === 'plate-stage'
                  ? 'dedicated detector + crop, corroborated across frames'
                  : violation.plate_source === 'combined-call'
                    ? 'read from the wider frame, not a plate crop'
                    : undefined
              }
            />
            <Fact
              label="Frames"
              value={
                violation.frame_count === null ? '—' : `${violation.frame_count} uploaded`
              }
            />
            <Fact
              label="Rider frames"
              value={violation.rider_frame_indexes.join(', ') || 'none'}
              note="where YOLO found a rider on a vehicle"
            />
            <Fact
              label="Verdict based on"
              value={violation.violation_frame_indexes.join(', ') || 'none'}
              // The distinction the backend is careful about, so the UI has to be too.
              note="the frames sent to the vision model — an evidence set, not the one frame it happened in"
            />
            <Fact
              label="Plate read from"
              value={
                violation.plate_frame_index === null
                  ? '—'
                  : `frame ${violation.plate_frame_index}`
              }
              note={violation.plate_frame_index === null ? undefined : 'exact'}
            />
            <Fact
              label="Evidence file"
              value={violation.file_url_path ?? 'not stored'}
              note={violation.file_url_path ? undefined : 'the clip never leaves the phone yet'}
            />
          </dl>

          {violation.model_notes && (
            <>
              <h4>Model notes</h4>
              <p className="notes">{violation.model_notes}</p>
            </>
          )}

          <h4>Diagnostics</h4>
          {loadingDebug && <p className="muted">Loading…</p>}
          {debugError && <p className="error">{debugError}</p>}
          {debug !== null && (
            <pre className="debug">{JSON.stringify(debug, null, 2)}</pre>
          )}
        </div>
      )}
    </li>
  );
}

function Fact({
  label,
  value,
  note,
}: {
  label: string;
  value: React.ReactNode;
  note?: string;
}) {
  return (
    <div className="fact">
      <dt>{label}</dt>
      <dd>
        {value}
        {note && <span className="muted small note">{note}</span>}
      </dd>
    </div>
  );
}

import { useState } from 'react';
import { fetchDebug, type Violation } from '../lib/api';
import {
  describeLocation,
  describePlate,
  describePlateWidth,
  describeRiders,
  describeVerdict,
  extractCaptureQuality,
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
              label="Unverified reading"
              value={violation.plate_unverified ?? '—'}
              note={
                violation.plate_unverified && !violation.plate
                  ? 'one read produced this and nothing confirmed it — check it against the '
                    + 'footage before using it'
                  : undefined
              }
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

          {loadingDebug && <p className="muted">Loading diagnostics…</p>}
          {debugError && <p className="error">{debugError}</p>}

          {debug !== null && <CaptureQualityPanel debug={debug} />}

          {debug !== null && (
            <details className="raw">
              <summary>Raw diagnostics</summary>
              <pre className="debug">{JSON.stringify(debug, null, 2)}</pre>
            </details>
          )}
        </div>
      )}
    </li>
  );
}

/**
 * The capture-quality read-out: why this plate came back the way it did.
 *
 * Separate from the raw JSON because the raw JSON is where these numbers went to die. The
 * question it answers is the only one that matters when a plate is unreadable — was the
 * detail ever captured, or was it captured and misread? Those have opposite fixes, and
 * guessing wrong means a week spent tuning a reader that was never the problem.
 */
function CaptureQualityPanel({ debug }: { debug: unknown }) {
  const quality = extractCaptureQuality(debug);
  const widthVerdict = describePlateWidth(quality.plateWidthPx);

  if (quality.skippedReason) {
    return (
      <>
        <h4>Capture quality</h4>
        <p className="muted">
          The plate stage did not run: <strong>{quality.skippedReason}</strong>
        </p>
      </>
    );
  }

  return (
    <>
      <h4>Capture quality</h4>

      {/*
        The image the reader actually saw, shown before any of the numbers.

        It outranks every metric below it because it answers the question they only
        circle around: a model saying "too blurred" is a claim about a picture nobody has
        looked at. If you cannot read this either, the camera is the problem and no prompt
        will help. If you can read it plainly, the reader is the problem.
      */}
      {quality.cropDataUrl && (
        <figure className="crop">
          <img src={quality.cropDataUrl} alt="The licence plate crop given to the reader" />
          <figcaption className="muted small">
            Exactly the image the reader was given
            {quality.plateWidthPx !== null
              && ` — ${Math.round(quality.plateWidthPx)}px native`}
            {quality.cropMaxScale !== null && `, enlarged up to ${quality.cropMaxScale}×`}
            . If you cannot read it here, no model can.
          </figcaption>
        </figure>
      )}

      {widthVerdict ? (
        <div className={`quality quality-${widthVerdict.tone}`}>
          <div className="quality-head">
            <span className="quality-number">{Math.round(quality.plateWidthPx ?? 0)}px</span>
            <span className="quality-verdict">{widthVerdict.verdict}</span>
          </div>
          <p className="quality-advice">{widthVerdict.advice}</p>
        </div>
      ) : (
        <p className="muted">
          No plate was located in any frame, so there is no width to judge.
          {quality.frameSizes.length > 0 && ' Check the frame size below — if the capture is '}
          {quality.frameSizes.length > 0 && <strong>{quality.frameSizes.join(', ')}</strong>}
          {quality.frameSizes.length > 0 && ', a distant plate may be only a few pixels wide.'}
        </p>
      )}

      <dl className="facts">
        <Fact
          label="Plate width"
          value={quality.plateWidthPx === null ? '—' : `${Math.round(quality.plateWidthPx)} px`}
          note="in the source frame, before any enlargement"
        />
        <Fact
          label="Frame size"
          value={quality.frameSizes.length > 0 ? quality.frameSizes.join(', ') : '—'}
          // The ceiling on everything downstream, and not inferable from the client code:
          // expo-camera documents its videoQuality tiers as Android-only.
          note="what the phone actually uploaded — the ceiling on all of this"
        />
        <Fact
          label="Detector confidence"
          value={quality.detectionConfidence === null ? '—' : quality.detectionConfidence.toFixed(3)}
          note={
            quality.detectionConfidence !== null && quality.detectionConfidence < 0.5
              ? 'low — the box itself may be in the wrong place'
              : undefined
          }
        />
        <Fact
          label="Sharpness"
          value={quality.sharpness === null ? '—' : String(Math.round(quality.sharpness))}
          note="relative only; comparable within this clip, not across clips"
        />
        <Fact
          label="Plates found / read"
          value={`${quality.platesDetected ?? 0} found, ${quality.readsAttempted ?? 0} read`}
        />
        <Fact
          label="Reads agreeing"
          value={quality.agreement === null ? '—' : String(quality.agreement)}
          note="a plate is only reported when independent reads match exactly"
        />
      </dl>

      {quality.reads.length > 0 && (
        <>
          <h4>What the reader returned</h4>
          <ul className="reads">
            {quality.reads.map((read, index) => (
              <li key={index}>
                <span className="muted small">#{index + 1}</span>{' '}
                {read.plate ? (
                  <code>{read.plate}</code>
                ) : read.rejected ? (
                  // Shown here and nowhere else: a refused reading is diagnostic, but it is
                  // deliberately kept out of the report's `plate` field so it can never be
                  // mistaken for a real identification.
                  <span className="refused">rejected: <code>{read.rejected}</code></span>
                ) : (
                  <span className="muted">no plate offered</span>
                )}
                {read.note && <span className="muted small"> — {read.note}</span>}
              </li>
            ))}
          </ul>
        </>
      )}
    </>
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

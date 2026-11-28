import { useCallback, useEffect, useState } from 'react';
import { KeyGate } from './components/KeyGate';
import { ViolationRow } from './components/ViolationRow';
import {
  fetchCounts,
  fetchViolations,
  UnauthorizedError,
  type Counts,
  type Violation,
} from './lib/api';

/**
 * sessionStorage, not localStorage, on purpose: it is cleared when the tab closes. This key
 * unlocks a list of identifiable vehicles, so surviving a browser restart on a shared or
 * unattended machine is the wrong default. Re-typing it is a small cost by comparison.
 */
const KEY_STORAGE = 'trafik-dashboard-key';

const PAGE_SIZE = 50;

/**
 * Counts and the first page, in that order.
 *
 * A free function rather than a method on the component so the mount effect and the refresh
 * button can share it without the effect having to depend on the component's callbacks —
 * which is what otherwise forces a choice between a stale-closure bug and refetching on
 * every unrelated state change.
 *
 * Counts first because its `latestId` is what the rows are then recorded against; fetching
 * them the other way round would leave a window where a report arriving between the two
 * calls looks like it was already on screen.
 */
async function loadFirstPage(apiKey: string, all: boolean) {
  const counts = await fetchCounts(apiKey);
  const page = await fetchViolations(apiKey, { all, limit: PAGE_SIZE });
  return { counts, page };
}

export default function App() {
  const [apiKey, setApiKey] = useState<string | null>(() => sessionStorage.getItem(KEY_STORAGE));

  const unlock = useCallback((key: string) => {
    sessionStorage.setItem(KEY_STORAGE, key);
    setApiKey(key);
  }, []);

  const lock = useCallback(() => {
    sessionStorage.removeItem(KEY_STORAGE);
    setApiKey(null);
  }, []);

  if (!apiKey) return <KeyGate onUnlock={unlock} />;
  return <Dashboard apiKey={apiKey} onLock={lock} />;
}

function Dashboard({ apiKey, onLock }: { apiKey: string; onLock: () => void }) {
  const [counts, setCounts] = useState<Counts | null>(null);
  const [rows, setRows] = useState<Violation[]>([]);
  const [nextBefore, setNextBefore] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  // Starts true because the mount effect below fetches immediately. Starting false would
  // render "Nothing recorded yet" for one frame before the first request resolved, which
  // says the opposite of what is true.
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastRefreshed, setLastRefreshed] = useState<Date | null>(null);

  /**
   * `latestId` as of the rows currently on screen.
   *
   * Compared against a fresh counts call to decide whether the list is stale. Without it,
   * refresh could only either always refetch everything or never know whether it needed to.
   */
  const [seenLatestId, setSeenLatestId] = useState<string | null>(null);

  const handleError = useCallback((caught: unknown) => {
    if (caught instanceof UnauthorizedError) {
      // The key stopped working — rotated on the server, most likely. Dropping straight
      // back to the gate is more useful than an error next to stale rows.
      onLock();
      return;
    }
    setError(caught instanceof Error ? caught.message : 'Something went wrong.');
  }, [onLock]);

  /**
   * Full refresh: counts, then the first page.
   *
   * Deliberately on a button rather than an interval. A managed Postgres that scales to
   * zero bills for being awake, and a tab polling every few seconds would keep it awake
   * around the clock for nobody's benefit. See the README.
   */
  const applyFirstPage = useCallback((loaded: Awaited<ReturnType<typeof loadFirstPage>>) => {
    setCounts(loaded.counts);
    setRows(loaded.page.violations);
    setNextBefore(loaded.page.nextBefore);
    setSeenLatestId(loaded.counts.latestId);
    setLastRefreshed(new Date());
  }, []);

  const refresh = useCallback(async (options: { all?: boolean } = {}) => {
    const all = options.all ?? showAll;
    setLoading(true);
    setError(null);
    try {
      applyFirstPage(await loadFirstPage(apiKey, all));
    } catch (caught) {
      handleError(caught);
    } finally {
      setLoading(false);
    }
  }, [apiKey, showAll, handleError, applyFirstPage]);

  /**
   * Cheap check: has anything arrived since the rows on screen were fetched?
   *
   * One aggregate query, no rows. This is what makes the common answer — "nothing new" —
   * nearly free, instead of pulling the whole list back to discover it is unchanged.
   */
  const checkForNew = useCallback(async () => {
    try {
      const fresh = await fetchCounts(apiKey);
      setCounts(fresh);
    } catch (caught) {
      handleError(caught);
    }
  }, [apiKey, handleError]);

  const loadMore = useCallback(async () => {
    if (!nextBefore || loadingMore) return;
    setLoadingMore(true);
    setError(null);
    try {
      const page = await fetchViolations(apiKey, {
        before: nextBefore, all: showAll, limit: PAGE_SIZE,
      });
      setRows((current) => [...current, ...page.violations]);
      setNextBefore(page.nextBefore);
    } catch (caught) {
      handleError(caught);
    } finally {
      setLoadingMore(false);
    }
  }, [apiKey, nextBefore, showAll, loadingMore, handleError]);

  const toggleAll = useCallback(() => {
    const next = !showAll;
    setShowAll(next);
    void refresh({ all: next });
  }, [showAll, refresh]);

  /**
   * One load on mount, and the only automatic fetch in the app — everything else is a
   * button.
   *
   * It calls `loadFirstPage` rather than `refresh` for two reasons. It sets no state before
   * its first await, so it cannot start a cascading render. And it does not read `showAll`,
   * which is false here by construction: depending on it would make this effect refetch on
   * every toggle, which `toggleAll` already does.
   *
   * The `cancelled` flag matters under StrictMode, which mounts twice in development: it
   * keeps the discarded first run from applying its result over the second's.
   */
  useEffect(() => {
    let cancelled = false;

    void (async () => {
      try {
        const loaded = await loadFirstPage(apiKey, false);
        if (!cancelled) applyFirstPage(loaded);
      } catch (caught) {
        if (!cancelled) handleError(caught);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => { cancelled = true; };
  }, [apiKey, applyFirstPage, handleError]);

  const hasNew = counts?.latestId != null && counts.latestId !== seenLatestId;

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <h1>Trafik Watcher</h1>
          <span className="muted small">
            {lastRefreshed
              ? `Updated ${lastRefreshed.toLocaleTimeString()}`
              : 'Not loaded yet'}
          </span>
        </div>

        <div className="actions">
          <button className="ghost" onClick={() => void checkForNew()} disabled={loading}>
            Check for new
          </button>
          <button className="primary" onClick={() => void refresh()} disabled={loading}>
            {/*
              A real pending state matters more here than it looks. A database that scales
              to zero means the first refresh after an idle spell is the one that wakes it,
              so it can take noticeably longer — and a button that looks inert invites a
              second click.
            */}
            {loading ? 'Refreshing…' : 'Refresh'}
          </button>
          <button className="ghost" onClick={onLock}>Lock</button>
        </div>
      </header>

      {hasNew && (
        <button className="newbar" onClick={() => void refresh()}>
          New reports have arrived since this list was loaded — refresh to see them.
        </button>
      )}

      <section className="stats">
        <Stat label="Violations" value={counts ? counts.violations : null} tone="violation" />
        <Stat label="Last 24 hours" value={counts ? counts.last24h : null} />
        <Stat
          label="Clips analysed"
          value={counts ? counts.total : null}
          note="includes clips with no violation"
        />
      </section>

      <div className="toolbar">
        <label className="toggle">
          <input type="checkbox" checked={showAll} onChange={toggleAll} disabled={loading} />
          {/*
            The clean clips are where the plate diagnostics live, so this is not merely a
            completeness toggle — it is how you find out why plates are coming back null.
          */}
          Show clips with no violation
        </label>
        <span className="muted small">
          {rows.length} {rows.length === 1 ? 'row' : 'rows'} shown
        </span>
      </div>

      {error && (
        <div className="error-panel" role="alert">
          <strong>Could not load.</strong> {error}
        </div>
      )}

      {loading && rows.length === 0 && <p className="muted pad">Loading…</p>}

      {!loading && rows.length === 0 && !error && (
        <div className="empty">
          <p><strong>Nothing recorded yet.</strong></p>
          <p className="muted">
            {showAll
              ? 'No clips have been analysed. Record one in the app and refresh.'
              : 'No violations found. Clips with no violation are hidden — tick the box above to see them.'}
          </p>
        </div>
      )}

      <ul className="rows">
        {rows.map((violation) => (
          <ViolationRow key={violation.id} violation={violation} apiKey={apiKey} />
        ))}
      </ul>

      {nextBefore && (
        <button className="more" onClick={() => void loadMore()} disabled={loadingMore}>
          {loadingMore ? 'Loading…' : 'Load more'}
        </button>
      )}

      <footer className="foot muted small">
        Plate numbers are personal data. This page is not a public dashboard.
      </footer>
    </div>
  );
}

function Stat({
  label,
  value,
  tone,
  note,
}: {
  label: string;
  value: number | null;
  tone?: 'violation';
  note?: string;
}) {
  return (
    <div className={`stat${tone ? ` stat-${tone}` : ''}`}>
      <span className="stat-label">{label}</span>
      {/* An em dash, not 0, until the number is actually known. */}
      <span className="stat-value">{value === null ? '—' : value.toLocaleString()}</span>
      {note && <span className="muted small">{note}</span>}
    </div>
  );
}

import { useState } from 'react';
import { UnauthorizedError, verifyKey } from '../lib/api';

/**
 * Asks for the dashboard key and checks it before letting the app through.
 *
 * The key is typed in rather than built into the bundle, which is the whole point: a
 * `VITE_*` value would be inlined at build time and readable by anyone who opened the
 * page's JavaScript. That is exactly the mistake the mobile app already makes with its
 * ingest key, and it is tolerable there only because the worst case is junk reports.
 * Here it would publish a list of identifiable vehicles.
 *
 * It is checked here, against the cheapest authenticated endpoint, so a wrong key is
 * rejected where it was entered instead of turning into a confusing failure three screens
 * later.
 */
export function KeyGate({ onUnlock }: { onUnlock: (key: string) => void }) {
  const [key, setKey] = useState('');
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!key.trim() || checking) return;

    setChecking(true);
    setError(null);
    try {
      await verifyKey(key.trim());
      onUnlock(key.trim());
    } catch (caught) {
      setError(
        caught instanceof UnauthorizedError
          ? 'That key was not accepted.'
          : caught instanceof Error
            ? caught.message
            : 'Something went wrong.',
      );
    } finally {
      setChecking(false);
    }
  }

  return (
    <div className="gate">
      <form className="gate-card" onSubmit={submit}>
        <h1>Trafik Watcher</h1>
        <p className="muted">
          Enter the dashboard key. This is <code>DASHBOARD_KEY</code> on the API — not the
          key the mobile app uses.
        </p>
        <input
          type="password"
          value={key}
          onChange={(event) => setKey(event.target.value)}
          placeholder="Dashboard key"
          autoFocus
          // Not a login the browser should remember as a credential pair; there is no
          // username, and offering to save it invites it into a password manager as junk.
          autoComplete="off"
          aria-label="Dashboard key"
          aria-invalid={error !== null}
        />
        <button type="submit" disabled={checking || !key.trim()}>
          {checking ? 'Checking…' : 'Open dashboard'}
        </button>
        {error && <p className="error" role="alert">{error}</p>}
        <p className="muted small">
          Kept for this tab only. Closing it asks again.
        </p>
      </form>
    </div>
  );
}

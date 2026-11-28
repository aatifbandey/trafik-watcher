import pg from 'pg';

/**
 * The Postgres connection pool, or nothing at all.
 *
 * The whole module is built around one rule: an unconfigured or unreachable database must
 * never change what the API returns. Analysing a clip costs real money and up to ninety
 * seconds of vision-model time, so a storage problem has to be a logged failure, not a
 * 500 that throws away work already paid for. Every entry point here either hands back a
 * pool or hands back null, and callers are expected to treat null as "skip persistence".
 */

const CONNECTION_STRING = process.env.DATABASE_URL ?? '';

/**
 * Pool ceiling, deliberately small.
 *
 * Cloud Run runs many short-lived container instances and each one would otherwise open
 * its own pool, so the number that matters is max × instances, not max. Serverless
 * Postgres plans cap connections in the low hundreds and a handful of concurrent cold
 * starts is enough to exhaust that — at which point new requests fail on connect rather
 * than queueing. This API is bounded by vision-model latency anyway: a request spends
 * tens of seconds in HTTP calls and milliseconds in Postgres, so even one connection per
 * instance would rarely be the bottleneck.
 */
const MAX_CLIENTS = Number(process.env.DATABASE_POOL_MAX) || 3;

/**
 * Fail a connection attempt quickly.
 *
 * pg's default is to wait indefinitely. On a scale-to-zero database that is the worst
 * possible behaviour: a cold Neon endpoint takes a few hundred milliseconds to wake, but a
 * genuinely unreachable host would hang the insert until the client's own timeout fired,
 * turning a storage outage into a stalled report.
 */
const CONNECT_TIMEOUT_MS = Number(process.env.DATABASE_CONNECT_TIMEOUT_MS) || 10_000;

/**
 * Drop idle connections rather than holding them open.
 *
 * Cloud Run freezes a container's CPU between requests, so a pooled socket can be dead
 * long before either end notices. Expiring them means the next request opens a fresh one
 * instead of writing into a half-closed socket.
 */
const IDLE_TIMEOUT_MS = Number(process.env.DATABASE_IDLE_TIMEOUT_MS) || 10_000;

/**
 * What to pass pg as its `ssl` option, which is mostly "nothing".
 *
 * Letting the connection string govern is the point. Every hosted provider's string already
 * carries an `sslmode`, and pg honours it — so overriding `ssl` here would silently win over
 * whatever the URL asked for. An earlier version of this file passed
 * `{ rejectUnauthorized: false }` for every non-local host, on the assumption that hosted
 * providers use certificates outside Node's CA bundle. That is wrong for Neon, whose
 * certificates are publicly trusted, and it meant the database connection was encrypted but
 * not authenticated — no protection against an active interceptor, on a connection carrying
 * licence plates and locations.
 *
 * So: if the string says anything about TLS, respect it. If it says nothing and the host is
 * not local, require verified TLS rather than leaving it to chance. A provider that really
 * does present a private CA needs `sslmode=no-verify` in its URL, which is at least written
 * down where someone can see it.
 */
export function sslOption(connectionString: string): pg.PoolConfig['ssl'] {
  if (/[?&]sslmode=/.test(connectionString)) return undefined;
  if (/@(localhost|127\.0\.0\.1|\[::1\])[:/]/.test(connectionString)) return undefined;
  return true;
}

let pool: pg.Pool | null = null;
let initialised = false;

/**
 * Whether a database is configured at all. Cheap and synchronous — it does not connect.
 */
export function databaseConfigured(): boolean {
  return CONNECTION_STRING.length > 0;
}

/**
 * The shared pool, or null when DATABASE_URL is not set.
 *
 * Created once at the module level rather than per request. A pool built per request
 * defeats the point of pooling and leaks sockets, and it is a common way to exhaust a
 * small Postgres plan.
 */
export function getPool(): pg.Pool | null {
  if (initialised) return pool;
  initialised = true;

  if (!databaseConfigured()) {
    console.log('db: DATABASE_URL is not set — reports will not be stored.');
    return null;
  }

  pool = new pg.Pool({
    connectionString: CONNECTION_STRING,
    max: MAX_CLIENTS,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    idleTimeoutMillis: IDLE_TIMEOUT_MS,
    ssl: sslOption(CONNECTION_STRING),
  });

  // Without this, a socket error on an *idle* pooled client is an unhandled 'error' event,
  // which takes the whole process down — the API would die because the database blinked.
  pool.on('error', (error) => {
    console.error('db: idle client error:', error.message);
  });

  return pool;
}

/**
 * Run a query, returning null instead of throwing when storage is unavailable.
 *
 * The signature is the enforcement mechanism for the rule at the top of this file: a
 * caller cannot accidentally let a database failure escape into a request handler, because
 * there is nothing to catch. Genuine SQL mistakes are still visible — they are logged with
 * the failing statement — they just do not reach the client.
 */
export async function tryQuery<T extends pg.QueryResultRow>(
  sql: string,
  params: unknown[] = [],
): Promise<pg.QueryResult<T> | null> {
  const active = getPool();
  if (!active) return null;

  try {
    return await active.query<T>(sql, params);
  } catch (error) {
    console.error(
      `db: query failed: ${error instanceof Error ? error.message : 'unknown error'}`
        + ` — statement: ${sql.replace(/\s+/g, ' ').slice(0, 120)}`,
    );
    return null;
  }
}

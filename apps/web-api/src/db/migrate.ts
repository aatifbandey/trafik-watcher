import '../env.js';

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { sslOption } from './pool.js';

/**
 * Applies schema.sql. Run with `pnpm --filter web-api db:migrate`.
 *
 * Separate from the server's startup on purpose. Applying DDL on boot means every Cloud
 * Run cold start races every other cold start to alter the same table, and a schema change
 * then ships silently with a deploy instead of being a step someone ran and watched.
 *
 * It builds its own single connection rather than using pool.ts, for two reasons. A
 * migration is one long transaction on one connection, so a pool sized for many short
 * serverless requests is the wrong shape. And pool.ts swallows its errors by design, which
 * is the exact opposite of what a migration needs: this must exit non-zero and say what
 * broke.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Prefer DIRECT_DATABASE_URL, fall back to DATABASE_URL.
 *
 * Hosted Postgres gives out two strings for the same database: a pooled one, which is what
 * the running API wants because it opens and drops connections constantly, and a direct one
 * for migrations, dumps and anything else needing a real session. On Neon the pooled
 * hostname carries a `-pooler` suffix; on Supabase the pooled endpoint is port 6543.
 *
 * Reading both here means .env can hold each one under an obvious name and this just picks
 * the right one, instead of the right string having to be remembered and pasted in front of
 * the command every time the schema changes.
 */
const CONNECTION_STRING = process.env.DIRECT_DATABASE_URL || process.env.DATABASE_URL || '';
const USING_DIRECT = Boolean(process.env.DIRECT_DATABASE_URL);

function looksPooled(connectionString: string): boolean {
  return /-pooler\./.test(connectionString) || /:6543\b/.test(connectionString);
}

async function main(): Promise<void> {
  if (!CONNECTION_STRING) {
    console.error(
      'Neither DIRECT_DATABASE_URL nor DATABASE_URL is set. Add one to the repo-root .env '
        + '(see .env.example) and retry.',
    );
    process.exit(1);
  }

  // A warning rather than a refusal: a pooled connection will usually run this schema
  // fine, and refusing outright would block someone who only has the one string. But the
  // failure it can cause is obscure enough to be worth naming up front.
  if (!USING_DIRECT && looksPooled(CONNECTION_STRING)) {
    console.warn(
      'Warning: DATABASE_URL looks like a pooled connection. Migrations should use the '
        + 'direct one — set DIRECT_DATABASE_URL to the same string without "-pooler" in the '
        + 'hostname (Neon), or on port 5432 instead of 6543 (Supabase). Continuing anyway.',
    );
  }

  const client = new pg.Client({
    connectionString: CONNECTION_STRING,
    // The connection string's own sslmode governs; see the explanation in pool.ts.
    ssl: sslOption(CONNECTION_STRING),
  });

  // Resolved against this module's own location rather than cwd, because pnpm runs the
  // script from the package directory while the deployed container runs from /app.
  const schemaPath = path.join(__dirname, 'schema.sql');
  const sql = await fs.readFile(schemaPath, 'utf8');

  try {
    await client.connect();
  } catch (error) {
    console.error(
      `Could not connect: ${error instanceof Error ? error.message : 'unknown error'}`,
    );
    process.exit(1);
  }

  try {
    // One transaction for the whole file: a half-applied schema is worse than none, since
    // the next run's `if not exists` guards would skip the parts that did land and leave
    // the gap in place permanently.
    await client.query('begin');
    await client.query(sql);
    await client.query('commit');
    console.log(`db: applied ${path.basename(schemaPath)}`);
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    console.error(
      `db: migration failed and was rolled back: ${
        error instanceof Error ? error.message : 'unknown error'
      }`,
    );
    process.exit(1);
  } finally {
    await client.end();
  }
}

void main();

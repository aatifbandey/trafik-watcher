import '../env.js';

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { databaseConfigured, getPool } from './pool.js';

/**
 * Applies schema.sql. Run with `pnpm --filter web-api db:migrate`.
 *
 * Separate from the server's startup on purpose. Applying DDL on boot means every Cloud
 * Run cold start races every other cold start to alter the same table, and a schema change
 * then ships silently with a deploy instead of being a step someone ran and watched.
 *
 * This one deliberately does not use `tryQuery`: a migration that fails must exit non-zero
 * and say so, which is the opposite of the swallow-and-continue rule the request path
 * follows.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));

async function main(): Promise<void> {
  if (!databaseConfigured()) {
    console.error(
      'DATABASE_URL is not set. Add it to the repo-root .env (see .env.example) and retry.',
    );
    process.exit(1);
  }

  const pool = getPool();
  if (!pool) {
    console.error('Could not create a connection pool.');
    process.exit(1);
  }

  // Resolved against this module's own location rather than cwd, because pnpm runs the
  // script from the package directory while the deployed container runs from /app.
  const schemaPath = path.join(__dirname, 'schema.sql');
  const sql = await fs.readFile(schemaPath, 'utf8');

  const client = await pool.connect();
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
    client.release();
    await pool.end();
  }
}

void main();

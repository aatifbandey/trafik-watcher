// Executes schema.sql and the repository's statements against an in-memory Postgres
// (pg-mem), so the SQL is run rather than merely eyeballed. Needs no real database.
// Run with `pnpm --filter web-api test:db`.
//
// pg-mem is not Postgres, and two gaps are worked around below: it has no `~` regex
// operator, and it accepts `FILTER` on an aggregate but ignores it. Both constructs are
// valid Postgres; where one is skipped here, the comment says how it was checked instead.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { newDb } from 'pg-mem';
import { monotonicFactory } from 'ulid';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

let pass = 0;
let fail = 0;
function check(name: string, got: unknown, want: unknown) {
  const g = JSON.stringify(got);
  const w = JSON.stringify(want);
  if (g === w) { pass += 1; console.log(`  PASS  ${name}`); }
  else { fail += 1; console.log(`  FAIL  ${name}\n          got:  ${g}\n          want: ${w}`); }
}
function ok(name: string, got: boolean) {
  if (got) { pass += 1; console.log(`  PASS  ${name}`); }
  else { fail += 1; console.log(`  FAIL  ${name}`); }
}

const nextId = monotonicFactory();

const db = newDb();
const rawSchema = await fs.readFile(path.join(__dirname, 'schema.sql'), 'utf8');

// Two constructs are stripped before pg-mem sees them, because pg-mem does not implement
// them. Both are valid Postgres and both were confirmed by parsing this same file with
// Postgres's own grammar via libpg-query (CreateStmt, 3x IndexStmt, AlterTableStmt):
//
//   1. `check (id ~ '...')` — pg-mem has no POSIX regex operator. (Its "probably not a
//      pg-mem error" hint is wrong here; `text ~ text` is a real operator.) The pattern
//      itself is covered by the alphabet test in violationsRepository.test.mts, which uses
//      the identical expression.
//   2. `alter table ... enable row level security` — pg-mem cannot parse it. Its effect is
//      not testable here anyway: it denies rows to roles that do not bypass RLS, and
//      pg-mem has no role system.
/**
 * Comments go first, before anything tries to reason about statements.
 *
 * Learned the hard way: the strip below matches an ALTER with `[^;]*`, and a `--` comment
 * inside that statement contained a semicolon ("a single uncorroborated read; none is ever
 * promoted"). Real Postgres ignores a semicolon in a comment, so the schema applied fine
 * against Neon while this test saw the statement end mid-comment and fed pg-mem a fragment.
 *
 * Removing comments first makes the rest robust to however the prose is written, which is
 * the right trade — the alternative was banning semicolons from comments, which constrains
 * the explanation to suit the test.
 */
const uncommented = rawSchema.replace(/--[^\n]*/g, '');

const withoutCheck = uncommented.replace(/ check \(id ~ '[^']*'\)/, '');
ok('the id CHECK constraint was present and stripped for pg-mem', withoutCheck !== uncommented);

const withoutRls = withoutCheck.replace(
  /alter table violations enable row level security;/,
  '',
);
ok('the RLS statement was present and stripped for pg-mem', withoutRls !== withoutCheck);

//   3. `alter table ... add column if not exists` — pg-mem cannot parse it either. The
//      post-ship column additions are folded into the CREATE for this run, so the column
//      set below is still checked; that the ALTER form works on real Postgres is confirmed
//      by live.verify.mts, which counts the columns against the actual catalog.
const schema = withoutRls
  .replace(/alter table violations\s+[^;]*add column if not exists[^;]*;/g, '')
  .replace(
    /debug jsonb not null default '\{\}'::jsonb/,
    "debug jsonb not null default '{}'::jsonb,\n  plate_unverified text,\n  plate_alternates jsonb not null default '[]'::jsonb",
  );
ok('the post-ship ALTER was present and folded in for pg-mem', schema !== withoutRls);

console.log('\nschema.sql execution');
try {
  db.public.none(schema);
  pass += 1;
  console.log('  PASS  schema applies');
} catch (error) {
  fail += 1;
  console.log(`  FAIL  schema applies: ${(error as Error).message}`);
}

// NOTE: idempotence is not tested here. `create table if not exists` on an existing table
// makes pg-mem complain that its planner did not consume the column constraints, which is
// a limitation of pg-mem's no-op path rather than anything about the statement. Real
// Postgres skips the statement entirely. Verified instead by running db:migrate twice.

console.log('\ncolumns');
const cols = db.public.many(
  `select column_name, data_type, is_nullable from information_schema.columns
    where table_name = 'violations' order by ordinal_position`,
) as Array<{ column_name: string; data_type: string; is_nullable: string }>;

const byName = new Map(cols.map((c) => [c.column_name, c]));
const expected = [
  'id', 'created_at', 'captured_at', 'duration_ms', 'captured_by',
  'latitude', 'longitude', 'location_accuracy_m',
  'violation', 'reasons', 'helmet_checked', 'helmet', 'person_count', 'max_riders',
  'confidence', 'plate', 'plate_source', 'plate_discarded', 'plate_unverified', 'plate_alternates',
  'frame_count', 'rider_frame_indexes', 'violation_frame_indexes', 'plate_frame_index',
  'file_url_path', 'thumbnail_path', 'summary', 'model_notes', 'debug',
];
check('every expected column exists', expected.filter((c) => !byName.has(c)), []);
check('no unexpected columns', cols.map((c) => c.column_name).filter((c) => !expected.includes(c)), []);

// Nullability is tested behaviourally, by writing nulls and reading them back, rather than
// from information_schema — pg-mem does not populate is_nullable. Behaviour is the contract
// that matters anyway: these are the columns where null means "not known", and a NOT NULL
// on any of them would force a default that asserts something false.
console.log('\nnullability (null means "not known", never zero or false)');
const nullableId = nextId();
db.public.none(
  `insert into violations
     (id, violation, helmet_checked, helmet, person_count, plate, plate_frame_index,
      latitude, longitude, captured_at, confidence, frame_count, summary, model_notes,
      file_url_path, thumbnail_path, duration_ms, location_accuracy_m, max_riders,
      plate_source)
   values ('${nullableId}', false, false, null, null, null, null, null, null, null, null,
           null, null, null, null, null, null, null, null, null)`,
);
const nulls = db.public.one(
  `select helmet, person_count, plate, plate_frame_index, latitude, longitude,
          captured_at, confidence, max_riders, plate_source
     from violations where id = '${nullableId}'`,
) as Record<string, unknown>;
for (const [column, value] of Object.entries(nulls)) {
  ok(`${column} accepts null`, value === null);
}

console.log('\ninsert (the repository\'s real statement)');
const insertSql = `insert into violations (
       id, captured_at, duration_ms, captured_by,
       latitude, longitude, location_accuracy_m,
       violation, reasons, helmet_checked, helmet, person_count, max_riders, confidence,
       plate, plate_source, plate_discarded,
       frame_count, rider_frame_indexes, violation_frame_indexes, plate_frame_index,
       file_url_path, thumbnail_path, summary, model_notes, debug
     ) values (
       $1, $2, $3, $4,
       $5, $6, $7,
       $8, $9, $10, $11, $12, $13, $14,
       $15, $16, $17,
       $18, $19, $20, $21,
       $22, $23, $24, $25, $26
     )
     returning id`;

// Column list and placeholder list must be the same length, or Postgres rejects the
// statement at parse time. Counting them here catches a mismatch introduced by an edit.
const columnCount = insertSql.split('values')[0].split(',').length;
const placeholderCount = new Set(insertSql.match(/\$\d+/g)).size;
check('insert column count matches placeholder count', columnCount, placeholderCount);
check('placeholders are $1..$26 with no gaps', placeholderCount, 26);

const firstId = nextId();
const row = db.public.one(
  insertSql
    .replace('$1', `'${firstId}'`)
    .replace('$2', `'2026-11-28T10:00:00Z'`)
    .replace('$3', '12000')
    .replace('$4', `'admin'`)
    .replace('$5', '28.613900')
    .replace('$6', '77.209000')
    .replace('$7', '8.5')
    .replace('$8', 'true')
    .replace('$9', `array['no-helmet']::text[]`)
    .replace('$10', 'true')
    .replace('$11', 'false')
    .replace('$12', '2')
    .replace('$13', '2')
    .replace('$14', '0.91')
    .replace('$15', `'UNV 802'`)
    .replace('$16', `'plate-stage'`)
    .replace('$17', 'false')
    .replace('$18', '8')
    .replace('$19', `array[2,3,4]::int[]`)
    .replace('$20', `array[2,4]::int[]`)
    .replace('$21', '3')
    .replace('$22', `'gs://bucket/clip.mp4'`)
    .replace('$23', `'gs://bucket/thumb.jpg'`)
    .replace('$24', `'Vehicle UNV 802: riding without a helmet.'`)
    .replace('$25', `'A rider with no helmet.'`)
    .replace('$26', `'{"yolo":{"framesSampled":8}}'::jsonb`),
) as { id: string };

check('insert returns the id it was given', row.id.trim(), firstId);

const stored = db.public.one(
  `select id, violation, reasons, plate, plate_frame_index,
          rider_frame_indexes, violation_frame_indexes, frame_count,
          latitude, longitude, captured_by, summary, debug
     from violations where id = '${firstId}'`,
) as Record<string, unknown>;

check('reasons round-trips as an array', stored.reasons, ['no-helmet']);
check('rider_frame_indexes round-trips', stored.rider_frame_indexes, [2, 3, 4]);
check('violation_frame_indexes round-trips', stored.violation_frame_indexes, [2, 4]);
check('plate_frame_index round-trips', stored.plate_frame_index, 3);
check('plate round-trips', stored.plate, 'UNV 802');
check('captured_by round-trips', stored.captured_by, 'admin');
check('debug round-trips as JSON', (stored.debug as { yolo: { framesSampled: number } }).yolo.framesSampled, 8);

console.log('\ndefaults and constraints');
// Arrays must default to empty, not null: a null array would break every consumer that
// iterates it without a guard.
const minimalId = nextId();
db.public.none(
  `insert into violations (id, violation, helmet_checked)
     values ('${minimalId}', false, false)`,
);
const minimal = db.public.one(
  `select reasons, rider_frame_indexes, violation_frame_indexes, plate_discarded,
          captured_by, debug, plate, person_count, created_at
     from violations where id = '${minimalId}'`,
) as Record<string, unknown>;
check('reasons defaults to empty array', minimal.reasons, []);
check('rider_frame_indexes defaults to empty array', minimal.rider_frame_indexes, []);
check('violation_frame_indexes defaults to empty array', minimal.violation_frame_indexes, []);
check('plate_discarded defaults to false', minimal.plate_discarded, false);
check('captured_by defaults to admin', minimal.captured_by, 'admin');
check('debug defaults to empty object', minimal.debug, {});
check('plate defaults to null', minimal.plate, null);
check('person_count defaults to null', minimal.person_count, null);
ok('created_at is set by default', minimal.created_at !== null && minimal.created_at !== undefined);

// A duplicate id must be rejected, or two clips could overwrite each other.
let duplicateRejected = false;
try {
  db.public.none(`insert into violations (id, violation, helmet_checked)
                    values ('${minimalId}', true, true)`);
} catch { duplicateRejected = true; }
ok('duplicate id is rejected by the primary key', duplicateRejected);

// violation is NOT NULL: a row that cannot say whether a rule broke is not a report.
let nullViolationRejected = false;
try {
  db.public.none(`insert into violations (id, violation, helmet_checked)
                    values ('${nextId()}', null, false)`);
} catch { nullViolationRejected = true; }
ok('null violation is rejected', nullViolationRejected);

console.log('\nordering and pagination (the ULID property the dashboard relies on)');
const batch = Array.from({ length: 50 }, () => nextId());
for (const id of batch) {
  db.public.none(`insert into violations (id, violation, helmet_checked)
                    values ('${id}', true, true)`);
}
const ordered = (db.public.many(
  `select id from violations where violation order by id desc limit 10`,
) as Array<{ id: string }>).map((r) => r.id.trim());
check('order by id desc returns newest first', ordered, batch.slice(-10).reverse());

// Keyset pagination: the second page must continue from the cursor with no overlap.
const cursor = ordered[ordered.length - 1];
const page2 = (db.public.many(
  `select id from violations where violation and id < '${cursor}' order by id desc limit 10`,
) as Array<{ id: string }>).map((r) => r.id.trim());
check('keyset page 2 continues without overlap', page2, batch.slice(-20, -10).reverse());
ok('no row appears on both pages', page2.every((id) => !ordered.includes(id)));

console.log('\nlist query excludes debug');
const listed = db.public.many(
  `select id, created_at, captured_at, duration_ms, captured_by,
          latitude, longitude, location_accuracy_m,
          violation, reasons, helmet_checked, helmet, person_count, max_riders, confidence,
          plate, plate_source, plate_discarded,
          frame_count, rider_frame_indexes, violation_frame_indexes, plate_frame_index,
          file_url_path, thumbnail_path, summary, model_notes
     from violations order by id desc limit 5`,
) as Array<Record<string, unknown>>;
ok('list query runs', listed.length === 5);
ok('debug is not in the list payload', !Object.keys(listed[0]).includes('debug'));

console.log('\ncounts query (what the dashboard refresh calls)');
// Mixed rows so the filters have something to exclude.
for (let i = 0; i < 7; i += 1) {
  db.public.none(`insert into violations (id, violation, helmet_checked)
                    values ('${nextId()}', false, true)`);
}
// pg-mem accepts `count(*) filter (where ...)` but silently IGNORES the filter, returning
// the unfiltered count — so the real statement cannot be verified here. FILTER is standard
// SQL and has been in Postgres since 9.4; its syntax is confirmed by parsing the real
// statement with Postgres's own grammar (libpg-query) in the companion check. What is
// tested here is the arithmetic the endpoint depends on, written in a form pg-mem does
// evaluate, so a wrong window or predicate would still show up.
try {
  const counts = db.public.one(
    `select count(*) as total,
            sum(case when violation then 1 else 0 end) as violations,
            sum(case when violation and created_at > now() - interval '24 hours'
                     then 1 else 0 end) as last24h,
            max(id) as latest_id
       from violations where true`,
  ) as Record<string, unknown>;

  const total = Number(counts.total);
  const violations = Number(counts.violations);
  const last24h = Number(counts.last24h);

  // 1 full insert + 50 ordering batch = 51 violations; 1 minimal + 1 nullable + 7 clean
  // = 9 non-violations; 60 rows in all.
  check('total counts every row', total, 60);
  check('violations counts only the violation rows', violations, 51);
  // Everything was inserted moments ago, so the 24h window must contain all of them. This
  // is the check that catches a timezone or interval mistake: a wrong window silently
  // returns 0 and the dashboard reports "no violations today" on a day full of them.
  check('last24h includes rows created just now', last24h, violations);
  ok('latestId looks like a ULID',
    typeof counts.latest_id === 'string' && counts.latest_id.length === 26);
  // count() arrives as a string from node-postgres (bigint); the repository is what parses
  // it. Confirm that parse yields finite numbers rather than assuming the driver narrowed.
  ok('counts parse to finite numbers',
    [total, violations, last24h].every((n) => Number.isFinite(n)));
} catch (error) {
  fail += 1;
  console.log(`  FAIL  counts query: ${(error as Error).message}`);
}

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail === 0 ? 0 : 1);

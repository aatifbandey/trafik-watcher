// Verifies against a REAL database what pg-mem could not execute: the regex CHECK, the
// aggregate FILTER clause, RLS state, and the catalog's own view of types and nullability.
// Connects with DATABASE_URL — the pooled string the API itself uses — so the path under
// test is the one that runs in production.
//
// Writes exactly one row and deletes it again. Prints no secrets.
//
// Needs DATABASE_URL, so it is NOT part of `pnpm test`. Run it with
// `pnpm --filter web-api db:verify` after a schema change or against a new database.
import '../env.js';
import { monotonicFactory } from 'ulid';
import { getPool, tryQuery } from './pool.js';

let pass = 0;
let fail = 0;
function ok(name: string, got: boolean, detail = '') {
  if (got) { pass += 1; console.log(`  PASS  ${name}`); }
  else { fail += 1; console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`); }
}
function eq(name: string, got: unknown, want: unknown) {
  ok(name, JSON.stringify(got) === JSON.stringify(want), `got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
}

const nextId = monotonicFactory();

console.log('\nconnectivity (via the pooled string the API uses)');
const version = await tryQuery<{ v: string }>('select version() as v');
ok('connected', version !== null);
console.log(`  server: ${version?.rows[0]?.v.split(' ').slice(0, 2).join(' ') ?? 'unknown'}`);

console.log('\ntable and columns, from the real catalog');
const cols = await tryQuery<{ column_name: string; data_type: string; is_nullable: string }>(
  `select column_name, data_type, is_nullable from information_schema.columns
    where table_name = 'violations' and table_schema = 'public'
    order by ordinal_position`,
);
const byName = new Map((cols?.rows ?? []).map((c) => [c.column_name, c]));
eq('28 columns', cols?.rows.length, 28);

// pg-mem could not answer these; the real catalog can.
ok('id is text, not bpchar', byName.get('id')?.data_type === 'text', byName.get('id')?.data_type);
ok('violation is NOT NULL', byName.get('violation')?.is_nullable === 'NO');
ok('helmet_checked is NOT NULL', byName.get('helmet_checked')?.is_nullable === 'NO');
ok('helmet IS nullable', byName.get('helmet')?.is_nullable === 'YES');
ok('person_count IS nullable', byName.get('person_count')?.is_nullable === 'YES');
ok('plate IS nullable', byName.get('plate')?.is_nullable === 'YES');
ok('latitude IS nullable', byName.get('latitude')?.is_nullable === 'YES');
ok('latitude is numeric', byName.get('latitude')?.data_type === 'numeric');
ok('debug is jsonb', byName.get('debug')?.data_type === 'jsonb');
ok('reasons is an array', byName.get('reasons')?.data_type === 'ARRAY');

console.log('\nindexes');
const indexes = await tryQuery<{ indexname: string }>(
  `select indexname from pg_indexes where tablename = 'violations' order by indexname`,
);
const names = (indexes?.rows ?? []).map((r) => r.indexname);
ok('partial violation index exists', names.includes('violations_violation_id_idx'));
ok('plate index exists', names.includes('violations_plate_idx'));
ok('captured_at index exists', names.includes('violations_captured_at_idx'));
ok('primary key exists', names.some((n) => n.includes('pkey')));

console.log('\nrow-level security');
const rls = await tryQuery<{ relrowsecurity: boolean }>(
  `select relrowsecurity from pg_class where relname = 'violations'`,
);
ok('RLS is enabled', rls?.rows[0]?.relrowsecurity === true);
const policies = await tryQuery<{ count: string }>(
  `select count(*) as count from pg_policies where tablename = 'violations'`,
);
eq('no policies, so non-owners get nothing', policies?.rows[0]?.count, '0');
// The whole mechanism rests on the connecting role owning the table. If that is ever false,
// the API will store rows and list none.
const owner = await tryQuery<{ same: boolean }>(
  `select pg_get_userbyid(relowner) = current_user as same
     from pg_class where relname = 'violations'`,
);
ok('the API connects as the table owner, so it bypasses RLS', owner?.rows[0]?.same === true);

console.log('\nthe regex CHECK (pg-mem has no ~ operator)');
const badIds: Array<[string, string]> = [
  ['too short', 'ABC'],
  ['too long', '0'.repeat(27)],
  ['lowercase', '01jdq8s7f3k9m2p5r8t1v4w6x0'],
  ['excluded letter I', '01JDQ8S7F3K9M2P5R8T1V4W6XI'],
  ['excluded letter L', '01JDQ8S7F3K9M2P5R8T1V4W6XL'],
  ['excluded letter O', '01JDQ8S7F3K9M2P5R8T1V4W6XO'],
  ['excluded letter U', '01JDQ8S7F3K9M2P5R8T1V4W6XU'],
  ['a hyphen', '01JDQ8S7F3K9M2P5R8T1V4W6X-'],
];
for (const [label, id] of badIds) {
  const result = await tryQuery(
    `insert into violations (id, violation, helmet_checked) values ($1, false, false)`,
    [id],
  );
  // tryQuery returns null when the statement was rejected, which is the pass here.
  ok(`rejects ${label}`, result === null);
}

console.log('\na real round trip');
const id = nextId();
const inserted = await tryQuery<{ id: string }>(
  `insert into violations
     (id, violation, reasons, helmet_checked, person_count, plate, plate_frame_index,
      rider_frame_indexes, violation_frame_indexes, frame_count, latitude, longitude, debug)
   values ($1, true, $2, true, 3, $3, 3, $4, $5, 8, $6, $7, $8)
   returning id`,
  [id, ['no-helmet', 'overloaded'], 'UNV 802', [2, 3, 4], [2, 4], 28.6139, 77.209,
    JSON.stringify({ plateStage: { candidates: [{ plateWidthPx: 98 }] } })],
);
eq('insert returns the ULID unpadded', inserted?.rows[0]?.id, id);

const read = await tryQuery<Record<string, unknown>>(
  `select id, reasons, rider_frame_indexes, violation_frame_indexes, plate,
          plate_frame_index, latitude, longitude, debug
     from violations where id = $1`,
  [id],
);
const row = read?.rows[0];
eq('id round-trips with no padding', row?.id, id);
eq('text[] round-trips', row?.reasons, ['no-helmet', 'overloaded']);
eq('int[] round-trips', row?.rider_frame_indexes, [2, 3, 4]);
eq('evidence frames round-trip', row?.violation_frame_indexes, [2, 4]);
eq('plate round-trips', row?.plate, 'UNV 802');
// numeric comes back as a string, which is why the dashboard type says so.
eq('latitude keeps its precision as a string', row?.latitude, '28.613900');
eq('longitude keeps its precision', row?.longitude, '77.209000');
eq(
  'jsonb round-trips and is queryable',
  (row?.debug as { plateStage: { candidates: Array<{ plateWidthPx: number }> } })
    .plateStage.candidates[0].plateWidthPx,
  98,
);

// The query the plate-tuning loop depends on: reach into debug by path.
const jsonPath = await tryQuery<{ width: number }>(
  `select (debug #>> '{plateStage,candidates,0,plateWidthPx}')::int as width
     from violations where id = $1`,
  [id],
);
eq('jsonb path query works', jsonPath?.rows[0]?.width, 98);

console.log('\nthe counts query (pg-mem silently ignored FILTER)');
// Scoped to the one row this script wrote, not to the whole table.
//
// These assertions used to expect an empty database, which made the script usable exactly
// once — the first real reports to arrive turned three passes into three failures that said
// nothing about the schema. What is under test is that FILTER actually filters, and that is
// testable against a known row no matter what else is stored.
const counts = await tryQuery<{
  total: string; mine: string; mine24h: string; latest_id: string | null;
}>(
  `select count(*) as total,
          count(*) filter (where id = $1) as mine,
          count(*) filter (where id = $1 and created_at > now() - interval '24 hours')
            as mine24h,
          max(id) filter (where violation) as latest_id
     from violations`,
  [id],
);
const c = counts?.rows[0];
ok('FILTER runs at all', c !== undefined);
// The proof FILTER is honoured: an unfiltered count would return every row here, which is
// exactly how pg-mem failed this silently.
eq('FILTER narrows to the one test row', c?.mine, '1');
ok('…and the unfiltered total is larger or equal', Number(c?.total) >= 1);
eq('the interval window includes a row written just now', c?.mine24h, '1');
// The test row is a violation and ULIDs sort by time, so it must be the newest one.
eq('latestId is the row just written', c?.latest_id, id);
ok('counts arrive as strings, as the repository assumes', typeof c?.total === 'string');

console.log('\ncleanup');
const before = Number(c?.total);
const deleted = await tryQuery(`delete from violations where id = $1`, [id]);
ok('test row deleted', deleted !== null);
const remaining = await tryQuery<{ count: string }>(`select count(*) as count from violations`);
// One fewer than before, rather than zero: this script must not care how many real reports
// are stored, and must never look like it expects to be run against an empty table.
eq('exactly the test row was removed', Number(remaining?.rows[0]?.count), before - 1);
const gone = await tryQuery<{ c: string }>(
  'select count(*) as c from violations where id = $1', [id],
);
eq('and it is really gone', gone?.rows[0]?.c, '0');

console.log(`\n${pass} passed, ${fail} failed\n`);
await getPool()?.end();
process.exit(fail === 0 ? 0 : 1);

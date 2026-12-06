// Checks the DB layer's pure logic — ids, input validation, summaries, plate consensus.
// Needs no database. Run with `pnpm --filter web-api test:db`.
//
// Deliberately does NOT import ../env.js, so a DATABASE_URL in the repo-root .env cannot
// turn this into a run against a real database.
import { monotonicFactory } from 'ulid';
import {
  asCoordinate,
  asNumber,
  asText,
  asTimestamp,
  buildSummary,
  recordViolation,
} from './violationsRepository.js';
import { boxOverlapFraction, consensus, containedFraction } from '../services/plateReaderService.js';
import { parsePlate } from '../services/visionService.js';
import { decideViolation } from '../services/analysisService.js';
import { databaseConfigured, sslOption } from './pool.js';
import type { ContentAnalysis } from '../services/analysisService.js';

let pass = 0;
let fail = 0;

function check(name: string, got: unknown, want: unknown): void {
  const g = JSON.stringify(got);
  const w = JSON.stringify(want);
  if (g === w) {
    pass += 1;
    console.log(`  PASS  ${name}`);
  } else {
    fail += 1;
    console.log(`  FAIL  ${name}\n          got:  ${g}\n          want: ${w}`);
  }
}

function truthy(name: string, got: boolean): void {
  if (got) { pass += 1; console.log(`  PASS  ${name}`); }
  else { fail += 1; console.log(`  FAIL  ${name}`); }
}

// ---------------------------------------------------------------- ULID
console.log('\nULID');
const next = monotonicFactory();
const ids = Array.from({ length: 2000 }, () => next());

check('length is 26', new Set(ids.map((id) => id.length)).size === 1 && ids[0].length === 26, true);
truthy('all unique', new Set(ids).size === ids.length);
// The property the dashboard's ordering depends on: lexicographic sort == insertion order,
// even for the thousands generated inside a single millisecond.
truthy(
  'sorts lexicographically in insertion order',
  ids.every((id, i) => i === 0 || id > ids[i - 1]),
);
truthy('Crockford alphabet only', ids.every((id) => /^[0-9A-HJKMNP-TV-Z]{26}$/.test(id)));

// ---------------------------------------------------------------- validators
console.log('\nValidators (untrusted client meta)');
check('asNumber accepts number', asNumber(12.5), 12.5);
check('asNumber accepts numeric string', asNumber('42'), 42);
check('asNumber rejects NaN', asNumber(NaN), null);
check('asNumber rejects Infinity', asNumber(Infinity), null);
check('asNumber rejects empty string', asNumber(''), null);
check('asNumber rejects word', asNumber('abc'), null);
check('asNumber rejects object', asNumber({}), null);
check('asNumber rejects null', asNumber(null), null);

check('asCoordinate lat in range', asCoordinate(28.6139, 90), 28.6139);
check('asCoordinate lat out of range', asCoordinate(91, 90), null);
check('asCoordinate lng in range', asCoordinate(-177.5, 180), -177.5);
check('asCoordinate lng out of range', asCoordinate(181, 180), null);
check('asCoordinate rejects junk', asCoordinate('north', 90), null);

check('asText trims', asText('  MH12AB1234  '), 'MH12AB1234');
check('asText rejects blank', asText('   '), null);
check('asText rejects non-string', asText(99), null);
truthy('asText caps length at 200', (asText('x'.repeat(5000)) ?? '').length === 200);

const now = new Date();
check('asTimestamp accepts ISO now', asTimestamp(now.toISOString())?.getTime(), now.getTime());
check('asTimestamp rejects garbage', asTimestamp('not-a-date'), null);
check('asTimestamp rejects non-string', asTimestamp(1700000000), null);
// A device clock years out would otherwise park rows at the ends of every date-sorted view.
check('asTimestamp rejects far future', asTimestamp('2099-01-01T00:00:00Z'), null);
check('asTimestamp rejects far past', asTimestamp('1970-01-01T00:00:00Z'), null);

// ---------------------------------------------------------------- summary
console.log('\nbuildSummary');
const base: ContentAnalysis = {
  human: true, ridingVehicle: true, helmet: false, violation: false, helmetChecked: true,
  personCount: 1, maxRiders: 2, overloaded: false, plate: null, plateDiscarded: false,
  plateSource: 'none', plateUnverified: null, plateAlternates: [], violationReasons: [], confidence: 0.9, analysis: '',
  riderFrameIndexes: [], visionFrameIndexes: [], plateFrameIndex: null, debug: {},
};

check('no rider', buildSummary({ ...base, ridingVehicle: false }),
  'No rider on a vehicle was found in this clip, so nothing was assessed.');
check('unchecked', buildSummary({ ...base, helmetChecked: false }),
  'Unidentified vehicle: rider found, but the helmet check did not complete — not assessed.');
check('clean with plate', buildSummary({ ...base, plate: 'UNV 802' }),
  'Vehicle UNV 802: no violation found.');
check('no helmet', buildSummary({
  ...base, plate: 'UNV 802', violation: true, violationReasons: ['no-helmet'],
}), 'Vehicle UNV 802: riding without a helmet.');
check('overloaded', buildSummary({
  ...base, violation: true, violationReasons: ['overloaded'], personCount: 3, overloaded: true,
}), 'Unidentified vehicle: 3 people on one two-wheeler (limit 2).');
check('both rules', buildSummary({
  ...base, plate: 'MH12AB1234', violation: true,
  violationReasons: ['no-helmet', 'overloaded'], personCount: 3, overloaded: true,
}), 'Vehicle MH12AB1234: riding without a helmet and 3 people on one two-wheeler (limit 2).');
// Overloaded without a count must not render "null people".
check('overloaded, count unknown', buildSummary({
  ...base, violation: true, violationReasons: ['overloaded'], personCount: null,
}), 'Unidentified vehicle: more riders than the limit allows.');

// ---------------------------------------------------------------- consensus readIndex
console.log('\nconsensus readIndex (frame attribution)');
const read = (plate: string | null, confidence = 0.9, ok = true) =>
  ({ ok, plate, confidence } as never);

check('two agree -> index of higher confidence',
  consensus([read('AB 123', 0.7), read('AB 123', 0.95)]),
  { plate: 'AB 123', agreement: 2, readIndex: 1, unverified: null });
check('separator variants are the same plate',
  consensus([read('AB123', 0.6), read('AB 123', 0.99)]),
  { plate: 'AB 123', agreement: 2, readIndex: 1, unverified: null });

// Changed deliberately, after a wrong plate reached a report. A single read used to be
// accepted when it was the only one available, which made the least corroborated case the
// one with no corroboration requirement. It is now surfaced as `unverified` and withheld
// from `plate`.
check('a single read is NOT accepted, only surfaced as unverified',
  consensus([read('AB 123', 0.8)]),
  { plate: null, agreement: 1, readIndex: null, unverified: 'AB 123' });
check('a null elsewhere does not rescue a lone read',
  consensus([read(null, 0, false), read('AB 123', 0.8)]),
  { plate: null, agreement: 1, readIndex: null, unverified: 'AB 123' });

// A tie must be refused, never resolved by iteration order. Real footage produced exactly
// this: two reads of 04CY2095 against two of 04CV2095, one character apart.
check('a 2-2 tie is refused, not decided by ordering',
  consensus([read('AB 123', 0.9), read('AB 123', 0.8), read('AB 124', 0.7), read('AB 124', 0.6)]),
  { plate: null, agreement: 2, readIndex: null, unverified: 'AB 123' });
// Order must not change the outcome — the old code would have returned the first group.
check('…and the reverse order gives the same refusal',
  consensus([read('AB 124', 0.7), read('AB 124', 0.6), read('AB 123', 0.9), read('AB 123', 0.8)]),
  { plate: null, agreement: 2, readIndex: null, unverified: 'AB 124' });
check('a clear majority still wins over a tie-less runner-up',
  consensus([read('AB 123', 0.8), read('AB 123', 0.9), read('AB 124', 0.95)]),
  { plate: 'AB 123', agreement: 2, readIndex: 1, unverified: null });

// The guard that matters: one character apart is two different vehicles.
check('disagreement refused, best offered as unverified',
  consensus([read('AB 123', 0.9), read('AB 124', 0.9), read('AB 125', 0.9)]),
  { plate: null, agreement: 1, readIndex: null, unverified: 'AB 123' });
// Two of three agreeing is enough; the odd one out does not veto.
check('majority of three is accepted',
  consensus([read('AB 123', 0.8), read('AB 124', 0.9), read('AB 123', 0.95)]),
  { plate: 'AB 123', agreement: 2, readIndex: 2, unverified: null });
check('no valid reads',
  consensus([read(null, 0, false), read(null, 0, false)]),
  { plate: null, agreement: 0, readIndex: null, unverified: null });
// Identical confidence on identical plates: reduce keeps the first, so index 0.
check('tie on confidence resolves to the first',
  consensus([read('AB 123', 0.9), read('AB 123', 0.9)]),
  { plate: 'AB 123', agreement: 2, readIndex: 0, unverified: null });

// ---------------------------------------------------------------- safety
// The property the whole storage design rests on: a missing database, or a garbage payload
// from a client, must produce null rather than an exception — because by the time these run
// the caller is holding an analysis that cost real money and cannot be recomputed.
//
// Skipped when a DATABASE_URL is present in the environment, since these calls would then
// write rows into a real database instead of short-circuiting.
console.log('\nSafety: storage failures never throw');
if (databaseConfigured()) {
  console.log('  SKIP  DATABASE_URL is set; not writing to a real database');
} else {
  check('databaseConfigured() is false without DATABASE_URL', databaseConfigured(), false);
  const stored = await recordViolation({ analysis: base, clientMeta: {}, frameCount: 8 });
  check('recordViolation returns null rather than throwing', stored, null);
  const hostile = await recordViolation({
    analysis: base,
    clientMeta: {
      latitude: 'DROP TABLE violations', longitude: {}, capturedAt: [], capturedBy: 42,
    },
    frameCount: 8,
  });
  check('hostile clientMeta returns null rather than throwing', hostile, null);
}

// A plate must belong to the vehicle that was chosen, not merely be near it. Real footage
// put a car's registration on a scooter's report, because the car was inside the scooter's
// padded search region and a car's plate wins on confidence every time.
console.log('\ncontainedFraction (whose plate is it)');
const vehicle: [number, number, number, number] = [100, 100, 200, 200];
check('a plate fully inside the vehicle', containedFraction([120, 150, 180, 170], vehicle), 1);
check('a plate entirely outside', containedFraction([300, 300, 360, 320], vehicle), 0);
// The case that matters: a neighbouring vehicle's plate, caught by the search padding.
check('a plate just outside the box is not this vehicle\'s',
  containedFraction([210, 150, 270, 170], vehicle), 0);
// Half in, half out — a plate protruding below a two-wheeler's bodywork looks like this.
check('a plate straddling the bottom edge', containedFraction([120, 190, 180, 210], vehicle), 0.5);
check('a degenerate plate box scores zero', containedFraction([120, 150, 120, 150], vehicle), 0);
// Asymmetric by design: what matters is how much of the PLATE is inside the vehicle, not
// how much of the vehicle the plate covers.
truthy('a tiny plate inside a big vehicle is fully contained',
  containedFraction([150, 150, 155, 152], vehicle) === 1);

// Every value in these two lists came out of real footage. The fragments are what the
// models produced when they could see part of a plate; the real ones are what they produced
// when they could read it. The floor in parsePlate has to sit in the gap between them.
console.log('\nparsePlate length floor (fragment or plate)');
for (const fragment of ['2085', '6101', '5011', 'U2106', 'MP04C', 'AB', '12']) {
  check(`refuses the fragment ${fragment}`, parsePlate(fragment), null);
}
for (const plate of ['MP04CY2095', '04CY2095', 'TN 07 AL 1000', 'MH 12 AB 1234']) {
  check(`accepts the plate ${plate}`, parsePlate(plate), plate);
}
// Still refuses the things it always refused, for reasons other than length.
check('a non-answer of sufficient length is still refused', parsePlate('unreadable'), null);
check('prose is still refused', parsePlate('MH12AB1234 (partial)'), null);

// Alternates must be one per vehicle, not one per frame. Real footage produced two
// "alternatives" that were the same parked car from two frames — a choice with no answer.
console.log('\nboxOverlapFraction (is this the same vehicle)');
check('identical boxes', boxOverlapFraction([0, 0, 100, 100], [0, 0, 100, 100]), 1);
check('no overlap at all', boxOverlapFraction([0, 0, 50, 50], [200, 200, 250, 250]), 0);
// A parked vehicle drifting a few pixels between frames — must read as one vehicle.
truthy('a near-identical box is the same vehicle',
  boxOverlapFraction([0, 0, 100, 100], [4, 4, 104, 104]) >= 0.4);
// Two vehicles side by side, slightly touching — must read as two.
truthy('a barely-touching box is a different vehicle',
  boxOverlapFraction([0, 0, 100, 100], [90, 0, 190, 100]) < 0.4);
// Symmetric, unlike containment: neither box is privileged.
check('order does not matter',
  boxOverlapFraction([0, 0, 100, 100], [50, 50, 150, 150]),
  boxOverlapFraction([50, 50, 150, 150], [0, 0, 100, 100]));
check('a degenerate box overlaps nothing', boxOverlapFraction([5, 5, 5, 5], [0, 0, 100, 100]), 0);

// The only place this codebase accuses anyone of an offence, and the place it got it wrong:
// a parked motorcycle was reported for no-helmet because nothing asked whether anyone was
// riding it. Every case below is an accusation that must NOT be made.
console.log('\ndecideViolation (false accusations are the failure that matters)');
const facts = (over: Partial<Parameters<typeof decideViolation>[0]> = {}) =>
  decideViolation({
    visionOk: true, modelSaidViolation: true, personCount: 1, maxRiders: 2, parked: false,
    ...over,
  });

check('a rider with no helmet is a violation', facts().reasons, ['no-helmet']);
// The reported bug, in one line.
check('a PARKED bike is never a no-helmet violation',
  facts({ parked: true }).reasons, []);
check('nobody riding is never a violation, whatever the model said',
  facts({ personCount: 0 }).reasons, []);
check('an uncounted rider is not an accusation either',
  facts({ personCount: null }).reasons, []);
check('an unreachable model accuses nobody',
  facts({ visionOk: false }).reasons, []);
check('the model declining to call it a violation is respected',
  facts({ modelSaidViolation: false }).reasons, []);

check('three on a bike is overloaded', facts({ personCount: 3 }).reasons,
  ['no-helmet', 'overloaded']);
check('three on a PARKED bike is not overloaded',
  facts({ personCount: 3, parked: true }).reasons, []);
check('overloaded alone, helmets on',
  facts({ personCount: 3, modelSaidViolation: false }).reasons, ['overloaded']);
check('exactly at the limit is not overloaded',
  facts({ personCount: 2, modelSaidViolation: false }).reasons, []);
check('an uncounted rider cannot be overloaded',
  facts({ personCount: null, modelSaidViolation: false }).reasons, []);
// maxRiders is jurisdictional, so the threshold must come from the argument, not a constant.
check('a limit of 1 makes two riders overloaded',
  facts({ personCount: 2, maxRiders: 1, modelSaidViolation: false }).reasons, ['overloaded']);

// The connection string must govern TLS, not this code. Passing an `ssl` object would
// silently override whatever sslmode the URL asked for — which is how a connection carrying
// licence plates and locations ends up encrypted but unauthenticated.
console.log('\nTLS: the connection string decides');
check('sslmode=require is left alone',
  sslOption('postgresql://u:p@ep-x-pooler.ap-southeast-1.aws.neon.tech/neondb?sslmode=require'),
  undefined);
check('sslmode=verify-full is left alone',
  sslOption('postgresql://u:p@host/db?sslmode=verify-full'), undefined);
check('an explicit opt-out is respected, not overridden',
  sslOption('postgresql://u:p@host/db?sslmode=no-verify'), undefined);
check('localhost needs no TLS', sslOption('postgresql://u:p@localhost:5432/db'), undefined);
check('127.0.0.1 needs no TLS', sslOption('postgresql://u:p@127.0.0.1:5432/db'), undefined);
// The case that matters: a remote host with nothing said about TLS gets verified TLS,
// rather than none or unverified.
check('a remote host with no sslmode gets verified TLS',
  sslOption('postgresql://u:p@host.aws.neon.tech/db'), true);
check('…even with unrelated query params',
  sslOption('postgresql://u:p@host.aws.neon.tech/db?application_name=x'), true);

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail === 0 ? 0 : 1);

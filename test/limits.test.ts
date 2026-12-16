import test from 'node:test';
import assert from 'node:assert/strict';
import { DISK_SYMBOLS } from '../public/symbols.ts';
import { DEFAULT_LIMITS, autoDiskSymbol, orderProblem, thresholds, zoneFor } from '../src/limits.ts';

const TB = 1e12;

test('limits: the defaults are 80% and 95%', () => {
  assert.deepEqual(DEFAULT_LIMITS, { cloudy: { percent: 80 }, stormy: { percent: 95 } });
});

test('limits: levels are a share of the drive or an amount, and three zones follow from them', () => {
  const t = thresholds({ cloudy: { percent: 50 }, stormy: { bytes: 1.5 * TB } }, 2 * TB);
  assert.deepEqual(t, { cloudyFromBytes: 1 * TB, stormyFromBytes: 1.5 * TB });
  assert.equal(zoneFor(0, t), 'sunny');
  assert.equal(zoneFor(1 * TB - 1, t), 'sunny'); // sunny runs up to the first level
  assert.equal(zoneFor(1 * TB, t), 'cloudy');
  assert.equal(zoneFor(1.5 * TB - 1, t), 'cloudy');
  assert.equal(zoneFor(1.5 * TB, t), 'stormy');
  assert.equal(zoneFor(2 * TB, t), 'stormy'); // and stormy to full
});

test('limits: the defaults put a 1 TB drive stormy at 950 GB', () => {
  const t = thresholds(DEFAULT_LIMITS, TB);
  assert.equal(zoneFor(799e9, t), 'sunny');
  assert.equal(zoneFor(800e9, t), 'cloudy');
  assert.equal(zoneFor(950e9, t), 'stormy');
});

test('limits: levels that work out the wrong way round are put in order', () => {
  const t = thresholds({ cloudy: { bytes: 900e9 }, stormy: { percent: 50 } }, 1 * TB);
  assert.deepEqual(t, { cloudyFromBytes: 500e9, stormyFromBytes: 900e9 });
});

test('limits: the stormy level must be above the cloudy one', () => {
  assert.equal(orderProblem({ cloudy: { percent: 70 }, stormy: { percent: 90 } }, null), null);
  assert.match(orderProblem({ cloudy: { percent: 90 }, stormy: { percent: 90 } }, null)!, /higher/);
  assert.match(orderProblem({ cloudy: { bytes: 5 }, stormy: { bytes: 4 } }, null)!, /higher/);
  // a percentage and an amount can only be compared on a drive of known size
  const mixed = { cloudy: { percent: 50 }, stormy: { bytes: 400e9 } };
  assert.equal(orderProblem(mixed, null), null);
  assert.match(orderProblem(mixed, 1 * TB)!, /higher/);
  assert.equal(orderProblem(mixed, 0.5 * TB), null);
});

test('limits: a drive with no symbol chosen gets the one that goes with what it is', () => {
  const plain = { optical: false, raid: null, internal: true };
  assert.equal(autoDiskSymbol(plain), 'disk', 'the usual one');
  assert.equal(autoDiskSymbol({ ...plain, internal: false }), 'external');
  assert.equal(autoDiskSymbol({ ...plain, internal: false, optical: true }), 'disc');
  assert.equal(autoDiskSymbol({ ...plain, internal: true, optical: true }), 'disc');
  assert.equal(autoDiskSymbol({ ...plain, internal: false, raid: { level: 'Mirror', status: 'Online', members: 2 } }), 'raid');
  for (const symbol of ['disk', 'external', 'disc', 'raid']) assert.ok(DISK_SYMBOLS[symbol], `${symbol} can be drawn`);
});

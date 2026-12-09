import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { specToRows, pageIdFrom, pageIdsInText, parseParams } from '../src/index.js';

const here = dirname(fileURLToPath(import.meta.url));
const page = readFileSync(join(here, '..', 'demo', 'spec-page-storage.html'), 'utf8');

test('spec table with Min/Typ/Max/Unit columns becomes design parameters', () => {
  const rows = specToRows(page);
  const { params, unknown } = parseParams(rows);
  assert.deepEqual(unknown, []);
  assert.equal(params.vinMin, 18);
  assert.equal(params.vinMax, 36);
  assert.equal(params.vout, 5);
  assert.equal(params.iout, 6);
  assert.equal(params.fsw, 400e3);
  assert.equal(params.efficiencyMin, 0.92);
  assert.ok(Math.abs(params.rippleMax - 0.05) < 1e-12);
  assert.equal(params.ta, 60); // the Max column; Min (-20 °C) is not the worst case for heating
  assert.equal(params.topology, 'buck');
  assert.equal(params.efficiencyMinLoad, 0.5);
  assert.equal(params.voutTolerance, 0.02);
  assert.equal(params.tempMax, 105);
  assert.equal(params.profile, 'industrial');
  // Non-electrical rows are ignored
  assert.ok(!rows.some(([k]) => /weight/i.test(k)));
});

test('page ids from URLs and text', () => {
  assert.equal(pageIdFrom('https://x.atlassian.net/wiki/spaces/ENG/pages/12345/Power+spec'), '12345');
  assert.equal(pageIdFrom('https://x.atlassian.net/wiki/pages/viewpage.action?pageId=777'), '777');
  assert.equal(pageIdFrom('4242'), '4242');
  assert.equal(pageIdFrom('Power spec'), null);
  assert.deepEqual(pageIdsInText('Spec: https://x.atlassian.net/wiki/spaces/ENG/pages/12345/Power+spec and https://x.atlassian.net/wiki/pages/viewpage.action?pageId=9'), ['12345', '9']);
});

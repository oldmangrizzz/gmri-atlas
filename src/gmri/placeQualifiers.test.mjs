import test from 'node:test';
import assert from 'node:assert/strict';
import { placeQueryVariants, stripPlaceQualifiers } from './placeQualifiers.js';

test('wrong state suffixes are stripped for DFW snap', () => {
  assert.deepEqual(placeQueryVariants('Fort Worth, Maine'), [
    'Fort Worth, Maine',
    'Fort Worth',
    'fort worth',
  ]);
  assert.equal(stripPlaceQualifiers('Fort Worth, Maine'), 'Fort Worth');
  const cook = placeQueryVariants("Cook children's Fort Worth, Maine");
  assert.equal(cook[0], "Cook children's Fort Worth, Maine");
  assert.ok(cook.includes("Cook children's Fort Worth"));
  assert.ok(cook.some((v) => /cook childrens fort worth$/i.test(v) || v.toLowerCase().includes('cook children')));
  assert.deepEqual(placeQueryVariants('Fort Worth, TX')[1], 'Fort Worth');
  assert.deepEqual(placeQueryVariants('Haslet'), ['Haslet']);
});

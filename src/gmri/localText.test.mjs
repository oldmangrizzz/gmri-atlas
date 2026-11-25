import test from 'node:test';
import assert from 'node:assert/strict';
import {
  noteCloudKeys,
  shouldUseLocalTextPipeline,
} from './localText.js';

function memoryStorage() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
  };
}

test('Atlas mode always uses the local pipeline', () => {
  const storage = memoryStorage();
  assert.equal(
    shouldUseLocalTextPipeline({
      features: { atlas: true, intel: false },
      cloudKeys: true,
    }),
    true,
  );
  storage.setItem('gmri.atlas', '1');
  assert.equal(
    shouldUseLocalTextPipeline({
      features: { atlas: true, intel: true },
      cloudKeys: true,
    }),
    true,
  );
});

test('without Atlas, local pipeline is only used when cloud keys are absent', () => {
  noteCloudKeys(true);
  assert.equal(
    shouldUseLocalTextPipeline({ features: { atlas: false }, cloudKeys: true }),
    false,
  );
  assert.equal(
    shouldUseLocalTextPipeline({ features: { atlas: false }, cloudKeys: false }),
    true,
  );
  noteCloudKeys(false);
  assert.equal(
    shouldUseLocalTextPipeline({ features: { atlas: false } }),
    true,
  );
});

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  avoidRoadLabel,
  canonicalRoadName,
  formatViaPhrase,
  mainRoadsForSpeech,
  plainAvoidingPhrase,
  speakNoRoute,
  speakRoute,
} from './routeSpeech.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '../../..');
const HARD = JSON.parse(
  readFileSync(join(root, 'gmri/routing/avoid-rules.json'), 'utf8'),
).rules.filter((r) => r.id === 'burleson-haslet-avoid-i35');

test('canonical names collapse Loop 820 aliases and I-numbers', () => {
  assert.equal(canonicalRoadName('SW Loop 820'), 'Loop 820');
  assert.equal(canonicalRoadName('I 820'), 'Loop 820');
  assert.equal(canonicalRoadName('I-35W North'), 'I-35W');
  assert.equal(canonicalRoadName('US 287'), 'US 287');
  assert.equal(
    canonicalRoadName('Chisholm Trail Parkway'),
    'Chisholm Trail Parkway',
  );
  assert.equal(canonicalRoadName('FM 731'), 'FM 731');
});

test('main roads are chosen by distance share, not first local streets', () => {
  const roads = mainRoadsForSpeech([
    { km: 0.4, streets: ['South Main Street'] },
    { km: 0.8, streets: ['West Bufford Street'] },
    { km: 0.6, streets: ['Bransom Street'] },
    { km: 28, streets: ['Chisholm Trail Parkway'] },
    { km: 18, streets: ['SW Loop 820'] },
    { km: 12, streets: ['US 287'] },
    { km: 1.2, streets: ['East Renfro Street'] },
  ]);
  assert.deepEqual(roads, ['Chisholm Trail Parkway', 'Loop 820', 'US 287']);
});

test('falls back to the longest streets when no highway is present', () => {
  assert.deepEqual(
    mainRoadsForSpeech([
      { km: 0.3, streets: ['South Main Street'] },
      { km: 2.1, streets: ['West Bufford Street'] },
      { km: 1.4, streets: ['Bransom Street'] },
    ]),
    ['West Bufford Street', 'Bransom Street', 'South Main Street'],
  );
});

test('via phrase joins two or three roads for speech', () => {
  assert.equal(
    formatViaPhrase(['Chisholm Trail Parkway', 'Loop 820']),
    'via Chisholm Trail Parkway and Loop 820',
  );
  assert.equal(
    formatViaPhrase(['Chisholm Trail Parkway', 'Loop 820', 'US 287']),
    'via Chisholm Trail Parkway, Loop 820, and US 287',
  );
});

test('plain avoiding phrase is I-35, not the raw rule reason', () => {
  const label = avoidRoadLabel(HARD[0], { refs: ['I 35W'] });
  assert.equal(label, 'I-35');
  assert.equal(plainAvoidingPhrase(HARD, {}), 'avoiding I-35');
  assert.doesNotMatch(plainAvoidingPhrase(HARD, {}), /at all costs/);
});

test('speakRoute names the main roads and avoiding I-35', () => {
  const say = speakRoute({
    fromName: 'Burleson',
    toName: 'Haslet',
    km: 73,
    minutes: 57,
    maneuvers: [
      { km: 0.5, streets: ['South Main Street'] },
      { km: 0.7, streets: ['West Bufford Street'] },
      { km: 0.4, streets: ['Bransom Street'] },
      { km: 30, streets: ['Chisholm Trail Parkway'] },
      { km: 20, streets: ['I 820'] },
      { km: 14, streets: ['US 287'] },
    ],
    hard: HARD,
    extraMinutes: 27,
  });
  assert.match(say, /via Chisholm Trail Parkway, Loop 820, and US 287/);
  assert.match(say, /avoiding I-35/);
  assert.match(say, /adds about 27 minutes/);
  assert.doesNotMatch(say, /South Main Street/);
  assert.doesNotMatch(say, /at all costs/);
});

test('speakNoRoute says that avoids I-35', () => {
  const say = speakNoRoute({
    fromName: 'Burleson',
    toName: 'Haslet',
    hard: HARD,
  });
  assert.equal(say, 'No route from Burleson to Haslet that avoids I-35.');
});

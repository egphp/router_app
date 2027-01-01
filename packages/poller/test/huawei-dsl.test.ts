import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateVdslUpgrade70M } from '../src/huawei-dsl-client.js';
import { toFbbId } from '../src/wan-isp-config.js';

test('evaluateVdslUpgrade70M rejects lines below 55 Mbps or high attenuation', () => {
  const wan1 = evaluateVdslUpgrade70M({
    downMaxKbps: 45120,
    downCurrKbps: 32764,
    downSnrDb: 6.9,
    downAttenDb: 19.1,
    dslStatus: 'Up',
  });
  assert.equal(wan1.verdict, 'unsupported');
  assert.match(wan1.reasonAr, /45\.1 ميجا/);

  const wan2 = evaluateVdslUpgrade70M({
    downMaxKbps: 38036,
    downCurrKbps: 33071,
    downSnrDb: 7.2,
    downAttenDb: 18.2,
    dslStatus: 'Up',
  });
  assert.equal(wan2.verdict, 'unsupported');
  assert.match(wan2.reasonAr, /38\.0 ميجا/);
});

test('evaluateVdslUpgrade70M distinguishes marginal vs supported lines', () => {
  const marginal = evaluateVdslUpgrade70M({
    downMaxKbps: 64000,
    downCurrKbps: 33000,
    downSnrDb: 9.5,
    downAttenDb: 13.0,
    dslStatus: 'Up',
  });
  assert.equal(marginal.verdict, 'marginal');

  const ok = evaluateVdslUpgrade70M({
    downMaxKbps: 88500,
    downCurrKbps: 33000,
    downSnrDb: 14.2,
    downAttenDb: 9.4,
    dslStatus: 'Up',
  });
  assert.equal(ok.verdict, 'supported');
});

test('toFbbId converts Cairo landline to WE FBB identifier', () => {
  assert.equal(toFbbId('0222340462'), 'FBB222340462');
  assert.equal(toFbbId('0222340470'), 'FBB222340470');
});

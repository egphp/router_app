import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeDrainIpRanges,
  defaultQuotaDrainConfig,
  defaultQuotaDrainState,
  evaluateQuotaDrainDecision,
  type WanDrainCandidate,
} from '../src/quota-drain-controller.js';

test('computeDrainIpRanges partitions 192.168.0.2..240 around all 4 owner devices without touching .1 or .241..248', () => {
  const ranges = computeDrainIpRanges('192.168.0', [
    '192.168.0.7',
    '192.168.0.88',
    '192.168.0.186',
    '192.168.0.234',
  ]);
  assert.deepEqual(ranges, [
    { name: 'quota_drain_1', startIp: '192.168.0.2', endIp: '192.168.0.6' },
    { name: 'quota_drain_2', startIp: '192.168.0.8', endIp: '192.168.0.87' },
    { name: 'quota_drain_3', startIp: '192.168.0.89', endIp: '192.168.0.185' },
    { name: 'quota_drain_4', startIp: '192.168.0.187', endIp: '192.168.0.233' },
    { name: 'quota_drain_5', startIp: '192.168.0.235', endIp: '192.168.0.240' },
  ]);
});

test('computeDrainIpRanges trims slice endpoints matching existing single-IP groups to avoid Tenda W30E code -1', () => {
  const ranges = computeDrainIpRanges(
    '192.168.0',
    ['192.168.0.7', '192.168.0.42', '192.168.0.83', '192.168.0.88', '192.168.0.186', '192.168.0.234'],
    2,
    240,
    ['192.168.0.82', '192.168.0.91', '192.168.0.132', '192.168.0.152', '192.168.0.172'],
  );
  assert.deepEqual(ranges, [
    { name: 'quota_drain_1', startIp: '192.168.0.2', endIp: '192.168.0.6' },
    { name: 'quota_drain_2', startIp: '192.168.0.8', endIp: '192.168.0.41' },
    { name: 'quota_drain_3', startIp: '192.168.0.43', endIp: '192.168.0.81' },
    { name: 'quota_drain_4', startIp: '192.168.0.84', endIp: '192.168.0.87' },
    { name: 'quota_drain_5', startIp: '192.168.0.89', endIp: '192.168.0.185' },
    { name: 'quota_drain_6', startIp: '192.168.0.187', endIp: '192.168.0.233' },
    { name: 'quota_drain_7', startIp: '192.168.0.235', endIp: '192.168.0.240' },
  ]);
});

const wan1Healthy: WanDrainCandidate = {
  wanId: 1,
  wanName: 'WAN1',
  connected: true,
  dslUp: true,
  serviceNumber: '0222340462',
  remainingGb: 600,
  totalGb: 600,
  remainingDays: 31,
  renewalTs: 1801432800000,
};

const wan2Expiring: WanDrainCandidate = {
  wanId: 2,
  wanName: 'WAN2',
  connected: true,
  dslUp: true,
  serviceNumber: '0222340470',
  remainingGb: 414.1,
  totalGb: 1700,
  remainingDays: 4,
  renewalTs: 1799100000000,
};

test('evaluateQuotaDrainDecision activates on WAN2 when <= 4 days and >= 200 GB', () => {
  const cfg = defaultQuotaDrainConfig();
  const st = defaultQuotaDrainState();
  const d = evaluateQuotaDrainDecision(cfg, st, [wan1Healthy, wan2Expiring]);
  assert.equal(d.action, 'activate');
  if (d.action === 'activate') {
    assert.equal(d.target.wanId, 2);
  }
});

test('evaluateQuotaDrainDecision keeps drain active between 31 GB and 199 GB (hysteresis)', () => {
  const cfg = defaultQuotaDrainConfig();
  const st = {
    ...defaultQuotaDrainState(),
    active: true,
    targetWanId: 2,
    targetWanName: 'WAN2',
    activatedRenewalTs: wan2Expiring.renewalTs,
  };
  const midDrain: WanDrainCandidate = { ...wan2Expiring, remainingGb: 120, remainingDays: 2 };
  const d = evaluateQuotaDrainDecision(cfg, st, [wan1Healthy, midDrain]);
  assert.equal(d.action, 'keep');
});

test('evaluateQuotaDrainDecision restores automatically at safety floor <= 30 GB', () => {
  const cfg = defaultQuotaDrainConfig();
  const st = {
    ...defaultQuotaDrainState(),
    active: true,
    targetWanId: 2,
    targetWanName: 'WAN2',
    activatedRenewalTs: wan2Expiring.renewalTs,
  };
  const nearEmpty: WanDrainCandidate = { ...wan2Expiring, remainingGb: 29.5, remainingDays: 2 };
  const d = evaluateQuotaDrainDecision(cfg, st, [wan1Healthy, nearEmpty]);
  assert.equal(d.action, 'restore');
  assert.match(d.reason, /حد الأمان/);
});

test('evaluateQuotaDrainDecision restores automatically when line renews', () => {
  const cfg = defaultQuotaDrainConfig();
  const st = {
    ...defaultQuotaDrainState(),
    active: true,
    targetWanId: 2,
    targetWanName: 'WAN2',
    activatedRenewalTs: wan2Expiring.renewalTs,
  };
  const renewed: WanDrainCandidate = {
    ...wan2Expiring,
    remainingGb: 1500,
    remainingDays: 30,
    renewalTs: wan2Expiring.renewalTs! + 30 * 24 * 60 * 60 * 1000,
  };
  const d = evaluateQuotaDrainDecision(cfg, st, [wan1Healthy, renewed]);
  assert.equal(d.action, 'restore');
  assert.match(d.reason, /تم تجديد/);
});

test('evaluateQuotaDrainDecision immediately restores if target WAN drops offline (failsafe)', () => {
  const cfg = defaultQuotaDrainConfig();
  const st = {
    ...defaultQuotaDrainState(),
    active: true,
    targetWanId: 2,
    targetWanName: 'WAN2',
    activatedRenewalTs: wan2Expiring.renewalTs,
  };
  const dslDown: WanDrainCandidate = { ...wan2Expiring, dslUp: false };
  const d = evaluateQuotaDrainDecision(cfg, st, [wan1Healthy, dslDown]);
  assert.equal(d.action, 'restore');
  assert.match(d.reason, /انقطاع/);
});

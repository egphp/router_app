import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import {
  getActiveTempBoostDualWanIps,
  getTempBoosts,
  reconcileTempBoosts,
  upsertTempBoost,
} from '../src/temp-boost-controller.js';
import {
  computeDrainIpRanges,
  defaultQuotaDrainConfig,
  resolveExcludedOwnerIps,
} from '../src/quota-drain-controller.js';

function makeDb(): Database.Database {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE devices (
      mac TEXT PRIMARY KEY,
      hostname TEXT,
      router_remark TEXT,
      custom_label TEXT
    );
    CREATE TABLE dhcp_reservations (
      mac TEXT PRIMARY KEY,
      ip TEXT,
      hostname TEXT,
      router_id INTEGER,
      updated_at INTEGER
    );
    CREATE TABLE router_qos_limits (
      mac TEXT PRIMARY KEY,
      router_id INTEGER,
      ip TEXT,
      router_remark TEXT,
      online INTEGER,
      download_limit_kbs INTEGER,
      upload_limit_kbs INTEGER,
      updated_at INTEGER
    );
    CREATE TABLE router_wan_bindings (
      ip TEXT PRIMARY KEY,
      wan_port TEXT,
      rule_id INTEGER,
      rule_enabled INTEGER,
      ip_group_id INTEGER,
      ip_group_name TEXT,
      start_ip TEXT,
      end_ip TEXT,
      inherited_from_range INTEGER,
      updated_at INTEGER
    );
    CREATE TABLE device_auto_qos (
      mac TEXT PRIMARY KEY,
      state TEXT,
      target_down_kbs INTEGER,
      target_up_kbs INTEGER,
      attempts INTEGER DEFAULT 0,
      last_error TEXT,
      applied_at INTEGER,
      reviewed_at INTEGER,
      created_at INTEGER,
      updated_at INTEGER,
      reserve_state TEXT DEFAULT 'skipped',
      reserved_ip TEXT,
      reserve_attempts INTEGER DEFAULT 0,
      reserve_error TEXT
    );
    CREATE TABLE samples_raw (
      mac TEXT,
      ts INTEGER,
      ip TEXT
    );
  `);
  return db;
}

test('active 48h boost unlocks 0/0 speed, enables Dual-WAN exclusion, and auto-reverts to 1000/96 + WAN2 on expiry', async () => {
  const db = makeDb();
  const t0 = 1_800_000_000_000;
  const twoDaysMs = 48 * 60 * 60 * 1000;

  // Seed owner 4 devices + Melania 2 new devices
  const reservations: Array<[string, string, string]> = [
    ['3A:CB:5F:7D:4B:A7', '192.168.0.7', 'mac Studio'],
    ['5C:AD:BA:6D:14:3F', '192.168.0.88', '17 pro max michael'],
    ['06:CA:45:AB:90:22', '192.168.0.186', 'apple watch michael'],
    ['82:F7:EF:DD:76:FA', '192.168.0.234', 'ipad pro m4'],
    ['CC:27:46:F1:01:23', '192.168.0.83', 'ميلانيا'],
    ['34:2B:6E:24:17:CE', '192.168.0.42', 'ipad millania'],
  ];
  for (const [mac, ip, label] of reservations) {
    db.prepare(`INSERT INTO devices (mac, custom_label) VALUES (?, ?)`).run(mac, label);
    db.prepare(`INSERT INTO dhcp_reservations (mac, ip, hostname, router_id, updated_at) VALUES (?, ?, ?, 1, ?)`).run(mac, ip, label, t0);
    db.prepare(`INSERT INTO router_qos_limits (mac, router_id, ip, online, download_limit_kbs, upload_limit_kbs, updated_at) VALUES (?, 1, ?, 1, 512, 64, ?)`).run(mac, ip, t0);
  }

  upsertTempBoost(db, {
    mac: 'CC:27:46:F1:01:23',
    ip: '192.168.0.83',
    label: 'ميلانيا',
    durationHours: 48,
    boostDownKbs: 0,
    boostUpKbs: 0,
    boostDualWan: true,
    revertDownKbs: 1000,
    revertUpKbs: 96,
    revertWanPort: 'WAN2',
    revertWanGroupName: 'melania_iphone',
  }, t0);

  upsertTempBoost(db, {
    mac: '34:2B:6E:24:17:CE',
    ip: '192.168.0.42',
    label: 'ipad millania',
    durationHours: 48,
    boostDownKbs: 0,
    boostUpKbs: 0,
    boostDualWan: true,
    revertDownKbs: 1000,
    revertUpKbs: 96,
    revertWanPort: 'WAN2',
    revertWanGroupName: 'melania_ipad',
  }, t0);

  const speedCalls: Array<{ mac: string; dl: number; ul: number }> = [];
  const wanCalls: Array<{ ip: string; wanPort: string; groupName?: string | null }> = [];
  const mockRouter = {
    async setDeviceSpeedLimit(opts: { mac: string; downloadLimitKBs: number; uploadLimitKBs: number }) {
      speedCalls.push({ mac: opts.mac, dl: opts.downloadLimitKBs, ul: opts.uploadLimitKBs });
      db.prepare(`UPDATE router_qos_limits SET download_limit_kbs = ?, upload_limit_kbs = ? WHERE mac = ?`)
        .run(opts.downloadLimitKBs, opts.uploadLimitKBs, opts.mac);
      return { ok: true, applied: { mac: opts.mac, routerId: 1, downloadLimitKBs: opts.downloadLimitKBs, uploadLimitKBs: opts.uploadLimitKBs, remark: '' } };
    },
    async setDeviceWanBinding(opts: { ip: string; wanPort: string; groupName?: string | null }) {
      wanCalls.push({ ip: opts.ip, wanPort: opts.wanPort, groupName: opts.groupName });
      return { ok: true, applied: { ip: opts.ip, wanPort: opts.wanPort, ipGroupName: opts.groupName ?? null } };
    },
  };

  // Phase 1: Activate boost at t0
  const r1 = await reconcileTempBoosts(db, mockRouter, t0);
  assert.equal(r1.appliedCount, 2);
  assert.equal(r1.revertedCount, 0);
  assert.equal(r1.wanChanged, true);
  assert.deepEqual(speedCalls, [
    { mac: 'CC:27:46:F1:01:23', dl: 0, ul: 0 },
    { mac: '34:2B:6E:24:17:CE', dl: 0, ul: 0 },
  ]);
  assert.deepEqual(wanCalls.map((c) => [c.ip, c.wanPort]), [
    ['192.168.0.83', 'auto'],
    ['192.168.0.42', 'auto'],
  ]);

  // While active, both IPs are excluded from Quota Drain -> 7 contiguous ranges skipping .7, .42, .83, .88, .186, .234
  const activeExcluded = resolveExcludedOwnerIps(db, defaultQuotaDrainConfig(), t0 + 1000);
  assert.deepEqual(activeExcluded, [
    '192.168.0.7',
    '192.168.0.42',
    '192.168.0.83',
    '192.168.0.88',
    '192.168.0.186',
    '192.168.0.234',
  ]);
  const boostedRanges = computeDrainIpRanges('192.168.0', activeExcluded);
  assert.deepEqual(boostedRanges, [
    { name: 'quota_drain_1', startIp: '192.168.0.2', endIp: '192.168.0.6' },
    { name: 'quota_drain_2', startIp: '192.168.0.8', endIp: '192.168.0.41' },
    { name: 'quota_drain_3', startIp: '192.168.0.43', endIp: '192.168.0.82' },
    { name: 'quota_drain_4', startIp: '192.168.0.84', endIp: '192.168.0.87' },
    { name: 'quota_drain_5', startIp: '192.168.0.89', endIp: '192.168.0.185' },
    { name: 'quota_drain_6', startIp: '192.168.0.187', endIp: '192.168.0.233' },
    { name: 'quota_drain_7', startIp: '192.168.0.235', endIp: '192.168.0.240' },
  ]);

  // Mid-window reconcile is a no-op (zero extra router mutations)
  speedCalls.length = 0;
  wanCalls.length = 0;
  const rMid = await reconcileTempBoosts(db, mockRouter, t0 + 24 * 60 * 60 * 1000);
  assert.equal(rMid.appliedCount, 0);
  assert.equal(rMid.revertedCount, 0);
  assert.equal(speedCalls.length, 0);
  assert.equal(wanCalls.length, 0);

  // Phase 2: After 48h expiry -> automatically reverts speed to 1000/96 AND pins single WAN2
  const tExpire = t0 + twoDaysMs + 1000;
  assert.deepEqual(getActiveTempBoostDualWanIps(db, tExpire), []);
  const rExp = await reconcileTempBoosts(db, mockRouter, tExpire);
  assert.equal(rExp.revertedCount, 2);
  assert.equal(rExp.wanChanged, true);
  assert.deepEqual(speedCalls, [
    { mac: 'CC:27:46:F1:01:23', dl: 1000, ul: 96 },
    { mac: '34:2B:6E:24:17:CE', dl: 1000, ul: 96 },
  ]);
  assert.deepEqual(wanCalls, [
    { ip: '192.168.0.83', wanPort: 'WAN2', groupName: 'melania_iphone' },
    { ip: '192.168.0.42', wanPort: 'WAN2', groupName: 'melania_ipad' },
  ]);

  // Excluded owner IPs collapse back to the 4 owner devices -> 5 ranges
  const postExcluded = resolveExcludedOwnerIps(db, defaultQuotaDrainConfig(), tExpire);
  assert.deepEqual(postExcluded, [
    '192.168.0.7',
    '192.168.0.88',
    '192.168.0.186',
    '192.168.0.234',
  ]);
  assert.equal(computeDrainIpRanges('192.168.0', postExcluded).length, 5);

  // Stored status is 'reverted'
  const stored = getTempBoosts(db);
  assert.equal(stored.every((b) => b.status === 'reverted' && b.revertedAt === tExpire), true);
});

test('expired boost falls back to device_auto_qos wait_online when device is absent from router QoS table', async () => {
  const db = makeDb();
  const t0 = 1_800_000_000_000;
  db.prepare(`INSERT INTO devices (mac, custom_label) VALUES ('34:2B:6E:24:17:CE', 'ipad millania')`).run();
  upsertTempBoost(db, {
    mac: '34:2B:6E:24:17:CE',
    ip: '192.168.0.42',
    label: 'ipad millania',
    durationHours: 48,
    revertDownKbs: 1000,
    revertUpKbs: 96,
    revertWanPort: 'WAN2',
    revertWanGroupName: 'melania_ipad',
  }, t0);

  const mockRouter = {
    async setDeviceSpeedLimit() {
      return { ok: false, code: 'NOT_IN_ROUTER_QOS_TABLE', error: 'offline' };
    },
    async setDeviceWanBinding(opts: { ip: string; wanPort: string }) {
      return { ok: true, applied: { ip: opts.ip, wanPort: opts.wanPort, ipGroupName: 'melania_ipad' } };
    },
  };

  const tExpire = t0 + 48 * 60 * 60 * 1000 + 5000;
  const res = await reconcileTempBoosts(db, mockRouter, tExpire);
  assert.equal(res.revertedCount, 1);

  const waitRow = db
    .prepare(`SELECT state, target_down_kbs, target_up_kbs, attempts FROM device_auto_qos WHERE mac = '34:2B:6E:24:17:CE'`)
    .get() as { state: string; target_down_kbs: number; target_up_kbs: number; attempts: number };
  assert.equal(waitRow.state, 'wait_online');
  assert.equal(waitRow.target_down_kbs, 1000);
  assert.equal(waitRow.target_up_kbs, 96);
  assert.equal(waitRow.attempts, 0);
});

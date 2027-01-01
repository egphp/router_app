import net from 'node:net';
import type Database from 'better-sqlite3';
import type { RouterClient } from './router-client.js';
import { isValidLanIpv4, markDeviceAutoQosReviewed } from './traffic-control.js';
import { log } from './logger.js';

export const KV_TEMP_BOOSTS = 'device.temp_boosts';

export interface DeviceTempBoost {
  id: string;
  mac: string;
  ip: string;
  label: string;
  startedAt: number;
  expiresAt: number;
  boostDownKbs: number;
  boostUpKbs: number;
  boostDualWan: boolean;
  revertDownKbs: number;
  revertUpKbs: number;
  /** Target WAN routing on revert: `'WAN1'..'WAN8'` or `'auto'`. */
  revertWanPort: string;
  revertWanGroupName: string | null;
  status: 'active' | 'reverted' | 'cancelled';
  appliedAt: number | null;
  revertedAt: number | null;
  lastError: string | null;
}

export interface UpsertTempBoostInput {
  mac: string;
  ip?: string | null;
  label?: string | null;
  durationHours?: number;
  expiresAt?: number;
  boostDownKbs?: number;
  boostUpKbs?: number;
  boostDualWan?: boolean;
  revertDownKbs?: number;
  revertUpKbs?: number;
  revertWanPort?: string;
  revertWanGroupName?: string | null;
}

function hasTable(db: Database.Database, tableName: string): boolean {
  const row = db
    .prepare(`SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(tableName) as { ok: number } | undefined;
  return Boolean(row?.ok);
}

function normalizeMac(mac: string): string {
  return mac.trim().toUpperCase();
}

function normalizeWanPort(raw: string | null | undefined, fallback = 'WAN2'): string {
  if (!raw || typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  if (trimmed.toLowerCase() === 'auto') return 'auto';
  const up = trimmed.toUpperCase();
  if (/^WAN[1-8]$/.test(up)) return up;
  const n = Number(trimmed);
  if (Number.isInteger(n) && n >= 1 && n <= 8) return `WAN${n}`;
  return fallback;
}

export function getTempBoosts(db: Database.Database): DeviceTempBoost[] {
  if (!hasTable(db, 'kv')) return [];
  try {
    const row = db.prepare(`SELECT value FROM kv WHERE key = ?`).get(KV_TEMP_BOOSTS) as { value: string } | undefined;
    if (!row?.value) return [];
    const parsed = JSON.parse(row.value);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is DeviceTempBoost =>
        Boolean(item && typeof item === 'object' && typeof item.mac === 'string' && typeof item.expiresAt === 'number'),
    );
  } catch {
    return [];
  }
}

export function saveTempBoosts(db: Database.Database, boosts: DeviceTempBoost[]): void {
  if (!hasTable(db, 'kv')) return;
  db.prepare(`
    INSERT INTO kv (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(KV_TEMP_BOOSTS, JSON.stringify(boosts));
}

export function resolveDeviceLanIp(db: Database.Database, mac: string, explicitIp?: string | null): string | null {
  if (explicitIp && isValidLanIpv4(explicitIp)) return explicitIp.trim();
  const macUp = normalizeMac(mac);
  if (hasTable(db, 'dhcp_reservations')) {
    const r = db.prepare(`SELECT ip FROM dhcp_reservations WHERE UPPER(mac) = ?`).get(macUp) as { ip?: string } | undefined;
    if (r?.ip && isValidLanIpv4(r.ip)) return r.ip.trim();
  }
  if (hasTable(db, 'router_qos_limits')) {
    const q = db.prepare(`SELECT ip FROM router_qos_limits WHERE UPPER(mac) = ?`).get(macUp) as { ip?: string } | undefined;
    if (q?.ip && isValidLanIpv4(q.ip)) return q.ip.trim();
  }
  if (hasTable(db, 'samples_raw')) {
    const s = db
      .prepare(`SELECT ip FROM samples_raw WHERE UPPER(mac) = ? AND ip IS NOT NULL AND ip != '' ORDER BY ts DESC LIMIT 1`)
      .get(macUp) as { ip?: string } | undefined;
    if (s?.ip && isValidLanIpv4(s.ip)) return s.ip.trim();
  }
  return null;
}

export function resolveDeviceLabel(db: Database.Database, mac: string, explicitLabel?: string | null): string {
  if (explicitLabel && explicitLabel.trim()) return explicitLabel.trim();
  const macUp = normalizeMac(mac);
  if (hasTable(db, 'devices')) {
    const d = db
      .prepare(`SELECT COALESCE(custom_label, router_remark, hostname, mac) AS label FROM devices WHERE UPPER(mac) = ?`)
      .get(macUp) as { label?: string } | undefined;
    if (d?.label) return d.label;
  }
  return macUp;
}

/**
 * Return all LAN IPv4 addresses currently granted a temporary Dual-WAN boost (`now < expiresAt`).
 * Consumed by `quota-drain-controller.ts` so active boosted devices are excluded from `quota_drain_*` ranges.
 */
export function getActiveTempBoostDualWanIps(db: Database.Database, now = Date.now()): string[] {
  const boosts = getTempBoosts(db);
  const ips = new Set<string>();
  for (const b of boosts) {
    if (b.status !== 'active' || !b.boostDualWan || now >= b.expiresAt) continue;
    const ip = resolveDeviceLanIp(db, b.mac, b.ip);
    if (ip && net.isIPv4(ip)) ips.add(ip);
  }
  return [...ips];
}

/**
 * Return active temporary Dual-WAN boost MACs (`now < expiresAt`) for UI/status reporting.
 */
export function getActiveTempBoosts(db: Database.Database, now = Date.now()): DeviceTempBoost[] {
  return getTempBoosts(db).filter((b) => b.status === 'active' && now < b.expiresAt);
}

/**
 * Create or replace a timed temporary boost for a device.
 */
export function upsertTempBoost(
  db: Database.Database,
  input: UpsertTempBoostInput,
  now = Date.now(),
): DeviceTempBoost {
  const mac = normalizeMac(input.mac);
  if (!/^[0-9A-F]{2}(?::[0-9A-F]{2}){5}$/.test(mac)) {
    throw new Error(`Invalid MAC address: ${input.mac}`);
  }
  const ip = resolveDeviceLanIp(db, mac, input.ip);
  if (!ip) {
    throw new Error(`No valid LAN IPv4 found for MAC ${mac}`);
  }
  const label = resolveDeviceLabel(db, mac, input.label);
  const durationHours =
    typeof input.durationHours === 'number' && Number.isFinite(input.durationHours) && input.durationHours > 0
      ? input.durationHours
      : 48;
  const expiresAt =
    typeof input.expiresAt === 'number' && Number.isFinite(input.expiresAt) && input.expiresAt > now
      ? Math.round(input.expiresAt)
      : now + Math.round(durationHours * 60 * 60 * 1000);

  const boost: DeviceTempBoost = {
    id: `boost_${mac.replace(/:/g, '').toLowerCase()}_${now}`,
    mac,
    ip,
    label,
    startedAt: now,
    expiresAt,
    boostDownKbs: Math.max(0, Math.round(Number(input.boostDownKbs ?? 0))),
    boostUpKbs: Math.max(0, Math.round(Number(input.boostUpKbs ?? 0))),
    boostDualWan: input.boostDualWan !== false,
    revertDownKbs: Math.max(0, Math.round(Number(input.revertDownKbs ?? 1000))),
    revertUpKbs: Math.max(0, Math.round(Number(input.revertUpKbs ?? 96))),
    revertWanPort: normalizeWanPort(input.revertWanPort, 'WAN2'),
    revertWanGroupName: input.revertWanGroupName?.trim() || null,
    status: 'active',
    appliedAt: null,
    revertedAt: null,
    lastError: null,
  };

  // Replace any existing active boost for the same MAC; retain recent reverted/cancelled history (last 20).
  const existing = getTempBoosts(db).filter((b) => !(b.mac === mac && b.status === 'active'));
  const prunedHistory = existing.filter((b) => b.status === 'active').concat(
    existing.filter((b) => b.status !== 'active').slice(-20),
  );
  saveTempBoosts(db, [...prunedHistory, boost]);
  return boost;
}

function queueWaitOnlineQos(
  db: Database.Database,
  mac: string,
  downKbs: number,
  upKbs: number,
  now: number,
): void {
  if (!hasTable(db, 'device_auto_qos')) return;
  db.prepare(`
    INSERT INTO device_auto_qos (mac, state, target_down_kbs, target_up_kbs, attempts, last_error, created_at, updated_at)
    VALUES (?, 'wait_online', ?, ?, 0, NULL, ?, ?)
    ON CONFLICT(mac) DO UPDATE SET
      state = 'wait_online',
      target_down_kbs = excluded.target_down_kbs,
      target_up_kbs = excluded.target_up_kbs,
      attempts = 0,
      last_error = NULL,
      updated_at = excluded.updated_at
  `).run(mac, downKbs, upKbs, now, now);
}

/**
 * Reconcile all active & newly expired temporary device boosts against the live Tenda W30E router.
 *
 * Order of operations matters:
 * - For ACTIVE boosts (`now < expiresAt`):
 *   - Ensures speed limit matches `(boostDownKbs, boostUpKbs)` (typically `0 / 0` unlimited).
 *   - If `boostDualWan`: clears any explicit single-IP WAN binding on the router so the device
 *     uses Dual-WAN load balancing (and `reconcileQuotaDrain` excludes its IP from `quota_drain_*`).
 * - For EXPIRED boosts (`now >= expiresAt`, or cancelled with immediate revert):
 *   - Applies `(revertDownKbs, revertUpKbs)` (`1000 / 96 KB/s`) on router (falling back to
 *     `device_auto_qos.state = 'wait_online'` if the device is currently absent from router QoS table).
 *   - Applies `revertWanPort` (e.g. `WAN2`) via `setDeviceWanBinding` BEFORE `reconcileQuotaDrain`
 *     collapses the temporary Dual-WAN exclusion gaps.
 *   - Marks `status = 'reverted'` and returns `wanChanged = true` so callers immediately invoke
 *     `reconcileQuotaDrain(db, router)` + `refreshTrafficControls()`.
 */
export async function reconcileTempBoosts(
  db: Database.Database,
  router: Pick<RouterClient, 'setDeviceSpeedLimit' | 'setDeviceWanBinding'>,
  now = Date.now(),
  opts?: { forceCancelMac?: string },
): Promise<{
  appliedCount: number;
  revertedCount: number;
  wanChanged: boolean;
  boosts: DeviceTempBoost[];
}> {
  const boosts = getTempBoosts(db);
  if (boosts.length === 0) {
    return { appliedCount: 0, revertedCount: 0, wanChanged: false, boosts };
  }

  let appliedCount = 0;
  let revertedCount = 0;
  let wanChanged = false;
  let dirty = false;

  const hasQosCache = hasTable(db, 'router_qos_limits');
  const hasBindingsCache = hasTable(db, 'router_wan_bindings');

  for (const b of boosts) {
    if (b.status !== 'active') continue;

    const latestIp = resolveDeviceLanIp(db, b.mac, b.ip) ?? b.ip;
    if (latestIp && latestIp !== b.ip) {
      b.ip = latestIp;
      dirty = true;
    }

    const forceCancel = Boolean(opts?.forceCancelMac && normalizeMac(opts.forceCancelMac) === b.mac);
    const expired = now >= b.expiresAt || forceCancel;

    if (!expired) {
      // Ensure boost QoS & Dual-WAN are actually applied on router (self-heals if never applied or drifted)
      let currentDown: number | null = null;
      let currentUp: number | null = null;
      if (hasQosCache) {
        const q = db
          .prepare(`SELECT download_limit_kbs, upload_limit_kbs FROM router_qos_limits WHERE UPPER(mac) = ?`)
          .get(b.mac) as { download_limit_kbs: number; upload_limit_kbs: number } | undefined;
        if (q) {
          currentDown = Number(q.download_limit_kbs);
          currentUp = Number(q.upload_limit_kbs);
        }
      }

      const needsQosApply =
        b.appliedAt === null ||
        currentDown === null ||
        currentDown !== b.boostDownKbs ||
        currentUp !== b.boostUpKbs;

      let speedOk = true;
      if (needsQosApply) {
        try {
          const res = await router.setDeviceSpeedLimit({
            mac: b.mac,
            downloadLimitKBs: b.boostDownKbs,
            uploadLimitKBs: b.boostUpKbs,
          });
          if (res.ok) {
            markDeviceAutoQosReviewed(db, b.mac, now);
            appliedCount++;
            dirty = true;
          } else if (res.code === 'NOT_IN_ROUTER_QOS_TABLE') {
            queueWaitOnlineQos(db, b.mac, b.boostDownKbs, b.boostUpKbs, now);
            b.lastError = null;
            dirty = true;
          } else {
            speedOk = false;
            b.lastError = res.error ?? res.code ?? 'Failed to apply boost speed limit';
            dirty = true;
            log.warn('temp-boost: speed apply failed', { mac: b.mac, error: b.lastError });
          }
        } catch (err) {
          speedOk = false;
          b.lastError = String(err);
          dirty = true;
          log.warn('temp-boost: speed apply exception', { mac: b.mac, error: b.lastError });
        }
      }

      // If boostDualWan is true, clear any explicit single-IP WAN rule so device uses Dual-WAN
      if (b.boostDualWan && isValidLanIpv4(b.ip)) {
        let hasExplicitSingleWan = false;
        if (hasBindingsCache) {
          const wb = db
            .prepare(`SELECT wan_port FROM router_wan_bindings WHERE ip = ? AND inherited_from_range = 0 AND rule_enabled = 1`)
            .get(b.ip) as { wan_port?: string } | undefined;
          hasExplicitSingleWan = Boolean(wb?.wan_port);
        }
        if (hasExplicitSingleWan || b.appliedAt === null) {
          try {
            const wanRes = await router.setDeviceWanBinding({
              ip: b.ip,
              wanPort: 'auto',
            });
            if (wanRes.ok) {
              wanChanged = true;
            } else if (wanRes.code !== 'SHARED_IP_RANGE_RULE') {
              log.warn('temp-boost: clear single-WAN binding failed', { mac: b.mac, ip: b.ip, error: wanRes.error });
            } else {
              // Currently covered by quota_drain_* range; reconcileQuotaDrain will carve out the gap right after
              wanChanged = true;
            }
          } catch (err) {
            log.warn('temp-boost: clear single-WAN exception', { mac: b.mac, ip: b.ip, error: String(err) });
          }
        }
      }

      if (speedOk && b.appliedAt === null) {
        b.appliedAt = now;
        b.lastError = null;
        wanChanged = true;
        dirty = true;
        log.info('temp-boost: activated', {
          mac: b.mac,
          ip: b.ip,
          label: b.label,
          boostSpeed: `${b.boostDownKbs}/${b.boostUpKbs}`,
          boostDualWan: b.boostDualWan,
          expiresAt: new Date(b.expiresAt).toISOString(),
        });
      }
      continue;
    }

    // EXPIRED (or explicitly cancelled): revert speed AND revert to single WAN line!
    let qosReverted = false;
    try {
      const qosRes = await router.setDeviceSpeedLimit({
        mac: b.mac,
        downloadLimitKBs: b.revertDownKbs,
        uploadLimitKBs: b.revertUpKbs,
      });
      if (qosRes.ok) {
        qosReverted = true;
        markDeviceAutoQosReviewed(db, b.mac, now);
      } else if (qosRes.code === 'NOT_IN_ROUTER_QOS_TABLE') {
        // Device is offline and aged out of router QoS table — guarantee enforcement on first reconnect
        queueWaitOnlineQos(db, b.mac, b.revertDownKbs, b.revertUpKbs, now);
        qosReverted = true;
      } else {
        b.lastError = qosRes.error ?? qosRes.code ?? 'Failed to revert speed limit';
        dirty = true;
        log.warn('temp-boost: speed revert failed, will retry next tick', { mac: b.mac, error: b.lastError });
      }
    } catch (err) {
      b.lastError = String(err);
      dirty = true;
      log.warn('temp-boost: speed revert exception, will retry next tick', { mac: b.mac, error: b.lastError });
    }

    let wanReverted = true;
    if (b.revertWanPort && isValidLanIpv4(b.ip)) {
      try {
        const wanRes = await router.setDeviceWanBinding({
          ip: b.ip,
          labelHint: b.label,
          groupName: b.revertWanGroupName,
          wanPort: b.revertWanPort,
        });
        if (!wanRes.ok) {
          wanReverted = false;
          b.lastError = wanRes.error ?? wanRes.code ?? `Failed to revert WAN to ${b.revertWanPort}`;
          dirty = true;
          log.warn('temp-boost: WAN revert failed, will retry next tick', {
            mac: b.mac,
            ip: b.ip,
            revertWanPort: b.revertWanPort,
            error: b.lastError,
          });
        } else {
          wanChanged = true;
        }
      } catch (err) {
        wanReverted = false;
        b.lastError = String(err);
        dirty = true;
        log.warn('temp-boost: WAN revert exception, will retry next tick', {
          mac: b.mac,
          ip: b.ip,
          error: b.lastError,
        });
      }
    }

    if (qosReverted && wanReverted) {
      b.status = forceCancel ? 'cancelled' : 'reverted';
      b.revertedAt = now;
      b.lastError = null;
      revertedCount++;
      wanChanged = true;
      dirty = true;
      log.info('temp-boost: automatically reverted to normal home policy', {
        mac: b.mac,
        ip: b.ip,
        label: b.label,
        revertSpeed: `${b.revertDownKbs}/${b.revertUpKbs}`,
        revertWanPort: b.revertWanPort,
      });
    }
  }

  if (dirty) {
    saveTempBoosts(db, boosts);
  }
  return { appliedCount, revertedCount, wanChanged, boosts };
}

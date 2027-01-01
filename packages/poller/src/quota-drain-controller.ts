import net from 'node:net';
import type Database from 'better-sqlite3';
import type { RouterClient } from './router-client.js';
import { getActiveTempBoostDualWanIps } from './temp-boost-controller.js';
import { log } from './logger.js';

export const KV_DRAIN_CONFIG = 'wan.quota_drain.config';
export const KV_DRAIN_STATE = 'wan.quota_drain.state';

export const QUOTA_DRAIN_GROUP_PREFIX = 'quota_drain_';

export const DEFAULT_OWNER_EXCLUDED_MACS: readonly string[] = [
  '3A:CB:5F:7D:4B:A7', // mac Studio (.7)
  '5C:AD:BA:6D:14:3F', // 17 pro max michael (.88)
  '06:CA:45:AB:90:22', // apple watch michael (.186)
  '82:F7:EF:DD:76:FA', // ipad pro m4 (.234)
];

export interface QuotaDrainConfig {
  enabled: boolean;
  /** Activate drain when remaining days <= this threshold (default 4). */
  triggerMaxDays: number;
  /** Activate drain when remaining GB >= this threshold (default 200). */
  triggerMinGb: number;
  /** Stop drain and restore normal routing when remaining GB <= this safety floor (default 30). */
  stopFloorGb: number;
  /** Owner device MAC addresses that ALWAYS stay on Dual-WAN load balancing. */
  excludedMacs: string[];
  /** Optional explicit extra IPs to exclude from drain. */
  excludedIps: string[];
  /** Pause drain manually until next cycle or explicit resume. */
  pausedUntilTs: number | null;
}

export interface SnapshottedWanRule {
  id: number;
  ipGroupName: string;
  wanRouteRuleEn: boolean;
  wanRouteRuleWAN: string;
}

export interface QuotaDrainState {
  active: boolean;
  targetWanId: number | null;
  targetWanName: string | null;
  targetServiceNumber: string | null;
  activatedAt: number | null;
  activatedRemainingGb: number | null;
  activatedRemainingDays: number | null;
  activatedRenewalTs: number | null;
  excludedIpsApplied: string[];
  drainRangesApplied: Array<{ name: string; startIp: string; endIp: string }>;
  /** Exact pre-drain snapshot of existing non-SSH WAN rules modified during drain. */
  ruleSnapshot: SnapshottedWanRule[];
  lastEvaluatedAt: number | null;
  lastActionReason: string | null;
  lastError: string | null;
}

export interface WanDrainCandidate {
  wanId: number;
  wanName: string;
  connected: boolean;
  dslUp: boolean;
  serviceNumber: string;
  remainingGb: number;
  totalGb: number | null;
  remainingDays: number;
  renewalTs: number | null;
}

export interface IpRangeSlice {
  name: string;
  startIp: string;
  endIp: string;
}

export function defaultQuotaDrainConfig(): QuotaDrainConfig {
  return {
    enabled: true,
    triggerMaxDays: 4,
    triggerMinGb: 200,
    stopFloorGb: 30,
    excludedMacs: [...DEFAULT_OWNER_EXCLUDED_MACS],
    excludedIps: [],
    pausedUntilTs: null,
  };
}

export function defaultQuotaDrainState(): QuotaDrainState {
  return {
    active: false,
    targetWanId: null,
    targetWanName: null,
    targetServiceNumber: null,
    activatedAt: null,
    activatedRemainingGb: null,
    activatedRemainingDays: null,
    activatedRenewalTs: null,
    excludedIpsApplied: [],
    drainRangesApplied: [],
    ruleSnapshot: [],
    lastEvaluatedAt: null,
    lastActionReason: null,
    lastError: null,
  };
}

/**
 * Partition LAN host range `<prefix>.2 .. <prefix>.240` into minimal contiguous IP slices
 * while skipping router `.1`, SSH symmetric VIPs `.241..248`, and every excluded owner device IP.
 */
export function computeDrainIpRanges(
  subnetPrefix: string,
  excludedIps: Iterable<string>,
  startOctet = 2,
  endOctet = 240,
  boundarySkipIps?: Iterable<string>,
): IpRangeSlice[] {
  const toOctetSet = (ips?: Iterable<string>): Set<number> => {
    const out = new Set<number>();
    if (!ips) return out;
    for (const raw of ips) {
      const ip = String(raw ?? '').trim();
      if (!net.isIPv4(ip)) continue;
      const parts = ip.split('.');
      if (parts.slice(0, 3).join('.') !== subnetPrefix) continue;
      const last = Number(parts[3]);
      if (Number.isInteger(last) && last >= startOctet && last <= endOctet) {
        out.add(last);
      }
    }
    return out;
  };

  const skip = toOctetSet(excludedIps);
  const trimBounds = toOctetSet(boundarySkipIps);

  const slices: IpRangeSlice[] = [];
  let cursor = startOctet;
  let idx = 1;
  while (cursor <= endOctet) {
    while (cursor <= endOctet && skip.has(cursor)) cursor++;
    if (cursor > endOctet) break;
    let sliceStart = cursor;
    while (cursor <= endOctet && !skip.has(cursor)) cursor++;
    let sliceEnd = cursor - 1;
    // Tenda W30E firmware rejects `setIPGroupList` (code -1) when a range's start or end IP
    // matches an existing single-IP group (e.g. `wafaa` 192.168.0.82). Trim only endpoints
    // that are already covered by their own explicit WAN rule so we never collide or add slices.
    while (sliceStart <= sliceEnd && trimBounds.has(sliceStart)) sliceStart++;
    while (sliceEnd >= sliceStart && trimBounds.has(sliceEnd)) sliceEnd--;
    if (sliceStart > sliceEnd) continue;
    slices.push({
      name: `${QUOTA_DRAIN_GROUP_PREFIX}${idx}`,
      startIp: `${subnetPrefix}.${sliceStart}`,
      endIp: `${subnetPrefix}.${sliceEnd}`,
    });
    idx++;
  }
  return slices;
}

export type DrainDecision =
  | { action: 'activate'; target: WanDrainCandidate; reason: string }
  | { action: 'keep'; target: WanDrainCandidate; reason: string }
  | { action: 'restore'; reason: string }
  | { action: 'noop'; reason: string };

/**
 * Pure deterministic state machine for surplus-quota drain with hysteresis + WAN-health failsafe.
 */
export function evaluateQuotaDrainDecision(
  cfg: QuotaDrainConfig,
  state: QuotaDrainState,
  candidates: WanDrainCandidate[],
  now = Date.now(),
): DrainDecision {
  const paused = cfg.pausedUntilTs !== null && now < cfg.pausedUntilTs;

  if (!cfg.enabled || paused) {
    if (state.active) {
      return {
        action: 'restore',
        reason: paused ? 'تم إيقاف وضع التصفية مؤقتاً بواسطة المالك' : 'تم إيقاف التحويل التلقائي لتصفية الكوتا',
      };
    }
    return { action: 'noop', reason: paused ? 'paused' : 'disabled' };
  }

  const healthyCandidates = candidates.filter((c) => c.connected && c.dslUp);

  if (state.active && state.targetWanId !== null) {
    const cur = candidates.find((c) => c.wanId === state.targetWanId);
    if (!cur) {
      return { action: 'restore', reason: `فقدان بيانات ${state.targetWanName ?? 'WAN'} — استرجاع التوزيع الطبيعي` };
    }
    if (!cur.connected || !cur.dslUp) {
      return {
        action: 'restore',
        reason: `انقطاع ${cur.wanName} — استرجاع التوزيع الطبيعي فوراً لحماية الاتصال`,
      };
    }
    // Check if the line renewed (renewal timestamp moved forward OR remainingDays > triggerMaxDays)
    const renewedByTs =
      state.activatedRenewalTs !== null &&
      cur.renewalTs !== null &&
      cur.renewalTs > state.activatedRenewalTs + 24 * 60 * 60 * 1000;
    if (renewedByTs || cur.remainingDays > cfg.triggerMaxDays) {
      return {
        action: 'restore',
        reason: `تم تجديد باقة ${cur.wanName} (باقي ${cur.remainingDays} يوم) — استرجاع التوزيع الطبيعي والدمج`,
      };
    }
    if (cur.remainingGb <= cfg.stopFloorGb) {
      return {
        action: 'restore',
        reason: `وصلت كوتا ${cur.wanName} لحد الأمان (${cur.remainingGb.toFixed(1)} GB ≤ ${cfg.stopFloorGb} GB) — استرجاع التوزيع الطبيعي قبل الخنق`,
      };
    }
    return {
      action: 'keep',
      target: cur,
      reason: `تصفية ${cur.wanName} نشطة (${cur.remainingGb.toFixed(1)} GB متبقي · باقي ${cur.remainingDays} يوم)`,
    };
  }

  // Not active: check if any healthy WAN meets trigger (remainingDays <= triggerMaxDays AND remainingGb >= triggerMinGb)
  // Require at least 2 connected WANs so Multi-WAN drain actually shifts traffic from another WAN.
  if (healthyCandidates.length < 2) {
    return { action: 'noop', reason: 'single_healthy_wan' };
  }

  const eligible = healthyCandidates
    .filter((c) => c.remainingDays <= cfg.triggerMaxDays && c.remainingGb >= cfg.triggerMinGb)
    .sort((a, b) => {
      const urgA = a.remainingGb / Math.max(1, a.remainingDays);
      const urgB = b.remainingGb / Math.max(1, b.remainingDays);
      return urgB - urgA;
    });

  if (eligible.length === 0) {
    return { action: 'noop', reason: 'thresholds_not_met' };
  }

  const chosen = eligible[0]!;
  return {
    action: 'activate',
    target: chosen,
    reason: `تفعيل تصفية ${chosen.wanName} تلقائياً (${chosen.remainingGb.toFixed(1)} GB متبقي ≥ ${cfg.triggerMinGb} GB وباقي ${chosen.remainingDays} يوم ≤ ${cfg.triggerMaxDays})`,
  };
}

export function getQuotaDrainConfig(db: Database.Database): QuotaDrainConfig {
  const def = defaultQuotaDrainConfig();
  try {
    const row = db.prepare(`SELECT value FROM kv WHERE key = ?`).get(KV_DRAIN_CONFIG) as { value: string } | undefined;
    if (!row?.value) return def;
    const parsed = JSON.parse(row.value) as Partial<QuotaDrainConfig>;
    return {
      enabled: parsed.enabled !== undefined ? Boolean(parsed.enabled) : def.enabled,
      triggerMaxDays:
        typeof parsed.triggerMaxDays === 'number' && parsed.triggerMaxDays >= 1 && parsed.triggerMaxDays <= 15
          ? Math.round(parsed.triggerMaxDays)
          : def.triggerMaxDays,
      triggerMinGb:
        typeof parsed.triggerMinGb === 'number' && parsed.triggerMinGb >= 20 && parsed.triggerMinGb <= 2000
          ? Math.round(parsed.triggerMinGb)
          : def.triggerMinGb,
      stopFloorGb:
        typeof parsed.stopFloorGb === 'number' && parsed.stopFloorGb >= 0 && parsed.stopFloorGb <= 500
          ? Math.round(parsed.stopFloorGb)
          : def.stopFloorGb,
      excludedMacs: Array.isArray(parsed.excludedMacs)
        ? [...new Set(parsed.excludedMacs.map((m) => String(m).trim().toUpperCase()).filter((m) => /^[0-9A-F]{2}(:[0-9A-F]{2}){5}$/.test(m)))]
        : def.excludedMacs,
      excludedIps: Array.isArray(parsed.excludedIps)
        ? [...new Set(parsed.excludedIps.map((ip) => String(ip).trim()).filter((ip) => net.isIPv4(ip)))]
        : [],
      pausedUntilTs: typeof parsed.pausedUntilTs === 'number' && Number.isFinite(parsed.pausedUntilTs) ? parsed.pausedUntilTs : null,
    };
  } catch {
    return def;
  }
}

export function setQuotaDrainConfig(db: Database.Database, patch: Partial<QuotaDrainConfig>): QuotaDrainConfig {
  const cur = getQuotaDrainConfig(db);
  const next: QuotaDrainConfig = {
    enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : cur.enabled,
    triggerMaxDays:
      patch.triggerMaxDays !== undefined && Number.isFinite(Number(patch.triggerMaxDays))
        ? Math.max(1, Math.min(15, Math.round(Number(patch.triggerMaxDays))))
        : cur.triggerMaxDays,
    triggerMinGb:
      patch.triggerMinGb !== undefined && Number.isFinite(Number(patch.triggerMinGb))
        ? Math.max(20, Math.min(2000, Math.round(Number(patch.triggerMinGb))))
        : cur.triggerMinGb,
    stopFloorGb:
      patch.stopFloorGb !== undefined && Number.isFinite(Number(patch.stopFloorGb))
        ? Math.max(0, Math.min(500, Math.round(Number(patch.stopFloorGb))))
        : cur.stopFloorGb,
    excludedMacs:
      patch.excludedMacs !== undefined
        ? [...new Set(patch.excludedMacs.map((m) => String(m).trim().toUpperCase()).filter((m) => /^[0-9A-F]{2}(:[0-9A-F]{2}){5}$/.test(m)))]
        : cur.excludedMacs,
    excludedIps:
      patch.excludedIps !== undefined
        ? [...new Set(patch.excludedIps.map((ip) => String(ip).trim()).filter((ip) => net.isIPv4(ip)))]
        : cur.excludedIps,
    pausedUntilTs:
      patch.pausedUntilTs !== undefined
        ? patch.pausedUntilTs === null
          ? null
          : Number(patch.pausedUntilTs)
        : cur.pausedUntilTs,
  };
  db.prepare(`
    INSERT INTO kv (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(KV_DRAIN_CONFIG, JSON.stringify(next));
  return next;
}

export function getQuotaDrainState(db: Database.Database): QuotaDrainState {
  const def = defaultQuotaDrainState();
  try {
    const row = db.prepare(`SELECT value FROM kv WHERE key = ?`).get(KV_DRAIN_STATE) as { value: string } | undefined;
    if (!row?.value) return def;
    const parsed = JSON.parse(row.value) as Partial<QuotaDrainState>;
    return { ...def, ...parsed };
  } catch {
    return def;
  }
}

function saveQuotaDrainState(db: Database.Database, state: QuotaDrainState): void {
  db.prepare(`
    INSERT INTO kv (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(KV_DRAIN_STATE, JSON.stringify(state));
}

export function resolveExcludedOwnerIps(db: Database.Database, cfg: QuotaDrainConfig, now = Date.now()): string[] {
  const ips = new Set<string>(cfg.excludedIps);
  for (const mac of cfg.excludedMacs) {
    const res = db
      .prepare(`SELECT ip FROM dhcp_reservations WHERE UPPER(mac) = ?`)
      .get(mac) as { ip?: string } | undefined;
    if (res?.ip && net.isIPv4(res.ip)) {
      ips.add(res.ip);
      continue;
    }
    const sample = db
      .prepare(`SELECT ip FROM samples_raw WHERE UPPER(mac) = ? AND ip IS NOT NULL AND ip != '' ORDER BY ts DESC LIMIT 1`)
      .get(mac) as { ip?: string } | undefined;
    if (sample?.ip && net.isIPv4(sample.ip)) {
      ips.add(sample.ip);
    }
  }
  // Include any device currently granted a timed Dual-WAN boost (`now < expiresAt`).
  // Once the boost expires, its IP automatically drops out of this set and returns to normal routing.
  for (const boostedIp of getActiveTempBoostDualWanIps(db, now)) {
    if (net.isIPv4(boostedIp)) ips.add(boostedIp);
  }
  return [...ips].sort((a, b) => Number(a.split('.')[3]) - Number(b.split('.')[3]));
}

function loadWanDrainCandidates(db: Database.Database, now = Date.now()): WanDrainCandidate[] {
  const ports = db
    .prepare(`SELECT wan_id, wan_name, status FROM router_wan_ports ORDER BY wan_id ASC`)
    .all() as Array<{ wan_id: number; wan_name: string; status: string }>;

  const dslMap = new Map<number, string>();
  try {
    const dslRows = db.prepare(`SELECT wan_id, dsl_status FROM wan_dsl_status`).all() as Array<{ wan_id: number; dsl_status: string | null }>;
    for (const d of dslRows) dslMap.set(Number(d.wan_id), String(d.dsl_status ?? 'Up'));
  } catch {}

  const quotaRows = db
    .prepare(`SELECT service_number, wan_id, total_gb, remaining_gb, renewal_ts, remaining_days, synced_at FROM wan_isp_quota WHERE wan_id IS NOT NULL`)
    .all() as Array<{
      service_number: string;
      wan_id: number;
      total_gb: number | null;
      remaining_gb: number | null;
      renewal_ts: number | null;
      remaining_days: number | null;
      synced_at: number;
    }>;

  const out: WanDrainCandidate[] = [];
  for (const q of quotaRows) {
    const wanId = Number(q.wan_id);
    const port = ports.find((p) => Number(p.wan_id) === wanId);
    if (!port || q.remaining_gb === null) continue;

    // Live hybrid remaining GB using wan_samples delta since last My WE sync
    let deltaGb = 0;
    if (q.synced_at > 0) {
      const row = db
        .prepare(`SELECT COALESCE(SUM((down_bytes_per_s + up_bytes_per_s) * 10), 0) AS delta FROM wan_samples WHERE wan_id = ? AND ts > ?`)
        .get(wanId, q.synced_at) as { delta: number } | undefined;
      deltaGb = Math.max(0, Number(row?.delta ?? 0)) / 1e9;
    }
    const remainingGb = Math.round(Math.max(0, Number(q.remaining_gb) - deltaGb) * 100) / 100;
    const remainingDays =
      q.renewal_ts !== null
        ? Math.max(0, Math.ceil((Number(q.renewal_ts) - now) / (24 * 60 * 60 * 1000)))
        : q.remaining_days !== null
          ? Number(q.remaining_days)
          : 999;

    const connected = port.status === 'wired' || port.status === 'connected';
    const dslStatus = dslMap.get(wanId) ?? 'Up';
    const dslUp = dslStatus.toLowerCase() !== 'down';

    out.push({
      wanId,
      wanName: port.wan_name,
      connected,
      dslUp,
      serviceNumber: q.service_number,
      remainingGb,
      totalGb: q.total_gb !== null ? Number(q.total_gb) : null,
      remainingDays,
      renewalTs: q.renewal_ts !== null ? Number(q.renewal_ts) : null,
    });
  }
  return out;
}

/**
 * Reconcile the Tenda W30E Multi-WAN routing table against live WE quota & WAN health.
 * Idempotent: safe to call every 2 minutes from Sampler or manually from the dashboard.
 */
export async function reconcileQuotaDrain(
  db: Database.Database,
  router: RouterClient,
  opts?: { forceRestore?: boolean },
): Promise<{ state: QuotaDrainState; config: QuotaDrainConfig; decision: DrainDecision }> {
  const now = Date.now();
  const cfg = getQuotaDrainConfig(db);
  const state = getQuotaDrainState(db);
  const candidates = loadWanDrainCandidates(db, now);

  const decision: DrainDecision = opts?.forceRestore
    ? { action: 'restore', reason: 'استرجاع التوزيع الطبيعي بطلب من المالك' }
    : evaluateQuotaDrainDecision(cfg, state, candidates, now);

  const routerHost = router.getHost();
  const subnetPrefix = net.isIPv4(routerHost)
    ? routerHost.split('.').slice(0, 3).join('.')
    : '192.168.0';

  if (decision.action === 'activate' || decision.action === 'keep') {
    const target = decision.target;
    const excludedIps = resolveExcludedOwnerIps(db, cfg, now);
    const pinnedSingleIps = await router.getExistingUserSingleIpGroupIps().catch(() => [] as string[]);
    const desiredRanges = computeDrainIpRanges(subnetPrefix, excludedIps, 2, 240, pinnedSingleIps);

    // Verify ACTUAL live router rules (self-heals automatically if router rebooted or a rule was dropped!)
    const liveMatches =
      state.active &&
      state.targetWanId === target.wanId &&
      JSON.stringify(state.drainRangesApplied) === JSON.stringify(desiredRanges) &&
      (await router.hasExactQuotaDrainRoutes(target.wanName, desiredRanges));

    if (!liveMatches) {
      // Write-ahead snapshot: read current pre-drain user rules from router and persist BEFORE mutating
      // so a transient socket drop mid-apply can NEVER lose the restore snapshot!
      let preSnapshot = state.ruleSnapshot;
      if (!state.active || preSnapshot.length === 0) {
        const snapRes = await router.snapshotUserWanRulesForDrain(target.wanName);
        if (snapRes.length > 0) {
          preSnapshot = snapRes;
          saveQuotaDrainState(db, { ...state, ruleSnapshot: preSnapshot, lastEvaluatedAt: now });
        }
      }

      const applied = await router.applyQuotaDrainRoutes({
        targetWanName: target.wanName,
        ranges: desiredRanges,
        existingSnapshot: preSnapshot,
      });
      if (!applied.ok) {
        const errState: QuotaDrainState = {
          ...state,
          lastEvaluatedAt: now,
          lastError: applied.error ?? 'Failed to apply quota drain routes',
        };
        saveQuotaDrainState(db, errState);
        log.warn('quota-drain: apply failed', { error: errState.lastError });
        return { state: errState, config: cfg, decision };
      }

      const nextState: QuotaDrainState = {
        active: true,
        targetWanId: target.wanId,
        targetWanName: target.wanName,
        targetServiceNumber: target.serviceNumber,
        activatedAt: state.active && state.activatedAt ? state.activatedAt : now,
        activatedRemainingGb: state.active && state.activatedRemainingGb !== null ? state.activatedRemainingGb : target.remainingGb,
        activatedRemainingDays: state.active && state.activatedRemainingDays !== null ? state.activatedRemainingDays : target.remainingDays,
        activatedRenewalTs: target.renewalTs,
        excludedIpsApplied: excludedIps,
        drainRangesApplied: desiredRanges,
        ruleSnapshot: applied.ruleSnapshot,
        lastEvaluatedAt: now,
        lastActionReason: decision.reason,
        lastError: null,
      };
      saveQuotaDrainState(db, nextState);
      log.info('quota-drain: activated/synced', {
        targetWan: target.wanName,
        remainingGb: target.remainingGb,
        remainingDays: target.remainingDays,
        excludedIps,
        rangesCount: desiredRanges.length,
        snapshottedRules: applied.ruleSnapshot.length,
      });
      return { state: nextState, config: cfg, decision };
    }

    const updatedState: QuotaDrainState = {
      ...state,
      lastEvaluatedAt: now,
      lastActionReason: decision.reason,
      lastError: null,
    };
    saveQuotaDrainState(db, updatedState);
    return { state: updatedState, config: cfg, decision };
  }

  if (decision.action === 'restore') {
    const restored = await router.restoreQuotaDrainRoutes({
      ruleSnapshot: state.ruleSnapshot,
    });
    if (!restored.ok) {
      const errState: QuotaDrainState = {
        ...state,
        lastEvaluatedAt: now,
        lastError: restored.error ?? 'Failed to restore normal WAN routes',
      };
      saveQuotaDrainState(db, errState);
      log.warn('quota-drain: restore failed', { error: errState.lastError });
      return { state: errState, config: cfg, decision };
    }

    const nextState: QuotaDrainState = {
      ...defaultQuotaDrainState(),
      lastEvaluatedAt: now,
      lastActionReason: decision.reason,
      lastError: null,
    };
    saveQuotaDrainState(db, nextState);
    log.info('quota-drain: restored normal Multi-WAN routing', {
      reason: decision.reason,
      deletedDrainRules: restored.deletedDrainRules,
      restoredRules: restored.restoredRules,
    });
    return { state: nextState, config: cfg, decision };
  }

  const idleState: QuotaDrainState = {
    ...state,
    lastEvaluatedAt: now,
    lastError: null,
  };
  saveQuotaDrainState(db, idleState);
  return { state: idleState, config: cfg, decision };
}

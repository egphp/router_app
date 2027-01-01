import type Database from 'better-sqlite3';
import { RouterClient, AuthError } from './router-client.js';
import { Accumulator } from './accumulator.js';
import { WanAccumulator } from './wan-accumulator.js';
import { OutageMonitor } from './outage.js';
import { RollupWorker } from './rollup.js';
import { IpcBroadcaster } from './ipc.js';
import { SecurityScanner } from './security.js';
import { SystemLogPuller } from './system-log-puller.js';
import { NsfwScanner } from './nsfw-scanner.js';
import { ThresholdAlertMonitor } from './threshold-alerts.js';
import { parseRouterUptime, MIN, sendNewDevicePush, sendNsfwPush, sendSecurityPush, lookupOui, categorizeByName, type RouterTrafficControlState } from '@tenda/shared';
import { log } from './logger.js';
import {
  evaluateNewDeviceTrustWithAi,
  normalizeQosDevices,
  processPendingAutoQos,
  syncQosDevicesToDb,
  syncTrafficControlToDb,
  type AutoQosAppliedOutcome,
} from './traffic-control.js';
import {
  DEFAULT_SSH_INTERNAL_PORT,
  MAX_DYNAMIC_WAN_PORTS,
  SshLocalRelay,
  evaluateSshSelfHeal,
  fallbackSshInternalPortForWan,
  getSshAccessConfig,
  isLocalIpv4,
  probeWanPublicIps,
  resolveMultiWanSshVips,
  syncPortMappingsToDb,
} from './wan-public-ip.js';
import { pollAllUpstreamDslModems } from './huawei-dsl-client.js';
import { MyWeQuotaService } from './mywe-quota-client.js';
import { reconcileQuotaDrain } from './quota-drain-controller.js';
import { reconcileTempBoosts } from './temp-boost-controller.js';

export interface RouterTelemetry {
  ts: number;
  sysInfo: { cpuUsage?: number; memUsage?: number; firmware?: string; model?: string; raw: Record<string, unknown> };
  wanFlow: Array<Record<string, unknown>>;
}

export class Sampler {
  private timer: NodeJS.Timeout | null = null;
  private rollupTimer: NodeJS.Timeout | null = null;
  private logPullTimer: NodeJS.Timeout | null = null;
  private reservationTimer: NodeJS.Timeout | null = null;
  private dslTimer: NodeJS.Timeout | null = null;
  private myWeTimer: NodeJS.Timeout | null = null;
  private myWeService: MyWeQuotaService;
  private lastUptimeSec = 0;
  private accumulator: Accumulator;
  private wanAccumulator: WanAccumulator;
  private outage: OutageMonitor;
  private rollup: RollupWorker;
  private security: SecurityScanner;
  private logPuller: SystemLogPuller;
  private nsfw: NsfwScanner;
  private thresholds: ThresholdAlertMonitor;
  private telemetry: RouterTelemetry | null = null;
  private reservedMacs = new Set<string>();
  private sshRelays = new Map<number, SshLocalRelay>();

  private insertRouterState: Database.Statement;
  private upsertReservation: Database.Statement;
  private deleteReservationsExcept: Database.Statement;

  constructor(
    private readonly db: Database.Database,
    private readonly router: RouterClient,
    private readonly ipc: IpcBroadcaster,
    private readonly intervalMs: number,
    myWeService?: MyWeQuotaService,
  ) {
    this.myWeService = myWeService ?? new MyWeQuotaService();
    this.accumulator = new Accumulator(db);
    this.wanAccumulator = new WanAccumulator(db);
    this.outage = new OutageMonitor(db);
    this.rollup = new RollupWorker(db);
    this.security = new SecurityScanner(db);
    this.logPuller = new SystemLogPuller(db, router);
    this.nsfw = new NsfwScanner(db);
    this.thresholds = new ThresholdAlertMonitor(db);
    this.insertRouterState = db.prepare(`
      INSERT OR REPLACE INTO router_state (ts, uptime_sec, is_reboot, online_count) VALUES (?, ?, ?, ?)
    `);

    this.upsertReservation = db.prepare(`
      INSERT INTO dhcp_reservations (mac, ip, hostname, router_id, updated_at)
      VALUES (@mac, @ip, @hostname, @router_id, @updated_at)
      ON CONFLICT(mac) DO UPDATE SET
        ip = excluded.ip,
        hostname = excluded.hostname,
        router_id = excluded.router_id,
        updated_at = excluded.updated_at
    `);
    this.deleteReservationsExcept = db.prepare(`
      DELETE FROM dhcp_reservations WHERE mac NOT IN (SELECT value FROM json_each(?))
    `);

    const lastState = db.prepare(`SELECT uptime_sec FROM router_state ORDER BY ts DESC LIMIT 1`).get() as { uptime_sec: number } | undefined;
    if (lastState) this.lastUptimeSec = lastState.uptime_sec;

    // Hydrate reserved-MAC cache from DB at startup so the first cycle's
    // security scan already sees whatever the user has reserved.
    try {
      const rows = db.prepare(`SELECT mac FROM dhcp_reservations`).all() as Array<{ mac: string }>;
      for (const r of rows) this.reservedMacs.add(r.mac);
    } catch {
      // Table may not exist yet on a brand-new install — migration runs before start().
    }
  }

  start(): void {
    this.runCycle().catch((e) => log.error('initial cycle error', String(e)));
    this.timer = setInterval(() => {
      this.runCycle().catch((e) => log.error('cycle error', String(e)));
    }, this.intervalMs);
    this.rollupTimer = setInterval(() => this.runRollups(), 5 * MIN);
    // Pull router's own system/attack log every 2 minutes
    this.logPuller.pull().catch((e) => log.warn('initial log pull error', String(e)));
    this.logPullTimer = setInterval(() => {
      this.logPuller.pull().catch((e) => log.warn('log pull error', String(e)));
    }, 2 * MIN);
    // Refresh DHCP Address Reservations every minute. These rarely change but
    // the security scanner needs them fresh to silence findings for reserved
    // MACs (random or otherwise).
    this.refreshReservations().catch((e) => log.warn('initial reservations refresh failed', String(e)));
    this.refreshTrafficControls()
      .then(() => this.reconcileBoostsAndDrain())
      .then(() => this.refreshWanPublicIpsAndSsh())
      .catch((e) => log.warn('initial traffic-controls/public-ip refresh failed', String(e)));
    this.reservationTimer = setInterval(() => {
      this.refreshReservations().catch((e) => log.warn('reservations refresh failed', String(e)));
      this.refreshTrafficControls()
        .then(() => this.reconcileBoostsAndDrain())
        .then(() => this.refreshWanPublicIpsAndSsh())
        .catch((e) => log.warn('traffic-controls/public-ip refresh failed', String(e)));
    }, MIN);
    // Poll upstream Huawei HG633 VDSL modems on startup (after WAN gateways load) and every 2 minutes,
    // then immediately reconcile temporary boosts + automatic surplus-quota drain routing.
    setTimeout(() => {
      this.refreshUpstreamDsl()
        .then(() => this.reconcileBoostsAndDrain({ forceDrainReconcile: true }))
        .catch((e) => log.warn('initial upstream DSL / quota-drain check failed', String(e)));
    }, 4000);
    this.dslTimer = setInterval(() => {
      this.refreshUpstreamDsl()
        .then(() => this.reconcileBoostsAndDrain({ forceDrainReconcile: true }))
        .catch((e) => log.warn('upstream DSL / quota-drain check failed', String(e)));
    }, 2 * MIN);
    // Keep persisted My WE session alive and auto-sync quota every 20 minutes (zero daily re-login)
    setTimeout(() => {
      this.myWeService
        .backgroundSync(this.db)
        .then(() => this.reconcileBoostsAndDrain({ forceDrainReconcile: true }))
        .catch((e) => log.warn('initial My WE background sync failed', String(e)));
    }, 12_000);
    this.myWeTimer = setInterval(() => {
      this.myWeService
        .backgroundSync(this.db)
        .then(() => this.reconcileBoostsAndDrain({ forceDrainReconcile: true }))
        .catch((e) => log.warn('My WE background sync failed', String(e)));
    }, 20 * MIN);
  }

  stop(): void {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    if (this.reservationTimer) { clearInterval(this.reservationTimer); this.reservationTimer = null; }
    if (this.rollupTimer) { clearInterval(this.rollupTimer); this.rollupTimer = null; }
    if (this.logPullTimer) { clearInterval(this.logPullTimer); this.logPullTimer = null; }
    if (this.dslTimer) { clearInterval(this.dslTimer); this.dslTimer = null; }
    if (this.myWeTimer) { clearInterval(this.myWeTimer); this.myWeTimer = null; }
    for (const relay of this.sshRelays.values()) {
      void relay.stop().catch(() => {});
    }
    this.sshRelays.clear();
  }

  isRunning(): boolean {
    return this.timer !== null;
  }

  getTelemetry(): RouterTelemetry | null {
    return this.telemetry;
  }

  async refreshUpstreamDsl() {
    return pollAllUpstreamDslModems(this.db);
  }

  async reconcileBoostsAndDrain(opts?: { forceDrainReconcile?: boolean }): Promise<void> {
    const boostOut = await reconcileTempBoosts(this.db, this.router);
    if (opts?.forceDrainReconcile || boostOut.wanChanged) {
      await reconcileQuotaDrain(this.db, this.router);
    }
    if (boostOut.appliedCount > 0 || boostOut.revertedCount > 0 || boostOut.wanChanged) {
      await this.refreshTrafficControls().catch(() => {});
    }
  }

  async refreshTrafficControls(): Promise<RouterTrafficControlState> {
    const state = await this.router.getTrafficControlState();
    const now = Date.now();
    syncTrafficControlToDb(this.db, state, now);
    this.ipc.broadcast({ type: 'samples-updated', ts: now, deviceCount: state.qosDevices.length });
    return state;
  }

  async refreshWanPublicIpsAndSsh(opts?: { forceDdnsSync?: boolean }): Promise<Map<number, string | null>> {
    const now = Date.now();
    try {
      let mappings = await this.router.getPortMappings({ throwOnError: true });
      const sshCfg = getSshAccessConfig(this.db, this.router.getHost());
      if (sshCfg.enabled && sshCfg.targetIp) {
        const wanBindings = (
          this.db
            .prepare(`SELECT ip, wan_port, rule_enabled FROM router_wan_bindings`)
            .all() as Array<{ ip: string; wan_port: string; rule_enabled: number }>
        ).map((b) => ({ ip: b.ip, wanPort: b.wan_port, ruleEnabled: b.rule_enabled === 1 }));
        const policyRow = this.db
          .prepare(`SELECT value FROM kv WHERE key = 'router.wan_route_policy'`)
          .get() as { value: string } | undefined;
        const activePorts = this.db
          .prepare(`SELECT wan_id FROM router_wan_ports WHERE status IN ('wired', 'connected')`)
          .all() as Array<{ wan_id: number }>;
        const activeWanIds = new Set<number>(activePorts.map((p) => Number(p.wan_id)));
        const vips = resolveMultiWanSshVips(sshCfg.targetIp, activeWanIds);

        const heal = evaluateSshSelfHeal({
          sshCfg,
          vips,
          mappings,
          wanBindings,
          wanRoutePolicy: policyRow?.value ?? null,
          activeWanIds,
        });
        if (heal.needsRepair) {
          log.info('sampler: self-healing Multi-WAN SSH config', {
            reasons: heal.reasons,
            activeWanIds: [...activeWanIds].sort((a, b) => a - b),
          });
          await this.router.configureSshPortMapping({
            enabled: true,
            targetIp: sshCfg.targetIp,
            wan1TargetIp: vips.ipByWan[1] ?? vips.wan1Ip,
            wan2TargetIp: vips.ipByWan[2] ?? vips.wan2Ip,
            wanTargetIps: vips.ipByWan,
            wanIds: activeWanIds.size > 0 ? [...activeWanIds].sort((a, b) => a - b) : [1, 2],
            externalPort: sshCfg.externalPort,
          });
          mappings = await this.router.getPortMappings({ throwOnError: true });
          await this.refreshTrafficControls().catch((err) =>
            log.debug('post-ssh-heal traffic-controls refresh skipped', String(err)),
          );
        }
      }
      syncPortMappingsToDb(this.db, mappings, now);
      await this.reconcileSshRelay(mappings);
    } catch (e) {
      log.debug('port-mapping sync skipped', String(e));
    }

    const ips = await probeWanPublicIps(this.db, this.router, { now, forceDdnsSync: opts?.forceDdnsSync });
    this.ipc.broadcast({ type: 'samples-updated', ts: Date.now(), deviceCount: ips.size });
    return ips;
  }

  async reconcileSshRelay(mappings?: Awaited<ReturnType<RouterClient['getPortMappings']>>): Promise<void> {
    const sshCfg = getSshAccessConfig(this.db, this.router.getHost());
    const list = mappings ?? (await this.router.getPortMappings());
    const fallbackPorts = new Set<number>();
    for (let wanId = 2; wanId <= MAX_DYNAMIC_WAN_PORTS; wanId++) {
      fallbackPorts.add(fallbackSshInternalPortForWan(wanId));
    }

    const neededPorts = new Set<number>();
    if (sshCfg.enabled && sshCfg.targetIp && isLocalIpv4(sshCfg.targetIp)) {
      for (const m of list) {
        if (
          m.enabled &&
          m.serverIp === sshCfg.targetIp &&
          m.internalPort !== DEFAULT_SSH_INTERNAL_PORT &&
          fallbackPorts.has(m.internalPort)
        ) {
          neededPorts.add(m.internalPort);
        }
      }
    }

    for (const port of neededPorts) {
      let relay = this.sshRelays.get(port);
      if (!relay) {
        relay = new SshLocalRelay(port);
        this.sshRelays.set(port, relay);
      }
      if (!relay.isRunning()) {
        await relay.start();
      }
    }

    for (const [port, relay] of [...this.sshRelays.entries()]) {
      if (!neededPorts.has(port)) {
        if (relay.isRunning()) {
          await relay.stop();
        }
        this.sshRelays.delete(port);
      }
    }
  }

  async refreshDhcpReservations(): Promise<void> {
    await this.refreshReservations();
    this.ipc.broadcast({ type: 'samples-updated', ts: Date.now(), deviceCount: this.reservedMacs.size });
  }

  private async runCycle(): Promise<void> {
    const cycleStart = Date.now();
    try {
      const status = await this.router.getSystemStatus();
      const uptimeSec = parseRouterUptime(status.runTime);
      const now = Date.now();

      let isReboot = false;
      if (this.lastUptimeSec > 0 && uptimeSec < this.lastUptimeSec) {
        isReboot = true;
        this.outage.recordReboot(now, this.lastUptimeSec, uptimeSec);
      }
      this.insertRouterState.run(now, uptimeSec, isReboot ? 1 : 0, status.onlineHostCount);
      this.lastUptimeSec = uptimeSec;

      const [devices, wanFlux] = await Promise.all([
        this.router.getDeviceList(),
        this.router.getWanFlux(),
      ]);
      const result = this.accumulator.process(now, devices, isReboot, wanFlux);
      const wanResult = this.wanAccumulator.process(now, wanFlux);
      try {
        syncQosDevicesToDb(this.db, normalizeQosDevices(devices), now);
      } catch (e) {
        log.debug('qos sync skipped', String(e));
      }

      // Automatically apply SD speed cap (default 256 KB/s down / 64 KB/s up) + DHCP Reservation to newly joined devices
      let autoApplied = new Map<string, AutoQosAppliedOutcome>();
      try {
        autoApplied = await processPendingAutoQos(this.db, this.router, now);
        if (autoApplied.size > 0) {
          for (const [mac, outcome] of autoApplied.entries()) {
            if (outcome.reservedIp) this.reservedMacs.add(mac);
          }
          log.info('auto-applied new-device protections (SD cap / DHCP reservation)', {
            devices: Object.fromEntries(autoApplied.entries()),
          });
          this.annotateNewDeviceAlertsWithAutoCap(autoApplied);
        }
      } catch (e) {
        log.warn('auto-qos enforcement error', String(e));
      }

      // NSFW URL detection (cheap; scans new router_syslog + UDP router_log rows, plus async zero-day Gemini Decision triage).
      const nsfwResult = this.nsfw.scan(now);
      if (nsfwResult.pushCandidates.length > 0) {
        void this.sendNsfwNotifications(nsfwResult.pushCandidates).catch((e) => {
          log.warn('nsfw push notification failed', String(e));
        });
      }
      void this.nsfw
        .tickAiDomainTriage(now)
        .then((aiNsfw) => {
          if (aiNsfw.pushCandidates.length > 0) {
            return this.sendNsfwNotifications(aiNsfw.pushCandidates);
          }
        })
        .catch((e) => log.debug('nsfw ai triage tick skipped', String(e)));

      // Security checks every cycle (with internal dedupe). Pass the cached
      // reserved-MAC set so the scanner can skip findings for devices the user
      // has explicitly bound on the router.
      const sec = this.security.scan(now, devices, this.reservedMacs);
      if (sec.length > 0) {
        log.warn('security checks fired', { count: sec.length, rules: [...new Set(sec.map(s => s.rule))] });
        void this.security.triageFindingsWithAi(sec, now).catch(() => {});
        void this.sendSecurityNotifications(sec).catch((e) => {
          log.warn('security push notification failed', String(e));
        });
      }

      void this.thresholds.scan(now).catch((e) => {
        log.warn('threshold notification scan failed', String(e));
      });

      this.outage.recordSuccess(now);
      this.ipc.broadcast({ type: 'samples-updated', ts: now, deviceCount: result.deviceCount });
      if (result.newDevices.length > 0) {
        log.info('new devices detected', { macs: result.newDevices });
        for (const mac of result.newDevices) {
          void evaluateNewDeviceTrustWithAi(this.db, mac, now).catch(() => {});
        }
        void this.sendNewDeviceNotifications(result.newDevices, devices, autoApplied).catch((e) => {
          log.warn('new-device push notification failed', String(e));
        });
      }

      // Extended telemetry: pull CPU/RAM + WAN flow opportunistically (every cycle).
      // Errors are swallowed inside the methods; cache is best-effort.
      try {
        const [sysInfo, wanFlow] = await Promise.all([
          this.router.getSysInfo(),
          this.router.getWanFlow(),
        ]);
        this.telemetry = { ts: now, sysInfo, wanFlow };
      } catch {
        // keep previous telemetry
      }

      const elapsed = Date.now() - cycleStart;
      log.debug('cycle ok', {
        elapsed_ms: elapsed,
        devices: result.deviceCount,
        new: result.newDevices.length,
        deltaDownMB: (result.totalBytesDownDelta / 1024 / 1024).toFixed(2),
        deltaUpKB: (result.totalBytesUpDelta / 1024).toFixed(2),
        wanDownKB: (wanResult.bytesDown / 1024).toFixed(2),
        wanUpKB: (wanResult.bytesUp / 1024).toFixed(2),
        is_reboot: isReboot,
      });
    } catch (err) {
      const now = Date.now();
      const reason = err instanceof AuthError ? 'auth_fail' : 'unreachable';
      this.outage.recordFailure(now, reason, String(err));
      log.warn('cycle failed', { reason, err: String(err) });
    }
  }

  private runRollups(): void {
    const now = Date.now();
    try {
      this.rollup.repairDoubleCounting(now);
      this.rollup.rollupHour(now);
      this.rollup.rollupDay(now);
      this.rollup.rollupMonth(now);
      const h = new Date().getHours();
      if (h === 3) this.rollup.pruneOld(now);
    } catch (e) {
      log.error('rollup failed', String(e));
    }
  }

  /**
   * Pull the router's Address Reservation list and persist it locally. The
   * cached set is read by the security scanner to silence random_mac_device
   * findings for any MAC the user has already bound to a fixed IP.
   */
  private async refreshReservations(): Promise<void> {
    const list = await this.router.getDhcpReservations();
    const now = Date.now();
    const bound = list.filter((r) => r.bindStatus === true);
    const macs = bound.map((r) => normalizeMac(r.bindMACAddr)).filter((m) => m.length > 0);

    const txn = this.db.transaction(() => {
      for (const r of bound) {
        const mac = normalizeMac(r.bindMACAddr);
        if (!mac) continue;
        this.upsertReservation.run({
          mac,
          ip: r.bindIPAddr,
          hostname: (r.hostName && r.hostName !== '(null)') ? r.hostName : null,
          router_id: r.ID,
          updated_at: now,
        });
      }
      // Remove rows the router no longer reports as reserved.
      this.deleteReservationsExcept.run(JSON.stringify(macs));
      // Auto-dismiss any still-active random_mac_device finding whose MAC is
      // now reserved. This handles the case where the user reserved an MAC
      // after the alert was already raised — we don't want a stale finding
      // sitting in the inbox for a device they've already accepted.
      this.db.prepare(`
        UPDATE alerts
        SET dismissed_at = ?
        WHERE kind = 'security'
          AND dismissed_at IS NULL
          AND json_extract(payload, '$.rule') = 'random_mac_device'
          AND mac IN (SELECT mac FROM dhcp_reservations)
      `).run(now);
    });
    txn();

    // Refresh the in-memory set used by the security scanner.
    const next = new Set<string>(macs);
    this.reservedMacs.clear();
    for (const m of next) this.reservedMacs.add(m);
    log.debug('reservations refreshed', { count: macs.length });
  }

  private annotateNewDeviceAlertsWithAutoCap(
    autoApplied: Map<string, AutoQosAppliedOutcome>,
  ): void {
    const findAlert = this.db.prepare(`
      SELECT id, payload FROM alerts
      WHERE kind = 'new_device' AND mac = ?
      ORDER BY id DESC LIMIT 1
    `);
    const updateAlert = this.db.prepare(`UPDATE alerts SET payload = ? WHERE id = ?`);
    for (const [mac, outcome] of autoApplied.entries()) {
      const row = findAlert.get(mac) as { id: number; payload: string | null } | undefined;
      if (!row) continue;
      let parsed: Record<string, unknown> = {};
      try {
        parsed = row.payload ? JSON.parse(row.payload) : {};
      } catch {
        parsed = {};
      }
      if (outcome.downloadLimitKBs !== null) parsed.auto_limited_down_kbs = outcome.downloadLimitKBs;
      if (outcome.uploadLimitKBs !== null) parsed.auto_limited_up_kbs = outcome.uploadLimitKBs;
      if (outcome.reservedIp) parsed.auto_reserved_ip = outcome.reservedIp;
      updateAlert.run(JSON.stringify(parsed), row.id);
    }
  }

  private async sendNewDeviceNotifications(
    newMacs: string[],
    devices: Array<{ hostMAC?: string; hostName?: string; hostIP?: string }>,
    autoApplied: Map<string, AutoQosAppliedOutcome>,
  ): Promise<void> {
    const byMac = new Map<string, { hostMAC?: string; hostName?: string; hostIP?: string }>();
    for (const device of devices) {
      const mac = normalizeMac(device.hostMAC);
      if (mac) byMac.set(mac, device);
    }
    for (const mac of newMacs) {
      const normalized = normalizeMac(mac);
      if (!normalized) continue;
      const device = byMac.get(normalized);
      const oui = lookupOui(normalized);
      const outcome = autoApplied.get(normalized);
      const autoLimited =
        outcome && outcome.downloadLimitKBs !== null && outcome.uploadLimitKBs !== null
          ? { downloadLimitKBs: outcome.downloadLimitKBs, uploadLimitKBs: outcome.uploadLimitKBs }
          : null;
      const result = await sendNewDevicePush(this.db, {
        mac: normalized,
        hostname: device?.hostName ?? null,
        ip: device?.hostIP ?? null,
        vendor: oui.vendor,
        category: categorizeByName(device?.hostName) ?? oui.category ?? null,
        autoLimited,
        autoReservedIp: outcome?.reservedIp ?? null,
      });
      log.info('new-device push result', { mac: normalized, ...result });
    }
  }

  private async sendNsfwNotifications(hits: Array<{ mac: string | null; ip: string | null; domain: string; category: string }>): Promise<void> {
    for (const hit of hits) {
      const result = await sendNsfwPush(this.db, hit);
      log.warn('nsfw push result', { mac: hit.mac, ip: hit.ip, domain: hit.domain, ...result });
    }
  }

  private async sendSecurityNotifications(checks: Array<{ rule: string; severity: string; mac: string | null; message: string; detail?: any }>): Promise<void> {
    for (const check of checks) {
      const result = await sendSecurityPush(this.db, {
        rule: check.rule,
        severity: check.severity,
        mac: check.mac,
        message: check.message,
        ip: check.detail?.ip ?? null,
      });
      log.warn('security push result', { rule: check.rule, mac: check.mac, ...result });
    }
  }
}

function normalizeMac(value: unknown): string {
  if (typeof value !== 'string') return '';
  const mac = value.trim().toUpperCase();
  return /^[0-9A-F]{2}(?::[0-9A-F]{2}){5}$/.test(mac) ? mac : '';
}

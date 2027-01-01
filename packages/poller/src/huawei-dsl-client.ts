import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { log } from './logger.js';
import { loadWanIspConfig, type UpstreamModemConfig } from './wan-isp-config.js';

export type Upgrade70MVerdict = 'unsupported' | 'marginal' | 'supported';

export interface HuaweiDslSnapshot {
  wanId: number;
  modemHost: string;
  modemModel: string | null;
  modemSerial: string | null;
  firmware: string | null;
  modemUptimeSec: number | null;
  pppoeUsername: string | null;
  pppoeAcName: string | null;
  wanIpv4: string | null;
  wanGatewayIpv4: string | null;
  dslStatus: string | null;
  modulation: string | null;
  dataPath: string | null;
  downCurrKbps: number | null;
  upCurrKbps: number | null;
  downMaxKbps: number | null;
  upMaxKbps: number | null;
  downSnrDb: number | null;
  upSnrDb: number | null;
  downAttenDb: number | null;
  upAttenDb: number | null;
  downPowerDbm: number | null;
  upPowerDbm: number | null;
  inpDown: number | null;
  inpUp: number | null;
  interleaveDelayDs: number | null;
  interleaveDelayUs: number | null;
  showtimeSec: number | null;
  upgrade70mVerdict: Upgrade70MVerdict;
  upgrade70mReasonAr: string;
  checkedAt: number;
  lastError: string | null;
}

function runCurl(args: string[], timeoutMs = 8000): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile('/usr/bin/curl', args, { timeout: timeoutMs, maxBuffer: 256 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(stderr.trim() || err.message));
        return;
      }
      resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
  });
}

function parseHuaweiJson(raw: string): Record<string, unknown> | null {
  const cleaned = raw.trim().replace(/^while\(1\);\s*\/\*/, '').replace(/\*\/\s*$/, '').trim();
  if (!cleaned || cleaned.startsWith('<')) return null;
  try {
    const parsed = JSON.parse(cleaned);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function numOrNull(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function strOrNull(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t ? t : null;
}

export function evaluateVdslUpgrade70M(input: {
  downMaxKbps: number | null;
  downCurrKbps: number | null;
  downSnrDb: number | null;
  downAttenDb: number | null;
  dslStatus: string | null;
}): { verdict: Upgrade70MVerdict; reasonAr: string } {
  const maxMbps = input.downMaxKbps !== null ? input.downMaxKbps / 1000 : null;
  const snr = input.downSnrDb;
  const atten = input.downAttenDb;

  if (input.dslStatus && input.dslStatus.toLowerCase() !== 'up') {
    return {
      verdict: 'unsupported',
      reasonAr: 'الخط غير متصل (DSL Down) — لا يمكن تقييم الترقية الآن',
    };
  }
  if (maxMbps === null) {
    return {
      verdict: 'unsupported',
      reasonAr: 'بيانات سعة الخط غير متوفرة من المودم',
    };
  }
  const maxTxt = maxMbps.toFixed(1);
  const snrTxt = snr !== null ? `${snr.toFixed(1)} dB` : 'غير معروف';
  const attenTxt = atten !== null ? `${atten.toFixed(1)} dB` : 'غير معروف';

  if (maxMbps < 55 || (atten !== null && atten >= 16.5)) {
    return {
      verdict: 'unsupported',
      reasonAr: `لا يتحمل 70 ميجا — أقصى سعة فعلية ${maxTxt} ميجا · هامش ${snrTxt} · تشويش ${attenTxt}`,
    };
  }
  if (maxMbps < 72 || (snr !== null && snr < 8.5)) {
    return {
      verdict: 'marginal',
      reasonAr: `حدي — أقصى سعة ${maxTxt} ميجا فقط · هامش ${snrTxt}، الترقية قد تسبب تقطيع`,
    };
  }
  return {
    verdict: 'supported',
    reasonAr: `يتحمل 70 ميجا بأمان — أقصى سعة ${maxTxt} ميجا · هامش ${snrTxt} · تشويش ${attenTxt}`,
  };
}

export async function fetchHuaweiHg633Snapshot(
  modem: UpstreamModemConfig,
  wanId: number,
  now = Date.now(),
): Promise<HuaweiDslSnapshot> {
  const cookieFile = path.join(os.tmpdir(), `hg633-${process.pid}-${wanId}-${crypto.randomBytes(4).toString('hex')}.cj`);
  try {
    // 1. Fetch landing page to acquire SessionID_R3 cookie and CSRF tokens
    const init = await runCurl(['-skL', '--max-time', '6', '-c', cookieFile, `http://${modem.host}/`]);
    const mParam = init.stdout.match(/name="csrf_param"\s+content="([^"]+)"/);
    const mToken = init.stdout.match(/name="csrf_token"\s+content="([^"]+)"/);
    if (!mParam?.[1] || !mToken?.[1]) {
      throw new Error(`HG633 CSRF meta tags missing on ${modem.host}`);
    }
    const csrfParam = mParam[1];
    const csrfToken = mToken[1];

    // 2. Authenticate via HG633 sha256(user + base64(sha256_hex(password)) + csrf_param + csrf_token)
    const pwdShaHex = crypto.createHash('sha256').update(modem.password).digest('hex');
    const pwdB64 = Buffer.from(pwdShaHex, 'utf8').toString('base64');
    const finalHash = crypto
      .createHash('sha256')
      .update(`${modem.username}${pwdB64}${csrfParam}${csrfToken}`)
      .digest('hex');

    const loginBody = JSON.stringify({
      csrf: { csrf_param: csrfParam, csrf_token: csrfToken },
      data: { UserName: modem.username, Password: finalHash },
    });
    const loginRes = await runCurl([
      '-skL', '--max-time', '6',
      '-b', cookieFile, '-c', cookieFile,
      '-H', 'Content-Type: application/json',
      '-H', `Referer: https://${modem.host}/`,
      '-X', 'POST', '-d', loginBody,
      `https://${modem.host}/api/system/user_login`,
    ]);
    const loginJson = parseHuaweiJson(loginRes.stdout);
    if (!loginJson || loginJson.errorCategory !== 'ok') {
      throw new Error(`HG633 login failed on ${modem.host}: ${String(loginJson?.errorCategory ?? loginRes.stdout.slice(0, 120))}`);
    }

    // 3. Query DSL stats, active WAN PPPoE status, and device info
    const [dslRaw, wanRaw, devRaw] = await Promise.all([
      runCurl(['-skL', '--max-time', '6', '-b', cookieFile, '-H', `Referer: https://${modem.host}/`, `https://${modem.host}/api/ntwk/dslinfo`]),
      runCurl(['-skL', '--max-time', '6', '-b', cookieFile, '-H', `Referer: https://${modem.host}/`, `https://${modem.host}/api/ntwk/wan?type=active`]),
      runCurl(['-skL', '--max-time', '6', '-b', cookieFile, '-H', `Referer: https://${modem.host}/`, `https://${modem.host}/api/system/deviceinfo`]),
    ]);

    const dsl = parseHuaweiJson(dslRaw.stdout) ?? {};
    const wan = parseHuaweiJson(wanRaw.stdout) ?? {};
    const dev = parseHuaweiJson(devRaw.stdout) ?? {};

    const downCurrKbps = numOrNull(dsl.DownCurrRate);
    const upCurrKbps = numOrNull(dsl.UpCurrRate);
    const downMaxKbps = numOrNull(dsl.DownstreamMaxBitRate);
    const upMaxKbps = numOrNull(dsl.UpstreamMaxBitRate);
    const downSnrDb = numOrNull(dsl.DownMargin);
    const upSnrDb = numOrNull(dsl.UpMargin);
    const downAttenDb = numOrNull(dsl.DownAttenuation);
    const upAttenDb = numOrNull(dsl.UpAttenuation);
    const dslStatus = strOrNull(dsl.Status);

    const eval70 = evaluateVdslUpgrade70M({
      downMaxKbps,
      downCurrKbps,
      downSnrDb,
      downAttenDb,
      dslStatus,
    });

    return {
      wanId,
      modemHost: modem.host,
      modemModel: strOrNull(dev.DeviceName),
      modemSerial: strOrNull(dev.SerialNumber),
      firmware: strOrNull(dev.SoftwareVersion),
      modemUptimeSec: numOrNull(dev.UpTime),
      pppoeUsername: strOrNull(wan.Username),
      pppoeAcName: strOrNull(wan.PPPoEACName),
      wanIpv4: strOrNull(wan.IPv4Addr),
      wanGatewayIpv4: strOrNull(wan.IPv4Gateway),
      dslStatus,
      modulation: strOrNull(dsl.Modulation),
      dataPath: strOrNull(dsl.DataPath),
      downCurrKbps,
      upCurrKbps,
      downMaxKbps,
      upMaxKbps,
      downSnrDb,
      upSnrDb,
      downAttenDb,
      upAttenDb,
      downPowerDbm: numOrNull(dsl.DownPower),
      upPowerDbm: numOrNull(dsl.UpPower),
      inpDown: numOrNull(dsl.ImpulsoNoiseProDs),
      inpUp: numOrNull(dsl.ImpulsoNoiseProUs),
      interleaveDelayDs: numOrNull(dsl.InterleaveDelayDs),
      interleaveDelayUs: numOrNull(dsl.InterleaveDelayUs),
      showtimeSec: numOrNull(dsl.ShowtimeStart),
      upgrade70mVerdict: eval70.verdict,
      upgrade70mReasonAr: eval70.reasonAr,
      checkedAt: now,
      lastError: null,
    };
  } finally {
    try { fs.unlinkSync(cookieFile); } catch {}
  }
}

export function upsertWanDslSnapshot(db: Database.Database, s: HuaweiDslSnapshot): void {
  db.prepare(`
    INSERT INTO wan_dsl_status (
      wan_id, modem_host, modem_model, modem_serial, firmware, modem_uptime_sec,
      pppoe_username, pppoe_ac_name, wan_ipv4, wan_gateway_ipv4,
      dsl_status, modulation, data_path,
      down_curr_kbps, up_curr_kbps, down_max_kbps, up_max_kbps,
      down_snr_db, up_snr_db, down_atten_db, up_atten_db,
      down_power_dbm, up_power_dbm, inp_down, inp_up,
      interleave_delay_ds, interleave_delay_us, showtime_sec,
      upgrade_70m_verdict, upgrade_70m_reason_ar, checked_at, last_error
    ) VALUES (
      @wanId, @modemHost, @modemModel, @modemSerial, @firmware, @modemUptimeSec,
      @pppoeUsername, @pppoeAcName, @wanIpv4, @wanGatewayIpv4,
      @dslStatus, @modulation, @dataPath,
      @downCurrKbps, @upCurrKbps, @downMaxKbps, @upMaxKbps,
      @downSnrDb, @upSnrDb, @downAttenDb, @upAttenDb,
      @downPowerDbm, @upPowerDbm, @inpDown, @inpUp,
      @interleaveDelayDs, @interleaveDelayUs, @showtimeSec,
      @upgrade70mVerdict, @upgrade70mReasonAr, @checkedAt, @lastError
    )
    ON CONFLICT(wan_id) DO UPDATE SET
      modem_host = excluded.modem_host,
      modem_model = COALESCE(excluded.modem_model, wan_dsl_status.modem_model),
      modem_serial = COALESCE(excluded.modem_serial, wan_dsl_status.modem_serial),
      firmware = COALESCE(excluded.firmware, wan_dsl_status.firmware),
      modem_uptime_sec = COALESCE(excluded.modem_uptime_sec, wan_dsl_status.modem_uptime_sec),
      pppoe_username = COALESCE(excluded.pppoe_username, wan_dsl_status.pppoe_username),
      pppoe_ac_name = COALESCE(excluded.pppoe_ac_name, wan_dsl_status.pppoe_ac_name),
      wan_ipv4 = COALESCE(excluded.wan_ipv4, wan_dsl_status.wan_ipv4),
      wan_gateway_ipv4 = COALESCE(excluded.wan_gateway_ipv4, wan_dsl_status.wan_gateway_ipv4),
      dsl_status = COALESCE(excluded.dsl_status, wan_dsl_status.dsl_status),
      modulation = COALESCE(excluded.modulation, wan_dsl_status.modulation),
      data_path = COALESCE(excluded.data_path, wan_dsl_status.data_path),
      down_curr_kbps = COALESCE(excluded.down_curr_kbps, wan_dsl_status.down_curr_kbps),
      up_curr_kbps = COALESCE(excluded.up_curr_kbps, wan_dsl_status.up_curr_kbps),
      down_max_kbps = COALESCE(excluded.down_max_kbps, wan_dsl_status.down_max_kbps),
      up_max_kbps = COALESCE(excluded.up_max_kbps, wan_dsl_status.up_max_kbps),
      down_snr_db = COALESCE(excluded.down_snr_db, wan_dsl_status.down_snr_db),
      up_snr_db = COALESCE(excluded.up_snr_db, wan_dsl_status.up_snr_db),
      down_atten_db = COALESCE(excluded.down_atten_db, wan_dsl_status.down_atten_db),
      up_atten_db = COALESCE(excluded.up_atten_db, wan_dsl_status.up_atten_db),
      down_power_dbm = COALESCE(excluded.down_power_dbm, wan_dsl_status.down_power_dbm),
      up_power_dbm = COALESCE(excluded.up_power_dbm, wan_dsl_status.up_power_dbm),
      inp_down = COALESCE(excluded.inp_down, wan_dsl_status.inp_down),
      inp_up = COALESCE(excluded.inp_up, wan_dsl_status.inp_up),
      interleave_delay_ds = COALESCE(excluded.interleave_delay_ds, wan_dsl_status.interleave_delay_ds),
      interleave_delay_us = COALESCE(excluded.interleave_delay_us, wan_dsl_status.interleave_delay_us),
      showtime_sec = COALESCE(excluded.showtime_sec, wan_dsl_status.showtime_sec),
      upgrade_70m_verdict = COALESCE(excluded.upgrade_70m_verdict, wan_dsl_status.upgrade_70m_verdict),
      upgrade_70m_reason_ar = COALESCE(excluded.upgrade_70m_reason_ar, wan_dsl_status.upgrade_70m_reason_ar),
      checked_at = excluded.checked_at,
      last_error = excluded.last_error
  `).run(s);
}

/**
 * Poll all configured upstream Huawei HG633 VDSL modems and auto-map each one to the right
 * Tenda WAN port via `router_wan_ports.wan_gateway` (with fallback to configured `wanId`).
 */
export async function pollAllUpstreamDslModems(
  db: Database.Database,
  now = Date.now(),
): Promise<HuaweiDslSnapshot[]> {
  const cfg = loadWanIspConfig();
  if (cfg.modems.length === 0) return [];

  // Map gateway IP -> wan_id dynamically from live router_wan_ports
  const gwToWan = new Map<string, number>();
  try {
    const rows = db
      .prepare(`SELECT wan_id, wan_gateway FROM router_wan_ports WHERE wan_gateway IS NOT NULL AND wan_gateway != ''`)
      .all() as Array<{ wan_id: number; wan_gateway: string }>;
    for (const r of rows) {
      gwToWan.set(r.wan_gateway.trim(), Number(r.wan_id));
    }
  } catch {
    // ignore if table not ready
  }

  const results: HuaweiDslSnapshot[] = [];
  for (let i = 0; i < cfg.modems.length; i++) {
    const modem = cfg.modems[i]!;
    const resolvedWanId = gwToWan.get(modem.host) ?? modem.wanId ?? (i + 1);
    try {
      const snap = await fetchHuaweiHg633Snapshot(modem, resolvedWanId, now);
      upsertWanDslSnapshot(db, snap);
      results.push(snap);
      log.info('dsl: polled HG633 modem', {
        wanId: resolvedWanId,
        host: modem.host,
        pppoe: snap.pppoeUsername,
        downKbps: snap.downCurrKbps,
        maxKbps: snap.downMaxKbps,
        snrDb: snap.downSnrDb,
        attenDb: snap.downAttenDb,
      });
    } catch (e) {
      const msg = String(e).slice(0, 240);
      log.warn('dsl: HG633 poll failed', { wanId: resolvedWanId, host: modem.host, error: msg });
      db.prepare(`
        INSERT INTO wan_dsl_status (wan_id, modem_host, checked_at, last_error)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(wan_id) DO UPDATE SET
          modem_host = excluded.modem_host,
          checked_at = excluded.checked_at,
          last_error = excluded.last_error
      `).run(resolvedWanId, modem.host, now, msg);
    }
  }
  return results;
}

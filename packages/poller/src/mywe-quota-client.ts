import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { log } from './logger.js';
import {
  loadWanIspConfig,
  saveWanIspConfig,
  toFbbId,
  type MyWeAccountConfig,
} from './wan-isp-config.js';

const MYWE_PORTAL = 'https://my.te.eg/';
const MYWE_API = 'https://api-my.te.eg/echannel/service/besapp/base/rest/busiservice';
const MYWE_CAPTCHA_URL = 'https://captcha.te.eg/api/Captcha/GenerateCaptcha';
const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export interface MyWeLineQuotaRecord {
  serviceNumber: string;
  fbbId: string;
  wanId: number | null;
  provider: string;
  subscriberId: string | null;
  accountId: string | null;
  pppoeUsername: string | null;
  ownerName: string | null;
  planName: string | null;
  planSpeedMbps: number | null;
  status: string | null;
  totalGb: number | null;
  usedGb: number | null;
  remainingGb: number | null;
  extraGb: number | null;
  balanceEgp: number | null;
  renewalCostEgp: number | null;
  cycleStartTs: number | null;
  renewalTs: number | null;
  remainingDays: number | null;
  wanBytesAtSync: number | null;
  syncedAt: number;
  lastError: string | null;
  rawJson: string | null;
}

export type MyWeSyncResult =
  | { ok: true; status: 'synced'; lines: MyWeLineQuotaRecord[]; cachedSession: boolean }
  | { ok: true; status: 'captcha_required'; challengeId: string; captchaDataUri: string; expiresAt: number }
  | { ok: false; status: 'not_configured' | 'blocked' | 'error'; error: string };

interface PendingCaptchaChallenge {
  id: string;
  cookieFile: string;
  imgCacheKey: string;
  loginAcctId: string;
  password: string;
  expiresAt: number;
}

interface CachedWeSession {
  cookieFile: string;
  csrfToken: string;
  utoken: string | null;
  subscriberId: string;
  servNumber: string;
  ownerName: string | null;
  expiresAt: number;
}

const CHALLENGE_TTL_MS = 3 * 60 * 1000;
const SESSION_TTL_MS = 10 * 60 * 1000;

function runCurlJson(
  url: string,
  cookieFile: string,
  payload: unknown,
  extraHeaders: Record<string, string> = {},
  timeoutMs = 15_000,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const args = [
      '-s', '--max-time', String(Math.ceil(timeoutMs / 1000)),
      '-b', cookieFile, '-c', cookieFile,
      '-H', 'Origin: https://my.te.eg',
      '-H', 'Referer: https://my.te.eg/',
      '-H', 'Accept: application/json, text/plain, */*',
      '-H', 'Accept-Language: en-US,en;q=0.9',
      '-H', 'Content-Type: application/json',
      '-H', `User-Agent: ${USER_AGENT}`,
    ];
    for (const [k, v] of Object.entries(extraHeaders)) {
      args.push('-H', `${k}: ${v}`);
    }
    args.push('-X', 'POST', '-d', JSON.stringify(payload), url);
    execFile('/usr/bin/curl', args, { timeout: timeoutMs + 2000, maxBuffer: 512 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(stderr.trim() || err.message));
        return;
      }
      try {
        const parsed = JSON.parse(String(stdout ?? ''));
        resolve(parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {});
      } catch {
        reject(new Error(`Non-JSON response from ${url}: ${String(stdout ?? '').slice(0, 160)}`));
      }
    });
  });
}

function seedCookies(cookieFile: string): Promise<void> {
  return new Promise((resolve) => {
    execFile(
      '/usr/bin/curl',
      ['-s', '--max-time', '8', '-c', cookieFile, '-H', `User-Agent: ${USER_AGENT}`, MYWE_PORTAL],
      { timeout: 10_000, maxBuffer: 256 * 1024 },
      () => resolve(),
    );
  });
}

function normalizeLoginAcctId(raw: string): string {
  const digits = raw.replace(/\D/g, '');
  if (/^01\d{9}$/.test(digits)) {
    // WE BES expects 10-digit mobile without leading 0
    return digits.slice(1);
  }
  if (/^0[2-9]\d{7,8}$/.test(digits)) {
    return `FBB${digits.slice(1)}`;
  }
  return raw.trim();
}

function normalizeLandlineFromFbb(servNumber: string): string {
  const digits = servNumber.replace(/\D/g, '');
  if (!digits) return servNumber;
  return digits.startsWith('0') ? digits : `0${digits}`;
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 1e12 ? Math.round(raw) : Math.round(raw * 1000);
  }
  if (typeof raw === 'string' && raw.trim()) {
    const s = raw.trim();
    if (/^\d{13}$/.test(s)) return Number(s);
    if (/^\d{10}$/.test(s)) return Number(s) * 1000;
    // WE formats like "2027-01-15 00:00:00" or "20270115000000"
    if (/^\d{14}$/.test(s)) {
      const iso = `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(8, 10)}:${s.slice(10, 12)}:${s.slice(12, 14)}+02:00`;
      const ms = Date.parse(iso);
      return Number.isFinite(ms) ? ms : null;
    }
    const ms = Date.parse(s.includes('T') ? s : s.replace(' ', 'T') + '+02:00');
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function numVal(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function toGb(amount: number, unitLabel: string): number {
  const u = unitLabel.toLowerCase();
  if (u.includes('tb')) return amount * 1024;
  if (u.includes('gb')) return amount;
  if (u.includes('mb')) return amount / 1024;
  if (u.includes('kb')) return amount / (1024 * 1024);
  if (u.includes('byte') || u === 'b') return amount / (1024 * 1024 * 1024);
  return amount;
}

function extractFreeUnitQuota(unitsResp: Record<string, unknown>): {
  totalGb: number | null;
  usedGb: number | null;
  remainingGb: number | null;
  extraGb: number | null;
  cycleStartTs: number | null;
  renewalTs: number | null;
} {
  const body = (unitsResp.body as Record<string, unknown> | undefined) ?? {};
  const groups: Record<string, unknown>[] = [];
  for (const key of ['freeUnitInfoList', 'freeUnitInfos', 'freeUnitList', 'summarizedInfoList']) {
    const arr = body[key];
    if (Array.isArray(arr)) {
      for (const item of arr) {
        if (item && typeof item === 'object') groups.push(item as Record<string, unknown>);
      }
    }
  }
  // Fallback: direct array on body
  if (groups.length === 0 && Array.isArray(body)) {
    for (const item of body) {
      if (item && typeof item === 'object') groups.push(item as Record<string, unknown>);
    }
  }

  let mainTotal = 0;
  let mainRemain = 0;
  let extraRemain = 0;
  let cycleStartTs: number | null = null;
  let renewalTs: number | null = null;
  let sawAny = false;

  for (const grp of groups) {
    const details =
      (Array.isArray(grp.freeUnitItemDetail) ? grp.freeUnitItemDetail : null) ??
      (Array.isArray(grp.freeUnitItemDetails) ? grp.freeUnitItemDetails : null) ??
      (Array.isArray(grp.detailList) ? grp.detailList : null) ??
      [grp];
    const grpUnit = String(grp.measureUnitName ?? grp.measureUnit ?? grp.unitName ?? 'GB');

    for (const rawD of details) {
      if (!rawD || typeof rawD !== 'object') continue;
      const d = rawD as Record<string, unknown>;
      const initRaw = numVal(d.initialAmount ?? d.totalAmount ?? d.initialTotalAmount);
      const currRaw = numVal(d.currentAmount ?? d.remainAmount ?? d.remainingAmount ?? d.unusedAmount);
      if (initRaw === null && currRaw === null) continue;
      const unitLabel = String(d.measureUnitName ?? d.measureUnit ?? d.unitName ?? grpUnit);
      if (!/gb|mb|kb|tb|byte/i.test(unitLabel) && initRaw !== null && initRaw < 10) {
        // Skip non-data units (minutes/SMS/points)
        continue;
      }
      const initGb = initRaw !== null ? toGb(initRaw, unitLabel) : 0;
      const currGb = currRaw !== null ? toGb(currRaw, unitLabel) : 0;
      const origin = String(d.originType ?? d.freeUnitTypeName ?? d.offeringName ?? grp.freeUnitTypeName ?? '').toLowerCase();
      const isAddon = /extra|topup|top-up|addon|add-on|gift|bonus|promo|ps|gaming/i.test(origin) && sawAny;

      if (isAddon) {
        extraRemain += currGb;
      } else {
        mainTotal += initGb;
        mainRemain += currGb;
        sawAny = true;
      }

      const eff = parseTimestampMs(d.effectiveTime ?? d.startDate ?? d.cycleStartDate);
      const exp = parseTimestampMs(d.expireTime ?? d.expiryDate ?? d.endDate ?? d.renewalDate);
      if (eff !== null && (cycleStartTs === null || eff < cycleStartTs)) cycleStartTs = eff;
      if (exp !== null && (renewalTs === null || exp > renewalTs)) renewalTs = exp;
    }
  }

  if (!sawAny) {
    return { totalGb: null, usedGb: null, remainingGb: null, extraGb: null, cycleStartTs, renewalTs };
  }
  const totalGb = Math.round(mainTotal * 100) / 100;
  const remainingGb = Math.round(mainRemain * 100) / 100;
  const usedGb = Math.round(Math.max(0, mainTotal - mainRemain) * 100) / 100;
  const extraGb = extraRemain > 0 ? Math.round(extraRemain * 100) / 100 : 0;
  return { totalGb, usedGb, remainingGb, extraGb, cycleStartTs, renewalTs };
}

function parseOfferMetadata(offersResp: Record<string, unknown>): {
  mainOfferId: string | null;
  planName: string | null;
  planSpeedMbps: number | null;
  renewalCostEgp: number | null;
  renewalTs: number | null;
  remainingDays: number | null;
} {
  const body = (offersResp.body as Record<string, unknown> | undefined) ?? {};
  const list = Array.isArray(body.offeringList)
    ? (body.offeringList as Record<string, unknown>[])
    : Array.isArray(body.offerings)
      ? (body.offerings as Record<string, unknown>[])
      : [];
  const main =
    list.find((o) => o.main === true || o.isMain === 'Y' || o.mainOfferingId) ?? list[0] ?? null;
  if (!main) {
    return { mainOfferId: null, planName: null, planSpeedMbps: null, renewalCostEgp: null, renewalTs: null, remainingDays: null };
  }
  const mainOfferId = main.mainOfferingId ? String(main.mainOfferingId) : main.offeringId ? String(main.offeringId) : null;
  const planName = String(main.offerEnName ?? main.offeringName ?? main.offerArName ?? '').trim() || null;
  const speedMatch = planName?.match(/(\d{2,3})\s*(?:Mbps|M\b)/i);
  const planSpeedMbps = speedMatch ? Number(speedMatch[1]) : null;
  const renewalCostEgp = numVal(main.renewalCost ?? main.price ?? main.recurringFee);
  const renewalTs = parseTimestampMs(main.renewalDate ?? main.expiryDate ?? main.expireTime);
  const remainingDays = numVal(main.remainingDaysForRenewal ?? main.remainingDays);
  return { mainOfferId, planName, planSpeedMbps, renewalCostEgp, renewalTs, remainingDays };
}

function retOk(resp: Record<string, unknown>): boolean {
  const hdr = resp.header as Record<string, unknown> | undefined;
  return String(hdr?.retCode ?? '') === '0';
}

function retErrorMessage(resp: Record<string, unknown>): string {
  const hdr = resp.header as Record<string, unknown> | undefined;
  const msg = String(hdr?.retMsg ?? hdr?.errorMsg ?? hdr?.description ?? '').trim();
  const code = String(hdr?.errorNo ?? hdr?.retCode ?? '').trim();
  if (code === '60301023110815001') return 'رقم الخدمة أو كلمة المرور غير صحيحة';
  if (code === '60301023110815002') return 'تم حظر تسجيل الدخول مؤقتاً بسبب محاولات خاطئة متكررة — جرب لاحقاً';
  return msg || (code ? `WE API error (${code})` : 'WE API request failed');
}

function currentWanTotalBytes(db: Database.Database, wanId: number | null): number | null {
  if (!wanId) return null;
  try {
    const row = db
      .prepare(`SELECT COALESCE(SUM((down_bytes_per_s + up_bytes_per_s) * 10), 0) AS total FROM wan_samples WHERE wan_id = ?`)
      .get(wanId) as { total: number } | undefined;
    return row ? Number(row.total ?? 0) : 0;
  } catch {
    return null;
  }
}

export class MyWeQuotaService {
  private pendingChallenges = new Map<string, PendingCaptchaChallenge>();
  private cachedSession: CachedWeSession | null = null;
  private blockedUntilTs = 0;

  private cleanupExpired(): void {
    const now = Date.now();
    for (const [id, c] of this.pendingChallenges.entries()) {
      if (now >= c.expiresAt) {
        try { fs.unlinkSync(c.cookieFile); } catch {}
        this.pendingChallenges.delete(id);
      }
    }
    if (this.cachedSession && now >= this.cachedSession.expiresAt) {
      try { fs.unlinkSync(this.cachedSession.cookieFile); } catch {}
      this.cachedSession = null;
    }
  }

  /**
   * Attempt to sync all WE FBB lines.
   * - Reuses active in-memory session when still valid.
   * - Calls WE GenerateCaptcha; if WE returns `requireInteraction: false`, logs in silently.
   * - If WE returns `requireInteraction: true`, NEVER bypasses or solves the CAPTCHA —
   *   returns the official CAPTCHA image for the human owner to complete in the UI.
   */
  async sync(db: Database.Database, opts?: { forceFreshLogin?: boolean }): Promise<MyWeSyncResult> {
    this.cleanupExpired();
    const cfg = loadWanIspConfig();
    if (!cfg.myWe || !cfg.myWe.loginId || !cfg.myWe.password) {
      return { ok: false, status: 'not_configured', error: 'إعدادات حساب My WE غير مضافة بعد' };
    }
    const now = Date.now();
    if (now < this.blockedUntilTs) {
      const mins = Math.ceil((this.blockedUntilTs - now) / 60_000);
      return { ok: false, status: 'blocked', error: `WE حظرت المحاولات مؤقتاً — انتظر ${mins} دقيقة` };
    }

    // 1. Reuse cached session if still warm
    if (!opts?.forceFreshLogin && this.cachedSession && now < this.cachedSession.expiresAt) {
      try {
        const lines = await this.fetchAllAssociatedFbbLines(db, this.cachedSession, cfg.myWe);
        return { ok: true, status: 'synced', lines, cachedSession: true };
      } catch (e) {
        log.warn('mywe: cached session expired or failed, starting fresh handshake', String(e));
        try { fs.unlinkSync(this.cachedSession.cookieFile); } catch {}
        this.cachedSession = null;
      }
    }

    // 2. Fresh login handshake (strictly human-in-the-loop if CAPTCHA image is required)
    const cookieFile = path.join(os.tmpdir(), `mywe-${process.pid}-${crypto.randomBytes(6).toString('hex')}.cj`);
    try {
      await seedCookies(cookieFile);
      const cap = await runCurlJson(MYWE_CAPTCHA_URL, cookieFile, {
        merchantName: 'E-Care',
        serviceName: 'Login',
        identifier: cfg.myWe.loginId,
      });

      const capStatus = String(cap.status ?? '');
      const token = String(cap.token ?? '').trim();
      if (capStatus.toLowerCase() === 'blocked' || !token) {
        this.blockedUntilTs = Date.now() + 30 * 60 * 1000;
        try { fs.unlinkSync(cookieFile); } catch {}
        return { ok: false, status: 'blocked', error: 'بوابة WE أرجعت حالة حظر مؤقت (Blocked) — جرب لاحقاً' };
      }

      const requireInteraction = Boolean(cap.requireInteraction);
      const captchaDataUri = typeof cap.captcha === 'string' && cap.captcha.startsWith('data:image')
        ? cap.captcha
        : typeof cap.captcha === 'string' && cap.captcha.length > 30
          ? `data:image/jpeg;base64,${cap.captcha}`
          : '';

      if (requireInteraction || captchaDataUri) {
        // NEVER solve or bypass CAPTCHA automatically — pause and return the image for human entry.
        const challengeId = crypto.randomBytes(12).toString('hex');
        const expiresAt = Date.now() + CHALLENGE_TTL_MS;
        this.pendingChallenges.set(challengeId, {
          id: challengeId,
          cookieFile,
          imgCacheKey: token,
          loginAcctId: normalizeLoginAcctId(cfg.myWe.loginId),
          password: cfg.myWe.password,
          expiresAt,
        });
        log.info('mywe: CAPTCHA interaction required by WE — awaiting human input in UI', { challengeId });
        return {
          ok: true,
          status: 'captcha_required',
          challengeId,
          captchaDataUri,
          expiresAt,
        };
      }

      // Silent token issued by WE (`requireInteraction: false`)
      return await this.authenticateAndFetch(
        db,
        cookieFile,
        normalizeLoginAcctId(cfg.myWe.loginId),
        cfg.myWe.password,
        token,
        null,
        cfg.myWe,
      );
    } catch (e) {
      try { fs.unlinkSync(cookieFile); } catch {}
      const msg = String(e).slice(0, 240);
      log.warn('mywe: sync failed', msg);
      return { ok: false, status: 'error', error: msg };
    }
  }

  /** Complete a pending human-solved CAPTCHA challenge from the dashboard UI. */
  async completeCaptcha(db: Database.Database, challengeId: string, userCode: string): Promise<MyWeSyncResult> {
    this.cleanupExpired();
    const challenge = this.pendingChallenges.get(challengeId);
    if (!challenge) {
      return { ok: false, status: 'error', error: 'انتهت صلاحية رمز التحقق (CAPTCHA) — اضغط تحديث لطلب رمز جديد' };
    }
    this.pendingChallenges.delete(challengeId);
    const cleanCode = userCode.trim();
    if (!cleanCode) {
      try { fs.unlinkSync(challenge.cookieFile); } catch {}
      return { ok: false, status: 'error', error: 'أدخل رمز التحقق (CAPTCHA) الظاهر في الصورة' };
    }
    const cfg = loadWanIspConfig();
    if (!cfg.myWe) {
      try { fs.unlinkSync(challenge.cookieFile); } catch {}
      return { ok: false, status: 'not_configured', error: 'إعدادات My WE غير موجودة' };
    }
    try {
      return await this.authenticateAndFetch(
        db,
        challenge.cookieFile,
        challenge.loginAcctId,
        challenge.password,
        challenge.imgCacheKey,
        cleanCode,
        cfg.myWe,
      );
    } catch (e) {
      try { fs.unlinkSync(challenge.cookieFile); } catch {}
      return { ok: false, status: 'error', error: String(e).slice(0, 240) };
    }
  }

  private async authenticateAndFetch(
    db: Database.Database,
    cookieFile: string,
    loginAcctId: string,
    password: string,
    imgCacheKey: string,
    imgCode: string | null,
    weCfg: MyWeAccountConfig,
  ): Promise<MyWeSyncResult> {
    const payload: Record<string, unknown> = {
      acctId: loginAcctId,
      password,
      appLocale: 'en-US',
      isSelfcare: 'Y',
      isMobile: 'N',
      imgCacheKey,
    };
    if (imgCode) payload.imgCode = imgCode;

    const auth = await runCurlJson(
      `${MYWE_API}/v1/auth/userAuthenticate`,
      cookieFile,
      payload,
      { channelId: '702', isSelfcare: 'true' },
    );

    if (!retOk(auth)) {
      const msg = retErrorMessage(auth);
      try { fs.unlinkSync(cookieFile); } catch {}
      if (/60301023110815002|maximum|too many|حظر/i.test(msg)) {
        this.blockedUntilTs = Date.now() + 60 * 60 * 1000;
        return { ok: false, status: 'blocked', error: msg };
      }
      return { ok: false, status: 'error', error: msg };
    }

    const body = (auth.body as Record<string, unknown>) ?? {};
    const csrfToken = String(body.token ?? '');
    const utoken = body.utoken ? String(body.utoken) : body.uToken ? String(body.uToken) : null;
    const sub = (body.subscriber as Record<string, unknown>) ?? {};
    const subscriberId = String(sub.subscriberId ?? '');
    const servNumber = String(sub.servNumber ?? loginAcctId);
    const cust = (body.customer as Record<string, unknown>) ?? {};
    const ownerName = String(cust.custName ?? cust.firstName ?? '').trim() || null;

    if (!csrfToken || !subscriberId) {
      try { fs.unlinkSync(cookieFile); } catch {}
      return { ok: false, status: 'error', error: 'WE auth response missing token/subscriberId' };
    }

    if (this.cachedSession) {
      try { fs.unlinkSync(this.cachedSession.cookieFile); } catch {}
    }
    this.cachedSession = {
      cookieFile,
      csrfToken,
      utoken,
      subscriberId,
      servNumber,
      ownerName,
      expiresAt: Date.now() + SESSION_TTL_MS,
    };

    const lines = await this.fetchAllAssociatedFbbLines(db, this.cachedSession, weCfg);
    return { ok: true, status: 'synced', lines, cachedSession: false };
  }

  private async fetchAllAssociatedFbbLines(
    db: Database.Database,
    session: CachedWeSession,
    weCfg: MyWeAccountConfig,
  ): Promise<MyWeLineQuotaRecord[]> {
    const hdrMaster: Record<string, string> = {
      channelId: '702',
      isSelfcare: 'true',
      csrftoken: session.csrfToken,
    };
    if (session.utoken) hdrMaster['u-token'] = session.utoken;

    const assocResp = await runCurlJson(
      `${MYWE_API}/v1/account/getAssociatedLines`,
      session.cookieFile,
      { subscriberId: session.subscriberId, serviceNumber: session.servNumber },
      hdrMaster,
    );
    if (!retOk(assocResp)) {
      throw new Error(retErrorMessage(assocResp));
    }

    const assocBody = (assocResp.body as Record<string, unknown>) ?? {};
    const assocRaw = Array.isArray(assocBody.AssociatedNumbers)
      ? (assocBody.AssociatedNumbers as Array<Record<string, unknown>>)
      : [];

    // Collect all FBB broadband lines from account dropdown
    const fbbItems = assocRaw.filter((item) =>
      String(item.servNumber ?? '').toUpperCase().startsWith('FBB'),
    );

    // Load existing WAN mappings & DSL PPPoE usernames from DB + config
    const dslRows = db
      .prepare(`SELECT wan_id, pppoe_username, wan_ipv4 FROM wan_dsl_status`)
      .all() as Array<{ wan_id: number; pppoe_username: string | null; wan_ipv4: string | null }>;
    const existingQuotaRows = db
      .prepare(`SELECT service_number, wan_id, pppoe_username FROM wan_isp_quota`)
      .all() as Array<{ service_number: string; wan_id: number | null; pppoe_username: string | null }>;

    const cfgLineBySvc = new Map(weCfg.lines.map((l) => [l.serviceNumber, l]));
    const dbWanBySvc = new Map(existingQuotaRows.map((r) => [r.service_number, r.wan_id]));
    const pppoeToWan = new Map<string, number>();
    for (const d of dslRows) {
      if (d.pppoe_username) pppoeToWan.set(d.pppoe_username.trim(), Number(d.wan_id));
    }

    const now = Date.now();
    const records: MyWeLineQuotaRecord[] = [];

    for (const item of fbbItems) {
      const fbbId = String(item.servNumber ?? '').trim();
      const serviceNumber = normalizeLandlineFromFbb(fbbId);
      const itemSubId = String(item.subscriberId ?? '');

      const swResp = await runCurlJson(
        `${MYWE_API}/v1/account/switchAccount`,
        session.cookieFile,
        { subsId: session.subscriberId, servNumber: fbbId, channel: '702' },
        hdrMaster,
      );
      if (!retOk(swResp)) {
        log.warn('mywe: switchAccount failed', { fbbId, error: retErrorMessage(swResp) });
        continue;
      }
      const swBody = (swResp.body as Record<string, unknown>) ?? {};
      const swToken = String(swBody.token ?? '');
      const swSub = (swBody.subscriber as Record<string, unknown>) ?? {};
      const swAcct = (swBody.account as Record<string, unknown>) ?? {};
      const swSubId = String(swSub.subscriberId ?? itemSubId);
      const swAcctId = swAcct.acctId ? String(swAcct.acctId) : null;

      const hdrSw: Record<string, string> = {
        channelId: '702',
        isSelfcare: 'true',
        csrftoken: swToken,
      };

      const [offersResp, balResp, subResp] = await Promise.all([
        runCurlJson(
          `${MYWE_API}/cz/v1/auth/getSubscribedOfferings`,
          session.cookieFile,
          { msisdn: fbbId, numberServiceType: 'FBB', groupId: '' },
          hdrSw,
        ).catch(() => ({} as Record<string, unknown>)),
        swAcctId
          ? runCurlJson(`${MYWE_API}/cbs/ar/queryBalance`, session.cookieFile, { acctId: swAcctId }, hdrSw).catch(() => ({} as Record<string, unknown>))
          : Promise.resolve({} as Record<string, unknown>),
        runCurlJson(`${MYWE_API}/cz/v1/customer/querySubscribers`, session.cookieFile, { subscriberId: swSubId }, hdrSw).catch(() => ({} as Record<string, unknown>)),
      ]);

      const offerMeta = parseOfferMetadata(offersResp);
      const fuReq: Record<string, unknown> = { subscriberId: swSubId, needQueryPoint: true };
      if (offerMeta.mainOfferId) fuReq.mainOfferId = offerMeta.mainOfferId;

      const unitsResp = await runCurlJson(
        `${MYWE_API}/cz/cbs/bb/queryFreeUnit`,
        session.cookieFile,
        fuReq,
        hdrSw,
      );

      const fu = extractFreeUnitQuota(unitsResp);

      // Parse balance
      const balBody = (balResp.body as Record<string, unknown>) ?? {};
      const balEgp = numVal(
        balBody.balance ?? balBody.totalBalance ?? balBody.acctBalance ??
        (Array.isArray(balBody.balanceList) && balBody.balanceList[0]
          ? (balBody.balanceList[0] as Record<string, unknown>).balanceAmount
          : null),
      );

      // Try to detect PPPoE username or account code from subscriber payload to auto-match WAN1/WAN2
      const serializedSub = JSON.stringify({ swSub, swAcct, subResp });
      let matchedPppoe: string | null = cfgLineBySvc.get(serviceNumber)?.pppoeUsername ?? null;
      let resolvedWanId: number | null =
        cfgLineBySvc.get(serviceNumber)?.wanId ?? dbWanBySvc.get(serviceNumber) ?? null;

      for (const [pppoeUser, wanId] of pppoeToWan.entries()) {
        if (serializedSub.includes(pppoeUser)) {
          matchedPppoe = pppoeUser;
          resolvedWanId = wanId;
          break;
        }
      }

      const renewalTs = fu.renewalTs ?? offerMeta.renewalTs;
      const remainingDays =
        renewalTs !== null
          ? Math.max(0, Math.ceil((renewalTs - now) / (24 * 60 * 60 * 1000)))
          : offerMeta.remainingDays !== null
            ? Math.round(offerMeta.remainingDays)
            : null;

      const statusCode = String(swSub.status ?? '');
      const statusText = statusCode === '2' ? 'Active' : statusCode === '3' ? 'Suspended' : statusCode || 'Active';

      const rec: MyWeLineQuotaRecord = {
        serviceNumber,
        fbbId,
        wanId: resolvedWanId,
        provider: 'WE',
        subscriberId: swSubId || null,
        accountId: swAcctId,
        pppoeUsername: matchedPppoe,
        ownerName: session.ownerName,
        planName: offerMeta.planName,
        planSpeedMbps: offerMeta.planSpeedMbps,
        status: statusText,
        totalGb: fu.totalGb,
        usedGb: fu.usedGb,
        remainingGb: fu.remainingGb,
        extraGb: fu.extraGb,
        balanceEgp: balEgp !== null ? Math.round(balEgp * 100) / 100 : null,
        renewalCostEgp: offerMeta.renewalCostEgp,
        cycleStartTs: fu.cycleStartTs,
        renewalTs,
        remainingDays,
        wanBytesAtSync: currentWanTotalBytes(db, resolvedWanId),
        syncedAt: now,
        lastError: null,
        rawJson: JSON.stringify({
          offerMeta,
          freeUnitSummary: fu,
          subscriberStatus: statusCode,
        }),
      };

      upsertWanIspQuota(db, rec);
      records.push(rec);
      log.info('mywe: synced broadband line', {
        serviceNumber,
        wanId: resolvedWanId,
        plan: rec.planName,
        remainingGb: rec.remainingGb,
        totalGb: rec.totalGb,
        remainingDays: rec.remainingDays,
      });
    }

    // Switch back cleanly to primary account
    await runCurlJson(
      `${MYWE_API}/v1/account/switchAccount`,
      session.cookieFile,
      { subsId: session.subscriberId, servNumber: session.servNumber, channel: '702' },
      hdrMaster,
    ).catch(() => {});

    return records;
  }
}

export function upsertWanIspQuota(db: Database.Database, r: MyWeLineQuotaRecord): void {
  db.prepare(`
    INSERT INTO wan_isp_quota (
      service_number, fbb_id, wan_id, provider, subscriber_id, account_id,
      pppoe_username, owner_name, plan_name, plan_speed_mbps, status,
      total_gb, used_gb, remaining_gb, extra_gb, balance_egp, renewal_cost_egp,
      cycle_start_ts, renewal_ts, remaining_days, wan_bytes_at_sync,
      synced_at, last_error, raw_json
    ) VALUES (
      @serviceNumber, @fbbId, @wanId, @provider, @subscriberId, @accountId,
      @pppoeUsername, @ownerName, @planName, @planSpeedMbps, @status,
      @totalGb, @usedGb, @remainingGb, @extraGb, @balanceEgp, @renewalCostEgp,
      @cycleStartTs, @renewalTs, @remainingDays, @wanBytesAtSync,
      @syncedAt, @lastError, @rawJson
    )
    ON CONFLICT(service_number) DO UPDATE SET
      fbb_id = excluded.fbb_id,
      wan_id = COALESCE(excluded.wan_id, wan_isp_quota.wan_id),
      provider = excluded.provider,
      subscriber_id = COALESCE(excluded.subscriber_id, wan_isp_quota.subscriber_id),
      account_id = COALESCE(excluded.account_id, wan_isp_quota.account_id),
      pppoe_username = COALESCE(excluded.pppoe_username, wan_isp_quota.pppoe_username),
      owner_name = COALESCE(excluded.owner_name, wan_isp_quota.owner_name),
      plan_name = COALESCE(excluded.plan_name, wan_isp_quota.plan_name),
      plan_speed_mbps = COALESCE(excluded.plan_speed_mbps, wan_isp_quota.plan_speed_mbps),
      status = COALESCE(excluded.status, wan_isp_quota.status),
      total_gb = COALESCE(excluded.total_gb, wan_isp_quota.total_gb),
      used_gb = COALESCE(excluded.used_gb, wan_isp_quota.used_gb),
      remaining_gb = COALESCE(excluded.remaining_gb, wan_isp_quota.remaining_gb),
      extra_gb = COALESCE(excluded.extra_gb, wan_isp_quota.extra_gb),
      balance_egp = COALESCE(excluded.balance_egp, wan_isp_quota.balance_egp),
      renewal_cost_egp = COALESCE(excluded.renewal_cost_egp, wan_isp_quota.renewal_cost_egp),
      cycle_start_ts = COALESCE(excluded.cycle_start_ts, wan_isp_quota.cycle_start_ts),
      renewal_ts = COALESCE(excluded.renewal_ts, wan_isp_quota.renewal_ts),
      remaining_days = COALESCE(excluded.remaining_days, wan_isp_quota.remaining_days),
      wan_bytes_at_sync = COALESCE(excluded.wan_bytes_at_sync, wan_isp_quota.wan_bytes_at_sync),
      synced_at = excluded.synced_at,
      last_error = excluded.last_error,
      raw_json = excluded.raw_json
  `).run(r);
}

export function mapWeLineToWan(
  db: Database.Database,
  serviceNumber: string,
  wanId: number | null,
): { ok: boolean } {
  const cleanSvc = serviceNumber.trim();
  const txn = db.transaction(() => {
    if (wanId !== null) {
      // Unassign any other line previously mapped to this wanId
      db.prepare(`UPDATE wan_isp_quota SET wan_id = NULL WHERE wan_id = ? AND service_number != ?`).run(wanId, cleanSvc);
    }
    const bytesAtSync = currentWanTotalBytes(db, wanId);
    const dsl = wanId !== null
      ? (db.prepare(`SELECT pppoe_username FROM wan_dsl_status WHERE wan_id = ?`).get(wanId) as { pppoe_username: string | null } | undefined)
      : undefined;
    db.prepare(`
      INSERT INTO wan_isp_quota (service_number, fbb_id, wan_id, pppoe_username, wan_bytes_at_sync, synced_at)
      VALUES (?, ?, ?, ?, ?, 0)
      ON CONFLICT(service_number) DO UPDATE SET
        wan_id = excluded.wan_id,
        pppoe_username = COALESCE(excluded.pppoe_username, wan_isp_quota.pppoe_username),
        wan_bytes_at_sync = COALESCE(excluded.wan_bytes_at_sync, wan_isp_quota.wan_bytes_at_sync)
    `).run(cleanSvc, toFbbId(cleanSvc), wanId, dsl?.pppoe_username ?? null, bytesAtSync);
  });
  txn();

  // Also persist mapping in ~/.config/egphp-owner/tenda-wan-isp.json
  const cfg = loadWanIspConfig();
  if (cfg.myWe) {
    let found = false;
    for (const line of cfg.myWe.lines) {
      if (line.serviceNumber === cleanSvc) {
        line.wanId = wanId;
        found = true;
      } else if (wanId !== null && line.wanId === wanId) {
        line.wanId = null;
      }
    }
    if (!found) {
      cfg.myWe.lines.push({ serviceNumber: cleanSvc, fbbId: toFbbId(cleanSvc), wanId });
    }
    saveWanIspConfig(cfg);
  }
  return { ok: true };
}

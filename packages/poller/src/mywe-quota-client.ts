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

interface PersistedWeSession {
  loginId: string;
  csrfToken: string;
  utoken: string | null;
  refreshToken: string | null;
  subscriberId: string;
  servNumber: string;
  ownerName: string | null;
  savedAt: number;
  lastUsedAt: number;
}

const CHALLENGE_TTL_MS = 3 * 60 * 1000;
const MYWE_BG_MIN_INTERVAL_MS = 20 * 60 * 1000;
const CAPTCHA_BG_COOLDOWN_MS = 60 * 60 * 1000; // Don't spam GenerateCaptcha in background if WE requested human verification

function defaultSessionJsonPath(): string {
  return path.join(os.homedir(), '.config', 'egphp-owner', 'tenda-mywe-session.json');
}

function defaultCookieJarPath(): string {
  return path.join(os.homedir(), '.config', 'egphp-owner', 'tenda-mywe-cookies.txt');
}

function loadPersistedSession(): PersistedWeSession | null {
  try {
    const raw = fs.readFileSync(defaultSessionJsonPath(), 'utf8');
    const parsed = JSON.parse(raw) as Partial<PersistedWeSession>;
    if (!parsed.csrfToken || !parsed.subscriberId || !fs.existsSync(defaultCookieJarPath())) {
      return null;
    }
    return {
      loginId: String(parsed.loginId ?? ''),
      csrfToken: String(parsed.csrfToken),
      utoken: parsed.utoken ? String(parsed.utoken) : null,
      refreshToken: parsed.refreshToken ? String(parsed.refreshToken) : null,
      subscriberId: String(parsed.subscriberId),
      servNumber: String(parsed.servNumber ?? ''),
      ownerName: parsed.ownerName ? String(parsed.ownerName) : null,
      savedAt: Number(parsed.savedAt ?? Date.now()),
      lastUsedAt: Number(parsed.lastUsedAt ?? Date.now()),
    };
  } catch {
    return null;
  }
}

function savePersistedSession(session: PersistedWeSession, sourceCookieFile?: string): void {
  const dir = path.dirname(defaultSessionJsonPath());
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (sourceCookieFile && sourceCookieFile !== defaultCookieJarPath() && fs.existsSync(sourceCookieFile)) {
    const cjTmp = `${defaultCookieJarPath()}.tmp.${process.pid}`;
    fs.copyFileSync(sourceCookieFile, cjTmp);
    fs.chmodSync(cjTmp, 0o600);
    fs.renameSync(cjTmp, defaultCookieJarPath());
  }
  const tmpPath = `${defaultSessionJsonPath()}.tmp.${process.pid}`;
  fs.writeFileSync(tmpPath, JSON.stringify(session, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmpPath, defaultSessionJsonPath());
}

function clearPersistedSession(): void {
  try { fs.unlinkSync(defaultSessionJsonPath()); } catch {}
  try { fs.unlinkSync(defaultCookieJarPath()); } catch {}
}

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
  if (u.includes('tb') || u === '1110') return amount * 1024;
  if (u.includes('gb') || u === '1109') return amount;
  if (u.includes('mb') || u === '1108') return amount / 1024;
  if (u.includes('kb') || u === '1107') return amount / (1024 * 1024);
  if (u.includes('byte') || u === 'b' || u === '1106') return amount / (1024 * 1024 * 1024);
  return amount;
}

export function extractFreeUnitQuota(unitsResp: Record<string, unknown>): {
  totalGb: number | null;
  usedGb: number | null;
  remainingGb: number | null;
  extraGb: number | null;
  cycleStartTs: number | null;
  renewalTs: number | null;
  remainingDays: number | null;
} {
  const rawBody = unitsResp.body;
  const groups: Record<string, unknown>[] = [];
  if (Array.isArray(rawBody)) {
    for (const item of rawBody) {
      if (item && typeof item === 'object') groups.push(item as Record<string, unknown>);
    }
  } else if (rawBody && typeof rawBody === 'object') {
    const body = rawBody as Record<string, unknown>;
    for (const key of ['freeUnitInfoList', 'freeUnitInfos', 'freeUnitList', 'summarizedInfoList']) {
      const arr = body[key];
      if (Array.isArray(arr)) {
        for (const item of arr) {
          if (item && typeof item === 'object') groups.push(item as Record<string, unknown>);
        }
      }
    }
  }

  let mainTotal = 0;
  let mainRemain = 0;
  let extraTotal = 0;
  let extraRemain = 0;
  let cycleStartTs: number | null = null;
  let renewalTs: number | null = null;
  let remainingDays: number | null = null;
  let sawAny = false;

  for (const grp of groups) {
    const grpType = String(grp.freeUnitType ?? grp.tabName ?? grp.freeUnitTypeName ?? '').toLowerCase();
    const tabId = String(grp.tabId ?? '');
    // Skip non-data voice/SMS AND skip Mobile Internet tabs when reading Home Internet (FBB)
    if (
      /voice|minute|sms|call|mobile_internet|mobile internet/.test(grpType) ||
      tabId === '1' ||
      tabId === '2'
    ) {
      continue;
    }

    const details =
      (Array.isArray(grp.freeUnitBeanDetailList) ? grp.freeUnitBeanDetailList : null) ??
      (Array.isArray(grp.freeUnitItemDetail) ? grp.freeUnitItemDetail : null) ??
      (Array.isArray(grp.freeUnitItemDetails) ? grp.freeUnitItemDetails : null) ??
      (Array.isArray(grp.detailList) ? grp.detailList : null) ??
      [];
    const grpUnit = String(grp.measureUnitName ?? grp.measureUnit ?? grp.unitName ?? '1109');

    if (details.length > 0) {
      for (const rawD of details) {
        if (!rawD || typeof rawD !== 'object') continue;
        const d = rawD as Record<string, unknown>;
        const initRaw = numVal(d.initialAmount ?? d.totalAmount ?? d.initialTotalAmount);
        const currRaw = numVal(d.currentAmount ?? d.remainAmount ?? d.remainingAmount ?? d.unusedAmount);
        if (initRaw === null && currRaw === null) continue;
        const unitLabel = String(d.measureUnitName ?? d.measureUnit ?? d.unitName ?? grpUnit);
        if (!/gb|mb|kb|tb|byte|1106|1107|1108|1109|1110/i.test(unitLabel)) {
          continue;
        }
        const initGb = initRaw !== null ? toGb(initRaw, unitLabel) : 0;
        const currGb = currRaw !== null ? toGb(currRaw, unitLabel) : 0;
        const expDays = numVal(d.remainingDaysForRenewal);
        // Skip dead legacy/forever zero-remaining rollover buckets (e.g. 52 GB / 0 remain / 3652 days)
        if (currGb <= 0 && expDays !== null && expDays > 365) {
          continue;
        }

        const origin = String(d.originType ?? d.offeringName ?? d.itemCode ?? '').toLowerCase();
        const isExtra =
          /extra|topup|top-up|addon|add-on|gift|bonus|promo|c_free_data|cvm/i.test(origin) &&
          !/main quota|main bundle/.test(origin);

        if (isExtra) {
          extraTotal += initGb;
          extraRemain += currGb;
        } else {
          mainTotal += initGb;
          mainRemain += currGb;
          const eff = parseTimestampMs(d.effectiveTime ?? d.startDate);
          const exp = parseTimestampMs(d.expireTime ?? d.expiryDate ?? d.endDate);
          if (eff !== null && (cycleStartTs === null || eff < cycleStartTs)) cycleStartTs = eff;
          if (exp !== null && exp < 4000000000000 && (renewalTs === null || exp > renewalTs)) renewalTs = exp;
          if (expDays !== null && expDays <= 365 && remainingDays === null) remainingDays = Math.round(expDays);
        }
        sawAny = true;
      }
    } else {
      const initRaw = numVal(grp.total ?? grp.initialAmount);
      const currRaw = numVal(grp.actualRemain ?? grp.remain ?? grp.currentAmount);
      if (initRaw !== null || currRaw !== null) {
        mainTotal += initRaw !== null ? toGb(initRaw, grpUnit) : 0;
        mainRemain += currRaw !== null ? toGb(currRaw, grpUnit) : 0;
        const eff = parseTimestampMs(grp.effectiveTime);
        const exp = parseTimestampMs(grp.expireTime);
        if (eff !== null) cycleStartTs = eff;
        if (exp !== null && exp < 4000000000000) renewalTs = exp;
        sawAny = true;
      }
    }
  }

  if (!sawAny) {
    return { totalGb: null, usedGb: null, remainingGb: null, extraGb: null, cycleStartTs, renewalTs, remainingDays };
  }
  const combinedTotal = mainTotal + extraTotal;
  const combinedRemain = mainRemain + extraRemain;
  return {
    totalGb: Math.round(combinedTotal * 100) / 100,
    usedGb: Math.round(Math.max(0, combinedTotal - combinedRemain) * 100) / 100,
    remainingGb: Math.round(combinedRemain * 100) / 100,
    extraGb: extraRemain > 0 ? Math.round(extraRemain * 100) / 100 : 0,
    cycleStartTs,
    renewalTs,
    remainingDays,
  };
}

export function parseOfferMetadata(offersResp: Record<string, unknown>): {
  mainOfferId: string | null;
  planName: string | null;
  planSpeedMbps: number | null;
  planQuotaGb: number | null;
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
    list.find((o) => o.main === true || o.isMain === 'Y') ??
    list.find((o) => o.mainOfferingId) ??
    list[0] ??
    null;
  if (!main) {
    return {
      mainOfferId: null,
      planName: null,
      planSpeedMbps: null,
      planQuotaGb: null,
      renewalCostEgp: null,
      renewalTs: null,
      remainingDays: null,
    };
  }
  const mainOfferId = main.mainOfferingId ? String(main.mainOfferingId) : main.offerId ? String(main.offerId) : main.offeringId ? String(main.offeringId) : null;
  const planName = String(main.offerEnName ?? main.offeringName ?? main.offerArName ?? '').trim() || null;
  const props = Array.isArray(main.property) ? (main.property as Array<{ id?: string; value?: string }>) : [];
  const propVal = (id: string): number | null => {
    const p = props.find((x) => String(x.id ?? '').toUpperCase() === id.toUpperCase());
    return p ? numVal(p.value) : null;
  };
  const dlKbps = propVal('C_O_DOWNLOAD_RATE_NORMAL');
  const speedMatch = planName?.match(/(\d{2,3})\s*(?:Mbps|M\b)/i);
  const planSpeedMbps = dlKbps ? Math.round(dlKbps / 1024) : speedMatch ? Number(speedMatch[1]) : null;
  const planQuotaGb = propVal('C_O_Limited_QUOTA');
  const rawPrice = numVal(main.renewalCost ?? main.price ?? main.recurringFee ?? propVal('C_O_MONTHLY_FEE'));
  // WE BES monetary units are 1/10000 EGP (e.g. 16500000 = 1650.00 EGP)
  const renewalCostEgp = rawPrice !== null ? (rawPrice >= 10_000 ? Math.round((rawPrice / 10_000) * 100) / 100 : rawPrice) : null;
  const rawRenew = parseTimestampMs(main.renewalDate ?? main.expiryDate ?? main.expireTime);
  const renewalTs = rawRenew !== null && rawRenew < 4000000000000 ? rawRenew : null;
  const remainingDays = numVal(main.remainingDaysForRenewal ?? main.remainingDays);
  return { mainOfferId, planName, planSpeedMbps, planQuotaGb, renewalCostEgp, renewalTs, remainingDays };
}

export function parseBalanceEgp(balResp: Record<string, unknown>): number | null {
  const body = (balResp.body as Record<string, unknown> | undefined) ?? {};
  const infoList = Array.isArray(body.balanceInfo) ? (body.balanceInfo as Array<Record<string, unknown>>) : [];
  const mainBal = infoList.find((b) => String(b.balanceType ?? '').includes('MAIN')) ?? infoList[0];
  const rawAmt = numVal(mainBal?.totalAmount ?? body.balance ?? body.totalBalance ?? body.acctBalance);
  if (rawAmt === null) return null;
  // WE BES stores EGP in 1/10000 units (e.g. 853374 = 85.34 EGP)
  return Math.round((rawAmt / 10_000) * 100) / 100;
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
  private blockedUntilTs = 0;
  private backgroundCaptchaBackoffUntilTs = 0;
  private syncInFlight: Promise<MyWeSyncResult> | null = null;

  private cleanupExpired(): void {
    const now = Date.now();
    for (const [id, c] of this.pendingChallenges.entries()) {
      if (now >= c.expiresAt) {
        try { fs.unlinkSync(c.cookieFile); } catch {}
        this.pendingChallenges.delete(id);
      }
    }
  }

  /**
   * Automatic background sync called every ~20 minutes by Sampler:
   * 1. Reuses disk-persisted WE session cookies + tokens (`validateToken` / `refreshAppToken`) so it
   *    stays logged in across restarts and days without needing re-login.
   * 2. If session expired, attempts a silent `GenerateCaptcha` (`requireInteraction === false`);
   *    if WE requests human CAPTCHA (`requireInteraction === true`), backs off cleanly for 60m
   *    without retrying or triggering lockouts (dashboard continues ticking via `wan_samples` delta).
   */
  async backgroundSync(db: Database.Database): Promise<void> {
    const now = Date.now();
    if (now < this.blockedUntilTs || now < this.backgroundCaptchaBackoffUntilTs) return;
    // Enforce strict 20-minute minimum interval against My WE even across poller restarts
    try {
      const row = db
        .prepare(`SELECT MIN(synced_at) AS oldest_sync, COUNT(*) AS cnt FROM wan_isp_quota WHERE wan_id IS NOT NULL`)
        .get() as { oldest_sync: number | null; cnt: number } | undefined;
      if (row && row.cnt > 0 && row.oldest_sync && now - Number(row.oldest_sync) < MYWE_BG_MIN_INTERVAL_MS) {
        return;
      }
    } catch {}
    const res = await this.sync(db, { interactive: false });
    if (res.ok && res.status === 'captcha_required') {
      this.backgroundCaptchaBackoffUntilTs = Date.now() + CAPTCHA_BG_COOLDOWN_MS;
      log.info('mywe: background sync paused — WE requested human CAPTCHA; local wan_samples hybrid continues');
    }
  }

  /**
   * Sync all WE FBB lines.
   * - First tries the disk-persisted session (cookies + csrfToken + utoken), refreshing the app token
   *   when supported so the user does NOT have to log in daily.
   * - Only falls back to `GenerateCaptcha` + `userAuthenticate` if no valid session exists.
   * - NEVER bypasses or solves a CAPTCHA automatically; when `requireInteraction === true`, pauses and
   *   returns the official WE CAPTCHA image for human input in the UI.
   */
  async sync(
    db: Database.Database,
    opts?: { forceFreshLogin?: boolean; interactive?: boolean },
  ): Promise<MyWeSyncResult> {
    if (this.syncInFlight) return this.syncInFlight;
    this.syncInFlight = this.doSync(db, opts).finally(() => {
      this.syncInFlight = null;
    });
    return this.syncInFlight;
  }

  private async doSync(
    db: Database.Database,
    opts?: { forceFreshLogin?: boolean; interactive?: boolean },
  ): Promise<MyWeSyncResult> {
    this.cleanupExpired();
    const interactive = opts?.interactive !== false;
    const cfg = loadWanIspConfig();
    if (!cfg.myWe || !cfg.myWe.loginId || !cfg.myWe.password) {
      return { ok: false, status: 'not_configured', error: 'إعدادات حساب My WE غير مضافة بعد' };
    }
    const now = Date.now();
    if (now < this.blockedUntilTs) {
      const mins = Math.ceil((this.blockedUntilTs - now) / 60_000);
      return { ok: false, status: 'blocked', error: `WE حظرت المحاولات مؤقتاً — انتظر ${mins} دقيقة` };
    }

    // 1. Try disk-persisted session first (survives restarts + slides expiration via keep-alive)
    if (!opts?.forceFreshLogin) {
      const persisted = loadPersistedSession();
      if (persisted) {
        const cj = defaultCookieJarPath();
        try {
          await this.tryKeepAliveToken(persisted, cj);
          const lines = await this.fetchAllAssociatedFbbLines(db, persisted, cj, cfg.myWe);
          persisted.lastUsedAt = Date.now();
          savePersistedSession(persisted);
          this.backgroundCaptchaBackoffUntilTs = 0;
          return { ok: true, status: 'synced', lines, cachedSession: true };
        } catch (e) {
          log.warn('mywe: persisted session expired, attempting clean re-auth', String(e));
          clearPersistedSession();
        }
      }
    }

    // 2. Fresh login handshake (strictly human-in-the-loop if WE demands a CAPTCHA image)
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
      const captchaDataUri =
        typeof cap.captcha === 'string' && cap.captcha.startsWith('data:image')
          ? cap.captcha
          : typeof cap.captcha === 'string' && cap.captcha.length > 30
            ? `data:image/jpeg;base64,${cap.captcha}`
            : '';

      if (requireInteraction || captchaDataUri) {
        if (!interactive) {
          try { fs.unlinkSync(cookieFile); } catch {}
          return {
            ok: true,
            status: 'captcha_required',
            challengeId: '',
            captchaDataUri: '',
            expiresAt: Date.now(),
          };
        }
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

  /** Best-effort official token keep-alive (`validateToken` / `refreshAppToken`) to keep session alive. */
  private async tryKeepAliveToken(session: PersistedWeSession, cookieFile: string): Promise<void> {
    const hdr: Record<string, string> = {
      channelId: '702',
      isSelfcare: 'true',
      csrftoken: session.csrfToken,
    };
    if (session.utoken) hdr['u-token'] = session.utoken;

    // 1. Lightweight sliding session touch
    await runCurlJson(`${MYWE_API}/v1/auth/validateToken`, cookieFile, {}, hdr, 8_000).catch(() => null);

    // 2. If WE issued a refresh token or session is older than 12 minutes, try official refreshAppToken
    if (Date.now() - session.lastUsedAt > 12 * 60 * 1000) {
      const ref = await runCurlJson(
        `${MYWE_API}/cz/v1/common/refreshAppToken`,
        cookieFile,
        { loginId: session.loginId || session.servNumber, servNumber: session.servNumber },
        hdr,
        8_000,
      ).catch(() => null);
      if (ref && retOk(ref)) {
        const b = (ref.body as Record<string, unknown> | undefined) ?? {};
        const nextTok = String(b.token ?? b.indiv_login_token ?? b.mindiv_login_token ?? '').trim();
        const nextRef = String(b.refresh_token ?? b.mrefresh_token ?? '').trim();
        if (nextTok) session.csrfToken = nextTok;
        if (nextRef) session.refreshToken = nextRef;
      }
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
    const refreshToken = body.refresh_token ? String(body.refresh_token) : body.mrefresh_token ? String(body.mrefresh_token) : null;
    const sub = (body.subscriber as Record<string, unknown>) ?? {};
    const subscriberId = String(sub.subscriberId ?? '');
    const servNumber = String(sub.servNumber ?? loginAcctId);
    const cust = (body.customer as Record<string, unknown>) ?? {};
    const ownerName = String(cust.custName ?? cust.firstName ?? '').trim() || null;

    if (!csrfToken || !subscriberId) {
      try { fs.unlinkSync(cookieFile); } catch {}
      return { ok: false, status: 'error', error: 'WE auth response missing token/subscriberId' };
    }

    const now = Date.now();
    const persisted: PersistedWeSession = {
      loginId: loginAcctId,
      csrfToken,
      utoken,
      refreshToken,
      subscriberId,
      servNumber,
      ownerName,
      savedAt: now,
      lastUsedAt: now,
    };
    savePersistedSession(persisted, cookieFile);
    try { fs.unlinkSync(cookieFile); } catch {}

    this.backgroundCaptchaBackoffUntilTs = 0;
    const lines = await this.fetchAllAssociatedFbbLines(db, persisted, defaultCookieJarPath(), weCfg);
    return { ok: true, status: 'synced', lines, cachedSession: false };
  }

  private async fetchAllAssociatedFbbLines(
    db: Database.Database,
    session: PersistedWeSession,
    cookieFile: string,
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
      cookieFile,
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

    const fbbItems = assocRaw.filter((item) =>
      String(item.servNumber ?? '').toUpperCase().startsWith('FBB'),
    );

    const dslRows = db
      .prepare(`SELECT wan_id, modem_serial, pppoe_username, wan_ipv4 FROM wan_dsl_status`)
      .all() as Array<{ wan_id: number; modem_serial: string | null; pppoe_username: string | null; wan_ipv4: string | null }>;
    const existingQuotaRows = db
      .prepare(`SELECT service_number, wan_id, pppoe_username FROM wan_isp_quota`)
      .all() as Array<{ service_number: string; wan_id: number | null; pppoe_username: string | null }>;

    const cfgLineBySvc = new Map(weCfg.lines.map((l) => [l.serviceNumber, l]));
    const dbWanBySvc = new Map(existingQuotaRows.map((r) => [r.service_number, r.wan_id]));
    const pppoeToWan = new Map<string, number>();
    const serialToWan = new Map<string, { wanId: number; pppoeUsername: string | null }>();
    for (const d of dslRows) {
      if (d.pppoe_username) pppoeToWan.set(d.pppoe_username.trim(), Number(d.wan_id));
      if (d.modem_serial) {
        serialToWan.set(d.modem_serial.trim().toUpperCase(), {
          wanId: Number(d.wan_id),
          pppoeUsername: d.pppoe_username ? d.pppoe_username.trim() : null,
        });
      }
    }

    const now = Date.now();
    const records: MyWeLineQuotaRecord[] = [];
    let configDirty = false;

    // Discover any FMC / WE GOLD family group on the primary session BEFORE switchAccount
    // (WE's server-side cookie binds to the active account after switchAccount, so group-level
    // queryFreeUnit with groupId must run while the session is still on the primary account!).
    const familyFbbQuotaByService = new Map<
      string,
      { fu: ReturnType<typeof extractFreeUnitQuota>; planName: string | null }
    >();
    try {
      const grpResp = await runCurlJson(
        `${MYWE_API}/v1/customer/getGroupSubscribers`,
        cookieFile,
        { subscriberId: session.subscriberId, startNum: 0, pageSize: 100 },
        hdrMaster,
      );
      const grpList = Array.isArray((grpResp.body as Record<string, unknown> | undefined)?.subscriberList)
        ? ((grpResp.body as Record<string, unknown>).subscriberList as Array<Record<string, unknown>>)
        : [];
      for (const g of grpList) {
        const gid = String(g.groupId ?? g.subsId ?? '').trim();
        if (!gid) continue;
        const [gOffResp, gMemResp] = await Promise.all([
          runCurlJson(`${MYWE_API}/cz/v1/offering/queryPurchasedGroupOffering`, cookieFile, { groupId: gid }, hdrMaster).catch(() => ({} as Record<string, unknown>)),
          runCurlJson(`${MYWE_API}/v1/customer/getGroupMembers`, cookieFile, { groupId: gid, startNum: 0, pageSize: 100 }, hdrMaster).catch(() => ({} as Record<string, unknown>)),
        ]);
        const instList = Array.isArray((gOffResp.body as Record<string, unknown> | undefined)?.offeringInstance)
          ? ((gOffResp.body as Record<string, unknown>).offeringInstance as Array<Record<string, unknown>>)
          : [];
        const fbbOff =
          instList.find((o) => String(o.offeringType ?? '') === '10') ??
          instList.find((o) => /super|mega|ultra|max|\d+\s*gb/i.test(String(o.offeringName ?? '')));
        const fbbOfferId = fbbOff?.offeringId ? String(fbbOff.offeringId) : null;
        const fbbOfferName = fbbOff?.offeringName ? String(fbbOff.offeringName).trim() : null;
        if (!fbbOfferId) continue;

        const members = Array.isArray((gMemResp.body as Record<string, unknown> | undefined)?.groupMembers)
          ? ((gMemResp.body as Record<string, unknown>).groupMembers as Array<Record<string, unknown>>)
          : [];
        for (const mem of members) {
          const mServ = String(mem.memberServiceNumber ?? '').trim().toUpperCase();
          const mSubId = String(mem.memberSubsId ?? '').trim();
          if (!mServ.startsWith('FBB') || !mSubId) continue;
          const grpUnitsResp = await runCurlJson(
            `${MYWE_API}/cz/cbs/bb/queryFreeUnit`,
            cookieFile,
            { subscriberId: mSubId, groupId: gid, mainOfferId: fbbOfferId, needQueryPoint: true },
            hdrMaster,
          ).catch(() => ({} as Record<string, unknown>));
          const grpFu = extractFreeUnitQuota(grpUnitsResp);
          if (grpFu.totalGb !== null && grpFu.totalGb > 1) {
            familyFbbQuotaByService.set(mServ, { fu: grpFu, planName: fbbOfferName });
          }
        }
      }
    } catch {
      // Non-family accounts simply skip group lookup
    }

    for (const item of fbbItems) {
      const fbbId = String(item.servNumber ?? '').trim();
      const serviceNumber = normalizeLandlineFromFbb(fbbId);
      const itemSubId = String(item.subscriberId ?? '');

      const swResp = await runCurlJson(
        `${MYWE_API}/v1/account/switchAccount`,
        cookieFile,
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

      const [offersResp, balResp, resResp] = await Promise.all([
        runCurlJson(
          `${MYWE_API}/cz/v1/auth/getSubscribedOfferings`,
          cookieFile,
          { msisdn: fbbId, numberServiceType: 'FBB', groupId: '' },
          hdrSw,
        ).catch(() => ({} as Record<string, unknown>)),
        swAcctId
          ? runCurlJson(`${MYWE_API}/cbs/ar/queryBalance`, cookieFile, { acctId: swAcctId }, hdrSw).catch(() => ({} as Record<string, unknown>))
          : Promise.resolve({} as Record<string, unknown>),
        runCurlJson(`${MYWE_API}/v1/customer/queryResourceInst`, cookieFile, { subscriberId: swSubId }, hdrSw).catch(() => ({} as Record<string, unknown>)),
      ]);

      const offerMeta = parseOfferMetadata(offersResp);
      const fuReq: Record<string, unknown> = { subscriberId: swSubId, needQueryPoint: true };
      if (offerMeta.mainOfferId) fuReq.mainOfferId = offerMeta.mainOfferId;

      const unitsResp = await runCurlJson(
        `${MYWE_API}/cz/cbs/bb/queryFreeUnit`,
        cookieFile,
        fuReq,
        hdrSw,
      );

      let fu = extractFreeUnitQuota(unitsResp);
      let resolvedPlanName = offerMeta.planName;

      // Apply pre-fetched FMC / WE GOLD family group Home Internet bucket (e.g. 1500 GB) when individual queryFreeUnit returned a 0.1 GB stub
      const preFam = familyFbbQuotaByService.get(fbbId.toUpperCase());
      if (preFam && (fu.totalGb === null || fu.totalGb <= 1)) {
        fu = preFam.fu;
        if (preFam.planName) resolvedPlanName = preFam.planName;
      }

      const balEgp = parseBalanceEgp(balResp);

      // 100% deterministic auto-mapping to WAN1/WAN2:
      // 1) Hardware modem serial match (`queryResourceInst.body.resources[].beginIdentityId` == `wan_dsl_status.modem_serial`)
      // 2) Exact WE BES subscriberId + 1 == PPPoE username match
      // 3) Saved config / DB mapping fallback
      let matchedPppoe: string | null = cfgLineBySvc.get(serviceNumber)?.pppoeUsername ?? null;
      let resolvedWanId: number | null =
        cfgLineBySvc.get(serviceNumber)?.wanId ?? dbWanBySvc.get(serviceNumber) ?? null;

      const resList = Array.isArray((resResp.body as Record<string, unknown> | undefined)?.resources)
        ? ((resResp.body as Record<string, unknown>).resources as Array<Record<string, unknown>>)
        : [];
      for (const res of resList) {
        const sn = String(res.beginIdentityId ?? res.endIdentityId ?? '').trim().toUpperCase();
        if (sn && serialToWan.has(sn)) {
          const hit = serialToWan.get(sn)!;
          resolvedWanId = hit.wanId;
          matchedPppoe = hit.pppoeUsername;
          break;
        }
      }
      if (resolvedWanId === null && /^\d+$/.test(swSubId)) {
        const nextId = String(Number(swSubId) + 1);
        if (pppoeToWan.has(nextId)) {
          resolvedWanId = pppoeToWan.get(nextId)!;
          matchedPppoe = nextId;
        }
      }

      // Persist auto-detected WAN mapping into ~/.config/egphp-owner/tenda-wan-isp.json
      if (resolvedWanId !== null) {
        const existingCfg = cfgLineBySvc.get(serviceNumber);
        if (existingCfg && existingCfg.wanId !== resolvedWanId) {
          existingCfg.wanId = resolvedWanId;
          existingCfg.pppoeUsername = matchedPppoe;
          configDirty = true;
        }
      }

      // On WE GOLD postpaid right after cycle rollover, WE temporarily returns 0.1 GB placeholder while C_O_Limited_QUOTA holds the plan's real GB cap (e.g. 600 GB)
      const isPlaceholderQuota =
        fu.totalGb !== null && fu.totalGb <= 1 && offerMeta.planQuotaGb !== null && offerMeta.planQuotaGb >= 50;
      const effectiveTotalGb = isPlaceholderQuota ? offerMeta.planQuotaGb : (fu.totalGb ?? offerMeta.planQuotaGb);
      const effectiveRemainingGb = isPlaceholderQuota ? offerMeta.planQuotaGb : fu.remainingGb;
      const effectiveUsedGb =
        isPlaceholderQuota ? 0 : fu.usedGb;

      const renewalTs = fu.renewalTs ?? offerMeta.renewalTs;
      const remainingDays =
        renewalTs !== null
          ? Math.max(0, Math.ceil((renewalTs - now) / (24 * 60 * 60 * 1000)))
          : offerMeta.remainingDays !== null
            ? Math.round(offerMeta.remainingDays)
            : fu.remainingDays;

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
        planName: resolvedPlanName,
        planSpeedMbps: offerMeta.planSpeedMbps,
        status: statusText,
        totalGb: effectiveTotalGb,
        usedGb: effectiveUsedGb,
        remainingGb: effectiveRemainingGb,
        extraGb: fu.extraGb,
        balanceEgp: balEgp,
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
          isPlaceholderQuota,
          subscriberStatus: statusCode,
        }),
      };

      upsertWanIspQuota(db, rec);
      records.push(rec);
      log.info('mywe: synced broadband line', {
        serviceNumber,
        wanId: resolvedWanId,
        pppoe: matchedPppoe,
        plan: rec.planName,
        remainingGb: rec.remainingGb,
        totalGb: rec.totalGb,
        extraGb: rec.extraGb,
        remainingDays: rec.remainingDays,
      });
    }

    if (configDirty) {
      const fullCfg = loadWanIspConfig();
      if (fullCfg.myWe) {
        fullCfg.myWe.lines = weCfg.lines;
        saveWanIspConfig(fullCfg);
      }
    }

    await runCurlJson(
      `${MYWE_API}/v1/account/switchAccount`,
      cookieFile,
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

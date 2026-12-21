import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import dns from 'node:dns';
import fs from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import type { RouterPortMappingRule } from '@tenda/shared';
import type { RouterClient } from './router-client.js';
import { isValidLanIpv4 } from './traffic-control.js';
import { log } from './logger.js';

export interface WanProbeEndpoints {
  readonly httpsIp: string;
  readonly dnsIp: string;
}

export const WAN1_PROBE_ENDPOINTS: WanProbeEndpoints = {
  httpsIp: '1.1.1.2',
  dnsIp: '216.239.32.10',
} as const;

export const WAN2_PROBE_ENDPOINTS: WanProbeEndpoints = {
  httpsIp: '1.0.0.2',
  dnsIp: '216.239.34.10',
} as const;

export const WAN3_PROBE_ENDPOINTS: WanProbeEndpoints = {
  httpsIp: '1.1.1.3',
  dnsIp: '216.239.36.10',
} as const;

export const WAN4_PROBE_ENDPOINTS: WanProbeEndpoints = {
  httpsIp: '1.0.0.3',
  dnsIp: '216.239.38.10',
} as const;

export const WAN_PROBE_ENDPOINTS: Readonly<Record<number, WanProbeEndpoints>> = {
  1: WAN1_PROBE_ENDPOINTS,
  2: WAN2_PROBE_ENDPOINTS,
  3: WAN3_PROBE_ENDPOINTS,
  4: WAN4_PROBE_ENDPOINTS,
};

export const MAX_DYNAMIC_WAN_PORTS = 8;

export function getWanProbeEndpoints(wanId: number): WanProbeEndpoints | null {
  return WAN_PROBE_ENDPOINTS[wanId] ?? null;
}

export const DEFAULT_SSH_EXTERNAL_PORT = 22222;
export const DEFAULT_SSH_INTERNAL_PORT = 22;
export const FALLBACK_SSH_WAN2_INTERNAL_PORT = 2222;
export const DEFAULT_DDNS_REVERIFY_MS = 15 * 60 * 1000;

export function fallbackSshInternalPortForWan(wanId: number, wan2Fallback = FALLBACK_SSH_WAN2_INTERNAL_PORT): number {
  if (wanId <= 1) return DEFAULT_SSH_INTERNAL_PORT;
  if (wanId === 2) return wan2Fallback;
  return 2220 + wanId;
}

export function isSshWanVipAddress(ip: string): boolean {
  if (!net.isIPv4(ip)) return false;
  const lastOctet = Number(ip.split('.')[3]);
  return Number.isInteger(lastOctet) && lastOctet >= 241 && lastOctet <= 240 + MAX_DYNAMIC_WAN_PORTS;
}

export function sshVipForWan(targetIp: string, wanId: number): string {
  const ip = targetIp.trim();
  if (!isValidLanIpv4(ip) || !Number.isInteger(wanId) || wanId < 1 || wanId > MAX_DYNAMIC_WAN_PORTS) {
    return ip;
  }
  const prefix = ip.split('.').slice(0, 3).join('.');
  return `${prefix}.${240 + wanId}`;
}

export interface CloudflareDdnsConfig {
  enabled: boolean;
  mode: 'direct-api' | 'ssh-relay' | 'disabled';
  apiToken: string;
  zoneId: string;
  sshHost: string;
  remoteScript: string;
  wan1Fqdn: string;
  wan2Fqdn: string;
  /** Dynamic 1-based WAN ID -> configured FQDN (includes WAN1, WAN2, WAN3, WAN4, ...). */
  wanFqdns?: Record<number, string>;
  /** Base domain for auto-creating subdomains when new WANs (e.g. WAN3/WAN4) appear. */
  baseDomain?: string;
  /** Auto-generate & pin `w{N}-<slug>.<baseDomain>` for any newly discovered WAN without a configured FQDN. Default true. */
  autoCreateSubdomains?: boolean;
  /** Optional external JSON config file path to persist newly auto-created WAN FQDNs. */
  configFilePath?: string;
  allowFqdnChange?: boolean;
}

export type DdnsSshExecFn = (
  sshHost: string,
  remoteScript: string,
  fqdn: string,
  ip: string,
) => Promise<{ ok: boolean; error?: string }>;

export interface CloudflareDdnsWanOutcome {
  fqdn: string;
  ok: boolean;
  skipped: boolean;
  autoCreated?: boolean;
  error?: string;
}

const VALID_FQDN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const VALID_ZONE_ID_RE = /^[a-zA-Z0-9_-]{4,64}$/;
const VALID_SSH_HOST_RE = /^[a-zA-Z0-9._-]{1,128}$/;
const VALID_REMOTE_SCRIPT_RE = /^\/[a-zA-Z0-9._/-]{1,256}$/;
const DDNS_SLUG_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
const KV_WAN_DDNS_FQDN_PREFIX = 'wan.ddns_fqdn.';

export function normalizeDdnsFqdn(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.trim().replace(/\.+$/, '').toLowerCase();
  if (!cleaned || cleaned.length > 253) return '';
  return VALID_FQDN_RE.test(cleaned) ? cleaned : '';
}

export function inferDdnsBaseDomain(fqdns: Iterable<string>): string {
  for (const raw of fqdns) {
    const fqdn = normalizeDdnsFqdn(raw);
    if (!fqdn) continue;
    const dotIdx = fqdn.indexOf('.');
    if (dotIdx <= 0) continue;
    const parent = fqdn.slice(dotIdx + 1);
    if (VALID_FQDN_RE.test(parent)) return parent;
  }
  return '';
}

export function generateWanDdnsFqdn(wanId: number, baseDomain: string): string {
  const cleanBase = normalizeDdnsFqdn(baseDomain);
  if (!cleanBase || !Number.isInteger(wanId) || wanId < 1 || wanId > MAX_DYNAMIC_WAN_PORTS) {
    return '';
  }
  let slug = '';
  while (slug.length < 10) {
    const bytes = crypto.randomBytes(16);
    for (const b of bytes) {
      if (b >= 252) continue; // 252 = 7 * 36 -> uniform distribution
      slug += DDNS_SLUG_ALPHABET[b % 36];
      if (slug.length === 10) break;
    }
  }
  return `w${wanId}-${slug}.${cleanBase}`;
}

export function defaultCloudflareDdnsFilePath(): string {
  return path.join(os.homedir(), '.config', 'egphp-owner', 'tenda-cloudflare-ddns.json');
}

export function loadCloudflareDdnsConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
  filePath?: string,
): CloudflareDdnsConfig {
  // Never implicitly load live host credentials inside Node's test runner unless explicitly requested
  if (
    env === process.env &&
    filePath === undefined &&
    !env.TENDA_CLOUDFLARE_DDNS_FILE &&
    env.NODE_TEST_CONTEXT
  ) {
    return {
      enabled: false,
      mode: 'disabled',
      apiToken: '',
      zoneId: '',
      sshHost: '',
      remoteScript: '',
      wan1Fqdn: '',
      wan2Fqdn: '',
      wanFqdns: {},
      baseDomain: '',
      autoCreateSubdomains: true,
    };
  }

  const resolvedFile =
    filePath !== undefined
      ? filePath
      : env.TENDA_CLOUDFLARE_DDNS_FILE || (env === process.env ? defaultCloudflareDdnsFilePath() : '');

  let fileJson: Record<string, unknown> = {};
  let loadedFromFile = false;
  if (resolvedFile) {
    try {
      const raw = fs.readFileSync(resolvedFile, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        fileJson = parsed as Record<string, unknown>;
        loadedFromFile = true;
      }
    } catch {
      // File is optional (e.g. absent on PPETO or secondary instances)
    }
  }

  const apiToken = String(env.CF_API_TOKEN ?? fileJson.apiToken ?? '').trim();
  const zoneId = String(env.CF_ZONE_ID ?? fileJson.zoneId ?? '').trim();
  const rawSshHost = String(env.CF_DDNS_SSH_HOST ?? fileJson.sshHost ?? '').trim();
  const rawRemoteScript = String(env.CF_DDNS_REMOTE_SCRIPT ?? fileJson.remoteScript ?? '').trim();
  const sshHost = VALID_SSH_HOST_RE.test(rawSshHost) ? rawSshHost : '';
  const remoteScript = VALID_REMOTE_SCRIPT_RE.test(rawRemoteScript) ? rawRemoteScript : '';

  const wanFqdns: Record<number, string> = {};
  const fileWanMap =
    fileJson.wanFqdns && typeof fileJson.wanFqdns === 'object'
      ? (fileJson.wanFqdns as Record<string, unknown>)
      : {};
  for (let wanId = 1; wanId <= MAX_DYNAMIC_WAN_PORTS; wanId++) {
    const envVal = env[`CF_DDNS_WAN${wanId}_FQDN`];
    const fileFlatVal = fileJson[`wan${wanId}Fqdn`];
    const fileMapVal = fileWanMap[String(wanId)];
    const fqdn = normalizeDdnsFqdn(envVal ?? fileFlatVal ?? fileMapVal);
    if (fqdn) wanFqdns[wanId] = fqdn;
  }

  const wan1Fqdn = wanFqdns[1] ?? '';
  const wan2Fqdn = wanFqdns[2] ?? '';
  const explicitBaseDomain = normalizeDdnsFqdn(env.CF_DDNS_BASE_DOMAIN ?? fileJson.baseDomain);
  const baseDomain = explicitBaseDomain || inferDdnsBaseDomain(Object.values(wanFqdns));
  const autoCreateSubdomains =
    env.CF_DDNS_AUTO_CREATE === '0' ||
    env.CF_DDNS_AUTO_CREATE === 'false' ||
    fileJson.autoCreateSubdomains === false
      ? false
      : true;
  const allowFqdnChange =
    env.CF_DDNS_ALLOW_FQDN_CHANGE === '1' ||
    env.CF_DDNS_ALLOW_FQDN_CHANGE === 'true' ||
    fileJson.allowFqdnChange === true;
  const configFilePath = loadedFromFile ? resolvedFile : '';

  const hasTargetDomain = Object.keys(wanFqdns).length > 0 || baseDomain.length > 0;
  if (hasTargetDomain && sshHost && remoteScript) {
    return {
      enabled: true,
      mode: 'ssh-relay',
      apiToken: '',
      zoneId: '',
      sshHost,
      remoteScript,
      wan1Fqdn,
      wan2Fqdn,
      wanFqdns,
      baseDomain,
      autoCreateSubdomains,
      configFilePath,
      allowFqdnChange,
    };
  }

  if (hasTargetDomain && apiToken.length > 0 && VALID_ZONE_ID_RE.test(zoneId)) {
    return {
      enabled: true,
      mode: 'direct-api',
      apiToken,
      zoneId,
      sshHost: '',
      remoteScript: '',
      wan1Fqdn,
      wan2Fqdn,
      wanFqdns,
      baseDomain,
      autoCreateSubdomains,
      configFilePath,
      allowFqdnChange,
    };
  }

  return {
    enabled: false,
    mode: 'disabled',
    apiToken: '',
    zoneId: '',
    sshHost: '',
    remoteScript: '',
    wan1Fqdn,
    wan2Fqdn,
    wanFqdns,
    baseDomain,
    autoCreateSubdomains,
    configFilePath,
    allowFqdnChange,
  };
}

export function cleanSshStderr(stderr: string): string {
  return String(stderr ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/^Ubuntu\s+\d+(?:\.\d+)*\s+LTS$/i.test(line))
    .join(' | ');
}

export function execSshDdnsRelay(
  sshHost: string,
  remoteScript: string,
  fqdn: string,
  ip: string,
): Promise<{ ok: boolean; error?: string }> {
  return new Promise((resolve) => {
    execFile(
      '/usr/bin/ssh',
      [
        '-o', 'BatchMode=yes',
        '-o', 'LogLevel=ERROR',
        '-o', 'ConnectTimeout=8',
        '-o', 'ConnectionAttempts=2',
        '-o', 'ServerAliveInterval=5',
        '-o', 'ServerAliveCountMax=2',
        sshHost,
        '/usr/bin/php',
        remoteScript,
        fqdn,
        ip,
      ],
      { timeout: 25_000, maxBuffer: 64 * 1024 },
      (err, stdout, stderr) => {
        const lines = String(stdout ?? '')
          .trim()
          .split(/\r?\n/)
          .filter(Boolean);
        const lastLine = lines[lines.length - 1] ?? '';
        try {
          const parsed = JSON.parse(lastLine) as { ok?: boolean; error?: string };
          if (parsed && typeof parsed.ok === 'boolean') {
            resolve({ ok: parsed.ok, error: parsed.error });
            return;
          }
        } catch {
          // fall through
        }
        const cleanedErr = cleanSshStderr(stderr);
        if (err) {
          const detail =
            cleanedErr ||
            ((err as NodeJS.ErrnoException & { killed?: boolean }).killed
              ? 'SSH DDNS relay timed out after 25s'
              : err.message) ||
            'SSH DDNS relay failed';
          resolve({ ok: false, error: detail.trim() });
          return;
        }
        resolve({
          ok: false,
          error: cleanedErr || 'Invalid JSON response from SSH DDNS relay',
        });
      },
    );
  });
}

function redactSecrets(message: string, secrets: string[]): string {
  let out = message;
  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  out = out.replace(/Bearer\s+[^\s"']+/gi, 'Bearer [REDACTED]');
  return out.slice(0, 240);
}

const KV_SSH_ENABLED = 'router.ssh_access.enabled';
const KV_SSH_TARGET_IP = 'router.ssh_access.target_ip';
const KV_SSH_EXTERNAL_PORT = 'router.ssh_access.external_port';
const KV_SSH_USER = 'router.ssh_access.ssh_user';
const KV_WAN_HAIRPIN_IPS = 'wan.hairpin_route_ips';

function readManagedHairpinIpsFromKv(db: Database.Database): string[] {
  if (!hasTable(db, 'kv')) return [];
  const row = db
    .prepare(`SELECT value FROM kv WHERE key = ?`)
    .get(KV_WAN_HAIRPIN_IPS) as { value: string } | undefined;
  if (!row?.value) return [];
  try {
    const parsed = JSON.parse(row.value);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((v): v is string => typeof v === 'string' && isValidPublicIpv4(v));
  } catch {
    return [];
  }
}

function writeManagedHairpinIpsToKv(db: Database.Database, ips: string[]): void {
  if (!hasTable(db, 'kv')) return;
  const normalized = [...new Set(ips.filter((v) => isValidPublicIpv4(v)))].sort();
  db.prepare(`
    INSERT INTO kv (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(KV_WAN_HAIRPIN_IPS, JSON.stringify(normalized));
}

export interface SshAccessConfig {
  enabled: boolean;
  targetIp: string;
  externalPort: number;
  sshUser: string;
}

export function isValidPublicIpv4(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const ip = value.trim();
  if (!net.isIPv4(ip)) return false;
  const [a, b] = ip.split('.').map(Number);
  if (a === 0 || a === 127 || a === 255) return false;
  if (a === 169 && b === 254) return false;
  return true;
}

export function isValidExternalSshPort(port: unknown): port is number {
  const n = typeof port === 'number' ? port : Number(port);
  if (!Number.isInteger(n)) return false;
  return n === 22 || (n >= 1024 && n <= 65535);
}

export function parseCloudflareTraceIp(body: string): string | null {
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('ip=')) continue;
    const candidate = line.slice(3).trim();
    if (isValidPublicIpv4(candidate)) return candidate;
  }
  return null;
}

export function probeCloudflareTraceHttps(targetIp: string, timeoutMs = 5000): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: targetIp,
        port: 443,
        path: '/cdn-cgi/trace',
        method: 'GET',
        servername: 'cloudflare-dns.com',
        headers: {
          Host: 'cloudflare-dns.com',
          'User-Agent': 'TendaTrafficMonitor/1.0',
          Accept: 'text/plain',
          Connection: 'close',
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (c: Buffer) => {
          total += c.length;
          if (total <= 8192) chunks.push(c);
        });
        res.on('end', () => {
          if ((res.statusCode ?? 0) < 200 || (res.statusCode ?? 0) >= 300) {
            reject(new Error(`HTTPS trace HTTP ${res.statusCode} from ${targetIp}`));
            return;
          }
          const parsed = parseCloudflareTraceIp(Buffer.concat(chunks).toString('utf8'));
          if (!parsed) {
            reject(new Error(`No valid public IPv4 in trace from ${targetIp}`));
            return;
          }
          resolve(parsed);
        });
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error(`HTTPS trace timeout (${timeoutMs}ms) to ${targetIp}`));
    });
    req.on('error', reject);
    req.end();
  });
}

export async function probeGoogleMyAddrDns(dnsServerIp: string, timeoutMs = 4000): Promise<string | null> {
  const resolver = new dns.promises.Resolver({ timeout: timeoutMs, tries: 1 });
  resolver.setServers([dnsServerIp]);
  const records = await resolver.resolveTxt('o-o.myaddr.l.google.com');
  for (const parts of records) {
    const joined = parts.join('').replace(/^"+|"+$/g, '').trim();
    if (isValidPublicIpv4(joined)) {
      return joined;
    }
  }
  return null;
}

export function safeCurrentUsername(): string {
  try {
    const u = os.userInfo().username.trim();
    if (/^[a-zA-Z0-9._-]{1,64}$/.test(u)) return u;
  } catch {
    // ignore
  }
  return 'admin';
}

export function detectLocalLanIpv4(routerHost?: string): string | null {
  const prefix =
    routerHost && net.isIPv4(routerHost)
      ? routerHost.split('.').slice(0, 3).join('.') + '.'
      : null;

  const nets = os.networkInterfaces();
  const candidates: string[] = [];
  for (const entries of Object.values(nets)) {
    if (!entries) continue;
    for (const addr of entries) {
      if (addr.internal || addr.family !== 'IPv4') continue;
      // Skip /32 secondary VIP aliases (.241..248 symmetric SSH VIPs) when detecting primary LAN IP
      if (addr.netmask === '255.255.255.255' || isSshWanVipAddress(addr.address)) continue;
      if (!isValidLanIpv4(addr.address)) continue;
      if (prefix && addr.address.startsWith(prefix)) {
        return addr.address;
      }
      candidates.push(addr.address);
    }
  }
  return candidates[0] ?? null;
}

export function listLocalIpv4Set(): Set<string> {
  const out = new Set<string>(['127.0.0.1']);
  const nets = os.networkInterfaces();
  for (const entries of Object.values(nets)) {
    if (!entries) continue;
    for (const addr of entries) {
      if (addr.family === 'IPv4' && addr.address) {
        out.add(addr.address);
      }
    }
  }
  return out;
}

export interface SymmetricSshVips {
  wan1Ip: string;
  wan2Ip: string;
  wan1Vip: string;
  wan2Vip: string;
  symmetricVipsActive: boolean;
}

/**
 * Tenda W30E's Multi-WAN routes return packets purely by LAN source IP (no connmark on DNAT).
 * When secondary /32 VIP aliases `<subnet>.241` and `<subnet>.242` exist on the local Mac interface,
 * we forward `WAN1 -> .241:22` (pinned via `SSH_WAN1` to `WAN1`) and `WAN2 -> .242:22` (pinned via
 * `SSH_WAN2` to `WAN2`) while keeping the Mac's primary IP (`.7`) on Smart Load Balancing (`auto`).
 */
export function resolveSymmetricSshVips(
  targetIp: string,
  localIps: Set<string> = listLocalIpv4Set(),
): SymmetricSshVips {
  const ip = targetIp.trim();
  if (!isValidLanIpv4(ip)) {
    return { wan1Ip: ip, wan2Ip: ip, wan1Vip: ip, wan2Vip: ip, symmetricVipsActive: false };
  }
  const prefix = ip.split('.').slice(0, 3).join('.');
  const wan1Vip = `${prefix}.241`;
  const wan2Vip = `${prefix}.242`;
  const active = localIps.has(ip) && localIps.has(wan1Vip) && localIps.has(wan2Vip);
  return {
    wan1Ip: active ? wan1Vip : ip,
    wan2Ip: active ? wan2Vip : ip,
    wan1Vip,
    wan2Vip,
    symmetricVipsActive: active,
  };
}

export interface MultiWanSshVips extends SymmetricSshVips {
  /** Per-WAN resolved target IP (dedicated `.240+wanId` VIP if bound locally, else primary `targetIp`). */
  ipByWan: Record<number, string>;
  /** Per-WAN expected VIP address (`<subnet>.240+wanId`). */
  vipByWan: Record<number, string>;
  /** WAN IDs whose dedicated symmetric VIP is currently active on the local host. */
  activeVipWanIds: Set<number>;
}

/**
 * Dynamic N-WAN symmetric SSH VIP resolver (`.241` = WAN1, `.242` = WAN2, `.243` = WAN3, `.244` = WAN4, ...).
 * Evaluates each WAN independently so WAN1/WAN2 stay symmetric even before `.243`/`.244` are added, and
 * WAN3/WAN4 automatically upgrade to symmetric VIP routing the moment their VIP alias appears on the host.
 */
export function resolveMultiWanSshVips(
  targetIp: string,
  wanIds: Iterable<number> = [1, 2],
  localIps: Set<string> = listLocalIpv4Set(),
): MultiWanSshVips {
  const base = resolveSymmetricSshVips(targetIp, localIps);
  const ip = targetIp.trim();
  const ids = new Set<number>([1, 2]);
  for (const id of wanIds) {
    if (Number.isInteger(id) && id >= 1 && id <= MAX_DYNAMIC_WAN_PORTS) {
      ids.add(id);
    }
  }

  const ipByWan: Record<number, string> = {};
  const vipByWan: Record<number, string> = {};
  const activeVipWanIds = new Set<number>();
  const hostHasPrimary = isValidLanIpv4(ip) && localIps.has(ip);

  for (const id of ids) {
    const vip = sshVipForWan(ip, id);
    vipByWan[id] = vip;
    if (hostHasPrimary && vip !== ip && localIps.has(vip)) {
      ipByWan[id] = vip;
      activeVipWanIds.add(id);
    } else {
      ipByWan[id] = ip;
    }
  }

  return {
    ...base,
    ipByWan,
    vipByWan,
    activeVipWanIds,
  };
}

export interface SshSelfHealBinding {
  ip: string;
  wanPort: string;
  ruleEnabled: boolean;
}

export interface EvaluateSshSelfHealInput {
  sshCfg: SshAccessConfig;
  vips: SymmetricSshVips | MultiWanSshVips;
  mappings: RouterPortMappingRule[];
  wanBindings: SshSelfHealBinding[];
  wanRoutePolicy?: string | null;
  activeWanIds?: Set<number>;
}

/**
 * Determine whether Multi-WAN SSH port mappings OR symmetric Multi-WAN VIP route rules
 * (`ssh_wan1`, `ssh_wan2`, `ssh_wan3`, ...) are missing/disabled on the router and need self-healing.
 * Only enforces rules for currently active WAN interfaces so temporary Single-WAN periods
 * do not spam failed writes, while healing immediately the moment WAN2/WAN3/WAN4 appears.
 */
export function evaluateSshSelfHeal(input: EvaluateSshSelfHealInput): {
  needsRepair: boolean;
  reasons: string[];
} {
  const { sshCfg, vips, mappings, wanBindings } = input;
  if (!sshCfg.enabled || !sshCfg.targetIp) {
    return { needsRepair: false, reasons: [] };
  }

  const active =
    input.activeWanIds && input.activeWanIds.size > 0
      ? [...input.activeWanIds].filter((id) => Number.isInteger(id) && id >= 1 && id <= MAX_DYNAMIC_WAN_PORTS).sort((a, b) => a - b)
      : [1, 2];

  const multiVips = 'ipByWan' in vips ? vips : null;
  const resolveTargetForWan = (wanId: number): { targetIp: string; isSymmetricVip: boolean } => {
    if (multiVips) {
      const target = multiVips.ipByWan[wanId] ?? sshCfg.targetIp;
      return { targetIp: target, isSymmetricVip: multiVips.activeVipWanIds.has(wanId) };
    }
    if (wanId === 1) return { targetIp: vips.wan1Ip, isSymmetricVip: vips.symmetricVipsActive };
    if (wanId === 2) return { targetIp: vips.wan2Ip, isSymmetricVip: vips.symmetricVipsActive };
    return { targetIp: sshCfg.targetIp, isSymmetricVip: false };
  };

  const reasons: string[] = [];
  let anyActiveSymmetricVip = false;

  for (const wanId of active) {
    const { targetIp, isSymmetricVip } = resolveTargetForWan(wanId);
    const hasMap = mappings.some(
      (m) => m.wanId === wanId && m.serverIp === targetIp && m.externalPort === sshCfg.externalPort && m.enabled,
    );
    if (!hasMap) reasons.push(`missing_wan${wanId}_port_mapping`);
    if (isSymmetricVip) anyActiveSymmetricVip = true;
  }

  if (anyActiveSymmetricVip) {
    const policy = (input.wanRoutePolicy ?? '').trim().toLowerCase();
    if (policy && policy !== 'custom') {
      reasons.push('wan_route_policy_not_custom');
    }
    for (const wanId of active) {
      const { targetIp, isSymmetricVip } = resolveTargetForWan(wanId);
      if (!isSymmetricVip) continue;
      const expectedWanName = `WAN${wanId}`;
      const hasPin = wanBindings.some(
        (b) => b.ip === targetIp && b.wanPort.trim().toUpperCase() === expectedWanName && b.ruleEnabled,
      );
      if (!hasPin) reasons.push(`missing_wan${wanId}_route_binding`);
    }
  }

  return { needsRepair: reasons.length > 0, reasons };
}

export function isLocalIpv4(ip: string): boolean {
  const trimmed = ip.trim();
  if (!net.isIPv4(trimmed)) return false;
  if (trimmed === '127.0.0.1') return true;
  const nets = os.networkInterfaces();
  for (const entries of Object.values(nets)) {
    if (!entries) continue;
    for (const addr of entries) {
      if (addr.family === 'IPv4' && addr.address === trimmed) return true;
    }
  }
  return false;
}

function hasTable(db: Database.Database, tableName: string): boolean {
  const row = db
    .prepare(`SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(tableName) as { ok: number } | undefined;
  return Boolean(row?.ok);
}

function hasColumn(db: Database.Database, tableName: string, columnName: string): boolean {
  if (!hasTable(db, tableName)) return false;
  const cols = db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name: string }>;
  return cols.some((c) => c.name === columnName);
}

export function getSshAccessConfig(db: Database.Database, routerHost?: string): SshAccessConfig {
  const fallbackIp = detectLocalLanIpv4(routerHost) ?? '';
  const fallbackUser = safeCurrentUsername();
  if (!hasTable(db, 'kv')) {
    return {
      enabled: false,
      targetIp: fallbackIp,
      externalPort: DEFAULT_SSH_EXTERNAL_PORT,
      sshUser: fallbackUser,
    };
  }
  const rows = db
    .prepare(`SELECT key, value FROM kv WHERE key IN (?, ?, ?, ?)`)
    .all(KV_SSH_ENABLED, KV_SSH_TARGET_IP, KV_SSH_EXTERNAL_PORT, KV_SSH_USER) as Array<{ key: string; value: string }>;
  const map = new Map(rows.map((r) => [r.key, r.value]));

  const rawEn = map.get(KV_SSH_ENABLED);
  const enabled = rawEn === '1' || rawEn === 'true';

  const rawIp = (map.get(KV_SSH_TARGET_IP) ?? '').trim();
  const targetIp = isValidLanIpv4(rawIp) ? rawIp : fallbackIp;

  const rawPort = Number(map.get(KV_SSH_EXTERNAL_PORT));
  const externalPort = isValidExternalSshPort(rawPort) ? rawPort : DEFAULT_SSH_EXTERNAL_PORT;

  const rawUser = (map.get(KV_SSH_USER) ?? '').trim();
  const sshUser = /^[a-zA-Z0-9._-]{1,64}$/.test(rawUser) ? rawUser : fallbackUser;

  return { enabled, targetIp, externalPort, sshUser };
}

export function setSshAccessConfig(
  db: Database.Database,
  patch: Partial<SshAccessConfig>,
  routerHost?: string,
): SshAccessConfig {
  const current = getSshAccessConfig(db, routerHost);
  const next: SshAccessConfig = {
    enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : current.enabled,
    targetIp:
      patch.targetIp !== undefined && isValidLanIpv4(patch.targetIp)
        ? patch.targetIp.trim()
        : current.targetIp,
    externalPort:
      patch.externalPort !== undefined && isValidExternalSshPort(patch.externalPort)
        ? Number(patch.externalPort)
        : current.externalPort,
    sshUser:
      patch.sshUser !== undefined && /^[a-zA-Z0-9._-]{1,64}$/.test(patch.sshUser.trim())
        ? patch.sshUser.trim()
        : current.sshUser,
  };

  const upsert = db.prepare(`
    INSERT INTO kv (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `);
  const txn = db.transaction(() => {
    upsert.run(KV_SSH_ENABLED, next.enabled ? '1' : '0');
    upsert.run(KV_SSH_TARGET_IP, next.targetIp);
    upsert.run(KV_SSH_EXTERNAL_PORT, String(next.externalPort));
    upsert.run(KV_SSH_USER, next.sshUser);
  });
  txn();
  return next;
}

export function syncPortMappingsToDb(
  db: Database.Database,
  mappings: RouterPortMappingRule[],
  now = Date.now(),
): void {
  if (!hasTable(db, 'router_port_mappings')) return;
  const upsert = db.prepare(`
    INSERT INTO router_port_mappings (id, wan_id, server_ip, internal_port, external_port, protocol, enabled, updated_at)
    VALUES (@id, @wan_id, @server_ip, @internal_port, @external_port, @protocol, @enabled, @updated_at)
    ON CONFLICT(id) DO UPDATE SET
      wan_id = excluded.wan_id,
      server_ip = excluded.server_ip,
      internal_port = excluded.internal_port,
      external_port = excluded.external_port,
      protocol = excluded.protocol,
      enabled = excluded.enabled,
      updated_at = excluded.updated_at
  `);
  const deleteMissing = db.prepare(`
    DELETE FROM router_port_mappings WHERE id NOT IN (SELECT value FROM json_each(?))
  `);
  const ids = mappings.map((m) => m.id);
  const txn = db.transaction(() => {
    for (const m of mappings) {
      upsert.run({
        id: m.id,
        wan_id: m.wanId,
        server_ip: m.serverIp,
        internal_port: m.internalPort,
        external_port: m.externalPort,
        protocol: m.protocol,
        enabled: m.enabled ? 1 : 0,
        updated_at: now,
      });
    }
    deleteMissing.run(JSON.stringify(ids));
  });
  txn();
}

function getConfiguredWanFqdn(cfg: CloudflareDdnsConfig, wanId: number): string {
  const fromMap = cfg.wanFqdns?.[wanId];
  if (fromMap) return normalizeDdnsFqdn(fromMap);
  if (wanId === 1) return normalizeDdnsFqdn(cfg.wan1Fqdn);
  if (wanId === 2) return normalizeDdnsFqdn(cfg.wan2Fqdn);
  return '';
}

function readPinnedWanFqdnFromKv(db: Database.Database, wanId: number): string {
  if (!hasTable(db, 'kv')) return '';
  const row = db
    .prepare(`SELECT value FROM kv WHERE key = ?`)
    .get(`${KV_WAN_DDNS_FQDN_PREFIX}${wanId}`) as { value: string } | undefined;
  return normalizeDdnsFqdn(row?.value);
}

function writePinnedWanFqdnToKv(db: Database.Database, wanId: number, fqdn: string): void {
  if (!hasTable(db, 'kv') || !fqdn) return;
  db.prepare(`
    INSERT INTO kv (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(`${KV_WAN_DDNS_FQDN_PREFIX}${wanId}`, fqdn);
}

function persistAutoCreatedFqdnsToFile(configFilePath: string, additions: Map<number, string>): void {
  if (!configFilePath || additions.size === 0) return;
  try {
    if (!fs.existsSync(configFilePath)) return;
    const raw = fs.readFileSync(configFilePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    const next = { ...(parsed as Record<string, unknown>) };
    let changed = false;
    for (const [wanId, fqdn] of additions.entries()) {
      const key = `wan${wanId}Fqdn`;
      if (!normalizeDdnsFqdn(next[key])) {
        next[key] = fqdn;
        changed = true;
      }
    }
    if (!changed) return;
    const tmpPath = `${configFilePath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmpPath, JSON.stringify(next, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, configFilePath);
    log.info('wan-ddns: persisted auto-created WAN subdomains to config file', {
      wans: [...additions.keys()],
    });
  } catch (err) {
    log.warn('wan-ddns: could not persist auto-created WAN subdomains to config file', String(err));
  }
}

export interface SyncCloudflareWanDnsOptions {
  now?: number;
  force?: boolean;
  allowFqdnChange?: boolean;
  reverifyIntervalMs?: number;
  fetchFn?: typeof fetch;
  sshExecFn?: DdnsSshExecFn;
}

export async function syncCloudflareWanDns(
  db: Database.Database,
  cfg: CloudflareDdnsConfig = loadCloudflareDdnsConfigFromEnv(),
  opts: SyncCloudflareWanDnsOptions = {},
): Promise<{ synced: boolean; updated: Map<number, CloudflareDdnsWanOutcome> }> {
  const updated = new Map<number, CloudflareDdnsWanOutcome>();
  if (!cfg.enabled || !hasColumn(db, 'router_wan_ports', 'ddns_fqdn')) {
    return { synced: false, updated };
  }

  const now = opts.now ?? Date.now();
  const force = Boolean(opts.force);
  const allowFqdnChange = Boolean(opts.allowFqdnChange ?? cfg.allowFqdnChange);
  const reverifyMs = opts.reverifyIntervalMs ?? DEFAULT_DDNS_REVERIFY_MS;
  const fetchImpl = opts.fetchFn ?? fetch;
  const sshImpl = opts.sshExecFn ?? execSshDdnsRelay;

  const ports = db
    .prepare(`
      SELECT wan_id, wan_name, public_ip, ddns_fqdn, ddns_synced_ip, ddns_synced_at, ddns_last_error
      FROM router_wan_ports
      ORDER BY wan_id ASC
    `)
    .all() as Array<{
      wan_id: number;
      wan_name: string;
      public_ip: string | null;
      ddns_fqdn: string | null;
      ddns_synced_ip: string | null;
      ddns_synced_at: number | null;
      ddns_last_error: string | null;
    }>;

  const markOk = db.prepare(`
    UPDATE router_wan_ports
    SET ddns_fqdn = @fqdn,
        ddns_synced_ip = @ip,
        ddns_synced_at = @now,
        ddns_last_error = NULL
    WHERE wan_id = @wan_id
  `);
  const markErr = db.prepare(`
    UPDATE router_wan_ports
    SET ddns_fqdn = @fqdn,
        ddns_last_error = @err
    WHERE wan_id = @wan_id
  `);
  const markPinnedLockErr = db.prepare(`
    UPDATE router_wan_ports
    SET ddns_last_error = @err
    WHERE wan_id = @wan_id
  `);

  const wanIdsByPublicIp = new Map<string, number[]>();
  const portById = new Map(ports.map((p) => [p.wan_id, p]));
  for (const p of ports) {
    if (!isValidPublicIpv4(p.public_ip)) continue;
    const list = wanIdsByPublicIp.get(p.public_ip) ?? [];
    list.push(p.wan_id);
    wanIdsByPublicIp.set(p.public_ip, list);
  }

  const effectiveBaseDomain =
    normalizeDdnsFqdn(cfg.baseDomain) ||
    inferDdnsBaseDomain([
      cfg.wan1Fqdn,
      cfg.wan2Fqdn,
      ...Object.values(cfg.wanFqdns ?? {}),
      ...ports.map((p) => p.ddns_fqdn ?? ''),
    ]);
  const autoCreateEnabled = cfg.autoCreateSubdomains !== false && effectiveBaseDomain.length > 0;

  // Resolve target FQDN per WAN synchronously first so newly auto-created subdomains are
  // atomically persisted once (to SQLite kv, router_wan_ports, and optional JSON config file).
  const resolvedTargets = new Map<number, { fqdn: string; autoCreated: boolean; blocked: boolean }>();
  const newlyAutoCreated = new Map<number, string>();

  for (const port of ports) {
    const configuredFqdn = getConfiguredWanFqdn(cfg, port.wan_id);
    const rowPinned = normalizeDdnsFqdn(port.ddns_fqdn);
    const kvPinned = readPinnedWanFqdnFromKv(db, port.wan_id);
    const pinnedFqdn = rowPinned || kvPinned;

    if (configuredFqdn) {
      if (pinnedFqdn && pinnedFqdn !== configuredFqdn && !allowFqdnChange) {
        const lockErr = `Pinned DDNS hostname locked to ${pinnedFqdn}; refusing unapproved change to ${configuredFqdn}`;
        markPinnedLockErr.run({ wan_id: port.wan_id, err: lockErr });
        updated.set(port.wan_id, { fqdn: pinnedFqdn, ok: false, skipped: false, error: lockErr });
        log.warn('wan-ddns: blocked unapproved FQDN change', {
          wan: port.wan_name,
          pinnedFqdn,
          attemptedFqdn: configuredFqdn,
        });
        resolvedTargets.set(port.wan_id, { fqdn: pinnedFqdn, autoCreated: false, blocked: true });
        continue;
      }
      resolvedTargets.set(port.wan_id, { fqdn: configuredFqdn, autoCreated: false, blocked: false });
      continue;
    }

    if (pinnedFqdn) {
      resolvedTargets.set(port.wan_id, { fqdn: pinnedFqdn, autoCreated: false, blocked: false });
      continue;
    }

    if (autoCreateEnabled) {
      const publicIp = port.public_ip;
      const colliding = publicIp ? wanIdsByPublicIp.get(publicIp) ?? [] : [];
      if (!isValidPublicIpv4(publicIp) || colliding.length > 1) {
        // Wait for a genuine, non-colliding public IPv4 before minting a permanent subdomain for a new WAN
        continue;
      }
      const generated = generateWanDdnsFqdn(port.wan_id, effectiveBaseDomain);
      if (!generated) continue;
      writePinnedWanFqdnToKv(db, port.wan_id, generated);
      markErr.run({ wan_id: port.wan_id, fqdn: generated, err: port.ddns_last_error });
      newlyAutoCreated.set(port.wan_id, generated);
      resolvedTargets.set(port.wan_id, { fqdn: generated, autoCreated: true, blocked: false });
      log.info('wan-ddns: auto-created permanent subdomain for WAN', {
        wan: port.wan_name,
        fqdn: generated,
        ip: publicIp,
      });
    }
  }

  if (newlyAutoCreated.size > 0 && cfg.configFilePath) {
    persistAutoCreatedFqdnsToFile(cfg.configFilePath, newlyAutoCreated);
  }

  const syncOnePort = async (port: (typeof ports)[number]) => {
      const resolved = resolvedTargets.get(port.wan_id);
      if (!resolved || resolved.blocked) return;
      const targetFqdn = resolved.fqdn;

      if (!isValidPublicIpv4(port.public_ip)) {
        // Persist configured/pinned FQDN visibility even if public IP has not resolved yet
        if (port.ddns_fqdn !== targetFqdn) {
          markErr.run({ wan_id: port.wan_id, fqdn: targetFqdn, err: port.ddns_last_error });
        }
        writePinnedWanFqdnToKv(db, port.wan_id, targetFqdn);
        return;
      }

      const collidingWans = wanIdsByPublicIp.get(port.public_ip) ?? [];
      if (collidingWans.length > 1) {
        const wanNames = collidingWans.map((id) => portById.get(id)?.wan_name ?? `WAN${id}`).join(' and ');
        const dupErr = `Refused duplicate public IP ${port.public_ip} shared by ${wanNames} (VPN or WAN failover active)`;
        markPinnedLockErr.run({ wan_id: port.wan_id, err: dupErr });
        updated.set(port.wan_id, { fqdn: targetFqdn, ok: false, skipped: true, error: dupErr });
        log.warn('wan-ddns: refused duplicate public IP across WANs', {
          wan: port.wan_name,
          fqdn: targetFqdn,
          ip: port.public_ip,
          collidingWans: wanNames,
        });
        return;
      }

      const publicIp = port.public_ip;
      const isFresh =
        !force &&
        port.ddns_fqdn === targetFqdn &&
        port.ddns_synced_ip === publicIp &&
        !port.ddns_last_error &&
        port.ddns_synced_at !== null &&
        now - port.ddns_synced_at < reverifyMs;

      if (isFresh) {
        writePinnedWanFqdnToKv(db, port.wan_id, targetFqdn);
        updated.set(port.wan_id, { fqdn: targetFqdn, ok: true, skipped: true });
        return;
      }

      try {
        if (cfg.mode === 'ssh-relay') {
          const relayRes = await sshImpl(cfg.sshHost, cfg.remoteScript, targetFqdn, publicIp);
          if (!relayRes.ok) {
            throw new Error(relayRes.error || 'SSH DDNS relay returned failure');
          }
          writePinnedWanFqdnToKv(db, port.wan_id, targetFqdn);
          markOk.run({ wan_id: port.wan_id, fqdn: targetFqdn, ip: publicIp, now });
          updated.set(port.wan_id, {
            fqdn: targetFqdn,
            ok: true,
            skipped: false,
            autoCreated: resolved.autoCreated || undefined,
          });
          return;
        }

        const baseUrl = `https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(cfg.zoneId)}/dns_records`;
        const authHeaders = {
          Authorization: `Bearer ${cfg.apiToken}`,
          'Content-Type': 'application/json',
        };

        const listResp = await fetchImpl(
          `${baseUrl}?type=A&name=${encodeURIComponent(targetFqdn)}`,
          {
            method: 'GET',
            headers: authHeaders,
            signal: AbortSignal.timeout(8000),
          },
        );
        const listJson = (await listResp.json().catch(() => null)) as {
          success?: boolean;
          result?: Array<{ id: string; content: string; ttl: number; proxied: boolean }>;
          errors?: Array<{ message?: string }>;
        } | null;

        if (!listResp.ok || !listJson?.success || !Array.isArray(listJson.result)) {
          const detail = listJson?.errors?.[0]?.message ?? `HTTP ${listResp.status}`;
          throw new Error(`Cloudflare list failed: ${detail}`);
        }

        const existing = listJson.result[0];
        const desiredBody = {
          type: 'A',
          name: targetFqdn,
          content: publicIp,
          ttl: 60,
          proxied: false,
        };

        if (!existing) {
          const createResp = await fetchImpl(baseUrl, {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify(desiredBody),
            signal: AbortSignal.timeout(8000),
          });
          const createJson = (await createResp.json().catch(() => null)) as {
            success?: boolean;
            errors?: Array<{ message?: string }>;
          } | null;
          if (!createResp.ok || !createJson?.success) {
            const detail = createJson?.errors?.[0]?.message ?? `HTTP ${createResp.status}`;
            throw new Error(`Cloudflare create failed: ${detail}`);
          }
          log.info('wan-ddns: created DNS-Only A record', {
            wan: port.wan_name,
            fqdn: targetFqdn,
            ip: publicIp,
          });
        } else if (
          existing.content !== publicIp ||
          existing.proxied !== false ||
          Number(existing.ttl) !== 60
        ) {
          const updateResp = await fetchImpl(`${baseUrl}/${encodeURIComponent(String(existing.id))}`, {
            method: 'PUT',
            headers: authHeaders,
            body: JSON.stringify(desiredBody),
            signal: AbortSignal.timeout(8000),
          });
          const updateJson = (await updateResp.json().catch(() => null)) as {
            success?: boolean;
            errors?: Array<{ message?: string }>;
          } | null;
          if (!updateResp.ok || !updateJson?.success) {
            const detail = updateJson?.errors?.[0]?.message ?? `HTTP ${updateResp.status}`;
            throw new Error(`Cloudflare update failed: ${detail}`);
          }
          log.info('wan-ddns: updated DNS-Only A record', {
            wan: port.wan_name,
            fqdn: targetFqdn,
            ip: publicIp,
          });
        }

        writePinnedWanFqdnToKv(db, port.wan_id, targetFqdn);
        markOk.run({ wan_id: port.wan_id, fqdn: targetFqdn, ip: publicIp, now });
        updated.set(port.wan_id, {
          fqdn: targetFqdn,
          ok: true,
          skipped: false,
          autoCreated: resolved.autoCreated || undefined,
        });
      } catch (err) {
        const safeErr = redactSecrets(err instanceof Error ? err.message : String(err), [
          cfg.apiToken,
          cfg.zoneId,
        ]);
        markErr.run({ wan_id: port.wan_id, fqdn: targetFqdn, err: safeErr });
        updated.set(port.wan_id, {
          fqdn: targetFqdn,
          ok: false,
          skipped: false,
          autoCreated: resolved.autoCreated || undefined,
          error: safeErr,
        });
        log.warn('wan-ddns: sync failed', { wan: port.wan_name, fqdn: targetFqdn, error: safeErr });
      }
  };

  if (cfg.mode === 'ssh-relay') {
    // Run SSH relay updates sequentially to avoid file-lock contention and SSH startup bursts
    for (const port of ports) {
      await syncOnePort(port);
    }
  } else {
    await Promise.all(ports.map((port) => syncOnePort(port)));
  }

  return { synced: true, updated };
}

export interface ProbeWanPublicIpsOptions {
  now?: number;
  httpsProbeFn?: (targetIp: string) => Promise<string | null>;
  dnsProbeFn?: (dnsServerIp: string) => Promise<string | null>;
  ddnsConfig?: CloudflareDdnsConfig;
  ddnsFetchFn?: typeof fetch;
  ddnsSshExecFn?: DdnsSshExecFn;
  forceDdnsSync?: boolean;
}

export async function probeWanPublicIps(
  db: Database.Database,
  router: Pick<RouterClient, 'ensureWanProbeStaticRoutes'> &
    Partial<Pick<RouterClient, 'ensureWanHairpinStaticRoutes'>>,
  opts: ProbeWanPublicIpsOptions = {},
): Promise<Map<number, string | null>> {
  const result = new Map<number, string | null>();
  if (!hasColumn(db, 'router_wan_ports', 'public_ip')) {
    return result;
  }

  try {
    await router.ensureWanProbeStaticRoutes();
  } catch (err) {
    log.debug('wan-public-ip: static route sync skipped', String(err));
  }

  const now = opts.now ?? Date.now();
  const httpsProbe = opts.httpsProbeFn ?? probeCloudflareTraceHttps;
  const dnsProbe = opts.dnsProbeFn ?? probeGoogleMyAddrDns;

  const ports = db
    .prepare(`
      SELECT wan_id, wan_name, status, public_ip, public_ip_changed_at
      FROM router_wan_ports
      ORDER BY wan_id ASC
    `)
    .all() as Array<{
      wan_id: number;
      wan_name: string;
      status: string;
      public_ip: string | null;
      public_ip_changed_at: number | null;
    }>;

  if (ports.length === 0) return result;

  const sshCfg = getSshAccessConfig(db);
  const updatePort = db.prepare(`
    UPDATE router_wan_ports
    SET public_ip = @public_ip,
        public_ip_checked_at = @checked_at,
        public_ip_changed_at = @changed_at
    WHERE wan_id = @wan_id
  `);
  const insertAlert = hasTable(db, 'alerts')
    ? db.prepare(`
        INSERT INTO alerts (kind, mac, payload, created_at)
        VALUES ('wan_ip_changed', NULL, ?, ?)
      `)
    : null;

  const rotated: Array<{ wanId: number; wanName: string; previousIp: string; publicIp: string }> = [];

  // Phase 1: Probe all connected WANs concurrently before mutating DB so we can detect
  // VPN tunnel leaks (multiple WANs returning the same exit IP) and WAN failover leaks
  // (e.g. WAN2 or WAN3 failing over onto WAN1 and returning WAN1's public IP).
  const probedByWan = new Map<number, string | null>();
  await Promise.all(
    ports.map(async (port) => {
      const connected = port.status === 'wired' || port.status === 'connected';
      if (!connected) return;

      const endpoints = getWanProbeEndpoints(port.wan_id);
      if (!endpoints) return;

      let resolvedIp: string | null = null;
      try {
        resolvedIp = await httpsProbe(endpoints.httpsIp);
      } catch (err) {
        log.debug('wan-public-ip: HTTPS probe failed, trying DNS fallback', {
          wan: port.wan_name,
          err: String(err),
        });
      }

      if (!resolvedIp) {
        try {
          resolvedIp = await dnsProbe(endpoints.dnsIp);
        } catch (err) {
          log.debug('wan-public-ip: DNS fallback probe failed', {
            wan: port.wan_name,
            err: String(err),
          });
        }
      }

      probedByWan.set(port.wan_id, resolvedIp);
    }),
  );

  // Phase 2: Generalized N-WAN cross-WAN poisoning guard.
  // Physically separate ISP WANs cannot share a public IPv4 address.
  const portById = new Map(ports.map((p) => [p.wan_id, p]));
  const wansByCandidateIp = new Map<string, number[]>();
  for (const [wanId, ip] of probedByWan.entries()) {
    if (!ip) continue;
    const list = wansByCandidateIp.get(ip) ?? [];
    list.push(wanId);
    wansByCandidateIp.set(ip, list);
  }

  const rejectedWans = new Map<number, string>();

  // 2a: Multiple WANs returned the exact same IP in this probe pass
  for (const [ip, collidingIds] of wansByCandidateIp.entries()) {
    if (collidingIds.length < 2) continue;
    const existingOwners = collidingIds.filter((id) => portById.get(id)?.public_ip === ip);
    if (existingOwners.length === 1) {
      const ownerId = existingOwners[0]!;
      const ownerName = portById.get(ownerId)?.wan_name ?? `WAN${ownerId}`;
      for (const id of collidingIds) {
        if (id === ownerId) continue;
        const wName = portById.get(id)?.wan_name ?? `WAN${id}`;
        rejectedWans.set(id, `${wName} probe returned ${ownerName} public IP (failover or missing /32 route)`);
      }
    } else {
      const names = collidingIds.map((id) => portById.get(id)?.wan_name ?? `WAN${id}`).join(' and ');
      for (const id of collidingIds) {
        rejectedWans.set(id, `${names} returned identical public IP (VPN tunnel or failover active)`);
      }
    }
  }

  // 2b: A WAN probed an IP currently persisted on another WAN whose own probe was unavailable
  for (const [wanId, candIp] of probedByWan.entries()) {
    if (!candIp || rejectedWans.has(wanId)) continue;
    const selfPort = portById.get(wanId);
    if (selfPort?.public_ip === candIp) continue;
    const conflictingOther = ports.find(
      (other) =>
        other.wan_id !== wanId &&
        other.public_ip === candIp &&
        (!probedByWan.get(other.wan_id) || probedByWan.get(other.wan_id) === candIp),
    );
    if (conflictingOther) {
      const wName = selfPort?.wan_name ?? `WAN${wanId}`;
      rejectedWans.set(
        wanId,
        `${wName} probe returned ${conflictingOther.wan_name} persisted public IP while ${conflictingOther.wan_name} probe was unavailable`,
      );
    }
  }

  for (const port of ports) {
    const connected = port.status === 'wired' || port.status === 'connected';
    if (!connected) {
      updatePort.run({
        wan_id: port.wan_id,
        public_ip: null,
        checked_at: now,
        changed_at: port.public_ip_changed_at,
      });
      result.set(port.wan_id, null);
      continue;
    }

    if (!getWanProbeEndpoints(port.wan_id)) {
      result.set(port.wan_id, port.public_ip);
      continue;
    }

    const resolvedIp = probedByWan.get(port.wan_id) ?? null;
    const rejectReason = rejectedWans.get(port.wan_id);

    if (!resolvedIp || rejectReason) {
      if (rejectReason) {
        log.warn('wan-public-ip: rejected poisoned probe IP; preserving last known ISP IP', {
          wan: port.wan_name,
          candidateIp: resolvedIp,
          preservedIp: port.public_ip,
          reason: rejectReason,
        });
      }
      // Keep last known public_ip on transient probe blip or VPN/failover collision; only bump checked_at
      updatePort.run({
        wan_id: port.wan_id,
        public_ip: port.public_ip,
        checked_at: now,
        changed_at: port.public_ip_changed_at,
      });
      result.set(port.wan_id, port.public_ip);
      continue;
    }

    const changed = port.public_ip !== resolvedIp;
    const changedAt = changed ? now : (port.public_ip_changed_at ?? now);
    updatePort.run({
      wan_id: port.wan_id,
      public_ip: resolvedIp,
      checked_at: now,
      changed_at: changedAt,
    });
    result.set(port.wan_id, resolvedIp);

    if (port.public_ip && port.public_ip !== resolvedIp) {
      log.info('wan-public-ip: ISP public IP changed', {
        wan: port.wan_name,
        previousIp: port.public_ip,
        publicIp: resolvedIp,
      });
      rotated.push({
        wanId: port.wan_id,
        wanName: port.wan_name,
        previousIp: port.public_ip,
        publicIp: resolvedIp,
      });
    }
  }

  // Keep cross-WAN /32 hairpin static routes in sync so LAN clients can reach both
  // WAN1 and WAN2 subdomains reliably even when upstream ISP modems lack Hairpin NAT.
  if (typeof router.ensureWanHairpinStaticRoutes === 'function') {
    const previouslyManagedIps = readManagedHairpinIpsFromKv(db);
    const wanPublicIps: Record<number, string> = {};
    if (sshCfg.enabled) {
      for (const port of ports) {
        const connected = port.status === 'wired' || port.status === 'connected';
        if (!connected) continue;
        const ip = result.get(port.wan_id);
        if (ip && isValidPublicIpv4(ip)) {
          wanPublicIps[port.wan_id] = ip;
        }
      }
    }
    try {
      const hairpinRes = await router.ensureWanHairpinStaticRoutes({
        wanPublicIps,
        previouslyManagedIps,
      });
      if (hairpinRes.ok) {
        const nextIps = Object.values(hairpinRes.activeTargets);
        const prevSorted = [...new Set(previouslyManagedIps)].sort().join(',');
        const nextSorted = [...new Set(nextIps)].sort().join(',');
        if (prevSorted !== nextSorted) {
          writeManagedHairpinIpsToKv(db, nextIps);
        }
      }
    } catch (err) {
      log.warn('wan-public-ip: cross-WAN hairpin static route sync failed', String(err));
    }
  }

  // Sync Cloudflare DNS-Only A records immediately (no-ops if CF_* env vars are absent)
  const ddnsResult = await syncCloudflareWanDns(
    db,
    opts.ddnsConfig ?? loadCloudflareDdnsConfigFromEnv(),
    {
      now,
      force: opts.forceDdnsSync,
      fetchFn: opts.ddnsFetchFn,
      sshExecFn: opts.ddnsSshExecFn,
    },
  );

  for (const r of rotated) {
    const ddns = ddnsResult.updated.get(r.wanId);
    insertAlert?.run(
      JSON.stringify({
        wanId: r.wanId,
        wanName: r.wanName,
        previousIp: r.previousIp,
        publicIp: r.publicIp,
        ddnsFqdn: ddns?.fqdn ?? undefined,
        ddnsSynced: ddns ? ddns.ok : undefined,
        sshEnabled: sshCfg.enabled,
        sshPort: sshCfg.externalPort,
        sshUser: sshCfg.sshUser,
      }),
      now,
    );
  }

  return result;
}

/**
 * Lightweight user-space TCP stream relay (`0.0.0.0:2222 -> 127.0.0.1:22`).
 * Used only when Tenda W30E firmware rejects duplicate `porMappingtInternal: "22"`
 * across WAN1 + WAN2 rules targeting the same LAN server IP.
 * Because SSH is end-to-end encrypted and authenticated by `sshd` on `127.0.0.1:22`,
 * Key-Only enforcement (`PasswordAuthentication no`) remains 100% intact.
 */
export class SshLocalRelay {
  private server: net.Server | null = null;
  private activePort = 0;
  private sockets = new Set<net.Socket>();

  constructor(
    private readonly listenPort = FALLBACK_SSH_WAN2_INTERNAL_PORT,
    private readonly bindHost = '0.0.0.0',
    private readonly targetPort = DEFAULT_SSH_INTERNAL_PORT,
    private readonly targetHost = '127.0.0.1',
  ) {}

  isRunning(): boolean {
    return this.server !== null;
  }

  getPort(): number {
    return this.activePort;
  }

  async start(): Promise<number> {
    if (this.server) return this.activePort;

    const srv = net.createServer((client) => {
      client.setNoDelay(true);
      client.setTimeout(30 * 60 * 1000);
      this.sockets.add(client);

      const upstream = net.connect(this.targetPort, this.targetHost);
      upstream.setNoDelay(true);
      upstream.setTimeout(30 * 60 * 1000);
      this.sockets.add(upstream);

      client.pipe(upstream);
      upstream.pipe(client);

      const cleanup = () => {
        this.sockets.delete(client);
        this.sockets.delete(upstream);
        if (!client.destroyed) client.destroy();
        if (!upstream.destroyed) upstream.destroy();
      };

      client.on('error', cleanup);
      upstream.on('error', cleanup);
      client.on('timeout', cleanup);
      upstream.on('timeout', cleanup);
      client.on('close', cleanup);
      upstream.on('close', cleanup);
    });

    await new Promise<void>((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(this.listenPort, this.bindHost, () => {
        srv.removeListener('error', reject);
        resolve();
      });
    });

    srv.on('error', (err) => {
      log.warn('ssh-local-relay server error', String(err));
    });

    this.server = srv;
    const addr = srv.address();
    this.activePort = typeof addr === 'object' && addr ? addr.port : this.listenPort;
    log.info('ssh-local-relay started', {
      listen: `${this.bindHost}:${this.activePort}`,
      target: `${this.targetHost}:${this.targetPort}`,
    });
    return this.activePort;
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    this.activePort = 0;
    for (const s of this.sockets) {
      if (!s.destroyed) s.destroy();
    }
    this.sockets.clear();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
}

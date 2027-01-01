import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface UpstreamModemConfig {
  /** Optional explicit WAN ID hint; auto-matched by router_wan_ports.wan_gateway when present. */
  wanId?: number;
  host: string;
  username: string;
  password: string;
  type: 'huawei-hg633';
}

export interface MyWeLineMapping {
  serviceNumber: string;
  fbbId: string;
  wanId?: number | null;
  pppoeUsername?: string | null;
}

export interface MyWeAccountConfig {
  loginId: string;
  password: string;
  lines: MyWeLineMapping[];
}

export interface WanIspConfig {
  modems: UpstreamModemConfig[];
  myWe?: MyWeAccountConfig | null;
}

export function defaultWanIspConfigPath(): string {
  return path.join(os.homedir(), '.config', 'egphp-owner', 'tenda-wan-isp.json');
}

export function loadWanIspConfig(filePath = defaultWanIspConfigPath()): WanIspConfig {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<WanIspConfig>;
    const modems: UpstreamModemConfig[] = Array.isArray(parsed.modems)
      ? parsed.modems
          .filter((m): m is UpstreamModemConfig => Boolean(m && typeof m.host === 'string' && m.host.trim()))
          .map((m) => ({
            wanId: typeof m.wanId === 'number' && Number.isInteger(m.wanId) ? m.wanId : undefined,
            host: m.host.trim(),
            username: String(m.username ?? 'admin').trim(),
            password: String(m.password ?? ''),
            type: 'huawei-hg633',
          }))
      : [];
    const myWe =
      parsed.myWe && typeof parsed.myWe.loginId === 'string' && typeof parsed.myWe.password === 'string'
        ? {
            loginId: parsed.myWe.loginId.trim(),
            password: parsed.myWe.password,
            lines: Array.isArray(parsed.myWe.lines)
              ? parsed.myWe.lines
                  .filter((l) => l && typeof l.serviceNumber === 'string')
                  .map((l) => ({
                    serviceNumber: l.serviceNumber.trim(),
                    fbbId: String(l.fbbId ?? '').trim() || toFbbId(l.serviceNumber.trim()),
                    wanId: typeof l.wanId === 'number' && Number.isInteger(l.wanId) ? l.wanId : null,
                    pppoeUsername: typeof l.pppoeUsername === 'string' ? l.pppoeUsername.trim() : null,
                  }))
              : [],
          }
        : null;
    return { modems, myWe };
  } catch {
    return { modems: [], myWe: null };
  }
}

export function saveWanIspConfig(cfg: WanIspConfig, filePath = defaultWanIspConfigPath()): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmpPath, JSON.stringify(cfg, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
}

export function toFbbId(serviceNumber: string): string {
  const clean = serviceNumber.replace(/\D/g, '');
  if (!clean) return serviceNumber;
  return `FBB${clean.replace(/^0+/, '')}`;
}

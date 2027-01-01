'use client';

import Link from 'next/link';
import { useState } from 'react';
import useSWR from 'swr';
import { clsx } from 'clsx';
import {
  Activity,
  AlertTriangle,
  CalendarClock,
  Check,
  Copy,
  Database,
  Gauge,
  Globe,
  KeyRound,
  Link2,
  Loader2,
  Lock,
  Radio,
  RefreshCw,
  RotateCcw,
  Settings2,
  ShieldCheck,
  Terminal,
  Zap,
} from 'lucide-react';
import { fetcher } from '../lib/fetcher';
import { formatBps, formatDuration, timeAgo } from '../lib/format';
import { MAX_ROUTER_KBS, getWanVisual } from '../lib/control-format';

interface WanDslInfo {
  wan_id: number;
  modem_host: string;
  modem_model: string | null;
  pppoe_username: string | null;
  pppoe_ac_name: string | null;
  dsl_status: string | null;
  modulation: string | null;
  data_path: string | null;
  down_curr_kbps: number | null;
  up_curr_kbps: number | null;
  down_max_kbps: number | null;
  up_max_kbps: number | null;
  down_snr_db: number | null;
  up_snr_db: number | null;
  down_atten_db: number | null;
  up_atten_db: number | null;
  showtime_sec: number | null;
  upgrade_70m_verdict: 'unsupported' | 'marginal' | 'supported' | null;
  upgrade_70m_reason_ar: string | null;
  checked_at: number;
  last_error: string | null;
}

interface WanQuotaInfo {
  service_number: string;
  fbb_id: string;
  wan_id: number | null;
  provider: string;
  pppoe_username: string | null;
  plan_name: string | null;
  plan_speed_mbps: number | null;
  status: string | null;
  total_gb: number | null;
  used_gb: number | null;
  remaining_gb: number | null;
  estimated_remaining_gb: number | null;
  wan_delta_gb_since_sync: number;
  extra_gb: number | null;
  balance_egp: number | null;
  renewal_ts: number | null;
  remaining_days: number | null;
  synced_at: number;
  last_error: string | null;
}

interface QuotaDrainInfo {
  config: {
    enabled: boolean;
    triggerMaxDays: number;
    triggerMinGb: number;
    stopFloorGb: number;
    excludedMacs: string[];
    pausedUntilTs: number | null;
  };
  state: {
    active: boolean;
    targetWanId: number | null;
    targetWanName: string | null;
    targetServiceNumber: string | null;
    activatedAt: number | null;
    activatedRemainingGb: number | null;
    activatedRemainingDays: number | null;
    excludedIpsApplied: string[];
    drainRangesApplied: Array<{ name: string; startIp: string; endIp: string }>;
    snapshottedRulesCount: number;
    lastEvaluatedAt: number | null;
    lastActionReason: string | null;
    lastError: string | null;
  };
  excluded_devices: Array<{ mac: string; label: string; ip: string | null }>;
}

interface TempBoostInfo {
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
  revertWanPort: string;
  status: string;
}

interface WanIspOverviewResponse {
  ok: boolean;
  dsl_by_wan: Record<string, WanDslInfo>;
  quota_by_wan: Record<string, WanQuotaInfo>;
  all_quota_lines: WanQuotaInfo[];
  quota_drain?: QuotaDrainInfo;
  temp_boosts?: TempBoostInfo[];
}

interface NetworkControlSummaryResponse {
  ok: boolean;
  qos_policy: number;
  wan_route_policy: string;
  wan_ports: Array<{
    wan_id: number;
    wan_name: string;
    status: string;
    wan_type: string | null;
    wan_ip: string | null;
    wan_gateway: string | null;
    public_ip?: string | null;
    public_ip_checked_at?: number | null;
    public_ip_changed_at?: number | null;
    ddns_fqdn?: string | null;
    ddns_synced_ip?: string | null;
    ddns_synced_at?: number | null;
    ddns_last_error?: string | null;
    up_flux_bps: number;
    down_flux_bps: number;
    pinned_device_count: number;
    updated_at: number;
  }>;
  limited_devices_count: number;
  pinned_devices_count: number;
  reserved_devices_count?: number;
  auto_qos_policy: {
    enabled: boolean;
    auto_reserve?: boolean;
    download_limit_kbs: number;
    upload_limit_kbs: number;
    quarantined_count: number;
  };
  ssh_access?: {
    enabled: boolean;
    target_ip: string;
    external_port: number;
    ssh_user: string;
    wan1_active: boolean;
    wan2_active: boolean;
    wan2_internal_port: number | null;
    active_wans?: number[];
    wan_internal_ports?: Record<number, number>;
  };
}

function buildSshCommand(user: string, publicIp: string, port: number): string {
  const cleanUser = user.trim() || 'michaeltawfik';
  return port === 22 ? `ssh ${cleanUser}@${publicIp}` : `ssh -p ${port} ${cleanUser}@${publicIp}`;
}

export function WanQosOverview() {
  const { data, mutate } = useSWR<NetworkControlSummaryResponse>('/api/network-control', fetcher, {
    refreshInterval: 10000,
    keepPreviousData: true,
  });
  const { data: ispData, mutate: mutateIsp } = useSWR<WanIspOverviewResponse>('/api/wan-isp', fetcher, {
    refreshInterval: 30000,
    keepPreviousData: true,
  });

  const [refreshingDsl, setRefreshingDsl] = useState(false);
  const [syncingWe, setSyncingWe] = useState(false);
  const [weMessage, setWeMessage] = useState<string | null>(null);
  const [captchaChallenge, setCaptchaChallenge] = useState<{
    challengeId: string;
    captchaDataUri: string;
    expiresAt: number;
  } | null>(null);
  const [captchaCode, setCaptchaCode] = useState('');
  const [submittingCaptcha, setSubmittingCaptcha] = useState(false);
  const [mappingBusy, setMappingBusy] = useState<string | null>(null);
  const [drainBusy, setDrainBusy] = useState(false);
  const [editingDrain, setEditingDrain] = useState(false);
  const [drainDays, setDrainDays] = useState('4');
  const [drainMinGb, setDrainMinGb] = useState('200');
  const [drainFloorGb, setDrainFloorGb] = useState('30');

  const [editingGuard, setEditingGuard] = useState(false);
  const [guardEnabled, setGuardEnabled] = useState(true);
  const [guardAutoReserve, setGuardAutoReserve] = useState(true);
  const [guardDl, setGuardDl] = useState('256');
  const [guardUl, setGuardUl] = useState('64');
  const [saving, setSaving] = useState(false);

  const [editingSsh, setEditingSsh] = useState(false);
  const [sshEnabled, setSshEnabled] = useState(true);
  const [sshTargetIp, setSshTargetIp] = useState('192.168.0.7');
  const [sshPort, setSshPort] = useState('22222');
  const [sshUser, setSshUser] = useState('michaeltawfik');
  const [savingSsh, setSavingSsh] = useState(false);
  const [sshError, setSshError] = useState<string | null>(null);

  const [refreshingIps, setRefreshingIps] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  if (!data) return null;

  const wans = data.wan_ports ?? [];
  const autoGuard = data.auto_qos_policy ?? {
    enabled: true,
    auto_reserve: true,
    download_limit_kbs: 256,
    upload_limit_kbs: 64,
    quarantined_count: 0,
  };
  const autoReserveOn = autoGuard.auto_reserve !== false;

  const ssh = data.ssh_access ?? {
    enabled: false,
    target_ip: '192.168.0.7',
    external_port: 22222,
    ssh_user: 'michaeltawfik',
    wan1_active: false,
    wan2_active: false,
    wan2_internal_port: null,
  };

  const copyText = async (key: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      setTimeout(() => {
        setCopiedKey((prev) => (prev === key ? null : prev));
      }, 1800);
    } catch {
      // Clipboard API unavailable in non-secure context
    }
  };

  const refreshPublicIps = async () => {
    if (refreshingIps) return;
    setRefreshingIps(true);
    try {
      await fetch('/api/network-control', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'refresh_public_ips' }),
      });
      await mutate();
    } finally {
      setRefreshingIps(false);
    }
  };

  const refreshDslNow = async () => {
    if (refreshingDsl) return;
    setRefreshingDsl(true);
    try {
      await fetch('/api/wan-isp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'refresh_dsl' }),
      });
      await mutateIsp();
    } finally {
      setRefreshingDsl(false);
    }
  };

  const syncMyWeNow = async () => {
    if (syncingWe) return;
    setSyncingWe(true);
    setWeMessage(null);
    try {
      const resp = await fetch('/api/wan-isp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'sync_mywe' }),
      });
      const json = (await resp.json().catch(() => null)) as {
        ok?: boolean;
        status?: string;
        challengeId?: string;
        captchaDataUri?: string;
        expiresAt?: number;
        error?: string;
      } | null;
      if (json?.status === 'captcha_required' && json.challengeId) {
        setCaptchaChallenge({
          challengeId: json.challengeId,
          captchaDataUri: json.captchaDataUri || '',
          expiresAt: json.expiresAt || Date.now() + 180_000,
        });
        setCaptchaCode('');
        setWeMessage('بوابة My WE طلبت رمز التحقق (CAPTCHA) — اكتبه هنا لإتمام القراءة الرسمية للخطين.');
      } else if (json?.ok && json.status === 'synced') {
        setCaptchaChallenge(null);
        setWeMessage('تم تحديث كوتا وتاريخ تجديد خطوط WE بنجاح.');
      } else {
        setWeMessage(json?.error || 'تعذر مزامنة كوتا My WE حالياً.');
      }
      await mutateIsp();
    } finally {
      setSyncingWe(false);
    }
  };

  const submitMyWeCaptcha = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!captchaChallenge || !captchaCode.trim() || submittingCaptcha) return;
    setSubmittingCaptcha(true);
    setWeMessage(null);
    try {
      const resp = await fetch('/api/wan-isp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'verify_mywe_captcha',
          challengeId: captchaChallenge.challengeId,
          code: captchaCode.trim(),
        }),
      });
      const json = (await resp.json().catch(() => null)) as {
        ok?: boolean;
        status?: string;
        error?: string;
      } | null;
      if (json?.ok && json.status === 'synced') {
        setCaptchaChallenge(null);
        setCaptchaCode('');
        setWeMessage('تم تسجيل الدخول وتحديث كوتا خطّي WE بنجاح.');
      } else {
        setCaptchaChallenge(null);
        setWeMessage(json?.error || 'رمز التحقق غير صحيح أو منتهي — اضغط تحديث WE لرمز جديد.');
      }
      await mutateIsp();
    } finally {
      setSubmittingCaptcha(false);
    }
  };

  const assignWeLineToWan = async (serviceNumber: string, wanId: number) => {
    setMappingBusy(`${serviceNumber}-${wanId}`);
    try {
      await fetch('/api/wan-isp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'map_line', serviceNumber, wanId }),
      });
      await mutateIsp();
    } finally {
      setMappingBusy(null);
    }
  };

  const toggleQuotaDrain = async (enable: boolean) => {
    if (drainBusy) return;
    setDrainBusy(true);
    try {
      await fetch('/api/wan-isp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          enable
            ? { action: 'quota_drain_config', enabled: true, pausedUntilTs: null }
            : { action: 'quota_drain_restore', disable: true },
        ),
      });
      await Promise.all([mutateIsp(), mutate()]);
    } finally {
      setDrainBusy(false);
    }
  };

  const openDrainEditor = () => {
    const c = ispData?.quota_drain?.config;
    setDrainDays(String(c?.triggerMaxDays ?? 4));
    setDrainMinGb(String(c?.triggerMinGb ?? 200));
    setDrainFloorGb(String(c?.stopFloorGb ?? 30));
    setEditingDrain((v) => !v);
  };

  const saveDrainThresholds = async () => {
    if (drainBusy) return;
    setDrainBusy(true);
    try {
      await fetch('/api/wan-isp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'quota_drain_config',
          triggerMaxDays: Number(drainDays) || 4,
          triggerMinGb: Number(drainMinGb) || 200,
          stopFloorGb: Number(drainFloorGb) || 30,
        }),
      });
      await Promise.all([mutateIsp(), mutate()]);
      setEditingDrain(false);
    } finally {
      setDrainBusy(false);
    }
  };

  const openGuardEditor = () => {
    setGuardEnabled(autoGuard.enabled);
    setGuardAutoReserve(autoReserveOn);
    setGuardDl(String(autoGuard.download_limit_kbs));
    setGuardUl(String(autoGuard.upload_limit_kbs));
    setEditingSsh(false);
    setEditingGuard((v) => !v);
  };

  const openSshEditor = () => {
    setSshEnabled(ssh.enabled);
    setSshTargetIp(ssh.target_ip || '192.168.0.7');
    setSshPort(String(ssh.external_port || 22222));
    setSshUser(ssh.ssh_user || 'michaeltawfik');
    setSshError(null);
    setEditingGuard(false);
    setEditingSsh((v) => !v);
  };

  const saveGuard = async () => {
    if (saving) return;
    setSaving(true);
    try {
      const dl = Math.max(0, Math.min(MAX_ROUTER_KBS, Math.round(Number(guardDl) || 0)));
      const ul = Math.max(0, Math.min(MAX_ROUTER_KBS, Math.round(Number(guardUl) || 0)));
      await fetch('/api/network-control', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabled: guardEnabled,
          auto_reserve: guardAutoReserve,
          download_limit_kbs: dl,
          upload_limit_kbs: ul,
        }),
      });
      await mutate();
      setEditingGuard(false);
    } finally {
      setSaving(false);
    }
  };

  const saveSsh = async () => {
    if (savingSsh) return;
    setSavingSsh(true);
    setSshError(null);
    try {
      const portNum = Math.round(Number(sshPort) || 0);
      const resp = await fetch('/api/network-control', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ssh_access: {
            enabled: sshEnabled,
            target_ip: sshTargetIp.trim(),
            external_port: portNum,
            ssh_user: sshUser.trim(),
          },
        }),
      });
      const json = (await resp.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
      if (!resp.ok || !json?.ok) {
        setSshError(json?.error ?? 'تعذر حفظ إعدادات الـ SSH في الراوتر');
        return;
      }
      await mutate();
      setEditingSsh(false);
    } finally {
      setSavingSsh(false);
    }
  };

  const wanItems =
    wans.length > 0
      ? wans
      : [
          {
            wan_id: 1,
            wan_name: 'WAN1',
            status: 'wired',
            wan_type: null,
            wan_ip: null,
            wan_gateway: null,
            public_ip: null,
            public_ip_checked_at: null,
            public_ip_changed_at: null,
            up_flux_bps: 0,
            down_flux_bps: 0,
            pinned_device_count: 0,
            updated_at: 0,
          },
          {
            wan_id: 2,
            wan_name: 'WAN2',
            status: 'wired',
            wan_type: null,
            wan_ip: null,
            wan_gateway: null,
            public_ip: null,
            public_ip_checked_at: null,
            public_ip_changed_at: null,
            up_flux_bps: 0,
            down_flux_bps: 0,
            pinned_device_count: 0,
            updated_at: 0,
          },
        ];

  return (
    <div className="card p-3.5 sm:p-4 animate-fade-in space-y-3">
      <div
        className={clsx(
          'grid grid-cols-1 gap-2.5 sm:gap-3',
          wanItems.length >= 3 ? 'md:grid-cols-2 xl:grid-cols-4' : 'lg:grid-cols-3',
        )}
      >
        {/* Dynamic Multi-WAN Cards with Live Public IPs + Private DDNS + 1-Click SSH Copy */}
        {wanItems.map((w) => {
          const connected = w.status === 'wired' || w.status === 'connected';
          const visual = getWanVisual(w.wan_id);
          const filterKey = w.wan_name.toLowerCase();
          const publicIp = w.public_ip ?? null;
          const ddnsFqdn = w.ddns_fqdn ?? null;
          const ddnsSynced = Boolean(ddnsFqdn && publicIp && w.ddns_synced_ip === publicIp && !w.ddns_last_error);
          const sshHost = ddnsFqdn || publicIp;
          const sshActiveOnWan =
            ssh.enabled &&
            (Array.isArray(ssh.active_wans)
              ? ssh.active_wans.includes(w.wan_id)
              : w.wan_id === 1
                ? ssh.wan1_active
                : w.wan_id === 2
                  ? ssh.wan2_active
                  : false);
          const sshCmd = sshHost ? buildSshCommand(ssh.ssh_user, sshHost, ssh.external_port) : '';
          const dnsCopyId = `dns-${w.wan_id}`;
          const ipCopyId = `ip-${w.wan_id}`;
          const sshCopyId = `ssh-${w.wan_id}`;

          return (
            <div
              key={w.wan_name}
              className="rounded-xl p-3 border border-[var(--border)] bg-[var(--bg)]/35 hover:border-[var(--border-strong)] transition-[border-color,background-color] flex flex-col justify-between gap-2.5"
            >
              <div className="flex items-center justify-between gap-2 flex-wrap" dir="ltr">
                <Link
                  href={`/devices?filter=${encodeURIComponent(filterKey)}`}
                  className="inline-flex items-center gap-2 text-xs font-semibold hover:opacity-85 transition-opacity"
                  style={{ color: visual.color }}
                >
                  <span
                    className="w-2 h-2 rounded-full shrink-0"
                    style={{ background: connected ? 'var(--mint)' : 'var(--coral)' }}
                  />
                  <Globe size={13} />
                  <span>{w.wan_name}</span>
                  <span className="font-mono text-[11px] font-normal tabular-nums" style={{ color: 'var(--text-3)' }}>
                    {w.wan_ip || w.status}
                  </span>
                </Link>

                <div className="inline-flex items-center gap-1.5">
                  {sshActiveOnWan && (
                    <span
                      className="font-mono text-[11px] tabular-nums px-1.5 py-0.5 rounded bg-[var(--bg-elevated)]"
                      style={{ color: 'var(--mint)', boxShadow: 'inset 0 0 0 1px rgba(63,178,127,0.28)' }}
                      title={`TCP :${ssh.external_port} -> ${ssh.target_ip}:22 (Key-Only)`}
                    >
                      SSH :{ssh.external_port}
                    </span>
                  )}
                  <Link
                    href={`/devices?filter=${encodeURIComponent(filterKey)}`}
                    className={clsx(
                      'chip !py-0.5 !px-2 !text-[10px] tabular-nums hover:opacity-90 transition-opacity',
                      visual.chip,
                    )}
                  >
                    {w.pinned_device_count} pinned
                  </Link>
                </div>
              </div>

              {/* Real ISP Public IP + Private DNS-Only DDNS + 1-Click Copy Actions */}
              <div
                className="rounded-lg px-2.5 py-2 bg-[var(--bg-elevated)]/55 flex flex-col gap-1.5"
                dir="ltr"
              >
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="flex flex-col min-w-0">
                    <span className="text-[11px] font-medium" style={{ color: 'var(--text-3)' }}>
                      Public IP {ssh.enabled ? `· Port ${ssh.external_port}` : ''}
                    </span>
                    {publicIp ? (
                      <span
                        className="font-mono text-sm sm:text-[15px] font-semibold tabular-nums tracking-tight truncate"
                        style={{ color: 'var(--text)' }}
                      >
                        {publicIp}
                      </span>
                    ) : (
                      <span className="text-xs" style={{ color: 'var(--text-3)' }}>
                        {connected ? 'Checking public IP...' : 'Offline'}
                      </span>
                    )}
                  </div>

                  <div className="inline-flex items-center gap-1 shrink-0">
                    {ddnsFqdn && (
                      <button
                        type="button"
                        onClick={() => copyText(dnsCopyId, ddnsFqdn)}
                        className="btn-ghost !px-2 !py-1 !text-[11px] inline-flex items-center gap-1 font-mono tabular-nums"
                        title={`Copy hostname: ${ddnsFqdn}`}
                      >
                        {copiedKey === dnsCopyId ? <Check size={12} style={{ color: 'var(--mint)' }} /> : <Copy size={12} />}
                        <span>{copiedKey === dnsCopyId ? 'Copied' : 'DNS'}</span>
                      </button>
                    )}
                    {publicIp && (
                      <button
                        type="button"
                        onClick={() => copyText(ipCopyId, publicIp)}
                        className="btn-ghost !px-2 !py-1 !text-[11px] inline-flex items-center gap-1 font-mono tabular-nums"
                        title={`Copy ${publicIp}`}
                      >
                        {copiedKey === ipCopyId ? <Check size={12} style={{ color: 'var(--mint)' }} /> : <Copy size={12} />}
                        <span>{copiedKey === ipCopyId ? 'Copied' : 'IP'}</span>
                      </button>
                    )}
                    {sshHost && (
                      <button
                        type="button"
                        onClick={() => copyText(sshCopyId, sshCmd)}
                        className="btn-ghost !px-2 !py-1 !text-[11px] inline-flex items-center gap-1 font-mono tabular-nums"
                        title={`Copy: ${sshCmd}`}
                      >
                        {copiedKey === sshCopyId ? (
                          <Check size={12} style={{ color: 'var(--mint)' }} />
                        ) : (
                          <Terminal size={12} />
                        )}
                        <span>{copiedKey === sshCopyId ? 'Copied' : 'SSH'}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={refreshPublicIps}
                      disabled={refreshingIps}
                      className="btn-ghost !p-1.5 !text-[11px] inline-flex items-center justify-center"
                      title="تحديث الـ Public IP و Cloudflare DDNS الآن"
                    >
                      <RefreshCw size={12} className={clsx(refreshingIps && 'animate-spin')} />
                    </button>
                  </div>
                </div>

                {ddnsFqdn && (
                  <div className="flex items-center justify-between gap-2 pt-1 border-t border-[var(--border)]/60 text-[11px] font-mono min-w-0">
                    <span className="truncate font-medium" style={{ color: 'var(--ice)' }} title={ddnsFqdn}>
                      {ddnsFqdn}
                    </span>
                    <span
                      className="shrink-0 inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded bg-[var(--bg)]/70"
                      style={{ color: ddnsSynced ? 'var(--mint)' : w.ddns_last_error ? 'var(--coral)' : 'var(--sun)' }}
                      title={
                        w.ddns_last_error
                          ? w.ddns_last_error
                          : ddnsSynced
                            ? 'Fixed DDNS hostname (pinned permanently) · Cloudflare DNS-Only A record auto-updates IP (TTL 60s, no SSL CT log)'
                            : 'Syncing Cloudflare DNS...'
                      }
                    >
                      <span
                        className="w-1.5 h-1.5 rounded-full"
                        style={{ background: ddnsSynced ? 'var(--mint)' : w.ddns_last_error ? 'var(--coral)' : 'var(--sun)' }}
                      />
                      {ddnsSynced ? 'Fixed · CF Direct' : w.ddns_last_error ? 'CF Retry' : 'Syncing'}
                    </span>
                  </div>
                )}
              </div>

              <div className="flex items-center justify-between gap-2 text-xs font-mono tabular-nums" dir="ltr">
                <span style={{ color: 'var(--ice)' }}>↓ {formatBps(w.down_flux_bps)}</span>
                {w.public_ip_checked_at ? (
                  <span className="text-[11px] font-sans" style={{ color: 'var(--text-3)' }}>
                    {timeAgo(w.public_ip_checked_at)}
                  </span>
                ) : null}
                <span style={{ color: 'var(--peach)' }}>↑ {formatBps(w.up_flux_bps)}</span>
              </div>

              {/* Upstream Huawei HG633 VDSL Physical Line Telemetry + 70M Feasibility */}
              {(() => {
                const dsl = ispData?.dsl_by_wan?.[String(w.wan_id)] ?? null;
                const quota = ispData?.quota_by_wan?.[String(w.wan_id)] ?? null;
                const remGb = quota?.estimated_remaining_gb ?? quota?.remaining_gb ?? null;
                const totGb = quota?.total_gb ?? null;
                const pct =
                  remGb !== null && totGb !== null && totGb > 0
                    ? Math.max(0, Math.min(100, Math.round((remGb / totGb) * 100)))
                    : null;
                const renewalLabel = quota?.renewal_ts
                  ? new Date(quota.renewal_ts).toLocaleDateString('ar-EG', { day: 'numeric', month: 'short' })
                  : null;
                return (
                  <div className="space-y-2 pt-1.5 border-t border-[var(--border)]/60">
                    {quota && remGb !== null ? (
                      <div className="rounded-lg px-2.5 py-2 bg-[var(--bg-elevated)]/45 space-y-1.5" dir="rtl">
                        <div className="flex items-center justify-between gap-2 flex-wrap">
                          <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold" style={{ color: 'var(--text)' }}>
                            <Database size={12} style={{ color: 'var(--lavender)' }} />
                            <span>كوتا WE</span>
                            <bdi dir="ltr" className="font-mono text-[10px] font-normal" style={{ color: 'var(--text-3)' }}>
                              {quota.service_number}
                            </bdi>
                          </span>
                          {quota.remaining_days !== null && (
                            <span
                              className="inline-flex items-center gap-1 text-[11px] font-semibold px-1.5 py-0.5 rounded bg-[var(--bg)]/70 tabular-nums"
                              style={{ color: quota.remaining_days <= 3 ? 'var(--sun)' : 'var(--ice)' }}
                            >
                              <CalendarClock size={11} />
                              <span>
                                باقي {quota.remaining_days} يوم{renewalLabel ? ` · ${renewalLabel}` : ''}
                              </span>
                            </span>
                          )}
                        </div>
                        <div className="flex items-baseline justify-between gap-2 text-xs flex-wrap">
                          <span className="font-semibold tabular-nums" style={{ color: pct !== null && pct <= 15 ? 'var(--coral)' : 'var(--mint)' }}>
                            متبقي <bdi dir="ltr" className="font-mono">{remGb.toFixed(1)} GB</bdi>
                            {totGb !== null ? (
                              <span className="font-normal text-[11px]" style={{ color: 'var(--text-3)' }}>
                                {' '}من <bdi dir="ltr" className="font-mono">{totGb.toFixed(0)} GB</bdi>
                              </span>
                            ) : null}
                            {quota.extra_gb !== null && quota.extra_gb > 0 ? (
                              <span className="font-normal text-[10px]" style={{ color: 'var(--ice)' }}>
                                {' '}(منها <bdi dir="ltr" className="font-mono">+{quota.extra_gb.toFixed(0)}G</bdi> إضافي)
                              </span>
                            ) : null}
                          </span>
                          {quota.balance_egp !== null && quota.balance_egp > 0 && (
                            <span className="text-[11px] tabular-nums" style={{ color: 'var(--text-3)' }}>
                              رصيد <bdi dir="ltr" className="font-mono">{quota.balance_egp.toFixed(1)} ج</bdi>
                            </span>
                          )}
                        </div>
                        {quota.plan_name && (
                          <div className="flex items-center justify-between gap-2 text-[10px]" style={{ color: 'var(--text-3)' }}>
                            <span className="truncate" dir="ltr">{quota.plan_name}</span>
                            {quota.synced_at > 0 && <span className="shrink-0">تحديث {timeAgo(quota.synced_at)}</span>}
                          </div>
                        )}
                        {pct !== null && (
                          <div className="h-1.5 w-full rounded-full overflow-hidden bg-[var(--bg)]/80">
                            <div
                              className="h-full rounded-full transition-all"
                              style={{
                                width: `${pct}%`,
                                background: pct <= 15 ? 'var(--coral)' : pct <= 35 ? 'var(--sun)' : 'var(--mint)',
                              }}
                            />
                          </div>
                        )}
                      </div>
                    ) : null}

                    {dsl && dsl.down_curr_kbps !== null ? (
                      <div className="rounded-lg px-2.5 py-2 bg-[var(--bg-elevated)]/45 space-y-1.5" dir="rtl">
                        <div className="flex items-center justify-between gap-2 flex-wrap">
                          <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold" style={{ color: 'var(--text)' }}>
                            <Radio size={12} style={{ color: dsl.dsl_status === 'Up' ? 'var(--mint)' : 'var(--coral)' }} />
                            <span>خط VDSL</span>
                            <bdi dir="ltr" className="font-mono text-[10px] font-normal" style={{ color: 'var(--text-3)' }}>
                              {dsl.modem_host}
                            </bdi>
                          </span>
                          {dsl.pppoe_username && (
                            <span className="font-mono text-[10px] tabular-nums" style={{ color: 'var(--text-3)' }} dir="ltr">
                              ID {dsl.pppoe_username}
                            </span>
                          )}
                        </div>
                        <div className="grid grid-cols-2 gap-1.5 text-[11px] font-mono tabular-nums" dir="ltr">
                          <div className="rounded px-2 py-1 bg-[var(--bg)]/55">
                            <span style={{ color: 'var(--text-3)' }}>Sync </span>
                            <span className="font-semibold" style={{ color: 'var(--text)' }}>
                              {(dsl.down_curr_kbps / 1000).toFixed(1)}
                            </span>
                            <span style={{ color: 'var(--text-3)' }}>
                              /{dsl.up_curr_kbps ? (dsl.up_curr_kbps / 1000).toFixed(1) : '?'}M
                            </span>
                          </div>
                          <div className="rounded px-2 py-1 bg-[var(--bg)]/55">
                            <span style={{ color: 'var(--text-3)' }}>Max </span>
                            <span
                              className="font-semibold"
                              style={{
                                color:
                                  dsl.down_max_kbps && dsl.down_max_kbps >= 70000
                                    ? 'var(--mint)'
                                    : dsl.down_max_kbps && dsl.down_max_kbps >= 55000
                                      ? 'var(--sun)'
                                      : 'var(--coral)',
                              }}
                            >
                              {dsl.down_max_kbps ? (dsl.down_max_kbps / 1000).toFixed(1) : '?'}
                            </span>
                            <span style={{ color: 'var(--text-3)' }}>
                              /{dsl.up_max_kbps ? (dsl.up_max_kbps / 1000).toFixed(1) : '?'}M
                            </span>
                          </div>
                          <div className="rounded px-2 py-1 bg-[var(--bg)]/55">
                            <span style={{ color: 'var(--text-3)' }}>SNR </span>
                            <span
                              className="font-semibold"
                              style={{ color: dsl.down_snr_db !== null && dsl.down_snr_db < 7.5 ? 'var(--sun)' : 'var(--mint)' }}
                            >
                              {dsl.down_snr_db !== null ? `${dsl.down_snr_db.toFixed(1)} dB` : '—'}
                            </span>
                          </div>
                          <div className="rounded px-2 py-1 bg-[var(--bg)]/55">
                            <span style={{ color: 'var(--text-3)' }}>Atten </span>
                            <span className="font-semibold" style={{ color: 'var(--text-2)' }}>
                              {dsl.down_atten_db !== null ? `${dsl.down_atten_db.toFixed(1)} dB` : '—'}
                            </span>
                          </div>
                        </div>
                        {dsl.upgrade_70m_reason_ar && (
                          <div
                            className="text-[11px] leading-relaxed rounded px-2 py-1 flex items-start gap-1.5"
                            style={{
                              background:
                                dsl.upgrade_70m_verdict === 'supported'
                                  ? 'rgba(63,178,127,0.12)'
                                  : dsl.upgrade_70m_verdict === 'marginal'
                                    ? 'rgba(245,185,66,0.12)'
                                    : 'rgba(242,107,107,0.12)',
                              color:
                                dsl.upgrade_70m_verdict === 'supported'
                                  ? 'var(--mint)'
                                  : dsl.upgrade_70m_verdict === 'marginal'
                                    ? 'var(--sun)'
                                    : 'var(--coral)',
                            }}
                          >
                            {dsl.upgrade_70m_verdict === 'supported' ? (
                              <Activity size={12} className="shrink-0 mt-0.5" />
                            ) : (
                              <AlertTriangle size={12} className="shrink-0 mt-0.5" />
                            )}
                            <span>{dsl.upgrade_70m_reason_ar}</span>
                          </div>
                        )}
                        {dsl.showtime_sec !== null && (
                          <div className="flex items-center justify-between text-[10px]" style={{ color: 'var(--text-3)' }}>
                            <span>ثبات الخط: <bdi dir="ltr" className="font-mono">{formatDuration(dsl.showtime_sec)}</bdi></span>
                            <span>آخر فحص: {timeAgo(dsl.checked_at)}</span>
                          </div>
                        )}
                      </div>
                    ) : null}
                  </div>
                );
              })()}
            </div>
          );
        })}

        {/* QoS Summary + External SSH Access + Auto-SD & Auto-Reservation Guard */}
        <div
          className="rounded-xl p-3 border border-[var(--border)] bg-[var(--bg)]/35 flex flex-col justify-between gap-2.5"
          dir="rtl"
        >
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-2.5 flex-wrap">
              <Link
                href="/devices?filter=limited"
                className="inline-flex items-center gap-1.5 text-xs font-semibold hover:underline"
                style={{ color: 'var(--peach)' }}
              >
                <Gauge size={13} />
                <span className="tabular-nums">{data.limited_devices_count} محددة السرعة</span>
              </Link>
              {typeof data.reserved_devices_count === 'number' && data.reserved_devices_count > 0 && (
                <Link
                  href="/devices?filter=reserved"
                  className="inline-flex items-center gap-1 text-xs font-medium hover:underline"
                  style={{ color: 'var(--mint)' }}
                >
                  <Lock size={11} />
                  <span className="tabular-nums">{data.reserved_devices_count} مثبّت</span>
                </Link>
              )}
            </div>

            <div className="inline-flex items-center gap-1">
              <button
                type="button"
                onClick={openSshEditor}
                className={clsx(
                  'btn-ghost !px-2 !py-0.5 !text-[11px] inline-flex items-center gap-1',
                  editingSsh && 'border-[var(--border-strong)]',
                )}
              >
                <KeyRound size={11} />
                <span>SSH خارجي</span>
              </button>
              <button
                type="button"
                onClick={openGuardEditor}
                className={clsx(
                  'btn-ghost !px-2 !py-0.5 !text-[11px] inline-flex items-center gap-1',
                  editingGuard && 'border-[var(--border-strong)]',
                )}
              >
                <Settings2 size={11} />
                <span>التلقائي</span>
              </button>
            </div>
          </div>

          {/* SSH Port Mapping Status Row */}
          <div className="flex items-center justify-between gap-2 flex-wrap text-xs">
            <div
              className="inline-flex items-center gap-1.5 flex-wrap"
              style={{ color: ssh.enabled ? 'var(--mint)' : 'var(--text-3)' }}
            >
              <KeyRound size={13} className="shrink-0" />
              <span>دخول الماك خارجياً:</span>
              {ssh.enabled ? (
                <bdi dir="ltr" className="font-mono tabular-nums font-semibold">
                  :{ssh.external_port} → {ssh.target_ip}:22 (Key-Only)
                </bdi>
              ) : (
                <span>متوقف</span>
              )}
            </div>
          </div>

          {/* Auto-Guard Status Row */}
          <div className="flex items-center justify-between gap-2 flex-wrap text-xs">
            <div
              className="inline-flex items-center gap-1.5 flex-wrap"
              style={{ color: autoGuard.enabled || autoReserveOn ? 'var(--mint)' : 'var(--text-3)' }}
            >
              <ShieldCheck size={13} className="shrink-0" />
              <span>الجديد تلقائياً:</span>
              {autoReserveOn && (
                <span className="chip chip-mint !py-0 !px-1.5 !text-[10px]">
                  <Lock size={9} /> تثبيت IP
                </span>
              )}
              {autoGuard.enabled && (
                <bdi dir="ltr" className="font-mono tabular-nums font-semibold">
                  SD ↓ {autoGuard.download_limit_kbs} / ↑ {autoGuard.upload_limit_kbs} KB/s
                </bdi>
              )}
              {!autoGuard.enabled && !autoReserveOn && <span>متوقف</span>}
            </div>

            {autoGuard.quarantined_count > 0 && (
              <Link
                href="/devices?filter=quarantined"
                className="chip chip-sun !py-0.5 !px-2 !text-[10px] tabular-nums"
              >
                {autoGuard.quarantined_count} بانتظار المراجعة
              </Link>
            )}
          </div>

          {/* WE Quota & Upstream Huawei HG633 VDSL Sync Controls */}
          <div className="flex items-center justify-between gap-2 flex-wrap pt-1.5 border-t border-[var(--border)]/60">
            <span className="text-[11px]" style={{ color: 'var(--text-3)' }}>
              خطوط WE والمودمات:
            </span>
            <div className="inline-flex items-center gap-1.5">
              <button
                type="button"
                onClick={refreshDslNow}
                disabled={refreshingDsl}
                className="btn-ghost !px-2 !py-0.5 !text-[11px] inline-flex items-center gap-1"
              >
                <RefreshCw size={11} className={clsx(refreshingDsl && 'animate-spin')} />
                <span>فحص DSL</span>
              </button>
              <button
                type="button"
                onClick={syncMyWeNow}
                disabled={syncingWe}
                className="btn-ghost !px-2 !py-0.5 !text-[11px] inline-flex items-center gap-1"
                style={{ color: 'var(--lavender)' }}
              >
                {syncingWe ? <Loader2 size={11} className="animate-spin" /> : <Database size={11} />}
                <span>تحديث كوتا WE</span>
              </button>
            </div>
          </div>

          {/* Automatic Surplus-Quota Drain Routing Status */}
          {ispData?.quota_drain && (
            <div className="pt-1.5 border-t border-[var(--border)]/60 space-y-1.5 text-xs">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <span
                  className="inline-flex items-center gap-1.5 font-semibold"
                  style={{
                    color: ispData.quota_drain.state.active
                      ? 'var(--sun)'
                      : ispData.quota_drain.config.enabled
                        ? 'var(--mint)'
                        : 'var(--text-3)',
                  }}
                >
                  <Zap size={12} className="shrink-0" />
                  <span>
                    {ispData.quota_drain.state.active
                      ? `تصفية كوتا ${ispData.quota_drain.state.targetWanName} نشطة`
                      : ispData.quota_drain.config.enabled
                        ? 'التحويل التلقائي للكوتا: مفعل'
                        : 'التحويل التلقائي للكوتا: متوقف'}
                  </span>
                </span>
                <div className="inline-flex items-center gap-1">
                  <button
                    type="button"
                    onClick={openDrainEditor}
                    className="btn-ghost !px-2 !py-0.5 !text-[10px]"
                  >
                    الشروط
                  </button>
                  <button
                    type="button"
                    disabled={drainBusy}
                    onClick={() => toggleQuotaDrain(!ispData.quota_drain!.config.enabled)}
                    className="btn-ghost !px-2 !py-0.5 !text-[10px] inline-flex items-center gap-1"
                    style={{
                      color: ispData.quota_drain.state.active
                        ? 'var(--coral)'
                        : ispData.quota_drain.config.enabled
                          ? 'var(--text-2)'
                          : 'var(--mint)',
                    }}
                  >
                    {drainBusy ? (
                      <Loader2 size={10} className="animate-spin" />
                    ) : ispData.quota_drain.state.active ? (
                      <RotateCcw size={10} />
                    ) : (
                      <Zap size={10} />
                    )}
                    <span>
                      {ispData.quota_drain.state.active
                        ? 'استرجاع الطبيعي'
                        : ispData.quota_drain.config.enabled
                          ? 'إيقاف'
                          : 'تفعيل'}
                    </span>
                  </button>
                </div>
              </div>

              <div className="text-[11px] leading-relaxed" style={{ color: 'var(--text-3)' }}>
                الشرط: ≤ <bdi dir="ltr" className="font-mono">{ispData.quota_drain.config.triggerMaxDays}</bdi> أيام و ≥{' '}
                <bdi dir="ltr" className="font-mono">{ispData.quota_drain.config.triggerMinGb} GB</bdi> · أمان الإيقاف{' '}
                <bdi dir="ltr" className="font-mono">{ispData.quota_drain.config.stopFloorGb} GB</bdi> أو عند التجديد.
              </div>

              {ispData.quota_drain.state.active && (
                <div
                  className="rounded-lg px-2.5 py-1.5 text-[11px] leading-relaxed"
                  style={{ background: 'rgba(245,185,66,0.12)', color: 'var(--sun)' }}
                >
                  كل أجهزة البيت محوّلة مؤقتاً على{' '}
                  <bdi dir="ltr" className="font-mono font-semibold">{ispData.quota_drain.state.targetWanName}</bdi>{' '}
                  لعدم ضياع الكوتا — ويفضل على الخطين (الدمج):{' '}
                  {ispData.quota_drain.excluded_devices.map((d, idx) => (
                    <span key={d.mac}>
                      {idx > 0 ? ' · ' : ''}
                      <bdi dir="ltr" className="font-mono">{d.label}</bdi>
                    </span>
                  ))}
                  .
                </div>
              )}

              {Array.isArray(ispData.temp_boosts) && ispData.temp_boosts.length > 0 && (
                <div
                  className="rounded-lg px-2.5 py-1.5 text-[11px] leading-relaxed space-y-1"
                  style={{ background: 'rgba(116,185,255,0.12)', color: 'var(--ice)' }}
                >
                  <div className="font-semibold">فتح سرعة ودمج مؤقت نشط:</div>
                  {ispData.temp_boosts.map((b) => {
                    const remHrs = Math.max(0, Math.round((b.expiresAt - Date.now()) / 3600_000));
                    const endStr = new Date(b.expiresAt).toLocaleString('ar-EG', {
                      day: 'numeric',
                      month: 'short',
                      hour: '2-digit',
                      minute: '2-digit',
                    });
                    return (
                      <div key={b.id} className="flex items-center justify-between gap-2 flex-wrap">
                        <span>
                          <bdi dir="ltr" className="font-mono font-semibold">{b.label}</bdi>{' '}
                          (<bdi dir="ltr" className="font-mono">{b.ip}</bdi>)
                          {b.boostDualWan ? ' · الخطين + سرعة مفتوحة' : ' · سرعة مفتوحة'}
                        </span>
                        <span className="text-[10px] opacity-90">
                          يرجع <bdi dir="ltr" className="font-mono">{b.revertDownKbs}/{b.revertUpKbs}</bdi> +{' '}
                          <bdi dir="ltr" className="font-mono">{b.revertWanPort}</bdi> بعد {remHrs}س ({endStr})
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}

              {editingDrain && (
                <div className="flex items-center gap-2 flex-wrap pt-1" dir="ltr">
                  <label className="inline-flex items-center gap-1 text-[11px]">
                    <span style={{ color: 'var(--text-3)' }}>Days≤</span>
                    <input
                      type="number"
                      min={1}
                      max={15}
                      value={drainDays}
                      onChange={(e) => setDrainDays(e.target.value)}
                      className="input-aurora !py-0.5 !px-2 w-14 font-mono text-xs"
                    />
                  </label>
                  <label className="inline-flex items-center gap-1 text-[11px]">
                    <span style={{ color: 'var(--text-3)' }}>Min GB≥</span>
                    <input
                      type="number"
                      min={20}
                      max={2000}
                      value={drainMinGb}
                      onChange={(e) => setDrainMinGb(e.target.value)}
                      className="input-aurora !py-0.5 !px-2 w-16 font-mono text-xs"
                    />
                  </label>
                  <label className="inline-flex items-center gap-1 text-[11px]">
                    <span style={{ color: 'var(--text-3)' }}>Stop GB≤</span>
                    <input
                      type="number"
                      min={0}
                      max={500}
                      value={drainFloorGb}
                      onChange={(e) => setDrainFloorGb(e.target.value)}
                      className="input-aurora !py-0.5 !px-2 w-14 font-mono text-xs"
                    />
                  </label>
                  <button
                    type="button"
                    disabled={drainBusy}
                    onClick={saveDrainThresholds}
                    className="btn-primary !py-0.5 !px-2.5 text-[11px]"
                  >
                    حفظ
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* My WE Human-in-the-Loop CAPTCHA Prompt & Unmapped Lines Mapper */}
      {(captchaChallenge || weMessage || (ispData?.all_quota_lines ?? []).some((l) => l.wan_id === null && l.synced_at > 0)) && (
        <div
          className="rounded-xl p-3.5 border border-[var(--border)] bg-[var(--bg-elevated)]/40 flex flex-col gap-3"
          dir="rtl"
        >
          {weMessage && (
            <div className="text-xs font-medium" style={{ color: 'var(--text)' }}>
              {weMessage}
            </div>
          )}

          {captchaChallenge && (
            <form onSubmit={submitMyWeCaptcha} className="flex items-center gap-3 flex-wrap">
              {captchaChallenge.captchaDataUri ? (
                <img
                  src={captchaChallenge.captchaDataUri}
                  alt="My WE verification code"
                  className="h-11 rounded-lg border border-[var(--border)] bg-white px-1 object-contain"
                />
              ) : null}
              <input
                type="text"
                value={captchaCode}
                onChange={(e) => setCaptchaCode(e.target.value)}
                placeholder="اكتب رمز الصورة..."
                dir="ltr"
                className="input-aurora !py-1.5 !px-3 w-40 font-mono text-sm"
                autoComplete="off"
              />
              <button
                type="submit"
                disabled={submittingCaptcha || !captchaCode.trim()}
                className="btn-primary !py-1.5 !px-3 text-xs inline-flex items-center gap-1.5"
              >
                {submittingCaptcha ? <Loader2 size={12} className="animate-spin" /> : <Check size={12} />}
                <span>تأكيد وسحب الكوتا</span>
              </button>
              <button
                type="button"
                onClick={() => setCaptchaChallenge(null)}
                className="btn-ghost !py-1.5 !px-2.5 text-xs"
              >
                إلغاء
              </button>
            </form>
          )}

          {(ispData?.all_quota_lines ?? [])
            .filter((l) => l.wan_id === null && l.synced_at > 0)
            .map((line) => (
              <div
                key={line.service_number}
                className="flex items-center justify-between gap-2 flex-wrap rounded-lg px-2.5 py-2 bg-[var(--bg)]/50 text-xs"
              >
                <div className="inline-flex items-center gap-2 flex-wrap">
                  <Link2 size={13} style={{ color: 'var(--lavender)' }} />
                  <span>
                    خط WE <bdi dir="ltr" className="font-mono font-semibold">{line.service_number}</bdi>
                  </span>
                  {line.remaining_gb !== null && line.total_gb !== null && (
                    <span style={{ color: 'var(--mint)' }}>
                      متبقي <bdi dir="ltr" className="font-mono">{line.remaining_gb.toFixed(1)} / {line.total_gb.toFixed(0)} GB</bdi>
                    </span>
                  )}
                  {line.remaining_days !== null && (
                    <span style={{ color: 'var(--ice)' }}>· باقي {line.remaining_days} يوم</span>
                  )}
                </div>
                <div className="inline-flex items-center gap-1.5">
                  <span className="text-[11px]" style={{ color: 'var(--text-3)' }}>اربطه بـ:</span>
                  {wanItems.map((w) => (
                    <button
                      key={w.wan_id}
                      type="button"
                      disabled={mappingBusy !== null}
                      onClick={() => assignWeLineToWan(line.service_number, w.wan_id)}
                      className="btn-ghost !px-2 !py-0.5 !text-[11px] font-mono"
                    >
                      {w.wan_name}
                    </button>
                  ))}
                </div>
              </div>
            ))}
        </div>
      )}

      {/* Inline External SSH Port-Forwarding Drawer */}
      {editingSsh && (
        <div
          className="rounded-xl p-3.5 border border-[var(--border)] bg-[var(--bg-elevated)]/40 flex flex-col gap-3"
          dir="rtl"
        >
          <div className="flex items-start justify-between gap-3 flex-wrap">
            <label className="inline-flex items-center gap-2 text-xs cursor-pointer select-none">
              <input
                type="checkbox"
                checked={sshEnabled}
                onChange={(e) => setSshEnabled(e.target.checked)}
                className="accent-[var(--mint)] w-4 h-4"
              />
              <span className="font-medium" style={{ color: 'var(--text)' }}>
                فتح بورت <bdi dir="ltr">SSH (TCP)</bdi> فقط للماك عبر{' '}
                <bdi dir="ltr">{wanItems.map((w) => w.wan_name).join(' + ')}</bdi> مع إبقاء <bdi dir="ltr">DMZ</bdi> مغلقاً ومفتاح{' '}
                <bdi dir="ltr">SSH Key-Only</bdi> فقط
              </span>
            </label>
          </div>

          <div className="flex items-center gap-2.5 flex-wrap justify-end" dir="ltr">
            <label className="inline-flex items-center gap-1.5 text-xs">
              <span style={{ color: 'var(--text-2)' }}>Mac IP:</span>
              <input
                type="text"
                value={sshTargetIp}
                onChange={(e) => setSshTargetIp(e.target.value)}
                className="input-aurora !py-1 !px-2.5 w-32 font-mono tabular-nums text-xs"
              />
            </label>

            <label className="inline-flex items-center gap-1.5 text-xs">
              <span style={{ color: 'var(--mint)' }}>External Port:</span>
              <input
                type="number"
                min={22}
                max={65535}
                value={sshPort}
                onChange={(e) => setSshPort(e.target.value)}
                className="input-aurora !py-1 !px-2.5 w-24 font-mono tabular-nums text-xs"
              />
            </label>

            <label className="inline-flex items-center gap-1.5 text-xs">
              <span style={{ color: 'var(--text-2)' }}>User:</span>
              <input
                type="text"
                value={sshUser}
                onChange={(e) => setSshUser(e.target.value)}
                className="input-aurora !py-1 !px-2.5 w-32 font-mono text-xs"
              />
            </label>

            <button
              type="button"
              onClick={() => setSshPort('22222')}
              className="btn-ghost !py-1 !px-2 text-[11px] font-mono tabular-nums"
            >
              22222
            </button>
            <button
              type="button"
              onClick={() => setSshPort('22')}
              className="btn-ghost !py-1 !px-2 text-[11px] font-mono tabular-nums"
            >
              22
            </button>

            <button
              type="button"
              disabled={savingSsh}
              onClick={saveSsh}
              className="btn-primary !py-1.5 !px-3 !text-xs inline-flex items-center gap-1.5"
            >
              {savingSsh ? <Loader2 size={12} className="animate-spin" /> : <Check size={12} />}
              <span>حفظ وتطبيق بالراوتر</span>
            </button>
          </div>

          {sshError && (
            <div className="text-xs rounded-lg px-3 py-2 bg-[var(--coral)]/10 text-[var(--coral)]">
              {sshError}
            </div>
          )}

          {wanItems.some((w) => Boolean(w.ddns_fqdn || w.public_ip)) && (
            <div className="flex flex-col sm:flex-row sm:flex-wrap gap-2 text-xs font-mono tabular-nums" dir="ltr">
              {wanItems.map((w) => {
                const targetHost = w.ddns_fqdn || w.public_ip;
                if (!targetHost) return null;
                const cmd = buildSshCommand(sshUser, targetHost, Math.round(Number(sshPort) || 22222));
                const cid = `drawer-${w.wan_id}`;
                return (
                  <button
                    key={w.wan_id}
                    type="button"
                    onClick={() => copyText(cid, cmd)}
                    className="rounded-lg px-2.5 py-1.5 bg-[var(--bg)]/60 border border-[var(--border)] hover:border-[var(--border-strong)] inline-flex items-center justify-between gap-2 text-left transition-[border-color]"
                  >
                    <span className="truncate">
                      <span style={{ color: 'var(--text-3)' }}>{w.wan_name}: </span>
                      {cmd}
                    </span>
                    {copiedKey === cid ? <Check size={12} style={{ color: 'var(--mint)' }} /> : <Copy size={12} />}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Inline Auto-Guard Drawer */}
      {editingGuard && (
        <div
          className="rounded-xl p-3.5 border border-[var(--border)] bg-[var(--bg-elevated)]/40 flex flex-col gap-3"
          dir="rtl"
        >
          <div className="flex flex-wrap items-center gap-4">
            <label className="inline-flex items-center gap-2 text-xs cursor-pointer select-none">
              <input
                type="checkbox"
                checked={guardAutoReserve}
                onChange={(e) => setGuardAutoReserve(e.target.checked)}
                className="accent-[var(--mint)] w-4 h-4"
              />
              <span className="font-medium" style={{ color: 'var(--text)' }}>
                تثبيت عنوان الـ IP تلقائياً لأي جهاز جديد (<bdi dir="ltr">Auto DHCP Reservation</bdi>)
              </span>
            </label>

            <label className="inline-flex items-center gap-2 text-xs cursor-pointer select-none">
              <input
                type="checkbox"
                checked={guardEnabled}
                onChange={(e) => setGuardEnabled(e.target.checked)}
                className="accent-[var(--mint)] w-4 h-4"
              />
              <span className="font-medium" style={{ color: 'var(--text)' }}>
                تقييد سرعة أي جهاز جديد تلقائياً (<bdi dir="ltr">Auto SD QoS</bdi>) لحين مراجعته
              </span>
            </label>
          </div>

          <div className="flex items-center gap-2 flex-wrap justify-end" dir="ltr">
            <label className="inline-flex items-center gap-1.5 text-xs">
              <span style={{ color: 'var(--ice)' }}>↓ Down (KB/s):</span>
              <input
                type="number"
                min={0}
                max={MAX_ROUTER_KBS}
                value={guardDl}
                onChange={(e) => setGuardDl(e.target.value)}
                className="input-aurora !py-1 !px-2.5 w-24 font-mono tabular-nums text-xs"
              />
            </label>
            <label className="inline-flex items-center gap-1.5 text-xs">
              <span style={{ color: 'var(--peach)' }}>↑ Up (KB/s):</span>
              <input
                type="number"
                min={0}
                max={MAX_ROUTER_KBS}
                value={guardUl}
                onChange={(e) => setGuardUl(e.target.value)}
                className="input-aurora !py-1 !px-2.5 w-20 font-mono tabular-nums text-xs"
              />
            </label>
            <button
              type="button"
              onClick={() => {
                setGuardEnabled(true);
                setGuardAutoReserve(true);
                setGuardDl('256');
                setGuardUl('64');
              }}
              className="btn-ghost !py-1 !px-2 text-[11px]"
            >
              SD + Reserve (256/64)
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={saveGuard}
              className="btn-primary !py-1.5 !px-3 !text-xs inline-flex items-center gap-1.5"
            >
              {saving ? <Loader2 size={12} className="animate-spin" /> : <Check size={12} />}
              <span>حفظ</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

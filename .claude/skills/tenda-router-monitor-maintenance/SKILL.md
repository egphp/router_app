---
name: tenda-router-monitor-maintenance
description: 'Use when working on /Users/michaeltawfik/services/tenda_traffic (or GitHub repo egphp/router_app), especially Tenda W30E live speed, router-only APIs, Multi-WAN/QoS, upstream Huawei HG633 VDSL telemetry, My WE multi-line quota sync, automatic Surplus-Quota Drain Routing, cross-WAN Hairpin routes, TendaVault iOS, or PPETO auto-update delivery.'
---

# Tenda Router Monitor Maintenance

Use this skill for the `tenda_traffic` / `router_app` monitor. The owner expects direct root-cause diagnosis, clean versioned code changes, real live verification (DB/API/router/Chrome), explicit commit/push to `main`, and synchronized Brain/Memory/Obsidian records.

## Core Rules

- **Router-only live speed:** Never use host NIC, macOS counters, `netstat`, or monitor-machine traffic as production telemetry. If Tenda firmware under-reports burst speed, report it honestly rather than substituting local counters.
- **Truth hierarchy:** Diagnose traffic accounting from `samples_raw` first; rollups (`traffic_5min`, `traffic_hour`, `traffic_day`) are derived caches.
- **Git discipline on stripped runtime checkout:** Live Mac runtime lives at `/Users/michaeltawfik/services/tenda_traffic` (`origin git@github.com:egphp/router_app.git`, branch `main`), which carries intentional unstaged deletions for `docs/` and `ios/`. Always stage with explicit `git add <file>` — NEVER run `git add -A`, `git add .`, `git stash`, `git reset --hard`, or `git checkout --` on unrelated paths.
- **Privacy & CAPTCHA boundaries:** Never store router passwords, My WE credentials, `.env` values, push auth keys, Telegram tokens, raw MACs, raw phone numbers, or private hostnames in git, skills, Obsidian, or Brain files. Never bypass or auto-solve CAPTCHAs; keep human-in-the-loop flows strictly interactive when `requireInteraction: true`.
- **PPETO updates:** SSH inspection is allowed, but fix update/runtime issues in versioned repo code rather than one-off client edits. If asked for no tunnel, verify directly via SSH/curl/journalctl/headless Chrome on PPETO.

## Important Paths & Runtime Topology (2027-01-01)

- **Live Mac repo & runtime:** `/Users/michaeltawfik/services/tenda_traffic` (`tenda.db` at repo root; ignore any 0-byte placeholder under `apps/web/`).
- **Mac launchd services:** `com.tenda.monitor.poller` (control plane `http://127.0.0.1:3031`) and `com.tenda.monitor.web` (Next.js `http://127.0.0.1:3030`).
- **Remote panel & iOS app:** `https://m.egphp.com:2055` using unified `tv-eg.com` ROR WebAuthn passkey handoff. Native iOS app `Tenda Vault` (`com.tveg.tendavault`, ASC `6839035493`, latest committed `1.0.3` Build `7`, Unlisted Distribution; review button `معاينة المراجعة` stays on local fixtures).
- **Owner-local ISP/modem secrets (outside git, `0600`):**
  - `~/.config/egphp-owner/tenda-wan-isp.json` (Huawei modem configs + My WE login config + manual overrides)
  - `~/.config/egphp-owner/tenda-mywe-session.json` and `tenda-mywe-cookies.txt` (persisted My WE auth session/cookies)
- **PPETO client path:** `/home/ppeto/router_app` (use separate local `ppeto-ssh-local` skill for SSH).

Key source anchors:

- `packages/poller/src/router-client.ts` (Tenda W30E API, QoS, Multi-WAN route rules, Hairpin `/32` static routes, Quota Drain route application/restore/self-heal)
- `packages/poller/src/sampler.ts` (main polling loop, 2m LAN DSL + drain reconcile, 20m My WE background sync)
- `packages/poller/src/control-server.ts` (`:3031` control endpoints)
- `packages/poller/src/wan-public-ip.ts` (WAN public IP probe, cross-WAN Hairpin routes, DDNS SSH relay)
- `packages/poller/src/traffic-control.ts` (per-device QoS & `wait_online` deferred auto-QoS)
- `packages/poller/src/huawei-dsl-client.ts` (upstream Huawei HG633 VDSL polling & 70M feasibility)
- `packages/poller/src/mywe-quota-client.ts` (My WE `besapp` multi-line + WE GOLD family group quota sync)
- `packages/poller/src/quota-drain-controller.ts` (Surplus-Quota Drain state machine & failsafes)
- `packages/poller/src/wan-isp-config.ts` (external `0600` JSON config/session loader)
- `packages/shared/src/migrations/030_wan_dsl_and_isp_quota.sql` (`wan_dsl_status`, `wan_isp_quota`)
- `apps/web/app/api/wan-isp/route.ts`, `apps/web/lib/queries.ts` (`getWanIspOverview`), `apps/web/components/WanQosOverview.tsx`
- `apps/web/lib/router-live.ts`, `apps/web/app/api/live/route.ts`, `apps/web/components/NetworkMap.tsx`, `apps/web/components/AutoReloadOnUpdate.tsx`, `deploy/auto-update.sh`

## Router API Facts & Live Speed

Official Tenda W30E UI modules:

- `getNetwork`, `getWanInfo`: WAN `wanUpFlux` / `wanDownFlux` strings (e.g. `0.13KB/s`) and `wanGateway` per dynamic WAN (`WAN1..WAN8`).
- `getQosUserList` (`{ type: 1 }`): per-device `hostUploadSpeed`, `hostDownloadSpeed` (integer `KB/s` → multiply by `1024` for bytes/s), `hostDownloadSum`, `hostConnectType` (`2=wired`, `3=2.4GHz`, `4=5GHz`).
- `getDhcpClientList`: reservations cached in `dhcp_reservations` (silences randomized-MAC alerts for reserved devices).
- `setIPGroupList` / `setWanRouteRules` / `getStaticRoute` / `setStaticRoute`: Multi-WAN policy routing and `/32` static routes.
  - **Pacing rule:** Rapid back-to-back `goform` route writes can trigger a brief TCP reset while the router reloads rules. Always pace consecutive writes (~300–450 ms) with retry and write-ahead state persistence in SQLite `kv`.

Live speed checks:

1. Confirm `/api/live` returns `source: "router-direct"` when possible, with both `direct.all_devices_*_bps` and `direct.wan_*_bps`.
2. Use `speedtest --source <client-ip>` strictly to generate comparison traffic, never as app telemetry.

## QoS, Deferred `wait_online` & Egypt Dual-WAN Sizing

- Tenda W30E rejects `setDeviceSpeedLimit` for offline devices absent from `getQosUserList`.
- `processPendingAutoQos` (`packages/poller/src/traffic-control.ts`, `2bbb248`) uses `device_auto_qos.state = 'wait_online'` (no 24h expiry, zero wasted router calls while offline; applies target limit including `0/0` immediately when the MAC reappears in `router_qos_limits`).
- Egypt Dual-WAN VDSL baseline (`30/3 Mbps` per line, real ~`25–29 Mbps` down / `2.0–2.5 Mbps` up; `1,500 GB/month` per line):
  - Standard family mobiles/tablets: `1000 / 96 KB/s` (`8 / 0.75 Mbps`) — higher upload caps (`192 KB/s`) cause VDSL bufferbloat (`200ms+` ping).
  - IPTV-streaming family tablet exception: `1875 / 96 KB/s` (`15 / 0.75 Mbps`).
  - Handheld console: `1500 / 128 KB/s`; wearables: `640 / 64 KB/s`; IoT/printers/new/unknown: `512 / 64 KB/s` + auto DHCP reservation.
  - Unlimited (`0 / 0`): owner primary devices, `PlayStation` (dual-WAN `auto`), Apple TVs / TVs / IPTV, security cameras, and Wi-Fi repeaters.

## Cross-WAN Hairpin `/32` Routes & DDNS Relay (`589d7bc`)

- Upstream `Huawei HG633` VDSL modems lack Hairpin NAT, so home-LAN SSH to a WAN DDNS subdomain exiting that same WAN returns `Connection refused`.
- `RouterClient.ensureWanHairpinStaticRoutes()` (called from `probeWanPublicIps()`) maintains `/32` cross-WAN static routes (`WAN1` public IP → `WAN2`, `WAN2` public IP → `WAN1`, generalized for N ≥ 2 connected WANs), tracks managed IPs in `kv[wan.hairpin_route_ips]`, reuses slots on IP rotation, cleans up on Single-WAN, and skips private/CGNAT/colliding IPs.
- `execSshDdnsRelay()` runs sequentially with `-o LogLevel=ERROR`, `cleanSshStderr()`, `ConnectionAttempts=2`, `ServerAliveInterval=5`, and `25s` timeout.

## Upstream Huawei HG633 VDSL Polling & 70M Feasibility (`ce0f80c`)

- Polled every 2 minutes by `packages/poller/src/huawei-dsl-client.ts` via `/usr/bin/curl -skL` (OpenSSL 3 Node/Python TLS fails with legacy EOF on HG633).
- Auth: `POST /api/system/user_login` with `sha256(user + base64(sha256_hex(pass)) + csrf_param + csrf_token)`; strip `while(1); /* ... */` wrapper from JSON responses on `/api/ntwk/dslinfo`, `/api/ntwk/wan?type=active`, and `/api/system/deviceinfo`.
- Auto-maps each modem to its `WAN` ID using Tenda `wan_gateway` (`192.168.3.1` → `WAN1`, `192.168.2.1` → `WAN2`), stores snapshots in `wan_dsl_status`, and exposes on-demand refresh at `POST http://127.0.0.1:3031/wan-dsl/refresh`.
- Computes 70 Mbps upgrade feasibility from `max_down_kbps`, `down_snr_db`, and `down_atten_db` (note: current copper lines cap around `~38–45 Mbps` attainable / `~7 dB` SNR, so 70 Mbps is physically unsupported).

## My WE (`api-my.te.eg`) Multi-Line & Family Group Quota Sync (`25e4e59`, `663602a`, `71cdc73`)

- Implemented in `packages/poller/src/mywe-quota-client.ts` and persisted in `wan_isp_quota`.
- **Strict 20-minute minimum interval guard (`663602a`):** `MYWE_BG_MIN_INTERVAL_MS = 20 * 60 * 1000` is enforced inside `MyWeQuotaService.backgroundSync()` against persisted `wan_isp_quota.synced_at` so external `My WE` requests never run more frequently than once every 20 minutes — even across poller restarts.
- **Session persistence & CAPTCHA policy:** Persists cookies/tokens to `~/.config/egphp-owner/tenda-mywe-session.json` + `tenda-mywe-cookies.txt` (`0600`) and refreshes with `validateToken` / `refreshAppToken`. Login strips leading `0` on `01x` mobile `acctId`. On clean residential Egypt IP, `GenerateCaptcha` normally returns `requireInteraction: false`; if `requireInteraction: true`, surface the CAPTCHA image in the UI (`POST /mywe/verify-captcha`) for human completion — NEVER bypass.
- **Automatic hardware-serial WAN mapping (`25e4e59`):** Queries `v1/customer/queryResourceInst` and matches `beginIdentityId` directly against `wan_dsl_status.modem_serial` (fallback: `subscriberId + 1 === pppoe_username`), with optional manual override via `POST /mywe/map-line`.
- **WE GOLD / FMC Family Group Home Internet quota (`f8ab25e`, `71cdc73`):** MUST be pre-fetched on the primary authenticated session **BEFORE** calling `switchAccount`:
  1. `v1/customer/getGroupSubscribers` → find `groupId`
  2. `cz/v1/offering/queryPurchasedGroupOffering` → find `mainOfferId`
  3. `v1/customer/getGroupMembers` → map broadband member `subscriberId` / service number
  4. `cz/cbs/bb/queryFreeUnit({ subscriberId, groupId, mainOfferId, needQueryPoint: true })` → filter strictly to Home Internet (`tabId === "7"` / `ADSL_USAGE_POSTPAID`, `measureUnit === "1108"` MB) so mobile/voice/SMS units are excluded and the full `1500 GB` shared bucket is parsed (never falling back to a `600 GB` sub-line value).
- **Parsing & hybrid live tracking:** Parse GB from `freeUnitBeanDetailList`, scale balance EGP by `1 / 10000`, and subtract `wan_samples` (`WHERE wan_id = ? AND ts > synced_at`) in `getWanIspOverview()` for real-time remaining GB between 20-minute syncs.

## Automatic Surplus-Quota Drain Routing (`2bdcbcc`, `a2ee7eb`, `2bb3ac1`)

- Implemented in `packages/poller/src/quota-drain-controller.ts`, wired into `Sampler` (reconciles every 2m locally after HG633 DSL poll and every 20m after My WE sync), control plane (`/quota-drain/config`, `/quota-drain/reconcile`, `/quota-drain/restore`), `/api/wan-isp`, and `WanQosOverview.tsx`.
- **Activation criteria (configurable in `kv[wan.quota_drain.config]`):** Any healthy WAN has `remaining_days <= 4` AND `remaining_gb >= 200` (if multiple qualify, choose the line with fewest days remaining, then highest surplus GB).
- **Safety & exclusions:**
  - Persists a **write-ahead snapshot** (`kv[wan.quota_drain.state]`) of all existing non-SSH user WAN rules BEFORE mutating the router.
  - Creates paced, idempotent contiguous `quota_drain_1..5` IP ranges onto the surplus WAN while keeping owner's excluded devices (e.g. Mac Studio, iPhone, iPad Pro, Apple Watch) on Dual-WAN Load Balancing and leaving `ssh_wan1`/`ssh_wan2` VIP rules untouched.
  - **Self-heal:** Every 2-minute reconcile checks `RouterClient.hasExactQuotaDrainRoutes()` against live Tenda W30E routing rules and repairs any drift.
  - **Auto-restore:** Restores the exact pre-drain rule snapshot automatically when the cycle renews, remaining quota hits the `<= 30 GB` safety floor, the target WAN/DSL goes down, or the owner triggers manual restore/disable.

## Map, Device & PPETO Auto-Update Diagnosis

- `/map` polls extra APIs only while visible; SVG device links use `prefetch={false}`; without per-client RSSI, distance is a visual fallback by band/type.
- Last-online comes from latest `samples_raw.online = 1`; device detail supports `day=YYYY-MM-DD`.
- `AutoReloadOnUpdate` + `deploy/auto-update.sh` static chunk snapshotting prevent `ChunkLoadError` / client-side exceptions in open tabs after updates.

PPETO verification commands:

```bash
cd ~/router_app
git rev-parse --short HEAD && git rev-parse --short origin/main
tail -n 120 logs/auto-update.log
journalctl --user -u tenda-web.service -n 80 --no-pager
journalctl --user -u tenda-poller.service -n 80 --no-pager
curl -sS http://127.0.0.1:3030/api/version
```

## Verification & Publish Checklist

```bash
# Focused tests & builds (from /Users/michaeltawfik/services/tenda_traffic)
pnpm --filter @tenda/shared build
pnpm --filter @tenda/poller build
pnpm --filter @tenda/poller test
pnpm --filter @tenda/web build
sqlite3 tenda.db "PRAGMA integrity_check;"

# Live API checks
curl -sS 'http://127.0.0.1:3030/api/live?minutes=1'
curl -sS 'http://127.0.0.1:3030/api/wan-isp'
```

After restarting services (`launchctl kickstart -k gui/$(id -u)/com.tenda.monitor.poller` / `com.tenda.monitor.web`), inspect the live dashboard in real Chrome (`1440×900` & `390×844`, `0` console errors), commit with explicit `git add <files>`, push to `origin main`, and run `~/.local/bin/brain-sync-all`.

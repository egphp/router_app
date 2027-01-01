import { NextResponse } from 'next/server';
import { getWanIspOverview } from '../../../lib/queries';
import { guardApiRequest } from '../../../lib/remote-auth';

export const dynamic = 'force-dynamic';

function getControlBase(): string {
  return `http://127.0.0.1:${process.env.CONTROL_PORT ?? 3031}`;
}

export async function GET(req: Request) {
  const denied = guardApiRequest(req);
  if (denied) return denied;

  const overview = getWanIspOverview();
  return NextResponse.json({ ok: true, ...overview });
}

export async function POST(req: Request) {
  const denied = guardApiRequest(req);
  if (denied) return denied;

  let body: Record<string, unknown> = {};
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ ok: false, error: 'Invalid JSON body' }, { status: 400 });
  }

  const action = typeof body.action === 'string' ? body.action : '';

  try {
    if (action === 'refresh_dsl') {
      const r = await fetch(`${getControlBase()}/wan-dsl/refresh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
        signal: AbortSignal.timeout(15_000),
      });
      const data = await r.json().catch(() => ({ ok: false }));
      return NextResponse.json({ ...data, ...getWanIspOverview() }, { status: r.ok ? 200 : 502 });
    }

    if (action === 'sync_mywe') {
      const r = await fetch(`${getControlBase()}/mywe/sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ forceFreshLogin: Boolean(body.forceFreshLogin) }),
        signal: AbortSignal.timeout(25_000),
      });
      const data = await r.json().catch(() => ({ ok: false, error: 'Poller error' }));
      return NextResponse.json({ ...data, ...getWanIspOverview() }, { status: r.ok ? 200 : 502 });
    }

    if (action === 'verify_mywe_captcha') {
      const challengeId = typeof body.challengeId === 'string' ? body.challengeId.trim() : '';
      const code = typeof body.code === 'string' ? body.code.trim() : '';
      if (!challengeId || !code) {
        return NextResponse.json({ ok: false, error: 'أدخل رمز التحقق (CAPTCHA)' }, { status: 400 });
      }
      const r = await fetch(`${getControlBase()}/mywe/verify-captcha`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ challengeId, code }),
        signal: AbortSignal.timeout(25_000),
      });
      const data = await r.json().catch(() => ({ ok: false, error: 'Poller error' }));
      return NextResponse.json({ ...data, ...getWanIspOverview() }, { status: r.ok ? 200 : 502 });
    }

    if (action === 'map_line') {
      const serviceNumber = typeof body.serviceNumber === 'string' ? body.serviceNumber.trim() : '';
      const wanId = body.wanId === null || body.wanId === '' ? null : Number(body.wanId);
      const r = await fetch(`${getControlBase()}/mywe/map-line`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ serviceNumber, wanId }),
        signal: AbortSignal.timeout(8_000),
      });
      const data = await r.json().catch(() => ({ ok: false, error: 'Poller error' }));
      return NextResponse.json({ ...data, ...getWanIspOverview() }, { status: r.ok ? 200 : 400 });
    }

    if (action === 'quota_drain_config') {
      const r = await fetch(`${getControlBase()}/quota-drain/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabled: body.enabled,
          triggerMaxDays: body.triggerMaxDays,
          triggerMinGb: body.triggerMinGb,
          stopFloorGb: body.stopFloorGb,
          excludedMacs: body.excludedMacs,
          pausedUntilTs: body.pausedUntilTs,
        }),
        signal: AbortSignal.timeout(15_000),
      });
      const data = await r.json().catch(() => ({ ok: false, error: 'Poller error' }));
      return NextResponse.json({ ...data, ...getWanIspOverview() }, { status: r.ok ? 200 : 502 });
    }

    if (action === 'quota_drain_restore') {
      const r = await fetch(`${getControlBase()}/quota-drain/restore`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ disable: body.disable !== false }),
        signal: AbortSignal.timeout(15_000),
      });
      const data = await r.json().catch(() => ({ ok: false, error: 'Poller error' }));
      return NextResponse.json({ ...data, ...getWanIspOverview() }, { status: r.ok ? 200 : 502 });
    }

    if (action === 'quota_drain_reconcile') {
      const r = await fetch(`${getControlBase()}/quota-drain/reconcile`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
        signal: AbortSignal.timeout(15_000),
      });
      const data = await r.json().catch(() => ({ ok: false, error: 'Poller error' }));
      return NextResponse.json({ ...data, ...getWanIspOverview() }, { status: r.ok ? 200 : 502 });
    }

    return NextResponse.json({ ok: false, error: 'Unknown action' }, { status: 400 });
  } catch (e) {
    return NextResponse.json(
      { ok: false, error: `تعذر الاتصال بخدمة Poller: ${String(e).slice(0, 120)}`, ...getWanIspOverview() },
      { status: 502 },
    );
  }
}

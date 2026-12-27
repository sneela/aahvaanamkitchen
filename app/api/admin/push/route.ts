import { NextResponse, type NextRequest } from 'next/server';
import { requireAdmin } from '@/lib/auth/session';
import { mongoDb } from '@/lib/mongodb/client';
import { jsonError, parseBody } from '@/lib/api';
import { adminPushConfiguration, sendTestAdminPush, retryPendingAdminPush } from '@/lib/notifications/web-push';
import { isTrustedPushEndpoint } from '@/lib/notifications/push-endpoint';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
type Subscription = { endpoint: string; keys: { p256dh: string; auth: string }; syncOnly?: boolean };
function valid(s: Record<string, unknown>): s is Subscription {
  if (!isTrustedPushEndpoint(s.endpoint) || !s.keys || typeof s.keys !== 'object') return false;
  const keys = s.keys as Record<string, unknown>;
  const validKey = (key: unknown, size: number) => typeof key === 'string' && /^[A-Za-z0-9_-]+={0,2}$/.test(key) && key.length < 256 && Buffer.from(key, 'base64url').length === size;
  return validKey(keys.p256dh, 65) && validKey(keys.auth, 16);
}
export async function GET() {
  try {
    await requireAdmin();
    return NextResponse.json(adminPushConfiguration(), { headers: { 'Cache-Control': 'no-store' } });
  } catch (e) { return jsonError(e, 'Unable to load notification settings'); }
}
export async function POST(request: NextRequest) {
  try {
    await requireAdmin();
    if (!adminPushConfiguration().configured) return NextResponse.json({ error: 'Server push configuration is missing or invalid.' }, { status: 503 });
    const sub = await parseBody(request, 4096);
    if (!valid(sub)) return NextResponse.json({ error: 'Invalid push subscription' }, { status: 422 });
    const db = await mongoDb();
    await db.collection('push_subscriptions').updateOne({ endpoint: sub.endpoint }, {
      $set: { endpoint: sub.endpoint, keys: sub.keys, updated_at: new Date() }
    }, { upsert: true });
    // Keep the existing manual recovery path; opening the dashboard only synchronizes registration.
    if (sub.syncOnly !== true) await retryPendingAdminPush().catch(() => console.error('Web push retry processing failed'));
    return NextResponse.json({ ok: true });
  } catch (e) { return jsonError(e, 'Unable to save notification subscription'); }
}
export async function PATCH(request: NextRequest) {
  try {
    await requireAdmin();
    const body = await parseBody(request, 4096);
    if (!isTrustedPushEndpoint(body.endpoint)) return NextResponse.json({ error: 'Invalid push endpoint' }, { status: 422 });
    const result = await sendTestAdminPush(body.endpoint);
    return NextResponse.json(result.ok ? { ok: true } : { error: result.error }, { status: result.status });
  } catch (e) { return jsonError(e, 'Unable to send test notification'); }
}
export async function DELETE(request: NextRequest) {
  try {
    await requireAdmin();
    const body = await parseBody(request, 4096);
    if (typeof body.endpoint !== 'string') return NextResponse.json({ error: 'Invalid endpoint' }, { status: 422 });
    await (await mongoDb()).collection('push_subscriptions').deleteOne({ endpoint: body.endpoint });
    return NextResponse.json({ ok: true });
  } catch (e) { return jsonError(e, 'Unable to disable notifications'); }
}

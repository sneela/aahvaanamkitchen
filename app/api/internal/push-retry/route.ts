import { timingSafeEqual } from 'node:crypto';
import { NextResponse, type NextRequest } from 'next/server';
import { retryPendingAdminPush } from '@/lib/notifications/web-push';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest) {
  const secret = process.env.PUSH_RETRY_SECRET;
  if (!secret || secret.length < 32) return NextResponse.json({ error: 'Unavailable' }, { status: 503 });
  const expected = Buffer.from('Bearer ' + secret);
  const supplied = Buffer.from(request.headers.get('authorization') || '');
  if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  try {
    await retryPendingAdminPush();
    return NextResponse.json({ ok: true });
  } catch {
    console.error('Scheduled push retry failed');
    return NextResponse.json({ error: 'Retry processing failed' }, { status: 500 });
  }
}

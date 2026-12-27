import { NextResponse, type NextRequest } from 'next/server';
import { requireAdmin } from '@/lib/auth/session';
import { mongoDb } from '@/lib/mongodb/client';
import { serialize, type OrderDoc } from '@/lib/mongodb/models';
import { badRequest, jsonError, parseBody, isTime } from '@/lib/api';
import { ObjectId, type WithId } from 'mongodb';
import { createHash } from 'node:crypto';
import { easternDateTimeMs } from '@/lib/time';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const PAGE_SIZE = 100;
function validCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(value + 'T00:00:00Z');
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export async function GET(request: NextRequest) {
  try {
    await requireAdmin();
    const raw = request.nextUrl.searchParams.get('offset') || '0';
    if (!/^\d{1,6}$/.test(raw)) return badRequest('Invalid page offset');
    const offset = Number(raw);
    const db = await mongoDb();
    const search = (request.nextUrl.searchParams.get('q') || '').trim().slice(0, 100);
    const orderNumberSearch = /^#(\d+)$/.exec(search)?.[1];
    const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const normalizedPhoneSearch = search.normalize('NFKC').replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').replace(/[\u2010-\u2015\u2212]/g, '-');
    const phoneDigits = /^[+\d().\s-]+$/.test(normalizedPhoneSearch) ? normalizedPhoneSearch.replace(/\D/g, '') : '';
    const phonePattern = phoneDigits.length >= 4 ? phoneDigits.split('').join('[^0-9]*') : '';
    const textQuery = search ? { $or: [
      { customer_name: { $regex: escaped, $options: 'i' } },
      { customer_phone: { $regex: escaped, $options: 'i' } },
      ...(phonePattern ? [{ customer_phone: { $regex: phonePattern } }] : []),
      { delivery_address: { $regex: escaped, $options: 'i' } },
      { customer_notes: { $regex: escaped, $options: 'i' } },
      { status_comment: { $regex: escaped, $options: 'i' } },
      ...( /^(pickup|delivery)$/i.test(search) ? [{ fulfillment: search.toLowerCase() as 'pickup' | 'delivery' }] : [] ),
      { 'order_items.product_name_snapshot': { $regex: escaped, $options: 'i' } },
      ...( /^[0-9]+$/.test(search) ? [{ order_number: Number(search) }] : [] ),
      ...(orderNumberSearch ? [{ order_number: Number(orderNumberSearch) }] : []),
    ] } : {};
    const from = request.nextUrl.searchParams.get('from') || '';
    const to = request.nextUrl.searchParams.get('to') || '';
    if ((from && !validCalendarDate(from)) || (to && !validCalendarDate(to)) || (from && to && from > to)) return badRequest('Invalid date range');
    const statuses = (request.nextUrl.searchParams.get('statuses') || '').split(',').filter(Boolean);
    const allowed = ['pending','accepted','rejected','preparing','ready_for_pickup','out_for_delivery','completed','cancelled'];
    if (statuses.some(status => !allowed.includes(status))) return badRequest('Invalid order status');
    const dateQuery = from || to ? { requested_date: { ...(from ? { $gte: from } : {}), ...(to ? { $lte: to } : {}) } } : {};
    const query = { ...textQuery, ...dateQuery, ...(statuses.length ? { status: { $in: statuses } } : {}) };
    const collection = db.collection<OrderDoc>('orders');
    const [totalMatching, orders, totalOrders, pendingOrders] = await Promise.all([
      collection.countDocuments(query),
      collection.find(query)
      .sort({ created_at: -1, _id: -1 }).skip(offset).limit(PAGE_SIZE).toArray(),
      collection.countDocuments({}),
      collection.countDocuments({ status: 'pending' }),
    ]);
    return NextResponse.json({
      orders: orders.map(serialize),
      totalMatching,
      totalOrders,
      pendingOrders,
      nextOffset: offset + orders.length < totalMatching ? offset + orders.length : null,
    }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) { return jsonError(error, 'Unable to load older orders'); }
}


// Admin-created copies are independent, unpaid orders. A stable ID per source/date/time
// makes retries safe even if a batch was interrupted after some inserts.
export async function POST(request: NextRequest) {
  try {
    await requireAdmin();
    const b = await parseBody(request);
    const id = typeof b.id === 'string' ? b.id : '';
    const start = typeof b.startDate === 'string' ? b.startDate : '';
    const time = typeof b.time === 'string' ? b.time : '';
    const count = b.count;
    const interval = b.interval;
    if (!/^[a-f0-9]{24}$/i.test(id) || !validCalendarDate(start) || !isTime(time) ||
        typeof count !== 'number' || !Number.isInteger(count) || count < 1 || count > 52 ||
        (interval !== 1 && interval !== 7 && interval !== 14)) return badRequest('Invalid duplicate order schedule', 422);
    const dates = Array.from({ length: count }, (_, i) => {
      const date = new Date(start + 'T12:00:00Z');
      date.setUTCDate(date.getUTCDate() + i * interval);
      return date.toISOString().slice(0, 10);
    });
    const now = Date.now();
    if (dates.some(date => { const ms = easternDateTimeMs(date, time); return ms === null || ms <= now; }))
      return badRequest('All dates must have a valid future Eastern time', 422);
    const db = await mongoDb();
    const orders = db.collection<OrderDoc>('orders');
    const source = await orders.findOne({ _id: new ObjectId(id) });
    if (!source) return badRequest('Original order not found', 404);
    const validCents = (n: number) => Number.isSafeInteger(n) && n >= 0 && n <= 100000000;
    if (!source.order_items.length || source.order_items.length > 100 || source.order_items.some(i =>
      !Number.isSafeInteger(i.quantity) || i.quantity < 1 || !validCents(i.unit_price_cents) ||
      !validCents(i.quantity * i.unit_price_cents))) return badRequest('Original order has invalid items', 422);
    const items = source.order_items.map(i => ({ ...i, line_total_cents: i.quantity * i.unit_price_cents }));
    const subtotal = items.reduce((sum, i) => sum + i.line_total_cents, 0);
    const fee = source.delivery_fee_cents ?? 0;
    const type = source.discount_type || 'none';
    const value = source.discount_value ?? 0;
    if (!validCents(subtotal) || !validCents(fee) || !Number.isFinite(value) || value < 0 ||
        (type === 'fixed' && !validCents(value)) || (type === 'percent' && value > 100))
      return badRequest('Original order has invalid pricing', 422);
    const discount = type === 'fixed' ? Math.min(value, subtotal) : type === 'percent' ? Math.round(subtotal * value / 100) : 0;
    const total = subtotal - discount + fee;
    if (!validCents(total)) return badRequest('Order total exceeds limit', 422);
    const results: { number: number; date: string; created: boolean }[] = [];
    for (const date of dates) {
      const key = 'admin-copy-' + source._id!.toHexString() + '-' + date + '-' + time;
      const copyId = new ObjectId(createHash('sha256').update(key).digest('hex').slice(0, 24));
      let existing = await orders.findOne({ _id: copyId });
      let created = false;
      if (!existing) {
        const counter = await db.collection<{ _id: string; value: number }>('counters').findOneAndUpdate(
          { _id: 'order' }, { $inc: { value: 1 } }, { upsert: true, returnDocument: 'after' });
        if (!counter) throw new Error('Order counter unavailable');
        const timestamp = new Date();
        const copy: WithId<OrderDoc> = {
          _id: copyId, client_request_id: key, order_number: counter.value,
          customer_name: source.customer_name, customer_phone: source.customer_phone,
          fulfillment: source.fulfillment, delivery_address: source.delivery_address,
          customer_notes: source.customer_notes, requested_date: date, requested_time: time,
          status: 'accepted', payment_status: 'unpaid', order_items: items,
          subtotal_cents: subtotal, delivery_fee_cents: fee, discount_type: type,
          discount_value: value, discount_cents: discount, discount_reason: source.discount_reason,
          total_cents: total, created_at: timestamp, updated_at: timestamp,
        };
        try { await orders.insertOne(copy); existing = copy; created = true; }
        catch (error) {
          if (!(error && typeof error === 'object' && 'code' in error && error.code === 11000)) throw error;
          existing = await orders.findOne({ _id: copyId });
          if (!existing) throw error;
        }
      }
      if (!existing || existing.client_request_id !== key) throw new Error('Order ID conflict');
      results.push({ number: existing.order_number, date, created });
    }
    return NextResponse.json({ orders: results }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) { return jsonError(error, 'Unable to finish copying orders. Retry the same schedule to recover any missing copies.'); }
}

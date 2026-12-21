import { NextResponse, type NextRequest } from 'next/server';
import { requireAdmin } from '@/lib/auth/session';
import { mongoDb } from '@/lib/mongodb/client';
import { serialize, type OrderDoc } from '@/lib/mongodb/models';
import { badRequest, jsonError } from '@/lib/api';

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

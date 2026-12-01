import { NextResponse, type NextRequest } from 'next/server';
import { mongoConfigured, mongoDb } from '@/lib/mongodb/client';
import { defaultSettings, type OrderDoc, type ProductDoc, type SettingsDoc } from '@/lib/mongodb/models';
import { badRequest, isDate, isTime, isUuid, jsonError, parseBody, str, int } from '@/lib/api';
import { easternDateTimeMs } from '@/lib/time';
import { rateLimit } from '@/lib/mongodb/limits';
import { notifyAdminDevices } from '@/lib/notifications/web-push';
import { notifyOwnerNewOrder } from '@/lib/notifications/order-alerts';
export const runtime = 'nodejs';
export async function POST(request: NextRequest) {
  try {
    if (!mongoConfigured()) return badRequest('Online order requests are not configured. Please contact us on WhatsApp.', 503);
    const b = await parseBody(request);
    if (b.website) return badRequest('Request rejected');
    const requestId = str(b.requestId, 40), name = str(b.name, 100), phoneInput = str(b.phone, 100);
    const date = str(b.date, 10), time = str(b.time, 5), address = str(b.address, 400), notes = str(b.notes, 1000);
    const phone = phoneInput.normalize('NFKC').replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').replace(/[\u2010-\u2015\u2212]/g, '-').trim();
    if (name.length < 2) return badRequest('Please enter your name (at least two characters).');
    if (!/^[+\d().\s-]{7,30}$/.test(phone) || !/^\d{7,15}$/.test(phone.replace(/\D/g, ''))) return badRequest('Please enter a valid phone number.');
    if (!isDate(date)) return badRequest('Please select a valid pickup or delivery date.');
    if (!isTime(time)) return badRequest('Please select a valid time (Eastern).');
    if (!isUuid(requestId)) return badRequest('Order request ID is invalid. Please reload the page and try again.');
    if (b.fulfillment !== 'pickup' && b.fulfillment !== 'delivery') return badRequest('Choose pickup or delivery');
    if (b.fulfillment === 'delivery' && address.length < 8) return badRequest('Delivery address required');
    if (!Array.isArray(b.items) || b.items.length < 1 || b.items.length > 30) return badRequest('Invalid cart');
    const seen = new Set<string>(), requested: { slug: string; quantity: number }[] = [];
    for (const item of b.items) {
      if (!item || typeof item !== 'object') return badRequest('Invalid item');
      const slug = str(item.slug, 100), quantity = int(item.quantity, 1, 50);
      if (!/^[a-z0-9-]{2,100}$/.test(slug) || quantity === null || seen.has(slug)) return badRequest('Invalid or duplicate item');
      seen.add(slug); requested.push({ slug, quantity });
    }
    const db = await mongoDb();
    const orders = db.collection<OrderDoc>('orders');
    const previous = await orders.findOne({ client_request_id: requestId });
    if (previous) return NextResponse.json({ order: { number: previous.order_number, totalCents: previous.total_cents, deliveryFeeCents: previous.delivery_fee_cents } });
    await rateLimit(request, 'order', 10, 60);
    const s = await db.collection<SettingsDoc>('settings').findOne({ _id: 'store' });
    const settings = { ...defaultSettings, ...s };
    if (!settings.ordering_enabled) return badRequest('Online ordering is currently paused', 503);
    if (b.fulfillment === 'delivery' && !settings.delivery_enabled) return badRequest('Delivery is unavailable', 422);
    const products = await db.collection<ProductDoc>('products').find({ slug: { $in: requested.map(i => i.slug) }, is_available: true }).toArray();
    if (products.length !== requested.length) return badRequest('Some items are unavailable', 422);
    const bySlug = new Map(products.map(p => [p.slug, p]));
    const requestedMs = easternDateTimeMs(date, time);
    if (requestedMs === null) return badRequest('Invalid local date or time', 422);
    // Kitchen reviews availability manually; reject only past requested times.
    if (requestedMs <= Date.now()) return badRequest('Please choose a future date and time', 422);
    const items = requested.map(i => { const p = bySlug.get(i.slug)!; return { product_slug_snapshot: p.slug, product_name_snapshot: p.name, unit_label_snapshot: p.unit_label, quantity: i.quantity, unit_price_cents: p.price_cents, line_total_cents: p.price_cents * i.quantity }; });
    const subtotal = items.reduce((sum, i) => sum + i.line_total_cents, 0);
    if (b.fulfillment === 'delivery' && subtotal < settings.delivery_minimum_cents) return badRequest('Delivery minimum not met', 422);
    const fee = b.fulfillment === 'delivery' ? settings.default_delivery_fee_cents : 0;
    const counter = await db.collection<{ _id: string; value: number }>('counters').findOneAndUpdate({ _id: 'order' }, { $inc: { value: 1 } }, { upsert: true, returnDocument: 'after' });
    if (!counter) throw new Error('Order counter unavailable');
    const order: OrderDoc = { client_request_id: requestId, order_number: counter.value,
      customer_name: name, customer_phone: phone, fulfillment: b.fulfillment, requested_date: date, requested_time: time,
      delivery_address: b.fulfillment === 'delivery' ? address : null, customer_notes: notes,
      status: 'pending', payment_status: 'unpaid', subtotal_cents: subtotal, delivery_fee_cents: fee,
      total_cents: subtotal + fee, order_items: items, created_at: new Date(), updated_at: new Date() };
    try { await orders.insertOne(order); }
    catch (e) {
      if (e && typeof e === 'object' && 'code' in e && e.code === 11000) {
        const existing = await orders.findOne({ client_request_id: requestId });
        if (existing) return NextResponse.json({ order: { number: existing.order_number, totalCents: existing.total_cents, deliveryFeeCents: existing.delivery_fee_cents } });
      }
      throw e;
    }
    await Promise.allSettled([notifyOwnerNewOrder(order), notifyAdminDevices(order.order_number)]);
    return NextResponse.json({ order: { number: order.order_number, totalCents: order.total_cents, deliveryFeeCents: fee, status: 'pending' } }, { status: 201, headers: { 'Cache-Control': 'no-store' } });
  } catch (e) { return jsonError(e, 'Unable to submit order request'); }
}

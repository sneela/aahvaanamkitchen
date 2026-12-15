import 'server-only';
import webpush from 'web-push';
import { mongoDb } from '@/lib/mongodb/client';
import { randomUUID } from 'node:crypto';
import { ObjectId, type WithId } from 'mongodb';
import { isTrustedPushEndpoint } from './push-endpoint';
type PushSubscriptionDoc = { endpoint: string; keys: { p256dh: string; auth: string } };

export async function notifyAdminDevices(orderNumber: number, retryDeviceIds?: string[]) {
  const publicKey = process.env.VAPID_PUBLIC_KEY;
  const privateKey = process.env.VAPID_PRIVATE_KEY;
  const contact = process.env.VAPID_SUBJECT;
  if (!publicKey || !privateKey || !contact) return;
  webpush.setVapidDetails(contact, publicKey, privateKey);
  const db = await mongoDb();
  const deliveries = db.collection<{ _id: string; state: string; leaseUntil: Date; token: string; attempts: number; updatedAt: Date }>('push_deliveries');
  const subscriptions = db.collection<PushSubscriptionDoc>('push_subscriptions');
  // Stream in bounded batches rather than silently dropping devices after 25.
  const cursor = subscriptions.find(retryDeviceIds ? { _id: { $in: retryDeviceIds.filter(id => /^[a-f0-9]{24}$/i.test(id)).map(id => new ObjectId(id)) } } : {}).batchSize(10);
  const send = async (sub: WithId<PushSubscriptionDoc>) => {
    if (!sub) return;
    if (!isTrustedPushEndpoint(sub.endpoint)) {
      await subscriptions.deleteOne({ _id: sub._id, endpoint: sub.endpoint });
      return;
    }
    if (retryDeviceIds && !retryDeviceIds.includes(String(sub._id))) return;
    const id = orderNumber + ':' + String(sub._id);
    const token = randomUUID();
    const now = new Date();
    try {
      const claim = await deliveries.findOneAndUpdate(
        { _id: id, state: { $nin: ['sent', 'expired', 'failed'] }, leaseUntil: { $lte: now }, attempts: { $lt: 3 } },
        { $set: { state: 'sending', token, leaseUntil: new Date(now.getTime() + 60000), updatedAt: now }, $inc: { attempts: 1 } },
        { upsert: true, returnDocument: 'after' }
      );
      if (!claim) return;
      const finish = async (state: string) => deliveries.updateOne({ _id: id, token }, { $set: { state, leaseUntil: new Date(state === 'retry' ? Date.now() + 60000 * claim.attempts : 0), updatedAt: new Date() } });
      try {
        await webpush.sendNotification({ endpoint: sub.endpoint, keys: sub.keys },
          JSON.stringify({ body: 'New order #' + orderNumber + ' received. Open the admin dashboard.', tag: 'order-' + orderNumber }),
          { TTL: 3600, timeout: 5000 });
        await finish('sent');
      } catch (error: unknown) {
        const status = (error as { statusCode?: number } | null)?.statusCode;
        if (status === 404 || status === 410) {
          await subscriptions.deleteOne({ _id: sub._id, endpoint: sub.endpoint });
          await finish('expired');
        } else {
          const retryable = !status || status === 429 || status >= 500;
          await finish(retryable && claim.attempts < 3 ? 'retry' : 'failed');
          console.error('Web push delivery failed', status || 'unknown');
        }
      }
    } catch (error: unknown) {
      // A concurrent claim or terminal delivery already owns this unique ID.
      if ((error as { code?: number } | null)?.code !== 11000) console.error('Web push delivery bookkeeping failed');
    }
  };
  let batch: Promise<void>[] = [];
  for await (const sub of cursor) {
    batch.push(send(sub));
    if (batch.length === 10) { await Promise.allSettled(batch); batch = []; }
  }
  await Promise.allSettled(batch);
}

/** Process a bounded set of due deliveries; safe to invoke concurrently.
 * A provider acceptance followed by a database failure can still cause a duplicate.
 */
export async function retryPendingAdminPush() {
  if (!process.env.VAPID_PUBLIC_KEY || !process.env.VAPID_PRIVATE_KEY || !process.env.VAPID_SUBJECT) return;
  const db = await mongoDb();
  const now = new Date();
  const pending = await db.collection<{ _id: string; state: string; leaseUntil: Date; attempts: number; updatedAt: Date }>('push_deliveries')
    .find({ state: { $in: ['retry', 'sending'] }, leaseUntil: { $lte: now }, attempts: { $lt: 3 }, updatedAt: { $gte: new Date(now.getTime() - 86400000) } })
    .sort({ leaseUntil: 1 }).limit(20).toArray();
  const groups = new Map<number, string[]>();
  for (const row of pending) {
    const separator = row._id.indexOf(':');
    const number = Number(row._id.slice(0, separator));
    if (separator < 1 || !Number.isSafeInteger(number) || number < 1) continue;
    const devices = groups.get(number) ?? [];
    devices.push(row._id.slice(separator + 1));
    groups.set(number, devices);
  }
  for (const [number, devices] of groups) {
    // Revoked subscriptions must not keep occupying the bounded retry queue.
    const validIds = devices.filter(id => /^[a-f0-9]{24}$/i.test(id)).map(id => new ObjectId(id));
    const active = await db.collection<PushSubscriptionDoc>('push_subscriptions')
      .find({ _id: { $in: validIds } }).project({ _id: 1 }).toArray();
    const activeIds = new Set(active.map(sub => String(sub._id)));
    const revoked = devices.filter(id => !activeIds.has(id)).map(id => number + ':' + id);
    if (revoked.length) await db.collection<{ _id: string; state: string; leaseUntil: Date; updatedAt: Date }>('push_deliveries')
      .updateMany({ _id: { $in: revoked }, state: { $in: ['retry', 'sending'] }, leaseUntil: { $lte: now } },
        { $set: { state: 'expired', updatedAt: new Date() } });
    if (activeIds.size) await notifyAdminDevices(number, [...activeIds]);
  }
}

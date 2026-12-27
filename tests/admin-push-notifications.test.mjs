import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createECDH, randomUUID } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { ObjectId } from 'mongodb';
import { isTrustedPushEndpoint } from '../lib/notifications/push-endpoint.ts';

const source = readFileSync(new URL('../lib/notifications/web-push.ts', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
const keyPair = () => {
  const pair = createECDH('prime256v1');
  pair.generateKeys();
  return { VAPID_PUBLIC_KEY: pair.getPublicKey().toString('base64url'), VAPID_PRIVATE_KEY: pair.getPrivateKey().toString('base64url'), VAPID_SUBJECT: 'mailto:admin@example.test' };
};
function setup(env = keyPair(), failure) {
  const calls = [], endpoint = 'https://fcm.googleapis.com/fcm/send/test-device';
  const sub = { _id: new ObjectId(), endpoint, keys: { p256dh: 'test', auth: 'test' } };
  let saved = true;
  const subscriptions = {
    findOne: async query => saved && query.endpoint === endpoint ? sub : null,
    deleteOne: async query => { calls.push(['delete', query.endpoint]); saved = false; },
    find: () => ({ batchSize: () => ({ async *[Symbol.asyncIterator]() { if (saved) yield sub; } }) }),
  };
  const deliveries = {
    findOneAndUpdate: async () => ({ attempts: 1 }),
    updateOne: async (_query, update) => calls.push(['state', update.$set.state]),
  };
  const modules = {
    'server-only': {},
    'web-push': { default: {
      setVapidDetails: () => calls.push(['configure']),
      sendNotification: async (subscription, payload, options) => {
        calls.push(['send', subscription.endpoint, JSON.parse(payload), options]);
        if (failure) throw { statusCode: failure };
      },
    } },
    '@/lib/mongodb/client': { mongoDb: async () => ({ collection: name => name === 'push_subscriptions' ? subscriptions : deliveries }) },
    'node:crypto': { createECDH, randomUUID },
    mongodb: { ObjectId },
    './push-endpoint': { isTrustedPushEndpoint },
  };
  const exports = {};
  runInNewContext(compiled, { exports, require: name => modules[name], process: { env }, Buffer, URL, console: { warn() {}, error() {} } });
  return { api: exports, calls, endpoint };
}

test('push configuration distinguishes missing, mismatched and valid VAPID keys without exposing secrets', () => {
  assert.equal(setup({}).api.adminPushConfiguration().reason, 'missing');
  const env = keyPair();
  const invalid = setup({ ...env, VAPID_PRIVATE_KEY: keyPair().VAPID_PRIVATE_KEY }).api.adminPushConfiguration();
  assert.equal(invalid.reason, 'invalid');
  assert.equal(invalid.configured, false);
  assert.equal(setup({ ...env, VAPID_SUBJECT: 'https://localhost' }).api.adminPushConfiguration().configured, false);
  const valid = setup(env).api.adminPushConfiguration();
  assert.equal(valid.configured, true);
  assert.equal(valid.publicKey, env.VAPID_PUBLIC_KEY);
  assert.ok(!JSON.stringify(valid).includes(env.VAPID_PRIVATE_KEY));
});
test('test notification sends only to a registered trusted endpoint', async () => {
  const { api, calls, endpoint } = setup();
  assert.equal((await api.sendTestAdminPush('https://evil.example')).status, 422);
  assert.equal((await api.sendTestAdminPush('https://fcm.googleapis.com/absent')).status, 404);
  assert.equal(calls.filter(c => c[0] === 'send').length, 0);
  assert.equal((await api.sendTestAdminPush(endpoint)).ok, true);
  const send = calls.find(c => c[0] === 'send');
  assert.equal(send[1], endpoint);
  assert.match(send[2].body, /Test notification/);
  assert.equal(send[3].urgency, 'high');
});
test('expired device is removed; provider auth error reports repair without removing the device', async () => {
  const expired = setup(keyPair(), 410);
  assert.equal((await expired.api.sendTestAdminPush(expired.endpoint)).status, 410);
  assert.ok(expired.calls.some(c => c[0] === 'delete'));
  const rejected = setup(keyPair(), 403);
  const result = await rejected.api.sendTestAdminPush(rejected.endpoint);
  assert.equal(result.status, 502);
  assert.match(result.error, /VAPID/);
  assert.ok(!rejected.calls.some(c => c[0] === 'delete'));
});
test('new customer order sends a high-urgency notification with its unique order tag', async () => {
  const { api, calls, endpoint } = setup();
  await api.notifyAdminDevices(104);
  const sent = calls.find(c => c[0] === 'send');
  assert.equal(sent[1], endpoint);
  assert.equal(sent[2].tag, 'order-104');
  assert.equal(sent[3].urgency, 'high');
  assert.ok(calls.some(c => c[0] === 'state' && c[1] === 'sent'));
});
test('device UI requests permission before awaiting worker registration and verifies server registration', () => {
  const ui = readFileSync(new URL('../app/admin/push-settings.tsx', import.meta.url), 'utf8');
  const enable = ui.slice(ui.indexOf('async function enable('), ui.indexOf('async function disable('));
  assert.ok(enable.indexOf('await Notification.requestPermission()') < enable.indexOf('await activeRegistration()'));
  assert.match(ui, /await pushRequest\('POST', subscription\.toJSON\(\)\)/);
  assert.match(ui, /matchesKey\(subscription, d\.publicKey\)/);
  assert.match(ui, /await subscription\.unsubscribe\(\)/);
  assert.match(ui, /await pushRequest\('PATCH', \{ endpoint: subscription\.endpoint \}\)/);
  const route = readFileSync(new URL('../app/api/admin/push/route.ts', import.meta.url), 'utf8');
  assert.match(route, /export async function PATCH[\s\S]*?await requireAdmin\(\)[\s\S]*?await parseBody\(request, 4096\)[\s\S]*?await sendTestAdminPush\(body\.endpoint\)/);
});

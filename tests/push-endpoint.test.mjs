import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isTrustedPushEndpoint } from '../lib/notifications/push-endpoint.ts';

test('accepts supported browser push providers', () => {
  for (const endpoint of ['https://fcm.googleapis.com/fcm/send/example', 'https://web.push.apple.com/Q/example', 'https://updates.push.services.mozilla.com/wpush/v2/example']) assert.equal(isTrustedPushEndpoint(endpoint), true);
});
test('rejects arbitrary, local, disguised and malformed endpoints', () => {
  for (const endpoint of [null, '', 'http://fcm.googleapis.com/a', 'https://localhost/a', 'https://127.0.0.1/a', 'https://169.254.169.254/a', 'https://fcm.googleapis.com.evil.example/a', 'https://fcm.googleapis.com@evil.example/a', 'https://user@fcm.googleapis.com/a', 'https://fcm.googleapis.com:8443/a', 'https://evilpush.apple.com/a', 'https://fcm.googleapis.com/a#fragment']) assert.equal(isTrustedPushEndpoint(endpoint), false, String(endpoint));
});

'use client';
import { useEffect, useState } from 'react';
function decodeKey(base64: string) {
  const padded = (base64 + '='.repeat((4 - base64.length % 4) % 4)).replace(/-/g, '+').replace(/_/g, '/');
  return Uint8Array.from(atob(padded), c => c.charCodeAt(0));
}
function matchesKey(sub: PushSubscription, key: string) {
  const current = sub.options.applicationServerKey;
  if (!current) return false;
  const bytes = new Uint8Array(current), expected = decodeKey(key);
  return bytes.length === expected.length && bytes.every((byte, index) => byte === expected[index]);
}
function supportedBrowser() {
  return typeof window !== 'undefined' && window.isSecureContext && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
}
async function pushRequest(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', body?: unknown) {
  const response = await fetch('/api/admin/push', { method, cache: 'no-store',
    ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) });
  const data = await response.json();
  if (!response.ok) throw Object.assign(new Error(data.error || 'Notification request failed.'), { status: response.status });
  return data;
}
async function activeRegistration() {
  const registration = await navigator.serviceWorker.register('/order-push-sw.js', { scope: '/' });
  if (registration.active) return registration;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      navigator.serviceWorker.ready,
      new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error('Notification service could not start. Reload the app and try again.')), 15000); }),
    ]);
  } finally { clearTimeout(timeout); }
}
export default function PushSettings() {
  const [supported, setSupported] = useState(false);
  const [configured, setConfigured] = useState(false);
  const [key, setKey] = useState('');
  const [enabled, setEnabled] = useState(false);
  const [busy, setBusy] = useState(true);
  const [message, setMessage] = useState('');
  useEffect(() => {
    let live = true;
    const available = supportedBrowser();
    setSupported(available);
    async function check() {
      try {
        const d = await pushRequest('GET');
        if (!live) return;
        setConfigured(Boolean(d.configured)); setKey(d.publicKey || '');
        if (!available) return;
        if (!d.configured) { setMessage(d.reason === 'invalid' ? 'Server VAPID keys or subject are invalid. Check Netlify Functions configuration.' : 'Server push is not configured. Check Netlify Functions configuration.'); return; }
        if (Notification.permission !== 'granted') return;
        const registration = await navigator.serviceWorker.getRegistration('/');
        const subscription = await registration?.pushManager.getSubscription();
        if (!subscription || !live) return;
        if (!matchesKey(subscription, d.publicKey)) {
          setMessage('The phone has an outdated notification key. Repair notifications to reconnect.'); return;
        }
        // Restore a lost server registration without asking for permission again.
        await pushRequest('POST', { ...subscription.toJSON(), syncOnly: true });
        if (live) setEnabled(true);
      } catch (e) { if (live) setMessage(e instanceof Error ? e.message : 'Unable to check notification settings.'); }
      finally { if (live) setBusy(false); }
    }
    void check();
    return () => { live = false; };
  }, []);
  async function enable(repair = false) {
    setBusy(true); setMessage('');
    try {
      if (Notification.permission === 'denied') throw Error('Notifications are blocked in device settings.');
      // iOS requires the permission request to run directly in the button gesture,
      // before waiting for service-worker registration or any HTTP request.
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') throw Error('Notification permission was not granted.');
      const registration = await activeRegistration();
      let subscription = await registration.pushManager.getSubscription();
      if (subscription && (repair || !matchesKey(subscription, key))) {
        await pushRequest('DELETE', { endpoint: subscription.endpoint });
        await subscription.unsubscribe();
        setEnabled(false);
        subscription = null;
      }
      subscription ??= await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: decodeKey(key) });
      await pushRequest('POST', subscription.toJSON());
      setEnabled(true); setMessage('Device registered. Send a test notification to verify delivery.');
    } catch (e) { setEnabled(false); setMessage(e instanceof Error ? e.message : 'Unable to enable notifications.'); }
    finally { setBusy(false); }
  }
  async function disable() {
    setBusy(true); setMessage('');
    try {
      const registration = await navigator.serviceWorker.getRegistration('/');
      const subscription = await registration?.pushManager.getSubscription();
      if (subscription) {
        await pushRequest('DELETE', { endpoint: subscription.endpoint });
        await subscription.unsubscribe();
      }
      setEnabled(false); setMessage('Notifications disabled on this device.');
    } catch (e) { setMessage(e instanceof Error ? e.message : 'Unable to disable notifications.'); }
    finally { setBusy(false); }
  }
  async function test() {
    setBusy(true); setMessage('');
    try {
      const registration = await navigator.serviceWorker.getRegistration('/');
      const subscription = await registration?.pushManager.getSubscription();
      if (!subscription) { setEnabled(false); throw Error('No device subscription. Enable or repair notifications.'); }
      await pushRequest('PATCH', { endpoint: subscription.endpoint });
      setMessage('Test accepted by the push provider. Check your phone notification tray.');
    } catch (e) {
      if ((e as { status?: number })?.status === 410 || (e as { status?: number })?.status === 404) setEnabled(false);
      setMessage(e instanceof Error ? e.message : 'Unable to send test notification.');
    } finally { setBusy(false); }
  }
  return <section className="admin-card"><h3>New order notifications</h3><p>Enable separately on each owner’s phone. On iPhone, add the site to your Home Screen and open it there. On Android, use Chrome. Use the same website address each time.</p>
    {busy && !key ? <p>Checking notification settings…</p> : !supported ? <p>Push notifications are not supported in this browser. On iPhone, open the Home Screen app.</p> : !configured ? <p>Server push configuration is required.</p> : <>
      <p>Device: <strong>{enabled ? 'Registered' : 'Not registered'}</strong></p>
      {!enabled && <button type="button" className="secondary" disabled={busy} onClick={() => void enable()}>Enable notifications on this device</button>}
      <button type="button" className="secondary" disabled={busy} onClick={() => void enable(true)}>Repair notifications</button>
      {enabled && <><button type="button" className="secondary" disabled={busy} onClick={() => void test()}>Send test notification</button>
      <button type="button" className="secondary" disabled={busy} onClick={() => void disable()}>Disable notifications on this device</button></>}
    </>}
    {message && <p role="status">{message}</p>}
  </section>;
}

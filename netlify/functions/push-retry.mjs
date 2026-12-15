// Scheduled functions run on published deploys, not deploy previews.
export const config = { schedule: '*/5 * * * *' };

export default async function () {
  const secret = process.env.PUSH_RETRY_SECRET;
  const origin = process.env.URL;
  if (!secret || secret.length < 32 || !origin) {
    console.warn('Push retry scheduler not configured');
    return new Response(null, { status: 204 });
  }
  const url = new URL('/api/internal/push-retry', origin);
  if (url.protocol !== 'https:') throw new Error('HTTPS required for retry scheduler');
  const response = await fetch(url, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + secret },
    redirect: 'error',
    signal: AbortSignal.timeout(25000),
  });
  if (!response.ok) throw new Error('Push retry endpoint returned ' + response.status);
  return new Response(null, { status: 204 });
}

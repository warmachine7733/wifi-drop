import * as webpush from 'web-push';

/** Runs several Redis commands in one request and returns their results. */
export async function redis(commands) {
  const res = await fetch(`${process.env.KV_REST_API_URL}/pipeline`, {
    method: 'POST',
    headers: { authorization: `Bearer ${process.env.KV_REST_API_TOKEN}` },
    body: JSON.stringify(commands),
  });
  if (!res.ok) throw new Error(`Redis answered ${res.status}`);
  return (await res.json()).map(({ result, error }) => {
    if (error) throw new Error(`Redis: ${error}`);
    return result;
  });
}

/** Returns "sent", "gone" when the device turned notifications off, or "failed". */
export async function push(subscription, payload) {
  try {
    await webpush.sendNotification(subscription, JSON.stringify(payload), {
      TTL: 600,
      urgency: 'high',
      timeout: 8000,
      vapidDetails: {
        subject: `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL || 'localhost'}`,
        publicKey: process.env.VAPID_PUBLIC_KEY,
        privateKey: process.env.VAPID_PRIVATE_KEY,
      },
    });
    return 'sent';
  } catch (err) {
    if (err.statusCode === 404 || err.statusCode === 410) return 'gone';
    console.error('Push failed:', err.statusCode ?? err.message, String(err.body ?? '').slice(0, 200));
    return 'failed';
  }
}

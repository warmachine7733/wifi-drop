import { createApi, ApiError } from '../lib/api.js';
import { redis, push } from '../lib/services.js';

const handle = createApi({ redis, push, vapidKey: process.env.VAPID_PUBLIC_KEY });
const headers = { 'Cache-Control': 'no-store' };

export async function POST(request) {
  try {
    const text = await request.text();
    if (text.length > 40_000) throw new ApiError(413, 'Too large');
    let body;
    try { body = JSON.parse(text); } catch { throw new ApiError(400, 'Bad request'); }
    return Response.json(await handle(body, request.headers.get('x-real-ip') ?? 'unknown'), { headers });
  } catch (err) {
    if (err instanceof ApiError) return Response.json({ error: err.message }, { status: err.status, headers });
    console.error(err);
    return Response.json({ error: 'Something went wrong. Try again.' }, { status: 500, headers });
  }
}

// On iPhone a Home Screen app starts with empty storage, so its start address carries the group.
export function GET(request) {
  const room = new URL(request.url, 'http://localhost').searchParams.get('h') ?? '';
  const icon = (size, purpose) => ({ src: `/icon-${size}.png`, sizes: `${size}x${size}`, type: 'image/png', purpose });
  return Response.json({
    id: '/',
    name: 'WiFi Drop',
    short_name: 'WiFi Drop',
    description: 'Send photos and files straight to your other devices',
    start_url: /^[0-9a-f]{32}$/.test(room) ? `/?h=${room}` : '/',
    scope: '/',
    display: 'standalone',
    background_color: '#0a4a38',
    theme_color: '#0a4a38',
    icons: [icon(192, 'any'), icon(512, 'any'), icon(512, 'maskable')],
  }, { headers: { 'Content-Type': 'application/manifest+json', 'Cache-Control': 'no-store' } });
}

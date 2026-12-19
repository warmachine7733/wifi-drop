// Runs before the page is drawn: iPhones may read the manifest early, and it is how "Add to Home Screen" keeps the scanned code.
(() => {
  const code = /^#pair=([0-9a-f]{64})$/.exec(location.hash)?.[1] ?? localStorage.paired;
  const link = document.createElement('link');
  link.rel = 'manifest';
  link.href = code ? `/api/manifest?pair=${code}` : '/manifest.webmanifest';
  document.head.append(link);
})();

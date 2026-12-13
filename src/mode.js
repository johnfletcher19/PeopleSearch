// Keep the public site safely in preview until an operator enables production.
export function isDemoMode(search, productionReady, hostname) {
  const params = new URLSearchParams(search);
  if (params.get('demo') === '1') return true;
  const local = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(hostname);
  if (local && params.get('emulator') === '1') return false;
  return productionReady !== true;
}

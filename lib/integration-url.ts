export function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') end--;
  return value.slice(0, end);
}

export function integrationRequestUrl(value: string): URL {
  const url = new URL(value.trim());
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password || url.href.includes('#')) {
    throw new Error('Integration URL must use HTTP or HTTPS without credentials or a fragment.');
  }
  const allowed = process.env.INTEGRATION_ALLOWED_ORIGINS?.trim();
  if (allowed && !allowed.split(',').some((entry) => entry.trim() === url.origin)) {
    throw new Error('Integration origin is not allowed by server configuration.');
  }
  return url;
}

export function normalizeIntegrationBase(value: string): string {
  const url = integrationRequestUrl(value);
  if (url.href.includes('?')) {
    throw new Error('Integration base URL must not contain a query or fragment.');
  }
  return stripTrailingSlashes(url.href);
}
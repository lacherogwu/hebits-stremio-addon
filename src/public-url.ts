export function parsePublicUrl(configured: string | undefined): string | undefined {
  if (!configured) return undefined;
  const url = new URL(configured);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('HEBITS_PUBLIC_URL must be an HTTPS base URL without credentials, query or fragment');
  }
  return url.href.replace(/\/+$/, '');
}

export function addonBaseUrl(publicUrl: string | undefined, host: string | undefined, token: string): string {
  return `${publicUrl || `http://${host}`}/${token}`;
}

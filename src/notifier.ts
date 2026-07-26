export type NtfyPriority = 'min' | 'low' | 'default' | 'high' | 'urgent';

export interface NtfyOptions {
  server: string;
  topic: string;
  token?: string;
  priority: NtfyPriority;
}

export interface Notification {
  title: string;
  message: string;
  priority?: NtfyPriority;
  tags?: string[];
  clickUrl?: string;
}

/**
 * HTTP header values must be single-line latin-1. Collapse newlines (which would
 * otherwise permit header injection) and replace anything outside printable ASCII —
 * the site's own labels contain an en dash.
 */
function headerSafe(value: string): string {
  return value
    .replace(/[\r\n]+/g, ' ')
    .replace(/[^\x20-\x7E]/g, '?')
    .slice(0, 200);
}

export async function sendNtfy(
  opts: NtfyOptions,
  n: Notification,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const url = `${opts.server.replace(/\/+$/, '')}/${opts.topic}`;

  const headers: Record<string, string> = {
    'Content-Type': 'text/plain; charset=utf-8',
    Title: headerSafe(n.title),
    Priority: n.priority ?? opts.priority,
  };
  if (n.tags && n.tags.length > 0) headers['Tags'] = n.tags.join(',');
  if (n.clickUrl) headers['Click'] = n.clickUrl;
  if (opts.token) headers['Authorization'] = `Bearer ${opts.token}`;

  const res = await fetchImpl(url, { method: 'POST', headers, body: n.message });
  if (!res.ok) {
    throw new Error(`ntfy request to ${url} failed: ${res.status} ${res.statusText}`);
  }
}

import { apiUrl } from './runtimeUrls';

export async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const resp = await fetch(apiUrl(path), {
    credentials: 'include',
    ...init,
    headers: {
      ...(init?.body && !(init.body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}),
      ...init?.headers,
    },
  });
  if (!resp.ok) {
    let msg = `HTTP ${resp.status}`;
    try {
      const err = (await resp.json()) as { message?: string; error?: string };
      msg = err.message || err.error || msg;
    } catch {
      // keep status text
    }
    throw new Error(msg);
  }
  return (await resp.json()) as T;
}

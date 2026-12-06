import { apiUrl, getSessionToken } from './runtimeUrls';

export async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const token = getSessionToken();
  const headers = new Headers(init?.headers);
  if (init?.body && !(init.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  if (token && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  const resp = await fetch(apiUrl(path), {
    credentials: 'include',
    ...init,
    headers,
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

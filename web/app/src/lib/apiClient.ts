import { apiUrl, getSessionToken } from './runtimeUrls';

export class ApiError extends Error {
  readonly status: number;
  readonly code: string | null;
  readonly category: string | null;
  readonly reason: string | null;
  readonly upstreamMessage: string | null;
  readonly data: Record<string, unknown> | null;

  constructor(message: string, status: number, payload: Record<string, unknown> | null = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = typeof payload?.error === 'string' ? payload.error : null;
    this.category = typeof payload?.category === 'string' ? payload.category : this.code;
    this.reason = typeof payload?.reason === 'string' ? payload.reason : null;
    this.upstreamMessage = typeof payload?.upstreamMessage === 'string' ? payload.upstreamMessage : null;
    this.data = payload;
  }
}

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
    let payload: Record<string, unknown> | null = null;
    try {
      payload = (await resp.json()) as Record<string, unknown>;
      if (typeof payload.message === 'string' && payload.message) msg = payload.message;
      else if (typeof payload.error === 'string' && payload.error) msg = payload.error;
    } catch {
      // keep status text
    }
    throw new ApiError(msg, resp.status, payload);
  }
  return (await resp.json()) as T;
}

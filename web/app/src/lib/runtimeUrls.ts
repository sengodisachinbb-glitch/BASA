function trimTrailingSlash(url: string | undefined | null): string {
  return (url ?? '').trim().replace(/\/+$/, '');
}

/**
 * Optional external persistent backend origin (e.g. `https://basa-api.onrender.com`
 * or `https://basa-api.up.railway.app`) when the Vite frontend is hosted on Vercel.
 * Empty string (`""`) keeps same-origin relative URLs (`/api/...`) for `npm run dev`
 * and unified Node deployments (`npm start`).
 */
export const API_BASE_URL = trimTrailingSlash(import.meta.env.VITE_API_BASE_URL);

/** Optional dedicated WebSocket origin for Listen Together; defaults to `API_BASE_URL`. */
export const WS_BASE_URL = trimTrailingSlash(import.meta.env.VITE_WS_BASE_URL) || API_BASE_URL;

const SESSION_TOKEN_KEY = 'basa:session-token';

export function getSessionToken(): string | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage.getItem(SESSION_TOKEN_KEY) : null;
  } catch {
    return null;
  }
}

export function setSessionToken(token: string): void {
  try {
    if (typeof localStorage !== 'undefined' && token) localStorage.setItem(SESSION_TOKEN_KEY, token);
  } catch {}
}

export function clearSessionToken(): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.removeItem(SESSION_TOKEN_KEY);
  } catch {}
}

/** Resolves an API or stream path against `VITE_API_BASE_URL` when split-hosted. */
export function apiUrl(pathOrUrl: string): string {
  if (/^https?:\/\//i.test(pathOrUrl) || pathOrUrl.startsWith('blob:') || pathOrUrl.startsWith('data:')) {
    return pathOrUrl;
  }
  if (!API_BASE_URL) return pathOrUrl;
  return pathOrUrl.startsWith('/') ? `${API_BASE_URL}${pathOrUrl}` : `${API_BASE_URL}/${pathOrUrl}`;
}

/** Resolves the default Listen Together server origin for HTTP + WebSocket sync. */
export function partyServerOrigin(): string {
  if (WS_BASE_URL) return WS_BASE_URL;
  if (typeof window !== 'undefined' && window.location?.origin) return window.location.origin;
  return '';
}

/**
 * True when an `<audio>` URL points at our external API backend across origins.
 * Web Audio (`MediaElementAudioSourceNode`) requires matching CORS attributes to read samples.
 */
export function isCrossOriginApiUrl(url: string): boolean {
  if (!API_BASE_URL || typeof window === 'undefined') return false;
  try {
    const resolved = new URL(url, window.location.href);
    const apiOrigin = new URL(API_BASE_URL, window.location.href).origin;
    return resolved.origin === apiOrigin && resolved.origin !== window.location.origin;
  } catch {
    return false;
  }
}

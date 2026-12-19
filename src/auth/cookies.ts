/**
 * Dashboard session cookie helpers.
 * Cookie: pipeg_session=<ppsg_token>; HttpOnly; Secure; SameSite=None; Path=/
 * SameSite=None is required because Pi Gateway runs inside the Pi Browser iframe.
 */
export const SESSION_COOKIE_NAME = 'pipeg_session';
const SESSION_MAX_AGE_S = 7 * 24 * 60 * 60;

export function buildSessionCookie(token: string): string {
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; Secure; SameSite=None; Max-Age=${SESSION_MAX_AGE_S}`;
}

export function buildClearSessionCookie(): string {
  return `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; Secure; SameSite=None; Max-Age=0`;
}

export function readSessionCookie(cookieHeader: string | undefined): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const name = part.slice(0, idx).trim();
    if (name === SESSION_COOKIE_NAME) {
      const raw = part.slice(idx + 1).trim();
      try {
        return decodeURIComponent(raw) || null;
      } catch {
        return raw || null;
      }
    }
  }
  return null;
}

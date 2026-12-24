// ── Pi Auth Types ─────────────────────────────────────────────────────────────

export interface PiAuthResult {
  uid: string;
  username: string;
  accessToken: string;
}

export interface PiVerifyResponse {
  uid: string;
  username: string;
  roles: string[];
}

export interface Session {
  id: string;
  merchantId: string | null;  // null until linked to a merchant account
  piUid: string;
  piUsername: string;
  tier: 'free' | 'pro' | 'studio';
  createdAt: number;
  expiresAt: number;
}

export class AuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AuthError';
  }
}

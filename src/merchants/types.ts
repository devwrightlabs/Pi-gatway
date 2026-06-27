export type RateLimitTier = 'standard' | 'premium';
export type FeeModel = 'percentage' | 'subscription' | 'hybrid';
export type MerchantStatus = 'active' | 'suspended';

export interface Merchant {
  id: string;
  name: string;
  piPayeeUsername: string;
  webhookUrl: string | null;
  bufferOverride: number | null;
  rateLimitTier: RateLimitTier;
  feeModel: FeeModel;
  feeRate: number;
  subscriptionTier: string | null;
  status: MerchantStatus;
  createdAt: number;
  updatedAt: number;
}

export interface ApiKey {
  id: string;
  merchantId: string;
  keyHash: string;
  keyPrefix: string;
  keyType: 'public' | 'secret';
  status: 'active' | 'revoked';
  createdAt: number;
  revokedAt: number | null;
}

/** Returned once at creation time — raw key is never stored */
export interface KeyPair {
  publicKey: string;
  secretKey: string;
  publicKeyId: string;
  secretKeyId: string;
}

export interface Product {
  id: string;
  merchantId: string;
  ref: string;
  name: string;
  description: string | null;
  usdAmount: number;
  active: boolean;
  createdAt: number;
  updatedAt: number;
}

export class MerchantNotFoundError extends Error {
  constructor(id: string) {
    super(`Merchant ${id} not found`);
    this.name = 'MerchantNotFoundError';
  }
}

export class MerchantSuspendedError extends Error {
  constructor(id: string) {
    super(`Merchant ${id} is suspended`);
    this.name = 'MerchantSuspendedError';
  }
}

export class ProductNotFoundError extends Error {
  constructor(ref: string) {
    super(`Product '${ref}' not found`);
    this.name = 'ProductNotFoundError';
  }
}

export class InvalidApiKeyError extends Error {
  constructor() {
    super('Invalid or revoked API key');
    this.name = 'InvalidApiKeyError';
  }
}

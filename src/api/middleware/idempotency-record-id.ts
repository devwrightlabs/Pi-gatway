// No-migration tradeoff: store the request fingerprint in the existing idempotency_records.id.
// Mirrors cloudflare/idempotency-record-id.js.
export function encodeIdempotencyRecordId(id: string, fingerprint: string): string {
  return id + ':' + fingerprint;
}

export function parseIdempotencyRecordId(value: string): { id: string; fingerprint: string | null } {
  const separator = value.indexOf(':');
  if (separator === -1) return { id: value, fingerprint: null };
  return {
    id: value.slice(0, separator),
    fingerprint: value.slice(separator + 1) || null,
  };
}

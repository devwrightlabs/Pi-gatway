// No-migration tradeoff: store the request fingerprint in the existing idempotency_records.id.
// Mirrors src/api/middleware/idempotency-record-id.ts.
export function encodeIdempotencyRecordId(id, fingerprint) {
  return id + ':' + fingerprint;
}

export function parseIdempotencyRecordId(value) {
  const separator = value.indexOf(':');
  if (separator === -1) return { id: value, fingerprint: null };
  return {
    id: value.slice(0, separator),
    fingerprint: value.slice(separator + 1) || null,
  };
}

import { createHash } from 'node:crypto';

/**
 * Deterministically serializes an arbitrary JSON-compatible value with
 * lexicographically sorted object keys so equivalent payloads produce
 * identical byte sequences regardless of property insertion order.
 */
export function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }

  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalStringify(item)).join(',')}]`;
  }

  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();

  const entries = keys.map(
    (key) => `${JSON.stringify(key)}:${canonicalStringify(record[key])}`
  );

  return `{${entries.join(',')}}`;
}

/**
 * Computes a deterministic SHA-256 hex digest over the canonical JSON
 * representation of the provided payload.
 */
export function computeSnapshotId(payload: unknown): string {
  return createHash('sha256').update(canonicalStringify(payload)).digest('hex');
}

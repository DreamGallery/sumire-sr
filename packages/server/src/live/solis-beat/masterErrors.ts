export function invalid(field: string, reason: string): Error {
  return new Error(`invalid input${field ? ' ' + field : ''}: ${reason}`);
}

export function unsupported(rule: string, reason: string): Error {
  return new Error(`unsupported rule${rule ? ' ' + rule : ''}: ${reason}`);
}

const INT64_MIN = -(1n << 63n);
const INT64_MAX = (1n << 63n) - 1n;

/** A signed decimal token parsed with the same bounds as strconv.ParseInt. */
export function decimalInt64(token: string): bigint | undefined {
  if (!/^[+-]?\d+$/.test(token)) return undefined;
  const value = BigInt(token);
  return value >= INT64_MIN && value <= INT64_MAX ? value : undefined;
}

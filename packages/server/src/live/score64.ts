// JSON-backed player state uses decimal strings above Number.MAX_SAFE_INTEGER.
// The protobuf codec accepts either representation directly for an int64.
export type LiveInteger = number | string;

export function signedValue(value: bigint): LiveInteger {
  if (BigInt.asIntN(64, value) !== value) throw new RangeError('Live value exceeds int64');
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : value.toString();
}

export function score64(value: unknown): bigint {
  if (value == null) return 0n;
  if (typeof value === 'number' && !Number.isSafeInteger(value)) throw new RangeError('Live score lost integer precision');
  if ((typeof value !== 'number' && typeof value !== 'string' && typeof value !== 'bigint') || !/^\d+$/.test(String(value))) {
    throw new RangeError('Live score must be a nonnegative integer');
  }
  const score = BigInt(value);
  if (score > 0x7fffffffffffffffn) throw new RangeError('Live score exceeds int64');
  return score;
}

export function scoreValue(value: unknown): LiveInteger {
  return signedValue(score64(value));
}

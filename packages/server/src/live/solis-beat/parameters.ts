import { invalid, unsupported } from './masterErrors.ts';

export const maxInt64 = (1n << 63n) - 1n;
export const maxInt32 = (1n << 31n) - 1n;

/** P001 has two separate binary64 floors, including at integer precision boundaries. */
export function computeCardParameter(value: bigint, ratio: bigint, rarityBonus: bigint): bigint {
  if (value < 0n || ratio < 0n || rarityBonus < 0n) throw invalid('P001', 'parameters must be nonnegative');
  if (ratio > maxInt32 || rarityBonus > maxInt32) throw invalid('P001', 'ratio and rarity bonus must fit source int32 fields');
  const product = value * ratio;
  if (product > maxInt64) throw unsupported('P001', 'int64 multiplication overflow');
  const first = Math.floor(Number(product) / 1000);
  const second = Math.floor(first * (Number(rarityBonus) / 1000));
  if (!Number.isFinite(second) || second >= 2 ** 63) throw unsupported('P001', 'result exceeds int64');
  return BigInt(second);
}

/** P002 floors a 96-bit Decimal product before adding the flat bonus. */
export function computeDeckParameter(base: bigint, permille: bigint, flat: bigint, cap: bigint): bigint {
  if (base < 0n || permille < 0n || flat < 0n || cap < 0n) throw invalid('P002', 'parameters must be nonnegative');
  const numerator = base * (1000n + (permille > cap ? cap : permille));
  if (numerator >= (1n << 96n)) throw unsupported('P002', 'intermediate multiplication exceeds Decimal coefficient');
  const result = numerator / 1000n + flat;
  if (result > maxInt64) throw unsupported('P002', 'result exceeds int64');
  return result;
}

export function computeAudienceCandidate(
  light: bigint, middle: bigint, heavy: bigint, lightWeight: bigint, middleWeight: bigint, heavyWeight: bigint, minimum: bigint,
): bigint {
  if (minimum < 0n) throw invalid('minimum audience', 'must be nonnegative');
  if (minimum > maxInt32) throw unsupported('audience candidate', 'minimum exceeds int32');
  let candidate = 0n;
  for (const [fans, weight] of [[light, lightWeight], [middle, middleWeight], [heavy, heavyWeight]]) {
    if (fans < 0n || weight < 0n) throw invalid('audience candidate', 'fans and weights must be nonnegative');
    const product = fans * weight;
    if (product > maxInt64) throw unsupported('audience candidate', 'weighted fan product exceeds int64');
    candidate += product / 1000n;
    if (candidate > maxInt32) throw unsupported('audience candidate', 'result exceeds int32');
  }
  return candidate < minimum ? minimum : candidate;
}

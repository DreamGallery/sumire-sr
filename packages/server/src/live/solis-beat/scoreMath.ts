import { invalid, unsupported } from './masterErrors.ts';
import type { ClientSkillRateEstimate } from './records.ts';

export { GoRand } from './random.ts';

export const lowComboScoreLimit = 150n;
export const clientSkillRateRuleVersion = 'client-skill-success-rate-v1';

const INT64_MIN = -(1n << 63n);
const INT64_MAX = (1n << 63n) - 1n;

function checkedInt64(rule: string, reason: string, value: bigint): bigint {
  if (value < INT64_MIN || value > INT64_MAX) throw unsupported(rule, reason);
  return value;
}

/** Truncation of a binary64 intermediate to the signed 64-bit scoring type. */
export function floatToInt64(value: number): bigint {
  if (value >= Number(INT64_MAX)) return INT64_MAX;
  if (value <= Number(INT64_MIN)) return INT64_MIN;
  return BigInt(Math.trunc(value));
}

export function skillScoreRateFromCombo(rate: bigint, priorCombo: bigint): bigint {
  return checkedInt64('skill score', 'effective rate exceeds int64', rate * (110n + priorCombo) / 110n);
}

/** Keep the entire product exact, truncate once, and only then apply the flat addition. */
export function floorPermilleProductWithFlat(rule: string, base: bigint, flat: bigint, ...factors: bigint[]): bigint {
  let numerator = base;
  let denominator = 1n;
  for (const factor of factors) {
    numerator *= factor;
    denominator *= 1000n;
  }
  return checkedInt64(rule, 'score exceeds int64', numerator / denominator + flat);
}

export function coreFanEffectiveRate(nominal: bigint, numerator: bigint, denominator: bigint): bigint {
  const product = BigInt.asIntN(64, 9n * nominal * numerator * numerator);
  return BigInt.asIntN(64, nominal + product / BigInt.asIntN(64, 5n * denominator * denominator));
}

export function lowComboEffectiveRate(combo: bigint, nominal: bigint, limit: bigint): bigint {
  if (limit <= 0n || combo >= limit) return nominal;
  const remaining = 1 - Number(combo) / Number(limit);
  return floatToInt64(Number(nominal) * (1 + 2 * (remaining * remaining)));
}

export function remainingStaminaScoreRate(nominal: bigint, remaining: bigint, maximum: bigint): bigint {
  if (nominal <= 0n || maximum <= 0n || remaining < 0n || remaining > maximum) {
    throw invalid('remaining stamina score', 'expected a positive rate and remaining stamina between zero and the positive maximum');
  }
  const denominator = 5n * maximum * maximum;
  const effective = nominal * (denominator + 4n * remaining * remaining) / denominator;
  return checkedInt64('remaining stamina score', 'effective remaining-stamina rate exceeds int64', effective);
}

// The reference arm64 build fuses multiply-adds in Go math.Log and in
// 1 + Log(x)*Log10E. A one-ulp change here is visible at large score rates.
const floatBits = new DataView(new ArrayBuffer(8));
const fractionMask = (1n << 52n) - 1n;

function binaryFraction(x: number): [bigint, number] {
  floatBits.setFloat64(0, x);
  const bits = floatBits.getBigUint64(0);
  const mantissa = (bits & fractionMask) | (1n << 52n);
  return [bits >> 63n ? -mantissa : mantissa, Number((bits >> 52n) & 0x7ffn) - 1075];
}

/** Single-rounded a*b+c for the finite, normal binary64 terms in the logarithm below. */
function fusedMultiplyAdd(a: number, b: number, c: number): number {
  if (a === 0 || b === 0) return c;
  if (c === 0) return a * b;
  const [ma, ea] = binaryFraction(a);
  const [mb, eb] = binaryFraction(b);
  const [mc, ec] = binaryFraction(c);
  const exponent = Math.min(ea + eb, ec);
  const product = (ma * mb) << BigInt(ea + eb - exponent);
  const addend = mc << BigInt(ec - exponent);
  return Number(product + addend) * 2 ** exponent;
}

// Polynomial and constants adapted from Go math/log.go (Go Authors' BSD
// license in random.ts), derived from FreeBSD msun e_log.c.
// Copyright (C) 1993 by Sun Microsystems, Inc. All rights reserved.
// Developed at SunPro, a Sun Microsystems, Inc. business.
// Permission to use, copy, modify, and distribute this software is freely
// granted, provided that this notice is preserved.
function staminaMultiplier(paid: number): number {
  let reduced = paid / 900;
  let exponent = 0;
  while (reduced >= Math.SQRT2) {
    reduced /= 2;
    exponent++;
  }
  const f = reduced - 1, s = f / (2 + f);
  const s2 = s * s, s4 = s2 * s2;
  const odd5 = fusedMultiplyAdd(s4, 0.1479819860511658591, 0.1818357216161805012);
  const odd3 = fusedMultiplyAdd(s4, odd5, 0.2857142874366239149);
  const odd = fusedMultiplyAdd(s4, odd3, 0.6666666666666735130);
  const even4 = fusedMultiplyAdd(s4, 0.1531383769920937332, 0.2222219843214978396);
  const even = fusedMultiplyAdd(s4, even4, 0.3999999999940941908);
  const remainder = fusedMultiplyAdd(s2, odd, s4 * even);
  const half = 0.5 * f;
  const correction = fusedMultiplyAdd(s, fusedMultiplyAdd(half, f, remainder), exponent * 1.9082149292705877e-10);
  const log = fusedMultiplyAdd(exponent, 0.6931471803691238, f - fusedMultiplyAdd(half, f, -correction));
  return fusedMultiplyAdd(log, Math.LOG10E, 1);
}

// Only the 8,099 integral stamina fees inside (900, 9000) use the logarithm.
const staminaMultipliers = new Float64Array(8099);

export function staminaScoreRate(nominal: bigint, paid: bigint): bigint {
  if (paid <= 900n) return nominal;
  if (paid >= 9000n) return BigInt.asIntN(64, 2n * nominal);
  const index = Number(paid) - 901;
  const multiplier = staminaMultipliers[index] || (staminaMultipliers[index] = staminaMultiplier(Number(paid)));
  return floatToInt64(Math.floor(Number(nominal) * multiplier));
}

export function cumulativeStaminaEffectiveRate(nominal: bigint, paid: bigint): bigint {
  return floatToInt64(Number(nominal) * (1 + Number(BigInt.asIntN(64, 11n * paid)) / 100000));
}

export function successRateEffectiveRate(nominal: bigint, successRate: bigint): bigint {
  return BigInt.asIntN(64, nominal * (25000n + 12n * successRate)) / 25000n;
}

export function activationCountEffectiveRate(nominal: bigint, prior: bigint): bigint {
  return floatToInt64(Number(nominal) * (1 + Number(prior) * 97 / 1000));
}

export function comboScoreFactorWithUp(factor: bigint, up: bigint): bigint {
  return 1000n + BigInt.asIntN(64, (factor - 1000n) * (1000n + up)) / 1000n;
}

export function transitionInt32(field: string, ...values: bigint[]): void {
  if (values.some((value) => value < 0n || value > 0x7fffffffn)) {
    throw invalid(field, 'must fit a nonnegative source int32');
  }
}

export function clientCoreFanRatePermille(light: bigint, middle: bigint, heavy: bigint): bigint {
  transitionInt32('core fan counts', light, middle, heavy);
  const total = light + middle + heavy;
  if (total > 0x3fffffffn) throw unsupported('client core fan rate', 'doubled fan total exceeds the supported native int32 range');
  return total === 0n ? 0n : 1000n * (middle + 2n * heavy) / (2n * total);
}

export function clientOccupationRate(audience: bigint, capacity: bigint): number {
  transitionInt32('client audience', audience, capacity);
  if (capacity === 0n) return 0;
  return Math.min(1, Math.fround(Math.fround(Number(audience)) / Math.fround(Number(capacity))));
}

export function clientSkillSuccessRate(mental: bigint, threshold: bigint, pressure: bigint, occupation: number): number {
  transitionInt32('client skill rate', mental, threshold, pressure);
  if (threshold === 0n || pressure === 0n) throw invalid('client skill rate', 'threshold and pressure must be positive');
  occupation = Math.fround(occupation);
  if (!Number.isFinite(occupation) || occupation < 0 || occupation > 1) {
    throw invalid('client occupation', 'must be finite and between zero and one');
  }
  const mentalRate = Math.fround(Number(mental) / (Number(threshold) * (Number(pressure) / 1000)));
  return Math.min(1, Math.fround(occupation * mentalRate));
}

export function estimateClientSkillRate(
  mental: bigint, threshold: bigint, pressure: bigint, audience: bigint, capacity: bigint,
): ClientSkillRateEstimate {
  const occupation = clientOccupationRate(audience, capacity);
  return {
    RuleVersion: clientSkillRateRuleVersion,
    Scope: 'client_pre_live_estimate',
    OccupationRate: occupation,
    SkillSuccessRate: clientSkillSuccessRate(mental, threshold, pressure, occupation),
    ServerEquivalenceVerified: false,
  };
}

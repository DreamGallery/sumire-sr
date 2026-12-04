// Convert the Go engine's master, pre-match inputs and complete battle report
// at the boundary. Inside the engine every signed 64-bit integer stays exact.
import { definitions, type WireType } from './wireRecords.ts';
import { invalid, unsupported } from './masterErrors.ts';

const MIN_INT64 = -(1n << 63n);
const MAX_INT64 = (1n << 63n) - 1n;

// Keep decimal/exponent tokens distinct from integer tokens when decoding JSON.
// The reference accepts a floating-point token only for a floating-point field.
class FloatingToken extends Number {}

export function parseExactJSON(text: string): unknown {
  return JSON.parse(text, (_key: string, value: unknown, context?: { source: string }) => {
    if (typeof value === 'number' && context && /[.eE]/.test(context.source)) return new FloatingToken(value);
    if (typeof value === 'number' && !Number.isSafeInteger(value) && context && /^-?\d+$/.test(context.source)) {
      return BigInt(context.source);
    }
    return value;
  });
}

function asObject(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw invalid('JSON', 'expected an object');
  return value as Record<string, unknown>;
}

function asInt64(value: unknown): bigint {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) throw invalid('integer', 'expected an exact integer');
  if ((typeof value !== 'number' && typeof value !== 'bigint' && typeof value !== 'string') ||
      !/^-?\d+$/.test(String(value))) throw invalid('integer', 'only decimal integers are supported');
  const parsed = BigInt(value);
  if (parsed < MIN_INT64 || parsed > MAX_INT64) throw unsupported('integer', 'value exceeds int64');
  return parsed;
}

function readValue(type: WireType, value: unknown): unknown {
  if (typeof type !== 'string') {
    switch (type[0]) {
      case 'optional': return value == null ? undefined : readValue(type[1], value);
      case 'array': {
        if (value === null) return zero(type);
        if (!Array.isArray(value)) throw invalid('JSON', 'expected an array');
        const length = type[2] ?? value.length;
        return Array.from({ length }, (_, i) => i < value.length ? readValue(type[1], value[i]) : zero(type[1]));
      }
      case 'map': {
        if (value === null) return new Map();
        const result = new Map<unknown, unknown>();
        for (const [k, v] of Object.entries(asObject(value))) {
          const key = type[1] === 'int32' ? readValue('int32', Number(k)) : readValue(type[1], k);
          result.set(key, readValue(type[2], v));
        }
        return result;
      }
    }
  }
  switch (type) {
    case 'integer':
    case 'int64': return asInt64(value);
    case 'text': if (typeof value === 'string') return value; break;
    case 'bool': if (typeof value === 'boolean') return value; break;
    case 'int':
    case 'int32':
      if (typeof value === 'number' && Number.isSafeInteger(value) &&
          (type !== 'int32' || (value >= -2147483648 && value <= 2147483647))) return value;
      break;
    case 'float32':
    case 'float64': {
      if (typeof value !== 'number' && !(value instanceof FloatingToken)) break;
      const number = Number(value);
      if (Number.isFinite(number)) return type === 'float32' ? Math.fround(number) : number;
      break;
    }
    default: return decodeRecord(type, value);
  }
  throw invalid('JSON', 'field has an invalid type');
}

function zero(type: WireType): unknown {
  if (typeof type !== 'string') {
    if (type[0] === 'map') return new Map();
    if (type[0] === 'array') return Array.from({ length: type[2] ?? 0 }, () => zero(type[1]));
    return undefined;
  }
  if (definitions[type]) return definitions[type].create();
  if (type === 'integer' || type === 'int64') return 0n;
  if (type === 'bool') return false;
  if (type === 'text') return '';
  return 0;
}

export function decodeRecord<T>(name: string, value: unknown): T {
  const source = asObject(value);
  const definition = definitions[name];
  if (!definition) throw invalid('JSON', `unknown record ${name}`);
  const target = definition.create() as Record<string, unknown>;
  const keys = Object.keys(source);
  const lookup = new Map(keys.map(k => [k.toLowerCase(), k]));
  const field = (key: string) => source[lookup.get(key.toLowerCase()) ?? key];
  if (name === 'BattleLiveInput') {
    const candidates = field('card_candidates');
    if (candidates != null && (!Array.isArray(candidates) || candidates.length !== 10)) {
      throw invalid('BattleLiveInput', 'card_candidates must contain ten entries');
    }
  }
  for (const [prop, key, type] of definition.fields) {
    if (type === 'presence') {
      target[prop] = new Set(keys.filter(k => source[k] != null));
    } else if (key === '@') {
      target[prop] = readValue(type, source);
    } else {
      const v = field(key);
      if (v != null || (type === 'integer' && v === null)) target[prop] = readValue(type, v);
    }
  }
  if (name === 'SoloSkillDecision' && source.implicit_draw_permille != null) {
    throw invalid('Decision', 'main skill decision cannot specify implicit_draw_permille');
  }
  if ('hasDrawPermil' in target) target.hasDrawPermil = source.draw_permille != null;
  if ('hasImplicitDraw' in target) target.hasImplicitDraw = source.implicit_draw_permille != null;
  if (name === 'SoloLiveInput' || name === 'BattleLiveInput') {
    const values = field('card_audiences');
    if (values != null) {
      const size = name === 'SoloLiveInput' ? 5 : 10;
      if (!Array.isArray(values) || values.length !== size) throw invalid('card_audiences', `expected ${size} entries`);
      target.CardAudiences = values.map(asInt64);
      target.HasCardAudiences = true;
    }
  }
  return target as T;
}

function writeValue(type: WireType, value: unknown): unknown {
  if (value == null) return null;
  if (typeof type !== 'string') {
    switch (type[0]) {
      case 'optional': return writeValue(type[1], value);
      case 'array': return (value as unknown[]).map(v => writeValue(type[1], v));
      case 'map': return Object.fromEntries(Array.from(value as Map<unknown, unknown>, ([k, v]) => [String(k), writeValue(type[2], v)]));
    }
  }
  if (type === 'integer') return String(value);
  if (type === 'int64') {
    const small = Number(value);
    return Number.isSafeInteger(small) ? small : value;
  }
  return definitions[type] ? encodeRecord(type, value) : value;
}

function empty(type: WireType, value: unknown): boolean {
  if (typeof type !== 'string' && type[0] === 'optional') return value == null;
  return value == null || value === 0 || value === 0n || value === '' || value === false ||
    (Array.isArray(value) && value.length === 0) || (value instanceof Map && value.size === 0);
}

export function encodeRecord(name: string, value: unknown): Record<string, unknown> {
  const source = asObject(value);
  const out: Record<string, unknown> = {};
  for (const [prop, key, type, omitEmpty] of definitions[name].fields) {
    if (key === '-') continue;
    if (key === '@') {
      Object.assign(out, writeValue(type, source[prop]));
    } else if (!omitEmpty || !empty(type, source[prop])) {
      out[key] = writeValue(type, source[prop]);
    }
  }
  if (source.HasCardAudiences) out.card_audiences = (source.CardAudiences as bigint[]).map(String);
  return out;
}

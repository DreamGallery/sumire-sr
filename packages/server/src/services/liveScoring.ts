import type { PreparedLiveInput } from '../live/input.ts';
import { simulate as simulateLegacy } from '../live/legacy/engine.ts';
import { simulate as simulateSolisBeat, type prepareSolisBeat } from '../live/solis-beat/engine.ts';

export function liveEngine(value = process.env.SUMIRE_LIVE_ENGINE): 'legacy' | 'solis-beat' {
  if (value === undefined || value === 'legacy') return 'legacy';
  if (value === 'solis-beat') return value;
  throw new Error('SUMIRE_LIVE_ENGINE must be legacy or solis-beat');
}

export function simulateLive(input: PreparedLiveInput, engine = liveEngine(), match?: ReturnType<typeof prepareSolisBeat>) {
  return engine === 'solis-beat' ? simulateSolisBeat(input, match) : simulateLegacy(input);
}

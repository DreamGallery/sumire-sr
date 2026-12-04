// Portions of this file are derived from solis-server
// (https://github.com/vertesan/solis-server), licensed under AGPL-3.0,
// and were modified for sumire-sr. See NOTICE.

// Public API of the TypeScript port of Solis internal/makino/live.
//
// Pure: no database, no HTTP, no filesystem. The caller supplies master rows,
// player card data and a seed; the result is a protobuf-shaped LiveResult.

export type { CardData, Input, PreparedLiveInput, StrengthModifier } from './input.ts';

export { simulate, Simulation, emptyCardData, RULESET_VERSION } from './legacy/engine.ts';
export {
  NPCBalance,
  NPCRoster,
  AllocateAudience,
  ResolveCharacterAdvantage,
  PhotoTargetIndexes,
  ExtraCharacterIDs,
} from './preparation.ts';
export type { NPCBonuses } from './preparation.ts';
export { beatScoreCoefficientPermil } from './legacy/beatCoefficient.ts';
export { statusCoefficient } from './legacy/status.ts';
export { newRand, PCG, Rand } from './pcg.ts';
export { npcBalance } from './data/npcBalance.ts';
export { npcRosters } from './data/npcRosters.ts';
export * from './enums.ts';
export type * from './types.ts';

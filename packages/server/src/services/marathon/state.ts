/**
 * Per-player marathon state: one JSON singleton per player per marathon, stored
 * through `playerState.ts` under the field `MarathonState:<marathonId>`.
 * `playerState` has no spec for that name, so it takes the JSON fallback path.
 */
import type { Decoded } from '@sumire-sr/protocol/runtime/proto.ts';
import type { Executor } from '../../db/tx.ts';
import { db } from '../../db/client.ts';
import { getSingleton, putSingleton } from '../playerState.ts';
import type { MarathonConfig } from './catalog.ts';
import type { BoxDrawState } from './box.ts';
import { RAID_STAMINA_DEFAULTS } from './eventInfo.ts';

export interface MarathonDifficultyState {
  cleared: boolean;
  highestScore: number | string;
  rankType: number;
  plus: number;
}

export interface MarathonQuestState {
  last: number;
  diffs: Record<string, MarathonDifficultyState>;
}

export interface MarathonState {
  stamina: number;
  staminaUpdatedTime: number;
  /** Raid stamina is separate from normal marathon stamina. */
  raidStamina?: number;
  raidStaminaUpdatedTime?: number;
  /** Raid difficulties this player has cleared, keyed by difficulty number. */
  clearedRaidDifficulties?: Record<string, true>;
  quests: Record<string, MarathonQuestState>;
  /** Per-box draw progress. Absent in state written before box gachas shipped. */
  boxes?: Record<string, BoxDrawState>;
  /**
   * Marathon quests the player paid the unlock item for, keyed by quest id.
   * Absent in state written before the item gate shipped.
   */
  unlockedQuests?: Record<string, true>;
  /**
   * Owned marathon live bonuses keyed by live-bonus id. Absent in state written
   * before box gachas could hand out live-bonus prizes.
   */
  liveBonuses?: Record<string, number>;
}

export function marathonStateField(marathonId: string): string {
  return `MarathonState:${marathonId}`;
}

/** State for a player who has never started this marathon: full stamina, no quests. */
export function emptyMarathonState(config: Pick<MarathonConfig, 'initialStamina'>, now: number): MarathonState {
  return { stamina: config.initialStamina, staminaUpdatedTime: now, quests: {} };
}

/**
 * Stamina at `now`. Recovery is whole intervals since `staminaUpdatedTime`,
 * capped at `initialStamina`. `updated` is the new base time for the recovery
 * clock: `now` when full, otherwise the time the last whole interval completed.
 * Pure: nothing is saved here.
 */
export function currentStamina(
  state: Pick<MarathonState, 'stamina' | 'staminaUpdatedTime'>,
  config: Pick<MarathonConfig, 'initialStamina' | 'staminaRecoveryMinutes'>,
  now: number,
): { stamina: number; updated: number } {
  const max = config.initialStamina;
  if (state.stamina >= max) return { stamina: state.stamina, updated: now };
  // No recovery interval configured: stamina never recovers.
  if (!(config.staminaRecoveryMinutes > 0)) return { stamina: state.stamina, updated: now };
  const intervalMs = config.staminaRecoveryMinutes * 60000;
  const recovered = Math.floor((now - state.staminaUpdatedTime) / intervalMs);
  const stamina = Math.min(max, state.stamina + recovered);
  const updated = stamina === max ? now : state.staminaUpdatedTime + recovered * intervalMs;
  return { stamina, updated };
}

/**
 * Raid stamina at `now`, using the shared raid defaults unless overridden.
 * Missing raid state starts full. Recovery is whole intervals and never moves
 * the clock backwards when `now` precedes the saved update time. Pure: nothing
 * is saved here.
 */
export function currentRaidStamina(
  state: Pick<MarathonState, 'raidStamina' | 'raidStaminaUpdatedTime'>,
  now: number,
  defaults: { maxStamina: number; recoveryMinutes: number } = RAID_STAMINA_DEFAULTS,
): { stamina: number; updated: number } {
  if (state.raidStamina === undefined) return { stamina: defaults.maxStamina, updated: now };
  if (state.raidStamina >= defaults.maxStamina) return { stamina: state.raidStamina, updated: now };
  if (!(defaults.recoveryMinutes > 0)) return { stamina: state.raidStamina, updated: now };
  const base = state.raidStaminaUpdatedTime ?? now;
  const elapsed = Math.max(0, now - base);
  const intervalMs = defaults.recoveryMinutes * 60000;
  const recovered = Math.floor(elapsed / intervalMs);
  const stamina = Math.min(defaults.maxStamina, state.raidStamina + recovered);
  const updated = stamina >= defaults.maxStamina ? now : base + recovered * intervalMs;
  return { stamina, updated };
}

/** Message of the error thrown when a stamina item is used at full stamina. */
export const ALREADY_MAX_STAMINA_MESSAGE = 'already maximum stamina';

/**
 * Stamina after spending `amount` recovery items worth `perItem` each. The last
 * item may carry stamina past `max`; no item can be used once stamina is at or
 * above `max`. Pure: nothing is saved here. Throws when the amount is not a
 * positive integer, the item has no value, stamina is already full, or the amount
 * would exceed the items that can still be used.
 */
export function applyStaminaItems(args: {
  stamina: number;
  max: number;
  perItem: number;
  amount: number;
}): { stamina: number } {
  const { stamina, max, perItem, amount } = args;
  if (!Number.isInteger(amount) || amount < 1) throw new Error('invalid amount');
  if (!(perItem > 0)) throw new Error('stamina item has no recovery value');
  if (stamina >= max) throw new Error(ALREADY_MAX_STAMINA_MESSAGE);
  const needed = Math.ceil((max - stamina) / perItem);
  if (amount > needed) throw new Error(`amount ${amount} exceeds usable ${needed}`);
  return { stamina: stamina + perItem * amount };
}

export async function loadMarathonState(
  playerId: string,
  config: MarathonConfig,
  now: number,
  exec: Executor = db,
): Promise<MarathonState> {
  const raw = await getSingleton(playerId, marathonStateField(config.id), exec);
  if (raw === null) return emptyMarathonState(config, now);
  return raw as unknown as MarathonState;
}

export async function saveMarathonState(
  playerId: string,
  marathonId: string,
  state: MarathonState,
  exec: Executor = db,
): Promise<void> {
  await putSingleton(playerId, marathonStateField(marathonId), state as unknown as Decoded, exec);
}

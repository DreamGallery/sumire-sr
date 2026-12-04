/**
 * Pure raid (協力ライブ, `MarathonType_Raid` = 2) domain logic.
 *
 * Everything here is a pure function over plain values: no database, no
 * player-state IO, no clock reads. The raid RPC handlers in `raid.ts` compose
 * these with `state.ts` (`currentRaidStamina`, `applyStaminaItems`) and the
 * master rows from `eventInfo.ts`.
 *
 * Score model: a raid's difficulty carries `ClearScore`; every participant's
 * damage adds to the raid's total score, and the raid is cleared once the
 * shared total reaches `ClearScore`.
 */
import type { Decoded } from '@sumire-sr/protocol/runtime/proto.ts';
import type { Grant } from '../../master/reward.ts';
import type { RaidQuestDifficultyRow, RaidQuestPlayerFlags, RaidQuestRow } from './eventInfo.ts';
import type { MarathonState } from './state.ts';

/** The raid-wide score state a single hit is applied to. */
export interface RaidDamageState {
  /** The difficulty's `ClearScore`; 0 means "no clear threshold". */
  clearScore: number;
  /** Damage accumulated by every participant so far. */
  totalScore: number;
  /** Whether the raid already finished. */
  cleared: boolean;
}

export interface RaidDamageResult {
  /** `totalScore` before the hit, never negative. */
  beforeScore: number;
  /** `totalScore` after the hit. */
  afterScore: number;
  /** `clearScore - afterScore`, floored at 0. */
  remainingHp: number;
  /** Whether the raid is cleared after this hit. */
  cleared: boolean;
  /** True only on the hit that first clears the raid. */
  justCleared: boolean;
}

/**
 * Apply one hit of `damage` to the raid's shared score. Damage is floored to a
 * whole non-negative number, so a NaN/negative/literal garbage value from the
 * client counts as 0 instead of rolling the score back.
 *
 * A difficulty with `clearScore === 0` has no threshold: any positive damage
 * clears it, and 0 damage does not.
 */
export function applyRaidDamage(state: RaidDamageState, damage: number): RaidDamageResult {
  const dealt = Math.max(0, Math.floor(Number.isFinite(damage) ? damage : 0));
  const beforeScore = Math.max(0, state.totalScore);
  const afterScore = beforeScore + dealt;
  const remainingHp = Math.max(0, state.clearScore - afterScore);
  const cleared = state.cleared || (state.clearScore > 0 ? afterScore >= state.clearScore : dealt > 0);
  const justCleared = !state.cleared && cleared;
  return { beforeScore, afterScore, remainingHp, cleared, justCleared };
}

/**
 * Raid stamina a participant pays for one attempt. A friend's raid gives a
 * discount of `friendDiscountRatePermil` per mille (0 keeps the full cost, and
 * 1000 would make it free), clamped to a sane 0..1000.
 */
export function raidStaminaCost(
  requiredRaidStamina: number,
  isFriend: boolean,
  friendDiscountRatePermil: number,
): number {
  const base = Math.max(0, Math.floor(requiredRaidStamina));
  if (!isFriend || friendDiscountRatePermil <= 0) return base;
  const clamped = Math.min(1000, Math.max(0, Math.floor(friendDiscountRatePermil)));
  return Math.floor((base * (1000 - clamped)) / 1000);
}

export interface RankedRaidParticipant<T> {
  participant: T;
  rank: number;
  isMvp: boolean;
}

/**
 * Rank raid participants by score (descending), then by join time (earlier
 * first), then by player id so the order is stable. Ranks are competition
 * ranks: equal scores share a rank and the next distinct score skips ahead
 * (1, 1, 3). MVP is the top rank, and only when its score is above 0.
 */
export function rankRaidParticipants<T extends { playerId: string; score: number; joinedAt?: Date | number }>(
  participants: readonly T[],
): RankedRaidParticipant<T>[] {
  const joinedAtMs = (p: T): number => {
    const j = p.joinedAt;
    if (j === undefined) return 0;
    return j instanceof Date ? j.getTime() : Number(j);
  };
  const sorted = [...participants].sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const ja = joinedAtMs(a);
    const jb = joinedAtMs(b);
    if (ja !== jb) return ja - jb;
    return a.playerId < b.playerId ? -1 : a.playerId > b.playerId ? 1 : 0;
  });

  const ranked: RankedRaidParticipant<T>[] = [];
  for (let i = 0; i < sorted.length; i += 1) {
    const participant = sorted[i];
    const previous = ranked[i - 1];
    // Competition ranking: a tie keeps the previous rank, otherwise the index.
    const rank = previous !== undefined && previous.participant.score === participant.score ? previous.rank : i + 1;
    ranked.push({ participant, rank, isMvp: rank === 1 && participant.score > 0 });
  }
  return ranked;
}

/** A raid counts as finished once cleared, closed by its host, or past its window. */
export function isRaidFinished(
  raid: { cleared: boolean; finishedAt: Date | null; expiresAt: Date },
  now: number,
): boolean {
  return raid.cleared || raid.finishedAt !== null || now >= raid.expiresAt.getTime();
}

export type RaidPlayerView = 'joinable' | 'progressing' | 'finished' | 'history' | 'hidden';

/**
 * Which raid list a raid belongs to for one player:
 * joinable (open, not joined), progressing (open, joined), finished (ended,
 * reward not claimed), history (ended, reward claimed), hidden (ended and the
 * player never took part, so it is not theirs to see).
 */
export function classifyRaidForPlayer(
  raid: { cleared: boolean; finishedAt: Date | null; expiresAt: Date },
  participant: { rewardClaimed: boolean } | undefined,
  now: number,
): RaidPlayerView {
  if (!isRaidFinished(raid, now)) {
    return participant !== undefined ? 'progressing' : 'joinable';
  }
  if (participant === undefined) return 'hidden';
  return participant.rewardClaimed ? 'history' : 'finished';
}

/**
 * Clear rewards are granted once per participant: only a cleared raid whose
 * participant has not claimed yet is eligible, so a repeated Finish call is a
 * no-op.
 */
export function shouldGrantRaidClearRewards(
  raid: { cleared: boolean },
  participant: { rewardClaimed: boolean },
): boolean {
  return raid.cleared && !participant.rewardClaimed;
}

/** Gate marathon quest id: the raid difficulty gate lives on this quest. */
function raidGateQuestId(marathonId: string): string {
  return `${marathonId}-quest-4`;
}

function questOrder(row: { Id?: unknown; Order?: unknown }): number {
  const order = Number(row.Order ?? 0);
  return Number.isFinite(order) ? order : 0;
}

function questIdOf(row: { Id?: unknown }): string {
  return row.Id == null ? '' : String(row.Id);
}

/** Highest cleared difficulty of the gate quest; 0 when nothing is cleared. */
function maxClearedGateDifficulty(state: MarathonState, gateQuestId: string): number {
  const diffs = state.quests?.[gateQuestId]?.diffs;
  if (diffs === undefined || diffs === null) return 0;
  let highest = 0;
  for (const [key, diff] of Object.entries(diffs)) {
    if (diff?.cleared !== true) continue;
    const num = Number(key);
    if (!Number.isInteger(num) || num <= 0) continue;
    if (num > highest) highest = num;
  }
  return highest;
}

/** Difficulty number from an `UnlockConditionId` ending in `-1-NN`, or null. */
function unlockConditionDifficulty(unlockConditionId: string): number | null {
  const match = /-1-(\d{2})$/.exec(unlockConditionId);
  return match === null ? null : Number.parseInt(match[1], 10);
}

/**
 * Which raid quest / difficulties are unlocked for a player.
 *
 * The raid itself unlocks after the marathon's No.4 quest has any clear. Each
 * difficulty unlocks either unconditionally (empty `UnlockConditionId`) or
 * once the gate quest's cleared level reaches the `NN` of `-1-NN` in its
 * `UnlockConditionId`; an id in any other shape is treated as unconditional.
 */
export function raidQuestUnlockState(
  marathonId: string,
  raidRow: RaidQuestRow | null | undefined,
  state: MarathonState,
  questRows: ReadonlyArray<{ Id?: unknown; Order?: unknown }>,
): RaidQuestPlayerFlags {
  if (!raidRow) return { unlocked: false, unlockedDifficulties: new Set(), clearedDifficulties: new Set() };
  const gateQuestId = raidGateQuestId(marathonId);
  let gateRow: { Id?: unknown; Order?: unknown } | undefined;
  for (const row of questRows) {
    if (questIdOf(row) === gateQuestId) {
      gateRow = row;
      break;
    }
  }
  if (gateRow === undefined) {
    // Fall back to the highest-Order quest, lexicographically largest Id on ties.
    for (const row of questRows) {
      if (gateRow === undefined) {
        gateRow = row;
        continue;
      }
      const order = questOrder(row);
      const gateOrder = questOrder(gateRow);
      if (order > gateOrder || (order === gateOrder && questIdOf(row) > questIdOf(gateRow))) {
        gateRow = row;
      }
    }
  }
  const resolvedGateId = gateRow === undefined ? '' : questIdOf(gateRow);
  const maxClearedGateDiff = resolvedGateId === '' ? 0 : maxClearedGateDifficulty(state, resolvedGateId);

  const unlocked = !raidRow?.UnlockConditionId || maxClearedGateDiff >= 1;

  const unlockedDifficulties = new Set<number>();
  if (unlocked) {
    for (const difficulty of raidRow?.Difficulties ?? []) {
      const num = Number(difficulty.DifficultyNumber ?? 0);
      const unlockConditionId = difficulty.UnlockConditionId == null ? '' : String(difficulty.UnlockConditionId);
      if (unlockConditionId === '') {
        unlockedDifficulties.add(num);
        continue;
      }
      const requiredDiff = unlockConditionDifficulty(unlockConditionId);
      if (requiredDiff === null) {
        unlockedDifficulties.add(num);
        continue;
      }
      if (maxClearedGateDiff >= requiredDiff) unlockedDifficulties.add(num);
    }
  }

  const clearedDifficulties = new Set<number>();
  for (const [key, value] of Object.entries(state.clearedRaidDifficulties ?? {})) {
    if (value !== true) continue;
    const num = Number(key);
    if (!Number.isInteger(num) || num <= 0) continue;
    clearedDifficulties.add(num);
  }

  return { unlocked, unlockedDifficulties, clearedDifficulties };
}

/** Reward id of one raid difficulty's clear reward set. */
export function raidClearRewardId(raidQuestId: string, difficultyNumber: number): string {
  return `rd-${raidQuestId}-clear-${String(difficultyNumber).padStart(2, '0')}`;
}

/** One `RewardSet` resource row of a raid difficulty. */
export interface RaidRewardResourceRow {
  ResourceType?: unknown;
  ResourceId?: unknown;
  Amount?: unknown;
}

/**
 * Grants of a raid clear reward, scaled by difficulty.
 *
 * Master leaves `Amount` empty on the scaled resource types, so they get a
 * per-difficulty default: Gold (8) pays 1000 × diff, ladder points
 * (`item-ladder_pt_*`) 100 × diff, and any other item 1 × diff. Type 999 and
 * unknown types are dropped.
 */
export function resolveRaidRewardResources(
  resources: ReadonlyArray<RaidRewardResourceRow>,
  difficultyNumber: number,
): Grant[] {
  const diff = Math.max(1, Math.floor(difficultyNumber));
  const grants: Grant[] = [];
  for (const resource of resources) {
    const resourceType = Number(resource.ResourceType ?? 0);
    if (resourceType <= 0 || resourceType === 999) continue;
    const resourceId = resource.ResourceId == null ? '' : String(resource.ResourceId);
    if (resourceType === 1 && resourceId === '') continue;
    const rawAmount = Number(resource.Amount ?? 0);
    if (rawAmount > 0) {
      grants.push({ resourceType, resourceId, amount: Math.floor(rawAmount) });
    } else if (resourceType === 8) {
      grants.push({ resourceType: 8, resourceId: '', amount: 1000 * diff });
    } else if (resourceType === 1 && resourceId.startsWith('item-ladder_pt_')) {
      grants.push({ resourceType: 1, resourceId, amount: 100 * diff });
    } else if (resourceType === 1) {
      grants.push({ resourceType: 1, resourceId, amount: diff });
    }
  }
  return grants;
}

/**
 * The live quest the client plays for one raid difficulty: the raid quest's
 * live parameters merged with the difficulty's score/mental/reward values.
 */
export function liveQuestFromRaidRows(raidRow: RaidQuestRow, diff: RaidQuestDifficultyRow): Decoded {
  return {
    Id: String(raidRow.Id ?? ''),
    StageId: raidRow.StageId,
    MusicId: raidRow.MusicId,
    MusicChartPatternId: raidRow.MusicChartPatternId,
    Position1AttributeType: raidRow.Position1AttributeType,
    Position2AttributeType: raidRow.Position2AttributeType,
    Position3AttributeType: raidRow.Position3AttributeType,
    Position4AttributeType: raidRow.Position4AttributeType,
    Position5AttributeType: raidRow.Position5AttributeType,
    ActiveSkillWeightPermil: raidRow.ActiveSkillWeightPermil,
    SpecialSkillWeightPermil: raidRow.SpecialSkillWeightPermil,
    SkillStaminaWeightPermil: raidRow.SkillStaminaWeightPermil,
    StaminaRecoveryWeightPermil: raidRow.StaminaRecoveryWeightPermil,
    BeatDanceWeightPermil: raidRow.BeatDanceWeightPermil,
    BeatVocalWeightPermil: raidRow.BeatVocalWeightPermil,
    BeatVisualWeightPermil: raidRow.BeatVisualWeightPermil,
    MaxCapacity: raidRow.MaxCapacity,
    QuestPressureId: raidRow.QuestPressureId,
    QuestCharacterAdvantageId: raidRow.QuestCharacterAdvantageId,
    QuestAudienceAdvantageId: raidRow.QuestAudienceAdvantageId,
    MoodType: raidRow.MoodType,
    LiveBonusGroupId: raidRow.LiveBonusGroupId,
    DifficultyLevel: Number(diff.DifficultyLevel ?? 0),
    MentalThreshold: Number(diff.MentalThreshold ?? 0),
    ClearScore: Number(diff.ClearScore ?? 0),
    RewardManagerExp: Number(diff.RewardManagerExp ?? 0),
    RewardCardExp: Number(diff.RewardCardExp ?? 0),
  } as Decoded;
}

// VENUS race ranking reward payout.
//
// Pays `master_RaceRankingReward` to the rank the player sees on
// `Race:Ranking` (competition rank over real players and time-varying bots).
// Settlement is idempotent per (player, period): a `RacePayout:<raceId>`
// marker row and the present-box gift are written in one transaction.
import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '../../db/client.ts';
import { playerEntities } from '../../db/schema.ts';
import { decodeJsonSingletonBlob, encodeJsonSingletonBlob } from '../playerState.ts';
import { parseRewardRef, type Grant } from '../../master/reward.ts';
import type { Decoded } from '@sumire-sr/protocol/runtime/proto.ts';
import { postGifts } from '../gift.ts';
import { raceConfigFor, raceWindowsFor, type RaceWindow } from './catalog.ts';
import { listRaceRankingRewards } from './master.ts';
import { raceRanking, raceTopUsers, type RaceTopUser } from './ranking.ts';
import { normalizeRaceState, raceStateField, type RaceState } from './state.ts';
import { lessonTallyBoundaries } from './tally.ts';
import type { RaceConfig } from './types.ts';
import { raceRankGradeFor } from './userRaceInfo.ts';

const USER_GIFT_MSG = 'Solis.Common.Proto.Transaction.UserGift';

/** `RaceRankingReward.Type`: total ranking (paid once at the aggregate end). */
export const RACE_TOTAL_REWARD_TYPE = 1;
/** `RaceRankingReward.Type`: daily ranking (paid at each 2-day boundary). */
export const RACE_DAILY_REWARD_TYPE = 2;

/** Master rewards use this resource-id prefix for the race's own medal item. */
export const RACE_MEDAL_RESOURCE_PREFIX = 'item-race_medal-';

/** Tick of the background settlement timer in the Fastify plugin. */
export const RACE_PAYOUT_TICK_MS = 60_000;

/** One row of `master_RaceRankingReward`. */
export interface RaceRankingRewardRow {
  RankGradeId: string;
  Type: number;
  RankFrom: number;
  RewardId: string | null;
}

/** One payout period of a race window. */
export interface RacePayoutPeriod {
  /** Idempotency key: `total:<window end ISO>` or `daily:<boundary ISO>`. */
  key: string;
  /** Period time in epoch ms; the period is due once `now >= time`. */
  time: number;
  /** Start of the race window this period belongs to, in epoch ms. */
  windowStart: number;
  /** `RaceRankingReward.Type` this period pays. */
  type: number;
  /** Deterministic ordinal for the marker row (player,kind,ordinal is unique). */
  ordinal: number;
}

/** One reward of the result screen, mirroring `Transaction.Reward`. */
export interface RacePayoutMarkerReward {
  ResourceType: number;
  ResourceId?: string;
  Amount: number;
}

/**
 * The race result stored on the payout marker (`player_entities.blob`, JSON
 * singleton) and shown once in `Home:Enter` fields 105/106.
 */
export interface RacePayoutMarker {
  /** Payload version; only `1` is understood by `takeRaceResultInfos`. */
  v: number;
  /** `RaceRankingReward.Type` of the period (1 total, 2 daily). */
  type: number;
  /** `totalClearPanelCount` at the period time. */
  score: number;
  rank: number;
  rewards: RacePayoutMarkerReward[];
  /** Total periods only: the race's display name. */
  name?: string;
  /** Daily periods only: whole days from the race start to the boundary. */
  days?: number;
  /** Daily periods only: the leading users at the boundary, in ranking order. */
  top3?: RaceTopUser[];
  /** True once the result was handed to the client; such markers are skipped. */
  shown: boolean;
}

export interface RacePayoutResult {
  raceId: string;
  periods: number;
  paid: number;
  skipped: number;
  failed: number;
}

/** Entity kind holding the per-player, per-period payout markers. */
export function racePayoutField(raceId: string): string {
  return `RacePayout:${raceId}`;
}

/**
 * The band row for `rank`: among rows of `gradeId`/`type` sorted by `RankFrom`
 * ascending, the first row with `rank <= RankFrom`. A rank past every band
 * still gets the last (largest `RankFrom`) band. Null when there are no rows.
 */
export function rankingRewardFor(
  rows: readonly RaceRankingRewardRow[],
  gradeId: string,
  type: number,
  rank: number,
): RaceRankingRewardRow | null {
  const matching = rows
    .filter((row) => row.RankGradeId === gradeId && Number(row.Type) === type)
    .sort((a, b) => Number(a.RankFrom) - Number(b.RankFrom));
  if (matching.length === 0) return null;
  let picked = matching[0]!;
  for (const row of matching) {
    picked = row;
    if (rank <= Number(row.RankFrom)) break;
  }
  return picked;
}

/**
 * Replace every `item-race_medal-*` grant with the paid race's own medal item.
 * A race without a medal id keeps the master ids untouched.
 */
export function substituteRaceMedals(grants: Grant[], medalItemId: string): Grant[] {
  if (medalItemId === '') return grants;
  return grants.map((grant) =>
    grant.resourceId.startsWith(RACE_MEDAL_RESOURCE_PREFIX)
      ? { ...grant, resourceId: medalItemId }
      : grant,
  );
}

/**
 * Marker ordinal for a period: the period's epoch minute times two, one for the
 * total period (minute resolution; ~6e7 for current dates, well inside int4).
 * Distinct windows of the same race therefore never collide on the
 * (player_id, kind, ordinal) unique index even when their ends fall on the same
 * day, and every period time is unique.
 */
function periodOrdinal(time: number, type: number): number {
  return Math.floor(time / 60_000) * 2 + (type === RACE_TOTAL_REWARD_TYPE ? 1 : 0);
}

/**
 * Payout periods of one race window: one daily period per 2-day aggregation
 * boundary strictly inside the race, then the total period at the aggregate
 * end. The last partial stretch before the end gets no daily reward.
 */
export function payoutPeriods(window: RaceWindow): RacePayoutPeriod[] {
  const periods: RacePayoutPeriod[] = [];
  for (const boundary of lessonTallyBoundaries(window.startTime)) {
    if (boundary >= window.endTime) break;
    periods.push({
      key: `daily:${new Date(boundary).toISOString()}`,
      time: boundary,
      windowStart: window.startTime,
      type: RACE_DAILY_REWARD_TYPE,
      ordinal: periodOrdinal(boundary, RACE_DAILY_REWARD_TYPE),
    });
  }
  periods.push({
    key: `total:${new Date(window.endTime).toISOString()}`,
    time: window.endTime,
    windowStart: window.startTime,
    type: RACE_TOTAL_REWARD_TYPE,
    ordinal: periodOrdinal(window.endTime, RACE_TOTAL_REWARD_TYPE),
  });
  return periods;
}

/** Gift text for a period type and the rank shown on `Race:Ranking`. */
export function racePayoutMessage(type: number, rank: number): string {
  return type === RACE_TOTAL_REWARD_TYPE
    ? `VENUSレース 総合ランキング報酬（${rank}位）`
    : `VENUSレース デイリーランキング報酬（${rank}位）`;
}

function emptyResult(raceId: string): RacePayoutResult {
  return { raceId, periods: 0, paid: 0, skipped: 0, failed: 0 };
}

/**
 * Settle every due, unpaid period of race `raceId` at time `now`.
 *
 * Every started window (`startTime <= now`) is settled oldest first, because a
 * race may be scheduled more than once (each window pays its own daily and
 * total periods). Ranking is recomputed at each period time so bot clear counts
 * replay as they stood at that boundary; real players keep their current count
 * (callers run this before any write that would raise it).
 *
 * Never throws for a read failure: `settledKeys`/`eligiblePlayerIds` are read
 * once per call (they are per race), and a failure there is logged and counted
 * in `failed` so a caller's write is not rejected by a payout problem.
 */
export async function settleRacePayouts(
  exec: typeof db,
  raceId: string,
  now: number = Date.now(),
): Promise<RacePayoutResult> {
  const result = emptyResult(raceId);
  const config = raceConfigFor(raceId);
  if (config === undefined) return result;

  const windows = raceWindowsFor(raceId)
    .filter((candidate) => candidate.startTime <= now)
    .sort((a, b) => a.startTime - b.startTime);
  if (windows.length === 0) return result;

  const due: RacePayoutPeriod[] = [];
  for (const window of windows) {
    for (const period of payoutPeriods(window)) {
      if (now >= period.time) due.push(period);
    }
  }
  if (due.length === 0) return result;

  let settled: Set<string>;
  let eligible: string[];
  try {
    settled = await settledKeys(exec, raceId);
    eligible = await eligiblePlayerIds(exec, raceId);
  } catch (error: unknown) {
    result.failed += 1;
    console.error(`[race-payout] ${raceId}: could not read payout state:`, error);
    return result;
  }
  const rewardRows = new Map<string, RaceRankingRewardRow[]>();

  for (const period of due) {
    result.periods += 1;
    // Repeated count-changing calls replay every due period; skip the ranking
    // read once every eligible player already has this period's marker.
    if (
      eligible.every((playerId) => settled.has(settlementKey(playerId, period.key)))
    ) {
      continue;
    }
    let ranking;
    let top3: RaceTopUser[] = [];
    try {
      ranking = await raceRanking(raceId, exec, period.time);
      // Built once per period: the daily result screen lists these three.
      if (period.type === RACE_DAILY_REWARD_TYPE) {
        top3 = await raceTopUsers(ranking, 3, exec);
      }
    } catch (error: unknown) {
      result.failed += 1;
      console.error(
        `[race-payout] ${raceId} ${period.key}: ranking read failed:`,
        error,
      );
      continue;
    }

    for (const entry of ranking) {
      if (entry.bot !== undefined) continue;
      if (entry.state.totalClearPanelCount < 1) continue;
      try {
        const outcome = await settlePlayerPeriod(
          exec,
          config,
          raceId,
          entry.playerId,
          entry.state,
          entry.rank,
          period,
          top3,
          now,
          rewardRows,
        );
        if (outcome === 'paid') {
          result.paid += 1;
          settled.add(settlementKey(entry.playerId, period.key));
        } else {
          result.skipped += 1;
        }
      } catch (error: unknown) {
        result.failed += 1;
        console.error(
          `[race-payout] ${raceId} ${period.key} ${entry.playerId}:`,
          error,
        );
      }
    }
  }

  return result;
}

/**
 * The player's race rank grade id: the grade frozen into `RaceState.rankGradeId`
 * when they first opened the race (`raceRankGradeFor` handles states saved
 * before the grade was stored).
 */
export function racePayoutGradeId(config: RaceConfig, state: RaceState): string {
  return raceRankGradeFor(config, state).grade.id;
}

/** Marker key for one player and period. */
function settlementKey(playerId: string, periodKey: string): string {
  return `${playerId}\u0000${periodKey}`;
}

/** Every payout marker already written for `raceId`. */
async function settledKeys(exec: typeof db, raceId: string): Promise<Set<string>> {
  const rows = await exec
    .select({ playerId: playerEntities.playerId, entityKey: playerEntities.entityKey })
    .from(playerEntities)
    .where(eq(playerEntities.kind, racePayoutField(raceId)));
  return new Set(rows.map((row) => settlementKey(row.playerId, row.entityKey)));
}

/** Real players the ranking would list and payment can reach: >= 1 cleared panel. */
async function eligiblePlayerIds(exec: typeof db, raceId: string): Promise<string[]> {
  const rows = await exec
    .select({ playerId: playerEntities.playerId, blob: playerEntities.blob })
    .from(playerEntities)
    .where(
      and(
        eq(playerEntities.kind, raceStateField(raceId)),
        eq(playerEntities.entityKey, ''),
      ),
    );
  const playerIds: string[] = [];
  for (const row of rows) {
    const decoded = decodeJsonSingletonBlob(row.blob);
    if (!decoded) continue;
    const state = normalizeRaceState(decoded);
    if (!state.initialized || state.totalClearPanelCount < 1) continue;
    playerIds.push(row.playerId);
  }
  return playerIds;
}

async function settlePlayerPeriod(
  exec: typeof db,
  config: RaceConfig,
  raceId: string,
  playerId: string,
  state: RaceState,
  rank: number,
  period: RacePayoutPeriod,
  top3: readonly RaceTopUser[],
  now: number,
  rewardRows: Map<string, RaceRankingRewardRow[]>,
): Promise<'paid' | 'skipped'> {
  const gradeId = racePayoutGradeId(config, state);
  if (gradeId === '') return 'skipped';

  let rows = rewardRows.get(gradeId);
  if (rows === undefined) {
    rows = await listRaceRankingRewards(gradeId);
    rewardRows.set(gradeId, rows);
  }
  const reward = rankingRewardFor(rows, gradeId, period.type, rank);
  if (reward === null || !reward.RewardId) return 'skipped';

  const grants = substituteRaceMedals(
    await parseRewardRef(reward.RewardId),
    config.raceMedalItemId,
  );
  if (grants.length === 0) return 'skipped';

  return exec.transaction(async (tx) => {
    // Serialise concurrent settlements of the same race.
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`race-payout:${raceId}`}, 0))`,
    );
    // The (player_id, kind, ordinal) unique index makes the marker insert the
    // idempotency gate; the period ordinal is deterministic per window. The
    // blob carries the result screen `Home:Enter` later serves once.
    const marker: RacePayoutMarker = {
      v: 1,
      type: period.type,
      score: state.totalClearPanelCount,
      rank,
      rewards: grants.map((grant) => ({
        ResourceType: grant.resourceType,
        ...(grant.resourceId ? { ResourceId: grant.resourceId } : {}),
        Amount: grant.amount,
      })),
      shown: false,
    };
    if (period.type === RACE_TOTAL_REWARD_TYPE) marker.name = config.name;
    if (period.type === RACE_DAILY_REWARD_TYPE) {
      marker.days = Math.round((period.time - period.windowStart) / 86_400_000);
      marker.top3 = [...top3];
    }
    const inserted = await tx
      .insert(playerEntities)
      .values({
        id: randomUUID(),
        playerId,
        kind: racePayoutField(raceId),
        entityKey: period.key,
        ordinal: period.ordinal,
        blob: encodeJsonSingletonBlob(marker as unknown as Decoded),
      })
      .onConflictDoNothing()
      .returning({ id: playerEntities.id });
    if (inserted.length === 0) return 'skipped';

    const message = racePayoutMessage(period.type, rank);
    const gifts = grants
      .map(
        (grant) =>
          ({
            __msg: USER_GIFT_MSG,
            GiftId: randomUUID(),
            ResourceType: grant.resourceType,
            ...(grant.resourceId ? { ResourceId: grant.resourceId } : {}),
            Amount: grant.amount,
            Message: message,
            PostedTime: now,
          }) as Decoded,
      )
      .sort((a, b) => String(a.GiftId).localeCompare(String(b.GiftId)));
    await postGifts(tx, playerId, gifts);
    return 'paid';
  });
}

// VENUS race result screens.
//
// `settleRacePayouts` stores the result of each paid period on its payout
// marker (`player_entities.blob`, JSON singleton). This module turns those
// markers into `Home:Enter`'s `RaceRewardResultInfos` (105, final) and
// `RaceDailyRewardResultInfos` (106, intermediate) exactly once: reading a
// marker and rewriting it with `shown: true` happen in the caller's transaction.
import '@sumire-sr/protocol/gen/Solis_Common_Proto_Api_RaceRewardResultInfo.ts';
import '@sumire-sr/protocol/gen/Solis_Common_Proto_Api_RaceDailyRewardResultInfo.ts';
import '@sumire-sr/protocol/gen/Solis_Common_Proto_Api_RaceDailyRankingUserInfo.ts';
import '@sumire-sr/protocol/gen/Solis_Common_Proto_Transaction_Reward.ts';
import { and, asc, eq, like } from 'drizzle-orm';
import type { Decoded } from '@sumire-sr/protocol/runtime/proto.ts';
import { playerEntities } from '../../db/schema.ts';
import type { Executor } from '../../db/tx.ts';
import { decodeJsonSingletonBlob, encodeJsonSingletonBlob } from '../playerState.ts';
import {
  RACE_DAILY_REWARD_TYPE,
  RACE_TOTAL_REWARD_TYPE,
  type RacePayoutMarker,
  type RacePayoutMarkerReward,
} from './payout.ts';
import type { RaceTopUser } from './ranking.ts';

const RACE_TOTAL_RESULT_MSG = 'Solis.Common.Proto.Api.RaceRewardResultInfo';
const RACE_DAILY_RESULT_MSG = 'Solis.Common.Proto.Api.RaceDailyRewardResultInfo';
const RACE_DAILY_RANKING_USER_MSG = 'Solis.Common.Proto.Api.RaceDailyRankingUserInfo';
const REWARD_MSG = 'Solis.Common.Proto.Transaction.Reward';

/** Kind prefix shared by every payout marker (`RacePayout:<raceId>`). */
export const RACE_PAYOUT_KIND_PREFIX = 'RacePayout:';

export interface RaceResultInfos {
  /** `HomeEnterResponse.RaceRewardResultInfos` (field 105), final results. */
  total: Decoded[];
  /** `HomeEnterResponse.RaceDailyRewardResultInfos` (field 106), daily results. */
  daily: Decoded[];
}

function asReward(value: unknown): RacePayoutMarkerReward | null {
  if (value === null || typeof value !== 'object') return null;
  const reward = value as Record<string, unknown>;
  const resourceType = Number(reward.ResourceType);
  const amount = Number(reward.Amount);
  if (!Number.isFinite(resourceType) || !Number.isFinite(amount)) return null;
  const resourceId = reward.ResourceId == null ? '' : String(reward.ResourceId);
  return {
    ResourceType: resourceType,
    ...(resourceId ? { ResourceId: resourceId } : {}),
    Amount: amount,
  };
}

function asTopUser(value: unknown): RaceTopUser | null {
  if (value === null || typeof value !== 'object') return null;
  const user = value as Record<string, unknown>;
  return {
    UserId: user.UserId == null ? '' : String(user.UserId),
    UserName: user.UserName == null ? '' : String(user.UserName),
    Score: Number(user.Score) || 0,
    EmblemId: user.EmblemId == null ? '' : String(user.EmblemId),
    Rank: Number(user.Rank) || 0,
  };
}

/**
 * The marker payload of `blob`, or null when the blob is not a version-1 race
 * result (an empty blob, another encoding, undecodable JSON, or a payload
 * written before the result screen existed).
 */
export function parseRacePayoutMarker(blob: string): RacePayoutMarker | null {
  let decoded: Decoded | null;
  try {
    decoded = decodeJsonSingletonBlob(blob);
  } catch {
    return null;
  }
  if (decoded === null || typeof decoded !== 'object') return null;
  if (Number(decoded.v) !== 1) return null;
  const type = Number(decoded.type);
  if (type !== RACE_TOTAL_REWARD_TYPE && type !== RACE_DAILY_REWARD_TYPE) return null;
  const rewards = Array.isArray(decoded.rewards)
    ? decoded.rewards.map(asReward).filter((reward): reward is RacePayoutMarkerReward => reward !== null)
    : [];
  const top3 = Array.isArray(decoded.top3)
    ? decoded.top3.map(asTopUser).filter((user): user is RaceTopUser => user !== null)
    : [];
  return {
    v: 1,
    type,
    score: Number(decoded.score) || 0,
    rank: Number(decoded.rank) || 0,
    rewards,
    ...(decoded.name === undefined ? {} : { name: String(decoded.name) }),
    ...(decoded.days === undefined ? {} : { days: Number(decoded.days) || 0 }),
    ...(decoded.top3 === undefined ? {} : { top3 }),
    shown: decoded.shown === true,
  };
}

/** `Transaction.Reward` rows of a result screen. */
export function raceResultRewards(rewards: readonly RacePayoutMarkerReward[]): Decoded[] {
  return rewards.map(
    (reward) =>
      ({
        __msg: REWARD_MSG,
        ResourceType: reward.ResourceType,
        ...(reward.ResourceId ? { ResourceId: reward.ResourceId } : {}),
        Amount: reward.Amount,
      }) as Decoded,
  );
}

/** `RaceDailyRankingUserInfo` rows of a daily result, in ranking order. */
export function raceDailyRankingUserInfos(top3: readonly RaceTopUser[]): Decoded[] {
  return top3.map(
    (user) =>
      ({
        __msg: RACE_DAILY_RANKING_USER_MSG,
        UserId: user.UserId,
        UserName: user.UserName,
        Score: user.Score,
        EmblemId: user.EmblemId,
        Rank: user.Rank,
      }) as Decoded,
  );
}

/** `RaceRewardResultInfo` of a total-period marker. */
export function totalRaceResultInfo(marker: RacePayoutMarker): Decoded {
  return {
    __msg: RACE_TOTAL_RESULT_MSG,
    Name: marker.name ?? '',
    Score: marker.score,
    Rank: marker.rank,
    RankingRewards: raceResultRewards(marker.rewards),
  } as Decoded;
}

/** `RaceDailyRewardResultInfo` of a daily-period marker. */
export function dailyRaceResultInfo(marker: RacePayoutMarker): Decoded {
  return {
    __msg: RACE_DAILY_RESULT_MSG,
    Score: marker.score,
    Rank: marker.rank,
    RankingRewards: raceResultRewards(marker.rewards),
    RankingUserInfos: raceDailyRankingUserInfos(marker.top3 ?? []),
    Days: marker.days ?? 0,
  } as Decoded;
}

/** Append the stored race results to `RaceRewardResultInfos`/`RaceDailyRewardResultInfos`. */
export function applyRaceResultInfosToHome(decoded: Decoded, infos: RaceResultInfos): void {
  if (infos.total.length > 0) {
    const existing = decoded.RaceRewardResultInfos;
    decoded.RaceRewardResultInfos = [
      ...(Array.isArray(existing) ? existing : []),
      ...infos.total,
    ];
  }
  if (infos.daily.length > 0) {
    const existing = decoded.RaceDailyRewardResultInfos;
    decoded.RaceDailyRewardResultInfos = [
      ...(Array.isArray(existing) ? existing : []),
      ...infos.daily,
    ];
  }
}

/**
 * This player's unshown results, oldest marker first, each marked shown in the
 * same transaction so it is served exactly once.
 */
export async function takeRaceResultInfos(
  tx: Executor,
  playerId: string,
): Promise<RaceResultInfos> {
  const rows = await tx
    .select({ id: playerEntities.id, blob: playerEntities.blob })
    .from(playerEntities)
    .where(
      and(
        eq(playerEntities.playerId, playerId),
        like(playerEntities.kind, `${RACE_PAYOUT_KIND_PREFIX}%`),
      ),
    )
    .orderBy(asc(playerEntities.kind), asc(playerEntities.ordinal));
  const out: RaceResultInfos = { total: [], daily: [] };
  for (const row of rows) {
    const marker = parseRacePayoutMarker(row.blob);
    if (marker === null || marker.shown) continue;
    if (marker.type === RACE_TOTAL_REWARD_TYPE) {
      out.total.push(totalRaceResultInfo(marker));
    } else {
      out.daily.push(dailyRaceResultInfo(marker));
    }
    await tx
      .update(playerEntities)
      .set({
        blob: encodeJsonSingletonBlob({ ...marker, shown: true } as unknown as Decoded),
      })
      .where(eq(playerEntities.id, row.id));
  }
  return out;
}

/**
 * Shared raid helpers: the wire-message builders, the per-player raid profile
 * loader and the reward plumbing used by every `Marathon:Raid*` endpoint and by
 * `Marathon:Top`'s raid fields. Everything here is pure except the three loaders
 * that take an `Executor`.
 */
import { and, eq, inArray } from 'drizzle-orm';
import type { Decoded } from '@sumire-sr/protocol/runtime/proto.ts';
import { db } from '../../db/client.ts';
import { marathonRaidParticipants, marathonRaids, players, type RaidLiveCardInfo } from '../../db/schema.ts';
import type { Executor } from '../../db/tx.ts';
import { getReward } from '../../master/index.ts';
import { applyGrants, parseInlineRewardRef } from '../../master/reward.ts';
import { profileShowpieces, publicUserIdOf } from '../friendLinks.ts';
import { getSingleton } from '../playerState.ts';
import { pushUpdated } from '../quest.ts';
import {
  classifyRaidForPlayer,
  rankRaidParticipants,
  resolveRaidRewardResources,
  type RaidRewardResourceRow,
  type RankedRaidParticipant,
} from './raidLogic.ts';

export const HOST_USER_MSG = 'Solis.Common.Proto.Api.MarathonRaidHostUser';
export const QUEST_PROGRESS_MSG = 'Solis.Common.Proto.Api.MarathonRaidQuestProgress';
export const RANKED_USER_MSG = 'Solis.Common.Proto.Api.MarathonRaidRankedUser';
export const SIMPLE_RANKED_USER_MSG = 'Solis.Common.Proto.Api.MarathonRaidSimpleRankedUser';
export const RAID_RESULT_MSG = 'Solis.Common.Proto.Api.MarathonRaidResult';
export const LIVE_CARD_INFO_MSG = 'Solis.Common.Proto.Api.LiveCardInfo';
export const LADDER_PROGRESS_INFO_MSG = 'Solis.Common.Proto.Api.LadderProgressInfo';

// Solis.Common.Proto.MarathonRaidQuestProgressType
export const PROGRESS_TYPE = {
  Joinable: 1,
  Progressing: 2,
  Finished: 3,
  History: 4,
} as const;

export type MarathonRaidRow = typeof marathonRaids.$inferSelect;
export type MarathonRaidParticipantRow = typeof marathonRaidParticipants.$inferSelect;

/** Everything the raid messages need from one player's card/profile. */
export interface RaidPlayerProfile {
  playerId: string;
  userId: string;
  name: string;
  managerLevel: number;
  emblemId: string;
  decorationId: string;
  favoriteCard: Decoded;
  favoritePhoto: Decoded;
}

/** Load the raid-visible profile of each player id, skipping ids with no player row. */
export async function loadRaidPlayerProfiles(
  playerIds: readonly string[],
  exec: Executor = db,
): Promise<Map<string, RaidPlayerProfile>> {
  const profiles = new Map<string, RaidPlayerProfile>();
  const unique = [...new Set(playerIds.filter((id) => id !== ''))];
  if (unique.length === 0) return profiles;

  const rows = await exec.select().from(players).where(inArray(players.id, unique));
  for (const pl of rows) {
    const user = await getSingleton(pl.id, 'User', exec);
    const profile = await getSingleton(pl.id, 'Profile', exec);
    const showpieces = await profileShowpieces(pl.id, user, profile, exec);
    profiles.set(pl.id, {
      playerId: pl.id,
      userId: publicUserIdOf(pl),
      name: String(pl.name ?? ''),
      managerLevel: Number(pl.level ?? 0),
      emblemId: String(user?.EmblemId ?? ''),
      decorationId: String(profile?.DecorationId ?? ''),
      favoriteCard: showpieces.FavoriteCard,
      favoritePhoto: showpieces.FavoritePhoto,
    });
  }
  return profiles;
}

/** `MarathonRaidHostUser` for a raid host, with empty defaults for an unknown player. */
export function buildHostUser(
  profile: RaidPlayerProfile | undefined,
  fallbackPlayerId: string,
  isFriend: boolean,
): Decoded {
  return {
    __msg: HOST_USER_MSG,
    Name: profile?.name ?? 'Manager',
    IsFriend: isFriend,
    FavoriteCard:
      profile?.favoriteCard ?? ({ __msg: 'Solis.Common.Proto.Api.FavoriteCardInfo' } as Decoded),
    FavoritePhoto:
      profile?.favoritePhoto ?? ({ __msg: 'Solis.Common.Proto.Api.FavoritePhotoInfo' } as Decoded),
    DecorationId: profile?.decorationId ?? '',
    UserId: profile?.userId ?? fallbackPlayerId,
  } as Decoded;
}

/** `LiveCardInfo` for each stored raid deck slot. */
export function buildLiveCardInfos(cards: readonly RaidLiveCardInfo[]): Decoded[] {
  return cards.map(
    (c) =>
      ({
        __msg: LIVE_CARD_INFO_MSG,
        Position: c.Position,
        CardId: c.CardId,
        Level: c.Level,
        Rarity: c.Rarity,
        EvolutionLevel: c.EvolutionLevel,
      }) as Decoded,
  );
}

/**
 * Rank the participants and build both ranked-user lists. `ranked` carries the
 * ranking metadata (rank / MVP) that reward paths need; the two lists are the
 * wire messages.
 */
export function buildRankedUsers(
  participants: readonly MarathonRaidParticipantRow[],
  profiles: ReadonlyMap<string, RaidPlayerProfile>,
): {
  ranked: RankedRaidParticipant<MarathonRaidParticipantRow>[];
  rankedUsers: Decoded[];
  simpleRankedUsers: Decoded[];
} {
  const ranked = rankRaidParticipants(participants);
  const rankedUsers: Decoded[] = [];
  const simpleRankedUsers: Decoded[] = [];
  for (const { participant, rank } of ranked) {
    const profile = profiles.get(participant.playerId);
    const userName = profile?.name ?? '';
    const userId = profile?.userId ?? participant.playerId;
    rankedUsers.push({
      __msg: RANKED_USER_MSG,
      Rank: rank,
      UserName: userName,
      ManagerLevel: profile?.managerLevel ?? 0,
      Score: participant.score,
      EmblemId: profile?.emblemId ?? '',
      UserId: userId,
      CardInfos: buildLiveCardInfos(participant.cardInfos),
    } as Decoded);
    simpleRankedUsers.push({
      __msg: SIMPLE_RANKED_USER_MSG,
      Rank: rank,
      UserName: userName,
      UserId: userId,
    } as Decoded);
  }
  return { ranked, rankedUsers, simpleRankedUsers };
}

/** `MarathonRaidQuestProgress` for one raid as seen by the caller. */
export function buildQuestProgress(
  raid: MarathonRaidRow,
  joinedUserCount: number,
  hostUser: Decoded,
  progressType: number,
): Decoded {
  return {
    __msg: QUEST_PROGRESS_MSG,
    RaidId: raid.id,
    HostUser: hostUser,
    RaidEndTime: raid.expiresAt.getTime(),
    JoinedUserCount: joinedUserCount,
    ClearScore: raid.clearScore,
    TotalScore: raid.totalScore,
    DifficultyNumber: raid.difficultyNumber,
    DifficultyLevel: raid.difficultyLevel,
    ProgressType: progressType,
    LiveSkipType: raid.liveSkipType,
  } as Decoded;
}

/** `MarathonRaidResult` for the caller, including the elapsed raid time. */
export function buildRaidResult(args: {
  raid: MarathonRaidRow;
  callerPlayerId: string;
  participants: readonly MarathonRaidParticipantRow[];
  profiles: ReadonlyMap<string, RaidPlayerProfile>;
  clearRewards: Decoded[];
  mvpRewards: Decoded[];
  now: number;
}): Decoded {
  const { ranked, rankedUsers } = buildRankedUsers(args.participants, args.profiles);
  const caller = ranked.find((entry) => entry.participant.playerId === args.callerPlayerId);
  const score = caller?.participant.score ?? 0;
  const rank = caller?.rank ?? 0;
  const endMs = args.raid.finishedAt
    ? args.raid.finishedAt.getTime()
    : Math.min(args.now, args.raid.expiresAt.getTime());
  const elapsedMs = Math.max(
    0,
    Math.min(2_147_483_647, Math.floor(endMs - args.raid.startedAt.getTime())),
  );
  return {
    __msg: RAID_RESULT_MSG,
    IsClear: args.raid.cleared,
    Score: score,
    ClearScore: args.raid.clearScore,
    TotalScore: args.raid.totalScore,
    ElapsedMilliSeconds: elapsedMs,
    Rank: rank,
    JoinedUserCount: args.participants.length,
    MvpRewards: args.mvpRewards,
    RankedUsers: rankedUsers,
    ClearRewards: args.clearRewards,
  } as Decoded;
}

/** Count the player's progressing and finished (unclaimed/history) raids in a marathon. */
export async function countPlayerRaids(
  playerId: string,
  marathonId: string,
  now: number,
  exec: Executor = db,
): Promise<{ progressing: number; finished: number }> {
  const rows = await exec
    .select({ raid: marathonRaids, participant: marathonRaidParticipants })
    .from(marathonRaidParticipants)
    .innerJoin(marathonRaids, eq(marathonRaidParticipants.raidId, marathonRaids.id))
    .where(
      and(
        eq(marathonRaidParticipants.playerId, playerId),
        eq(marathonRaids.marathonId, marathonId),
      ),
    );

  let progressing = 0;
  let finished = 0;
  for (const row of rows) {
    const view = classifyRaidForPlayer(row.raid, row.participant, now);
    if (view === 'progressing') progressing += 1;
    else if (view === 'finished') finished += 1;
  }
  return { progressing, finished };
}

/**
 * Merge the `UpdatedData` fragment a grant returned into `target`: repeated
 * fields append (so repeated keys accumulate), singletons overwrite.
 */
export function mergeUpdatedData(target: Decoded, source: Decoded | null | undefined): void {
  if (!source) return;
  for (const [key, val] of Object.entries(source)) {
    if (key === '__msg' || val == null) continue;
    if (Array.isArray(val)) {
      for (const item of val) pushUpdated(target, key, item as Decoded);
    } else {
      target[key] = val;
    }
  }
}

/**
 * Grant one raid reward reference (an inline reward ref or a `Reward` master
 * id) to a player. Raid rewards scale with the raid difficulty. Returns the
 * `RewardResult` list and folds the player's updated elements into `updated`.
 */
export async function grantRaidRewardRef(
  playerId: string,
  rewardRef: string,
  difficultyNumber: number,
  updated: Decoded,
  exec: Executor,
): Promise<Decoded[]> {
  if (!rewardRef) return [];

  let grants = parseInlineRewardRef(rewardRef);
  if (grants === null) {
    const reward = await getReward(rewardRef);
    if (!reward) return [];
    grants = resolveRaidRewardResources(
      (reward.Resources as RaidRewardResourceRow[] | null) ?? [],
      difficultyNumber,
    );
  }

  const positive = grants.filter((g) => g.amount > 0);
  if (positive.length === 0) return [];

  const applied = await applyGrants(playerId, positive, exec);
  mergeUpdatedData(updated, applied.updated);
  return applied.results;
}

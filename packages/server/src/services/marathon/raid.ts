/**
 * Raid (協力ライブ, `MarathonType_Raid` = 2) RPC handlers.
 *
 * Read paths (list, history, detail, ranking, deck) and write paths (start,
 * join, finish, raid stamina recovery) are backed by `marathon_raids` /
 * `marathon_raid_participants`, `raidLogic.ts`, `raidStore.ts`, and `state.ts`.
 * `StartRaid` and `JoinRaid` run the server-side live sim; clear/MVP rewards
 * settle idempotently per participant (`rewardClaimed`).
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { and, desc, eq, inArray } from 'drizzle-orm';
import { register, type RpcContext } from '../handlers.ts';
import type { Decoded } from '@sumire-sr/protocol/runtime/proto.ts';
import { db } from '../../db/client.ts';
import { withPlayerTx, type Executor } from '../../db/tx.ts';
import { marathonRaids, marathonRaidParticipants, type RaidLiveCardInfo } from '../../db/schema.ts';
import { getItem, getLiveAbility, getMarathonLiveBonus, getRaidQuestByMarathonId, listMarathonQuests } from '../../master/index.ts';
import { addManagerExp } from '../../master/reward.ts';
import { commonResponse } from '../activity.ts';
import { saveDeckRequest } from '../deck.ts';
import { AppRpcError, ERROR_ACTION, ERROR_CODE, GRPC_STATUS } from '../errors.ts';
import { friendIds } from '../friendLinks.ts';
import { getItemAmount, spendItem } from '../inventory.ts';
import { loadLiveFormation, prepareLiveInput, type PrepareLiveInputReport } from '../liveInput.ts';
import { unlockLiveMusic } from '../liveMusic.ts';
import { MissionType, advanceUserMissions } from '../missionProgress.ts';
import { listElements } from '../playerState.ts';
import { compactUpdated, pushUpdated, questStartRankPatterns, withQuestPlayer } from '../quest.ts';
import { maxActorSkills, simulate } from '../../live/engine.ts';
import type { Input } from '../../live/input.ts';
import type { LiveResult } from '../../live/types.ts';
import { marathonConfig, marathonWindowFor } from './catalog.ts';
import { buildDeckInfo, type QuestRow } from './deck.ts';
import {
  ensureMarathonMissionRows,
  RAID_LIMIT_HOURS,
  RAID_REQUIRED_POINT_FRIEND_DISCOUNT_RATE_PERMIL,
  RAID_STAMINA_DEFAULTS,
  resolveRaidMarathonItemIds,
  type RaidQuestDifficultyRow,
  type RaidQuestRow,
} from './eventInfo.ts';
import { buildUserMarathonInfo } from './index.ts';
import { liveBonusInfos } from './liveBonus.ts';
import { marathonBonusEffects, marathonLiveAbilityLevel, marathonPassiveEffects } from './liveBonusEffect.ts';
import { n } from './numeric.ts';
import {
  applyRaidDamage,
  classifyRaidForPlayer,
  isRaidFinished,
  liveQuestFromRaidRows,
  raidClearRewardId,
  raidQuestUnlockState,
  raidStaminaCost,
  rankRaidParticipants,
  shouldGrantRaidClearRewards,
} from './raidLogic.ts';
import {
  buildHostUser,
  buildQuestProgress,
  buildRaidResult,
  buildRankedUsers,
  countPlayerRaids,
  grantRaidRewardRef,
  loadRaidPlayerProfiles,
  PROGRESS_TYPE,
  type MarathonRaidParticipantRow,
  type MarathonRaidRow,
} from './raidStore.ts';
import {
  ALREADY_MAX_STAMINA_MESSAGE,
  applyStaminaItems,
  currentRaidStamina,
  currentStamina,
  loadMarathonState,
  saveMarathonState,
  type MarathonState,
} from './state.ts';

const UPDATED_DATA_MSG = 'Solis.Common.Proto.Api.UpdatedData';
const LIST_RAID_MSG = 'Solis.Common.Proto.Api.MarathonRaidListResponse';
const CHECK_PROGRESS_MSG = 'Solis.Common.Proto.Api.MarathonRaidCheckProgressResponse';
const LIST_HISTORY_MSG = 'Solis.Common.Proto.Api.MarathonRaidListHistoryResponse';
const HISTORY_DETAIL_MSG = 'Solis.Common.Proto.Api.MarathonRaidGetHistoryDetailResponse';
const LIST_RANKING_MSG = 'Solis.Common.Proto.Api.MarathonRaidListRankingResponse';
const START_RAID_MSG = 'Solis.Common.Proto.Api.MarathonRaidStartResponse';
const JOIN_RAID_MSG = 'Solis.Common.Proto.Api.MarathonRaidJoinResponse';
const FINISH_RAID_MSG = 'Solis.Common.Proto.Api.MarathonRaidFinishResponse';
const LIST_RAID_DECK_MSG = 'Solis.Common.Proto.Api.MarathonListRaidDeckResponse';
const RAID_DECK_SAVE_MSG = 'Solis.Common.Proto.Api.MarathonRaidDeckSaveResponse';
const QUEST_REWARD_MSG = 'Solis.Common.Proto.Api.QuestReward';
const USER_ITEM_MSG = 'Solis.Common.Proto.Transaction.UserItem';
const RAID_MARATHON_TYPE = 2;
const RANK_PATTERN_AREA_TYPE_DAILY = 3;
const LIST_RAID_LIMIT = 100;
const LIST_HISTORY_LIMIT = 50;
const UPDATE_ENABLE_MS = 5000;

function s(value: unknown): string {
  return value == null ? '' : String(value);
}

function emptyUpdated(): Decoded {
  return { __msg: UPDATED_DATA_MSG } as Decoded;
}

/** Participants of each raid, keyed by raid id. */
function groupParticipantsByRaid(
  participants: readonly MarathonRaidParticipantRow[],
): Map<string, MarathonRaidParticipantRow[]> {
  const byRaid = new Map<string, MarathonRaidParticipantRow[]>();
  for (const participant of participants) {
    const list = byRaid.get(participant.raidId);
    if (list === undefined) byRaid.set(participant.raidId, [participant]);
    else list.push(participant);
  }
  return byRaid;
}

/** Look up a marathon's raid quest row and a specific difficulty entry. */
async function loadRaidDifficulty(
  marathonId: string,
  difficultyNumber: number,
): Promise<{ raidRow: RaidQuestRow | null; diff: RaidQuestDifficultyRow | undefined }> {
  const raidRow = (await getRaidQuestByMarathonId(marathonId)) as RaidQuestRow | null;
  const diff = (raidRow?.Difficulties ?? []).find(
    (row) => n(row.DifficultyNumber) === difficultyNumber,
  );
  return { raidRow, diff };
}

/** Persist `finishedAt` when an uncleared raid has passed its expiry time. */
async function expireIfNeeded(
  raid: MarathonRaidRow,
  now: number,
  exec: Executor,
): Promise<MarathonRaidRow> {
  if (!raid.cleared && raid.finishedAt === null && now >= raid.expiresAt.getTime()) {
    await exec
      .update(marathonRaids)
      .set({ finishedAt: raid.expiresAt })
      .where(eq(marathonRaids.id, raid.id));
    return { ...raid, finishedAt: raid.expiresAt };
  }
  return raid;
}

/** Grant manager experience when positive and fold resulting updates into `updated`. */
async function grantManagerExp(
  playerId: string,
  amount: number,
  updated: Decoded,
  tx: Executor,
): Promise<void> {
  if (amount <= 0) return;
  const granted = await addManagerExp(playerId, amount, tx);
  if (granted.user) updated.User = granted.user;
  for (const photo of granted.photos) pushUpdated(updated, 'Photos', photo);
}

/** Advance `MarathonRaidClearCount` (+1), unlock live music, and record cleared difficulty in state. */
async function settleRaidClearProgression(args: {
  playerId: string;
  marathonId: string;
  eventMissionId: string;
  difficultyNumber: number;
  musicId: string;
  state: MarathonState;
  now: number;
  updated: Decoded;
  tx: Executor;
}): Promise<void> {
  args.state.clearedRaidDifficulties = {
    ...(args.state.clearedRaidDifficulties ?? {}),
    [String(args.difficultyNumber)]: true,
  };
  await ensureMarathonMissionRows(args.playerId, args.eventMissionId, args.now, args.tx);
  for (const row of await advanceUserMissions(
    args.playerId,
    MissionType.MarathonRaidClearCount,
    1,
    [],
    args.tx,
  )) {
    pushUpdated(args.updated, 'Missions', row);
  }
  if (args.musicId !== '') {
    await unlockLiveMusic(args.playerId, args.musicId, args.updated, args.tx);
  }
}

/** Run the server-side live simulation for one raid attempt using owned marathon bonuses. */
async function runRaidLive(args: {
  playerId: string;
  deckNumber: number;
  isSkip: boolean;
  raidRow: RaidQuestRow;
  diff: RaidQuestDifficultyRow;
  state: MarathonState;
  seed: bigint;
  tx: Executor;
  log: RpcContext['fastifyReq']['log'];
}): Promise<{
  result: LiveResult;
  score: number;
  rankPatterns: Decoded[];
  cardInfos: RaidLiveCardInfo[];
}> {
  const { playerId, deckNumber, isSkip, raidRow, diff, state, seed, tx, log } = args;
  const questLike = liveQuestFromRaidRows(raidRow, diff);
  const formation = await loadLiveFormation(playerId, deckNumber, tx);
  const reqLike = {
    QuestId: s(raidRow.Id),
    DeckNumber: deckNumber,
    PlayCount: 1,
    IsSkip: isSkip,
    UserBuddyDeckPositions: [],
  } as Decoded;

  const ownedBonuses = liveBonusInfos(state).map((row) => ({
    LiveBonusId: s(row.LiveBonusId),
    Amount: n(row.Amount),
  }));
  const resolvedBonusEffects = new Map<string, ReturnType<typeof marathonLiveAbilityLevel>>();
  for (const ownedBonus of ownedBonuses) {
    if (resolvedBonusEffects.has(ownedBonus.LiveBonusId)) continue;
    const bonusMaster = await getMarathonLiveBonus(ownedBonus.LiveBonusId);
    if (bonusMaster === null) continue;
    const abilityId = s(bonusMaster.LiveAbilityId);
    if (abilityId === '') continue;
    const ability = await getLiveAbility(abilityId);
    if (ability === null) continue;
    const selected = marathonLiveAbilityLevel(
      (ability.Levels as Decoded[] | null) ?? [],
      n(bonusMaster.LiveAbilityLevel),
    );
    if (selected !== undefined) {
      resolvedBonusEffects.set(ownedBonus.LiveBonusId, { ...selected, liveAbilityId: abilityId });
    }
  }

  const effects = marathonBonusEffects(ownedBonuses, (id) => resolvedBonusEffects.get(id));
  const bonusSkills = marathonPassiveEffects(ownedBonuses, (id) => resolvedBonusEffects.get(id));
  const inputReport: PrepareLiveInputReport = { droppedBonusSkills: 0 };
  const input = await prepareLiveInput(
    playerId,
    reqLike,
    questLike as unknown as Parameters<typeof prepareLiveInput>[2],
    seed,
    formation,
    tx,
    {
      extraDeckBonuses: effects,
      extraBonusSkills: bonusSkills,
      report: inputReport,
    },
  );
  if (inputReport.droppedBonusSkills > 0) {
    log.warn(
      { playerId, dropped: inputReport.droppedBonusSkills, cap: maxActorSkills },
      'marathon raid passive bonus skills truncated to the engine skill cap',
    );
  }

  const result = simulate(input as Input) as LiveResult;
  const playerResult = result.UserInfos?.[0]?.UserResult;
  if (!playerResult) throw new Error('raid live produced no player result');
  const score = n(playerResult.Score);
  if (score < 0) throw new Error('raid live score is negative');

  const rankPatterns = questStartRankPatterns(questLike, RANK_PATTERN_AREA_TYPE_DAILY);
  const ownedCards = await listElements(playerId, 'Cards', tx);
  const cardById = new Map(ownedCards.map((row) => [s(row.CardId), row]));
  const cardInfos: RaidLiveCardInfo[] = formation.Positions
    .filter((pos) => s(pos.CardId) !== '')
    .sort((a, b) => n(a.Position) - n(b.Position))
    .map((pos) => {
      const card = cardById.get(s(pos.CardId));
      return {
        Position: n(pos.Position),
        CardId: s(pos.CardId),
        Level: n(card?.Level),
        Rarity: n(card?.Rarity),
        EvolutionLevel: n(card?.EvolutionLevel),
      };
    });

  return { result, score, rankPatterns, cardInfos };
}

/**
 * The live quest of a raid difficulty, or null when the marathon has no raid
 * quest / the difficulty is unknown. A raid id may stand in for an explicit
 * difficulty: the raid's own `difficultyNumber` is used instead.
 */
async function resolveRaidQuest(
  marathonId: string,
  difficultyNumber: number,
  raidId: string,
): Promise<QuestRow | null> {
  if (marathonId === '') return null;
  const raidRow = (await getRaidQuestByMarathonId(marathonId)) as RaidQuestRow | null;
  if (!raidRow) return null;
  let difficulty = difficultyNumber;
  if (difficulty <= 0 && raidId !== '') {
    const [raid] = await db
      .select({ difficultyNumber: marathonRaids.difficultyNumber })
      .from(marathonRaids)
      .where(eq(marathonRaids.id, raidId))
      .limit(1);
    difficulty = raid ? raid.difficultyNumber : 0;
  }
  const diff = (raidRow.Difficulties ?? []).find((row) => n(row.DifficultyNumber) === difficulty);
  return diff ? (liveQuestFromRaidRows(raidRow, diff) as unknown as QuestRow) : null;
}

register(
  'Marathon:ListRaid',
  async (ctx: RpcContext) => {
    const req = (ctx.request ?? {}) as Decoded;
    return withQuestPlayer(ctx, 'Marathon:ListRaid', async (playerId) => {
      const now = Date.now();
      const marathonId = s(req.MarathonId);
      const raids = await db
        .select()
        .from(marathonRaids)
        .where(eq(marathonRaids.marathonId, marathonId))
        .orderBy(desc(marathonRaids.startedAt))
        .limit(LIST_RAID_LIMIT);
      if (raids.length === 0) {
        return {
          __msg: LIST_RAID_MSG,
          JoinableQuests: [],
          ProgressingQuests: [],
          FinishedQuests: [],
          UpdateEnableTime: now + UPDATE_ENABLE_MS,
          CommonResponse: commonResponse(emptyUpdated()),
        } as Decoded;
      }

      const participants = await db
        .select()
        .from(marathonRaidParticipants)
        .where(inArray(marathonRaidParticipants.raidId, raids.map((raid) => raid.id)));
      const byRaid = groupParticipantsByRaid(participants);
      const profiles = await loadRaidPlayerProfiles(raids.map((raid) => raid.hostPlayerId), db);
      const friends = new Set(await friendIds(playerId, db));

      const joinable: Decoded[] = [];
      const progressing: Decoded[] = [];
      const finished: Decoded[] = [];
      for (const raid of raids) {
        const list = byRaid.get(raid.id) ?? [];
        const callerP = list.find((participant) => participant.playerId === playerId);
        const hostUser = buildHostUser(
          profiles.get(raid.hostPlayerId),
          raid.hostPlayerId,
          friends.has(raid.hostPlayerId),
        );
        const view = classifyRaidForPlayer(raid, callerP, now);
        if (view === 'joinable') {
          joinable.push(buildQuestProgress(raid, list.length, hostUser, PROGRESS_TYPE.Joinable));
        } else if (view === 'progressing') {
          progressing.push(buildQuestProgress(raid, list.length, hostUser, PROGRESS_TYPE.Progressing));
        } else if (view === 'finished') {
          finished.push(buildQuestProgress(raid, list.length, hostUser, PROGRESS_TYPE.Finished));
        }
      }

      return {
        __msg: LIST_RAID_MSG,
        JoinableQuests: joinable,
        ProgressingQuests: progressing,
        FinishedQuests: finished,
        UpdateEnableTime: now + UPDATE_ENABLE_MS,
        CommonResponse: commonResponse(emptyUpdated()),
      } as Decoded;
    });
  },
  { ownsState: true },
);

register(
  'Marathon:CheckRaidProgress',
  async (ctx: RpcContext) => {
    const req = (ctx.request ?? {}) as Decoded;
    return withQuestPlayer(ctx, 'Marathon:CheckRaidProgress', async () => {
      const marathonId = s(req.MarathonId);
      const raidId = s(req.RaidId);
      const [raid] = await db
        .select()
        .from(marathonRaids)
        .where(and(eq(marathonRaids.id, raidId), eq(marathonRaids.marathonId, marathonId)))
        .limit(1);
      return {
        __msg: CHECK_PROGRESS_MSG,
        Finished: !raid || isRaidFinished(raid, Date.now()),
        CommonResponse: commonResponse(emptyUpdated()),
      } as Decoded;
    });
  },
  { ownsState: true },
);

register(
  'Marathon:ListRaidHistory',
  async (ctx: RpcContext) => {
    const req = (ctx.request ?? {}) as Decoded;
    return withQuestPlayer(ctx, 'Marathon:ListRaidHistory', async (playerId) => {
      const now = Date.now();
      const marathonId = s(req.MarathonId);
      const rows = await db
        .select({ raid: marathonRaids, participant: marathonRaidParticipants })
        .from(marathonRaidParticipants)
        .innerJoin(marathonRaids, eq(marathonRaidParticipants.raidId, marathonRaids.id))
        .where(
          and(
            eq(marathonRaidParticipants.playerId, playerId),
            eq(marathonRaids.marathonId, marathonId),
          ),
        )
        .orderBy(desc(marathonRaids.startedAt))
        .limit(LIST_HISTORY_LIMIT);

      const history = rows.filter(
        (row) => classifyRaidForPlayer(row.raid, row.participant, now) === 'history',
      );
      if (history.length === 0) {
        return {
          __msg: LIST_HISTORY_MSG,
          Quests: [],
          CommonResponse: commonResponse(emptyUpdated()),
        } as Decoded;
      }

      const participants = await db
        .select()
        .from(marathonRaidParticipants)
        .where(inArray(marathonRaidParticipants.raidId, history.map((row) => row.raid.id)));
      const byRaid = groupParticipantsByRaid(participants);
      const profiles = await loadRaidPlayerProfiles(history.map((row) => row.raid.hostPlayerId), db);
      const friends = new Set(await friendIds(playerId, db));

      const quests: Decoded[] = [];
      for (const row of history) {
        const raid = row.raid;
        const list = byRaid.get(raid.id) ?? [];
        const hostUser = buildHostUser(
          profiles.get(raid.hostPlayerId),
          raid.hostPlayerId,
          friends.has(raid.hostPlayerId),
        );
        quests.push(buildQuestProgress(raid, list.length, hostUser, PROGRESS_TYPE.History));
      }

      return {
        __msg: LIST_HISTORY_MSG,
        Quests: quests,
        CommonResponse: commonResponse(emptyUpdated()),
      } as Decoded;
    });
  },
  { ownsState: true },
);

register(
  'Marathon:GetRaidHistoryDetail',
  async (ctx: RpcContext) => {
    const req = (ctx.request ?? {}) as Decoded;
    return withQuestPlayer(ctx, 'Marathon:GetRaidHistoryDetail', async (playerId) => {
      const now = Date.now();
      const marathonId = s(req.MarathonId);
      const raidId = s(req.RaidId);
      const [raid] = await db
        .select()
        .from(marathonRaids)
        .where(and(eq(marathonRaids.id, raidId), eq(marathonRaids.marathonId, marathonId)))
        .limit(1);
      if (!raid) throw new Error(`Marathon:GetRaidHistoryDetail: raid not found: ${raidId}`);

      const participants = await db
        .select()
        .from(marathonRaidParticipants)
        .where(eq(marathonRaidParticipants.raidId, raidId));
      const profiles = await loadRaidPlayerProfiles(participants.map((row) => row.playerId), db);
      const callerP = participants.find((row) => row.playerId === playerId);
      const clearRewards = (callerP?.clearRewards as Decoded[]) ?? [];
      const mvpRewards = (callerP?.mvpRewards as Decoded[]) ?? [];

      return {
        __msg: HISTORY_DETAIL_MSG,
        RaidResult: buildRaidResult({
          raid,
          callerPlayerId: playerId,
          participants,
          profiles,
          clearRewards,
          mvpRewards,
          now,
        }),
        CommonResponse: commonResponse(emptyUpdated()),
      } as Decoded;
    });
  },
  { ownsState: true },
);

register(
  'Marathon:ListRaidRanking',
  async (ctx: RpcContext) => {
    const req = (ctx.request ?? {}) as Decoded;
    return withQuestPlayer(ctx, 'Marathon:ListRaidRanking', async (playerId) => {
      const marathonId = s(req.MarathonId);
      const raidId = s(req.RaidId);
      const [raid] = await db
        .select()
        .from(marathonRaids)
        .where(and(eq(marathonRaids.id, raidId), eq(marathonRaids.marathonId, marathonId)))
        .limit(1);
      if (!raid) throw new Error(`Marathon:ListRaidRanking: raid not found: ${raidId}`);

      const participants = await db
        .select()
        .from(marathonRaidParticipants)
        .where(eq(marathonRaidParticipants.raidId, raidId));
      const profiles = await loadRaidPlayerProfiles(
        [raid.hostPlayerId, ...participants.map((row) => row.playerId)],
        db,
      );
      const { rankedUsers } = buildRankedUsers(participants, profiles);
      const callerP = participants.find((row) => row.playerId === playerId);

      return {
        __msg: LIST_RANKING_MSG,
        RankedUsers: rankedUsers,
        SelfScore: callerP?.score ?? 0,
        HostUserName: profiles.get(raid.hostPlayerId)?.name ?? 'Manager',
        CommonResponse: commonResponse(emptyUpdated()),
      } as Decoded;
    });
  },
  { ownsState: true },
);

register(
  'Marathon:StartRaid',
  async (ctx: RpcContext) => {
    const req = (ctx.request ?? {}) as Decoded;
    return withQuestPlayer(ctx, 'Marathon:StartRaid', async (playerId) => {
      const marathonId = s(req.MarathonId);
      const difficultyNumber = n(req.DifficultyNumber);
      const deckNumber = n(req.DeckNumber);
      const isSkip = req.IsSkip === true;
      if (marathonId === '' || difficultyNumber <= 0 || deckNumber <= 0) {
        throw new Error('Marathon:StartRaid: marathonId, difficultyNumber, and deckNumber are required');
      }
      const seed = randomBytes(8).readBigUInt64BE();
      const now = Date.now();

      const out = await withPlayerTx(playerId, async (tx) => {
        const config = marathonConfig(marathonId);
        if (!config || config.type !== RAID_MARATHON_TYPE) {
          throw new Error(`Marathon:StartRaid: marathon is not a raid: ${marathonId}`);
        }
        const window = marathonWindowFor(marathonId, now);
        if (!window || !(now < window.endTime)) {
          throw new Error(`Marathon:StartRaid: marathon is not open: ${marathonId}`);
        }
        const { raidRow, diff } = await loadRaidDifficulty(marathonId, difficultyNumber);
        if (!raidRow || !diff) {
          throw new Error(`Marathon:StartRaid: raid difficulty ${difficultyNumber} not found for ${marathonId}`);
        }

        const state = await loadMarathonState(playerId, config, now, tx);
        const unlock = raidQuestUnlockState(
          marathonId,
          raidRow,
          state,
          await listMarathonQuests(marathonId),
        );
        if (!unlock.unlocked || !unlock.unlockedDifficulties?.has(difficultyNumber)) {
          throw new Error(`Marathon:StartRaid: raid difficulty ${difficultyNumber} is locked`);
        }

        const cur = currentRaidStamina(state, now);
        const cost = n(diff.RequiredRaidStamina);
        if (cur.stamina < cost) {
          throw new Error('Marathon:StartRaid: insufficient raid stamina');
        }
        state.raidStamina = cur.stamina - cost;
        state.raidStaminaUpdatedTime =
          state.raidStamina >= RAID_STAMINA_DEFAULTS.maxStamina ? now : cur.updated;

        const { result, score, rankPatterns, cardInfos } = await runRaidLive({
          playerId,
          deckNumber,
          isSkip,
          raidRow,
          diff,
          state,
          seed,
          tx,
          log: ctx.fastifyReq.log,
        });

        const clearScore = n(diff.ClearScore);
        const dmg = applyRaidDamage({ clearScore, totalScore: 0, cleared: false }, score);
        const startedAt = new Date(now);
        const expiresAt = new Date(now + RAID_LIMIT_HOURS * 3_600_000);
        const finishedAt = dmg.cleared ? startedAt : null;

        const [insertedRaid] = await tx
          .insert(marathonRaids)
          .values({
            id: randomUUID(),
            marathonId,
            raidQuestId: s(raidRow.Id),
            difficultyNumber,
            difficultyLevel: n(diff.DifficultyLevel),
            liveSkipType: n(diff.LiveSkipType) || 2,
            hostPlayerId: playerId,
            clearScore,
            totalScore: dmg.afterScore,
            startedAt,
            expiresAt,
            finishedAt,
            cleared: dmg.cleared,
          })
          .returning();

        const updated = emptyUpdated();
        const hostRewards = await grantRaidRewardRef(
          playerId,
          s(diff.HostRewardId),
          difficultyNumber,
          updated,
          tx,
        );
        await grantManagerExp(playerId, n(diff.RewardManagerExp), updated, tx);
        await ensureMarathonMissionRows(playerId, config.eventMissionId, now, tx);
        for (const row of await advanceUserMissions(
          playerId,
          MissionType.MarathonRaidHostCount,
          1,
          [],
          tx,
        )) {
          pushUpdated(updated, 'Missions', row);
        }

        let clearRewards: Decoded[] = [];
        let mvpRewards: Decoded[] = [];
        if (dmg.cleared) {
          clearRewards = await grantRaidRewardRef(
            playerId,
            raidClearRewardId(s(raidRow.Id), difficultyNumber),
            difficultyNumber,
            updated,
            tx,
          );
          if (score > 0) {
            mvpRewards = await grantRaidRewardRef(
              playerId,
              s(diff.MvpRewardId),
              difficultyNumber,
              updated,
              tx,
            );
          }
          await settleRaidClearProgression({
            playerId,
            marathonId,
            eventMissionId: config.eventMissionId,
            difficultyNumber,
            musicId: s(raidRow.MusicId),
            state,
            now,
            updated,
            tx,
          });
        }

        const [insertedParticipant] = await tx
          .insert(marathonRaidParticipants)
          .values({
            id: randomUUID(),
            raidId: insertedRaid.id,
            playerId,
            score,
            hitCount: 1,
            rewardClaimed: dmg.cleared,
            claimedAt: dmg.cleared ? startedAt : null,
            clearRewards: clearRewards as unknown as Record<string, unknown>[],
            mvpRewards: mvpRewards as unknown as Record<string, unknown>[],
            cardInfos,
            joinedAt: startedAt,
            updatedAt: startedAt,
          })
          .returning();

        await saveMarathonState(playerId, config.id, state, tx);
        const profiles = await loadRaidPlayerProfiles([playerId], tx);
        result.Cleared = dmg.cleared;
        const raidResult = buildRaidResult({
          raid: insertedRaid,
          callerPlayerId: playerId,
          participants: [insertedParticipant],
          profiles,
          clearRewards,
          mvpRewards,
          now,
        });

        return {
          response: {
            __msg: START_RAID_MSG,
            MarathonId: marathonId,
            DifficultyNumber: difficultyNumber,
            DifficultyLevel: insertedRaid.difficultyLevel,
            Result: result as unknown as Decoded,
            Reward: { __msg: QUEST_REWARD_MSG } as Decoded,
            HostRewards: hostRewards,
            RaidEndTime: expiresAt.getTime(),
            RaidResult: raidResult,
            BeforeScore: 0,
            RankPatterns: rankPatterns,
            LiveBonusId: '',
            CommonResponse: commonResponse(compactUpdated(updated)),
          } as Decoded,
          raidId: insertedRaid.id,
          score,
          totalScore: dmg.afterScore,
          clearScore,
          cleared: dmg.cleared,
        };
      });

      ctx.fastifyReq.log.info(
        {
          playerId,
          marathonId,
          raidId: out.raidId,
          difficultyNumber,
          score: out.score,
          totalScore: out.totalScore,
          clearScore: out.clearScore,
          cleared: out.cleared,
        },
        'marathon raid start',
      );
      return out.response;
    });
  },
  { ownsState: true },
);

register(
  'Marathon:JoinRaid',
  async (ctx: RpcContext) => {
    const req = (ctx.request ?? {}) as Decoded;
    return withQuestPlayer(ctx, 'Marathon:JoinRaid', async (playerId) => {
      const marathonId = s(req.MarathonId);
      const raidId = s(req.RaidId);
      const deckNumber = n(req.DeckNumber);
      const isSkip = req.IsSkip === true;
      if (marathonId === '' || raidId === '' || deckNumber <= 0) {
        throw new Error('Marathon:JoinRaid: marathonId, raidId, and deckNumber are required');
      }
      const seed = randomBytes(8).readBigUInt64BE();
      const now = Date.now();

      const out = await withPlayerTx(playerId, async (tx) => {
        const config = marathonConfig(marathonId);
        if (!config || config.type !== RAID_MARATHON_TYPE) {
          throw new Error(`Marathon:JoinRaid: marathon is not a raid: ${marathonId}`);
        }
        const window = marathonWindowFor(marathonId, now);
        if (!window || !(now < window.endTime)) {
          throw new Error(`Marathon:JoinRaid: marathon is not open: ${marathonId}`);
        }

        // Lock the raid row only inside withPlayerTx (never lock another player's row).
        const [rawRaid] = await tx
          .select()
          .from(marathonRaids)
          .where(and(eq(marathonRaids.id, raidId), eq(marathonRaids.marathonId, marathonId)))
          .for('update');
        if (!rawRaid) {
          return {
            earlyFinished: true as const,
            response: {
              __msg: JOIN_RAID_MSG,
              MarathonId: marathonId,
              DifficultyNumber: n(req.DifficultyNumber),
              DifficultyLevel: 0,
              JoinRewards: [],
              RaidEndTime: 0,
              BeforeScore: 0,
              RankPatterns: [],
              Finished: true,
              LiveBonusId: '',
              CommonResponse: commonResponse(emptyUpdated()),
            } as Decoded,
          };
        }

        const raid = await expireIfNeeded(rawRaid, now, tx);
        if (isRaidFinished(raid, now)) {
          return {
            earlyFinished: true as const,
            response: {
              __msg: JOIN_RAID_MSG,
              MarathonId: marathonId,
              DifficultyNumber: raid.difficultyNumber,
              DifficultyLevel: raid.difficultyLevel,
              JoinRewards: [],
              RaidEndTime: raid.expiresAt.getTime(),
              BeforeScore: raid.totalScore,
              RankPatterns: [],
              Finished: true,
              LiveBonusId: '',
              CommonResponse: commonResponse(emptyUpdated()),
            } as Decoded,
          };
        }

        const { raidRow, diff } = await loadRaidDifficulty(marathonId, raid.difficultyNumber);
        if (!raidRow || !diff) {
          throw new Error(`Marathon:JoinRaid: raid difficulty ${raid.difficultyNumber} not found for ${marathonId}`);
        }

        const state = await loadMarathonState(playerId, config, now, tx);
        const isFriend = (await friendIds(playerId, tx)).includes(raid.hostPlayerId);
        const cost = raidStaminaCost(
          n(diff.RequiredRaidStamina),
          isFriend,
          RAID_REQUIRED_POINT_FRIEND_DISCOUNT_RATE_PERMIL,
        );
        const cur = currentRaidStamina(state, now);
        if (cur.stamina < cost) {
          throw new Error('Marathon:JoinRaid: insufficient raid stamina');
        }
        state.raidStamina = cur.stamina - cost;
        state.raidStaminaUpdatedTime =
          state.raidStamina >= RAID_STAMINA_DEFAULTS.maxStamina ? now : cur.updated;

        const { result, score, rankPatterns, cardInfos } = await runRaidLive({
          playerId,
          deckNumber,
          isSkip,
          raidRow,
          diff,
          state,
          seed,
          tx,
          log: ctx.fastifyReq.log,
        });

        const dmg = applyRaidDamage(
          { clearScore: raid.clearScore, totalScore: raid.totalScore, cleared: raid.cleared },
          score,
        );
        const nowDate = new Date(now);
        const finishedAt = dmg.cleared ? nowDate : raid.finishedAt;
        await tx
          .update(marathonRaids)
          .set({
            totalScore: dmg.afterScore,
            cleared: dmg.cleared,
            finishedAt,
          })
          .where(eq(marathonRaids.id, raid.id));
        const updatedRaid: MarathonRaidRow = {
          ...raid,
          totalScore: dmg.afterScore,
          cleared: dmg.cleared,
          finishedAt,
        };

        const [existingParticipant] = await tx
          .select()
          .from(marathonRaidParticipants)
          .where(
            and(
              eq(marathonRaidParticipants.raidId, raidId),
              eq(marathonRaidParticipants.playerId, playerId),
            ),
          )
          .limit(1);
        if (existingParticipant) {
          await tx
            .update(marathonRaidParticipants)
            .set({
              score: existingParticipant.score + score,
              hitCount: existingParticipant.hitCount + 1,
              cardInfos,
              updatedAt: nowDate,
            })
            .where(eq(marathonRaidParticipants.id, existingParticipant.id));
        } else {
          await tx.insert(marathonRaidParticipants).values({
            id: randomUUID(),
            raidId,
            playerId,
            score,
            hitCount: 1,
            rewardClaimed: false,
            claimedAt: null,
            clearRewards: [],
            mvpRewards: [],
            cardInfos,
            joinedAt: nowDate,
            updatedAt: nowDate,
          });
        }

        const updated = emptyUpdated();
        const joinRewards = await grantRaidRewardRef(
          playerId,
          s(diff.JoinRewardId),
          raid.difficultyNumber,
          updated,
          tx,
        );
        await grantManagerExp(playerId, n(diff.RewardManagerExp), updated, tx);
        await ensureMarathonMissionRows(playerId, config.eventMissionId, now, tx);
        for (const row of await advanceUserMissions(
          playerId,
          MissionType.MarathonRaidJoinCount,
          1,
          [],
          tx,
        )) {
          pushUpdated(updated, 'Missions', row);
        }

        const participants = await tx
          .select()
          .from(marathonRaidParticipants)
          .where(eq(marathonRaidParticipants.raidId, raidId));
        let clearRewards: Decoded[] = [];
        let mvpRewards: Decoded[] = [];
        const callerIdx = participants.findIndex((row) => row.playerId === playerId);
        const callerP = callerIdx >= 0 ? participants[callerIdx] : undefined;

        if (dmg.cleared && callerP && shouldGrantRaidClearRewards(updatedRaid, callerP)) {
          clearRewards = await grantRaidRewardRef(
            playerId,
            raidClearRewardId(s(raidRow.Id), raid.difficultyNumber),
            raid.difficultyNumber,
            updated,
            tx,
          );
          const ranked = rankRaidParticipants(participants);
          if (ranked.find((entry) => entry.participant.playerId === playerId)?.isMvp) {
            mvpRewards = await grantRaidRewardRef(
              playerId,
              s(diff.MvpRewardId),
              raid.difficultyNumber,
              updated,
              tx,
            );
          }
          await tx
            .update(marathonRaidParticipants)
            .set({
              rewardClaimed: true,
              claimedAt: nowDate,
              clearRewards: clearRewards as unknown as Record<string, unknown>[],
              mvpRewards: mvpRewards as unknown as Record<string, unknown>[],
              updatedAt: nowDate,
            })
            .where(eq(marathonRaidParticipants.id, callerP.id));
          participants[callerIdx] = {
            ...callerP,
            rewardClaimed: true,
            claimedAt: nowDate,
            clearRewards: clearRewards as unknown as Record<string, unknown>[],
            mvpRewards: mvpRewards as unknown as Record<string, unknown>[],
            updatedAt: nowDate,
          };
          await settleRaidClearProgression({
            playerId,
            marathonId,
            eventMissionId: config.eventMissionId,
            difficultyNumber: raid.difficultyNumber,
            musicId: s(raidRow.MusicId),
            state,
            now,
            updated,
            tx,
          });
        }

        await saveMarathonState(playerId, config.id, state, tx);
        const profiles = await loadRaidPlayerProfiles(
          participants.map((row) => row.playerId),
          tx,
        );
        result.Cleared = dmg.cleared;
        const raidResult = buildRaidResult({
          raid: updatedRaid,
          callerPlayerId: playerId,
          participants,
          profiles,
          clearRewards,
          mvpRewards,
          now,
        });

        // Finished stays false for a successful join (including the killing
        // blow) so the client proceeds into the live instead of aborting.
        return {
          earlyFinished: false as const,
          response: {
            __msg: JOIN_RAID_MSG,
            MarathonId: marathonId,
            DifficultyNumber: raid.difficultyNumber,
            DifficultyLevel: raid.difficultyLevel,
            Result: result as unknown as Decoded,
            JoinRewards: joinRewards,
            RaidEndTime: raid.expiresAt.getTime(),
            RaidResult: raidResult,
            BeforeScore: dmg.beforeScore,
            RankPatterns: rankPatterns,
            Finished: false,
            LiveBonusId: '',
            CommonResponse: commonResponse(compactUpdated(updated)),
          } as Decoded,
          difficultyNumber: raid.difficultyNumber,
          score,
          beforeScore: dmg.beforeScore,
          totalScore: dmg.afterScore,
          clearScore: raid.clearScore,
          cleared: dmg.cleared,
        };
      });

      if (!out.earlyFinished) {
        ctx.fastifyReq.log.info(
          {
            playerId,
            marathonId,
            raidId,
            difficultyNumber: out.difficultyNumber,
            score: out.score,
            beforeScore: out.beforeScore,
            totalScore: out.totalScore,
            clearScore: out.clearScore,
            cleared: out.cleared,
          },
          'marathon raid join',
        );
      }
      return out.response;
    });
  },
  { ownsState: true },
);

register(
  'Marathon:FinishRaid',
  async (ctx: RpcContext) => {
    const req = (ctx.request ?? {}) as Decoded;
    return withQuestPlayer(ctx, 'Marathon:FinishRaid', async (playerId) => {
      const marathonId = s(req.MarathonId);
      const raidId = s(req.RaidId);
      if (marathonId === '' || raidId === '') {
        throw new Error('Marathon:FinishRaid: marathonId and raidId are required');
      }
      const now = Date.now();

      const out = await withPlayerTx(playerId, async (tx) => {
        const [rawRaid] = await tx
          .select()
          .from(marathonRaids)
          .where(and(eq(marathonRaids.id, raidId), eq(marathonRaids.marathonId, marathonId)))
          .for('update');
        if (!rawRaid) {
          throw new Error(`Marathon:FinishRaid: raid not found: ${raidId}`);
        }
        const raid = await expireIfNeeded(rawRaid, now, tx);
        const participants = await tx
          .select()
          .from(marathonRaidParticipants)
          .where(eq(marathonRaidParticipants.raidId, raidId));
        const callerP = participants.find((row) => row.playerId === playerId);
        if (!callerP) {
          throw new Error(`Marathon:FinishRaid: player ${playerId} did not participate in raid ${raidId}`);
        }

        const updated = emptyUpdated();
        let clearRewards = (callerP.clearRewards as Decoded[]) ?? [];
        let mvpRewards = (callerP.mvpRewards as Decoded[]) ?? [];
        let newlyClaimed = false;

        if (isRaidFinished(raid, now) && !callerP.rewardClaimed) {
          newlyClaimed = true;
          const nowDate = new Date(now);
          if (shouldGrantRaidClearRewards(raid, callerP)) {
            const { raidRow, diff } = await loadRaidDifficulty(marathonId, raid.difficultyNumber);
            if (raidRow) {
              clearRewards = await grantRaidRewardRef(
                playerId,
                raidClearRewardId(s(raidRow.Id), raid.difficultyNumber),
                raid.difficultyNumber,
                updated,
                tx,
              );
            }
            const ranked = rankRaidParticipants(participants);
            if (diff && ranked.find((entry) => entry.participant.playerId === playerId)?.isMvp) {
              mvpRewards = await grantRaidRewardRef(
                playerId,
                s(diff.MvpRewardId),
                raid.difficultyNumber,
                updated,
                tx,
              );
            }
            const config = marathonConfig(marathonId);
            if (config) {
              const state = await loadMarathonState(playerId, config, now, tx);
              await settleRaidClearProgression({
                playerId,
                marathonId,
                eventMissionId: config.eventMissionId,
                difficultyNumber: raid.difficultyNumber,
                musicId: s(raidRow?.MusicId),
                state,
                now,
                updated,
                tx,
              });
              await saveMarathonState(playerId, config.id, state, tx);
            }
          }
          await tx
            .update(marathonRaidParticipants)
            .set({
              rewardClaimed: true,
              claimedAt: nowDate,
              clearRewards: clearRewards as unknown as Record<string, unknown>[],
              mvpRewards: mvpRewards as unknown as Record<string, unknown>[],
              updatedAt: nowDate,
            })
            .where(eq(marathonRaidParticipants.id, callerP.id));
        }

        const profiles = await loadRaidPlayerProfiles(
          participants.map((row) => row.playerId),
          tx,
        );
        const raidResult = buildRaidResult({
          raid,
          callerPlayerId: playerId,
          participants,
          profiles,
          clearRewards,
          mvpRewards,
          now,
        });
        return {
          response: {
            __msg: FINISH_RAID_MSG,
            RaidResult: raidResult,
            CommonResponse: commonResponse(compactUpdated(updated)),
          } as Decoded,
          cleared: raid.cleared,
          newlyClaimed,
        };
      });

      ctx.fastifyReq.log.info(
        { playerId, marathonId, raidId, cleared: out.cleared, newlyClaimed: out.newlyClaimed },
        'marathon raid finish',
      );
      return out.response;
    });
  },
  { ownsState: true },
);

register(
  'Marathon:UseRaidStaminaRecoveryItem',
  async (ctx: RpcContext) => {
    const req = (ctx.request ?? {}) as Decoded;
    return withQuestPlayer(ctx, 'Marathon:UseRaidStaminaRecoveryItem', async (playerId) => {
      const now = Date.now();
      const marathonId = s(req.MarathonId);
      const amount = n(req.Amount);
      const { response, before, after } = await withPlayerTx(playerId, async (tx) => {
        const config = marathonConfig(marathonId);
        if (!config || config.type !== RAID_MARATHON_TYPE) {
          throw new Error(`Marathon:UseRaidStaminaRecoveryItem: marathon is not a raid: ${marathonId}`);
        }
        const window = marathonWindowFor(marathonId, now);
        if (!window || !(now < window.endTime)) {
          throw new Error(`Marathon:UseRaidStaminaRecoveryItem: marathon is not open: ${marathonId}`);
        }
        const { raidStaminaRecoveryItemId: itemId } = await resolveRaidMarathonItemIds(config.id);
        if (itemId === '') {
          throw new Error('Marathon:UseRaidStaminaRecoveryItem: raid stamina recovery item is missing');
        }
        const item = await getItem(itemId);
        const perItem = n(item?.Value);
        const max = RAID_STAMINA_DEFAULTS.maxStamina;
        const state = await loadMarathonState(playerId, config, now, tx);
        const cur = currentRaidStamina(state, now);

        let next: { stamina: number };
        try {
          next = applyStaminaItems({ stamina: cur.stamina, max, perItem, amount });
        } catch (error) {
          if (error instanceof Error && error.message === ALREADY_MAX_STAMINA_MESSAGE) {
            throw new AppRpcError(
              ERROR_CODE.ALREADY_MAXIMUM_STAMINA,
              ERROR_ACTION.HOME,
              'Marathon:UseRaidStaminaRecoveryItem: already maximum stamina',
              GRPC_STATUS.INVALID_ARGUMENT,
            );
          }
          throw error;
        }

        await spendItem(playerId, itemId, amount, tx);
        const updated = emptyUpdated();
        pushUpdated(updated, 'Items', {
          __msg: USER_ITEM_MSG,
          ItemId: itemId,
          Amount: await getItemAmount(playerId, itemId, tx),
        } as Decoded);

        state.raidStamina = next.stamina;
        state.raidStaminaUpdatedTime = next.stamina >= max ? now : cur.updated;
        await saveMarathonState(playerId, config.id, state, tx);

        const normalStamina = currentStamina(state, config, now);
        const counts = await countPlayerRaids(playerId, config.id, now, tx);
        return {
          response: {
            __msg: 'Solis.Common.Proto.Api.MarathonUseRaidStaminaRecoveryItemResponse',
            UserMarathonInfo: buildUserMarathonInfo(state, normalStamina, {
              stamina: { stamina: state.raidStamina, updated: state.raidStaminaUpdatedTime },
              progressingCount: counts.progressing,
              finishedCount: counts.finished,
            }),
            CommonResponse: commonResponse(compactUpdated(updated)),
          } as Decoded,
          before: cur.stamina,
          after: next.stamina,
        };
      });

      ctx.fastifyReq.log.info(
        { playerId, marathonId, amount, before, after },
        'marathon raid stamina recovery item used',
      );
      return response;
    });
  },
  { ownsState: true },
);

register(
  'Marathon:ListRaidDeck',
  async (ctx: RpcContext) => {
    const req = (ctx.request ?? {}) as Decoded;
    return withQuestPlayer(ctx, 'Marathon:ListRaidDeck', async (playerId) => {
      const marathonId = s(req.MarathonId);
      const raidId = s(req.RaidId);
      const quest = await resolveRaidQuest(marathonId, n(req.DifficultyNumber), raidId);

      const decks = (await listElements(playerId, 'Decks', db)).sort((a, b) => n(a.Number) - n(b.Number));
      const positionRows = await listElements(playerId, 'DeckPositions', db);
      const deckInfos: Decoded[] = [];
      for (const deck of decks) {
        deckInfos.push(await buildDeckInfo(playerId, n(deck.Number), positionRows, quest));
      }

      let rankedUsers: Decoded[] = [];
      if (raidId !== '') {
        const participants = await db
          .select()
          .from(marathonRaidParticipants)
          .where(eq(marathonRaidParticipants.raidId, raidId));
        const profiles = await loadRaidPlayerProfiles(participants.map((row) => row.playerId), db);
        rankedUsers = buildRankedUsers(participants, profiles).simpleRankedUsers;
      }

      return {
        __msg: LIST_RAID_DECK_MSG,
        DeckInfos: deckInfos,
        RankedUsers: rankedUsers,
        CommonResponse: commonResponse(emptyUpdated()),
      } as Decoded;
    });
  },
  { ownsState: true },
);

register(
  'Marathon:SaveRaidDeck',
  async (ctx: RpcContext) => {
    const req = (ctx.request ?? {}) as Decoded;
    return withQuestPlayer(ctx, 'Marathon:SaveRaidDeck', async (playerId) => {
      const quest = await resolveRaidQuest(s(req.MarathonId), n(req.DifficultyNumber), '');
      const saved = await saveDeckRequest(ctx, {
        Number: req.Number,
        Name: req.Name,
        UserDeckPositions: req.UserDeckPositions,
      } as Decoded);
      const data = (saved.CommonResponse as Decoded).UpdatedData as Decoded;
      const number = n((data.Decks as Decoded[])[0].Number);
      const deckInfo = await buildDeckInfo(playerId, number, (data.DeckPositions as Decoded[]) ?? [], quest);
      return {
        __msg: RAID_DECK_SAVE_MSG,
        DeckInfo: deckInfo,
        CommonResponse: saved.CommonResponse,
      } as Decoded;
    });
  },
  { ownsState: true },
);

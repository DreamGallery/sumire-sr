import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import userShape from '@sumire-sr/protocol/gen/Solis_Common_Proto_Transaction_User.ts';
import questShape from '@sumire-sr/protocol/gen/Solis_Common_Proto_Transaction_UserQuest.ts';
import { decodeMessage, Reader, type Decoded } from '@sumire-sr/protocol/runtime/proto.ts';
import { accounts, playerEntities, players } from '../db/schema.ts';
import type { Executor } from '../db/tx.ts';
import { listQuestContestRankingSeasons } from '../master/index.ts';
import { score64, scoreValue, type LiveInteger } from '../live/score64.ts';
import { rankingDivisionId } from '../profiles/sandbox/division.ts';
import { publicUserIdOf } from './friendLinks.ts';
import { decodeJsonSingletonBlob, getSingleton, putSingleton } from './playerState.ts';

// QuestRankingDisplayNum and QuestRankingLiveReplayableNum in Setting.
const DISPLAY_COUNT = 100;
const REPLAY_COUNT = 100;

type Entry = {
  id: string;
  userId: string;
  name: string;
  emblemId: string;
  score: bigint;
  seasonScore: bigint;
};

function bestKey(questId: string) {
  return 'QuestBestLiveResult:' + questId;
}

function deckKey(questId: string) {
  return 'QuestBestDeck:' + questId;
}

// Store the small board projection separately so listing the top 100 never
// deserializes 100 full beat-by-beat reports.
export async function saveContestBest(playerId: string, questId: string, replay: Decoded, tx: Executor) {
  const [info] = replay.Result.UserInfos;
  await putSingleton(playerId, bestKey(questId), replay, tx);
  await putSingleton(playerId, deckKey(questId), {
    Score: scoreValue(info.UserResult.Score),
    Cards: info.UserDeck?.Cards,
    DeckName: info.UserDeck?.DeckName,
  }, tx);
}

async function entries(playerId: string, questId: string, tx: Executor, seasonId?: string): Promise<Entry[]> {
  const self = await getSingleton(playerId, 'User', tx);
  if (!self) throw new Error('Quest: missing user for contest ranking');
  const profiles = alias(playerEntities, 'profiles');
  const rows = await tx.select({ player: players, user: profiles.blob, quest: playerEntities.blob })
    .from(playerEntities)
    .innerJoin(players, eq(players.id, playerEntities.playerId))
    .innerJoin(accounts, eq(accounts.id, players.accountId))
    .innerJoin(profiles, and(eq(profiles.playerId, players.id), eq(profiles.kind, 'User')))
    .where(and(eq(playerEntities.kind, 'Quests'), eq(playerEntities.entityKey, questId),
      isNull(accounts.deletedAt), eq(accounts.isBanned, false)));
  const board: Entry[] = [];
  const division = rankingDivisionId(self) ?? '';
  for (const row of rows) {
    const user = decodeMessage(userShape, new Reader(Buffer.from(row.user, 'base64')));
    if ((rankingDivisionId(user) ?? '') !== division) continue;
    const quest = decodeMessage(questShape, new Reader(Buffer.from(row.quest, 'base64')));
    const score = score64(quest.HighestScore);
    if (score === 0n) continue;
    board.push({
      id: row.player.id, userId: publicUserIdOf(row.player), name: user.Name ?? row.player.name,
      emblemId: user.EmblemId, score,
      seasonScore: seasonId && quest.CurrentRankingSeasonID === seasonId ? score64(quest.CurrentRankingHighestScore) : 0n,
    });
  }
  return board;
}

function precedes(score: bigint, id: string, otherScore: bigint, otherId: string) {
  return score > otherScore || (score === otherScore && id < otherId);
}

function position(board: Entry[], playerId: string, score: bigint, field: 'score' | 'seasonScore') {
  if (score === 0n) return 0;
  let place = 1;
  for (const row of board) {
    if (row.id !== playerId && precedes(row[field], row.id, score, playerId)) place++;
  }
  return place;
}

export async function contestPlacements(
  playerId: string, previous: Decoded, cleared: boolean, score: LiveInteger, now: number, tx: Executor,
) {
  const seasons = await listQuestContestRankingSeasons();
  const season = seasons.filter(s => s.Id && s.StartTime != null && s.StartTime <= now)
    .sort((a, b) => Number(b.StartTime) - Number(a.StartTime))[0];
  if (!season) throw new Error('Quest:Start: no active contest season');
  // Different players may clear the same song concurrently. Serialize the
  // placement and the one-time rank rewards until the new record is visible.
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${'contest:' + previous.QuestId}, 0))`);
  const board = await entries(playerId, previous.QuestId, tx, season.Id);
  const best = score64(previous.HighestScore);
  const start = Number(season.StartTime);
  if (previous.CurrentRankingSeasonID !== season.Id) {
    const legacy = !previous.CurrentRankingSeasonID;
    if (!legacy || !(previous.CurrentRankingHighestScoreTime >= start)) {
      previous.CurrentRankingHighestScore = 0;
      previous.CurrentRankingHighestScoreTime = 0;
    }
    if (legacy && previous.HighestScoreTime >= start && best > score64(previous.CurrentRankingHighestScore)) {
      previous.CurrentRankingHighestScore = scoreValue(best);
      previous.CurrentRankingHighestScoreTime = previous.HighestScoreTime;
    }
    previous.CurrentRankingSeasonID = season.Id;
    previous.CurrentRankingHighestRank = position(board, playerId, score64(previous.CurrentRankingHighestScore), 'seasonScore');
  }
  const value = cleared ? score64(score) : 0n;
  if (value > score64(previous.CurrentRankingHighestScore)) {
    previous.CurrentRankingHighestScore = score;
    previous.CurrentRankingHighestScoreTime = now;
  }
  const seasonRank = position(board, playerId, score64(previous.CurrentRankingHighestScore), 'seasonScore');
  if (cleared && (!previous.CurrentRankingHighestRank || seasonRank < previous.CurrentRankingHighestRank)) {
    previous.CurrentRankingHighestRank = seasonRank;
  }
  return {
    before: position(board, playerId, best, 'score'),
    after: position(board, playerId, value > best ? value : best, 'score'),
    seasonRank,
  };
}

async function leaderboard(playerId: string, questId: string, tx: Executor) {
  const board = await entries(playerId, questId, tx);
  return board.sort((a, b) => a.id === b.id ? 0 : precedes(a.score, a.id, b.score, b.id) ? -1 : 1);
}

export async function contestRanking(playerId: string, questId: string, tx: Executor) {
  const board = await leaderboard(playerId, questId, tx);
  const self = board.findIndex(row => row.id === playerId);
  const page = board.slice(0, DISPLAY_COUNT);
  const decks = await tx.select({ owner: playerEntities.playerId, blob: playerEntities.blob })
    .from(playerEntities).where(and(eq(playerEntities.kind, deckKey(questId)),
      inArray(playerEntities.playerId, page.map(row => row.id))));
  const byOwner = new Map(decks.map(row => [row.owner, decodeJsonSingletonBlob(row.blob)]));
  return {
    SelfHighestRank: self + 1,
    SelfScore: scoreValue(board[self]?.score),
    Ranks: page.map((row, index) => {
      const deck = byOwner.get(row.id);
      const matches = deck && score64(deck.Score) === row.score;
      return {
        __msg: 'Solis.Common.Proto.Api.QuestContestRankInfo',
        Rank: index + 1, Score: scoreValue(row.score), UserId: row.userId, UserName: row.name, EmblemId: row.emblemId,
        DeckName: matches ? deck.DeckName : undefined,
        Cards: matches ? deck.Cards : undefined,
        IsLiveResultDetailAvailable: Boolean(matches && index < REPLAY_COUNT),
      };
    }),
  };
}

export async function contestReplay(playerId: string, questId: string, userId: string, tx: Executor) {
  const board = await leaderboard(playerId, questId, tx);
  const index = board.findIndex(row => row.userId === userId);
  const row = board[index];
  if (row && (row.id === playerId || index < REPLAY_COUNT)) {
    const replay = await getSingleton(row.id, bestKey(questId), tx);
    if (replay && score64(replay.Result?.UserInfos?.[0]?.UserResult?.Score) === row.score) return replay;
  }
  throw new Error('Quest:GetRankingLiveResult: live result is not available');
}
